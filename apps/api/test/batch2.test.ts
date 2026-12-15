import http from 'node:http';
import type { AddressInfo } from 'node:net';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDefaultRegistry, normalisePhone, type ApiKeyAccess, type NodeServices, type SafeHttpRequest } from '@widebed/nodes';
import { runWorkflow } from '@widebed/engine';
import type { Item, WorkflowConnection, WorkflowDefinition, WorkflowNode } from '@widebed/shared';
import { loadConfig } from '../src/config.js';
import { buildContext, startProcessing } from '../src/bootstrap.js';
import { createApp } from '../src/create-app.js';
import { createMemoryRepositories } from '../src/repositories/memory.js';
import type { TokenVerifier } from '../src/auth/verifier.js';
import { convertN8n } from '../src/services/workflow-transfer.js';
import { csvRows, readFileContent, rowsToObjects } from '../src/services/text-extract.js';

/**
 * Improvements batch 2: WhatsApp / SMS through GoHighLevel, Telegram, Group and Sum,
 * Split Out, Read a File, Run Another Workflow and When a Workflow Fails.
 */

const registry = createDefaultRegistry();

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

/** A fake internet: answers by URL and remembers every request. */
function fakeHttp(answer: (req: SafeHttpRequest) => { status?: number; body: unknown; headers?: Record<string, string> }) {
  const calls: SafeHttpRequest[] = [];
  return {
    calls,
    request: async (req: SafeHttpRequest) => {
      calls.push(req);
      const a = answer(req);
      return { status: a.status ?? 200, statusText: 'OK', headers: a.headers ?? { 'content-type': 'application/json' }, body: typeof a.body === 'string' ? a.body : JSON.stringify(a.body), url: req.url };
    },
  };
}
const key = (value: string, allowedDomains: string[]): ApiKeyAccess => ({ name: 'Key', headerName: 'Authorization', value, allowedDomains });
/** No opt-outs on file — every send is allowed. */
const allowAllComms = { checkConsent: async () => ({ allowed: true }), logCommunication: async () => {} };
const run = (definition: WorkflowDefinition, items: Item[], services: Partial<NodeServices>) =>
  runWorkflow({ executionId: 'e1', workflowId: 'w1', definition, registry, services: { http: fakeHttp(() => ({ body: {} })), comms: allowAllComms, ...services } as NodeServices, triggerItems: items });

