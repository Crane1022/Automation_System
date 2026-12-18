import { z } from 'zod';
import type { MessagingComplianceServices, NodeRegistry, SafeHttpClient } from '@widebed/nodes';
import { parseAiJson, sendGhlMessage } from '@widebed/nodes';
import { validateWorkflow } from '@widebed/engine';
import { addDays, todayInfo, type AgentTools, type AppUser, type RiskLevel, type SkillCategory, type SkillSummary, type StickyNote, type ValidationIssue, type Workflow, type WorkflowDefinition } from '@widebed/shared';
import type { Repositories } from '../repositories/types.js';
import type { CredentialService } from '../services/credential-service.js';
import type { AuditFn } from '../services/audit.js';
import { newId, nowIso } from '../lib/ids.js';
import type { AgentTool, ToolContext } from './agent.js';
import { askForDetails, doneNote, readyProblems, saveDraftWorkflow } from './workflow-details.js';

/**
 * AI Skills (Phase 3) — well-defined business capabilities an AI employee can discover and run.
 *
 * A Skill is NOT a new execution engine: `skillTool()` below turns one into an ordinary
 * `AgentTool` (apps/api/src/assistant/agent.ts), so it goes through exactly the same loop,
 * risk/approval gate and transcript handling every other tool does. What a Skill adds on top:
 *   - a typed input/output contract (zod), validated before and after it runs,
 *   - an explicit required-capability list (checked against the AI employee's `AgentTools` and
 *     its `tools.skills` allow-list before the tool is even offered — see `skillsFor`),
 *   - a timeout,
 *   - its own audit record (never the raw input/output — see F13's delegation audit for the
 *     same pattern: what ran and for whom, not the content).
 *
 * Skills never get raw executable code from the AI: `run()` is a fixed, registered handler
 * written here, same as every other tool. The AI only ever supplies the input parameters.
 */

export interface SkillContext {
  user: AppUser;
  department: string | null;
  repos: Repositories;
  credentials: CredentialService;
  registry: NodeRegistry;
  /** The read-only PMS connection (AI Settings), or null if not set up. */
  pmsCredentialId: string | null;
  /** The AI connection to think with (for a Skill that itself calls the AI, e.g. propose_workflow). */
  aiCredentialId: string | null;
  /** Where "Send Guest Reminder" sends through (Credentials → API key / token), or null if not set up. */
  messagingCredentialId: string | null;
  audit: AuditFn;
  /** SSRF-guarded HTTP client (Milestone 1.2 / COMMS-02) — every Skill that calls an external
   * provider must use this instead of a raw `fetch`. */
  http: SafeHttpClient;
  /** Guest-messaging opt-out enforcement and communication audit (Milestone 3.3/3.4). */
  comms: MessagingComplianceServices;
}

function mustPms(ctx: SkillContext): string {
  if (!ctx.pmsCredentialId) throw new Error('PMS is not connected. An admin can choose a connection in AI Settings.');
  return ctx.pmsCredentialId;
}

export interface Skill<I = any, O = any> {
  id: string;
  name: string;
  description: string;
  category: SkillCategory;
  version: number;
  status: 'active' | 'disabled';
  input: z.ZodType<I>;
  /** A short, hand-written example of the input JSON (shown to the AI, like every other tool). */
  inputExample: string;
  output: z.ZodType<O>;
  requiredCapabilities: (keyof AgentTools)[];
  risk: RiskLevel;
  /** What will happen, for the approval screen (only read when risk >= 2). */
  approvalLabel?: (input: I) => string;
  label: (input: I) => string;
  /** Which system it touches, e.g. "PMS", "Guest messaging", "Workflows". */
  target: string;
  timeoutMs?: number;
  run(ctx: SkillContext, input: I, tool: ToolContext): Promise<O>;
}

export class SkillRegistry {
  private skills = new Map<string, Skill>();

  register(s: Skill): this {
    if (this.skills.has(s.id)) throw new Error(`Skill already registered: ${s.id}`);
    this.skills.set(s.id, s);
    return this;
  }

  get(id: string): Skill | undefined {
    return this.skills.get(id);
  }

  list(): Skill[] {
    return [...this.skills.values()];
  }

  summaries(): SkillSummary[] {
    return this.list().map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      category: s.category,
      version: s.version,
      status: s.status,
      requiredCapabilities: s.requiredCapabilities,
      risk: s.risk,
      target: s.target,
    }));
  }
}

