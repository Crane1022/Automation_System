import http from 'node:http';
import type { AddressInfo } from 'node:net';
import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDefaultRegistry } from '@widebed/nodes';
import { runWorkflow, type RunResult } from '@widebed/engine';
import { searchQuery, searchTokensOf, type WorkflowDefinition } from '@widebed/shared';
import { loadConfig } from '../src/config.js';
import { buildContext, startProcessing } from '../src/bootstrap.js';
import { createApp } from '../src/create-app.js';
import { createMemoryRepositories } from '../src/repositories/memory.js';
import type { TokenVerifier } from '../src/auth/verifier.js';
import type { StoredExecution } from '../src/repositories/types.js';
import { keepForLater } from '../src/services/execution-service.js';

/** Improvements batch 3: search inside runs, re-run from the failed step. */

describe('search tokens', () => {
  it('keeps phones in both Malaysian forms, emails, codes and names', () => {
    const t = searchTokensOf({ phone: '012-345 6789', other: '+60 19-888 7777', email: 'Ana.Lee@Example.com', booking: 'WB-1029', unit: 'B-12-03', name: 'Ana Lee', n: 42 });
    for (const x of ['0123456789', '60123456789', '60198887777', '0198887777', 'ana.lee@example.com', 'wb-1029', 'wb1029', 'b-12-03', 'b1203', 'ana', 'lee']) expect(t).toContain(x);
    expect(t).not.toContain('42');
  });

  it('turns a search into the most specific token plus the rest', () => {
    expect(searchQuery('60123456789')).toEqual({ lookup: '60123456789', all: ['60123456789'] });
    expect(searchQuery('Ana WB-1029')).toEqual({ lookup: 'wb-1029', all: ['ana', 'wb-1029', 'wb1029'] });
    expect(searchQuery('  ')).toBeNull();
  });

  it('never makes secret-looking fields searchable, and keeps results only for failed published runs', () => {
    const exec = { triggerItems: [{ json: { password: 'Sup3rSecret99', phone: '0123456789' } }], isTestRun: false, untilNodeId: null } as unknown as StoredExecution;
    const failed: RunResult = { status: 'failed', error: { message: 'x' }, failedNodeId: 'b', outputs: { t: { main: [{ json: { a: 1 } }] } }, steps: [{ nodeId: 't', status: 'success' } as any, { nodeId: 'b', status: 'failed' } as any] };
    const kept = keepForLater(exec, failed);
    expect(kept.searchTokens).toContain('0123456789');
    expect(kept.searchTokens!.join(' ')).not.toMatch(/sup3rsecret99/);
    expect(JSON.parse(kept.resumeJson!)).toEqual({ t: { main: [{ json: { a: 1 } }] } });
    expect(keepForLater({ ...exec, isTestRun: true } as StoredExecution, failed).resumeJson).toBeUndefined();
    expect(keepForLater(exec, { ...failed, status: 'success' }).resumeJson).toBeUndefined();
  });
});

describe('engine: reuse the results of an earlier run', () => {
  it('takes over finished steps without running them again', async () => {
    const registry = createDefaultRegistry();
    let calls = 0;
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 't', type: 'trigger.manual', name: 'Start', position: { x: 0, y: 0 }, config: {} },
        { id: 'h', type: 'data.httpRequest', name: 'Send', position: { x: 1, y: 0 }, config: { method: 'POST', url: 'https://x.test/send' } },
        { id: 'e', type: 'data.editFields', name: 'After', position: { x: 2, y: 0 }, config: { fields: [{ key: 'done', value: 'yes {{ $json.sent }}' }] } },
      ],
      connections: [
        { id: 'c1', source: 't', sourceHandle: 'main', target: 'h', targetHandle: 'main' },
        { id: 'c2', source: 'h', sourceHandle: 'main', target: 'e', targetHandle: 'main' },
      ],
    };
    const r = await runWorkflow({
      executionId: 'e2', workflowId: 'w', definition, registry, triggerItems: [{ json: {} }],
      services: { http: { request: async () => (calls++, { status: 200, statusText: '', headers: {}, body: '{}', url: '' }) } },
      reuse: { t: { main: [{ json: {} }] }, h: { main: [{ json: { sent: 1 } }] } },
    });
    expect(r.status).toBe('success');
    expect(calls).toBe(0);
    expect(r.outputs.e!.main![0]!.json).toEqual({ sent: 1, done: 'yes 1' });
    expect((r.steps.find((s) => s.nodeId === 'h')!.outputData as any).reusedFromEarlierRun).toBe(true);
  });
});

