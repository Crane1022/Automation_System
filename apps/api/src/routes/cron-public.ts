import crypto from 'node:crypto';
import { Router } from 'express';
import type { AppContext } from '../context.js';
import { ah } from '../middleware/errors.js';
import { rateLimit } from '../middleware/rate-limit.js';
import { runDueSchedules, waitForRuns, withTimeout } from '../services/schedule-tick.js';
import { keepAlive } from '../lib/keep-alive.js';
import { recordCronVisit } from '../services/attention.js';

function sameSecret(given: string, expected: string) {
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * GET or POST /cron/run-schedules — starts the schedules that are due (see schedule-tick.ts).
 * No Firebase login: the caller proves itself with CRON_SECRET, either as
 *   Authorization: Bearer <secret>   (Vercel Cron sends this) or
 *   ?key=<secret>                    (easiest in cron-job.org).
 * Without CRON_SECRET the link is turned off (404). A wrong secret also gets 404.
 */
export function cronRouter(ctx: AppContext) {
  const r = Router();
  const notFound = { error: 'Not found' };

  const handler = ah(async (req, res) => {
    const secret = ctx.config.cronSecret;
    const auth = req.header('authorization') ?? '';
    const given = auth.startsWith('Bearer ') ? auth.slice(7).trim() : typeof req.query.key === 'string' ? req.query.key : '';
    if (!secret || !given || !sameSecret(given, secret)) return res.status(404).json(notFound);

    // Remember the visit first, so the home page knows the timer is calling even if the work below is slow.
    const visited = Date.now();
    const since = () => `${((Date.now() - visited) / 1000).toFixed(1)}s`;
    console.log('[cron] call received');
    await withTimeout(recordCronVisit(ctx, { started: 0, errors: 0 }, visited), 3000, undefined).catch((err) => console.error('[cron] could not record the visit:', (err as Error).message));

    // Answer within cronAnswerMs (+5 s for checking): the timer service gives up after 30 seconds.
    const answerMs = Math.min(ctx.config.cronAnswerMs, ctx.config.cronWaitMs);
    const work = runDueSchedules(ctx, { catchUpMs: ctx.config.cronCatchUpMs, waitMs: answerMs, log: (m) => console.log(`[cron] ${m} (${since()})`) });
    const result = await withTimeout(work, answerMs + 5000, null);
    res.setHeader('Cache-Control', 'no-store');
    if (!result) {
      // Checking the schedules itself is too slow (e.g. the database does not answer): answer anyway
      // and let it finish in the background, so the next call is not blocked by this one.
      console.warn(`[cron] still checking the schedules after ${since()}; answering now and finishing in the background`);
      keepAlive(work.then((r) => console.log(`[cron] finished in the background after ${since()}`, JSON.stringify(r))));
      return res.status(202).json({ ok: false, stillWorking: true, message: 'Still checking the schedules; this continues in the background.' });
    }
    const fresh = result.runs.filter((x) => !x.alreadyStarted);
    const stillRunning = fresh.filter((x) => !['success', 'failed', 'cancelled'].includes(x.status));
    await withTimeout(recordCronVisit(ctx, { started: fresh.length, errors: result.errors.length }, visited), 3000, undefined).catch(() => undefined);
    console.log(`[cron] answered after ${since()}`, JSON.stringify({ started: fresh.length, alreadyStarted: result.runs.length - fresh.length, stillRunning: stillRunning.length, errors: result.errors, closedStuckRuns: result.closedStuckRuns }));
    // Runs that are still going finish in the background (Vercel keeps the function alive for them).
    if (stillRunning.length && ctx.config.cronWaitMs > answerMs) keepAlive(waitForRuns(ctx, stillRunning, ctx.config.cronWaitMs - answerMs).then(() => undefined));
    res.json({ ok: result.errors.length === 0, stillRunning: stillRunning.length, ...result });
  });

  const limit = rateLimit({ windowMs: 60_000, max: 30, key: (req) => `cron:${req.ip}`, redis: ctx.rateLimitRedis });
  r.get('/run-schedules', limit, handler);
  r.post('/run-schedules', limit, handler);
  return r;
}
