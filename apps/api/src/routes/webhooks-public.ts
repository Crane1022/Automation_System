import express, { Router } from 'express';
import { isSensitiveHeaderName, TERMINAL_STATUSES } from '@widebed/shared';
import { parseOrigins } from '@widebed/nodes';
import type { AppContext } from '../context.js';
import { ah } from '../middleware/errors.js';
import { rateLimit } from '../middleware/rate-limit.js';
import { verifyHmac } from '../lib/crypto.js';
import { multipartBoundary, parseMultipart, sniffFileType } from '../lib/multipart.js';
import { FILE_TYPES } from '../services/file-service.js';
import { fallbackDedupKey } from '../lib/dedup.js';

/** Headers that are never forwarded into workflow data: routing/proxy headers that aren't ours to
 * keep, plus (via isSensitiveHeaderName, the same check `redactSecrets` uses) anything that looks
 * like it's carrying a credential — a caller's own "X-Api-Key"/"X-Auth-Token" is not on the fixed
 * list below, but is still a secret the caller controls and that this endpoint must not store as-is. */
const DROP_HEADERS = /^(authorization|cookie|proxy-authorization|x-widebed-signature|x-forwarded-.*|x-real-ip|forwarded)$/i;

/**
 * Public webhook receiver: ANY /hooks/:token
 * No Firebase login — the unguessable token (and optional HMAC) authenticate the caller.
 * Every failure returns the same 404 so callers cannot probe which tokens exist.
 */
