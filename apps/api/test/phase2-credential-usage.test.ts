import http from 'node:http';
import type { AddressInfo } from 'node:net';
import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@widebed/shared';
import { loadConfig } from '../src/config.js';
import { buildContext, startProcessing } from '../src/bootstrap.js';
import { createApp } from '../src/create-app.js';
import { createMemoryRepositories } from '../src/repositories/memory.js';
import type { TokenVerifier } from '../src/auth/verifier.js';

/**
 * Phase 2 F2 — credential usage tracking: every execution that actually uses a credential
 * records a {credentialId, workflowId, executionId, success} row (never the secret itself),
 * deduped to one row per credential per execution.
 */

describe('F2 — credential usage tracking', () => {
  let target: http.Server;
  let base = '';
  beforeAll(async () => {
    target = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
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
    {
      credentialOverrides: {
        aiFetch: async (_url, init) => {
          const body = JSON.parse(init.body ?? '{}');
          return { status: 200, json: { model: body.model, choices: [{ message: { content: JSON.stringify({ answer: 'done' }) } }] } };
        },
      },
    },
  );
  startProcessing(ctx);
  const app = createApp(ctx);
  const as = (uid: string) => ({ Authorization: `Bearer tok-${uid}` });

  beforeAll(async () => {
    await repos.users.create({ uid: 'sales', name: 'SALES', email: 'sales@widebed.com', role: 'department_manager', department: 'Sales', status: 'active', createdAt: new Date().toISOString(), lastLoginAt: null });
  });

  async function settle(id: string) {
    for (let i = 0; i < 150; i++) {
      const res = await request(app).get(`/api/executions/${id}`).set(as('boss'));
      if (['success', 'failed', 'cancelled'].includes(res.body.status)) return res.body;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('run did not finish');
  }

  async function makeKey(name: string, value: string): Promise<string> {
    const created = await request(app).post('/api/credentials/api-key').set(as('boss')).send({ name, headerName: 'X-API-Key', value, allowedDomains: ['127.0.0.1'] });
    expect(created.status).toBe(201);
    return created.body.credentialId;
  }

  async function makeWorkflow(name: string, credentialId: string, nodeCount: 1 | 2): Promise<string> {
    const wfId = (await request(app).post('/api/workflows').set(as('boss')).send({ name })).body.workflowId;
    const nodes: WorkflowDefinition['nodes'] = [{ id: 't', type: 'trigger.manual', name: 'Start', position: { x: 0, y: 0 }, config: {} }];
    const connections: WorkflowDefinition['connections'] = [];
    let prev = 't';
    for (let i = 0; i < nodeCount; i++) {
      const id = `call${i}`;
      nodes.push({ id, type: 'data.httpRequest', name: `Call ${i}`, position: { x: i + 1, y: 0 }, config: { method: 'GET', url: `${base}/ping`, auth: credentialId } });
      connections.push({ id: `c${i}`, source: prev, sourceHandle: 'main', target: id, targetHandle: 'main' });
      prev = id;
    }
    const definition: WorkflowDefinition = { schemaVersion: 1, nodes, connections, settings: {} };
    expect((await request(app).put(`/api/workflows/${wfId}/draft`).set(as('boss')).send({ definition })).status).toBe(200);
    expect((await request(app).post(`/api/workflows/${wfId}/publish`).set(as('boss'))).status).toBe(200);
    return wfId;
  }

  it('records a usage row (never the secret) when an execution successfully uses a credential', async () => {
    const credentialId = await makeKey('Usage test key', 'super-secret-value-1');
    const wfId = await makeWorkflow('usage-success', credentialId, 1);
    const run = await request(app).post(`/api/workflows/${wfId}/run`).set(as('boss')).send({ mode: 'published', payload: {} });
    const exec = await settle(run.body.executionId);
    expect(exec.status).toBe('success');

    const usage = await repos.credentialUsage.listForCredential(credentialId, 50);
    expect(usage.items).toHaveLength(1);
    expect(usage.items[0]).toMatchObject({ credentialId, workflowId: wfId, executionId: run.body.executionId, success: true });
    expect(JSON.stringify(usage.items[0])).not.toContain('super-secret-value-1');
  });

  it('records success:false when the credential is rejected (disabled) at use time', async () => {
    const credentialId = await makeKey('Usage test disabled', 'super-secret-value-2');
    await request(app).post(`/api/credentials/${credentialId}/disable`).set(as('boss'));
    const wfId = await makeWorkflow('usage-disabled', credentialId, 1);
    const run = await request(app).post(`/api/workflows/${wfId}/run`).set(as('boss')).send({ mode: 'published', payload: {} });
    const exec = await settle(run.body.executionId);
    expect(exec.status).toBe('failed');

    const usage = await repos.credentialUsage.listForCredential(credentialId, 50);
    expect(usage.items).toHaveLength(1);
    expect(usage.items[0]).toMatchObject({ credentialId, executionId: run.body.executionId, success: false });
  });

  it('dedupes: the same credential used by two nodes in one execution writes only one usage row', async () => {
    const credentialId = await makeKey('Usage test dedupe', 'super-secret-value-3');
    const wfId = await makeWorkflow('usage-dedupe', credentialId, 2);
    const run = await request(app).post(`/api/workflows/${wfId}/run`).set(as('boss')).send({ mode: 'published', payload: {} });
    const exec = await settle(run.body.executionId);
    expect(exec.status).toBe('success');

    const usage = await repos.credentialUsage.listForCredential(credentialId, 50);
    expect(usage.items).toHaveLength(1);
  });

  it('GET /api/credentials/:id/usage requires credential.manage and returns the recorded history, newest first', async () => {
    const credentialId = await makeKey('Usage test route', 'super-secret-value-4');
    const wfId = await makeWorkflow('usage-route', credentialId, 1);
    for (let i = 0; i < 2; i++) {
      const run = await request(app).post(`/api/workflows/${wfId}/run`).set(as('boss')).send({ mode: 'published', payload: {} });
      await settle(run.body.executionId);
    }

    const denied = await request(app).get(`/api/credentials/${credentialId}/usage`).set(as('sales'));
    expect(denied.status).toBe(403);

    const res = await request(app).get(`/api/credentials/${credentialId}/usage`).set(as('boss'));
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(2);
    expect(new Date(res.body.items[0].createdAt).getTime()).toBeGreaterThanOrEqual(new Date(res.body.items[1].createdAt).getTime());
    expect(JSON.stringify(res.body)).not.toContain('super-secret-value-4');
  });

  it('an AI Agent node\'s own model credential is tracked too, not just the node-service closures', async () => {
    const aiId = (await request(app).post('/api/credentials/ai').set(as('boss')).send({ name: 'Agent node AI', service: 'openai', apiKey: 'sk-agent-node-test-0000' })).body.credentialId;
    expect((await request(app).put('/api/assistant/settings').set(as('boss')).send({ enabled: true, aiCredentialId: aiId, pmsCredentialId: null, browserEnabled: false })).status).toBe(200);

    const wfId = (await request(app).post('/api/workflows').set(as('boss')).send({ name: 'ai-agent-usage' })).body.workflowId;
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        { id: 't', type: 'trigger.manual', name: 'Start', position: { x: 0, y: 0 }, config: {} },
        { id: 'agent', type: 'ai.agent', name: 'Ask', position: { x: 1, y: 0 }, config: { goal: 'Say hi', agent: '', usePms: false, useWorkflows: false, websites: '', allowActions: false, saveAs: 'answer' } },
      ],
      connections: [{ id: 'c0', source: 't', sourceHandle: 'main', target: 'agent', targetHandle: 'main' }],
      settings: {},
    };
    expect((await request(app).put(`/api/workflows/${wfId}/draft`).set(as('boss')).send({ definition })).status).toBe(200);
    expect((await request(app).post(`/api/workflows/${wfId}/publish`).set(as('boss'))).status).toBe(200);

    const run = await request(app).post(`/api/workflows/${wfId}/run`).set(as('boss')).send({ mode: 'published', payload: {} });
    const exec = await settle(run.body.executionId);
    expect(exec.status).toBe('success');

    const usage = await repos.credentialUsage.listForCredential(aiId, 50);
    expect(usage.items).toHaveLength(1);
    expect(usage.items[0]).toMatchObject({ credentialId: aiId, workflowId: wfId, executionId: run.body.executionId, success: true });
    expect(JSON.stringify(usage.items[0])).not.toContain('sk-agent-node-test-0000');
  });
});
