import http from 'node:http';
import type { AddressInfo } from 'node:net';
import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WorkflowDefinition } from '@widebed/shared';
import { loadConfig } from '../src/config.js';
import { buildContext, startProcessing } from '../src/bootstrap.js';
import { createApp } from '../src/create-app.js';
import { createMemoryRepositories } from '../src/repositories/memory.js';
import type { TokenVerifier } from '../src/auth/verifier.js';
import type { StoredExecution } from '../src/repositories/types.js';
import { ExecutionService } from '../src/services/execution-service.js';
import { createLocalEventBus } from '../src/services/event-bus.js';
import type { ExecutionQueue } from '../src/services/queue.js';

/**
 * Phase 1 reliability fixes:
 *  - P1-1 Retry/Resume idempotency (execution-service.ts: retry(), resume())
 *  - P1-2 Atomic finalization (execution-service.ts: finalize(); repositories: finalizeIfNotTerminal())
 *  - P1-3 Redis queue reconciliation (execution-service.ts: reconcileQueue(); queue.ts: ExecutionQueue.has())
 */

describe('P1-1 / P1-2: through the API (in-process queue)', () => {
  let target: http.Server;
  let base = '';
  const hits: Record<string, number> = {};
  let flakyFixed = false;
  beforeAll(async () => {
    target = http.createServer((req, res) => {
      hits[req.url!] = (hits[req.url!] ?? 0) + 1;
      const fail = req.url === '/flaky' && !flakyFixed;
      res.writeHead(fail ? 500 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: !fail }));
    });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
  });
  afterAll(() => target.close());

  const verifier: TokenVerifier = { verify: async (t) => ({ uid: t.replace('tok-', ''), email: `${t.replace('tok-', '')}@widebed.com`, name: t, emailVerified: true }) };
  const repos = createMemoryRepositories();
  const ctx = buildContext(
    loadConfig({ NODE_ENV: 'test', FIREBASE_PROJECT_ID: 't', ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), SUPER_ADMIN_EMAILS: 'boss@widebed.com', HTTP_ALLOW_PRIVATE_NETWORKS: 'true', RATE_LIMIT_PER_MINUTE: '10000' } as any),
    repos,
    verifier,
  );
  startProcessing(ctx);
  const app = createApp(ctx);
  const as = (uid: string) => ({ Authorization: `Bearer tok-${uid}` });
  async function settle(id: string) {
    for (let i = 0; i < 150; i++) {
      const res = await request(app).get(`/api/executions/${id}`).set(as('boss'));
      if (['success', 'failed', 'cancelled'].includes(res.body.status)) return res.body;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('run did not finish');
  }

  async function makeWorkflow(name: string): Promise<string> {
    const wfId = (await request(app).post('/api/workflows').set(as('boss')).send({ name })).body.workflowId;
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 't', type: 'trigger.manual', name: 'Start', position: { x: 0, y: 0 }, config: {} },
        { id: 'a', type: 'data.httpRequest', name: 'Send', position: { x: 1, y: 0 }, config: { method: 'POST', url: `${base}/send`, bodyType: 'json', body: '{}' } },
        { id: 'b', type: 'data.httpRequest', name: 'Mark', position: { x: 2, y: 0 }, config: { method: 'POST', url: `${base}/flaky`, bodyType: 'json', body: '{}' } },
      ],
      connections: [
        { id: 'c1', source: 't', sourceHandle: 'main', target: 'a', targetHandle: 'main' },
        { id: 'c2', source: 'a', sourceHandle: 'main', target: 'b', targetHandle: 'main' },
      ],
      settings: {},
    };
    expect((await request(app).put(`/api/workflows/${wfId}/draft`).set(as('boss')).send({ definition })).status).toBe(200);
    expect((await request(app).post(`/api/workflows/${wfId}/publish`).set(as('boss'))).status).toBe(200);
    return wfId;
  }

  async function runToFailure(wfId: string): Promise<string> {
    const res = await request(app).post(`/api/workflows/${wfId}/run`).set(as('boss')).send({ mode: 'published', payload: {} });
    const exec = await settle(res.body.executionId);
    expect(exec.status).toBe('failed');
    return exec.executionId;
  }

  it('two concurrent Retry calls for the same failed execution create exactly one new execution (no duplicate side effects)', async () => {
    flakyFixed = false;
    const wfId = await makeWorkflow('retry-concurrency');
    const failedRun = await runToFailure(wfId);
    expect(hits['/send']).toBe(1);

    flakyFixed = true; // the retried run will now succeed all the way through
    const [r1, r2] = await Promise.all([ctx.executions.retry(failedRun, 'boss'), ctx.executions.retry(failedRun, 'boss')]);
    expect(r1.executionId).toBe(r2.executionId); // both resolved to the same resulting execution
    expect(r1.executionId).not.toBe(failedRun);

    const again = await settle(r1.executionId);
    expect(again.status).toBe('success');
    expect(again.retryOf).toBe(failedRun);
    // Exactly one retry actually ran the workflow: /send went from 1 (original run) to 2, not 3.
    expect(hits['/send']).toBe(2);
  });

  it('a repeated Retry call after the first retry has already completed returns the same execution, not a new one', async () => {
    flakyFixed = false;
    const wfId = await makeWorkflow('retry-repeat');
    const failedRun = await runToFailure(wfId);
    flakyFixed = true;
    const first = await ctx.executions.retry(failedRun, 'boss');
    await settle(first.executionId);
    const sendHitsAfterFirst = hits['/send'];

    const second = await ctx.executions.retry(failedRun, 'boss');
    expect(second.executionId).toBe(first.executionId);
    await new Promise((r) => setTimeout(r, 50)); // give a would-be duplicate run a chance to fire
    expect(hits['/send']).toBe(sendHitsAfterFirst); // no additional run happened
  });

  it('retrying two different failed executions is not globally deduplicated — legitimate future retries still work', async () => {
    flakyFixed = false;
    const wfId = await makeWorkflow('retry-distinct-sources');
    const failedA = await runToFailure(wfId);
    const failedB = await runToFailure(wfId); // a second, independent failed run of the same workflow
    expect(failedA).not.toBe(failedB);

    flakyFixed = true;
    const retryA = await ctx.executions.retry(failedA, 'boss');
    const retryB = await ctx.executions.retry(failedB, 'boss');
    expect(retryA.executionId).not.toBe(retryB.executionId); // distinct sources → distinct retries
    expect((await settle(retryA.executionId)).status).toBe('success');
    expect((await settle(retryB.executionId)).status).toBe('success');
  });

  it('two concurrent Resume calls for the same failed execution create exactly one new execution and do not repeat the already-finished step', async () => {
    flakyFixed = false;
    const wfId = await makeWorkflow('resume-concurrency');
    const failedRun = await runToFailure(wfId); // 'a' (send) succeeded, 'b' (flaky) failed
    const sendHitsBefore = hits['/send'];

    flakyFixed = true;
    const [r1, r2] = await Promise.all([ctx.executions.resume(failedRun, 'boss'), ctx.executions.resume(failedRun, 'boss')]);
    expect(r1.executionId).toBe(r2.executionId);

    const again = await settle(r1.executionId);
    expect(again.status).toBe('success');
    expect(again.resumedFrom).toBe(failedRun);
    expect(again.retryOf).toBe(failedRun);
    expect(hits['/send']).toBe(sendHitsBefore); // 'a' (send) was not re-run by either concurrent resume
  });

  it('Retry and Resume of the same failed execution remain distinct operations (different resulting executions)', async () => {
    flakyFixed = false;
    const wfId = await makeWorkflow('retry-vs-resume');
    const failedRun = await runToFailure(wfId);
    flakyFixed = true;
    const retried = await ctx.executions.retry(failedRun, 'boss');
    const resumed = await ctx.executions.resume(failedRun, 'boss');
    expect(retried.executionId).not.toBe(resumed.executionId);
    expect((await settle(retried.executionId)).resumedFrom).toBeFalsy();
    expect((await settle(resumed.executionId)).resumedFrom).toBe(failedRun);
  });

  it('finalize() never overwrites an already-terminal execution, and does not fire a duplicate failure alert', async () => {
    let failureCalls = 0;
    ctx.executions.onFailure(async () => {
      failureCalls++;
    });
    const id = 'exe_terminal_guard';
    const now = new Date().toISOString();
    await repos.executions.createIfAbsent({
      executionId: id, workflowId: 'w', workflowName: 'w', department: null, workflowVersion: null, workflowVersionId: null,
      isTestRun: true, status: 'success', triggerType: 'manual', initiatedBy: 'boss', idempotencyKey: null, retryOf: null,
      createdAt: now, startedAt: now, completedAt: now, duration: 0, errorSummary: null, stepCount: 1, triggerItems: [], triggerNodeId: 't',
    } as StoredExecution);

    const callsBefore = failureCalls;
    await ctx.executions.handleLost(id, 'late signal');
    const after = await repos.executions.get(id);
    expect(after!.status).toBe('success'); // not overwritten
    expect(failureCalls).toBe(callsBefore); // no failure alert for a run that already succeeded
  });

  it('two concurrent finalize() calls with different outcomes: exactly one wins and the stored state is consistent', async () => {
    const id = 'exe_race_outcomes';
    const startedAt = new Date().toISOString();
    await repos.executions.createIfAbsent({
      executionId: id, workflowId: 'w', workflowName: 'w', department: null, workflowVersion: null, workflowVersionId: null,
      isTestRun: true, status: 'running', triggerType: 'manual', initiatedBy: 'boss', idempotencyKey: null, retryOf: null,
      createdAt: startedAt, startedAt, completedAt: null, duration: null, errorSummary: null, stepCount: 0, triggerItems: [], triggerNodeId: 't',
    } as StoredExecution);

    const finalize = (ctx.executions as any).finalize.bind(ctx.executions);
    const [wonSuccess, wonFailed] = await Promise.all([
      finalize(id, 'success', null, startedAt, 2) as Promise<boolean>,
      finalize(id, 'failed', 'boom', startedAt, 2) as Promise<boolean>,
    ]);
    expect([wonSuccess, wonFailed].filter(Boolean)).toHaveLength(1); // exactly one finalize call actually wrote

    const final = await repos.executions.get(id);
    expect(['success', 'failed']).toContain(final!.status);
    if (final!.status === 'success') {
      expect(wonSuccess).toBe(true);
      expect(final!.errorSummary).toBeNull();
    } else {
      expect(wonFailed).toBe(true);
      expect(final!.errorSummary).toBe('boom');
    }
  });

  it('handleLost() racing a finalize() for the real outcome: only one terminal result is stored, and the failure alert fires only if the failure actually won', async () => {
    let failureCalls = 0;
    ctx.executions.onFailure(async () => {
      failureCalls++;
    });
    const id = 'exe_race_handlelost';
    const startedAt = new Date().toISOString();
    await repos.executions.createIfAbsent({
      executionId: id, workflowId: 'w', workflowName: 'w', department: null, workflowVersion: null, workflowVersionId: null,
      isTestRun: true, status: 'running', triggerType: 'manual', initiatedBy: 'boss', idempotencyKey: null, retryOf: null,
      createdAt: startedAt, startedAt, completedAt: null, duration: null, errorSummary: null, stepCount: 0, triggerItems: [], triggerNodeId: 't',
    } as StoredExecution);

    const callsBefore = failureCalls;
    const directFinalize = (ctx.executions as any).finalize.bind(ctx.executions);
    await Promise.all([
      ctx.executions.handleLost(id, 'stalled'),
      directFinalize(id, 'success', null, startedAt, 5),
    ]);

    const final = await repos.executions.get(id);
    expect(['success', 'failed']).toContain(final!.status);
    // Exactly one of the two outcomes is stored, and the failure alert count matches it 1:1.
    expect(failureCalls - callsBefore).toBe(final!.status === 'failed' ? 1 : 0);
  });
});

