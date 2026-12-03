import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { testStatus, type WorkflowDefinition, type WorkflowNode } from '@widebed/shared';
import { loadConfig } from '../src/config.js';
import { buildContext, startProcessing } from '../src/bootstrap.js';
import { createApp } from '../src/create-app.js';
import { createMemoryRepositories } from '../src/repositories/memory.js';
import type { TokenVerifier } from '../src/auth/verifier.js';

/** Phase 3 (easier editor): what the publish checklist and the insert buttons get from the server. */

const people: Record<string, { email: string; role: string; department: string | null }> = {
  boss: { email: 'boss@widebed.com', role: 'super_admin', department: null },
  ops: { email: 'ops@widebed.com', role: 'department_manager', department: 'Ops' },
  sales: { email: 'sales@widebed.com', role: 'department_manager', department: 'Sales' },
};
const verifier: TokenVerifier = {
  async verify(token) {
    const uid = token.replace(/^tok-/, '');
    if (!people[uid]) throw new Error('bad token');
    return { uid, email: people[uid].email, name: uid, emailVerified: false };
  },
};
const as = (uid: string) => ({ Authorization: `Bearer tok-${uid}` });
const config = loadConfig({
  NODE_ENV: 'test',
  FIREBASE_PROJECT_ID: 'widebed-automation',
  ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
  PUBLIC_BASE_URL: 'https://automation.test',
  RATE_LIMIT_PER_MINUTE: '10000',
} as any);
const repos = createMemoryRepositories();
const ctx = buildContext(config, repos, verifier);
startProcessing(ctx);
const app = createApp(ctx);

const n = (id: string, type: string, config: Record<string, unknown> = {}, extra: Partial<WorkflowNode> = {}): WorkflowNode => ({ id, type, name: id, position: { x: 0, y: 0 }, config, ...extra });
const e = (source: string, target: string) => ({ id: `${source}-${target}`, source, sourceHandle: 'main', target, targetHandle: 'main' });
async function workflow(uid: string, def: WorkflowDefinition, name = 'wf') {
  const created = await request(app).post('/api/workflows').set(as(uid)).send({ name, department: people[uid].department });
  const id = created.body.workflowId as string;
  const saved = await request(app).put(`/api/workflows/${id}/draft`).set(as(uid)).send({ definition: def });
  expect(saved.status).toBe(200);
  return id;
}
async function waitFor(id: string) {
  for (let i = 0; i < 200; i++) {
    const res = await request(app).get(`/api/executions/${id}`).set(as('boss'));
    if (['success', 'failed', 'cancelled'].includes(res.body.status)) return res.body;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('run did not finish');
}

beforeAll(async () => {
  for (const [uid, p] of Object.entries(people)) {
    await repos.users.create({ uid, name: uid, email: p.email, role: p.role as any, department: p.department, status: 'active', createdAt: new Date().toISOString(), lastLoginAt: null });
  }
});

const guestFlow: WorkflowDefinition = {
  schemaVersion: 1,
  nodes: [
    n('Start', 'trigger.manual', { testData: '{"guestName":"Aina","unitNo":"A-12","nights":3}' }),
    n('Tidy', 'data.editFields', { fields: [{ key: 'greeting', value: 'Hi {{ $json.guestName }}' }] }),
    n('Later', 'data.editFields', { fields: [{ key: 'x', value: '1' }] }),
  ],
  connections: [e('Start', 'Tidy')],
  settings: { publishReminders: ['The old workflow is switched off'] },
};

describe('publish reminders', () => {
  it('are kept with the draft and the published version', async () => {
    const id = await workflow('ops', guestFlow, 'reminders');
    const wf = await request(app).get(`/api/workflows/${id}`).set(as('ops'));
    expect(wf.body.draftDefinition.settings.publishReminders).toEqual(['The old workflow is switched off']);
    const pub = await request(app).post(`/api/workflows/${id}/publish`).set(as('ops'));
    expect(pub.status).toBe(200);
    expect(pub.body.version.settings.publishReminders).toEqual(['The old workflow is switched off']);
  });

  it('refuse empty or over-long reminders', async () => {
    const id = await workflow('ops', { ...guestFlow, settings: {} }, 'bad reminders');
    const bad = await request(app).put(`/api/workflows/${id}/draft`).set(as('ops')).send({ definition: { ...guestFlow, settings: { publishReminders: ['x'.repeat(301)] } } });
    expect(bad.status).toBe(400);
  });

  it('come with Tenant Reminder v5 when it is imported', async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const file = JSON.parse(fs.readFileSync(path.resolve(here, '../../../docs/workflows/Tenant_Reminder_PMS_v5.widebed.json'), 'utf8'));
    const res = await request(app).post('/api/workflows/import').set(as('boss')).send({ file });
    expect(res.status).toBe(201);
    const id = res.body.workflow?.workflowId ?? res.body.workflowId;
    const wf = await request(app).get(`/api/workflows/${id}`).set(as('boss'));
    expect(wf.body.draftDefinition.settings.publishReminders).toEqual([
      'The old n8n Tenant Reminder (and version 4 here) is switched off, or guests get every email twice',
    ]);
  });
});

