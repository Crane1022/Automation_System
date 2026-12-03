import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@widebed/shared';
import { buildRunPreview } from '@widebed/shared';
import { createDefaultRegistry, type NodeServices } from './helpers.js';
import { runWorkflow, validateWorkflow } from '../src/index.js';

/**
 * Tenant Reminder version 5 (2 Dec 2026): the same workflow as version 4, with a "Reminder settings"
 * step that staff change on the Settings page. With the default settings it must send exactly
 * what version 4 sends, to the same people, with the same copies, and write the same to the PMS.
 */

function findFile(rel: string) {
  let dir = process.cwd();
  for (let i = 0; i < 6; i++, dir = path.dirname(dir)) if (fs.existsSync(path.join(dir, rel))) return path.join(dir, rel);
  throw new Error(`${rel} not found`);
}
const load = (name: string) => JSON.parse(fs.readFileSync(findFile(`docs/workflows/${name}`), 'utf8')).workflow.definition as WorkflowDefinition;
const v4 = load('Tenant_Reminder_PMS_v4.widebed.json');
const v5 = load('Tenant_Reminder_PMS_v5.widebed.json');
const registry = createDefaultRegistry();
const day = (n: number) => new Date(Date.now() + 8 * 3600_000 + n * 86400_000).toISOString().slice(0, 10);

function pms() {
  const docs: Record<string, Record<string, unknown>> = {
    'offlineBookings/offline_A': { status: 'active', bookingNo: 'DM-001', tenantId: 'TEN-0001', propertyId: 'P1', propertyName: 'D Majestic', unitId: 'U1', unitCode: 'A-12-03', arrival: day(1), departure: day(5), moveInStatus: 'Ready_to_Send', moveOutStatus: 'Ready_to_Send', rentalStatus: 'Paid' },
    'offlineBookings/offline_A/private/main': { mainDoorPasscode: '123456', currentExpiryDate: day(5) },
    'tenants/TEN-0001/private/main': { name: 'Tan Wei Ming', email: 'tan@example.com' },
    'offlineBookings/offline_B': { status: 'active', tenantId: 'TEN-0002', propertyId: 'P1', propertyName: 'D Majestic', unitId: 'U1', unitCode: 'B-07-01', arrival: day(0), departure: day(30), moveInStatus: 'Ready_to_Send', moveOutStatus: 'Ready_to_Send', rentalStatus: 'Paid' },
    'tenants/TEN-0002/private/main': { name: 'Nurul Huda', email: 'nurul@example.com' },
    // Rent unpaid, due in 7 days; leaves in 7 days; passcode ends tomorrow with the next one ready; utility bill ready
    'offlineBookings/offline_C': { status: 'active', tenantId: 'TEN-0003', propertyId: 'P1', propertyName: 'D Majestic', unitId: 'U2', unitCode: 'C-03-09', arrival: day(-60), departure: day(7), longTerm: true, monthlyRent: 1800, renewalDate: day(7), rentalStatus: 'Unpaid', passwordStatus: 'Ready_to_Send', moveInStatus: 'Sent', moveOutStatus: 'Ready_to_Send' },
    'offlineBookings/offline_C/private/main': { mainDoorPasscode: '111111', currentExpiryDate: day(1), nextDoorPasscode: '222222', nextExpiryDate: day(31) },
    'tenants/TEN-0003/private/main': { name: 'James Lee', email: 'james@example.com' },
    'utilityBills/offline_C': { electricity: 120.5, water: 30, sewerage: 8, total: 158.5, periodFrom: day(-40), periodTo: day(-10), invoiceLink: 'https://drive.example/inv', utilityStatus: 'Ready_to_Send' },
    // Rent unpaid, due in 3 days (only sent when 3 is one of the rent reminder days)
    'offlineBookings/offline_G': { status: 'active', tenantId: 'TEN-0007', propertyId: 'P1', propertyName: 'D Majestic', unitId: 'U1', unitCode: 'G-05-05', arrival: day(-20), departure: day(60), monthlyRent: 1500, renewalDate: day(3), rentalStatus: 'Unpaid', moveInStatus: 'Sent', moveOutStatus: 'Sent' },
    'tenants/TEN-0007/private/main': { name: 'Grace Ong', email: 'grace@example.com' },
    'offlineBookings/offline_DM-014': { status: 'active', source: 'import', tenantId: null, propertyId: 'P1', propertyName: 'D Majestic', unitId: 'U9', unitCode: 'D-01-01', arrival: day(-3), departure: day(0), ownerEmail: 'owner.d@example.com, second@example.com', moveInStatus: 'Sent', moveOutStatus: 'Ready_to_Send' },
    'offlineBookings/offline_DM-014/private/main': { name: 'Siti Aminah', email: 'siti@example.com', mainDoorPasscode: '999999' },
    'offlineBookings/offline_E': { status: 'active', tenantId: 'TEN-0005', propertyId: 'P1', unitId: 'U1', unitCode: 'E-02-02', arrival: day(-10), departure: day(-1), moveInStatus: 'Sent', moveOutStatus: 'Sent' },
    'tenants/TEN-0005/private/main': { name: 'Kumar Raj', email: 'kumar@example.com' },
    'offlineBookings/offline_F': { status: 'active', tenantId: 'TEN-0006', propertyId: 'P1', unitId: 'U1', unitCode: 'F-01-01', arrival: day(1), departure: day(3) },
    'tenants/TEN-0006/private/main': { name: 'No Email' },
    'units/U1': { unitCode: 'A-12-03', ownerId: 'OWN-1' },
    'units/U2': { unitCode: 'C-03-09', ownerId: 'OWN-2' },
    'properties/P1': { name: 'D Majestic' },
    'owners/OWN-1/private/contact': { fullName: 'Owner One', email: 'owner1@example.com', coOwners: [{ name: 'Co', email: 'co1@example.com' }] },
  };
  const writes: { path: string; data: Record<string, unknown> }[] = [];
  const access = {
    get: async (p: string) => (docs[p] ? { id: p.split('/').pop()!, path: p, data: structuredClone(docs[p]) } : null),
    query: async (col: string, opts: any) =>
      Object.entries(docs)
        .filter(([p, d]) => p.split('/').length === 2 && p.startsWith(col + '/') && opts.where.every((w: any) => d[w.field] === w.value))
        .map(([p, d]) => ({ id: p.split('/')[1]!, path: p, data: structuredClone(d) })),
    update: async (p: string, data: Record<string, unknown>) => {
      writes.push({ path: p, data });
      docs[p] = { ...(docs[p] ?? {}), ...data };
    },
    create: async () => { throw new Error('not used'); },
    delete: async () => { throw new Error('not used'); },
  };
  return { access, writes };
}