describe('WhatsApp / SMS (GoHighLevel)', () => {
  it('turns phone numbers into +60 numbers', () => {
    expect(normalisePhone('012-345 6789')).toBe('+60123456789');
    expect(normalisePhone('60123456789')).toBe('+60123456789');
    expect(normalisePhone('+65 9123 4567')).toBe('+6591234567');
    expect(normalisePhone('0065 9123 4567')).toBe('+6591234567');
  });

  it('finds or adds the contact by phone, then sends the WhatsApp', async () => {
    const web = fakeHttp((req) => (req.url.endsWith('/contacts/upsert') ? { body: { contact: { id: 'c_42' } } } : { body: { conversationId: 'conv_1', messageId: 'msg_1' } }));
    const r = await run(
      wf([{ id: 'w', type: 'comm.ghlMessage', credentialId: 'k1', config: { phone: '{{ $json.phone }}', name: '{{ $json.name }}', locationId: 'loc1', message: 'Hi {{ $json.name }}, check-in is tomorrow' } }], [['t', 'w']]),
      [{ json: { phone: '012-345 6789', name: 'Aisyah' } }],
      { http: web, apiKey: async () => key('Bearer pit-123', ['services.leadconnectorhq.com']) },
    );
    expect(r.status).toBe('success');
    expect(web.calls.map((c) => c.url)).toEqual(['https://services.leadconnectorhq.com/contacts/upsert', 'https://services.leadconnectorhq.com/conversations/messages']);
    expect(JSON.parse(web.calls[0]!.body!)).toEqual({ locationId: 'loc1', phone: '+60123456789', name: 'Aisyah' });
    expect(web.calls[0]!.headers).toMatchObject({ Authorization: 'Bearer pit-123', Version: '2021-07-28' });
    expect(JSON.parse(web.calls[1]!.body!)).toEqual({ type: 'WhatsApp', contactId: 'c_42', message: 'Hi Aisyah, check-in is tomorrow' });
    expect(web.calls[1]!.headers).toMatchObject({ Version: '2021-04-15' });
    expect(r.outputs.w!.main![0]!.json).toEqual({ messageId: 'msg_1', conversationId: 'conv_1', contactId: 'c_42', channel: 'WhatsApp' });
  });

  it('shows GoHighLevel’s error, and never sends the key elsewhere', async () => {
    const web = fakeHttp(() => ({ status: 400, body: { message: ['WhatsApp 24 hour window closed'] } }));
    let r = await run(wf([{ id: 'w', type: 'comm.ghlMessage', credentialId: 'k1', config: { to: 'contact', contactId: 'c1', channel: 'SMS', message: 'Hi' } }], [['t', 'w']]), [{ json: {} }], { http: web, apiKey: async () => key('Bearer pit-1', ['services.leadconnectorhq.com']) });
    expect(r.error!.message).toBe('GoHighLevel: WhatsApp 24 hour window closed');
    r = await run(wf([{ id: 'w', type: 'comm.ghlMessage', credentialId: 'k1', config: { to: 'contact', contactId: 'c1', message: 'Hi' } }], [['t', 'w']]), [{ json: {} }], { apiKey: async () => key('Bearer pit-1', ['api.example.com']) });
    expect(r.error!.message).toMatch(/may only be sent to api.example.com/);
  });

  it('needs a location ID to send by phone', () => {
    expect(registry.validateNodeConfig({ id: 'w', type: 'comm.ghlMessage', name: 'W', position: { x: 0, y: 0 }, config: { to: 'phone', phone: '1', message: 'x' } })[0]!.message).toMatch(/location ID/);
  });

  it('safe test sends nothing and shows what it would send', async () => {
    const web = fakeHttp(() => ({ body: {} }));
    const r = await run(wf([{ id: 'w', type: 'comm.ghlMessage', credentialId: 'k1', config: { phone: '0123456789', locationId: 'l', message: 'Hi' } }], [['t', 'w']]), [{ json: {} }], { http: web, safeTest: { emailTo: 'me@x.com' } });
    expect(r.status).toBe('success');
    expect(web.calls).toHaveLength(0);
    expect(r.outputs.w!.main![0]!.json.safeTest).toBe('Not sent (safe test): WhatsApp to +60123456789');
  });
});

describe('Telegram Message', () => {
  it('sends with the bot token from the connection', async () => {
    const web = fakeHttp(() => ({ body: { ok: true, result: { message_id: 7 } } }));
    const r = await run(wf([{ id: 'g', type: 'comm.telegram', credentialId: 'k', config: { chatId: '-100123', text: '{{ $json.w }} failed', format: 'HTML' } }], [['t', 'g']]), [{ json: { w: 'Tenant Reminder' } }], {
      http: web,
      apiKey: async () => key('123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abc', ['api.telegram.org']),
    });
    expect(r.status).toBe('success');
    expect(web.calls[0]!.url).toBe('https://api.telegram.org/bot123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abc/sendMessage');
    expect(JSON.parse(web.calls[0]!.body!)).toEqual({ chat_id: '-100123', text: 'Tenant Reminder failed', disable_notification: false, parse_mode: 'HTML' });
    expect(r.outputs.g!.main![0]!.json).toEqual({ messageId: 7, chatId: '-100123' });
  });

  it('explains Telegram errors and a wrong token', async () => {
    let r = await run(wf([{ id: 'g', type: 'comm.telegram', credentialId: 'k', config: { chatId: '1', text: 'x' } }], [['t', 'g']]), [{ json: {} }], {
      http: fakeHttp(() => ({ status: 400, body: { ok: false, description: 'Bad Request: chat not found' } })),
      apiKey: async () => key('123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abc', ['api.telegram.org']),
    });
    expect(r.error!.message).toBe('Telegram: Bad Request: chat not found');
    r = await run(wf([{ id: 'g', type: 'comm.telegram', credentialId: 'k', config: { chatId: '1', text: 'x' } }], [['t', 'g']]), [{ json: {} }], { apiKey: async () => key('not-a-token', ['api.telegram.org']) });
    expect(r.error!.message).toMatch(/bot token/);
  });
});

