import { describe, expect, it } from 'vitest';
import { createDefaultRegistry } from '@widebed/nodes';
import type { AppUser, Credential, WorkflowDefinition } from '@widebed/shared';
import { applyDetails, askForDetails, layOut, readyProblems } from '../src/assistant/workflow-details.js';

/**
 * AI-drafted workflows: whatever the AI couldn't know is asked as choices from real data, and the
 * filled-in workflow must pass the same check Publish uses. The example is the real draft that
 * prompted this: a daily "new PMS booking" email that guessed `bookings != "sent"`.
 */
const registry = createDefaultRegistry();
const user = { uid: 'u1', name: 'Ivan', role: 'super_admin', department: null } as unknown as AppUser;

const cred = (credentialId: string, provider: Credential['provider'], name: string, details: Record<string, unknown> = {}) =>
  ({ credentialId, provider, name, status: 'connected', department: null, details }) as unknown as Credential;

function fakeCredentials(creds: Credential[], records: Record<string, Record<string, unknown>[]>) {
  return {
    async listVisible() {
      return creds;
    },
    async firestoreAccess() {
      return {
        async query(collection: string) {
          return (records[collection] ?? []).map((data, i) => ({ id: `d${i}`, path: `${collection}/d${i}`, data }));
        },
      };
    },
  } as any;
}

const draft = (): WorkflowDefinition => ({
  schemaVersion: 1,
  nodes: [
    { id: 'n1', type: 'trigger.schedule', name: 'Daily 9:00 AM MYT', position: { x: 0, y: 0 }, config: { mode: 'cron', cron: '0 9 * * *', timezone: 'Asia/Kuala_Lumpur' } },
    { id: 'n2', type: 'data.firebaseRead', name: 'Read New PMS Bookings', position: { x: 1, y: 0 }, config: { mode: 'query', collection: 'REPLACE_ME', where: [{ field: 'newBookingAlert', op: '!=', value: 'sent' }], limit: 100 } },
    {
      id: 'n4',
      type: 'comm.gmailSend',
      name: 'Send Booking Email',
      position: { x: 2, y: 0 },
      config: { to: 'ops@example.com', cc: '', bcc: '', subject: 'New PMS booking: {{ $json.bookingId }}', body: 'Guest: {{ $json.guestName }}\nCheck-in: {{ $json.checkInDate }}' },
    },
    { id: 'n5', type: 'data.firebaseUpdate', name: 'Mark Notification Sent', position: { x: 3, y: 0 }, config: { collection: 'REPLACE_ME', docId: '{{ $json.id }}', data: '{ "newBookingAlert": "sent" }' } },
  ],
  connections: [
    { id: 'c0', source: 'n1', sourceHandle: 'main', target: 'n2', targetHandle: 'main' },
    { id: 'c1', source: 'n2', sourceHandle: 'main', target: 'n4', targetHandle: 'main' },
    { id: 'c2', source: 'n4', sourceHandle: 'main', target: 'n5', targetHandle: 'main' },
  ],
  settings: {},
});

const firebase = cred('cred_fb', 'firebase_service_account', 'Widebed PMS', { allowedCollections: ['offlineBookings', 'units', 'owners/*/private'] });
const gmail = cred('cred_gm', 'google_oauth', 'support@widebed.com');
const records = {
  offlineBookings: [
    { bookingNo: 'B1', tenantName: 'Ali', arrival: '2026-12-20', createdAt: '2026-12-16' },
    { bookingNo: 'B2', tenantName: 'Mei', arrival: '2026-12-22', createdAt: '2026-12-17' },
  ],
  units: [{ unitCode: 'A-1' }],
};

