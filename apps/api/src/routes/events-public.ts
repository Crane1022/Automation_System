import express, { Router } from 'express';
import type { AppContext } from '../context.js';
import { ah } from '../middleware/errors.js';
import { rateLimit } from '../middleware/rate-limit.js';
import { EVENT_NAME } from '@widebed/nodes';
import { fallbackDedupKey, stableEventId } from '../lib/dedup.js';
import { BOOKING_EVENT_SCHEMAS } from '../lib/booking-events.js';

/**
 * POST /events/:eventName — internal apps (PMS, TMS…) report something happened.
 * Authorization: Bearer <event source key>. Every ACTIVE workflow whose published
 * version has an HTTP Event Trigger for this name starts one execution.
 */
export function publicEventsRouter(ctx: AppContext) {
  const r = Router();
  r.post(
    '/:eventName',
    rateLimit({ windowMs: 60_000, max: ctx.config.webhookRateLimitPerMinute * 5, redis: ctx.rateLimitRedis }),
    express.json({ limit: ctx.config.webhookMaxBodyBytes }),
    ah(async (req, res) => {
      const auth = req.header('authorization') ?? '';
      const source = auth.startsWith('Bearer ') ? await ctx.credentials.findEventSource(auth.slice(7).trim()) : null;
      if (!source) return res.status(401).json({ error: 'Invalid or missing event source key' });

      const eventName = req.params.eventName.toLowerCase();
      if (!EVENT_NAME.test(eventName)) return res.status(400).json({ error: 'Invalid event name' });

      // Milestone 4: booking.created / booking.modified / booking.cancelled have a canonical,
      // but intentionally all-optional, shape (see apps/api/src/lib/booking-events.ts for why
      // nothing is required yet). This only catches a field sent with the wrong type — it does
      // not require any field, so it never rejects the free-form usage these event names
      // already had.
      const schema = BOOKING_EVENT_SCHEMAS[eventName];
      if (schema) {
        const parsed = schema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({ error: `Invalid ${eventName} payload`, issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
        }
      }

      // RETRY-04: a caller that sends neither an Idempotency-Key header nor a stable id field
      // in its own payload still gets *some* dedup protection — a short, content-hash-bucketed
      // fallback window (see lib/dedup.ts) — instead of none at all. Explicit header wins, then
      // a conventional id field (survives a payload that legitimately changes between sends),
      // then the fallback.
      const headerKey = req.header('idempotency-key')?.slice(0, 200) || null;
      const bodyId = headerKey ? null : stableEventId(req.body);
      const idempotencyKey = headerKey ?? (bodyId ? `id:${bodyId}` : fallbackDedupKey(JSON.stringify(req.body ?? {}), ctx.config.dedupFallbackWindowMs));
      const receivedAt = new Date().toISOString();
      // A department-scoped key only starts that department's workflows — the same
      // "null watches all, otherwise must match" rule the "When a workflow fails" trigger uses.
      const workflows = (await ctx.repos.workflows.listActiveByEvent(eventName, 100)).filter(
        (wf) => source.department === null || source.department === wf.department,
      );
      const started: { workflowId: string; executionId: string; deduplicated: boolean }[] = [];
      for (const wf of workflows) {
        const version = wf.publishedVersionId ? await ctx.repos.versions.get(wf.publishedVersionId) : null;
        const node = version?.nodes.find((n) => n.type === 'trigger.event' && !n.disabled && n.config.eventName === eventName);
        if (!node) continue;
        try {
          const result = await ctx.executions.start({
            workflow: wf,
            mode: 'published',
            triggerType: 'http_event',
            triggerNodeId: node.id,
            triggerItems: [{ json: { event: eventName, source: source.name, data: req.body ?? {}, receivedAt } }],
            initiatedBy: null,
            idempotencyKey: `${eventName}:${idempotencyKey}`,
          });
          // AUDIT-02: only a genuinely new execution is recorded — a retried/duplicate delivery
          // that was deduplicated above must not create a second entry for work that didn't rerun.
          if (!result.deduplicated) {
            await ctx.audit({ actorId: null, action: 'event.triggered', resourceType: 'execution', resourceId: result.executionId, metadata: { eventName, workflowId: wf.workflowId, source: source.name } });
          }
          started.push({ workflowId: wf.workflowId, ...result });
        } catch (err) {
          console.error(`[events] could not start ${wf.workflowId} for ${eventName}:`, (err as Error).message);
        }
      }
      res.status(202).json({ event: eventName, started });
    }),
  );
  return r;
}