/** Active Skills an AI employee's effective capabilities allow (its `tools.skills` allow-list, already intersected with any manager's). */
export function skillsFor(registry: SkillRegistry, caps: AgentTools): Skill[] {
  const allow = caps.skills ?? 'all';
  return registry.list().filter((s) => {
    if (s.status !== 'active') return false;
    if (allow !== 'all' && !allow.includes(s.id)) return false;
    return s.requiredCapabilities.every((c) => caps[c]);
  });
}

function withTimeout<T>(p: Promise<T>, ms: number, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Took longer than ${Math.round(ms / 1000)}s and was stopped.`)), ms);
    const onAbort = () => reject(signal.reason ?? new Error('cancelled'));
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort);
    p.then(resolve, reject).finally(() => {
      clearTimeout(t);
      signal.removeEventListener('abort', onAbort);
    });
  });
}

/** Wraps a registered Skill into an ordinary AgentTool: same loop, same risk/approval gate, same transcript. */
export function skillTool(skill: Skill, ctx: SkillContext): AgentTool {
  return {
    name: `skill_${skill.id}`,
    description: `[Skill: ${skill.name}] ${skill.description}`,
    input: skill.inputExample,
    label: (i) => skill.label(i),
    target: skill.target,
    risk: () => skill.risk,
    ...(skill.risk >= 2 ? { approval: (i: unknown) => skill.approvalLabel?.(i) ?? skill.label(i) } : {}),
    async run(input, tool) {
      const parsed = skill.input.safeParse(input ?? {});
      if (!parsed.success) throw new Error(`${skill.name}: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(input)'} — ${i.message}`).join('; ')}`);
      let ok = true;
      try {
        const raw = skill.run(ctx, parsed.data, tool);
        const result = await withTimeout(raw, skill.timeoutMs ?? 30_000, tool.signal);
        const out = skill.output.safeParse(result);
        if (!out.success) throw new Error(`${skill.name} produced an unexpected result (not your fault — tell an admin).`);
        return out.data;
      } catch (err) {
        ok = false;
        throw err;
      } finally {
        void ctx.audit({ actorId: ctx.user.uid, action: 'skill.execute', resourceType: 'skill', resourceId: skill.id, metadata: { department: ctx.department, success: ok } }).catch(() => undefined);
      }
    },
  };
}

/* =================================================================== built-in Skills */

const dayWindow = (days: number) => {
  const t = todayInfo();
  return { from: t.date, to: addDays(t.date, Math.max(0, Math.min(14, days))) };
};

export const checkUpcomingBookings: Skill<{ withinDays?: number }, { count: number; bookings: unknown[] }> = {
  id: 'check_upcoming_bookings',
  name: 'Check Upcoming Bookings',
  description: 'Lists arrivals in the PMS over the next few days: guest, unit, dates and status.',
  category: 'bookings',
  version: 1,
  status: 'active',
  input: z.object({ withinDays: z.number().int().min(0).max(14).optional() }),
  inputExample: '{ "withinDays": 2 }',
  output: z.object({ count: z.number(), bookings: z.array(z.unknown()) }),
  requiredCapabilities: ['pms'],
  risk: 1,
  label: (i) => `Checking arrivals in the next ${i?.withinDays ?? 2} day(s)`,
  target: 'PMS',
  async run(ctx, input) {
    const { from, to } = dayWindow(input.withinDays ?? 2);
    const access = await ctx.credentials.firestoreAccess(mustPms(ctx), ctx.department);
    const rows = await access.query('offlineBookings', {
      where: [{ field: 'arrival', op: '>=', value: from }, { field: 'arrival', op: '<=', value: to }],
      orderBy: { field: 'arrival', direction: 'asc' },
      limit: 200,
    });
    const bookings = rows.map((r) => ({ id: r.id, ...r.data }));
    return { count: bookings.length, bookings };
  },
};