describe('AI-drafted workflow details', () => {
  it('asks only what it cannot know, with choices from real connections and records', async () => {
    const d = { user, department: null, credentials: fakeCredentials([firebase, gmail], records), registry };
    const r = await askForDetails(d, { name: 'Daily PMS New Booking Email Alerts', description: 'daily new booking email', definition: draft() });
    expect(r.blockers).toEqual([]);
    const byId = Object.fromEntries(r.questions.map((q) => [q.id, q]));
    // One connection of each kind → picked automatically.
    expect(byId.cred_firebase_service_account).toMatchObject({ auto: true, value: 'cred_fb' });
    expect(byId.cred_google_oauth).toMatchObject({ auto: true, value: 'cred_gm' });
    // The collection is asked from the allowed list, without the wildcard one.
    const coll = byId.coll_unknown!;
    expect(coll.options!.map((o) => o.value)).toEqual(['offlineBookings', 'units']);
    // Field questions offer the fields found in real records of the chosen collection.
    const guest = r.questions.find((q) => q.label.includes('guest name'))!;
    expect(guest.kind).toBe('field');
    expect(guest.options!.filter((o) => o.for === 'cred_fb|offlineBookings').map((o) => o.value)).toContain('tenantName');
    // The "already done" flag may be a brand-new field.
    const flag = r.questions.find((q) => q.label === 'Which field marks a record as already done?')!;
    expect(flag.allowNew).toBe(true);
  });

  it('fills in the answers and the result passes the Publish check', async () => {
    const d = { user, department: null, credentials: fakeCredentials([firebase, gmail], records), registry };
    const r = await askForDetails(d, { name: 'Alerts', description: 'x', definition: draft() });
    const q = (pred: (l: string) => boolean) => r.questions.find((x) => pred(x.label))!.id;
    const answers: Record<string, string> = {
      coll_unknown: 'offlineBookings',
      [q((l) => l.includes('guest name'))]: 'tenantName',
      [q((l) => l.includes('booking id'))]: 'bookingNo',
      [q((l) => l.includes('check in date'))]: 'arrival',
      [q((l) => l === 'Which field marks a record as already done?')]: 'newBookingAlert',
    };
    const { definition } = applyDetails(r.draft, r.questions, answers);
    expect(readyProblems(definition, registry)).toEqual([]);
    const read = definition.nodes.find((n) => n.id === 'n2')!;
    const email = definition.nodes.find((n) => n.id === 'n4')!;
    const update = definition.nodes.find((n) => n.id === 'n5')!;
    expect(read.credentialId).toBe('cred_fb');
    expect(email.credentialId).toBe('cred_gm');
    expect((read.config as any).collection).toBe('offlineBookings');
    expect((update.config as any).collection).toBe('offlineBookings');
    expect((email.config as any).body).toContain('{{ $json.tenantName }}');
    expect((email.config as any).subject).toContain('{{ $json.bookingNo }}');
    // A new flag isn't on any record yet: Firestore "!=" would skip every record, so the check moves
    // to a Filter step (missing = not sent yet) and the read takes the newest records first.
    expect((read.config as any).where).toEqual([]);
    expect((read.config as any).orderBy).toBe('createdAt');
    const filter = definition.nodes.find((n) => n.type === 'logic.filter')!;
    // …and only records made since the last daily run, so switching it on doesn't email every old booking.
    expect((filter.config as any).conditions).toEqual([
      { left: '{{ $json.newBookingAlert }}', operator: 'notEquals', right: 'sent' },
      { left: '{{ $json.createdAt }}', operator: 'withinLastDays', right: '1' },
    ]);
    expect(definition.connections.some((c) => c.source === 'n2' && c.target === filter.id)).toBe(true);
    expect(definition.connections.some((c) => c.source === filter.id && c.target === 'n4')).toBe(true);
  });

  it('still shows a collection the AI picked itself, preselected, with its fields preselected where they exist', async () => {
    const def = draft();
    for (const n of def.nodes) if (n.type.startsWith('data.firebase')) (n.config as any).collection = 'offlineBookings';
    (def.nodes[2]!.config as any).body = 'Guest: {{ $json.tenantName }}';
    (def.nodes[2]!.config as any).subject = 'New booking';
    const d = { user, department: null, credentials: fakeCredentials([firebase, gmail], records), registry };
    const r = await askForDetails(d, { name: 'Alerts', description: 'x', definition: def });
    const coll = r.questions.find((q) => q.kind === 'collection')!;
    expect(coll).toMatchObject({ id: 'coll_offlineBookings', value: 'offlineBookings', help: 'The AI picked “offlineBookings”.' });
    expect(coll.auto).toBeFalsy();
    expect(r.questions.find((q) => q.label === 'Which field holds the tenant name?')).toMatchObject({ value: 'tenantName' });
    expect(r.questions.find((q) => q.label === 'Which field marks a record as already done?')!.help).toMatch(/^Only records where it isn’t "sent" are used\./);
    expect(r.questions.find((q) => q.label === 'Which field should “Mark Notification Sent” fill in?')).toBeUndefined(); // same field as the check: asked once
  });

  it('lays the steps out left to right in run order, with an inserted Filter in its own column', async () => {
    const d = { user, department: null, credentials: fakeCredentials([firebase, gmail], records), registry };
    const r = await askForDetails(d, { name: 'Alerts', description: 'x', definition: draft() });
    const q = (pred: (l: string) => boolean) => r.questions.find((x) => pred(x.label))!.id;
    const { definition } = applyDetails(r.draft, r.questions, {
      coll_unknown: 'offlineBookings',
      [q((l) => l.includes('guest name'))]: 'tenantName',
      [q((l) => l.includes('booking id'))]: 'bookingNo',
      [q((l) => l.includes('check in date'))]: 'arrival',
      [q((l) => l === 'Which field marks a record as already done?')]: 'newBookingAlert',
    });
    const laid = layOut(definition);
    const x = (name: string) => laid.nodes.find((n) => n.name === name)!.position.x;
    expect([x('Daily 9:00 AM MYT'), x('Read New PMS Bookings'), x('Skip records already done'), x('Send Booking Email'), x('Mark Notification Sent')]).toEqual([0, 300, 600, 900, 1200]);
    expect(layOut(laid)).toBe(laid); // already laid out: left alone
  });

  it('refuses answers that are not among the choices, and missing answers', async () => {
    const d = { user, department: null, credentials: fakeCredentials([firebase, gmail], records), registry };
    const r = await askForDetails(d, { name: 'Alerts', description: 'x', definition: draft() });
    expect(() => applyDetails(r.draft, r.questions, { coll_unknown: 'secretCollection' })).toThrow(/isn't one of the choices/);
    expect(() => applyDetails(r.draft, r.questions, {})).toThrow(/Answer/);
  });

  it('says so plainly when a needed connection does not exist at all', async () => {
    const d = { user, department: null, credentials: fakeCredentials([firebase], records), registry };
    const r = await askForDetails(d, { name: 'Alerts', description: 'x', definition: draft() });
    expect(r.blockers.join(' ')).toMatch(/no Google account \(Gmail\) connection/);
  });
});
