import crypto from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import type { StoredExecution } from '../src/repositories/types.js';
import { loadConfig } from '../src/config.js';
import { buildContext, startProcessing } from '../src/bootstrap.js';
import { createApp } from '../src/create-app.js';
import { createMemoryRepositories } from '../src/repositories/memory.js';
import type { TokenVerifier } from '../src/auth/verifier.js';

/**
 * Mochi: a read-only help guide. These tests check the thing that matters most about it —
 * that every answer is actually traceable to a help guide or to the asking user's own
 * permission-checked data, that it falls back to a fixed honest reply instead of guessing when
 * neither is available, and that it never shows one person data scoped to another.
 */

type Brain = (prompt: string, system: string) => string;
let brain: Brain = () => 'ok';

const people: Record<string, { role: string; department: string | null }> = {
  it: { role: 'it_admin', department: 'IT' },
  opsManager: { role: 'department_manager', department: 'Ops' },
  hrManager: { role: 'department_manager', department: 'HR' },
};
const verifier: TokenVerifier = { verify: async (t) => ({ uid: t.replace('tok-', ''), email: `${t.replace('tok-', '')}@x.com`, name: t.replace('tok-', ''), emailVerified: true }) };
const as = (uid: string) => ({ Authorization: `Bearer tok-${uid}` });
const repos = createMemoryRepositories();
const ctx = buildContext(
  loadConfig({ NODE_ENV: 'test', FIREBASE_PROJECT_ID: 't', ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), RATE_LIMIT_PER_MINUTE: '100000', ASSISTANT_BROWSER: 'false' } as any),
  repos,
  verifier,
  {
    credentialOverrides: {
      aiFetch: async (_url, init) => {
        const body = JSON.parse(init.body ?? '{}');
        const prompt: string = body.messages?.at(-1)?.content ?? '';
        const system: string = body.messages?.[0]?.role === 'system' ? body.messages[0].content : '';
        if (prompt === 'Reply with the word OK.') return { status: 200, json: { model: body.model, choices: [{ message: { content: 'OK' } }] } };
        return { status: 200, json: { model: body.model, choices: [{ message: { content: brain(prompt, system) } }] } };
      },
    },
  },
);
startProcessing(ctx);
const app = createApp(ctx);

async function seedExecution(id: string, department: string, status: 'failed' | 'success', errorSummary: string | null) {
  const exec: StoredExecution = {
    executionId: id,
    workflowId: `wf_${id}`,
    workflowName: `Workflow ${id}`,
    department,
    workflowVersion: 1,
    workflowVersionId: 'v1',
    isTestRun: false,
    status,
    triggerType: 'manual',
    initiatedBy: 'it',
    idempotencyKey: null,
    retryOf: null,
    createdAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    duration: 10,
    errorSummary,
    stepCount: 1,
    triggerItems: [],
    triggerNodeId: 't',
  };
  await repos.executions.createIfAbsent(exec);
}

beforeAll(async () => {
  for (const [uid, p] of Object.entries(people)) {
    await repos.users.create({ uid, name: uid.toUpperCase(), email: `${uid}@x.com`, role: p.role as any, department: p.department, status: 'active', createdAt: new Date().toISOString(), lastLoginAt: null });
  }
  await seedExecution('exe_ops_fail', 'Ops', 'failed', 'The GoHighLevel connection needs attention');
  await seedExecution('exe_hr_fail', 'HR', 'failed', 'A totally different, HR-only problem');
});

describe('Mochi — read-only help guide', () => {
  it('gives a fixed, honest reply — without calling the AI at all — when nothing grounds the question', async () => {
    let called = false;
    brain = () => { called = true; return 'should never be reached'; };
    const res = await request(app).post('/api/mochi/ask').set(as('opsManager')).send({ message: 'What is the capital of France?' });
    expect(res.status).toBe(200);
    expect(res.body.grounded).toBe(false);
    expect(res.body.sources).toEqual([]);
    expect(res.body.text).toMatch(/can't verify/i);
    expect(called).toBe(false);
  });

  it('falls back to the raw, verified material (still grounded) before any AI connection is configured', async () => {
    const res = await request(app).post('/api/mochi/ask').set(as('hrManager')).send({ message: 'How do I publish a workflow?' });
    expect(res.status).toBe(200);
    expect(res.body.grounded).toBe(true);
    expect(res.body.sources).toEqual(expect.arrayContaining([{ kind: 'guide', label: 'Workflows' }]));
    expect(res.body.text).toContain('published');
  });

  describe('once an AI connection is configured for Mochi to use', () => {
    beforeAll(async () => {
      const aiId = (await request(app).post('/api/credentials/ai').set(as('it')).send({ name: 'OpenAI', service: 'openai', apiKey: 'sk-test-key-0000' })).body.credentialId;
      await request(app).put('/api/assistant/settings').set(as('it')).send({ enabled: true, aiCredentialId: aiId, pmsCredentialId: null, browserEnabled: false, messagingCredentialId: null });
    });

    it('answers a how-to question grounded in the seeded help guide, naming it as a source', async () => {
      brain = (prompt) => `Reply drafted from:\n${prompt}`;
      const res = await request(app).post('/api/mochi/ask').set(as('opsManager')).send({ message: 'How do I publish a workflow?' });
      expect(res.status).toBe(200);
      expect(res.body.grounded).toBe(true);
      expect(res.body.sources).toEqual(expect.arrayContaining([{ kind: 'guide', label: 'Workflows' }]));
      // The best-ranked guide decides the route; "Workflows" and "Templates and Schedules" both
      // genuinely cover publishing, so either real, relevant route is an acceptable answer here.
      expect(['/workflows', '/templates']).toContain(res.body.openRoute?.to);
    });

    it('answers a connections question from the user\'s own live, permission-filtered credentials, never a raw secret', async () => {
      const cred = await request(app).post('/api/credentials/api-key').set(as('it')).send({ name: 'GoHighLevel', headerName: 'Authorization', value: 'Bearer super-secret-ghl-token', allowedDomains: ['services.leadconnectorhq.com'] });
      expect(cred.status).toBe(201);
      brain = (prompt) => `About your connections:\n${prompt}`;
      const res = await request(app).post('/api/mochi/ask').set(as('it')).send({ message: 'What connections do I have set up?' });
      expect(res.status).toBe(200);
      expect(res.body.sources).toEqual(expect.arrayContaining([{ kind: 'live', label: 'Your connections' }]));
      expect(res.body.text).toContain('GoHighLevel');
      expect(res.body.text).not.toContain('super-secret-ghl-token');
      expect(JSON.stringify(res.body)).not.toContain('super-secret-ghl-token');
    });

    it("scopes 'recent failures' to the asking department manager's own department only", async () => {
      brain = (prompt) => `Failures summary:\n${prompt}`;
      const res = await request(app).post('/api/mochi/ask').set(as('opsManager')).send({ message: 'Why did my workflow execution fail?' });
      expect(res.status).toBe(200);
      expect(res.body.text).toContain('exe_ops_fail');
      expect(res.body.text).toContain('GoHighLevel connection needs attention');
      expect(res.body.text).not.toContain('HR-only problem');

      const hrRes = await request(app).post('/api/mochi/ask').set(as('hrManager')).send({ message: 'Why did my workflow execution fail?' });
      expect(hrRes.body.text).toContain('HR-only problem');
      expect(hrRes.body.text).not.toContain('GoHighLevel connection needs attention');
    });
  });
});