export const findMissingCheckinInstructions: Skill<{ withinDays?: number }, { count: number; missing: unknown[]; note: string }> = {
  id: 'find_missing_checkin_instructions',
  name: 'Find Missing Check-in Instructions',
  description:
    'Lists upcoming arrivals that have no open or done "checkin" issue for their unit yet (the convention this Skill uses: tag an issue "checkin" once instructions are sent).',
  category: 'guest-communication',
  version: 1,
  status: 'active',
  input: z.object({ withinDays: z.number().int().min(0).max(14).optional() }),
  inputExample: '{ "withinDays": 2 }',
  output: z.object({ count: z.number(), missing: z.array(z.unknown()), note: z.string() }),
  requiredCapabilities: ['pms'],
  risk: 1,
  label: (i) => `Finding arrivals without check-in instructions (next ${i?.withinDays ?? 2} day(s))`,
  target: 'PMS',
  async run(ctx, input) {
    const { from, to } = dayWindow(input.withinDays ?? 2);
    const access = await ctx.credentials.firestoreAccess(mustPms(ctx), ctx.department);
    const [bookingRows, issueRows] = await Promise.all([
      access.query('offlineBookings', {
        where: [{ field: 'arrival', op: '>=', value: from }, { field: 'arrival', op: '<=', value: to }],
        orderBy: { field: 'arrival', direction: 'asc' },
        limit: 200,
      }),
      access.query('issues', { where: [{ field: 'tags', op: 'array-contains', value: 'checkin' }], limit: 500 }),
    ]);
    const tracked = new Set(issueRows.map((r) => String((r.data as any).unit ?? '')).filter(Boolean));
    const missing = bookingRows.filter((r) => !tracked.has(String((r.data as any).unitCode ?? ''))).map((r) => ({ id: r.id, ...r.data }));
    return {
      count: missing.length,
      missing,
      note: 'An arrival counts as "handled" once an issue tagged "checkin" exists for its unit. Ask Operations to adopt that tag if this list looks wrong.',
    };
  },
};

export const sendGuestReminder: Skill<{ phone: string; guestName?: string; message: string; channel?: 'WhatsApp' | 'SMS' }, { sent: boolean; contactId: string | null; reason?: string }> = {
  id: 'send_guest_reminder',
  name: 'Send Guest Reminder',
  description: 'Sends a WhatsApp or SMS reminder to one guest through GoHighLevel (the connection set in AI Settings). Never sent to a guest who has opted out.',
  category: 'guest-communication',
  version: 1,
  status: 'active',
  input: z.object({ phone: z.string().min(5), guestName: z.string().max(120).optional(), message: z.string().min(1).max(1000), channel: z.enum(['WhatsApp', 'SMS']).optional() }),
  inputExample: '{ "phone": "+60123456789", "guestName": "Jane Tan", "message": "Hi Jane, your check-in instructions for Unit A-12..." }',
  output: z.object({ sent: z.boolean(), contactId: z.string().nullable(), reason: z.string().optional() }),
  requiredCapabilities: ['messaging'],
  risk: 3,
  approvalLabel: (i) => `Send a WhatsApp/SMS message to ${i.guestName ?? i.phone}: “${i.message.slice(0, 200)}”`,
  label: (i) => `Sending a message to ${i.guestName ?? i.phone}`,
  target: 'Guest messaging',
  timeoutMs: 20_000,
  // COMMS-02: this used to call GoHighLevel directly with a raw, untracked `fetch()` — its own
  // phone handling, its own error parsing, and none of the SSRF/host-allowlist guarantees the
  // workflow-node path has. It now shares `sendGhlMessage` (packages/nodes/src/nodes/messaging.ts)
  // with the `comm.ghlMessage` node, over the same SSRF-guarded `ctx.http` every HTTP Request node
  // uses — one implementation, one set of guarantees, for both execution paths.
  async run(ctx, input, tool) {
    if (!ctx.messagingCredentialId) throw new Error('Guest messaging is not set up. An admin can choose a connection in AI Settings.');
    const channel = input.channel ?? 'WhatsApp';
    // Milestone 3.3: the same opt-out check the comm.ghlMessage workflow node uses, so a guest
    // who opted out is protected whether an AI employee or a workflow is the one messaging them.
    const check = await ctx.comms.checkConsent(input.phone, channel, 'transactional');
    if (!check.allowed) {
      await ctx.comms.logCommunication({ recipient: input.phone, channel, category: 'transactional', status: 'blocked_optout', source: { kind: 'skill', name: 'send_guest_reminder' } });
      return { sent: false, contactId: null, reason: check.reason ?? 'This guest has opted out' };
    }
    const key = await ctx.credentials.apiKey(ctx.messagingCredentialId, ctx.department);
    try {
      const sent = await sendGhlMessage(
        ctx.http,
        key,
        { to: 'phone', channel, message: input.message, phone: input.phone, name: input.guestName },
        { signal: tool.signal, timeoutMs: 20_000 },
      );
      await ctx.comms.logCommunication({ recipient: input.phone, channel, category: 'transactional', status: 'sent', messageId: sent.messageId, source: { kind: 'skill', name: 'send_guest_reminder' } });
      return { sent: true, contactId: sent.contactId };
    } catch (err) {
      await ctx.comms.logCommunication({ recipient: input.phone, channel, category: 'transactional', status: 'failed', source: { kind: 'skill', name: 'send_guest_reminder' } });
      throw err;
    }
  },
};

