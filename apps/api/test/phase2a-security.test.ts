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
 * Phase 2A remediation regression tests — one targeted test per approved finding:
 *   F3 — credential test() is audited
 *   F4 — execution cancel() enforces the same department restriction as viewing it
 *   F5 — AI Staff config checks credential visibility, not just provider type
 *   F6 — workflow credential/sub-workflow refs are revalidated on every save, not just changed nodes
 */

const people: Record<string, { role: string; department: string | null }> = {
  super: { role: 'super_admin', department: null },
  boss: { role: 'admin', department: null }, // agent.manage, but NOT credential.manage
  it: { role: 'it_admin', department: 'IT' }, // credential.manage, full credential visibility
  ops: { role: 'department_manager', department: 'Ops' },
  ops2: { role: 'department_manager', department: 'Ops' },
  sales: { role: 'department_manager', department: 'Sales' },
};
const verifier: TokenVerifier = { verify: async (t) => ({ uid: t.replace('tok-', ''), email: `${t}@x.com`, name: t.replace('tok-', ''), emailVerified: true }) };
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
        return { status: 200, json: { model: body.model, choices: [{ message: { content: 'OK' } }] } };
      },
    },
  },
);
startProcessing(ctx);
const app = createApp(ctx);

beforeAll(async () => {
  for (const [uid, p] of Object.entries(people)) {
    await repos.users.create({ uid, name: uid.toUpperCase(), email: `${uid}@x.com`, role: p.role as any, department: p.department, status: 'active', createdAt: new Date().toISOString(), lastLoginAt: null });
  }
});

describe('F3 — credential.test() is audited', () => {
  it('writes an audit entry with actor, provider and outcome, but never the secret value', async () => {
    const created = await request(app).post('/api/credentials/api-key').set(as('it')).send({ name: 'Partner API', headerName: 'X-API-Key', value: 'super-secret-value-123', allowedDomains: ['example.com'] });
    expect(created.status).toBe(201);
    const credentialId = created.body.credentialId;

    const before = (await repos.audit.list(500)).items.filter((l) => l.action === 'credential.test').length;
    const tested = await request(app).post(`/api/credentials/${credentialId}/test`).set(as('it'));
    expect(tested.status).toBe(200);

    const entries = (await repos.audit.list(500)).items.filter((l) => l.action === 'credential.test');
    expect(entries.length).toBe(before + 1);
    const entry = entries.at(-1)!;
    expect(entry.actorId).toBe('it');
    expect(entry.resourceId).toBe(credentialId);
    expect(entry.metadata?.provider).toBe('api_key');
    expect(typeof entry.metadata?.ok).toBe('boolean');
    expect(JSON.stringify(entry.metadata ?? {})).not.toContain('super-secret-value-123');
  });
});

describe('F4 — execution cancel() department restriction', () => {
  async function seed(id: string, department: string, initiatedBy: string) {
    const exec: StoredExecution = {
      executionId: id,
      workflowId: `wf_${id}`,
      workflowName: 'W',
      department,
      workflowVersion: 1,
      workflowVersionId: 'v1',
      isTestRun: false,
      status: 'running',
      triggerType: 'manual',
      initiatedBy,
      idempotencyKey: null,
      retryOf: null,
      createdAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      completedAt: null,
      duration: null,
      errorSummary: null,
      stepCount: 0,
      triggerItems: [],
      triggerNodeId: 't',
    };
    await repos.executions.createIfAbsent(exec);
    return id;
  }

  it('blocks a department_manager from cancelling another department’s execution', async () => {
    // Blocked at 404, not 403: a cross-department execution isn't visible at all (same contract as
    // GET /:id), so the person never learns it exists — this is the earlier load()/canViewExecution
    // gate. The point of the fix is that the cancel-specific check below it is now ALSO correct and
    // would independently block this on its own, rather than silently relying on load() to catch it.
    const id = await seed('exec_f4_cross', 'Ops', 'ops');
    const res = await request(app).post(`/api/executions/${id}/cancel`).set(as('sales'));
    expect(res.status).toBe(404);
  });

  it('the cancel-specific check itself (not just the earlier view gate) enforces the department match', async () => {
    // execution.viewAll holders can view (and therefore load()) any execution. Give a department_manager
    // a synthetic department.viewAll-like path is not available via roles, so instead verify directly that
    // canViewExecution (reused by the cancel route) denies cross-department access on its own terms —
    // i.e. the same predicate the route now calls is false for this case, independent of load()'s ordering.
    const { canViewExecution } = await import('../src/routes/executions.js');
    const exec = await repos.executions.get(await seed('exec_f4_direct', 'Ops', 'ops'));
    const sales = (await repos.users.get('sales'))!;
    expect(canViewExecution(sales, exec!)).toBe(false);
  });

  it('still allows a department_manager to cancel their own department’s execution', async () => {
    const id = await seed('exec_f4_same', 'Ops', 'ops');
    const res = await request(app).post(`/api/executions/${id}/cancel`).set(as('ops2'));
    expect(res.status).toBe(200);
  });

  it('still allows the initiator to cancel their own execution', async () => {
    const id = await seed('exec_f4_owner', 'Sales', 'sales');
    const res = await request(app).post(`/api/executions/${id}/cancel`).set(as('sales'));
    expect(res.status).toBe(200);
  });

  it('still allows a super_admin (execution.viewAll) to cancel any department’s execution', async () => {
    const id = await seed('exec_f4_admin', 'Ops', 'ops');
    const res = await request(app).post(`/api/executions/${id}/cancel`).set(as('super'));
    expect(res.status).toBe(200);
  });
});

