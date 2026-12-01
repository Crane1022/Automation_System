import http from 'node:http';
import type { AddressInfo } from 'node:net';
import crypto from 'node:crypto';
import request from 'supertest';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDefaultRegistry, defineNode, NodeError, type FirestoreAccess, type NodeServices } from '@widebed/nodes';
import { runWorkflow } from '@widebed/engine';
import type { Item, WorkflowConnection, WorkflowDefinition, WorkflowNode } from '@widebed/shared';
import { loadConfig } from '../src/config.js';
import { buildContext, startProcessing } from '../src/bootstrap.js';
import { createApp } from '../src/create-app.js';
import { createMemoryRepositories } from '../src/repositories/memory.js';
import type { TokenVerifier } from '../src/auth/verifier.js';
import { convertN8n } from '../src/services/workflow-transfer.js';
import { safeTestFirestore, safeTestHttp } from '../src/services/execution-service.js';

/**
 * Update 1 of the improvements: Edit Fields, Sort, Remove Duplicates, Date & Time,
 * “If this step fails”, sticky notes and safe test mode.
 */

const registry = createDefaultRegistry();
const okHttp = { request: async () => ({ status: 200, statusText: 'OK', headers: {}, body: '{}', url: '' }) };

function wf(nodes: Partial<WorkflowNode>[], connections: [string, string, string?][]): WorkflowDefinition {
  return {
    schemaVersion: 1,
    nodes: [
      { id: 't', type: 'trigger.manual', name: 'Start', position: { x: 0, y: 0 }, config: {} },
      ...nodes.map((n, i) => ({ position: { x: 100 * (i + 1), y: 0 }, config: {}, name: n.id!, ...n }) as WorkflowNode),
    ],
    connections: connections.map(([s, t, h], i): WorkflowConnection => ({ id: `c${i}`, source: s, sourceHandle: h ?? 'main', target: t, targetHandle: 'main' })),
  };
}
const run = (definition: WorkflowDefinition, items: Item[] = [{ json: {} }], services: Partial<NodeServices> = {}) =>
  runWorkflow({ executionId: 'e1', workflowId: 'w1', definition, registry, services: { http: okHttp, ...services }, triggerItems: items });