export const identifyOverdueMaintenanceTasks: Skill<{ olderThanDays?: number }, { count: number; issues: unknown[] }> = {
  id: 'identify_overdue_maintenance_tasks',
  name: 'Identify Overdue Maintenance Tasks',
  description: 'Lists open PMS issues older than a few days, oldest first.',
  category: 'operations',
  version: 1,
  status: 'active',
  input: z.object({ olderThanDays: z.number().int().min(0).max(90).optional() }),
  inputExample: '{ "olderThanDays": 3 }',
  output: z.object({ count: z.number(), issues: z.array(z.unknown()) }),
  requiredCapabilities: ['pms'],
  risk: 1,
  label: (i) => `Finding issues open more than ${i?.olderThanDays ?? 3} day(s)`,
  target: 'PMS',
  async run(ctx, input) {
    const cutoff = addDays(todayInfo().date, -(input.olderThanDays ?? 3));
    const access = await ctx.credentials.firestoreAccess(mustPms(ctx), ctx.department);
    const rows = await access.query('issues', {
      where: [{ field: 'status', op: '==', value: 'open' }, { field: 'createdAt', op: '<=', value: cutoff }],
      orderBy: { field: 'createdAt', direction: 'asc' },
      limit: 200,
    });
    const issues = rows.map((r) => ({ id: r.id, ...r.data }));
    return { count: issues.length, issues };
  },
};

export const generateDailyOperationsReport: Skill<Record<string, never>, { openIssues: number; arrivalsToday: number; departuresToday: number; summary?: unknown }> = {
  id: 'generate_daily_operations_report',
  name: 'Generate Daily Operations Report',
  description: 'Counts open issues and today’s arrivals/departures, for a quick operations summary.',
  category: 'operations',
  version: 1,
  status: 'active',
  input: z.object({}),
  inputExample: '{}',
  output: z.object({ openIssues: z.number(), arrivalsToday: z.number(), departuresToday: z.number(), summary: z.unknown() }),
  requiredCapabilities: ['pms'],
  risk: 1,
  label: () => 'Preparing the daily operations report',
  target: 'PMS',
  async run(ctx) {
    const today = todayInfo().date;
    const access = await ctx.credentials.firestoreAccess(mustPms(ctx), ctx.department);
    const [open, arrivals, departures] = await Promise.all([
      access.query('issues', { where: [{ field: 'status', op: '==', value: 'open' }], limit: 500 }),
      access.query('offlineBookings', { where: [{ field: 'arrival', op: '==', value: today }], limit: 200 }),
      access.query('offlineBookings', { where: [{ field: 'departure', op: '==', value: today }], limit: 200 }),
    ]);
    return {
      openIssues: open.length,
      arrivalsToday: arrivals.length,
      departuresToday: departures.length,
      summary: { date: today, openIssues: open.map((r) => ({ id: r.id, ...r.data })).slice(0, 50), arrivals: arrivals.map((r) => ({ id: r.id, ...r.data })), departures: departures.map((r) => ({ id: r.id, ...r.data })) },
    };
  },
};

