import cronParser from 'cron-parser';
import type { AppUser, AttentionItem, AttentionReport, ConnectionProblem, CronHeartbeat, Credential, FailureGroup, MissedRun, TimerStatus, UpcomingRun, Workflow } from '@widebed/shared';
import { canViewWorkflow, describeSchedule, explainError, scheduleCron, PROVIDER_LABELS } from '@widebed/shared';
import type { ScheduleConfig } from '@widebed/nodes';
import type { AppContext } from '../context.js';
import { scopeFilter } from '../routes/executions.js';
import { deterministicId } from '../lib/ids.js';
import { nextRun, onceAt, scheduleNodes } from './scheduler.js';

/**
 * "What needs attention" for the home page and the Schedules page, in plain words.
 *
 * It looks at four things staff care about:
 *  1. The schedule timer (cron-job.org on Vercel): when did it last call?
 *  2. Connections that are signed out or broken (e.g. Gmail after Google ends the sign-in).
 *  3. Scheduled runs that should have happened but did not (missed runs).
 *  4. Published workflows that failed in the last 24 hours.
 */

/** Settings key where the timer link records each visit. */
export const CRON_HEARTBEAT_KEY = 'cronHeartbeat';
/** cron-job.org calls every 5 minutes; three missed calls in a row means something is wrong. */
export const TIMER_LATE_AFTER_MS = 15 * 60_000;
/** A scheduled run is "missed" when it has not started this long after its time. */
export const MISSED_AFTER_MS = 20 * 60_000;
/** How far back missed runs are looked for. */
export const MISSED_LOOKBACK_MS = 48 * 3_600_000;

export async function recordCronVisit(ctx: AppContext, visit: Omit<CronHeartbeat, 'lastCheckAt'>, now = Date.now()) {
  const value: CronHeartbeat = { lastCheckAt: new Date(now).toISOString(), ...visit };
  await ctx.repos.settings.set(CRON_HEARTBEAT_KEY, value);
}

export async function timerStatus(ctx: AppContext, now = Date.now()): Promise<TimerStatus> {
  if (!ctx.config.cronSecret) return { kind: 'built-in', state: 'ok', lastCheckAt: null };
  const hb = await ctx.repos.settings.get<CronHeartbeat>(CRON_HEARTBEAT_KEY).catch(() => null);
  if (!hb?.lastCheckAt) return { kind: 'outside', state: 'never', lastCheckAt: null };
  const late = now - Date.parse(hb.lastCheckAt) > TIMER_LATE_AFTER_MS;
  return { kind: 'outside', state: late ? 'late' : 'ok', lastCheckAt: hb.lastCheckAt };
}

/** The occurrences of a schedule between `from` and `to` (ms), newest first, at most `max`. Interval schedules are left out. */
export function occurrencesBetween(cfg: ScheduleConfig, from: number, to: number, max = 20): number[] {
  if (cfg.mode === 'interval') return [];
  if (cfg.mode === 'once') {
    const at = onceAt(cfg);
    return at !== null && at >= from && at <= to ? [at] : [];
  }
  const pattern = scheduleCron(cfg);
  if (!pattern) return [];
  const out: number[] = [];
  const it = cronParser.parseExpression(pattern, { tz: cfg.timezone, currentDate: new Date(to + 1) });
  while (out.length < max) {
    let at: number;
    try {
      at = it.prev().getTime();
    } catch {
      break;
    }
    if (at < from) break;
    out.push(at);
  }
  return out;
}

/**
 * Scheduled occurrences that never started. Every scheduled start uses the id
 * deterministicId('exe', workflowId, 'sched:<nodeId>:<time>'), so a missing run is a missing id.
 * Only for the built-in timer and the outside timer link. (BullMQ now uses the same keys too, but
 * schedulers registered before that change keep old ids until resynced, so Redis mode is left out.)
 */
