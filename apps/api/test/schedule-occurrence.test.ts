import crypto from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WorkflowDefinition, WorkflowNode, WorkflowVersion } from '@widebed/shared';
import { scheduleTriggerSchema } from '@widebed/nodes';
import { loadConfig } from '../src/config.js';
import { buildContext, startProcessing } from '../src/bootstrap.js';
import { createApp } from '../src/create-app.js';
import { createMemoryRepositories } from '../src/repositories/memory.js';
import type { TokenVerifier } from '../src/auth/verifier.js';
import { InProcessScheduler, bullJobOccurrence, nextRun } from '../src/services/scheduler.js';
import { lastRun, runDueSchedules } from '../src/services/schedule-tick.js';
import { occurrenceKey } from '../src/services/schedule-occurrence.js';

/**
 * Regression: the in-process timer, the BullMQ worker and /cron/run-schedules must name the same
 * scheduled occurrence identically, so whichever fires second is deduplicated (same execution id).
 * Before the fix the in-process timer counted intervals from sync time and BullMQ used its job id.
 */

const cfg = (c: Record<string, unknown>) => scheduleTriggerSchema.parse({ timezone: 'Asia/Kuala_Lumpur', ...c });
const n = (id: string, type: string, c: Record<string, unknown> = {}): WorkflowNode => ({ id, type, name: id, position: { x: 0, y: 0 }, config: c });
const versionWith = (schedule: Record<string, unknown>): WorkflowVersion =>
  ({ versionId: 'v1', workflowId: 'wf', versionNumber: 1, nodes: [n('s', 'trigger.schedule', schedule)], connections: [] }) as unknown as WorkflowVersion;

afterEach(() => {
  vi.useRealTimers();
});

describe('interval occurrences are epoch-aligned everywhere', () => {
  const every15 = cfg({ mode: 'interval', every: 15, unit: 'minutes' });
  const at = (iso: string) => Date.parse(iso);

  it('nextRun and lastRun agree on the same slots, whatever the starting moment', () => {
    // Sync at 01:07:13 → next slot 01:15 (not 01:22:13 as before).
    expect(new Date(nextRun(every15, at('2026-11-20T01:07:13Z'))!).toISOString()).toBe('2026-11-20T01:15:00.000Z');
    // Exactly on a slot → the following slot (strictly after).
    expect(new Date(nextRun(every15, at('2026-11-20T01:15:00Z'))!).toISOString()).toBe('2026-11-20T01:30:00.000Z');
    // The tick a few minutes after the slot picks that same slot.
    expect(lastRun(every15, at('2026-11-20T01:19:00Z'))).toBe(nextRun(every15, at('2026-11-20T01:07:13Z')));
    const daily = cfg({ mode: 'interval', every: 1, unit: 'days' });
    expect(new Date(nextRun(daily, at('2026-11-20T13:00:00Z'))!).toISOString()).toBe('2026-11-21T00:00:00.000Z');
  });

  it('the in-process timer fires the slot (and key) that /cron/run-schedules would pick', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(at('2026-11-20T01:07:13Z'));
    const fired: { scheduledFor: string; key: string }[] = [];
    const s = new InProcessScheduler();
    s.startProcessing(async (_wf, _node, scheduledFor, key) => void fired.push({ scheduledFor, key }));
    await s.sync('wf', versionWith({ mode: 'interval', every: 15, unit: 'minutes' }));
    await vi.advanceTimersByTimeAsync(16 * 60_000); // to 01:23:13 → one slot (01:15) passed
    await s.close();
    expect(fired).toEqual([{ scheduledFor: '2026-11-20T01:15:00.000Z', key: occurrenceKey('s', at('2026-11-20T01:15:00Z')) }]);
    expect(fired[0]!.key).toBe(occurrenceKey('s', lastRun(every15, at('2026-11-20T01:23:13Z'))!));
  });

  it('a BullMQ job maps to the same key, even when BullMQ created it late', () => {
    const slot = at('2026-11-20T01:15:00Z');
    const every = 15 * 60_000;
    // On time: timestamp + delay is the slot.
    expect(bullJobOccurrence({ timestamp: slot - 5000, opts: { delay: 5000 }, data: { nodeId: 's', everyMs: every } }).key).toBe(occurrenceKey('s', slot));
    // Late (delay clamped to 0): snapped down to the slot, like lastRun.
    const late = bullJobOccurrence({ timestamp: slot + 42_000, opts: { delay: 0 }, data: { nodeId: 's', everyMs: every } });
    expect(late).toEqual({ at: slot, scheduledFor: new Date(slot).toISOString(), key: occurrenceKey('s', lastRun(every15, slot + 42_000)!) });
    // The slot in BullMQ's job id wins over timestamp + delay when they disagree.
    const promoted = bullJobOccurrence({ id: `repeat:wf:abc:s:${slot}`, timestamp: slot - 50_000, opts: { delay: 0 }, data: { nodeId: 's', everyMs: every } });
    expect(promoted.key).toBe(occurrenceKey('s', slot));
    // Cron/once jobs: the planned time is already the occurrence.
    const daily9 = cfg({ mode: 'daily', time: '09:00' });
    const nine = lastRun(daily9, at('2026-11-20T01:03:00Z'))!;
    expect(bullJobOccurrence({ timestamp: nine - 1000, opts: { delay: 1000 }, data: { nodeId: 's', everyMs: null } }).key).toBe(occurrenceKey('s', nine));
  });
});

