import { z } from 'zod';
import type { NodeRegistry } from '@widebed/nodes';
import { parseAiJson } from '@widebed/nodes';
import { validateWorkflow } from '@widebed/engine';
import { addDays, hostAllowed, todayInfo, type AgentTools, type AppUser, type RiskLevel, type SkillCategory, type SkillSummary, type Workflow, type WorkflowDefinition } from '@widebed/shared';
import type { Repositories } from '../repositories/types.js';
import type { CredentialService } from '../services/credential-service.js';
import type { AuditFn } from '../services/audit.js';
import { newId, nowIso } from '../lib/ids.js';
import type { AgentTool, ToolContext } from './agent.js';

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

export const sendGuestReminder: Skill<{ phone: string; guestName?: string; message: string }, { sent: boolean; contactId: string | null }> = {
  id: 'send_guest_reminder',
  name: 'Send Guest Reminder',
  description: 'Sends a WhatsApp or SMS reminder to one guest through GoHighLevel (the connection set in AI Settings).',
  category: 'guest-communication',
  version: 1,
  status: 'active',
  input: z.object({ phone: z.string().min(5), guestName: z.string().max(120).optional(), message: z.string().min(1).max(1000) }),
  inputExample: '{ "phone": "+60123456789", "guestName": "Jane Tan", "message": "Hi Jane, your check-in instructions for Unit A-12..." }',
  output: z.object({ sent: z.boolean(), contactId: z.string().nullable() }),
  requiredCapabilities: ['messaging'],
  risk: 3,
  approvalLabel: (i) => `Send a WhatsApp/SMS message to ${i.guestName ?? i.phone}: “${i.message.slice(0, 200)}”`,
  label: (i) => `Sending a message to ${i.guestName ?? i.phone}`,
  target: 'Guest messaging',
  timeoutMs: 20_000,
  async run(ctx, input, tool) {
    if (!ctx.messagingCredentialId) throw new Error('Guest messaging is not set up. An admin can choose a connection in AI Settings.');
    const key = await ctx.credentials.apiKey(ctx.messagingCredentialId, ctx.department);
    const host = 'services.leadconnectorhq.com';
    if (!hostAllowed(host, key.allowedDomains)) throw new Error(`The “${key.name}” connection may not be sent to ${host}. Add it in Credentials.`);
    const phone = input.phone.trim();
    const headers = { [key.headerName]: key.value, Version: '2021-07-28', 'content-type': 'application/json', accept: 'application/json' } as Record<string, string>;
    // The timeout wrapper around this Skill only abandons the promise — passing the same signal
    // to fetch() makes a timeout/cancel actually stop the HTTP request, so "it failed" (reported
    // to the approver) can never diverge from "GoHighLevel still delivered it".
    const upsert = await fetch(`https://${host}/contacts/upsert`, { method: 'POST', headers, body: JSON.stringify({ phone, ...(input.guestName ? { name: input.guestName } : {}) }), signal: tool.signal });
    const upsertBody: any = await upsert.json().catch(() => ({}));
    if (!upsert.ok) throw new Error(`GoHighLevel: ${upsertBody?.message ?? `HTTP ${upsert.status}`}`);
    const contactId = upsertBody?.contact?.id ?? null;
    if (!contactId) throw new Error('GoHighLevel did not return a contact for this phone number');
    const send = await fetch(`https://${host}/conversations/messages`, {
      method: 'POST',
      headers: { ...headers, Version: '2021-04-15' },
      body: JSON.stringify({ type: 'WhatsApp', contactId, message: input.message }),
      signal: tool.signal,
    });
    const sendBody: any = await send.json().catch(() => ({}));
    if (!send.ok) throw new Error(`GoHighLevel: ${sendBody?.message ?? `HTTP ${send.status}`}`);
    return { sent: true, contactId };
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
  { type: 'trigger.schedule', displayName: 'Schedule trigger', note: 'config: { "mode": "cron", "cron": "0 9 * * *", "timezone": "Asia/Kuala_Lumpur" } (24h server time) — "mode" must be set to "cron" or the cron field is ignored' },
  { type: 'logic.if', displayName: 'If', note: 'config: { "conditions": [{ "left": "{{ $json.status }}", "operator": "equals", "right": "open" }], "combine": "and" } — at least one condition is required; operator is one of equals, notEquals, contains, greaterThan, lessThan, isEmpty, isNotEmpty (not "field"/"op"/"value")' },
  { type: 'data.editFields', displayName: 'Edit fields', note: 'config: { "fields": [{ "key": "name", "value": "{{ $json.guestName }}" }] }' },
  { type: 'comm.ghlMessage', displayName: 'WhatsApp / SMS (GoHighLevel)', note: 'config: { "channel": "WhatsApp", "to": "phone", "phone": "{{ $json.phone }}", "locationId": "REPLACE_ME", "message": "..." } — locationId cannot be blank; use the exact text REPLACE_ME so a person notices it in the editor' },
  { type: 'comm.telegram', displayName: 'Telegram message', note: 'config: { "chatId": "REPLACE_ME", "text": "..." } — chatId cannot be blank; use the exact text REPLACE_ME so a person notices it in the editor' },
] as const;

// The system prompt below tells the model to use only these types, but a model can still say
// anything — z.enum is what actually keeps a drafted workflow to this safe subset (no code steps,
// no Firestore writes) rather than trusting prompt text alone.
const GENERATOR_TYPE_IDS = GENERATOR_NODE_TYPES.map((n) => n.type) as [string, ...string[]];

const proposalSchema = z.object({
  name: z.string().min(1).max(120),
  nodes: z
    .array(z.object({ id: z.string().min(1), type: z.enum(GENERATOR_TYPE_IDS), name: z.string().min(1), config: z.record(z.unknown()).default({}) }))
    .min(1)
    .max(12),
  connections: z.array(z.object({ source: z.string(), target: z.string() })).max(30),
});

export const proposeWorkflow: Skill<{ description: string }, { workflowId: string; name: string; nodeCount: number; editUrl: string }> = {
  id: 'propose_workflow',
  name: 'Propose Workflow',
  description: 'Drafts a new workflow from a plain description (trigger + steps) and saves it as an unpublished draft for a person to review. Never runs or publishes it.',
  category: 'automation',
  version: 1,
  status: 'active',
  input: z.object({ description: z.string().min(10).max(2000) }),
  inputExample: '{ "description": "Every morning at 9am, find overdue maintenance issues and send them to the ops Telegram group." }',
  output: z.object({ workflowId: z.string(), name: z.string(), nodeCount: z.number(), editUrl: z.string() }),
  requiredCapabilities: ['workflows'],
  risk: 2,
  approvalLabel: (i) => `Draft a new (unpublished) workflow from: "${i.description.slice(0, 200)}"`,
  label: () => 'Drafting a workflow from your description',
  target: 'Workflows',
  timeoutMs: 45_000,
  async run(ctx, input) {
    if (!ctx.aiCredentialId) throw new Error('No AI service is set up to draft workflows.');
    const catalogue = GENERATOR_NODE_TYPES.map((n) => `- ${n.type} (${n.displayName}): ${n.note}`).join('\n');
    const system = [
      'You turn one plain-English automation request into a Widebed workflow definition.',
      'Reply with EXACTLY ONE JSON object, nothing else: { "name": "...", "nodes": [ { "id": "n1", "type": "...", "name": "...", "config": { ... } } ], "connections": [ { "source": "n1", "target": "n2" } ] }',
      'Use ONLY these node types (anything else will be rejected):',
      catalogue,
      'Rules: exactly one trigger node (trigger.manual or trigger.schedule), it must be first; every other node must be reachable from it through "connections"; ids are short strings unique within this workflow; leave a connection id\'s own system/credential fields blank for a person to fill in rather than inventing one.',
    ].join('\n');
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
    const now = nowIso();
    const wf: Workflow = {
      workflowId: newId('wf'),
      name: proposal.data.name.slice(0, 120),
      description: `Drafted by ${ctx.user.name} from: "${input.description.slice(0, 200)}" — review before publishing.`,
      folderId: null,
      ownerId: ctx.user.uid,
      department: ctx.department,
      status: 'inactive',
      tags: ['ai-drafted'],
      sharedWith: [],
      draftDefinition: definition,
      publishedVersion: null,
      publishedVersionId: null,
      eventTriggers: [],
      createdAt: now,
      updatedAt: now,
      publishedAt: null,
    };
    await ctx.repos.workflows.create(wf);
    return { workflowId: wf.workflowId, name: wf.name, nodeCount: definition.nodes.length, editUrl: `/workflows/${wf.workflowId}/edit` };
  },
};

export function registerBuiltInSkills(reg: SkillRegistry): SkillRegistry {
  for (const s of [checkUpcomingBookings, findMissingCheckinInstructions, sendGuestReminder, identifyOverdueMaintenanceTasks, generateDailyOperationsReport, generateOwnerStatementSummary, proposeWorkflow]) {
    reg.register(s as Skill);
  }
  return reg;
}