describe('Edit Fields', () => {
  it('sets, renames and removes fields; a single formula keeps its type', async () => {
    const r = await run(
      wf([{ id: 'a', type: 'data.editFields', config: { fields: [{ key: 'guestName', value: '{{ $json.name.trim() }}' }, { key: 'guest.phone', value: '{{ $json.p }}' }, { key: 'n', value: '{{ $json.count }}' }], rename: [{ key: 'old', value: 'renamed' }], remove: 'secret' } }], [['t', 'a']]),
      [{ json: { name: '  Aisyah ', p: '6012', count: 3, old: 1, secret: 'x' } }],
    );
    expect(r.status).toBe('success');
    expect(r.outputs.a!.main![0]!.json).toEqual({ name: '  Aisyah ', p: '6012', count: 3, renamed: 1, guestName: 'Aisyah', guest: { phone: '6012' }, n: 3 });
  });

  it('can keep only the listed fields, and refuses unsafe names', async () => {
    let r = await run(wf([{ id: 'a', type: 'data.editFields', config: { fields: [{ key: 'x', value: '1' }], keepOthers: false } }], [['t', 'a']]), [{ json: { a: 1 } }]);
    expect(r.outputs.a!.main![0]!.json).toEqual({ x: '1' });
    r = await run(wf([{ id: 'a', type: 'data.editFields', config: { fields: [{ key: '__proto__.polluted', value: '1' }] } }], [['t', 'a']]));
    expect(r.status).toBe('failed');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('Sort', () => {
  it('sorts day-first dates as dates, puts empty values last, and uses “then by”', async () => {
    const items = [{ json: { d: '03/12/2026', n: 'b' } }, { json: { d: '', n: 'z' } }, { json: { d: '2026-12-01', n: 'c' } }, { json: { d: '01/12/2026', n: 'a' } }];
    const r = await run(wf([{ id: 's', type: 'logic.sort', config: { field: 'd', thenBy: 'n' } }], [['t', 's']]), items);
    expect(r.outputs.s!.main!.map((i) => i.json.n)).toEqual(['a', 'c', 'b', 'z']);
  });

  it('compares text naturally (Room 2 before Room 10), ignoring case', async () => {
    const r = await run(wf([{ id: 's', type: 'logic.sort', config: { field: '{{ $json.room }}', order: 'desc' } }], [['t', 's']]), [{ json: { room: 'Room 2' } }, { json: { room: 'Room 10' } }, { json: { room: 'room 3' } }]);
    expect(r.outputs.s!.main!.map((i) => i.json.room)).toEqual(['Room 10', 'room 3', 'Room 2']);
  });
});

describe('Remove Duplicates', () => {
  const items = [{ json: { p: '6012', i: 1 } }, { json: { p: ' 6012 ', i: 2 } }, { json: { p: '', i: 3 } }, { json: { i: 4 } }, { json: { p: '6013', i: 5 } }];
  it('keeps the first per value, never merges empty values, and outputs the duplicates', async () => {
    const r = await run(wf([{ id: 'd', type: 'logic.removeDuplicates', config: { fields: 'p' } }], [['t', 'd']]), items);
    expect(r.outputs.d!.main!.map((i) => i.json.i)).toEqual([1, 3, 4, 5]);
    expect(r.outputs.d!.duplicates!.map((i) => i.json.i)).toEqual([2]);
  });
  it('can keep the last one instead', async () => {
    const r = await run(wf([{ id: 'd', type: 'logic.removeDuplicates', config: { fields: 'p', keep: 'last', skipEmpty: false } }], [['t', 'd']]), items);
    expect(r.outputs.d!.main!.map((i) => i.json.i)).toEqual([2, 4, 5]);
  });
  it('needs at least one field', () => {
    expect(registry.validateNodeConfig({ id: 'd', type: 'logic.removeDuplicates', name: 'D', position: { x: 0, y: 0 }, config: { compare: 'fields', fields: ' ' } })).toHaveLength(1);
  });
});

describe('Date & Time', () => {
  const one = async (config: Record<string, unknown>, json: Record<string, unknown>) => run(wf([{ id: 'x', type: 'data.dateTime', config }], [['t', 'x']]), [{ json }]);
  it('takes away and adds time', async () => {
    expect((await one({ action: 'add', date: '{{ $json.d }}', amount: '1', unit: 'days' }, { d: '2026-12-01' })).outputs.x!.main![0]!.json.date).toBe('2026-11-30');
    expect((await one({ action: 'add', direction: 'add', date: '{{ $json.d }}', amount: '1', unit: 'months', saveAs: 'due' }, { d: '31/01/2027' })).outputs.x!.main![0]!.json.due).toBe('2027-02-28');
  });
  it('formats in Malaysia time', async () => {
    expect((await one({ action: 'format', date: '{{ $json.d }}', format: 'EEEE, d MMMM yyyy' }, { d: '2026-12-01' })).outputs.x!.main![0]!.json.date).toBe('Tuesday, 1 December 2026');
    expect((await one({ action: 'format', date: '{{ $json.d }}', format: 'd MMM yyyy, h:mm a' }, { d: '2026-12-01T06:30:00Z' })).outputs.x!.main![0]!.json.date).toBe('1 Dec 2026, 2:30 PM');
    expect((await one({ action: 'format', date: '{{ $json.d }}' }, { d: { _seconds: 1764547200 } })).outputs.x!.main![0]!.json.date).toBe('2025-12-01');
  });
  it('counts calendar days between two dates', async () => {
    expect((await one({ action: 'between', date: '{{ $json.a }}', date2: '{{ $json.b }}', unit: 'days', saveAs: 'nights' }, { a: '2026-12-01', b: '05/12/2026' })).outputs.x!.main![0]!.json.nights).toBe(4);
  });
  it('leaves an empty date empty, and explains impossible dates', async () => {
    expect((await one({ action: 'format', date: '{{ $json.d }}' }, { d: '' })).outputs.x!.main![0]!.json.date).toBe('');
    const bad = await one({ action: 'format', date: '{{ $json.d }}' }, { d: '31/02/2026' });
    expect(bad.status).toBe('failed');
    expect(bad.error!.message).toMatch(/not a real date/);
  });
});

describe('If this step fails', () => {
  let calls = 0;
  const reg = createDefaultRegistry();
  reg.register(
    defineNode({
      descriptor: { type: 'test.flaky', version: 1, displayName: 'Flaky', description: '', category: 'data', icon: 'x', isTrigger: false, inputs: [{ id: 'main' }], outputs: [{ id: 'main' }], fields: [], inputSchema: { description: '' }, outputSchema: { description: '' }, retryable: false, available: true, docs: '', itemByItem: true },
      configSchema: z.object({}),
      async execute(ctx) {
        const out: Item[] = [];
        for (const it of ctx.items) {
          calls++;
          if (it.json.bad) throw new NodeError(`bad ${it.json.i}`, { code: 'BAD' });
          out.push({ json: { sent: it.json.i, idx: ctx.resolve('{{ $itemIndex }}', it, 0) } });
        }
        return { outputs: { main: out } };
      },
    }) as any,
  );
  const items = [{ json: { i: 1 } }, { json: { i: 2, bad: true } }, { json: { i: 3 } }];
  const go = (d: WorkflowDefinition) => runWorkflow({ executionId: 'e', workflowId: 'w', definition: d, registry: reg, services: { http: okHttp }, triggerItems: items });

  it('stops the run by default', async () => {
    calls = 0;
    const r = await go(wf([{ id: 'f', type: 'test.flaky' }], [['t', 'f']]));
    expect(r.status).toBe('failed');
    expect(calls).toBe(2);
  });

  it('“If it fails” path: runs item by item, each item once, failed ones go to the red output', async () => {
    calls = 0;
    const r = await go(
      wf(
        [{ id: 'f', type: 'test.flaky', onError: 'errorOutput' }, { id: 'ok', type: 'logic.limit', config: { maxItems: 10 } }, { id: 'bad', type: 'logic.limit', config: { maxItems: 10 } }],
        [['t', 'f'], ['f', 'ok'], ['f', 'bad', 'error']],
      ),
    );
    expect(r.status).toBe('success');
    expect(calls).toBe(3);
    expect(r.outputs.ok!.main!.map((i) => i.json.sent)).toEqual([1, 3]);
    expect(r.outputs.ok!.main!.map((i) => i.json.idx)).toEqual([0, 2]);
    expect(r.outputs.bad!.main!.map((i) => i.json)).toEqual([{ i: 2, bad: true, error: { message: 'bad 2', code: 'BAD' } }]);
    const step = r.steps.find((s) => s.nodeId === 'f')!;
    expect(step.status).toBe('success');
    expect(step.error!.message).toMatch(/1 of 3 items failed/);
  });

  it('“Skip it and carry on” keeps failed items on the normal output', async () => {
    const r = await go(wf([{ id: 'f', type: 'test.flaky', onError: 'continue' }], [['t', 'f']]));
    expect(r.status).toBe('success');
    expect(r.outputs.f!.main).toHaveLength(3);
    expect(r.outputs.f!.main![2]!.json.error).toEqual({ message: 'bad 2', code: 'BAD' });
  });

  it('a line from “If it fails” needs the setting', async () => {
    await expect(go(wf([{ id: 'f', type: 'test.flaky' }, { id: 'b', type: 'logic.limit' }], [['t', 'f'], ['f', 'b', 'error']]))).rejects.toThrow(/If it fails/);
  });
});

describe('safe test mode (services)', () => {
  it('lets reads through and answers writes itself', async () => {
    const seen: string[] = [];
    const wrapped = safeTestHttp({ request: async (r) => (seen.push(`${r.method} ${r.url}`), { status: 200, statusText: 'OK', headers: {}, body: '{"real":true}', url: r.url }) });
    expect(JSON.parse((await wrapped.request({ method: 'GET', url: 'https://a.test/x' })).body)).toEqual({ real: true });
    expect(JSON.parse((await wrapped.request({ method: 'POST', url: 'https://services.leadconnectorhq.com/x' })).body).safeTest).toMatch(/skipped this POST/);
    await wrapped.request({ method: 'POST', url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send' });
    expect(seen).toEqual(['GET https://a.test/x', 'POST https://gmail.googleapis.com/gmail/v1/users/me/messages/send']);

    const writes: string[] = [];
    const fs: FirestoreAccess = {
      get: async () => ({ id: 'b1', path: 'offlineBookings/b1', data: { a: 1 } }),
      query: async () => [],
      create: async () => (writes.push('create'), { id: 'x', path: 'c/x' }),
      update: async () => void writes.push('update'),
      delete: async () => void writes.push('delete'),
    };
    const safe = safeTestFirestore(fs);
    expect((await safe.get('offlineBookings/b1'))!.data).toEqual({ a: 1 });
    expect(await safe.create('logs', {})).toEqual({ id: 'safe-test-1', path: 'logs/safe-test-1' });
    await safe.update('offlineBookings/b1', { sent: true }, true);
    await safe.delete('offlineBookings/b1');
    expect(writes).toEqual([]);
  });

  it('Gmail sends to the person testing, with the real address in the subject', async () => {
    let raw = '';
    const r = await run(
      wf([{ id: 'g', type: 'comm.gmailSend', credentialId: 'g1', config: { to: '{{ $json.email }}', cc: 'owner@x.com', subject: 'Check-in tomorrow', body: 'Hi' } }], [['t', 'g']]),
      [{ json: { email: 'guest@example.com' } }],
      {
        safeTest: { emailTo: 'crane@widebed.com' },
        googleToken: async () => ({ accessToken: 't', email: 'support@widebed.com' }),
        http: { request: async (req) => ((raw = Buffer.from(JSON.parse(req.body!).raw, 'base64url').toString('utf8')), { status: 200, statusText: 'OK', headers: {}, body: '{"id":"m1","threadId":"t1"}', url: req.url }) },
      },
    );
    expect(r.status).toBe('success');
    expect(raw).toMatch(/^To: crane@widebed.com\r?$/m);
    expect(raw).not.toMatch(/guest@example.com\r?\n/);
    expect(raw).not.toMatch(/^Cc:/m);
    expect(raw).toMatch(/Subject: \[TEST to guest@example.com, cc owner@x.com\] Check-in tomorrow/);
    expect(r.outputs.g!.main![0]!.json.safeTest).toBe('Sent to crane@widebed.com instead of guest@example.com');
  });
});

describe('through the API', () => {
  let target: http.Server;
  let base = '';
  const hits: string[] = [];
  beforeAll(async () => {
    target = http.createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
  });
  afterAll(() => target.close());

  const verifier: TokenVerifier = { verify: async (t) => ({ uid: t.replace('tok-', ''), email: t === 'tok-noemail' ? '' : `${t.replace('tok-', '')}@widebed.com`, name: t, emailVerified: true }) };
  const repos = createMemoryRepositories();
  const ctx = buildContext(
    loadConfig({ NODE_ENV: 'test', FIREBASE_PROJECT_ID: 't', ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), SUPER_ADMIN_EMAILS: 'boss@widebed.com', HTTP_ALLOW_PRIVATE_NETWORKS: 'true', RATE_LIMIT_PER_MINUTE: '10000' } as any),
    repos,
    verifier,
  );
  startProcessing(ctx);
  const app = createApp(ctx);
  const as = (uid: string) => ({ Authorization: `Bearer tok-${uid}` });
  async function done(id: string) {
    for (let i = 0; i < 100; i++) {
      const res = await request(app).get(`/api/executions/${id}`).set(as('boss'));
      if (['success', 'failed', 'cancelled'].includes(res.body.status)) return res.body;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error('run did not finish');
  }

  let id = '';
  it('saves sticky notes and “If this step fails” with the draft', async () => {
    await request(app).get('/api/me').set(as('boss'));
    id = (await request(app).post('/api/workflows').set(as('boss')).send({ name: 'Safe test' })).body.workflowId;
    const definition = {
      ...wf([{ id: 'h', type: 'data.httpRequest', onError: 'errorOutput', config: { method: 'POST', url: `${base}/reply`, bodyType: 'json', body: '{"a":1}' } }], [['t', 'h']]),
      settings: { stickyNotes: [{ id: 'sticky_1', text: 'Replies to GoHighLevel', position: { x: 10, y: 300 }, width: 260, height: 160, color: 'blue' }] },
    };
    const put = await request(app).put(`/api/workflows/${id}/draft`).set(as('boss')).send({ definition });
    expect(put.status).toBe(200);
    const got = (await request(app).get(`/api/workflows/${id}`).set(as('boss'))).body.draftDefinition;
    expect(got.settings.stickyNotes[0]).toMatchObject({ text: 'Replies to GoHighLevel', color: 'blue' });
    expect(got.nodes.find((n: any) => n.id === 'h').onError).toBe('errorOutput');
    const bad = await request(app).put(`/api/workflows/${id}/draft`).set(as('boss')).send({ definition: { ...definition, nodes: definition.nodes.map((n) => ({ ...n, onError: 'explode' })) } });
    expect(bad.status).toBe(400);
  });

  it('a safe test run skips the POST and says so on the run', async () => {
    hits.length = 0;
    const res = await request(app).post(`/api/workflows/${id}/run`).set(as('boss')).send({ mode: 'draft', safeTest: true });
    expect(res.status).toBe(202);
    const exec = await done(res.body.executionId);
    expect(exec.status).toBe('success');
    expect(exec.safeTest).toEqual({ emailTo: 'boss@widebed.com' });
    expect(hits).toEqual([]);
  });

  it('a normal test run really sends it', async () => {
    hits.length = 0;
    const res = await request(app).post(`/api/workflows/${id}/run`).set(as('boss')).send({ mode: 'draft' });
    const exec = await done(res.body.executionId);
    expect(exec.status).toBe('success');
    expect(exec.safeTest ?? null).toBeNull();
    expect(hits).toEqual(['POST /reply']);
  });
});

describe('n8n import', () => {
  it('converts Edit Fields, Sort, Remove Duplicates, Date & Time, error outputs and sticky notes', () => {
    const file = {
      name: 'Guests',
      nodes: [
        { id: '1', name: 'Start', type: 'n8n-nodes-base.manualTrigger', position: [0, 0], parameters: {} },
        { id: '2', name: 'Tidy', type: 'n8n-nodes-base.set', position: [200, 0], parameters: { mode: 'manual', assignments: { assignments: [{ name: 'guest', value: '={{ $json.name }}', type: 'string' }, { name: 'n', value: 3, type: 'number' }] }, includeOtherFields: true } },
        { id: '3', name: 'Order', type: 'n8n-nodes-base.sort', position: [400, 0], parameters: { sortFieldsUi: { sortField: [{ fieldName: 'checkIn', order: 'descending' }] } } },
        { id: '4', name: 'Once', type: 'n8n-nodes-base.removeDuplicates', position: [600, 0], parameters: { compare: 'selectedFields', fieldsToCompare: 'phone, email' } },
        { id: '5', name: 'Day before', type: 'n8n-nodes-base.dateTime', position: [800, 0], parameters: { operation: 'subtractFromDate', magnitude: '={{ $json.checkIn }}', timeToSubtract: 'days', duration: 1, outputFieldName: 'remindOn' }, onError: 'continueErrorOutput' },
        { id: '6', name: 'Alert', type: 'n8n-nodes-base.noOp', position: [1000, 200], parameters: {} },
        { id: '7', name: 'Note', type: 'n8n-nodes-base.stickyNote', position: [0, 300], parameters: { content: '## Guest emails\nSends the check-in email', width: 300, height: 180, color: 5 } },
      ],
      connections: {
        Start: { main: [[{ node: 'Tidy', type: 'main', index: 0 }]] },
        Tidy: { main: [[{ node: 'Order', type: 'main', index: 0 }]] },
        Order: { main: [[{ node: 'Once', type: 'main', index: 0 }]] },
        Once: { main: [[{ node: 'Day before', type: 'main', index: 0 }]] },
        'Day before': { main: [[], [{ node: 'Alert', type: 'main', index: 0 }]] },
      },
    };
    const res = convertN8n(file);
    expect(res.report.unsupported).toEqual([]);
    const by = (name: string) => res.definition.nodes.find((n) => n.name === name)!;
    expect(by('Tidy')).toMatchObject({ type: 'data.editFields', config: { fields: [{ key: 'guest', value: '{{ $json.name }}' }, { key: 'n', value: 3 }], keepOthers: true } });
    expect(by('Order')).toMatchObject({ type: 'logic.sort', config: { field: 'checkIn', order: 'desc' } });
    expect(by('Once')).toMatchObject({ type: 'logic.removeDuplicates', config: { compare: 'fields', fields: 'phone, email' } });
    expect(by('Day before')).toMatchObject({ type: 'data.dateTime', onError: 'errorOutput', config: { action: 'add', direction: 'subtract', amount: '1', unit: 'days', saveAs: 'remindOn' } });
    expect(res.definition.connections.find((c) => c.target === by('Alert').id)!.sourceHandle).toBe('error');
    expect(res.definition.settings!.stickyNotes![0]).toMatchObject({ text: 'Guest emails\nSends the check-in email', color: 'blue' });
  });
});