type Sent = { to: string; cc: string; bcc: string; subject: string; body: string };
async function run(def: WorkflowDefinition, opts: { dryRun?: boolean } = {}) {
  const { access, writes } = pms();
  const sent: Sent[] = [];
  let gmailCalls = 0;
  const http = {
    request: async (req: any) => {
      gmailCalls++;
      const raw = Buffer.from(JSON.parse(req.body).raw, 'base64url').toString();
      const header = (n: string) => (raw.match(new RegExp(`^${n}: (.*)$`, 'm')) ?? [])[1] ?? '';
      const subj = header('Subject');
      const enc = subj.match(/^=\?UTF-8\?B\?(.*)\?=$/);
      const body = Buffer.from(raw.split('\r\n\r\n').slice(1).join('').replace(/\r\n/g, ''), 'base64').toString('utf8');
      sent.push({ to: header('To'), cc: header('Cc'), bcc: header('Bcc'), subject: enc ? Buffer.from(enc[1]!, 'base64').toString() : subj, body });
      return { status: 200, statusText: 'OK', headers: {}, url: req.url, body: JSON.stringify({ id: `m${sent.length}`, threadId: 't' }) };
    },
  };
  let tokenAsked = 0;
  const services = {
    http,
    firestore: async () => (opts.dryRun ? { ...access, update: async () => undefined } : access),
    googleToken: async () => { tokenAsked++; return { accessToken: 'tok', email: 'noreply@widebed.com' }; },
    runCode: async (code: string, input: unknown) => new Function('items', `return (async () => {\n${code}\n})()`)(structuredClone(input)),
    ...(opts.dryRun ? { safeTest: { emailTo: 'staff@example.com', dryRun: true } } : {}),
  } as unknown as NodeServices;
  const r = await runWorkflow({ executionId: 'e', workflowId: 'w', definition: def, registry, services, triggerItems: [{ json: {} }] });
  return { r, sent, writes, gmailCalls, tokenAsked };
}