export async function findMissedRuns(ctx: AppContext, workflows: Workflow[], now = Date.now()): Promise<MissedRun[]> {
  if (ctx.scheduler.mode !== 'in-process') return [];
  const out: MissedRun[] = [];
  for (const wf of workflows) {
    if (!wf.publishedVersionId) continue;
    const version = await ctx.repos.versions.get(wf.publishedVersionId);
    const publishedAt = version?.publishedAt ? Date.parse(version.publishedAt) : 0;
    for (const { node, cfg } of scheduleNodes(version)) {
      const from = Math.max(now - MISSED_LOOKBACK_MS, publishedAt);
      const due = occurrencesBetween(cfg, from, now - MISSED_AFTER_MS);
      const missing: number[] = [];
      for (const at of due) {
        const id = deterministicId('exe', wf.workflowId, `sched:${node.id}:${at}`);
        if (!(await ctx.repos.executions.get(id))) missing.push(at);
      }
      if (missing.length) {
        // Someone ran it by hand after the missed time ("Run it now"): that covers the earlier occurrences.
        const later = await ctx.repos.executions.list({ workflowId: wf.workflowId, from: new Date(missing[missing.length - 1]!).toISOString() }, 20);
        const lastReal = Math.max(0, ...later.items.filter((e) => !e.isTestRun && e.triggerType !== 'schedule').map((e) => Date.parse(e.createdAt)));
        const stillMissing = missing.filter((at) => at > lastReal);
        if (!stillMissing.length) continue;
        missing.length = 0;
        missing.push(...stillMissing);
        out.push({
          nodeId: node.id,
          workflowId: wf.workflowId,
          workflowName: wf.name,
          nodeName: node.name,
          schedule: describeSchedule(cfg),
          scheduledFor: new Date(missing[0]!).toISOString(),
          count: missing.length,
        });
      }
    }
  }
  return out;
}

/** Which workflows use a connection (step connection or a connection picked inside a step's settings). */
function usesCredential(wfNodes: { credentialId?: string | null; config?: Record<string, unknown> }[], id: string) {
  return wfNodes.some((n) => n.credentialId === id || Object.values(n.config ?? {}).some((v) => v === id));
}

export async function buildAttention(ctx: AppContext, user: AppUser, now = Date.now()): Promise<AttentionReport> {
  const active = (await ctx.repos.workflows.listActive(1000)).filter((wf) => canViewWorkflow(user, wf));
  const versions = new Map<string, Awaited<ReturnType<typeof ctx.repos.versions.get>>>();
  for (const wf of active) if (wf.publishedVersionId) versions.set(wf.workflowId, await ctx.repos.versions.get(wf.publishedVersionId));

  // 1. Timer
  const timer = await timerStatus(ctx, now);

  // 2. Connections with a problem, and the live workflows that use them
  const creds: Credential[] = await ctx.credentials.listVisible(user);
  const connections: ConnectionProblem[] = creds
    .filter((c) => c.status === 'error')
    .map((c) => ({
      credentialId: c.credentialId,
      name: c.name,
      kind: PROVIDER_LABELS[c.provider] ?? c.provider,
      problem: c.lastTestResult ?? 'It needs to be reconnected.',
      usedBy: active.filter((wf) => usesCredential(versions.get(wf.workflowId)?.nodes ?? [], c.credentialId)).map((wf) => ({ workflowId: wf.workflowId, name: wf.name })),
    }));

  // 3. Missed scheduled runs
  const missed = await findMissedRuns(ctx, active, now);

  // 4. Failed real runs in the last 24 hours (tests left out)
  const since = new Date(now - 86_400_000).toISOString();
  const failedPage = await ctx.repos.executions.list(scopeFilter(user, { status: 'failed', from: since }), 100);
  const groups = new Map<string, FailureGroup>();
  for (const e of failedPage.items) {
    if (e.isTestRun) continue;
    const g = groups.get(e.workflowId);
    if (g) {
      g.count++;
      continue;
    }
    // Newest first: the first one seen is the latest.
    groups.set(e.workflowId, { workflowId: e.workflowId, workflowName: e.workflowName, count: 1, lastExecutionId: e.executionId, lastAt: e.createdAt, title: explainError(e.errorSummary).title });
  }
  // A workflow that failed and then succeeded later no longer needs attention.
  const failures: FailureGroup[] = [];
  for (const g of groups.values()) {
    // Not narrowed to the viewer's runs: only used to decide whether to show the failure (and needs no extra index).
    const later = await ctx.repos.executions.list({ workflowId: g.workflowId, status: 'success', from: g.lastAt }, 5);
    if (!later.items.some((e) => !e.isTestRun && e.createdAt > g.lastAt)) failures.push(g);
  }

  // Coming up
  const upcoming: UpcomingRun[] = [];
  for (const wf of active) {
    for (const { cfg } of scheduleNodes(versions.get(wf.workflowId) ?? null)) {
      const at = nextRun(cfg, now);
      upcoming.push({ workflowId: wf.workflowId, workflowName: wf.name, schedule: describeSchedule(cfg), nextRunAt: at === null ? null : new Date(at).toISOString() });
    }
  }
  upcoming.sort((a, b) => (a.nextRunAt ?? '9999').localeCompare(b.nextRunAt ?? '9999'));

  return { generatedAt: new Date(now).toISOString(), timer, connections, missed, failures, upcoming: upcoming.slice(0, 6), items: attentionItems(timer, connections, missed, failures, upcoming.length > 0) };
}