export const generateOwnerStatementSummary: Skill<{ unitCode: string; month: string }, { unitCode: string; month: string; expected: number; received: number; payments: unknown[] }> = {
  id: 'generate_owner_statement_summary',
  name: 'Generate Owner Statement Summary',
  description: 'For one unit and month: expected rent vs payments received in the PMS.',
  category: 'finance',
  version: 1,
  status: 'active',
  input: z.object({ unitCode: z.string().min(1), month: z.string().regex(/^\d{4}-\d{2}$/, 'Use "YYYY-MM"') }),
  inputExample: '{ "unitCode": "A-12", "month": "2026-12" }',
  output: z.object({ unitCode: z.string(), month: z.string(), expected: z.number(), received: z.number(), payments: z.array(z.unknown()) }),
  requiredCapabilities: ['pms'],
  risk: 1,
  label: (i) => `Preparing the owner statement for ${i.unitCode} (${i.month})`,
  target: 'PMS',
  async run(ctx, input) {
    const access = await ctx.credentials.firestoreAccess(mustPms(ctx), ctx.department);
    const [bookings, payments] = await Promise.all([
      access.query('offlineBookings', { where: [{ field: 'unitCode', op: '==', value: input.unitCode }], limit: 200 }),
      access.query('offlinePayments', { where: [{ field: 'unitCode', op: '==', value: input.unitCode }], limit: 200 }),
    ]);
    const expected = bookings.filter((r) => String((r.data as any).arrival ?? '').startsWith(input.month)).reduce((sum, r) => sum + (Number((r.data as any).monthlyRent) || 0), 0);
    const monthPayments = payments.filter((r) => String((r.data as any).date ?? '').startsWith(input.month));
    const received = monthPayments.filter((r) => (r.data as any).status === 'Checked').reduce((sum, r) => sum + (Number((r.data as any).amount) || 0), 0);
    return { unitCode: input.unitCode, month: input.month, expected, received, payments: monthPayments.map((r) => ({ id: r.id, ...r.data })) };
  },
};

/* --------------------------------------------------------- Natural-language workflow generation */

const GENERATOR_NODE_TYPES = [
  { type: 'trigger.manual', displayName: 'Manual trigger', note: 'config: {}' },
  { type: 'trigger.schedule', displayName: 'Schedule trigger', note: 'config: { "mode": "cron", "cron": "0 9 * * *", "timezone": "Asia/Kuala_Lumpur" } (24h server time) — "mode" must be set to "cron" or the cron field is ignored; use this for "every day/morning at..."; to work through a list of records at that time, follow it with a Firebase Read step (query); for "the moment a booking is created/changed" use the PMS/TMS event trigger instead' },
  { type: 'trigger.event', displayName: 'PMS/TMS event trigger', note: 'config: { "eventName": "booking.created" } — fires once per matching event reported by the PMS/TMS (e.g. booking.created, booking.updated, booking.cancelled); prefer this over a schedule whenever the request reacts to something happening to a booking, not to a fixed time of day' },
  { type: 'trigger.webhook', displayName: 'Webhook trigger', note: 'config: { "method": "POST", "requireSignature": false, "responseMode": "immediate" } — starts the workflow when an outside system calls its own unique URL (shown to a person after the draft is saved)' },
  { type: 'logic.if', displayName: 'If', note: 'config: { "conditions": [{ "left": "{{ $json.status }}", "operator": "equals", "right": "open" }], "combine": "and" } — at least one condition is required; operator is one of equals, notEquals, contains, greaterThan, lessThan, isEmpty, isNotEmpty (not "field"/"op"/"value")' },
  { type: 'logic.switch', displayName: 'Switch', note: 'config: { "value": "{{ $json.status }}", "cases": [{ "id": "c_1", "label": "confirmed", "value": "confirmed" }] } — one output per case plus an automatic "otherwise" output; prefer this over chaining several If nodes once there are 3 or more rules to route between' },
  { type: 'logic.filter', displayName: 'Filter', note: 'config: { "conditions": [{ "left": "{{ $json.status }}", "operator": "equals", "right": "unpaid" }], "combine": "and" } — keeps only the matching items and stops the rest going further; same operators as If' },
  { type: 'logic.wait', displayName: 'Wait / delay', note: 'config: { "amount": 30, "unit": "minutes" } — unit is seconds, minutes or hours' },
  { type: 'data.dateTime', displayName: 'Date & time', note: 'config: { "action": "add", "date": "{{ $json.checkInDate }}", "direction": "subtract", "amount": "1", "unit": "days", "saveAs": "remindOn", "timezone": "Asia/Kuala_Lumpur" } — action is add (shift a date), format (reformat it), between (days between two dates) or now (current date/time); "saveAs" names the output field, e.g. for "remind guests the day before check-in"' },
  { type: 'data.editFields', displayName: 'Edit fields', note: 'config: { "fields": [{ "key": "name", "value": "{{ $json.guestName }}" }] }' },
  { type: 'comm.ghlMessage', displayName: 'WhatsApp / SMS (GoHighLevel)', note: 'config: { "channel": "WhatsApp", "to": "phone", "phone": "{{ $json.phone }}", "locationId": "REPLACE_ME", "message": "..." } — locationId cannot be blank; use the exact text REPLACE_ME so a person notices it in the editor' },
  { type: 'comm.telegram', displayName: 'Telegram message', note: 'config: { "chatId": "REPLACE_ME", "text": "..." } — chatId cannot be blank; use the exact text REPLACE_ME so a person notices it in the editor' },
  { type: 'comm.gmailSend', displayName: 'Gmail send email', note: 'config: { "to": "{{ $json.guestEmail }}", "cc": "", "bcc": "", "subject": "...", "body": "..." } — "to" and "subject" are required; cc/bcc are optional, comma-separate several addresses; use this whenever the request says "email", not comm.ghlMessage/comm.telegram which are WhatsApp/SMS/Telegram only' },
  // Firebase (16 Dec 2026): read and update only — never create or delete. The AI can't pick the
  // Firebase connection (nodes here have no credentialId), so a draft touches no database until a
  // person chooses one in the editor, and that connection's allowed-collections list still applies.
  { type: 'data.firebaseRead', displayName: 'Firebase Read', note: 'config: { "mode": "query", "collection": "bookings", "where": [{ "field": "reminderStatus", "op": "!=", "value": "sent" }], "limit": 100 } — one output item per matching document ({ id, path, ...fields }); ops are ==, !=, <, <=, >, >=, array-contains, in; mode "get" with "docId": "{{ $json.bookingId }}" reads one document. Use this with a schedule trigger to pull a list of records (e.g. "every morning, find bookings not yet emailed"). If the collection or field name is not known, write REPLACE_ME' },
  { type: 'data.firebaseUpdate', displayName: 'Firebase Update', note: 'config: { "collection": "bookings", "docId": "{{ $json.id }}", "data": "{ \"reminderStatus\": \"sent\", \"reminderSentAt\": { \"$timestamp\": \"now\" } }" } — changes only the given fields of an existing document; "data" is a JSON object as text; put it AFTER the step whose success it records (e.g. after the email), so a failed send is not marked as sent. If the collection or field name is not known, write REPLACE_ME' },
] as const;

