import { describe, expect, it } from 'vitest';
import {
  cleanReminders,
  connectionGroups,
  dataChips,
  differsFromDefault,
  fillAllLabel,
  fillConnection,
  friendlyFieldName,
  insertAt,
  publishReadiness,
  readableTemplate,
  replaceSentence,
  splitFields,
  summarizeChanges,
  testStatus,
  type ConnectionChoice,
} from '../src/editor-help.js';
import { diffDefinitions } from '../src/diff.js';
import type { WorkflowNode } from '../src/workflow.js';

const node = (id: string, type: string, extra: Partial<WorkflowNode> = {}): WorkflowNode => ({ id, type, name: id, position: { x: 0, y: 0 }, config: {}, ...extra });
const desc = (t: string) => (t === 'comm.gmailSend' ? { credentialProvider: 'google_oauth' } : t === 'data.firebaseRead' ? { credentialProvider: 'firebase_service_account' } : {});
const conns: ConnectionChoice[] = [
  { credentialId: 'g1', name: 'Support inbox', provider: 'google_oauth', status: 'connected' },
  { credentialId: 'g2', name: 'Old inbox', provider: 'google_oauth', status: 'error' },
  { credentialId: 'f1', name: 'PMS', provider: 'firebase_service_account', status: 'connected' },
];

describe('publish checklist: connections', () => {
  const nodes = [
    node('trigger', 'trigger.schedule'),
    node('Email 1', 'comm.gmailSend'),
    node('Email 2', 'comm.gmailSend', { credentialId: '' }),
    node('Email 3', 'comm.gmailSend', { credentialId: 'g2' }),
    node('Email off', 'comm.gmailSend', { disabled: true }),
    node('Read', 'data.firebaseRead', { credentialId: 'f1' }),
    node('Shared', 'data.firebaseRead', { credentialId: 'someone-elses' }),
  ];
  const groups = connectionGroups(nodes, desc, conns);

  it('groups steps by kind and finds missing and signed-out connections', () => {
    const gmail = groups.find((g) => g.provider === 'google_oauth')!;
    expect(gmail.label).toBe('Google account (Gmail)');
    expect(gmail.total).toBe(3); // the switched-off step is left out
    expect(gmail.missing.map((m) => m.nodeId)).toEqual(['Email 1', 'Email 2']);
    expect(gmail.signedOut).toEqual([{ nodeId: 'Email 3', name: 'Email 3', connection: 'Old inbox' }]);
    expect(gmail.fillWith.map((c) => c.credentialId)).toEqual(['g1']); // never offers a signed-out one
    const fb = groups.find((g) => g.provider === 'firebase_service_account')!;
    expect(fb.missing).toEqual([]);
    expect(fb.unknown.map((u) => u.nodeId)).toEqual(['Shared']);
  });

  it('treats a disabled connection the same as a signed-out one — never offered, flagged, not just silently working (Phase 2 F11)', () => {
    const disabledConns: ConnectionChoice[] = [
      { credentialId: 'g1', name: 'Support inbox', provider: 'google_oauth', status: 'connected' },
      { credentialId: 'g3', name: 'Disabled inbox', provider: 'google_oauth', status: 'disabled' },
    ];
    const disabledNodes = [node('Email 1', 'comm.gmailSend', { credentialId: 'g3' }), node('Email 2', 'comm.gmailSend', { credentialId: '' })];
    const gmail = connectionGroups(disabledNodes, desc, disabledConns).find((g) => g.provider === 'google_oauth')!;
    expect(gmail.signedOut).toEqual([{ nodeId: 'Email 1', name: 'Email 1', connection: 'Disabled inbox' }]);
    expect(gmail.fillWith.map((c) => c.credentialId)).toEqual(['g1']); // the disabled one is never offered as a fill option
  });

  it('fills one connection into all missing steps', () => {
    const next = fillConnection(nodes, ['Email 1', 'Email 2'], 'g1');
    expect(next.filter((n) => n.credentialId === 'g1').map((n) => n.id)).toEqual(['Email 1', 'Email 2']);
    expect(next.find((n) => n.id === 'Email 3')!.credentialId).toBe('g2');
    expect(fillAllLabel('Support inbox', 'google_oauth', 3)).toBe('Use “Support inbox” for all 3 email steps');
    expect(fillAllLabel('PMS', 'firebase_service_account', 1)).toBe('Use “PMS” for this Firebase step');
  });
});