/** The "Needs your attention" list, most urgent first. Times are left to the page (it knows the viewer's time zone). */
export function attentionItems(timer: TimerStatus, connections: ConnectionProblem[], missed: MissedRun[], failures: FailureGroup[], hasSchedules: boolean): AttentionItem[] {
  const items: AttentionItem[] = [];
  if (timer.kind === 'outside' && timer.state !== 'ok' && hasSchedules) {
    items.push({
      severity: 'urgent',
      title: timer.state === 'never' ? 'The schedule timer has never checked in' : 'The schedule timer has stopped checking in',
      detail: timer.state === 'never'
        ? 'Scheduled workflows (like the Tenant Reminder) only start when the outside timer service (cron-job.org) calls this system. No call has been recorded yet.'
        : 'Scheduled workflows (like the Tenant Reminder) will not start until the outside timer service (cron-job.org) calls again. Check that the job is switched on there.',
      actions: [{ label: 'Open Schedules', to: '/schedules' }],
    });
  }
  for (const c of connections) {
    const users = c.usedBy.map((w) => w.name);
    items.push({
      severity: users.length ? 'urgent' : 'check',
      title: `“${c.name}” is ${/google/i.test(c.kind) ? 'signed out' : 'not working'}`,
      detail: `${explainError(c.problem).kind === 'google_signed_out' ? 'Google ended the sign-in.' : c.problem} ${users.length ? `Used by: ${users.join(', ')}. These workflows will fail until it is reconnected.` : 'No live workflow uses it right now.'}`,
      actions: [{ label: 'Reconnect on Credentials', to: '/credentials' }],
    });
  }
  for (const m of missed) {
    items.push({
      severity: 'urgent',
      title: `${m.workflowName} did not run on time`,
      detail: `${m.count === 1 ? 'One scheduled run' : `${m.count} scheduled runs`} in the last 2 days did not start (${m.schedule.toLowerCase()}). You can run it now from the workflow page.`,
      actions: [{ label: 'Open Schedules', to: '/schedules' }, { label: 'Open the workflow', to: `/workflows/${m.workflowId}/edit` }],
    });
  }
  for (const f of failures) {
    items.push({
      severity: 'check',
      title: `${f.workflowName} failed${f.count > 1 ? ` ${f.count} times` : ''} in the last 24 hours`,
      detail: `${f.title}.`,
      actions: [{ label: 'See what happened', to: `/executions/${f.lastExecutionId}` }],
    });
  }
  return items.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'urgent' ? -1 : 1));
}
