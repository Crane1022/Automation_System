import { Queue, Worker, type ConnectionOptions, type RepeatOptions } from 'bullmq';
import { scheduleCron, type WorkflowNode, type WorkflowVersion } from '@widebed/shared';
import { scheduleTriggerSchema, type ScheduleConfig } from '@widebed/nodes';
import { intervalMs, intervalSlotAfter, nextRun, occurrenceFromPlanned, occurrenceKey } from './schedule-occurrence.js';

// Occurrence maths lives in schedule-occurrence.ts; re-exported for existing callers.
export { nextRun, onceAt } from './schedule-occurrence.js';

/**
 * Keeps Schedule Trigger nodes of ACTIVE, PUBLISHED workflows registered.
 *  - BullScheduler: BullMQ job schedulers in Redis. Survives restarts, and each
 *    occurrence is one job, so only one worker fires it.
 *  - InProcessScheduler: timers in this process (single-process dev / tests).
 */
export type FireFn = (workflowId: string, nodeId: string, scheduledFor: string, occurrenceKey: string) => Promise<void>;

export interface Scheduler {
  readonly mode: 'in-process' | 'redis';
  /** Replace the schedules of a workflow with those in `version` (null = remove all). */
  sync(workflowId: string, version: WorkflowVersion | null): Promise<void>;
  startProcessing(fire: FireFn): void;
  close(): Promise<void>;
}

export function scheduleNodes(version: WorkflowVersion | null): { node: WorkflowNode; cfg: ScheduleConfig }[] {
  if (!version) return [];
  return version.nodes
    .filter((n) => n.type === 'trigger.schedule' && !n.disabled)
    .map((n) => ({ node: n, cfg: scheduleTriggerSchema.parse(n.config ?? {}) }));
}

/* ------------------------------------------------------------------ in-process */

export class InProcessScheduler implements Scheduler {
  readonly mode = 'in-process' as const;
  private timers = new Map<string, NodeJS.Timeout>();
  private fire: FireFn | null = null;

  async sync(workflowId: string, version: WorkflowVersion | null) {
    for (const [key, t] of this.timers) {
      if (key.startsWith(`${workflowId}:`)) {
        clearTimeout(t);
        this.timers.delete(key);
      }
    }
    for (const { node, cfg } of scheduleNodes(version)) this.arm(workflowId, node.id, cfg, Date.now());
  }

  private arm(workflowId: string, nodeId: string, cfg: ScheduleConfig, from: number) {
    const key = `${workflowId}:${nodeId}`;
    const at = nextRun(cfg, from);
    if (at === null) {
      this.timers.delete(key); // a "once" schedule that has already run / passed
      return;
    }
    const delay = Math.min(at - Date.now(), 2_147_000_000); // setTimeout max ~24.8 days
    const t = setTimeout(() => {
      if (at > Date.now() + 1000) return this.arm(workflowId, nodeId, cfg, Date.now()); // long delay re-arm
      this.arm(workflowId, nodeId, cfg, at);
      void this.fire?.(workflowId, nodeId, new Date(at).toISOString(), occurrenceKey(nodeId, at)).catch((e) => console.error('[scheduler]', e.message));
    }, Math.max(0, delay));
    t.unref();
    this.timers.set(key, t);
  }

  /** Test helper. */
  armed() {
    return [...this.timers.keys()];
  }

  startProcessing(fire: FireFn) {
    this.fire = fire;
  }