/** Node types in a draft that WRITE to a database — called out on the guide note. */
const WRITES_DATA = new Set<string>(['data.firebaseUpdate']);

// The system prompt below tells the model to use only these types, but a model can still say
// anything — z.enum is what actually keeps a drafted workflow to this safe subset (no code steps,
// no Firestore creates or deletes) rather than trusting prompt text alone.
const GENERATOR_TYPE_IDS = GENERATOR_NODE_TYPES.map((n) => n.type) as [string, ...string[]];

const proposalSchema = z.object({
  name: z.string().min(1).max(120),
  nodes: z
    .array(z.object({ id: z.string().min(1), type: z.enum(GENERATOR_TYPE_IDS), name: z.string().min(1), config: z.record(z.unknown()).default({}) }))
    .min(1)
    .max(12),
  connections: z.array(z.object({ source: z.string(), target: z.string() })).max(30),
});

/**
 * A plain-text note placed on every AI-drafted workflow, explaining exactly what to check before
 * publishing it. Built entirely from the definition and its own validation issues — never written
 * by the AI — so it can never claim a feature (an address, a rule, a channel) the draft doesn't
 * actually contain.
 */
function buildGuideStickyNote(description: string, definition: WorkflowDefinition, issues: ValidationIssue[]): StickyNote {
  const byId = new Map(definition.nodes.map((n) => [n.id, n]));
  const steps: string[] = [];
  for (const issue of issues) {
    if (issue.field === 'credentialId') steps.push(`Choose a connection for "${(issue.nodeId && byId.get(issue.nodeId)?.name) ?? issue.nodeId ?? 'a step'}" (Credentials).`);
  }
  for (const node of definition.nodes) {
    for (const [key, value] of Object.entries(node.config ?? {})) {
      if (typeof value === 'string' && value.includes('REPLACE_ME')) steps.push(`Fill in "${key}" on "${node.name}" — it has a REPLACE_ME placeholder, not a real value.`);
    }
  }
  for (const node of definition.nodes) {
    if (WRITES_DATA.has(node.type)) steps.push(`"${node.name}" WRITES to Firebase: check its collection, document ID and the fields it changes.`);
  }
  steps.push('Use "Run once" with sample data to check it actually does what you asked.');
  const lines = [
    'How to use this AI-drafted workflow',
    '',
    `Drafted from: "${description.slice(0, 220)}"`,
    '',
    'Before publishing:',
    ...steps.map((s, i) => `${i + 1}. ${s}`),
    '',
    'This stays inactive and unpublished until a person reviews and publishes it — nothing runs on its own yet.',
    'Built only from: manual/schedule/PMS event/webhook triggers, if/switch/filter, wait, date & time, edit fields, Firebase read/update, and WhatsApp/SMS, Telegram or email. Anything your request needed outside that list was left out — add or edit steps yourself in the editor if so.',
  ];
  return { id: 'ai-guide', text: lines.join('\n').slice(0, 5000), position: { x: -40, y: -300 }, width: 460, height: 280, color: 'yellow' };
}