describe('P1-3: Redis queue reconciliation (no live Redis required)', () => {
  function fakeRedisQueue(hasJob: (id: string) => boolean): ExecutionQueue {
    return {
      mode: 'redis',
      async add() {},
      async remove() {
        return false;
      },
      async has(id: string) {
        return hasJob(id);
      },
      async stats() {
        return { waiting: 0, active: 0, concurrency: null };
      },
      startProcessing() {},
      async close() {},
    };
  }

  function buildService(queue: ExecutionQueue, repos = createMemoryRepositories()) {
    const svc = new ExecutionService({
      repos,
      registry: {} as any,
      bus: createLocalEventBus(),
      queue,
      http: {} as any,
      credentials: null,
      runCode: (async () => ({ output: null })) as any,
      timeoutMs: 5 * 60_000,
      waitMaxMs: 0,
    });
    return { svc, repos };
  }

  function seed(repos: ReturnType<typeof createMemoryRepositories>, id: string, overrides: Partial<StoredExecution>) {
    const now = new Date().toISOString();
    return repos.executions.createIfAbsent({
      executionId: id, workflowId: 'w', workflowName: 'w', department: null, workflowVersion: null, workflowVersionId: null,
      isTestRun: true, status: 'queued', triggerType: 'manual', initiatedBy: 'boss', idempotencyKey: null, retryOf: null,
      createdAt: now, startedAt: null, completedAt: null, duration: null, errorSummary: null, stepCount: 0, triggerItems: [], triggerNodeId: 't',
      ...overrides,
    } as StoredExecution);
  }

  it('is a no-op outside Redis mode', async () => {
    const { svc } = buildService({ mode: 'in-process' } as any);
    expect(await svc.reconcileQueue()).toEqual({ checked: 0, recovered: 0 });
  });

  it('marks a stale execution failed when Firestore shows it queued but BullMQ has no job for it (crash between the queued write and queue.add)', async () => {
    const { svc, repos } = buildService(fakeRedisQueue(() => false));
    const staleCreatedAt = new Date(Date.now() - 10 * 60_000).toISOString(); // well past timeoutMs + grace
    await seed(repos, 'exe_orphaned_queued', { status: 'queued', createdAt: staleCreatedAt });

    const result = await svc.reconcileQueue();
    expect(result).toEqual({ checked: 1, recovered: 1 });
    const after = await repos.executions.get('exe_orphaned_queued');
    expect(after!.status).toBe('failed');
    expect(after!.errorSummary).toMatch(/reconciliation/i);
  });

  it('leaves a stale execution alone when the queue still has a job for it (genuinely active, not interfered with)', async () => {
    const { svc, repos } = buildService(fakeRedisQueue(() => true));
    const staleCreatedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    await seed(repos, 'exe_still_active', { status: 'running', startedAt: staleCreatedAt, createdAt: staleCreatedAt });

    const result = await svc.reconcileQueue();
    expect(result).toEqual({ checked: 1, recovered: 0 });
    expect((await repos.executions.get('exe_still_active'))!.status).toBe('running');
  });

  it('does not touch an execution that is simply still within its time budget', async () => {
    const { svc, repos } = buildService(fakeRedisQueue(() => false));
    await seed(repos, 'exe_fresh', { status: 'queued', createdAt: new Date().toISOString() });

    const result = await svc.reconcileQueue();
    expect(result).toEqual({ checked: 1, recovered: 0 });
    expect((await repos.executions.get('exe_fresh'))!.status).toBe('queued');
  });

  it('skips an execution this very process is still actively running', async () => {
    const { svc, repos } = buildService(fakeRedisQueue(() => false));
    const staleCreatedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    await seed(repos, 'exe_local_active', { status: 'running', startedAt: staleCreatedAt, createdAt: staleCreatedAt });
    (svc as any).controllers.set('exe_local_active', new AbortController());

    const result = await svc.reconcileQueue();
    expect(result).toEqual({ checked: 1, recovered: 0 });
    expect((await repos.executions.get('exe_local_active'))!.status).toBe('running');
  });

  it('is safe when multiple reconciliation workers race on the same stale execution: exactly one of them recovers it', async () => {
    const repos = createMemoryRepositories();
    const { svc: worker1 } = buildService(fakeRedisQueue(() => false), repos);
    const { svc: worker2 } = buildService(fakeRedisQueue(() => false), repos);
    const staleCreatedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    await seed(repos, 'exe_double_reconcile', { status: 'queued', createdAt: staleCreatedAt });

    const [r1, r2] = await Promise.all([worker1.reconcileQueue(), worker2.reconcileQueue()]);
    expect(r1.recovered + r2.recovered).toBe(1); // exactly one recovery total, not zero and not two
    expect((await repos.executions.get('exe_double_reconcile'))!.status).toBe('failed');
  });

  it('reconciliation is idempotent: running it again after a recovery finds nothing left to do', async () => {
    const { svc, repos } = buildService(fakeRedisQueue(() => false));
    const staleCreatedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    await seed(repos, 'exe_idempotent', { status: 'queued', createdAt: staleCreatedAt });

    expect(await svc.reconcileQueue()).toEqual({ checked: 1, recovered: 1 });
    expect(await svc.reconcileQueue()).toEqual({ checked: 0, recovered: 0 }); // already terminal, no longer "open"
  });

  describe('child ("Run another workflow") executions', () => {
    it('does not incorrectly fail a child execution whose parent is still running, even though the child is stale and has no queue job (and this is unaffected by how long it has been running)', async () => {
      // The parent is a normal top-level execution, so it genuinely has a BullMQ job (has() is
      // true for it); the child was started with noQueue:true and never has one (has() is false).
      const { svc, repos } = buildService(fakeRedisQueue((id) => id === 'exe_parent_live'));
      const veryStale = new Date(Date.now() - 60 * 60_000).toISOString(); // an hour: "long-running", not just barely stale
      await seed(repos, 'exe_parent_live', { status: 'running', startedAt: veryStale, createdAt: veryStale });
      await seed(repos, 'exe_child_of_live_parent', {
        status: 'running', startedAt: veryStale, createdAt: veryStale, parentExecutionId: 'exe_parent_live',
      });

      const result = await svc.reconcileQueue();
      // Both are "checked" (scanned), but neither is recovered: the parent because it's a normal
      // active run, the child because its parent hasn't reached a terminal status yet.
      expect(result).toEqual({ checked: 2, recovered: 0 });
      expect((await repos.executions.get('exe_child_of_live_parent'))!.status).toBe('running');
      // The parent's own stored status was therefore never corrupted by a wrongly-failed child
      // (runChildWorkflow() re-reads the child's status and would otherwise throw CHILD_FAILED).
      expect((await repos.executions.get('exe_parent_live'))!.status).toBe('running');
    });

    it('still recovers a child once its parent has itself reached a terminal status (genuinely orphaned, safe to sweep)', async () => {
      const { svc, repos } = buildService(fakeRedisQueue(() => false));
      const stale = new Date(Date.now() - 10 * 60_000).toISOString();
      await seed(repos, 'exe_parent_done', { status: 'failed', startedAt: stale, createdAt: stale, completedAt: new Date().toISOString() });
      await seed(repos, 'exe_child_of_dead_parent', {
        status: 'running', startedAt: stale, createdAt: stale, parentExecutionId: 'exe_parent_done',
      });

      const result = await svc.reconcileQueue();
      expect(result).toEqual({ checked: 1, recovered: 1 }); // the already-terminal parent isn't in the "open" set
      expect((await repos.executions.get('exe_child_of_dead_parent'))!.status).toBe('failed');
    });

    it('recovers a genuinely orphaned child (its parent no longer exists at all)', async () => {
      const { svc, repos } = buildService(fakeRedisQueue(() => false));
      const stale = new Date(Date.now() - 10 * 60_000).toISOString();
      await seed(repos, 'exe_child_no_parent', { status: 'running', startedAt: stale, createdAt: stale, parentExecutionId: 'exe_never_existed' });

      const result = await svc.reconcileQueue();
      expect(result).toEqual({ checked: 1, recovered: 1 });
      expect((await repos.executions.get('exe_child_no_parent'))!.status).toBe('failed');
    });

    it('multiple reconciliation instances agree in skipping a live child (no false recovery under concurrency)', async () => {
      const repos = createMemoryRepositories();
      const hasJob = (id: string) => id === 'exe_parent_live_2';
      const { svc: worker1 } = buildService(fakeRedisQueue(hasJob), repos);
      const { svc: worker2 } = buildService(fakeRedisQueue(hasJob), repos);
      const veryStale = new Date(Date.now() - 60 * 60_000).toISOString();
      await seed(repos, 'exe_parent_live_2', { status: 'running', startedAt: veryStale, createdAt: veryStale });
      await seed(repos, 'exe_child_live_2', { status: 'running', startedAt: veryStale, createdAt: veryStale, parentExecutionId: 'exe_parent_live_2' });

      const [r1, r2] = await Promise.all([worker1.reconcileQueue(), worker2.reconcileQueue()]);
      expect(r1.recovered + r2.recovered).toBe(0);
      expect((await repos.executions.get('exe_child_live_2'))!.status).toBe('running');
    });
  });

  describe('per-execution error isolation', () => {
    it('logs and skips an execution whose queue lookup fails, but still processes the rest of the sweep', async () => {
      const repos = createMemoryRepositories();
      const queue = fakeRedisQueue((id) => {
        if (id === 'exe_boom') throw new Error('Redis hiccup');
        return false;
      });
      const { svc } = buildService(queue, repos);
      const stale = new Date(Date.now() - 10 * 60_000).toISOString();
      await seed(repos, 'exe_boom', { status: 'queued', createdAt: stale });
      await seed(repos, 'exe_fine', { status: 'queued', createdAt: stale });

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const result = await svc.reconcileQueue();

      expect(result).toEqual({ checked: 2, recovered: 1 }); // exe_fine recovered despite exe_boom's failure
      expect((await repos.executions.get('exe_boom'))!.status).toBe('queued'); // left alone, not corrupted
      expect((await repos.executions.get('exe_fine'))!.status).toBe('failed');
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('exe_boom'), expect.any(String));
      errorSpy.mockRestore();
    });
  });
});