export function publicWebhookRouter(ctx: AppContext) {
  const r = Router();
  const notFound = { error: 'Not found' };

  /** The webhook node behind a token, if its workflow is active. */
  async function endpointNode(token: string) {
    const ep = await ctx.webhooks.resolve(token);
    if (!ep) return null;
    const wf = await ctx.repos.workflows.get(ep.workflowId);
    if (!wf || wf.status !== 'active' || !wf.publishedVersionId) return null;
    const version = await ctx.repos.versions.get(wf.publishedVersionId);
    const node = version?.nodes.find((n) => n.id === ep.nodeId);
    return node ? { ep, wf, node } : null;
  }
  /** Websites (browser chat boxes) allowed by the webhook step. */
  const originsOf = (node: { config: Record<string, unknown> }) => parseOrigins(String(node.config.allowedOrigins ?? '')) ?? [];
  const originAllowed = (node: { config: Record<string, unknown> }, origin: string) => {
    const list = originsOf(node);
    return list.includes('*') || list.includes(origin);
  };

  // Let web pages read our answers, including errors ("not found", "not allowed"), so a chat box can
  // show the real reason. Whether a website may actually START a run is checked per webhook below.
  r.use((req, res, next) => {
    const origin = req.header('origin');
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    next();
  });

  // Browsers ask first ("preflight") before a chat box on another website may send JSON.
  // originAllowed() is checked on the real call below.
  r.options(
    '/:token',
    rateLimit({ windowMs: 60_000, max: ctx.config.webhookRateLimitPerMinute, key: (req) => `${req.ip}:${req.params.token?.slice(0, 8)}`, redis: ctx.rateLimitRedis }),
    ah(async (req, res) => {
      const found = await endpointNode(req.params.token);
      const origin = req.header('origin');
      // A website that is not listed may still ask: its real call is then refused with a message
      // saying which address to add (nothing runs). Unknown tokens stay 404.
      if (!found || !origin) return res.status(404).json(notFound);
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', String(found.node.config.method ?? 'POST'));
      res.setHeader('Access-Control-Allow-Headers', 'content-type, idempotency-key');
      res.setHeader('Access-Control-Max-Age', '600');
      res.status(204).end();
    }),
  );

  r.all(
    '/:token',
    rateLimit({ windowMs: 60_000, max: ctx.config.webhookRateLimitPerMinute, key: (req) => `${req.ip}:${req.params.token?.slice(0, 8)}`, redis: ctx.rateLimitRedis }),
    // Keep the raw bytes: the HMAC must be computed on exactly what was sent.
    // Calls with files (multipart) may be bigger; the others are checked against the normal limit below.
    express.raw({ type: () => true, limit: Math.max(ctx.config.webhookMaxBodyBytes, ctx.config.webhookMaxUploadBytes) }),
    ah(async (req, res) => {
      const found = await endpointNode(req.params.token);
      if (!found) {
        return res.status(404).json(req.header('origin') ? { error: 'This chat is not connected: the workflow is not Active, or its webhook URL has changed. Check the Webhook step.' } : notFound);
      }
      const { ep, wf, node } = found;

      // Calls from a web page carry an Origin header: only the listed websites may use this webhook.
      const origin = req.header('origin');
      if (origin) {
        if (!originAllowed(node, origin)) {
          // Say which address to add (browsers can only read this if the site is allowed, so also log it).
          res.setHeader('Access-Control-Allow-Origin', origin);
          return res.status(403).json({ error: `This website (${origin}) is not allowed yet. In the Webhook step, add it to “Websites that may call it”.` });
        }
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }

      const method = String(node.config.method ?? 'POST');
      if (req.method !== method) return res.status(405).json({ error: `Use ${method} (the Webhook step is set to ${method})` });

      const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (node.config.requireSignature === true) {
        const ok = verifyHmac(ctx.webhooks.signingSecret(ep), raw, req.header('x-widebed-signature'));
        if (!ok) return res.status(401).json({ error: 'Invalid signature' });
      }

      let body: unknown = null;
      const boundary = multipartBoundary(req.header('content-type'));
      if (!boundary && raw.length > ctx.config.webhookMaxBodyBytes) {
        return res.status(413).json({ error: `The request is larger than ${Math.round(ctx.config.webhookMaxBodyBytes / 1024)} KB` });
      }
      const text = boundary ? '' : raw.toString('utf8');
      if (boundary) {
        // Form data with files (e.g. a website chat box with photos): text fields become the body,
        // and each JPG / PNG / WEBP / PDF is kept for a few days and listed in body.files.
        let form;
        try {
          form = parseMultipart(raw, boundary);
        } catch (err) {
          return res.status(400).json({ error: `The form data could not be read: ${(err as Error).message}` });
        }
        const files: Record<string, unknown>[] = [];
        const skipped: string[] = [];
        for (const f of form.files.slice(0, 10)) {
          const type = sniffFileType(f.data);
          if (!f.data.length) continue;
          if (!type || !FILE_TYPES.includes(type)) {
            skipped.push(`${f.filename} (only JPG, PNG, WEBP and PDF files are kept)`);
            continue;
          }
          const ref = await ctx.files.save({ workflowId: wf.workflowId, executionId: null }, f.data, { name: f.filename, mimeType: type });
          files.push({ field: f.field, ...ref });
        }
        body = { ...form.fields, files, ...(skipped.length ? { skippedFiles: skipped } : {}) };
      }
      if (text) {
        const type = req.header('content-type') ?? '';
        if (type.includes('json')) {
          try {
            body = JSON.parse(text);
          } catch {
            return res.status(400).json({ error: 'Body is not valid JSON' });
          }
        } else if (type.includes('text/plain') && /^\s*\{[\s\S]*\}\s*$/.test(text)) {
          // Chat boxes send JSON as text/plain: browsers then skip the extra "preflight" request.
          try {
            body = JSON.parse(text);
          } catch {
            body = text;
          }
        } else if (type.includes('application/x-www-form-urlencoded')) {
          body = Object.fromEntries(new URLSearchParams(text));
        } else {
          body = text;
        }
      }
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !DROP_HEADERS.test(k) && !isSensitiveHeaderName(k)));

      // RETRY-04: no explicit Idempotency-Key header → dedup on the raw request bytes within a
      // short window instead of none at all (see lib/dedup.ts). A genuinely new, distinct call
      // with the same body arriving after the window has elapsed still starts its own run.
      const idempotencyKey = req.header('idempotency-key')?.slice(0, 200) || fallbackDedupKey(raw, ctx.config.dedupFallbackWindowMs);
      const result = await ctx.executions.start({
        workflow: wf,
        mode: 'published',
        triggerType: 'webhook',
        triggerNodeId: node.id,
        triggerItems: [{ json: { body, query: req.query as Record<string, unknown>, headers, method: req.method } }],
        initiatedBy: null,
        idempotencyKey,
      });
      // AUDIT-02: only a genuinely new execution is recorded, never a deduplicated repeat.
      if (!result.deduplicated) {
        await ctx.audit({ actorId: null, action: 'webhook.triggered', resourceType: 'execution', resourceId: result.executionId, metadata: { workflowId: wf.workflowId, nodeId: node.id } });
      }
      // "Wait and send back the reply": wait for the run, then answer with what its Respond step set.
      if (node.config.responseMode === 'reply') {
        const until = Date.now() + ctx.config.webhookReplyMs;
        let exec = await ctx.repos.executions.get(result.executionId);
        while (exec && !TERMINAL_STATUSES.includes(exec.status) && !exec.webhookResponseJson && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 300));
          exec = await ctx.repos.executions.get(result.executionId);
        }
        // On Vercel without Redis, keep the function alive until the rest of the run has finished too.
        if (exec && ctx.config.webhookWaitMs > 0 && ctx.executions.queue.mode === 'in-process') {
          const stop = Date.now() + ctx.config.webhookWaitMs;
          while (exec && !TERMINAL_STATUSES.includes(exec.status) && Date.now() < stop) {
            await new Promise((r) => setTimeout(r, 400));
            exec = await ctx.repos.executions.get(result.executionId);
          }
        }
        if (exec?.webhookResponseJson) {
          const answer = JSON.parse(exec.webhookResponseJson) as { status: number; body: unknown; contentType: 'json' | 'text' };
          res.status(answer.status);
          return answer.contentType === 'text' ? res.type('text/plain').send(String(answer.body ?? '')) : res.json(answer.body ?? {});
        }
        if (!exec || exec.status === 'failed' || exec.status === 'cancelled') return res.status(500).json({ error: 'The workflow could not answer. See Executions for details.', executionId: result.executionId });
        if (!TERMINAL_STATUSES.includes(exec.status)) return res.status(202).json({ executionId: result.executionId, status: exec.status, error: 'Still working — no answer yet.' });
        // Finished without a reply: say which step stopped the flow (it gave no data, so later steps were skipped).
        const steps = await ctx.repos.executions.listSteps(result.executionId).catch(() => []);
        // Step output is { <output name>: [items…] } (plus logs): "no data" = every output list is empty.
        const gaveNothing = (out: unknown) => {
          if (Array.isArray(out)) return out.length === 0;
          if (!out || typeof out !== 'object') return false;
          const lists = Object.entries(out as Record<string, unknown>).filter(([k, v]) => k !== 'logs' && Array.isArray(v)) as [string, unknown[]][];
          return lists.length > 0 && lists.every(([, v]) => v.length === 0);
        };
        const empty = [...steps].reverse().find((st) => st.status === 'success' && gaveNothing(st.outputData));
        const why = empty
          ? `The workflow stopped after “${empty.nodeName}”: that step gave no data, so the steps after it (and the reply) did not run.`
          : 'The workflow finished without a “Respond to Webhook” step, so there is no reply to show.';
        return res.status(500).json({ error: why, executionId: result.executionId });
      }

      // On Vercel without Redis the run happens inside this function, and Vercel pauses the function
      // once it has answered. Keep the call open until the run ends (or the wait limit is reached).
      const waitMs = ctx.config.webhookWaitMs;
      if (waitMs > 0 && !result.deduplicated && ctx.executions.queue.mode === 'in-process') {
        const until = Date.now() + waitMs;
        while (Date.now() < until) {
          const exec = await ctx.repos.executions.get(result.executionId);
          if (!exec || TERMINAL_STATUSES.includes(exec.status)) break;
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      res.status(202).json({ executionId: result.executionId, deduplicated: result.deduplicated });
    }),
  );
  return r;
}
