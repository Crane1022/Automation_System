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

/**
 * docs/workflows/Shortzy_KLShortStay_v2.widebed.json (16 Dec 2026): the Shortzy chat box for
 * shortstay.com.my and klshortstay.com.my — five buttons, photo cards, links on the visitor's website,
 * and the Contact our team form saved as a PMS tenant lead.
 */
function findFile(rel: string) {
  let dir = process.cwd();
  for (let i = 0; i < 6; i++, dir = path.dirname(dir)) if (fs.existsSync(path.join(dir, rel))) return path.join(dir, rel);
  throw new Error(`${rel} not found`);
}
const file = JSON.parse(fs.readFileSync(findFile('docs/workflows/Shortzy_KLShortStay_v2.widebed.json'), 'utf8'));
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
const KL_LISTING = [
  ['', 'DO NOT EDIT HERE! ONLY CAN EDIT URL', '', '', '', 'ONLY EDIT URL'],
  ['Post ID', 'Listing Name', 'Category', 'URL', 'Price', 'Bedrooms', 'Status'],
  ['43024', '2 bedroom @ Sky Suites KLCC', 'Monthly Stay', 'https://shortstay.com.my/properties/2-bedroom-sky-suites-klcc/', '140', '2', 'publish'],
  ['45454', 'Cozy 1 Bedroom NOVO Suites', 'Flexible Stay', '', '260', '1', 'expired'],
];
// The Listings tab (in Willow's sheet): photos and page links.
const LISTINGS = [
  ['Property', 'Listing', 'Area', 'Type', 'Rental', 'Page link', 'Photo'],
  ['Sky Suites', '2 bedroom @ Sky Suites KLCC', 'KLCC, Kuala Lumpur', '2 Bedroom', 'Daily', 'https://shortstay.com.my/properties/2-bedroom-sky-suites-klcc/', 'https://shortstay.com.my/wp-content/uploads/2025/07/sky-400x314.jpg'],
];
const CARD = '[[place: 2 bedroom @ Sky Suites KLCC | https://shortstay.com.my/wp-content/uploads/2025/07/sky-400x314.jpg | https://shortstay.com.my/properties/2-bedroom-sky-suites-klcc/ | KLCC, Kuala Lumpur | from RM 140 / night]]';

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
      if (!rest) return res(200, { sheets: [{ properties: { title: 'KL Listing' } }, { properties: { title: 'Listings' } }] });
      sheetReads.push(rest);
      if (rest.includes('Listings')) return res(200, { range: `'Listings'!A1:G${LISTINGS.length}`, values: LISTINGS });
      return res(200, { range: `'KL Listing'!A1:G${KL_LISTING.length}`, values: KL_LISTING });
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

const CONTACT_FORM = 'Message for our team: Can I view the 2 Bedroom at Sky Suites before I book?\nCheck-in date: 2027-01-05\nBest time to call: Weekdays after 6pm';
// What the chat box sends with each message (sendTranscript: true): the chat so far, cards and forms written out.
const TRANSCRIPT = [
  { from: 'Visitor', text: 'Find a place to stay', at: '2026-12-16T11:50:00' },
  { from: 'Shortzy', text: 'Great, Neo! Tell me what you need.\n(Form: Area, Check-in date, How long, Number of guests, Room type)', at: '2026-12-16T11:50:01' },
  { from: 'Visitor', text: 'Area: KLCC\nCheck-in date: 2027-01-05\nHow long: 1 month+\nNumber of guests: 2\nRoom type: 2 Bedroom', at: '2026-12-16T11:50:30' },
  { from: 'Shortzy', text: 'Here is a pick in KLCC:\nCard: 2 bedroom @ Sky Suites KLCC (from RM 140 / night) https://klshortstay.com.my/properties/2-bedroom-sky-suites-klcc/', at: '2026-12-16T11:50:35' },
  { from: 'Visitor', text: CONTACT_FORM, at: '2026-12-16T11:51:00' },
];