/**
 * Independent-review remediation — Manual Retry must not blindly repeat a side effect (e.g. a
 * guest message) a failed run's earlier step already completed. Exercised through the real
 * execution path: a real workflow, run to a genuine failure, then retried through the real
 * ExecutionService.retry() — not a unit test of the guard in isolation.
 */
describe('Retry refuses to repeat a step that already sent a message (unless explicitly confirmed)', () => {
  function fakeHttp(handler: (req: { url: string }) => { status: number; body: unknown }) {
    const calls: { url: string }[] = [];
    return {
      calls,
      request: async (req: { url: string }) => {
        calls.push(req);
        const { status, body } = handler(req);
        return { status, statusText: '', headers: {}, body: JSON.stringify(body), url: req.url };
      },
    };
  }

  async function setup() {
    const verifier: TokenVerifier = { verify: async (t) => ({ uid: t.replace('tok-', ''), email: `${t.replace('tok-', '')}@widebed.com`, name: t, emailVerified: true }) };
    const repos = createMemoryRepositories();
    const client = fakeHttp((req) =>
      req.url.includes('leadconnectorhq.com')
        ? { status: 200, body: req.url.endsWith('/contacts/upsert') ? { contact: { id: 'c_1' } } : { messageId: 'm_1' } }
        : { status: 500, body: { ok: false } }, // the second step always fails
    );
    const config = loadConfig({ NODE_ENV: 'test', FIREBASE_PROJECT_ID: 't', ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), SUPER_ADMIN_EMAILS: 'boss@widebed.com', RATE_LIMIT_PER_MINUTE: '10000' } as any);
    const ctx = buildContext(config, repos, verifier, { httpOverride: client as any });
    startProcessing(ctx);
    const app = createApp(ctx);
    const as = (uid: string) => ({ Authorization: `Bearer tok-${uid}` });
    let user = await repos.users.get('boss');
    if (!user) {
      await repos.users.create({ uid: 'boss', name: 'Boss', email: 'boss@widebed.com', role: 'super_admin', department: null, status: 'active', createdAt: new Date().toISOString(), lastLoginAt: null });
      user = (await repos.users.get('boss'))!;
    }
    const cred = await ctx.credentials.createApiKey(user, { name: 'GoHighLevel', department: null, headerName: 'Authorization', value: 'Bearer pit-test', allowedDomains: ['services.leadconnectorhq.com'] });

    const wfId = (await request(app).post('/api/workflows').set(as('boss')).send({ name: 'send-then-fail' })).body.workflowId;
    const definition = {
      schemaVersion: 1,
      nodes: [
        { id: 't', type: 'trigger.manual', name: 'Start', position: { x: 0, y: 0 }, config: {} },
        { id: 'g', type: 'comm.ghlMessage', name: 'Send', position: { x: 1, y: 0 }, config: { channel: 'WhatsApp', to: 'phone', phone: '0123456789', locationId: 'loc_1', message: 'Hi', category: 'transactional', keepItem: false }, credentialId: cred.credentialId },
        { id: 'f', type: 'data.httpRequest', name: 'Then fail', position: { x: 2, y: 0 }, config: { method: 'POST', url: 'https://example.com/boom', bodyType: 'json', body: '{}' } },
      ],
      connections: [
        { id: 'c1', source: 't', sourceHandle: 'main', target: 'g', targetHandle: 'main' },
        { id: 'c2', source: 'g', sourceHandle: 'main', target: 'f', targetHandle: 'main' },
      ],
      settings: {},
    };
    expect((await request(app).put(`/api/workflows/${wfId}/draft`).set(as('boss')).send({ definition })).status).toBe(200);
    expect((await request(app).post(`/api/workflows/${wfId}/publish`).set(as('boss'))).status).toBe(200);

    const run = await request(app).post(`/api/workflows/${wfId}/run`).set(as('boss')).send({ mode: 'published', payload: {} });
    let exec: any;
    for (let i = 0; i < 150; i++) {
      exec = (await request(app).get(`/api/executions/${run.body.executionId}`).set(as('boss'))).body;
      if (['success', 'failed', 'cancelled'].includes(exec.status)) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(exec.status).toBe('failed');
    const sendCalls = () => client.calls.filter((c) => c.url.endsWith('/conversations/messages')).length;
    expect(sendCalls()).toBe(1); // the message really did go out once, before the second step failed
    return { ctx, executionId: exec.executionId as string, sendCalls };
  }

  it('refuses a blind Retry (409) once a message has already been sent, and never re-sends it', async () => {
    const { ctx, executionId, sendCalls } = await setup();
    await expect(ctx.executions.retry(executionId, 'boss')).rejects.toMatchObject({ status: 409, details: { code: 'DUPLICATE_SIDE_EFFECT' } });
    expect(sendCalls()).toBe(1); // still just the one send from the original run — retry never ran
  });

  async function settleViaRepos(ctx: ReturnType<typeof buildContext>, id: string) {
    for (let i = 0; i < 150; i++) {
      const e = await ctx.repos.executions.get(id);
      if (e && ['success', 'failed', 'cancelled'].includes(e.status)) return e;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('run did not finish');
  }

  it('proceeds (and does re-send) once the caller explicitly confirms it understands the message will repeat', async () => {
    const { ctx, executionId, sendCalls } = await setup();
    const result = await ctx.executions.retry(executionId, 'boss', true);
    expect(result.executionId).not.toBe(executionId);
    await settleViaRepos(ctx, result.executionId);
    expect(sendCalls()).toBe(2); // the explicit override did what it says: it ran the step again
  });

  it('resume (which skips the already-finished step) is unaffected — it never needs the override', async () => {
    const { ctx, executionId, sendCalls } = await setup();
    const result = await ctx.executions.resume(executionId, 'boss');
    expect(result.executionId).not.toBe(executionId);
    await settleViaRepos(ctx, result.executionId);
    expect(sendCalls()).toBe(1); // resume does not repeat the step that already sent the message
  });
});