describe('publish checklist: GET /workflows/:id/publish-check', () => {
  it('reports the newest test run and whether it is older than the last save', async () => {
    const id = await workflow('ops', guestFlow, 'checked');
    let check = await request(app).get(`/api/workflows/${id}/publish-check`).set(as('ops'));
    expect(check.status).toBe(200);
    expect(check.body.lastTest).toBeNull();
    expect(check.body.schedules).toEqual([]);
    expect(testStatus(check.body.lastTest, check.body.draftSavedAt).state).toBe('none');

    const run = await request(app).post(`/api/workflows/${id}/run`).set(as('ops')).send({ mode: 'draft', safeTest: true });
    expect((await waitFor(run.body.executionId)).status).toBe('success');
    check = await request(app).get(`/api/workflows/${id}/publish-check`).set(as('ops'));
    expect(check.body.lastTest).toMatchObject({ executionId: run.body.executionId, status: 'success', safeTest: true });
    expect(testStatus(check.body.lastTest, check.body.draftSavedAt).state).toBe('ok');

    // A change after the test: the checklist says it was not tested since.
    await new Promise((r) => setTimeout(r, 5));
    await request(app).put(`/api/workflows/${id}/draft`).set(as('ops')).send({ definition: guestFlow });
    check = await request(app).get(`/api/workflows/${id}/publish-check`).set(as('ops'));
    expect(testStatus(check.body.lastTest, check.body.draftSavedAt)).toEqual({ state: 'stale', text: 'Not tested since your last change.' });
  });

  it('counts only real draft edits: renaming, sharing, publishing or switching on/off keep the test valid', async () => {
    const id = await workflow('ops', guestFlow, 'only real edits');
    const run = await request(app).post(`/api/workflows/${id}/run`).set(as('ops')).send({ mode: 'draft', safeTest: true });
    expect((await waitFor(run.body.executionId)).status).toBe('success');
    const state = async () => {
      const c = await request(app).get(`/api/workflows/${id}/publish-check`).set(as('ops'));
      return testStatus(c.body.lastTest, c.body.draftSavedAt).state;
    };
    expect(await state()).toBe('ok');
    await new Promise((r) => setTimeout(r, 5));
    expect((await request(app).patch(`/api/workflows/${id}`).set(as('ops')).send({ name: 'Renamed', tags: ['x'] })).status).toBe(200);
    expect((await request(app).post(`/api/workflows/${id}/publish`).set(as('ops'))).status).toBe(200);
    expect((await request(app).post(`/api/workflows/${id}/activate`).set(as('ops'))).status).toBe(200);
    expect((await request(app).post(`/api/workflows/${id}/deactivate`).set(as('ops'))).status).toBe(200);
    expect(await state()).toBe('ok');

    // Loading an old version into the draft is a real change.
    await new Promise((r) => setTimeout(r, 5));
    expect((await request(app).post(`/api/workflows/${id}/versions/1/restore`).set(as('ops'))).status).toBe(200);
    expect(await state()).toBe('stale');
  });

  it('falls back to the last change time for workflows saved before this was kept', async () => {
    const id = await workflow('ops', guestFlow, 'older workflow');
    const run = await request(app).post(`/api/workflows/${id}/run`).set(as('ops')).send({ mode: 'draft' });
    await waitFor(run.body.executionId);
    await repos.workflows.update(id, { draftUpdatedAt: undefined, updatedAt: new Date(Date.now() + 60_000).toISOString() });
    const c = await request(app).get(`/api/workflows/${id}/publish-check`).set(as('ops'));
    expect(c.body.draftSavedAt).toBe((await repos.workflows.get(id))!.updatedAt);
    expect(testStatus(c.body.lastTest, c.body.draftSavedAt).state).toBe('stale');
  });

  it('gives the next run of the draft’s schedule in plain words', async () => {
    const id = await workflow('ops', {
      schemaVersion: 1,
      nodes: [n('sched', 'trigger.schedule', { mode: 'daily', time: '09:00', timezone: 'Asia/Kuala_Lumpur' }, { name: 'Every day' }), n('off', 'trigger.schedule', { mode: 'daily' }, { disabled: true })],
      connections: [],
    }, 'scheduled');
    const check = await request(app).get(`/api/workflows/${id}/publish-check`).set(as('ops'));
    expect(check.body.schedules).toHaveLength(1);
    const s = check.body.schedules[0];
    expect(s.nodeName).toBe('Every day');
    expect(s.description).toMatch(/9:00 AM/);
    expect(Date.parse(s.nextRunAt)).toBeGreaterThan(Date.now());
    expect(Date.parse(s.nextRunAt) - Date.now()).toBeLessThanOrEqual(86_400_000);
    // 9:00 in Kuala Lumpur is 01:00 UTC.
    expect(new Date(s.nextRunAt).getUTCHours()).toBe(1);
  });

  it('is only for people who may edit the workflow', async () => {
    const id = await workflow('ops', guestFlow, 'private');
    expect((await request(app).get(`/api/workflows/${id}/publish-check`).set(as('sales'))).status).toBeGreaterThanOrEqual(403);
  });
});