describe('publish checklist: last test', () => {
  it('is ok only when the newest test worked and started after the last save', () => {
    expect(testStatus(null, '2026-12-02T09:00:00Z').state).toBe('none');
    expect(testStatus({ executionId: 'e', status: 'success', createdAt: '2026-12-02T09:10:00Z', startedAt: '2026-12-02T09:10:01Z' }, '2026-12-02T09:00:00Z').state).toBe('ok');
    const stale = testStatus({ executionId: 'e', status: 'success', createdAt: '2026-12-02T08:00:00Z' }, '2026-12-02T09:00:00Z');
    expect(stale).toEqual({ state: 'stale', text: 'Not tested since your last change.' });
    expect(testStatus({ executionId: 'e', status: 'failed', createdAt: '2026-12-02T09:10:00Z' }, '2026-12-02T09:00:00Z').state).toBe('failed');
    expect(testStatus({ executionId: 'e', status: 'running', createdAt: '2026-12-02T09:10:00Z' }, '2026-12-02T09:00:00Z').state).toBe('running');
  });
});

describe('publish checklist: what changed', () => {
  it('sums up added, removed and changed steps by name', () => {
    const before = { nodes: [node('a', 'x', { name: 'Read bookings' }), node('b', 'y', { name: 'Old email' })], connections: [] };
    const after = { nodes: [node('a', 'x', { name: 'Read bookings', config: { limit: 5 } }), node('c', 'y', { name: 'Welcome email' })], connections: [] };
    expect(summarizeChanges(diffDefinitions(before, after))).toEqual([
      'Added a step: “Welcome email”.',
      'Removed a step: “Old email”.',
      'Changed a step: “Read bookings”.',
    ]);
    expect(summarizeChanges(diffDefinitions(before, before))).toEqual(['Nothing that changes how it runs.']);
    expect(summarizeChanges(diffDefinitions(before, after), true)).toEqual(['This is the first version. Nothing is live yet.']);
    const many = { nodes: ['A', 'B', 'C', 'D', 'E', 'F'].map((n) => node(n, 'x', { name: n })), connections: [] };
    expect(summarizeChanges(diffDefinitions({ nodes: [], connections: [] }, many))[0]).toBe('Added 6 steps: “A”, “B”, “C”, “D” and 2 more.');
  });

  it('says which version replaces which', () => {
    expect(replaceSentence(4)).toBe('Version 5 will replace version 4 from that run.');
    expect(replaceSentence(null)).toBe('This will be version 1.');
  });
});

describe('publish checklist: the decision', () => {
  const okTest = { state: 'ok' as const };
  it('blocks on errors and unticked reminders', () => {
    const r = publishReadiness({ issues: [{ severity: 'error' }, { severity: 'warning' }], reminders: ['Old one is off'], ticked: [false], connections: [], test: okTest });
    expect(r.canPublish).toBe(false);
    expect(r.blockers).toEqual(['Fix 1 problem first.', 'Tick the reminder.']);
    expect(publishReadiness({ issues: [], reminders: ['Old one is off'], ticked: [true], connections: [], test: okTest })).toEqual({ canPublish: true, blockers: [], warnings: [] });
  });

  it('only warns about connections and tests', () => {
    const groups = connectionGroups([node('E', 'comm.gmailSend'), node('F', 'comm.gmailSend', { credentialId: 'g2' })], desc, conns);
    const r = publishReadiness({ issues: [], reminders: [], ticked: [], connections: groups, test: { state: 'stale' } });
    expect(r.canPublish).toBe(true);
    expect(r.warnings).toEqual(['1 step has no connection.', '1 step uses a connection that is signed out.', 'It was not tested since your last change.']);
  });

  it('cleans the reminder list', () => {
    expect(cleanReminders(' A \n\nB\nA\n')).toEqual(['A', 'B']);
    expect(cleanReminders(Array.from({ length: 15 }, (_, i) => `R${i}`))).toHaveLength(10);
    expect(cleanReminders(undefined)).toEqual([]);
  });
});

