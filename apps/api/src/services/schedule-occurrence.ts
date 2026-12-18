import cronParser from 'cron-parser';
import { DATE_RE, TIME_RE, scheduleCron } from '@widebed/shared';
import type { ScheduleConfig } from '@widebed/nodes';

/**
 * The one place that decides WHEN a Schedule Trigger occurs and WHAT that occurrence is called.
 *
 * Three things fire schedules: the in-process timer, the BullMQ job scheduler (Redis), and the
 * outside timer link (GET /cron/run-schedules). They must agree on every occurrence's time and
 * key, because the key becomes the execution id (deterministicId('exe', workflowId, key)) and
 * that id is what stops the same occurrence running twice when more than one of them is active.
 *
 * Interval schedules ("every 15 minutes") are aligned to the Unix epoch (UTC), so the slots are
 * the same no matter which process computes them or when the workflow was published:
 * every 15 min → :00, :15, :30, :45; every 1 hour → top of each UTC hour; every 1 day → 00:00 UTC.
 */

export const INTERVAL_UNIT_MS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 } as const;

/** Length of an interval schedule (ms). */
export function intervalMs(cfg: Pick<ScheduleConfig, 'every' | 'unit'>): number {
  return Math.max(1, cfg.every * INTERVAL_UNIT_MS[cfg.unit]);
}

/** The interval slot at or before `t` (ms). */
export function intervalSlotAtOrBefore(every: number, t: number): number {
  return Math.floor(t / every) * every;
}

/** The first interval slot strictly after `t` (ms). */
export function intervalSlotAfter(every: number, t: number): number {
  return intervalSlotAtOrBefore(every, t) + every;
}

/** The key of one occurrence. Same key ⇒ same execution id ⇒ runs once. */
export function occurrenceKey(nodeId: string, at: number): string {
  return `sched:${nodeId}:${at}`;
}

/** The exact moment of a "once" schedule (ms), or null if the date/time is incomplete. */
export function onceAt(cfg: ScheduleConfig): number | null {
  const d = DATE_RE.exec(cfg.date);
  const pattern = scheduleCron(cfg);
  if (!d || !TIME_RE.test(cfg.time) || !pattern) return null;
  // Let cron-parser do the time-zone maths: the first match starting two days before
  // the chosen date is exactly that date and time in the chosen time zone.
  const from = new Date(Date.UTC(+d[1], +d[2] - 1, +d[3]) - 2 * 86_400_000);
  return cronParser.parseExpression(pattern, { tz: cfg.timezone, currentDate: from }).next().getTime();
}

/** Next occurrence strictly after `from` (ms), or null when it will never run again (a "once" in the past). */
export function nextRun(cfg: ScheduleConfig, from: number): number | null {
  if (cfg.mode === 'interval') return intervalSlotAfter(intervalMs(cfg), from);
  if (cfg.mode === 'once') {
    const at = onceAt(cfg);
    return at !== null && at > from ? at : null;
  }
  return cronParser.parseExpression(scheduleCron(cfg)!, { tz: cfg.timezone, currentDate: new Date(from) }).next().getTime();
}

/** The latest occurrence at or before `now` (ms), or null. */
export function lastRun(cfg: ScheduleConfig, now: number): number | null {
  if (cfg.mode === 'interval') return intervalSlotAtOrBefore(intervalMs(cfg), now);
  if (cfg.mode === 'once') {
    const at = onceAt(cfg);
    return at !== null && at <= now ? at : null;
  }
  const pattern = scheduleCron(cfg);
  if (!pattern) return null;
  // +1 ms so an occurrence at exactly `now` counts.
  return cronParser.parseExpression(pattern, { tz: cfg.timezone, currentDate: new Date(now + 1) }).prev().getTime();
}

/**
 * Which occurrence a BullMQ job stands for. `planned` is the slot BullMQ scheduled it for (from
 * its job id, else timestamp + delay). For interval schedules it is snapped down to its slot as a
 * safeguard, so it always names the same occurrence the outside timer link would pick (lastRun).
 */
export function occurrenceFromPlanned(planned: number, everyMs?: number | null): number {
  return everyMs && everyMs > 0 ? intervalSlotAtOrBefore(everyMs, planned) : planned;
}