describe('through the API', () => {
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

  let wfId = '';
  let failedRun = '';
  beforeAll(async () => {
    await request(app).get('/api/me').set(as('boss'));
    await repos.users.create({ uid: 'emp', name: 'Emp', email: 'emp@widebed.com', role: 'employee', department: 'Ops', status: 'active', createdAt: new Date().toISOString(), lastLoginAt: null });
    wfId = (await request(app).post('/api/workflows').set(as('boss')).send({ name: 'Check-in emails' })).body.workflowId;
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 't', type: 'trigger.manual', name: 'Start', position: { x: 0, y: 0 }, config: {} },
        { id: 'a', type: 'data.httpRequest', name: 'Send email', position: { x: 1, y: 0 }, config: { method: 'POST', url: `${base}/send`, bodyType: 'json', body: '{}' } },
        { id: 'b', type: 'data.httpRequest', name: 'Mark sent', position: { x: 2, y: 0 }, config: { method: 'POST', url: `${base}/flaky`, bodyType: 'json', body: '{}' } },
      ],
      connections: [
        { id: 'c1', source: 't', sourceHandle: 'main', target: 'a', targetHandle: 'main' },
        { id: 'c2', source: 'a', sourceHandle: 'main', target: 'b', targetHandle: 'main' },
      ],
      settings: {},
    };
    expect((await request(app).put(`/api/workflows/${wfId}/draft`).set(as('boss')).send({ definition })).status).toBe(200);
    expect((await request(app).post(`/api/workflows/${wfId}/publish`).set(as('boss'))).status).toBe(200);
    const res = await request(app).post(`/api/workflows/${wfId}/run`).set(as('boss')).send({ mode: 'published', payload: { guest: 'Ana Lee', phone: '012-345 6789', email: 'ana@example.com', booking: 'WB-1029' } });
    const exec = await settle(res.body.executionId);
    expect(exec.status).toBe('failed');
    failedRun = exec.executionId;
  });

  it('finds a run by phone (either form), email, booking code or name', async () => {
    for (const q of ['60123456789', '012-345 6789', 'ana@example.com', 'WB-1029', 'wb1029', 'Ana Lee']) {
      const res = await request(app).get('/api/executions').set(as('boss')).query({ search: q });
      expect(res.status).toBe(200);
      expect(res.body.items.map((e: any) => e.executionId)).toEqual([failedRun]);
    }
    expect((await request(app).get('/api/executions').set(as('boss')).query({ search: 'Ana Tan' })).body.items).toEqual([]);
    expect((await request(app).get('/api/executions').set(as('boss')).query({ search: '0123456789', status: 'success' })).body.items).toEqual([]);
    const item = (await request(app).get('/api/executions').set(as('boss')).query({ search: 'ana@example.com' })).body.items[0];
    expect(item.searchTokens).toBeUndefined();
    expect(item.resumeJson).toBeUndefined();
  });

  it('only finds runs the person may see', async () => {
    expect((await request(app).get('/api/executions').set(as('emp')).query({ search: '0123456789' })).body.items).toEqual([]);
  });

  it('starts again from the failed step without repeating the finished steps', async () => {
    const before = (await request(app).get(`/api/executions/${failedRun}`).set(as('boss'))).body;
    expect(before.resumable).toBe(true);
    expect(hits['/send']).toBe(1);
    flakyFixed = true;
    const res = await request(app).post(`/api/executions/${failedRun}/resume`).set(as('boss'));
    expect(res.status).toBe(202);
    const again = await settle(res.body.executionId);
    expect(again.status).toBe('success');
    expect(again.resumedFrom).toBe(failedRun);
    expect(again.retryOf).toBe(failedRun);
    expect(hits['/send']).toBe(1); // the email step did not run again
    expect(hits['/flaky']).toBe(2);
    expect(again.steps.find((s: any) => s.nodeId === 'a').outputData.reusedFromEarlierRun).toBe(true);
    expect((await request(app).post(`/api/executions/${again.executionId}/resume`).set(as('boss'))).status).toBe(409);
  });

  it('refuses test runs', async () => {
    flakyFixed = false;
    const res = await request(app).post(`/api/workflows/${wfId}/run`).set(as('boss')).send({ mode: 'draft' });
    const exec = await settle(res.body.executionId);
    expect(exec.status).toBe('failed');
    expect(exec.resumable).toBe(false);
    expect((await request(app).post(`/api/executions/${exec.executionId}/resume`).set(as('boss'))).status).toBe(409);
  });
});