describe('insert buttons: GET /workflows/:id/available-fields', () => {
  it('lists what the step received in the last run, with friendly names', async () => {
    const id = await workflow('ops', guestFlow, 'chips');
    const before = await request(app).get(`/api/workflows/${id}/available-fields`).query({ nodeId: 'Tidy' }).set(as('ops'));
    expect(before.body).toMatchObject({ fromRun: false, fields: [] });

    const run = await request(app).post(`/api/workflows/${id}/run`).set(as('ops')).send({ mode: 'draft' });
    await waitFor(run.body.executionId);
    const res = await request(app).get(`/api/workflows/${id}/available-fields`).query({ nodeId: 'Tidy' }).set(as('ops'));
    expect(res.body.fromRun).toBe(true);
    expect(res.body.fields.map((f: any) => [f.label, f.insert, f.example])).toEqual([
      ['Guest name', '{{ $json.guestName }}', 'Aina'],
      ['Unit no', '{{ $json.unitNo }}', 'A-12'],
      ['Nights', '{{ $json.nights }}', '3'],
    ]);
  });

  it('uses the step before when this step has not run yet', async () => {
    const def = { ...guestFlow, connections: [e('Start', 'Tidy'), e('Tidy', 'Later')] };
    const id = await workflow('ops', { ...def, nodes: def.nodes.map((x) => (x.id === 'Later' ? { ...x, disabled: false } : x)) }, 'chips 2');
    // Run only up to “Tidy”: “Later” has no run of its own yet.
    const run = await request(app).post(`/api/workflows/${id}/nodes/Tidy/test`).set(as('ops')).send({});
    await waitFor(run.body.executionId);
    const res = await request(app).get(`/api/workflows/${id}/available-fields`).query({ nodeId: 'Later' }).set(as('ops'));
    expect(res.body.fields.map((f: any) => f.key)).toEqual(['guestName', 'unitNo', 'nights', 'greeting']);
  });
});