describe('F5 — AI Staff credential visibility', () => {
  const agentBody = (over: Record<string, unknown> = {}) => ({
    name: 'Finance Bot',
    avatar: '💰',
    color: 'amber',
    title: 'Finance',
    department: null,
    description: 'd',
    personality: 'p',
    communicationStyle: 'c',
    responsibilities: [],
    expertise: [],
    instructions: '',
    aiCredentialId: null,
    model: 'gpt-5-mini',
    temperature: 0.2,
    maxOutputTokens: 4000,
    tools: { memory: true, workflows: false, pms: false, browser: false, websites: 'all' },
    memoryEnabled: true,
    maxSteps: 6,
    visibility: 'company',
    allowedUserIds: [],
    allowedRoles: [],
    status: 'active',
    templateId: null,
    ...over,
  });

  let financeAiId = '';
  beforeAll(async () => {
    const created = await request(app).post('/api/credentials/ai').set(as('it')).send({ name: 'Finance OpenAI', department: 'Finance', service: 'openai', apiKey: 'sk-test-key-0000' });
    expect(created.status).toBe(201);
    financeAiId = created.body.credentialId;
  });

  it('rejects an agent.manage-only admin (no credential.manage) wiring in a credential outside their visibility', async () => {
    // boss is 'admin': has agent.manage, lacks credential.manage, department is null — the Finance
    // credential is neither department-null nor boss's own department, so boss cannot see it.
    const res = await request(app).post('/api/agents').set(as('boss')).send(agentBody({ aiCredentialId: financeAiId }));
    expect(res.status).toBe(400);
  });

  it('still allows a user with both agent.manage and credential.manage (full visibility) to wire the same credential in', async () => {
    // super_admin has both agent.manage and credential.manage; it_admin has credential.manage but not
    // agent.manage, so it can't be used here to isolate the visibleTo check from the canManage gate.
    const res = await request(app).post('/api/agents').set(as('super')).send(agentBody({ aiCredentialId: financeAiId, name: 'Finance Bot 2' }));
    expect(res.status).toBe(201);
  });

  it('rejects an unauthorized website credential reference the same way', async () => {
    const site = await request(app).post('/api/credentials/website').set(as('it')).send({ name: 'Finance portal', department: 'Finance', loginUrl: 'https://portal.example.com/login', username: 'u', password: 'p' });
    expect(site.status).toBe(201);
    const res = await request(app).post('/api/agents').set(as('boss')).send(agentBody({ tools: { memory: true, workflows: false, pms: false, browser: true, websites: [site.body.credentialId] } }));
    expect(res.status).toBe(400);
  });
});