  async close() {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}

/* ------------------------------------------------------------------ BullMQ */

export const SCHEDULE_QUEUE = 'wb-schedules';

/**
 * The occurrence a BullMQ schedule job stands for. Uses the same key as the in-process timer
 * and /cron/run-schedules (not the BullMQ job id), so an occurrence that more than one of them
 * picks up is deduplicated instead of run twice.
 *
 * The slot is read from the job id, which BullMQ's Lua scripts set to `repeat:<schedulerId>:<slotMs>`
 * for every job-scheduler job: that is the value BullMQ itself scheduled. timestamp + opts.delay is
 * the fallback for other id shapes. (Checked on BullMQ 5.81.5 + Redis 7.4: promote() sets job.delay
 * to 0 but keeps opts.delay, so the fallback also gives the slot for a promoted job; the id is
 * preferred because it does not depend on that.)
 */
export function bullJobOccurrence(job: { id?: string | null; timestamp: number; opts: { delay?: number }; data: { nodeId: string; everyMs?: number | null } }) {
  const fromId = /^repeat:.+:(\d+)$/.exec(job.id ?? '');
  const planned = fromId ? Number(fromId[1]) : job.timestamp + (job.opts.delay ?? 0);
  const at = occurrenceFromPlanned(planned, job.data.everyMs);
  return { at, scheduledFor: new Date(at).toISOString(), key: occurrenceKey(job.data.nodeId, at) };
}

export class BullScheduler implements Scheduler {
  readonly mode = 'redis' as const;
  private queue: Queue;
  private worker: Worker | null = null;

  constructor(private connection: ConnectionOptions) {
    this.queue = new Queue(SCHEDULE_QUEUE, { connection });
    this.queue.on('error', (err) => console.error('[scheduler] Redis error:', err.message));
  }

  async sync(workflowId: string, version: WorkflowVersion | null) {
    await Promise.race([
      this.queue.waitUntilReady(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('The job queue (Redis) is not reachable. Is Redis running?')), 5000).unref()),
    ]);
    const prefix = `wf:${workflowId}:`;
    const wanted = scheduleNodes(version);
    const existing = (await this.queue.getJobSchedulers(0, -1)).filter((s) => s.key.startsWith(prefix));
    for (const s of existing) {
      if (!wanted.some((w) => `${prefix}${w.node.id}` === s.key)) await this.queue.removeJobScheduler(s.key);
    }
    for (const { node, cfg } of wanted) {
      const key = `${prefix}${node.id}`;
      let repeat: RepeatOptions;
      let every: number | null = null;
      if (cfg.mode === 'interval') {
        // Epoch-aligned slots, like the in-process timer and /cron/run-schedules.
        // Checked against BullMQ 5.81.5 (getJobSchedulerEveryNextMillis.lua): a NEW `every`
        // scheduler with no startDate/offset starts at `now` (runs at once) and then repeats every
        // N ms from there, i.e. slots are NOT epoch-aligned by default. With startDate it starts
        // at max(startDate, now); passing the next aligned slot makes the derived offset 0, so all
        // later slots (prev + every, and BullMQ's catch-up) stay aligned.
        every = intervalMs(cfg);
        const old = existing.find((s) => s.key === key);
        // startDate is only read when the scheduler has no previous slot. An existing scheduler
        // with the same `every` keeps its old (unaligned) slots on upsert, so drop and re-add it.
        if (old && old.every === every && typeof old.next === 'number' && old.next % every !== 0) await this.queue.removeJobScheduler(key);
        repeat = { every, startDate: intervalSlotAfter(every, Date.now()) };
      } else if (cfg.mode === 'once') {
        const at = nextRun(cfg, Date.now());
        if (at === null) {
          // Already passed: make sure nothing is left registered.
          if (existing.some((s) => s.key === key)) await this.queue.removeJobScheduler(key);
          continue;
        }
        repeat = { pattern: scheduleCron(cfg)!, tz: cfg.timezone, limit: 1, endDate: new Date(at + 60_000) };
      } else {
        repeat = { pattern: scheduleCron(cfg)!, tz: cfg.timezone };
      }
      await this.queue.upsertJobScheduler(key, repeat, {
        name: 'fire',
        data: { workflowId, nodeId: node.id, everyMs: every },
        opts: { removeOnComplete: 100, removeOnFail: 500 },
      });
    }
  }

  startProcessing(fire: FireFn) {
    this.worker = new Worker(
      SCHEDULE_QUEUE,
      async (job) => {
        const o = bullJobOccurrence(job);
        await fire(job.data.workflowId, job.data.nodeId, o.scheduledFor, o.key);
      },
      { connection: this.connection, concurrency: 5 },
    );
    this.worker.on('error', (err) => console.error('[scheduler] error', err.message));
  }

  async close() {
    await this.worker?.close();
    await this.queue.close();
  }
}