function withSettings(values: Record<string, string>): WorkflowDefinition {
  const def = structuredClone(v5);
  const cfg = def.nodes.find((n) => n.type === 'data.settings')!;
  for (const s of cfg.config.settings as { key: string; value: string }[]) if (s.key in values) s.value = values[s.key]!;
  return def;
}
const norm = (list: Sent[]) => list.map((m) => JSON.stringify(m)).sort();

describe('Tenant Reminder version 5', () => {
  it('is a valid workflow with one Reminder settings step before the Code step', () => {
    expect(validateWorkflow(v5, registry)).toEqual([]);
    const cfg = v5.nodes.filter((n) => n.type === 'data.settings');
    expect(cfg).toHaveLength(1);
    expect(v5.connections.some((c) => c.source === cfg[0]!.id && c.target === 'code')).toBe(true);
  });

  it('with the default settings sends exactly what version 4 sends and writes the same to the PMS', async () => {
    const a = await run(v4);
    const b = await run(v5);
    expect(a.r.status).toBe('success');
    expect(b.r.status).toBe('success');
    expect(a.sent.length).toBe(10);
    expect(norm(b.sent)).toEqual(norm(a.sent));
    expect(b.writes).toEqual(a.writes);
    // The copies are the same as before: guest emails and the extra admin copy on owner emails.
    expect(b.sent.find((m) => m.subject.includes('Welcome'))!.cc).toBe('operation@widebed.com, customerservice@widebed.com');
    expect(b.sent.find((m) => m.subject.includes('Tenant Moved In'))!.cc).toBe('operation@widebed.com, customerservice@widebed.com, admin@widebed.com');
    expect(b.sent.every((m) => m.bcc === 'neokahoong.widebed@gmail.com')).toBe(true);
  });

  it('follows changed settings: extra rent day, a switched-off email and one new copies list', async () => {
    const { sent } = await run(withSettings({ rentReminderDays: '7, 3, 1', thankYou: 'no', copyTo: 'ops@example.com', ownerCopyTo: '', hiddenCopyTo: '' }));
    const by = (s: string) => sent.filter((m) => m.subject.includes(s)).map((m) => m.to).sort();
    expect(by('Payment Reminder')).toEqual(['grace@example.com', 'james@example.com']); // 3 days added
    expect(by('Thank You')).toEqual([]);                                                  // switched off
    expect(sent.every((m) => m.cc === 'ops@example.com')).toBe(true);                     // one list for all
    expect(sent.every((m) => m.bcc === '')).toBe(true);
    expect(sent).toHaveLength(10); // 10 - thank you + Grace's reminder
  });

  it('rejects a copies list with a mistake, in plain words', async () => {
    const { r } = await run(withSettings({ copyTo: 'ops@example' }));
    expect(r.status).toBe('failed');
    expect(r.error?.message).toMatch(/“ops@example” is not an email address/);
  });

  it('Preview (send nothing): no email goes out, Gmail is not even asked, nothing is written, and each email says why', async () => {
    const { r, sent, gmailCalls, tokenAsked, writes } = await run(v5, { dryRun: true });
    expect(r.status).toBe('success');
    expect(sent).toHaveLength(0);
    expect(gmailCalls).toBe(0);
    expect(tokenAsked).toBe(0);
    expect(writes).toHaveLength(0);
    const preview = buildRunPreview({ status: 'success', duration: 1, errorSummary: null }, r.steps);
    expect(preview.emails).toHaveLength(10);
    expect(preview.emails.every((e) => e.notSent)).toBe(true);
    const rent = preview.emails.find((e) => e.subject.includes('Payment Reminder'))!;
    expect(rent.to).toBe('james@example.com');
    expect(rent.why).toMatch(/^Rent RM 1,800\.00 due .* \(in 7 days\), Rental Status Unpaid$/);
    expect(preview.emails.find((e) => e.subject.includes('starts tomorrow'))!.why).toMatch(/in 1 day\), A-12-03/);
    expect(preview.headline).toMatch(/^Preview only, nothing was sent or changed. .*Would send 10 emails.*Would save/);
  });
});
