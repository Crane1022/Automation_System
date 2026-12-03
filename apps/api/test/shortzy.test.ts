import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Timestamp, FieldValue } from 'firebase-admin/firestore';
import { createDefaultRegistry, type AiRequest, type NodeServices } from '@widebed/nodes';
import { runWorkflow, validateWorkflow } from '@widebed/engine';
import type { WorkflowDefinition } from '@widebed/shared';
import { createMemoryRepositories } from '../src/repositories/memory.js';
import { chatMemoryFor } from '../src/services/execution-service.js';
import { fromPlain } from '../src/services/credential-service.js';

/** docs/workflows/KL_Short_Stay_Shortzy_chatbot.widebed.json (1 Dec 2026): the Shortzy chat box for shortstay.com.my. */
function findFile(rel: string) {
  let dir = process.cwd();
  for (let i = 0; i < 6; i++, dir = path.dirname(dir)) if (fs.existsSync(path.join(dir, rel))) return path.join(dir, rel);
  throw new Error(`${rel} not found`);
}
const file = JSON.parse(fs.readFileSync(findFile('docs/workflows/KL_Short_Stay_Shortzy_chatbot.widebed.json'), 'utf8'));
const SHEET_ID = 'SHORTZY1234567890123456';
function definition(): WorkflowDefinition {
  const def = structuredClone(file.workflow.definition) as WorkflowDefinition;
  for (const n of def.nodes) if (n.type === 'ai.chatbot') for (const l of n.config.lookups as any[]) l.spreadsheet = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`;
  return def;
}
const registry = createDefaultRegistry();
const repos = createMemoryRepositories();
const profile = { name: 'Neo', phone: '+60111604824', phoneKey: '60111604824', countryCode: '+60', phoneNumber: '111604824', email: 'neo@example.com' };

// The KL Listing tab: row 1 is a note, the column names are in row 2.
const LISTING = [
  ['', 'DO NOT EDIT HERE! ONLY CAN EDIT URL', '', '', '', 'ONLY EDIT URL'],
  ['Post ID', 'Listing Name', 'Category', 'URL', 'Price', 'Bedrooms', 'Status'],
  ['47167', 'Idaman Residence KLCC 3 Bedroom', 'Monthly Stay', 'https://klshortstay.com.my/idaman-residence-klcc-3-bedroom', '194', '3', 'publish'],
  ['45454', 'Cozy 1 Bedroom NOVO Suites', 'Flexible Stay', '', '260', '1', 'expired'],
];

function setup(counterNext: number | null, existing: Record<string, unknown>[] = []) {
  const writes: { op: string; path: string; data: Record<string, unknown> }[] = [];
  const sheetReads: string[] = [];
  const store: Record<string, Record<string, unknown>> = {};
  let counter = counterNext;
  const http = {
    async request(req: { url: string }) {
      const u = new URL(req.url);
      const p = decodeURIComponent(u.pathname.replace('/v4/spreadsheets/', ''));
      const [id, rest = ''] = p.split(/\/(.*)/s);
      const res = (status: number, body: unknown) => ({ status, statusText: '', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), url: '' });
      if (id !== SHEET_ID) return res(404, {});
      if (!rest) return res(200, { sheets: [{ properties: { title: 'KL Listing' } }] });
      sheetReads.push(rest);
      return res(200, { range: `'KL Listing'!A1:G${LISTING.length}`, values: LISTING });
    },
  };
  const fsAccess = {
    query: async (collection: string) => (collection === 'offlineInquiries' ? existing : []),
    get: async (p: string) => (p === 'counters/offlineInquiries' && counterNext != null ? { id: 'offlineInquiries', path: p, data: { next: counterNext } } : null),
    create: async (collection: string, data: Record<string, unknown>, docId?: string) => {
      const p = `${collection}/${docId}`;
      if (store[p]) throw new Error('ALREADY_EXISTS');
      store[p] = data;
      writes.push({ op: 'create', path: p, data });
      return { id: docId!, path: p };
    },
    update: async (p: string, data: Record<string, unknown>) => void writes.push({ op: 'update', path: p, data }),
    // The real one is a database transaction (credential-service.ts): take the number, move the counter up.
    nextNumber: async (p: string, field: string, start: number) => {
      const n = counter ?? start;
      counter = n + 1;
      writes.push({ op: 'update', path: p, data: { [field]: counter } });
      return n;
    },
  };
  return { writes, sheetReads, http, fsAccess };
}

async function run(body: Record<string, unknown>, answers: string[] = [], env = setup(7)) {
  const calls: AiRequest[] = [];
  const replies: any[] = [];
  const services = {
    http: env.http,
    googleToken: async () => ({ accessToken: 'g-token', email: 'support@widebed.com', scopes: [] }),
    ai: async (_id: string, req: AiRequest) => (calls.push(req), { text: answers.shift() ?? '{"reply":"?"}', model: 'fake' }),
    firestore: async () => env.fsAccess,
    chatMemory: chatMemoryFor(repos, 'wf_shortzy'),
    respond: async (r: { body: unknown }) => void replies.push(r.body),
  } as unknown as NodeServices;
  const r = await runWorkflow({ executionId: crypto.randomUUID(), workflowId: 'wf_shortzy', definition: definition(), registry, services, triggerItems: [{ json: { body, headers: {}, query: {}, method: 'POST' } }] });
  return { r, replies, calls, ...env };
}

describe('Shortzy (KL Short Stay chat box)', () => {
  it('is a valid workflow that only accepts the KL Short Stay sites', () => {
    expect(validateWorkflow(definition(), registry)).toEqual([]);
    expect(definition().nodes.find((n) => n.type === 'trigger.webhook')!.config.allowedOrigins).toContain('https://shortstay.com.my');
  });

  it('searches the KL Listing sheet (column names in row 2) and answers', async () => {
    const { r, replies, calls, writes } = await run({ action: 'message', message: '3 bedroom near KLCC for 2 months?', sessionId: 'z1', profile },
      ['{"lookup":"KL Listing","find":"KLCC"}', '{"reply":"**Idaman Residence KLCC 3 Bedroom** https://klshortstay.com.my/idaman-residence-klcc-3-bedroom"}']);
    expect(r.status).toBe('success');
    expect(replies).toEqual([{ reply: '**Idaman Residence KLCC 3 Bedroom** https://klshortstay.com.my/idaman-residence-klcc-3-bedroom' }]);
    const searched = JSON.stringify(calls[1]);
    expect(searched).toContain('\\"Listing Name\\": \\"Idaman Residence KLCC 3 Bedroom\\"');
    expect(searched).not.toContain('DO NOT EDIT');
    expect(JSON.stringify(calls[0])).toContain('Bookings are non-cancellable and non-refundable');
    expect(JSON.stringify(calls[0])).toContain('Guest name: Neo');
    expect(writes).toEqual([]);
  });

  it('“Contact me?: Yes” takes the next LD number safely, then saves the PMS tenant lead and the contact', async () => {
    const form = 'Contact me?: Yes, please contact me\nLooking for: 2 Bedroom near KLCC\nCheck-in date: 2026-12-20\nHow long: Monthly stay\nBudget: RM 4,000';
    const { r, replies, writes } = await run({ action: 'message', message: form, sessionId: 'z2', page: 'https://shortstay.com.my/', profile },
      ['{"reply":"Thank you, Neo! Our team will contact you soon.\\n[[lead: Looking for: 2 Bedroom KLCC; Guests: 3; Note: Family of 3, monthly stay.]]"}']);
    expect(r.status).toBe('success');
    expect(replies).toEqual([{ reply: 'Thank you, Neo! Our team will contact you soon.' }]);
    expect(writes.map((w) => `${w.op} ${w.path}`)).toEqual(['update counters/offlineInquiries', 'create offlineInquiries/LD-0007', 'create offlineInquiries/LD-0007/private/main']);
    expect(writes[0]!.data).toEqual({ next: 8 });
    writes.shift();
    expect(writes[0]!.data).toMatchObject({
      lookingFor: '2 Bedroom near KLCC · Monthly stay · from 2026-12-20 · 3 guests', source: 'Website chat', budget: 'RM 4,000', status: 'new',
      assignedToUid: null, loggedByName: 'Shortzy (website chat)', bookingId: null, note: 'Family of 3, monthly stay.', sessionId: 'z2',
      createdAt: { $timestamp: 'now' }, updatedAt: { $timestamp: 'now' },
    });
    expect((writes[0]!.data.history as any[])[0]).toMatchObject({ by: 'Shortzy', text: 'Logged by Shortzy from the shortstay.com.my chat: Family of 3, monthly stay.' });
    expect(writes[1]!.data).toEqual({ contactName: 'Neo', phone: '+60111604824', phoneKey: '60111604824', email: 'neo@example.com' });
  });

  it('a second “yes” in the same chat adds no second lead; no counter yet starts at LD-0001', async () => {
    let t = await run({ action: 'message', message: 'Contact me?: Yes, please contact me', sessionId: 'z3', profile }, ['{"reply":"Thanks!"}'], setup(7, [{ id: 'LD-0007', path: 'offlineInquiries/LD-0007', sessionId: 'z3' }]));
    expect(t.writes).toEqual([]);
    expect(t.replies).toEqual([{ reply: 'Thanks!' }]);
    t = await run({ action: 'message', message: 'Contact me?: Yes, please contact me', sessionId: 'z4', profile }, ['{"reply":"Thanks!"}'], setup(null));
    expect(t.writes.map((w) => w.path)).toEqual(['counters/offlineInquiries', 'offlineInquiries/LD-0001', 'offlineInquiries/LD-0001/private/main']);
    expect(t.writes[1]!.data.lookingFor).toBe('Asked in the website chat');
  });

  it('a taken LD number saves no lead, still replies, and the next visitor gets the next number', async () => {
    const env = setup(7);
    await env.fsAccess.create('offlineInquiries', {}, 'LD-0007');
    env.writes.length = 0;
    const { r, replies, writes } = await run({ action: 'message', message: 'Contact me?: Yes, please contact me', sessionId: 'z5', profile }, ['{"reply":"Thanks!"}'], env);
    expect(r.status).toBe('success');
    expect(replies).toEqual([{ reply: 'Thanks!' }]);
    // Only the counter moved (LD-0007 was used up), so the counter cannot get stuck on a taken number.
    expect(writes.map((w) => `${w.op} ${w.path}`)).toEqual(['update counters/offlineInquiries']);
    const next = await run({ action: 'message', message: 'Contact me?: Yes, please contact me', sessionId: 'z5b', profile }, ['{"reply":"Thanks!"}'], env);
    expect(next.writes.map((w) => `${w.op} ${w.path}`)).toContain('create offlineInquiries/LD-0008');
  });

  it('“No, thanks” saves nothing; End chat forgets the conversation', async () => {
    let t = await run({ action: 'message', message: 'Contact me?: No, thanks', sessionId: 'z6', profile }, ['{"reply":"No problem!"}']);
    expect(t.writes).toEqual([]);
    t = await run({ action: 'end', sessionId: 'z1', profile });
    expect(t.replies).toEqual([{ reply: 'Your chat has ended. Thank you for chatting with KL Short Stay!' }]);
    expect(await chatMemoryFor(repos, 'wf_shortzy').load('z1')).toEqual([]);
  });
});

describe('Firebase writes: { "$timestamp": … }', () => {
  it('becomes a real Firestore timestamp', () => {
    const out = fromPlain({ a: { $timestamp: 'now' }, b: { $timestamp: '2026-12-01T09:00:00+08:00' }, c: [{ d: 1 }], e: { $timestamp: 'x', f: 1 } }) as any;
    expect(out.a).toEqual(FieldValue.serverTimestamp());
    expect(out.b).toBeInstanceOf(Timestamp);
    expect((out.b as Timestamp).toDate().toISOString()).toBe('2026-12-01T01:00:00.000Z');
    expect(out.c).toEqual([{ d: 1 }]);
    expect(out.e).toEqual({ $timestamp: 'x', f: 1 });
    expect(() => fromPlain({ a: { $timestamp: 'not a date' } })).toThrow('not a date');
  });
});
