import crypto from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { WorkflowDefinition, WorkflowNode } from '@widebed/shared';
import { loadConfig } from '../src/config.js';
import { buildContext, startProcessing } from '../src/bootstrap.js';
import { createApp } from '../src/create-app.js';
import { createMemoryRepositories } from '../src/repositories/memory.js';
import type { TokenVerifier } from '../src/auth/verifier.js';
import { runDueSchedules, withTimeout } from '../src/services/schedule-tick.js';
import { CRON_HEARTBEAT_KEY } from '../src/services/attention.js';
import { keepAlive } from '../src/lib/keep-alive.js';

/**
 * The outside timer (cron-job.org) gives up after 30 seconds. /cron/run-schedules must answer
 * well before that, record its visit first, and let long runs finish in the background.
 */

const SECRET = 'test-cron-secret-0123456789abcdef';
const verifier: TokenVerifier = {
  async verify(token) {
    if (token !== 'tok-boss') throw new Error('bad token');
    return { uid: 'boss', email: 'boss@widebed.com', name: 'boss', emailVerified: false };
  },
};
const as = { Authorization: 'Bearer tok-boss' };
const config = loadConfig({
  NODE_ENV: 'test',
  FIREBASE_PROJECT_ID: 'widebed-automation',
  ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
  PUBLIC_BASE_URL: 'https://automation.test',
  RATE_LIMIT_PER_MINUTE: '10000',
  CRON_SECRET: SECRET,
  CRON_WAIT_SECONDS: '10',
  CRON_ANSWER_SECONDS: '1',
} as any);
const repos = createMemoryRepositories();
const ctx = buildContext(config, repos, verifier);
startProcessing(ctx);
const app = createApp(ctx);

const n = (id: string, type: string, cfg: Record<string, unknown> = {}): WorkflowNode => ({ id, type, name: id, position: { x: 0, y: 0 }, config: cfg });

beforeAll(async () => {
  await repos.users.create({ uid: 'boss', name: 'boss', email: 'boss@widebed.com', role: 'super_admin', department: null, status: 'active', createdAt: new Date().toISOString(), lastLoginAt: null });
});

describe('helpers', () => {
  it('withTimeout gives the fallback when the work is too slow', async () => {
    expect(await withTimeout(new Promise(() => undefined), 20, 'late')).toBe('late');
    expect(await withTimeout(Promise.resolve('on time'), 1000, 'late')).toBe('on time');
  });

  it('keepAlive hands the work to Vercel when it runs there', async () => {
    const key = Symbol.for('@vercel/request-context');
    const given: Promise<unknown>[] = [];
    (globalThis as any)[key] = { get: () => ({ waitUntil: (p: Promise<unknown>) => given.push(p) }) };
    try {
      expect(keepAlive(Promise.resolve(1))).toBe('waitUntil');
      expect(given).toHaveLength(1);
    } finally {
      delete (globalThis as any)[key];
    }
    expect(keepAlive(Promise.reject(new Error('ignored')))).toBe('background');
  });
});

describe('/cron/run-schedules answers quickly', () => {
  it('records the visit even when the work after it fails', async () => {
    const spy = vi.spyOn(repos.workflows, 'listActive').mockRejectedValueOnce(new Error('Firestore is down'));
    const before = Date.now();
    const res = await request(app).get('/cron/run-schedules').query({ key: SECRET });
    spy.mockRestore();
    expect(res.status).toBe(500);
    const hb = await repos.settings.get<{ lastCheckAt: string }>(CRON_HEARTBEAT_KEY);
    expect(Date.parse(hb!.lastCheckAt)).toBeGreaterThanOrEqual(before - 5);
  });

  it('does not wait for stuck-run clean-up that hangs', async () => {
    const spy = vi.spyOn(ctx.executions, 'failAbandoned').mockReturnValueOnce(new Promise(() => undefined));
    const t = Date.now();
    const r = await runDueSchedules(ctx, { catchUpMs: 60_000, waitMs: 0, cleanupMs: 50 });
    spy.mockRestore();
    expect(r.closedStuckRuns).toBe(0);
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it('answers within the answer time while a long run goes on, and never waits on a run started earlier', async () => {
    // A schedule every minute whose run takes 3 seconds (longer than the 1-second answer time).
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [n('s', 'trigger.schedule', { mode: 'interval', every: 1, unit: 'minutes' }), n('w', 'logic.wait', { amount: 3, unit: 'seconds' })],
      connections: [{ id: 's-w', source: 's', sourceHandle: 'main', target: 'w', targetHandle: 'main' }],
    };
    const id = (await request(app).post('/api/workflows').set(as).send({ name: 'slow' })).body.workflowId;
    await request(app).put(`/api/workflows/${id}/draft`).set(as).send({ definition: def });
    // Publish a little in the past so this minute's occurrence counts as after publishing.
    await request(app).post(`/api/workflows/${id}/publish`).set(as);
    await request(app).post(`/api/workflows/${id}/activate`).set(as);
    const realGet = repos.versions.get.bind(repos.versions);
    const versionsSpy = vi.spyOn(repos.versions, 'get').mockImplementation(async (vid) => {
      const v = await realGet(vid);
      return v ? { ...v, publishedAt: new Date(Date.now() - 5 * 60_000).toISOString() } : v;
    });

    let t = Date.now();
    const first = await request(app).get('/cron/run-schedules').query({ key: SECRET });
    const firstMs = Date.now() - t;
    expect(first.status).toBe(200);
    const mine = first.body.runs.filter((r: any) => r.workflowId === id);
    expect(mine).toHaveLength(1);
    expect(mine[0].alreadyStarted).toBe(false);
    expect(first.body.stillRunning).toBeGreaterThanOrEqual(1);
    expect(firstMs).toBeLessThan(2500); // answered after ~1 s, not after the 3-second run

    // The next call finds the same occurrence already started: it answers at once.
    t = Date.now();
    const second = await request(app).get('/cron/run-schedules').query({ key: SECRET });
    expect(second.body.runs.filter((r: any) => r.workflowId === id)[0].alreadyStarted).toBe(true);
    expect(Date.now() - t).toBeLessThan(800);

    // The run still finishes in the background.
    let status = '';
    for (let i = 0; i < 100 && status !== 'success'; i++) {
      status = (await repos.executions.get(mine[0].executionId))!.status;
      await new Promise((r) => setTimeout(r, 50));
    }
    versionsSpy.mockRestore();
    expect(status).toBe('success');
  });
});