describe('Shortzy v2 (KL Short Stay chat box)', () => {
  it('is a valid workflow that only accepts the two KL Short Stay sites', () => {
    expect(validateWorkflow(definition(), registry)).toEqual([]);
    const origins = definition().nodes.find((n) => n.type === 'trigger.webhook')!.config.allowedOrigins as string;
    expect(origins).toContain('https://shortstay.com.my');
    expect(origins).toContain('https://klshortstay.com.my');
  });

  it('“Find a place to stay” shows the search form at once, without the AI', async () => {
    const { r, replies, calls } = await run({ action: 'message', message: 'Find a place to stay', sessionId: 'f1', profile });
    expect(r.status).toBe('success');
    expect(calls).toEqual([]);
    expect(replies[0].reply).toContain('Great, Neo!');
    expect(replies[0].reply).toContain('[[ask: Area (choice: KLCC/Bukit Bintang/Ampang/Petaling Jaya/Cheras/Anywhere); Check-in date (date); How long (choice:');
  });

  it('“FAQ” shows the common questions; “FAQ: Contact our team” and “Contact our team” show the contact form', async () => {
    let t = await run({ action: 'message', message: 'FAQ', sessionId: 'f2', profile });
    expect(t.calls).toEqual([]);
    expect(t.replies[0].reply).toContain('[[ask: FAQ (choice: How do I pay?/Security deposit/');
    for (const message of ['Contact our team', 'FAQ: Contact our team']) {
      t = await run({ action: 'message', message, sessionId: 'f3', profile });
      expect(t.calls).toEqual([]);
      expect(t.replies[0].reply).toContain('Sure, Neo! Leave a message below, or email us at **inquiry@shortstay.com.my**.');
      expect(t.replies[0].reply).toContain('[[ask: Message for our team (long); Check-in date (date, optional); Check-out date (date, optional); Best time to call (optional)]]');
      expect(t.writes).toEqual([]);
    }
  });

  it('recommends from Listings with a photo card; on klshortstay.com.my the card opens that listing’s klshortstay page, the photo stays', async () => {
    const answer = JSON.stringify({ reply: `Here is a pick in **KLCC** for 2 guests:\n• **2 Bedroom @ Sky Suites KLCC**: sleeps 4\n${CARD}\n[[ask: Next (choice: Cheaper options/Show studios/Contact our team)]]` });
    const form = 'Area: KLCC\nCheck-in date: 2027-01-05\nHow long: 1 month+\nNumber of guests: 2';
    const kl = await run({ action: 'message', message: form, sessionId: 'f4', page: 'https://klshortstay.com.my/', profile },
      ['{"lookup":"Listings","find":"KLCC"}', '{"lookup":"KL Listing","find":"Sky Suites"}', answer]);
    expect(kl.r.status).toBe('success');
    // klshortstay names its pages differently (one page for Sky Suites): klshortstay.com.my/sky-suites-klcc
    expect(kl.replies[0].reply).toContain('[[place: 2 bedroom @ Sky Suites KLCC | https://shortstay.com.my/wp-content/uploads/2025/07/sky-400x314.jpg | https://klshortstay.com.my/sky-suites-klcc | KLCC, Kuala Lumpur | from RM 140 / night]]');
    expect(JSON.stringify(kl.calls[1])).toContain('\\"Photo\\": \\"https://shortstay.com.my/wp-content/uploads/2025/07/sky-400x314.jpg\\"');
    expect(JSON.stringify(kl.calls[2])).toContain('\\"Listing Name\\": \\"2 bedroom @ Sky Suites KLCC\\"');
    const prompt = JSON.stringify(kl.calls[0]);
    expect(prompt).toContain('Website the visitor is on: klshortstay.com.my');
    expect(prompt).toContain('Never ask \\"are you a guest or a host?\\"');
    expect(prompt).toContain('Bookings are **non-cancellable and non-refundable**');
    expect(prompt).toContain('Guest name: Neo');
    expect(kl.writes).toEqual([]);

    // On shortstay.com.my nothing changes.
    const ss = await run({ action: 'message', message: form, sessionId: 'f5', page: 'https://www.shortstay.com.my/properties/', profile }, [JSON.stringify({ reply: CARD })]);
    expect(ss.replies[0].reply).toBe(CARD);
    // On klshortstay: NOVO 1 Bedroom units share one page; a listing klshortstay doesn't have, and the FAQ, keep their working shortstay.com.my links.
    const more = 'https://shortstay.com.my/properties/novo-suites-ampang-1-bedroom-serviced-suite-c/ · https://shortstay.com.my/properties/johor-bahru-danga-bay-this-22-city-view/ · https://shortstay.com.my/faq/';
    const kl2 = await run({ action: 'message', message: form, sessionId: 'f6', page: 'https://klshortstay.com.my/sky-suites-klcc', profile }, [JSON.stringify({ reply: more })]);
    expect(kl2.replies[0].reply).toBe('https://klshortstay.com.my/novo-1bedroom-serviced-suite · https://shortstay.com.my/properties/johor-bahru-danga-bay-this-22-city-view/ · https://shortstay.com.my/faq/');
  });

  it('the contact form takes the next LD number safely and saves the PMS tenant lead and the contact', async () => {
    const { r, replies, writes, calls } = await run({ action: 'message', message: CONTACT_FORM, transcript: TRANSCRIPT, sessionId: 'z2', page: 'https://klshortstay.com.my/', profile });
    expect(r.status).toBe('success');
    expect(calls).toEqual([]);
    expect(replies[0].reply).toContain('Thank you, Neo! Your message has been sent to our team');
    expect(replies[0].reply).toContain('[[ask: Next (choice: Find a place to stay/FAQ)]]');
    expect(writes.map((w) => `${w.op} ${w.path}`)).toEqual(['update counters/offlineInquiries', 'create offlineInquiries/LD-0007', 'create offlineInquiries/LD-0007/private/main', 'update offlineInquiries/LD-0007/private/chat']);
    expect(writes[0]!.data).toEqual({ next: 8 });
    expect(writes[1]!.data).toMatchObject({
      lookingFor: 'KLCC · from 2027-01-05 · 1 month+ · 2 guests · 2 Bedroom', source: 'Website chat', budget: '', status: 'new',
      assignedToUid: null, loggedByName: 'Shortzy (website chat)', bookingId: null, tenantId: null,
      note: 'Can I view the 2 Bedroom at Sky Suites before I book? · Searched: KLCC · from 2027-01-05 · 1 month+ · 2 guests · 2 Bedroom · Check-in 2027-01-05 · Best time to call: Weekdays after 6pm · From klshortstay.com.my',
      checkIn: '2027-01-05', checkOut: '', bestTime: 'Weekdays after 6pm', website: 'klshortstay.com.my', sessionId: 'z2',
      createdAt: { $timestamp: 'now' }, updatedAt: { $timestamp: 'now' },
    });
    expect((writes[1]!.data.history as any[])[0]).toMatchObject({ by: 'Shortzy', text: 'Logged by Shortzy from the klshortstay.com.my chat: Can I view the 2 Bedroom at Sky Suites before I book?' });
    expect(writes[2]!.data).toEqual({ contactName: 'Neo', phone: '+60111604824', phoneKey: '60111604824', email: 'neo@example.com' });
    // The whole chat, next to the contact details (never on the lead itself).
    expect(writes[3]!.data).toMatchObject({ messages: TRANSCRIPT, website: 'klshortstay.com.my', sessionId: 'z2', updatedAt: { $timestamp: 'now' } });
    expect(JSON.stringify(writes[1]!.data)).not.toContain('Card: 2 bedroom');
  });

  it('a lead without a transcript still saves, with an empty chat', async () => {
    const { writes } = await run({ action: 'message', message: 'Message for our team: Hi', transcript: 'not a list', sessionId: 'z2b', profile });
    expect(writes.map((w) => w.path)).toContain('offlineInquiries/LD-0007/private/chat');
    expect(writes.find((w) => w.path.endsWith('/private/chat'))!.data.messages).toEqual([]);
    expect(writes.find((w) => w.path === 'offlineInquiries/LD-0007')!.data.lookingFor).toBe('Hi');
  });

  it('a second message in the same chat goes into that lead’s history; no counter yet starts at LD-0001', async () => {
    let t = await run({ action: 'message', message: CONTACT_FORM, transcript: TRANSCRIPT, sessionId: 'z3', profile },
      [], setup(7, [{ id: 'LD-0007', path: 'offlineInquiries/LD-0007', data: { sessionId: 'z3', history: [{ at: '2026-12-16T09:00:00', by: 'Shortzy', text: 'first' }] } }]));
    expect(t.writes.map((w) => `${w.op} ${w.path}`)).toEqual(['update offlineInquiries/LD-0007', 'update offlineInquiries/LD-0007/private/chat']);
    expect(t.writes[1]!.data.messages).toEqual(TRANSCRIPT);
    expect((t.writes[0]!.data.history as any[]).map((h) => h.text)).toEqual(['first', 'Another message from the shortstay.com.my chat: Can I view the 2 Bedroom at Sky Suites before I book?']);
    expect(t.replies[0].reply).toContain('Thank you, Neo!');
    t = await run({ action: 'message', message: 'Message for our team: Hello', sessionId: 'z4', profile }, [], setup(null));
    expect(t.writes.map((w) => w.path)).toEqual(['counters/offlineInquiries', 'offlineInquiries/LD-0001', 'offlineInquiries/LD-0001/private/main', 'offlineInquiries/LD-0001/private/chat']);
    expect(t.writes[1]!.data.lookingFor).toBe('Hello');
  });

  it('a taken LD number saves no lead and says so; the next visitor gets the next number', async () => {
    const env = setup(7);
    await env.fsAccess.create('offlineInquiries', {}, 'LD-0007');
    env.writes.length = 0;
    const { r, replies, writes } = await run({ action: 'message', message: CONTACT_FORM, sessionId: 'z5', profile }, [], env);
    expect(r.status).toBe('success');
    expect(replies[0].reply).toContain('I couldn’t send your message just now');
    expect(writes.map((w) => `${w.op} ${w.path}`)).toEqual(['update counters/offlineInquiries']);
    const next = await run({ action: 'message', message: CONTACT_FORM, sessionId: 'z5b', profile }, [], env);
    expect(next.writes.map((w) => `${w.op} ${w.path}`)).toContain('create offlineInquiries/LD-0008');
  });

  it('End chat forgets the conversation', async () => {
    const t = await run({ action: 'end', sessionId: 'f4', profile });
    expect(t.replies).toEqual([{ reply: 'Your chat has ended. Thank you for chatting with KL Short Stay!' }]);
    expect(await chatMemoryFor(repos, 'wf_shortzy').load('f4')).toEqual([]);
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