describe('F6 — workflow credential-reference revalidation on every save', () => {
  it('rejects a lower-privileged resave of a workflow whose unchanged node references a credential only a more-privileged user can see', async () => {
    // A credential visible only to IT (department-scoped, no credential.manage for ops).
    const cred = await request(app).post('/api/credentials/api-key').set(as('it')).send({ name: 'IT-only key', department: 'IT', headerName: 'X-API-Key', value: 'it-only-secret-value', allowedDomains: ['example.com'] });
    expect(cred.status).toBe(201);
    const credentialId = cred.body.credentialId;

    // ops creates a workflow in their own department (Ops) — they can edit it via workflow.manageDepartment.
    const created = await request(app).post('/api/workflows').set(as('ops')).send({ name: 'Cross-dept wf', description: '', folderId: null, tags: [] });
    expect(created.status).toBe(201);
    const workflowId = created.body.workflowId;

    const def = {
      schemaVersion: 1,
      nodes: [
        { id: 't', type: 'trigger.manual', name: 'Start', position: { x: 0, y: 0 }, config: {} },
        { id: 'h', type: 'data.httpRequest', name: 'Call', position: { x: 1, y: 0 }, config: { method: 'GET', url: 'https://example.com/x', auth: credentialId } },
      ],
      connections: [{ id: 'c1', source: 't', sourceHandle: 'main', target: 'h', targetHandle: 'main' }],
    };
    // it_admin has workflow.manageAll, so can edit any department's workflow, and credential.manage,
    // so can see the IT-only credential — this save must succeed.
    const itSave = await request(app).put(`/api/workflows/${workflowId}/draft`).set(as('it')).send({ definition: def });
    expect(itSave.status).toBe(200);

    // ops (department_manager, same department as the workflow, but no credential.manage and a
    // different department than the credential) resaves the IDENTICAL definition — the node referencing
    // the IT-only credential never changed, but ops still cannot see that credential.
    const opsResave = await request(app).put(`/api/workflows/${workflowId}/draft`).set(as('ops')).send({ definition: def });
    expect(opsResave.status).toBe(403);
  });

  it('still allows a legitimate resave when the saver can see every referenced credential', async () => {
    const cred = await request(app).post('/api/credentials/api-key').set(as('ops')).send({ name: 'Ops key', department: 'Ops', headerName: 'X-API-Key', value: 'ops-secret-value', allowedDomains: ['example.com'] });
    // department_manager lacks credential.manage, so creating a connection is not allowed — use it_admin, scoped to Ops.
    const credOwned = await request(app).post('/api/credentials/api-key').set(as('it')).send({ name: 'Ops key', department: 'Ops', headerName: 'X-API-Key', value: 'ops-secret-value', allowedDomains: ['example.com'] });
    expect(credOwned.status).toBe(201);
    const credentialId = credOwned.body.credentialId;
    expect(cred.status).toBe(403);

    const created = await request(app).post('/api/workflows').set(as('ops')).send({ name: 'Same-dept wf', description: '', folderId: null, tags: [] });
    const workflowId = created.body.workflowId;
    const def = {
      schemaVersion: 1,
      nodes: [
        { id: 't', type: 'trigger.manual', name: 'Start', position: { x: 0, y: 0 }, config: {} },
        { id: 'h', type: 'data.httpRequest', name: 'Call', position: { x: 1, y: 0 }, config: { method: 'GET', url: 'https://example.com/x', auth: credentialId } },
      ],
      connections: [{ id: 'c1', source: 't', sourceHandle: 'main', target: 'h', targetHandle: 'main' }],
    };
    const firstSave = await request(app).put(`/api/workflows/${workflowId}/draft`).set(as('ops')).send({ definition: def });
    expect(firstSave.status).toBe(200);
    const resave = await request(app).put(`/api/workflows/${workflowId}/draft`).set(as('ops')).send({ definition: def });
    expect(resave.status).toBe(200);
  });

  it('rejects a lower-privileged resave of an unchanged "Run another workflow" node (Finding 4: the loop this fix actually touches)', async () => {
    // The two tests above use a data.httpRequest node, whose credential reference was already
    // checked unconditionally before this fix (via the main credentialRefs() loop) — they would
    // pass identically against the pre-fix code. util.runWorkflow is checked by the "picked" loop
    // whose diff-skip was the thing actually removed, so this is the case that proves the fix.
    const target = await request(app).post('/api/workflows').set(as('it')).send({ name: 'IT-only target', description: '', folderId: null, tags: [] });
    expect(target.status).toBe(201);
    const targetId = target.body.workflowId;
    // it_admin has workflow.manageAll; department stays unset/IT-scoped by ownership, and ops has
    // no workflow.manageAll, no department match, isn't the owner, and isn't shared — so ops cannot run it.

    const created = await request(app).post('/api/workflows').set(as('ops')).send({ name: 'Runner wf', description: '', folderId: null, tags: [] });
    expect(created.status).toBe(201);
    const workflowId = created.body.workflowId;

    const def = {
      schemaVersion: 1,
      nodes: [
        { id: 't', type: 'trigger.manual', name: 'Start', position: { x: 0, y: 0 }, config: {} },
        { id: 'r', type: 'util.runWorkflow', name: 'Run target', position: { x: 1, y: 0 }, config: { workflowId: targetId } },
      ],
      connections: [{ id: 'c1', source: 't', sourceHandle: 'main', target: 'r', targetHandle: 'main' }],
    };
    // it_admin can run any workflow (workflow.manageAll), so the first save succeeds.
    const itSave = await request(app).put(`/api/workflows/${workflowId}/draft`).set(as('it')).send({ definition: def });
    expect(itSave.status).toBe(200);

    // ops resaves the IDENTICAL definition — the util.runWorkflow node never changed, but ops still
    // cannot run the target workflow. Before this fix, the diff-skip on this loop would have let it through.
    const opsResave = await request(app).put(`/api/workflows/${workflowId}/draft`).set(as('ops')).send({ definition: def });
    expect(opsResave.status).toBe(403);
  });
});