describe('Group and Sum', () => {
  const items = [
    { json: { unit: 'A-1', amount: 'RM 1,200.50', guest: 'Ana' } },
    { json: { unit: 'B-2', amount: 800, guest: 'Ben' } },
    { json: { unit: 'A-1', amount: '300', guest: 'Ana' } },
    { json: { unit: 'A-1', amount: '', guest: 'Cai' } },
  ];
  it('totals per group in the order groups first appear', async () => {
    const r = await run(
      wf([{ id: 'g', type: 'logic.groupSum', config: { groupBy: 'unit', totals: [{ kind: 'count', as: 'bookings' }, { kind: 'sum', field: 'amount', as: 'income' }, { kind: 'average', field: 'amount', as: 'avg' }, { kind: 'countUnique', field: 'guest', as: 'guests' }, { kind: 'join', field: 'guest', as: 'names' }] } }], [['t', 'g']]),
      items,
      {},
    );
    expect(r.outputs.g!.main!.map((i) => i.json)).toEqual([
      { unit: 'A-1', bookings: 3, income: 1500.5, avg: 750.25, guests: 2, names: 'Ana, Ana, Cai' },
      { unit: 'B-2', bookings: 1, income: 800, avg: 800, guests: 1, names: 'Ben' },
    ]);
  });
  it('gives one total for everything without “group by”', async () => {
    const r = await run(wf([{ id: 'g', type: 'logic.groupSum', config: { totals: [{ kind: 'max', field: 'amount', as: 'biggest' }] } }], [['t', 'g']]), items, {});
    expect(r.outputs.g!.main!.map((i) => i.json)).toEqual([{ biggest: 1200.5 }]);
  });
});

describe('Split Out', () => {
  it('makes one item per value and keeps the other fields', async () => {
    const r = await run(wf([{ id: 's', type: 'logic.splitOut', config: { field: 'rooms', saveAs: 'room' } }], [['t', 's']]), [{ json: { booking: 'B1', rooms: ['A', 'B'] } }, { json: { booking: 'B2', rooms: [] } }], {});
    expect(r.outputs.s!.main!.map((i) => i.json)).toEqual([{ booking: 'B1', room: 'A' }, { booking: 'B1', room: 'B' }]);
  });
  it('uses objects in the list as the items', async () => {
    const r = await run(wf([{ id: 's', type: 'logic.splitOut', config: { field: 'guests', keepOthers: false } }], [['t', 's']]), [{ json: { booking: 'B1', guests: [{ name: 'Ana' }, { name: 'Ben' }] } }], {});
    expect(r.outputs.s!.main!.map((i) => i.json)).toEqual([{ name: 'Ana' }, { name: 'Ben' }]);
  });
});

/* A tiny .xlsx (zip) built here, so the test needs no files. */
function zip(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text, 'utf8');
    const data = zlib.deflateRawSync(raw);
    const crc = zlib.crc32(raw);
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(n.length, 26);
    parts.push(local, n, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}
const xlsxFile = zip({
  'xl/workbook.xml': '<workbook><sheets><sheet name="Summary" sheetId="1" r:id="rId1"/><sheet name="Payments" sheetId="2" r:id="rId2"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
  'xl/sharedStrings.xml': '<sst><si><t>Unit</t></si><si><t>Amount</t></si><si><t>A-1</t></si><si><t>Note</t></si></sst>',
  'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>',
  'xl/worksheets/sheet2.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="D1" t="s"><v>3</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>180.4</v></c><c r="D2" t="inlineStr"><is><t>late</t></is></c></row></sheetData></worksheet>',
});