describe('Everyday / Advanced', () => {
  const fields = [
    { key: 'to', label: 'To' },
    { key: 'format', label: 'Format', advanced: true, default: 'text' },
    { key: 'replyTo', label: 'Reply-To', advanced: true },
    { key: 'keepItem', label: 'Pass on', advanced: true, default: false },
  ];
  it('hides advanced fields but counts the changed ones', () => {
    const r = splitFields(fields, { to: 'a@b.c', format: 'html', keepItem: false, replyTo: '' }, false);
    expect(r.shown.map((f) => f.key)).toEqual(['to']);
    expect(r.hiddenCount).toBe(3);
    expect(r.changedHidden.map((f) => f.key)).toEqual(['format']);
    const all = splitFields(fields, { format: 'html' }, true);
    expect(all.shown).toHaveLength(4);
    expect(all.changedHidden).toEqual([]);
  });
  it('treats empty values as the normal value', () => {
    expect(differsFromDefault({}, '')).toBe(false);
    expect(differsFromDefault({}, 'x')).toBe(true);
    expect(differsFromDefault({ default: 'text' }, 'text')).toBe(false);
    expect(differsFromDefault({ default: [] }, [])).toBe(false);
  });
});

describe('insert data', () => {
  it('gives fields friendly names', () => {
    expect(friendlyFieldName('guestName')).toBe('Guest name');
    expect(friendlyFieldName('check_in_date')).toBe('Check in date');
    expect(friendlyFieldName('unitID')).toBe('Unit ID');
    expect(friendlyFieldName('PMSBookingId')).toBe('PMS booking ID');
  });
  it('lists simple fields of the last run as chips', () => {
    const chips = dataChips({ guestName: 'Aina', nights: 3, room: { no: 1 }, _hidden: 1, 'unit no': 'A-1' });
    expect(chips.map((c) => [c.label, c.insert, c.example])).toEqual([
      ['Guest name', '{{ $json.guestName }}', 'Aina'],
      ['Nights', '{{ $json.nights }}', '3'],
      ['Unit no', '{{ $json["unit no"] }}', 'A-1'],
    ]);
    expect(dataChips(null)).toEqual([]);
  });
  it('inserts at the cursor', () => {
    expect(insertAt('Hi , welcome', '{{ $json.guestName }}', 3)).toEqual({ value: 'Hi {{ $json.guestName }}, welcome', cursor: 24 });
    expect(insertAt('Hi', '!', null)).toEqual({ value: 'Hi!', cursor: 3 });
    expect(insertAt('Hi NAME', 'X', 3, 7)).toEqual({ value: 'Hi X', cursor: 4 });
  });
  it('shows formulas as readable labels when they are simple', () => {
    const r = readableTemplate("Hi {{ $json.guestName }}, unit {{ $('Unit').item.json.unitNo }}.");
    expect(r.simple).toBe(true);
    expect(r.parts).toEqual([
      { kind: 'text', text: 'Hi ' },
      { kind: 'data', label: 'Guest name', raw: '{{ $json.guestName }}' },
      { kind: 'text', text: ', unit ' },
      { kind: 'data', label: 'Unit no (from Unit)', raw: "{{ $('Unit').item.json.unitNo }}" },
      { kind: 'text', text: '.' },
    ]);
    expect(readableTemplate('{{ $json.name.toUpperCase() }}').simple).toBe(false);
  });
});