describe('Finding 2 (F3-adjacent) — raw credential-test failure messages are redacted everywhere, not just the audit log', () => {
  const aiState: { impl: (url: string, init: { body?: string }) => Promise<{ status: number; json: any }> } = {
    impl: async (_url, init) => {
      const body = JSON.parse(init.body ?? '{}');
      return { status: 200, json: { model: body.model, choices: [{ message: { content: 'OK' } }] } };
    },
  };
  const repos2 = createMemoryRepositories();
  const ctx2 = buildContext(
    loadConfig({ NODE_ENV: 'test', FIREBASE_PROJECT_ID: 't2', ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), RATE_LIMIT_PER_MINUTE: '100000', ASSISTANT_BROWSER: 'false' } as any),
    repos2,
    verifier,
    { credentialOverrides: { aiFetch: (url: string, init: any) => aiState.impl(url, init) } },
  );
  startProcessing(ctx2);
  const app2 = createApp(ctx2);

  beforeAll(async () => {
    await repos2.users.create({ uid: 'admin2', name: 'ADMIN2', email: 'admin2@x.com', role: 'super_admin', department: null, status: 'active', createdAt: new Date().toISOString(), lastLoginAt: null });
  });

  it('redacts a secret-shaped provider failure message in the HTTP response body and in the persisted lastTestResult', async () => {
    const created = await request(app2).post('/api/credentials/ai').set(as('admin2')).send({ name: 'AI conn', department: null, service: 'openai', model: 'gpt-4', apiKey: 'sk-initial-valid-key-000000' });
    expect(created.status).toBe(201);
    const credentialId = created.body.credentialId;

    // Switch the stub to the shape of a real OpenAI 400 error that echoes the key back — the fix
    // must redact this, not just the copy written to the audit log.
    aiState.impl = async () => ({ status: 400, json: { error: { message: 'Incorrect API key provided: sk-test-abc123xyz' } } });

    const tested = await request(app2).post(`/api/credentials/${credentialId}/test`).set(as('admin2'));
    expect(tested.status).toBe(200);
    expect(tested.body.ok).toBe(false);
    expect(tested.body.message).not.toContain('sk-test-abc123xyz');
    expect(tested.body.message).toContain('[REDACTED]');

    const list = await request(app2).get('/api/credentials').set(as('admin2'));
    const found = list.body.items.find((c: any) => c.credentialId === credentialId);
    expect(found).toBeTruthy();
    expect(found.lastTestResult).not.toContain('sk-test-abc123xyz');
    expect(found.lastTestResult).toContain('[REDACTED]');
  });
});