/** What propose_workflow returns: a saved draft, or (in a chat) the questions still to answer before it is saved. */
type ProposeOut =
  | { workflowId: string; name: string; nodeCount: number; editUrl: string }
  | { needsDetails: true; name: string; questionCount: number; note: string };

export const proposeWorkflow: Skill<{ description: string }, ProposeOut> = {
  id: 'propose_workflow',
  name: 'Propose Workflow',
  description: 'Drafts a new workflow from a plain description (trigger + steps) and saves it as an unpublished draft for a person to review. Never runs or publishes it. Write the description from THIS conversation, in full: what starts it, what is checked, who gets which message (with the real wording) and when. Never reuse the input example or an earlier draft.',
  category: 'automation',
  version: 1,
  status: 'active',
  input: z.object({ description: z.string().min(10).max(2000) }),
  inputExample: '{ "description": "<the person\'s own request in full: trigger, conditions, who gets what message and when>" }',
  output: z.union([
    z.object({ workflowId: z.string(), name: z.string(), nodeCount: z.number(), editUrl: z.string() }),
    z.object({ needsDetails: z.literal(true), name: z.string(), questionCount: z.number(), note: z.string() }),
  ]),
  requiredCapabilities: ['workflows'],
  risk: 2,
  approvalLabel: (i) => `Draft a new (unpublished) workflow from: "${i.description.slice(0, 200)}"`,
  label: () => 'Drafting a workflow from your description',
  target: 'Workflows',
  timeoutMs: 45_000,
  async run(ctx, input, tool) {
    if (!ctx.aiCredentialId) throw new Error('No AI service is set up to draft workflows.');
    // Names of existing workflows, so a new draft is not just a copy of one the team already has.
    // Only workflows this person could see anyway (their department's, else their own).
    const seen = ctx.department ? ctx.repos.workflows.listByDepartment(ctx.department, 40) : ctx.repos.workflows.listByOwner(ctx.user.uid, 40);
    const existing = (await seen.catch(() => [])).map((w) => w.name).filter(Boolean).slice(0, 40);
    const catalogue = GENERATOR_NODE_TYPES.map((n) => `- ${n.type} (${n.displayName}): ${n.note}`).join('\n');
    const system = [
      'You turn one plain-English automation request into a Widebed workflow definition.',
      'Reply with EXACTLY ONE JSON object, nothing else: { "name": "...", "nodes": [ { "id": "n1", "type": "...", "name": "...", "config": { ... } } ], "connections": [ { "source": "n1", "target": "n2" } ] }',
      'Use ONLY these node types (anything else will be rejected):',
      catalogue,
      'Build exactly what THIS request asks for: its own trigger, timing, conditions, recipients and message wording. Do not fall back to a generic example (e.g. a 9am schedule, booking.created or a Telegram alert) unless the request really says so.',
      existing.length ? `Workflows that already exist (do not just copy one of them; give the new one its own clear name): ${existing.join('; ')}` : '',
      'Rules: exactly one trigger node (trigger.manual, trigger.schedule, trigger.event or trigger.webhook), it must be first; every other node must be reachable from it through "connections"; ids are short strings unique within this workflow; leave a connection id\'s own system/credential fields blank for a person to fill in rather than inventing one; if the request needs something none of these node types can do (e.g. pulling a whole list of records on demand), still draft the closest honest version with the nodes available rather than inventing a node type or silently skipping the requirement.',
    ].filter(Boolean).join('\n');
    const res = await ctx.credentials.ai(ctx.aiCredentialId, ctx.department, { system, prompt: input.description, json: true, maxTokens: 2000 }, {});
    let raw: unknown;
    try {
      raw = parseAiJson(res.text);
    } catch {
      throw new Error('Could not turn that into a workflow. Try describing it as a trigger ("every morning...", "when...") followed by the steps.');
    }
    const proposal = proposalSchema.safeParse(raw);
    if (!proposal.success) throw new Error(`Could not turn that into a valid workflow structure: ${proposal.error.issues[0]?.message ?? 'unknown error'}.`);
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: proposal.data.nodes.map((n, i) => ({ id: n.id, type: n.type, name: n.name, position: { x: i, y: 0 }, config: n.config })),
      connections: proposal.data.connections.map((c, i) => ({ id: `c${i}`, source: c.source, sourceHandle: 'main', target: c.target, targetHandle: 'main' })),
      settings: {},
    };
    const issues = validateWorkflow(definition, ctx.registry);
    // A missing connection/credential is left for a person to choose in the editor (same as any
    // manually-drafted workflow) — never a reason to block the draft. Anything else (an unknown
    // node, a disconnected graph, bad per-node config) is a real problem and blocks saving it.
    const errors = issues.filter((i) => i.severity === 'error' && i.field !== 'credentialId');
    if (errors.length) throw new Error(`The drafted workflow is not valid yet: ${errors.map((e) => e.message).join('; ')}. Try describing the request more precisely.`);
    const name = proposal.data.name.slice(0, 120);
    // With a person in the chat, nothing half-finished is saved: whatever the AI couldn't know
    // (connections, collection, field names) is asked as choices first, and the workflow is saved
    // only once it passes the same check Publish uses (workflow-details.ts). With nobody watching
    // (a scheduled run), the draft is saved as before, with a note listing what to fill in.
    if (tool?.onForm) {
      const asked = await askForDetails({ user: ctx.user, department: ctx.department, credentials: ctx.credentials, registry: ctx.registry }, { name, description: input.description, definition });
      if (asked.blockers.length) throw new Error(asked.blockers.join(' '));
      if (asked.questions.length) {
        const auto = asked.questions.filter((q) => q.auto).length;
        tool.onForm({ formId: newId('frm'), workflowName: name, questions: asked.questions, status: 'open' }, JSON.stringify(asked.draft));
        return {
          needsDetails: true,
          name,
          questionCount: asked.questions.length - auto,
          note: `Nothing is saved yet. A card under your reply asks the person ${asked.questions.length - auto || 'to confirm'} detail(s) (connections, collection, field names) with real choices; when they press "Build workflow" it is checked and saved, ready to publish. Tell them that in one short sentence — don't list the questions or invent the answers.`,
        };
      }
      const left = readyProblems(definition, ctx.registry);
      if (left.length) throw new Error(`The drafted workflow is not ready yet: ${left.join('; ')}.`);
      definition.settings = { ...definition.settings, stickyNotes: [doneNote(input.description, definition, ctx.user.name)] };
      const done = await saveDraftWorkflow(ctx.repos, ctx.user, ctx.department, name, input.description, definition);
      return { workflowId: done.workflowId, name: done.name, nodeCount: definition.nodes.length, editUrl: `/workflows/${done.workflowId}/edit` };
    }
    definition.settings = { ...definition.settings, stickyNotes: [buildGuideStickyNote(input.description, definition, issues)] };
    const wf = await saveDraftWorkflow(ctx.repos, ctx.user, ctx.department, name, input.description, definition);
    return { workflowId: wf.workflowId, name: wf.name, nodeCount: definition.nodes.length, editUrl: `/workflows/${wf.workflowId}/edit` };
  },
};

export function registerBuiltInSkills(reg: SkillRegistry): SkillRegistry {
  for (const s of [checkUpcomingBookings, findMissingCheckinInstructions, sendGuestReminder, identifyOverdueMaintenanceTasks, generateDailyOperationsReport, generateOwnerStatementSummary, proposeWorkflow]) {
    reg.register(s as Skill);
  }
  return reg;
}