describe('one occurrence runs once across in-process timer, BullMQ worker and /cron/run-schedules', () => {
  const verifier: TokenVerifier = {
    async verify() {
      return { uid: 'boss', email: 'boss@widebed.com', name: 'boss', emailVerified: false };
    },
  };
  const as = { Authorization: 'Bearer x' };
  const repos = createMemoryRepositories();
  const ctx = buildContext(
    loadConfig({ NODE_ENV: 'test', FIREBASE_PROJECT_ID: 'widebed-automation', ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), PUBLIC_BASE_URL: 'https://automation.test', RATE_LIMIT_PER_MINUTE: '10000', CRON_SECRET: 'test-cron-secret-0123456789abcdef', CRON_WAIT_SECONDS: '5' } as any),
    repos,
    verifier,
  );
  startProcessing(ctx);
  const app = createApp(ctx);

  beforeAll(async () => {
    await repos.users.create({ uid: 'boss', name: 'boss', email: 'boss@widebed.com', role: 'super_admin', department: null, status: 'active', createdAt: new Date().toISOString(), lastLoginAt: null });
  });

  it('deduplicates the same interval slot fired by all three paths', async () => {
    const schedule = { mode: 'interval', every: 1, unit: 'minutes' };
    const def: WorkflowDefinition = { schemaVersion: 1, nodes: [n('s', 'trigger.schedule', schedule)], connections: [] };
    const id = (await request(app).post('/api/workflows').set(as).send({ name: 'every-minute-dedup' })).body.workflowId as string;
    await request(app).put(`/api/workflows/${id}/draft`).set(as).send({ definition: def });
    await request(app).post(`/api/workflows/${id}/publish`).set(as);
    await request(app).post(`/api/workflows/${id}/activate`).set(as);
    await ctx.scheduler.sync(id, null); // this test drives the timer itself; keep the app's real one quiet
    const wf = (await repos.workflows.get(id))!;
    const version = (await repos.versions.get(wf.publishedVersionId!))!;

    // 1) The in-process timer, armed now, fires the next slot.
    const fakeNow = Date.now() + 2 * 60_000; // well after publishing
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(fakeNow);
    const captured: [string, string, string, string][] = [];
    const timer = new InProcessScheduler();
    timer.startProcessing(async (...a) => void captured.push(a));
    await timer.sync(id, version);
    await vi.advanceTimersByTimeAsync(60_000);
    await timer.close();
    vi.useRealTimers();
    expect(captured).toHaveLength(1);
    const [, nodeId, scheduledFor, key] = captured[0]!;
    const slot = Date.parse(scheduledFor);
    const first = await ctx.executions.fireSchedule(id, nodeId, scheduledFor, key);
    expect(first?.deduplicated).toBe(false);

    // 2) A BullMQ worker picking up the same slot (late) lands on the same execution.
    const bull = bullJobOccurrence({ timestamp: slot + 3000, opts: { delay: 0 }, data: { nodeId: 's', everyMs: 60_000 } });
    const second = await ctx.executions.fireSchedule(id, 's', bull.scheduledFor, bull.key);
    expect(second).toEqual({ executionId: first!.executionId, deduplicated: true });

    // 3) The outside timer link, called 30 s after the slot, sees it as already started.
    const tick = await runDueSchedules(ctx, { now: slot + 30_000, catchUpMs: 3 * 3_600_000, waitMs: 0 });
    const mine = tick.runs.filter((r) => r.workflowId === id);
    expect(mine).toEqual([expect.objectContaining({ executionId: first!.executionId, alreadyStarted: true, scheduledFor })]);

    const list = await request(app).get('/api/executions').query({ workflowId: id }).set(as);
    expect(list.body.items).toHaveLength(1);
    await request(app).post(`/api/workflows/${id}/deactivate`).set(as);
  });
});
