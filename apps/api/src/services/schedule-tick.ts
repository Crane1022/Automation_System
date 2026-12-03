import cronParser from 'cron-parser';
import { TERMINAL_STATUSES, scheduleCron } from '@widebed/shared';
import type { ScheduleConfig } from '@widebed/nodes';
import type { AppContext } from '../context.js';
import { onceAt, scheduleNodes } from './scheduler.js';

/**
 * "Run due schedules now" — for hosting without an always-on process (Vercel).
 *
 * On Vercel the API sleeps when nobody uses the app, so the in-process timers never fire.
 * An outside timer (cron-job.org, Vercel Cron…) calls GET /cron/run-schedules every few minutes.
 * Each call looks at every active, published workflow with a Schedule Trigger and starts the
 * most recent occurrence if it is due and has not run yet.
 *
 * No duplicates: each occurrence uses the key `sched:<nodeId>:<time>`, the same key the
 * in-process timer uses, so the execution id is the same and a second start is ignored.
 * Calling this every minute, or twice at once, still runs each occurrence once.
 */

const UNIT = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 } as const;

/** The latest moment at or before `now` when this schedule should have run (ms), or null. */
export function lastRun(cfg: ScheduleConfig, now: number): number | null {
  if (cfg.mode === 'interval') {
    const every = cfg.every * UNIT[cfg.unit];
    return Math.floor(now / every) * every;
  }
  if (cfg.mode === 'once') {
    const at = onceAt(cfg);
    return at !== null && at <= now ? at : null;
  }
  const pattern = scheduleCron(cfg);
  if (!pattern) return null;
  // +1 ms so an occurrence at exactly `now` counts.
  return cronParser.parseExpression(pattern, { tz: cfg.timezone, currentDate: new Date(now + 1) }).prev().getTime();
}

export interface TickResult {
  checkedWorkflows: number;
  /** Runs that were stuck "running" (server paused) and are now marked failed. */
  closedStuckRuns: number;
  runs: { workflowId: string; workflowName: string; scheduledFor: string; executionId: string; alreadyStarted: boolean; status: string }[];
  errors: { workflowId: string; error: string }[];
}

export interface TickOptions {
  now?: number;
  /** How late an occurrence may still be started (e.g. the timer service was down). */
  catchUpMs: number;
  /** How long to wait for the runs to finish before answering (only without Redis). */
  waitMs: number;
  pollMs?: number;
  /** Longest time the clean-up of stuck runs may take before it is skipped (default 5 s). */
  cleanupMs?: number;
  /** Progress lines for the server log (where a slow call spends its time). */
  log?: (message: string) => void;
}

/** Resolves with `fallback` when `p` takes longer than `ms` (p keeps going in the background). */
export function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), ms)));
  return Promise.race([p.finally(() => clearTimeout(timer)), late]);
}

/**
 * Waits until the given runs have finished, or `waitMs` has passed. Fills in each run's status.
 * Returns the runs that are still going.
 */
export async function waitForRuns(ctx: AppContext, runs: TickResult['runs'], waitMs: number, pollMs = 1000): Promise<TickResult['runs']> {
  const until = Date.now() + waitMs;
  let open = runs;
  for (;;) {
    const still: TickResult['runs'] = [];
    for (const r of open) {
      const exec = await ctx.repos.executions.get(r.executionId);
      r.status = exec?.status ?? 'missing';
      if (exec && !TERMINAL_STATUSES.includes(exec.status)) still.push(r);
    }
    open = still;
    if (!open.length || Date.now() >= until) return open;
    await new Promise((res) => setTimeout(res, Math.min(pollMs, Math.max(0, until - Date.now()))));
  }
}

export async function runDueSchedules(ctx: AppContext, opts: TickOptions): Promise<TickResult> {
  const now = opts.now ?? Date.now();
  const result: TickResult = { checkedWorkflows: 0, closedStuckRuns: 0, runs: [], errors: [] };
  // Closing old stuck runs must never hold up the timer: give it a few seconds at most.
  const log = opts.log ?? (() => undefined);
  result.closedStuckRuns = await withTimeout(ctx.executions.failAbandoned(now), opts.cleanupMs ?? 5000, -1).catch(() => 0);
  log(result.closedStuckRuns === -1 ? 'clean-up of stuck runs took too long, skipped' : `clean-up done, closed ${result.closedStuckRuns} stuck run(s)`);
  if (result.closedStuckRuns === -1) result.closedStuckRuns = 0;

  const active = await ctx.repos.workflows.listActive(1000);
  log(`${active.length} active workflow(s)`);
  for (const wf of active) {
    if (!wf.publishedVersionId) continue;
    try {
      const version = await ctx.repos.versions.get(wf.publishedVersionId);
      const schedules = scheduleNodes(version);
      if (!schedules.length) continue;
      result.checkedWorkflows++;
      const publishedAt = version?.publishedAt ? Date.parse(version.publishedAt) : 0;
      for (const { node, cfg } of schedules) {
        const at = lastRun(cfg, now);
        if (at === null || now - at > opts.catchUpMs) continue; // nothing due recently
        if (publishedAt && at < publishedAt) continue; // due before this version was published: don't run old occurrences
        const scheduledFor = new Date(at).toISOString();
        const started = await ctx.executions.fireSchedule(wf.workflowId, node.id, scheduledFor, `sched:${node.id}:${at}`);
        log(`${wf.name}: ${!started ? 'not started (inactive)' : started.deduplicated ? 'already started earlier' : 'started'} for ${scheduledFor}`);
        if (!started) continue;
        result.runs.push({
          workflowId: wf.workflowId,
          workflowName: wf.name,
          scheduledFor,
          executionId: started.executionId,
          alreadyStarted: started.deduplicated,
          status: 'queued',
        });
      }
    } catch (err) {
      result.errors.push({ workflowId: wf.workflowId, error: (err as Error).message });
    }
  }

  // Without Redis the runs happen inside this function. Vercel may pause the function once the
  // answer is sent, so wait for them to finish first. With Redis a worker runs them.
  // Runs that were already started by an earlier call are never waited on.
  const fresh = result.runs.filter((r) => !r.alreadyStarted);
  if (ctx.executions.queue.mode === 'in-process' && fresh.length && opts.waitMs > 0) {
    await waitForRuns(ctx, fresh, opts.waitMs, opts.pollMs ?? 1000);
  }
  for (const r of result.runs.filter((x) => x.alreadyStarted)) {
    const exec = await ctx.repos.executions.get(r.executionId);
    r.status = exec?.status ?? 'missing';
  }
  return result;
}