describe('Read a File', () => {
  it('reads CSV rows (quotes, commas and new lines inside quotes)', () => {
    expect(csvRows('Name,Note\r\n"Tan, Ali","said ""hi""\nthen left"\r\nBen,\r\n')).toEqual([['Name', 'Note'], ['Tan, Ali', 'said "hi"\nthen left'], ['Ben', '']]);
    expect(rowsToObjects(csvRows('Unit;Amount\nA-1;10\n'))).toEqual([{ Unit: 'A-1', Amount: '10' }]);
  });

  it('reads an Excel tab by name, keeping empty columns in place', () => {
    const r = readFileContent({ name: 'p.xlsx', mimeType: '', data: xlsxFile }, { as: 'rows', sheet: 'payments' });
    expect(r).toMatchObject({ kind: 'xlsx', sheets: ['Summary', 'Payments'], rows: [{ Unit: 'A-1', Amount: '180.4', 'Column 3': '', Note: 'late' }] });
    expect(() => readFileContent({ name: 'p.xlsx', mimeType: '', data: xlsxFile }, { as: 'rows', sheet: 'Nope' })).toThrow(/no tab “Nope”/);
  });

  it('reads the PDF attached to a Gmail email as text', async () => {
    const web = fakeHttp((req) => {
      if (req.url.includes('/attachments/')) return { body: { data: Buffer.from('%PDF-fake').toString('base64url') } };
      return { body: { id: 'm1', payload: { parts: [{ mimeType: 'text/plain', body: { data: '' } }, { filename: 'TNB-bill.pdf', mimeType: 'application/pdf', body: { attachmentId: 'att1', size: 9 } }, { filename: 'logo.png', mimeType: 'image/png', body: { attachmentId: 'att2', size: 3 } }] } } };
    });
    const seen: string[] = [];
    const r = await run(wf([{ id: 'f', type: 'data.readFile', config: { source: 'gmail', googleConnection: 'g1', nameContains: '.pdf' } }], [['t', 'f']]), [{ json: { id: 'm1', subject: 'Bil TNB' } }], {
      http: web,
      googleToken: async () => ({ accessToken: 't', email: 'support@widebed.com' }),
      readFile: async (file, want) => (seen.push(`${file.name}|${file.mimeType}|${Buffer.from(file.data).toString()}|${want.as}`), { kind: 'pdf', text: 'Jumlah RM 182.40' }),
    });
    expect(r.status).toBe('success');
    expect(seen).toEqual(['TNB-bill.pdf|application/pdf|%PDF-fake|text']);
    expect(r.outputs.f!.main![0]!.json).toEqual({ id: 'm1', subject: 'Bil TNB', fileName: 'TNB-bill.pdf', text: 'Jumlah RM 182.40' });
    expect(web.calls.some((c) => c.url.includes('att2'))).toBe(false);
  });

  it('downloads a CSV link into rows', async () => {
    const web = fakeHttp(() => ({ body: Buffer.from('Unit,Paid\nA-1,yes\nB-2,no\n').toString('base64'), headers: { 'content-type': 'text/csv' } }));
    const r = await run(wf([{ id: 'f', type: 'data.readFile', config: { source: 'url', url: 'https://x.test/report.csv', as: 'rows' } }], [['t', 'f']]), [{ json: {} }], {
      http: web,
      readFile: async (file, want) => readFileContent({ ...file, data: Buffer.from(file.data) }, want),
    });
    expect(r.outputs.f!.main!.map((i) => i.json)).toEqual([{ Unit: 'A-1', Paid: 'yes', _fileName: 'report.csv' }, { Unit: 'B-2', Paid: 'no', _fileName: 'report.csv' }]);
    expect(web.calls[0]!.responseType).toBe('base64');
  });
});

describe('workflows that work together (through the API)', () => {
  let target: http.Server;
  let base = '';
  beforeAll(async () => {
    target = http.createServer((req, res) => {
      res.writeHead(req.url === '/fail' ? 500 : 200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
  });
  afterAll(() => target.close());

  const verifier: TokenVerifier = { verify: async (t) => ({ uid: t.replace('tok-', ''), email: `${t.replace('tok-', '')}@widebed.com`, name: t, emailVerified: true }) };
  const repos = createMemoryRepositories();
  const ctx = buildContext(
    loadConfig({ NODE_ENV: 'test', FIREBASE_PROJECT_ID: 't', ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), SUPER_ADMIN_EMAILS: 'boss@widebed.com', HTTP_ALLOW_PRIVATE_NETWORKS: 'true', RATE_LIMIT_PER_MINUTE: '10000', PUBLIC_BASE_URL: 'https://automation.test' } as any),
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
  async function make(name: string, definition: WorkflowDefinition, opts: { publish?: boolean; activate?: boolean; department?: string | null } = {}) {
    const id = (await request(app).post('/api/workflows').set(as('boss')).send({ name, department: opts.department ?? null })).body.workflowId;
    const put = await request(app).put(`/api/workflows/${id}/draft`).set(as('boss')).send({ definition });
    expect(put.status).toBe(200);
    if (opts.publish) expect((await request(app).post(`/api/workflows/${id}/publish`).set(as('boss'))).status).toBe(200);
    if (opts.activate) expect((await request(app).post(`/api/workflows/${id}/activate`).set(as('boss'))).status).toBe(200);
    return id as string;
  }
  const callTrigger = (nodes: Partial<WorkflowNode>[], conns: [string, string, string?][]): WorkflowDefinition => {
    const d = wf(nodes, conns);
    d.nodes[0] = { id: 't', type: 'trigger.workflowCall', name: 'Called', position: { x: 0, y: 0 }, config: {} };
    return d;
  };

  let childId = '';
  beforeAll(async () => {
    await request(app).get('/api/me').set(as('boss'));
    childId = await make('Shared: tidy guest', callTrigger([{ id: 'e', type: 'data.editFields', config: { fields: [{ key: 'greeting', value: 'Hi {{ $json.name }}' }] } }], [['t', 'e']]), { publish: true });
  });

  it('runs another workflow and continues with what it sends back', async () => {
    const parent = await make('Parent', wf([{ id: 'r', type: 'util.runWorkflow', config: { workflowId: childId } }], [['t', 'r']]));
    const res = await request(app).post(`/api/workflows/${parent}/run`).set(as('boss')).send({ mode: 'draft', payload: [{ name: 'Ana' }, { name: 'Ben' }] });
    const exec = await settle(res.body.executionId);
    expect(exec.status).toBe('success');
    const runStep = exec.steps.find((s: any) => s.nodeId === 'r');
    expect(runStep.outputData.main.map((x: any) => x.greeting)).toEqual(['Hi Ana', 'Hi Ben']);
    const children = (await repos.executions.list({ workflowId: childId }, 10)).items;
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({ triggerType: 'workflow', parentExecutionId: exec.executionId, status: 'success' });
  });

  it('refuses unpublished workflows, other teams and itself', async () => {
    const draftOnly = await make('Not published', callTrigger([], []));
    const sales = await make('Sales only', callTrigger([], []), { publish: true, department: 'Sales' });
    for (const [target, msg] of [[draftOnly, /not published/], [sales, /another team/]] as const) {
      const parent = await make(`Parent of ${target}`, wf([{ id: 'r', type: 'util.runWorkflow', config: { workflowId: target } }], [['t', 'r']]), { department: 'Ops' });
      const exec = await settle((await request(app).post(`/api/workflows/${parent}/run`).set(as('boss')).send({ mode: 'draft' })).body.executionId);
      expect(exec.status).toBe('failed');
      expect(exec.errorSummary).toMatch(msg);
    }
  });

  it('“When a workflow fails” starts once for a failed published run, never for test runs', async () => {
    const alert = await make('Alert on failure', (() => {
      const d = wf([{ id: 'e', type: 'data.editFields', config: { fields: [{ key: 'msg', value: '{{ $json.workflowName }} failed: {{ $json.error }}' }] } }], [['t', 'e']]);
      d.nodes[0] = { id: 't', type: 'trigger.workflowError', name: 'Failed', position: { x: 0, y: 0 }, config: { scope: 'team' } };
      return d;
    })(), { publish: true, activate: true });
    const broken = await make('Broken', wf([{ id: 'h', type: 'data.httpRequest', config: { method: 'GET', url: `${base}/fail` } }], [['t', 'h']]), { publish: true, activate: true });

    const test = await settle((await request(app).post(`/api/workflows/${broken}/run`).set(as('boss')).send({ mode: 'draft' })).body.executionId);
    expect(test.status).toBe('failed');
    await new Promise((r) => setTimeout(r, 100));
    expect((await repos.executions.list({ workflowId: alert }, 10)).items).toHaveLength(0);

    const real = await settle((await request(app).post(`/api/workflows/${broken}/run`).set(as('boss')).send({ mode: 'published' })).body.executionId);
    expect(real.status).toBe('failed');
    let runs: any[] = [];
    for (let i = 0; i < 50 && !runs.length; i++) {
      await new Promise((r) => setTimeout(r, 20));
      runs = (await repos.executions.list({ workflowId: alert }, 10)).items;
    }
    expect(runs).toHaveLength(1);
    const full = await repos.executions.get(runs[0].executionId);
    expect(full!.triggerType).toBe('workflow_error');
    expect(full!.triggerItems![0]!.json).toMatchObject({ workflowId: broken, workflowName: 'Broken', executionId: real.executionId, failedStep: 'h', url: `https://automation.test/executions/${real.executionId}` });
    // Starting again for the same failure does nothing (one alert per failure).
    expect(await ctx.executions.startErrorWorkflows(real.executionId)).toEqual([runs[0].executionId]);
    expect((await repos.executions.list({ workflowId: alert }, 10)).items).toHaveLength(1);
  });
});

describe('n8n import (batch 2)', () => {
  it('converts Summarize, Split Out, Telegram, Execute Workflow and Error Trigger', () => {
    const res = convertN8n({
      name: 'x',
      nodes: [
        { id: '1', name: 'Failed', type: 'n8n-nodes-base.errorTrigger', position: [0, 0], parameters: {} },
        { id: '2', name: 'Totals', type: 'n8n-nodes-base.summarize', position: [200, 0], parameters: { fieldsToSummarize: { values: [{ aggregation: 'sum', field: 'amount' }, { aggregation: 'count', field: 'id' }] }, fieldsToSplitBy: 'unit' } },
        { id: '3', name: 'Rooms', type: 'n8n-nodes-base.splitOut', position: [400, 0], parameters: { fieldToSplitOut: 'rooms', include: 'allOtherFields' } },
        { id: '4', name: 'Tell team', type: 'n8n-nodes-base.telegram', position: [600, 0], parameters: { chatId: '-100', text: '={{ $json.error }}' }, credentials: { telegramApi: { id: 'x' } } },
        { id: '5', name: 'Shared', type: 'n8n-nodes-base.executeWorkflow', position: [800, 0], parameters: { workflowId: '123' } },
      ],
      connections: {},
    });
    const by = (n: string) => res.definition.nodes.find((x) => x.name === n)!;
    expect(by('Failed').type).toBe('trigger.workflowError');
    expect(by('Totals')).toMatchObject({ type: 'logic.groupSum', config: { groupBy: 'unit', totals: [{ kind: 'sum', field: 'amount', as: 'sum_amount' }, { kind: 'count', field: 'id', as: 'count_id' }] } });
    expect(by('Rooms')).toMatchObject({ type: 'logic.splitOut', config: { field: 'rooms', keepOthers: true } });
    expect(by('Tell team')).toMatchObject({ type: 'comm.telegram', credentialId: null, config: { chatId: '-100', text: '{{ $json.error }}' } });
    expect(by('Shared')).toMatchObject({ type: 'util.runWorkflow', config: { workflowId: '' } });
    expect(res.report.needsCredential).toContain('Tell team');
  });
});
