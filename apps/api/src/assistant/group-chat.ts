import {
  redactErrorMessage,
  type AgentApproval,
  type AiAgent,
  type AppUser,
  type AssistantChat,
  type AssistantMessage,
  type AssistantMessageStatus,
  type GroupChatMode,
  type WorkflowDetailsForm,
} from '@widebed/shared';
import type { Repositories, StoredAssistantChat } from '../repositories/types.js';
import { badRequest, conflict, notFound } from '../lib/http-error.js';
import { newId, nowIso } from '../lib/ids.js';
import { DEFAULT_IDENTITY, runAgent, type AgentOutcome, type AgentTool, type ToolGate, type TranscriptEntry } from './agent.js';
import type { AgentRegistry } from './agents.js';
import { identityText } from './agents.js';
import type { AssistantService } from './service.js';
import type { ApprovalService } from './approvals.js';

/**
 * Group chats (2+ AI employees sharing one thread with the person and each other) — the AI Group
 * Chat workspace. Deliberately separate from the Main Manager's `delegate` tool (delegation.ts),
 * which hands out one-way tasks and collects results — here every participant sees the same
 * shared transcript and can reply to anyone in it, including each other.
 *
 * Tools and approvals: a participant gets the SAME tool set a 1:1 chat with it would
 * (AssistantService.toolsForParticipant — memory, Company Knowledge, PMS, workflows, Skills,
 * gated by its own capabilities), so it can genuinely prepare a real action (e.g. "send this
 * email", "run this workflow"), not just answer questions. Nothing it proposes runs before a
 * person approves it: the SAME Approval Center (approvals.ts) a 1:1 chat uses backs this too
 * (source: 'group') — same risk levels, same single-use/expiry rules, same "an Admin or named
 * approver can also decide it from the Approvals page" behaviour. Saved-website browsing and
 * delegating to other AI staff are left out of a group turn (see toolsForParticipant).
 *
 * Response modes (chosen per message, not fixed on the chat) — see GroupChatMode:
 * - discussion: up to MAX_ROUNDS rounds of the chosen participants replying to the person and
 *   each other, sequentially (never two "talking" at once, so a later reply can build on an
 *   earlier one in the SAME round). A participant with nothing to add replies with exactly
 *   "[pass]", hidden rather than shown as an empty bubble; a round where everyone passed stops
 *   the turn early.
 *   Each participant is told which AI it runs on, may use its own general knowledge, and in later
 *   rounds is asked to build on / challenge what colleagues said (a real discussion, not three
 *   copies of one answer). "@Name" in the person's message picks who answers (when nobody is picked
 *   in the chat box); "@Name" in a participant's reply pulls that colleague into the discussion.
 * - individual: every chosen participant answers the same message once, independently — for
 *   comparing answers side by side. No passing (the point is to see everyone's answer) and no
 *   further rounds.
 *
 * Pausing for approval or Stop ends the whole turn immediately (the remaining chosen participants,
 * if any, simply don't get a turn this time) — deciding the approval, or sending the next message,
 * picks up from there. This mirrors a 1:1 chat, which also only ever has one thing in flight.
 */

const MIN_PARTICIPANTS = 2;
const MAX_PARTICIPANTS = 4;
const MAX_ROUNDS = 3;
const PASS = /^\[pass\]$/i;

/**
 * The roster members named with "@Name" in a message (case-insensitive; names may contain spaces).
 * A first name alone also works ("@Claude" for "Claude Buddy") when no one else in the group shares it.
 */
export function mentionedIn(text: string, roster: AiAgent[]): AiAgent[] {
  const t = text.toLowerCase();
  const first = (a: AiAgent) => a.name.trim().split(/\s+/)[0]!.toLowerCase();
  const has = (word: string) => new RegExp(`@${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'u').test(t);
  return roster.filter((a) => {
    const full = a.name.trim().toLowerCase();
    if (!full) return false;
    if (has(full)) return true;
    const f = first(a);
    return roster.filter((b) => first(b) === f).length === 1 && has(f);
  });
}

/**
 * A tool that DOES something (creates, sends, runs, saves) rather than only reading/looking up.
 * Same rule the agent loop uses: level 2+ or one that needs an approval.
 */
export function isActionTool(t: AgentTool): boolean {
  if (t.approval) return true;
  try {
    return (t.risk?.({}) ?? 1) >= 2;
  } catch {
    return true;
  }
}

/**
 * How a participant takes part this turn:
 * - discuss: talk and look things up only — no action tools, so a discussion can never create
 *   four copies of the same workflow (everyone acting at once).
 * - lead: the wrap-up after a discussion — sums up the ONE agreed plan and may request ONE action.
 * - solo: only one AI was asked (e.g. "@Gemini …"): it may act, same as a 1:1 chat.
 * Whatever the phase, an action in a group chat always waits for the person's Approve (see gate()).
 */
export type GroupPhase = 'discuss' | 'lead' | 'solo';

type Link = { label: string; url: string };

/** A details card for the reply (see workflow-details.ts): the questions for the browser, the draft kept server side. */
export function formPatch(f: { form: WorkflowDetailsForm; draftJson: string } | null): Pick<AssistantMessage, 'form' | 'formDraftJson'> | Record<string, never> {
  return f ? { form: f.form, formDraftJson: f.draftJson } : {};
}

/** A button to whatever a tool just made or started — only in-app paths, never an outside URL. */
export function linkFrom(out: unknown): Link | null {
  if (!out || typeof out !== 'object') return null;
  const o = out as Record<string, unknown>;
  const inApp = (u: unknown) => typeof u === 'string' && /^\/[A-Za-z0-9/_-]+$/.test(u);
  if (inApp(o.editUrl)) return { label: typeof o.name === 'string' && o.name ? `Open “${o.name.slice(0, 60)}”` : 'Open workflow', url: o.editUrl as string };
  if (typeof o.executionId === 'string' && /^[A-Za-z0-9_-]+$/.test(o.executionId)) return { label: 'Open this run', url: `/executions/${o.executionId}` };
  return null;
}

/** The same tools, noting a button for anything they make (a drafted workflow, a started run). */
function withLinks(tools: AgentTool[], found: Link[]): AgentTool[] {
  return tools.map((t) => ({
    ...t,
    async run(input: unknown, c: Parameters<AgentTool['run']>[1]) {
      const out = await t.run(input, c);
      const l = linkFrom(out);
      if (l && !found.some((f) => f.url === l.url)) found.push(l);
      return out;
    },
  }));
}

type Pending = { agentId: string; tool: string; input: unknown; messageId: string; approvalId?: string | null };
type TurnResult = 'spoke' | 'passed' | 'paused' | 'stopped';

export class GroupChatService {
  private running = new Map<string, AbortController>();
  private approvals: ApprovalService | null = null;

  constructor(
    private repos: Repositories,
    private agents: AgentRegistry,
    private assistant: AssistantService,
  ) {}

  /** Connects the Approval Center (set up right after this service, same as AssistantService.useApprovals). */
  useApprovals(a: ApprovalService) {
    this.approvals = a;
    a.onDecision('group', (ap, approved) => this.continueAfterDecision(ap, approved));
  }

  private publicChat(c: StoredAssistantChat): AssistantChat {
    return { chatId: c.chatId, ownerId: c.ownerId, participantAgentIds: c.participantAgentIds ?? [], title: c.title, status: c.status, createdAt: c.createdAt, updatedAt: c.updatedAt };
  }

  private async ownGroupChat(user: AppUser, chatId: string) {
    const c = await this.repos.assistant.getChat(chatId);
    if (!c || c.ownerId !== user.uid || !c.participantAgentIds?.length) throw notFound('Group chat not found');
    return c;
  }

  async list(user: AppUser) {
    return (await this.repos.assistant.listChats(user.uid, 300))
      .filter((c) => (c.participantAgentIds?.length ?? 0) >= MIN_PARTICIPANTS)
      .slice(0, 100)
      .map((c) => this.publicChat(c));
  }

  async create(user: AppUser, title: string | undefined, agentIds: string[]) {
    const ids = [...new Set(agentIds)];
    if (ids.length < MIN_PARTICIPANTS) throw badRequest(`Pick at least ${MIN_PARTICIPANTS} AI employees`);
    if (ids.length > MAX_PARTICIPANTS) throw badRequest(`At most ${MAX_PARTICIPANTS} AI employees in one group`);
    const roster: AiAgent[] = [];
    for (const id of ids) {
      let a: AiAgent;
      try {
        a = await this.agents.getForChat(user, id);
      } catch {
        throw badRequest('One of the chosen AI employees is not available to you');
      }
      roster.push(a);
    }
    const now = nowIso();
    const chat: StoredAssistantChat = {
      chatId: newId('gchat'),
      ownerId: user.uid,
      title: (title ?? '').trim().slice(0, 80) || roster.map((a) => a.name).join(', ').slice(0, 80),
      participantAgentIds: ids,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      transcriptJson: '[]',
      pendingJson: null,
    };
    await this.repos.assistant.createChat(chat);
    return this.publicChat(chat);
  }

  async get(user: AppUser, chatId: string) {
    const c = await this.ownGroupChat(user, chatId);
    const messages = await this.repos.assistant.listMessages(chatId, 200);
    const roster = await this.roster(c.participantAgentIds!);
    return { chat: this.publicChat(c), messages, roster: await this.assistant.summarize(user, roster) };
  }

  /** Deletes the group and its messages: stops it if it is talking, and withdraws a request still waiting for approval. */
  /** Renames a group (its owner only). An empty name is refused; the list's order and its messages are left as they are. */
  async rename(user: AppUser, chatId: string, title: string) {
    await this.ownGroupChat(user, chatId);
    const clean = title.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!clean) throw badRequest('Give the group a name.');
    await this.repos.assistant.updateChat(chatId, { title: clean });
    return { chatId, title: clean };
  }

  async delete(user: AppUser, chatId: string) {
    const chat = await this.ownGroupChat(user, chatId);
    this.running.get(chatId)?.abort();
    this.running.delete(chatId);
    if (chat.pendingJson) {
      const p = JSON.parse(chat.pendingJson) as Pending;
      if (p.approvalId) await this.approvals?.withdraw(p.approvalId, 'The group chat was deleted').catch(() => undefined);
    }
    await this.repos.assistant.deleteChat(chatId);
  }

  /** Active participants, in the group's original order (an archived/disabled one is skipped, not an error — the rest can keep talking). */
  private async roster(agentIds: string[]): Promise<AiAgent[]> {
    const all = await Promise.all(agentIds.map((id) => this.repos.agents.get(id)));
    return all.filter((a): a is AiAgent => !!a && a.status === 'active');
  }

  /** The person's message, then the chosen AI employees (default: everyone active) replying to it and, in discussion mode, each other. */
  async send(user: AppUser, chatId: string, text: string, opts: { respondentIds?: string[]; mode?: GroupChatMode } = {}) {
    const clean = text.trim().slice(0, 2000);
    if (!clean) throw badRequest('Type a message');
    const chat = await this.ownGroupChat(user, chatId);
    if (chat.status === 'running') throw conflict('The group is still talking. Wait a moment, or press Stop.');
    const roster = await this.roster(chat.participantAgentIds!);
    if (!roster.length) throw badRequest('None of this group’s AI employees are switched on right now.');
    const mode: GroupChatMode = opts.mode === 'individual' ? 'individual' : 'discussion';
    // Who answers: the ones picked in the chat box; else anyone @mentioned in the message; else everyone.
    const mentioned = mentionedIn(clean, roster).map((a) => a.agentId);
    const ids = opts.respondentIds?.length ? [...new Set(opts.respondentIds)] : mentioned.length ? mentioned : roster.map((a) => a.agentId);
    const respondents = roster.filter((a) => ids.includes(a.agentId));
    if (!respondents.length) throw badRequest('Pick at least one AI employee to answer');
    if (chat.pendingJson) {
      // A new message instead of Approve: treat it as "don't do it" (same as a 1:1 chat), then read the message.
      const p = JSON.parse(chat.pendingJson) as Pending;
      if (p.approvalId) await this.approvals?.withdraw(p.approvalId, 'Not answered — the person sent another message instead');
      await this.repos.assistant.updateMessage(chatId, p.messageId, { status: 'done', pending: null, text: 'Not approved — a new message was sent instead.', updatedAt: nowIso() });
    }
    const now = nowIso();
    const userMessage: AssistantMessage = { messageId: newId('msg'), chatId, role: 'user', text: clean, status: 'done', steps: [], createdAt: now, updatedAt: now };
    await this.repos.assistant.addMessage(userMessage);
    await this.repos.assistant.updateChat(chatId, { status: 'running', pendingJson: null, updatedAt: nowIso() });
    const ctrl = new AbortController();
    this.running.set(chatId, ctrl);
    void this.run(user, chatId, roster, respondents, mode, ctrl).catch((err) => console.error('[group chat]', (err as Error).message));
    return { messageId: userMessage.messageId };
  }

  /** Stop the group's current turn (same as a 1:1 chat's Stop button). */
  async stop(user: AppUser, chatId: string) {
    await this.ownGroupChat(user, chatId);
    this.running.get(chatId)?.abort();
  }

  /** Retry the most recent reply, if (and only if) it failed — a fresh attempt by the same AI employee, in the current shared transcript. */
  async retry(user: AppUser, chatId: string) {
    const chat = await this.ownGroupChat(user, chatId);
    if (chat.status !== 'idle') throw conflict('Wait until the group is done, or press Stop.');
    const msgs = await this.repos.assistant.listMessages(chatId, 200);
    const last = msgs[msgs.length - 1];
    if (!last || last.role !== 'assistant' || !last.agentId || last.status !== 'error') throw badRequest('Only the most recent failed reply can be retried.');
    const agent = await this.repos.agents.get(last.agentId);
    if (!agent || agent.status !== 'active') throw badRequest('This AI employee is no longer available.');
    const roster = await this.roster(chat.participantAgentIds!);
    await this.repos.assistant.deleteMessage(chatId, last.messageId);
    await this.repos.assistant.updateChat(chatId, { status: 'running', updatedAt: nowIso() });
    const ctrl = new AbortController();
    this.running.set(chatId, ctrl);
    void this.turn(user, chatId, agent, roster, 'discussion', ctrl)
      .catch((err) => console.error('[group chat retry]', (err as Error).message))
      .finally(async () => {
        this.running.delete(chatId);
        const c = await this.repos.assistant.getChat(chatId);
        if (c?.status === 'running') await this.repos.assistant.updateChat(chatId, { status: 'idle', updatedAt: nowIso() });
      });
    return { ok: true };
  }

  /** The Approve / Don't do it buttons in the chat. Goes through the Approval Center rules, same as a 1:1 chat. */
  async decide(user: AppUser, chatId: string, approve: boolean, confirmWord?: string) {
    const chat = await this.ownGroupChat(user, chatId);
    if (!chat.pendingJson) throw conflict('Nothing is waiting for your approval');
    const p = JSON.parse(chat.pendingJson) as Pending;
    if (p.approvalId && this.approvals) {
      await this.approvals.decide(user, p.approvalId, { approve, confirmWord });
      return;
    }
    await this.resumeTurn(user, chatId, p, approve, approve ? 'You approved' : 'You said no');
  }

  /** Called by the Approval Center after a decision (or expiry) about a group chat request. */
  private async continueAfterDecision(a: AgentApproval, approved: boolean) {
    if (a.source !== 'group' || !a.chatId) return;
    const chat = await this.repos.assistant.getChat(a.chatId);
    if (!chat?.pendingJson) return;
    const p = JSON.parse(chat.pendingJson) as Pending;
    if (p.approvalId !== a.approvalId) return; // an older request
    const owner = await this.repos.users.get(chat.ownerId);
    if (!owner || owner.status !== 'active') return;
    const who = a.decidedBy ? (a.decidedBy === chat.ownerId ? 'You' : (await this.repos.users.get(a.decidedBy))?.name ?? 'An approver') : null;
    const label = a.status === 'expired' ? 'The request expired — nothing was done' : approved ? `${who} approved` : `${who ?? 'Someone'} said no${a.note ? `: “${a.note}”` : ''}`;
    await this.resumeTurn(owner as AppUser, a.chatId, { ...p, input: a.input }, approved, label);
  }

  /**
   * Quick, synchronous bookkeeping (chat → running, the waiting message → running, a step noting
   * the decision) — the AI call itself (finishResume) is kicked off in the background, same as
   * send() does for a fresh message, so deciding never makes the person's browser wait on it.
   */
  private async resumeTurn(user: AppUser, chatId: string, p: Pending, approve: boolean, label: string) {
    const chat = await this.repos.assistant.getChat(chatId);
    if (!chat) throw notFound('Group chat not found');
    const msgs = await this.repos.assistant.listMessages(chatId, 200);
    const reply = msgs.find((m) => m.messageId === p.messageId);
    if (!reply) throw notFound('Message not found');
    reply.steps.push({ id: newId('st'), label, status: approve ? 'done' : 'error', at: nowIso() });
    await this.repos.assistant.updateMessage(chatId, p.messageId, { status: 'running', pending: null, steps: reply.steps, updatedAt: nowIso() });
    await this.repos.assistant.updateChat(chatId, { status: 'running', pendingJson: null, updatedAt: nowIso() });
    const ctrl = new AbortController();
    this.running.set(chatId, ctrl);
    void this.finishResume(user, chatId, p, approve, reply.steps, ctrl).catch((err) => console.error('[group chat]', (err as Error).message));
  }

  private async finishResume(user: AppUser, chatId: string, p: Pending, approve: boolean, steps: AssistantMessage['steps'], ctrl: AbortController) {
    const agent = await this.repos.agents.get(p.agentId);
    if (!agent) {
      this.running.delete(chatId);
      await this.repos.assistant.updateMessage(chatId, p.messageId, { status: 'error', pending: null, text: 'This AI employee is no longer available.', steps, updatedAt: nowIso() });
      await this.repos.assistant.updateChat(chatId, { status: 'idle', updatedAt: nowIso() });
      return;
    }
    const chat = await this.repos.assistant.getChat(chatId);
    const roster = await this.roster(chat?.participantAgentIds ?? []);
    const links: Link[] = [];
    const all = await this.assistant.toolsForParticipant(user, chatId, agent);
    let form = null as { form: WorkflowDetailsForm; draftJson: string } | null;
    let outcome: AgentOutcome;
    try {
      outcome = await runAgent({
        ai: await this.assistant.aiForAgent(user, agent),
        identity: this.identityFor(user, agent, roster, 'discussion'),
        context: await this.assistant.contextForParticipant(user, all, agent),
        tools: withLinks(all, links),
        transcript: await this.transcriptFor(chatId, agent, roster),
        interactive: true,
        resume: { tool: p.tool, input: p.input, approved: approve },
        onForm: (f, draftJson) => (form = { form: f, draftJson }),
        signal: ctrl.signal,
        maxRounds: agent.maxSteps,
        maxTokens: agent.maxOutputTokens,
        gate: this.gate(chatId),
        onToolDone: (tool, input, ok) => (ok ? this.approvals?.markUsedIfGranted({ chatId }, tool, input) : undefined),
      });
    } catch (err) {
      this.running.delete(chatId);
      await this.repos.assistant.updateMessage(chatId, p.messageId, {
        status: 'error',
        pending: null,
        text: `Sorry, something went wrong: ${redactErrorMessage((err as Error).message)}`,
        steps,
        updatedAt: nowIso(),
      });
      await this.repos.assistant.updateChat(chatId, { status: 'idle', updatedAt: nowIso() });
      return;
    }
    this.running.delete(chatId);
    if (outcome.kind === 'approval') {
      // One action led straight to asking for another — replace this same message's pending state, same as a 1:1 chat.
      await this.pause(user, chatId, agent, outcome, p.messageId);
      return;
    }
    const said = outcome.kind === 'answer' || outcome.kind === 'ask' || outcome.kind === 'limit' ? outcome.text.trim() : '';
    await this.repos.assistant.updateMessage(chatId, p.messageId, {
      status: outcome.kind === 'stopped' ? 'stopped' : 'done',
      pending: null,
      text: said || (outcome.kind === 'stopped' ? 'Stopped.' : approve ? '(Done.)' : 'Not done.'),
      steps,
      ...(links.length ? { links } : {}),
      ...formPatch(form),
      updatedAt: nowIso(),
    });
    await this.repos.assistant.updateChat(chatId, { status: 'idle', updatedAt: nowIso() });
  }

  /**
   * The group's answer to one message:
   * - one AI asked → it answers (and may ask to do something), like a 1:1 chat;
   * - Compare → each answers once, describing what it WOULD do, never doing it;
   * - Discuss → rounds of talking only (nobody acts), until nobody has anything to add (or MAX_ROUNDS);
   *   then the lead (the first one asked) sums up the ONE agreed plan and, if something needs doing,
   *   requests ONE action — which always waits for the person's Approve.
   */
  private async run(user: AppUser, chatId: string, roster: AiAgent[], chosen: AiAgent[], mode: GroupChatMode, ctrl: AbortController) {
    let ended: 'paused' | 'stopped' | null = null;
    const respondents = [...chosen];
    const lead = respondents[0]!;
    try {
      const models = await this.modelNames(user, roster);
      const pullInMentioned = async (speaker: AiAgent) => {
        const last = (await this.repos.assistant.listMessages(chatId, 200)).at(-1);
        for (const m of mentionedIn(last?.text ?? '', roster)) if (m.agentId !== speaker.agentId && !respondents.some((x) => x.agentId === m.agentId)) respondents.push(m);
      };
      let firstRound = 0;
      if (respondents.length === 1) {
        const r = await this.turn(user, chatId, lead, roster, mode, ctrl, 0, models, 'solo');
        if (r === 'paused' || r === 'stopped') ended = r;
        // It asked a colleague something ("@Claude what do you think?"): that becomes a discussion.
        if (r === 'spoke' && mode === 'discussion') await pullInMentioned(lead);
        if (ended || respondents.length === 1) return;
        firstRound = 1;
      }
      if (mode === 'individual') {
        // Independent answers (nobody reads anybody else's reply, per identityFor above): run them
        // together instead of one after another, so comparing 3-4 AIs doesn't take 3-4x as long.
        const results = await Promise.all(respondents.map((agent) => this.turn(user, chatId, agent, roster, mode, ctrl, 0, models, 'discuss')));
        ended = results.includes('paused') ? 'paused' : results.includes('stopped') ? 'stopped' : null;
      } else {
        for (let round = firstRound; round < MAX_ROUNDS && !ended; round++) {
          let anySpoke = false;
          for (const agent of [...respondents]) {
            const r = await this.turn(user, chatId, agent, roster, mode, ctrl, round, models, 'discuss');
            if (r === 'paused' || r === 'stopped') {
              ended = r;
              break;
            }
            if (r === 'spoke') {
              anySpoke = true;
              // A colleague @mentioned in that reply joins the discussion from the next turn on.
              await pullInMentioned(agent);
            }
          }
          if (!anySpoke && !ended) break;
        }
      }
      // Always a wrap-up (the lead may [pass] when there is nothing to sum up) — so a request to DO
      // something is never lost just because nobody could act while discussing.
      if (mode === 'discussion' && !ended) {
        const r = await this.turn(user, chatId, lead, roster, mode, ctrl, 0, models, 'lead');
        if (r === 'paused' || r === 'stopped') ended = r;
      }
    } finally {
      this.running.delete(chatId);
      // 'paused' already left the chat 'waiting' (see pause()); 'stopped' (Stop was pressed) has
      // nothing further to do, so it must go back to 'idle' too, or the chat is stuck "talking"
      // forever — rejecting every new message — until someone deletes it.
      if (ended !== 'paused') await this.repos.assistant.updateChat(chatId, { status: 'idle', updatedAt: nowIso() });
    }
  }

  /**
   * The Approval Center's gate, stricter for group chats: an action of ANY level (even a low-risk
   * "draft a workflow", which a 1:1 chat may run straight away) waits for the person's Approve,
   * unless they already approved exactly this action here.
   */
  private gate(chatId: string): ToolGate {
    const base = this.approvals?.gateFor({ chatId, inChat: true });
    return async (a) => {
      if (a.level <= 1) return 'run';
      if (!this.approvals || !base) return 'ask';
      if (a.level === 2) return (await this.approvals.grant({ chatId }, a.tool, a.input)) ? 'run' : 'ask';
      return base(a);
    };
  }

  /** One AI employee's turn: reads the shared transcript so far, maybe replies, maybe asks to do something. */
  private async turn(user: AppUser, chatId: string, agent: AiAgent, roster: AiAgent[], mode: GroupChatMode, ctrl: AbortController, round = 0, models?: Map<string, string>, phase: GroupPhase = 'solo'): Promise<TurnResult> {
    const all = await this.assistant.toolsForParticipant(user, chatId, agent);
    const links: Link[] = [];
    const tools = withLinks(phase === 'discuss' ? all.filter((t) => !isActionTool(t)) : all, links);
    let form = null as { form: WorkflowDetailsForm; draftJson: string } | null;
    let outcome: AgentOutcome;
    try {
      outcome = await runAgent({
        ai: await this.assistant.aiForAgent(user, agent),
        identity: this.identityFor(user, agent, roster, mode, round, models, phase),
        context: await this.assistant.contextForParticipant(user, tools, agent),
        tools,
        transcript: await this.transcriptFor(chatId, agent, roster),
        interactive: true,
        onForm: (f, draftJson) => (form = { form: f, draftJson }),
        signal: ctrl.signal,
        maxRounds: agent.maxSteps,
        maxTokens: agent.maxOutputTokens,
        gate: this.gate(chatId),
        onToolDone: (tool, input, ok) => (ok ? this.approvals?.markUsedIfGranted({ chatId }, tool, input) : undefined),
      });
    } catch (err) {
      if (ctrl.signal.aborted) {
        await this.post(chatId, agent.agentId, 'Stopped.', 'stopped');
        return 'stopped';
      }
      await this.post(chatId, agent.agentId, `(${agent.name} could not reply: ${redactErrorMessage((err as Error).message)})`, 'error');
      return 'spoke';
    }
    if (outcome.kind === 'approval') {
      await this.pause(user, chatId, agent, outcome, undefined, phase === 'lead' ? 'plan' : null);
      return 'paused';
    }
    if (outcome.kind === 'stopped') {
      await this.post(chatId, agent.agentId, 'Stopped.', 'stopped');
      return 'stopped';
    }
    const said = outcome.kind === 'answer' || outcome.kind === 'ask' || outcome.kind === 'limit' ? outcome.text.trim() : '';
    if (!form && (mode === 'discussion' || phase === 'lead') && (!said || PASS.test(said))) return 'passed';
    await this.post(chatId, agent.agentId, said || (form ? 'A few details before I build it:' : '(No reply.)'), 'done', phase === 'lead' ? 'plan' : null, links, form);
    return 'spoke';
  }

  /** Stores the action as a real Approval Center request and shows it as a waiting card in the chat, same as a 1:1 chat. */
  private async pause(user: AppUser, chatId: string, agent: AiAgent, outcome: Extract<AgentOutcome, { kind: 'approval' }>, existingMessageId?: string, kind: 'plan' | null = null) {
    const chat = await this.repos.assistant.getChat(chatId);
    const ap = this.approvals
      ? await this.approvals.create({
          source: 'group',
          chatId,
          agent,
          requestedFor: user.uid,
          title: chat?.title ?? 'Group chat',
          tool: outcome.tool,
          toolLabel: outcome.label,
          input: outcome.input,
          details: outcome.details,
          target: outcome.target,
          level: outcome.level,
          reason: outcome.say,
        })
      : null;
    const pending = { tool: outcome.tool, label: outcome.label, details: outcome.details, level: outcome.level, target: outcome.target, approvalId: ap?.approvalId ?? null, expiresAt: ap?.expiresAt ?? null };
    const text = outcome.say || `${agent.name} wants to do something and needs your OK:`;
    let messageId = existingMessageId;
    if (messageId) await this.repos.assistant.updateMessage(chatId, messageId, { status: 'waiting_approval', pending, text, updatedAt: nowIso() });
    else {
      messageId = newId('msg');
      const at = nowIso();
      await this.repos.assistant.addMessage({ messageId, chatId, role: 'assistant', agentId: agent.agentId, text, status: 'waiting_approval', steps: [], pending, ...(kind ? { kind } : {}), createdAt: at, updatedAt: at });
    }
    const p: Pending = { agentId: agent.agentId, tool: outcome.tool, input: outcome.input, messageId, approvalId: ap?.approvalId ?? null };
    await this.repos.assistant.updateChat(chatId, { status: 'waiting', pendingJson: JSON.stringify(p), updatedAt: nowIso() });
  }

  private async post(chatId: string, agentId: string, text: string, status: AssistantMessageStatus = 'done', kind: 'plan' | null = null, links: Link[] = [], form: { form: WorkflowDetailsForm; draftJson: string } | null = null) {
    const at = nowIso();
    await this.repos.assistant.addMessage({ messageId: newId('msg'), chatId, role: 'assistant', agentId, text, status, steps: [], ...(kind ? { kind } : {}), ...(links.length ? { links } : {}), ...formPatch(form), createdAt: at, updatedAt: at });
    await this.repos.assistant.updateChat(chatId, { updatedAt: nowIso() });
  }

  /** "Claude · claude-sonnet-5" etc. per agent, so each one knows (and can say) which AI it runs on. */
  private async modelNames(user: AppUser, roster: AiAgent[]): Promise<Map<string, string>> {
    try {
      return new Map((await this.assistant.summarize(user, roster)).filter((a) => a.aiName).map((a) => [a.agentId, a.aiName!]));
    } catch {
      return new Map();
    }
  }

  private identityFor(user: AppUser, agent: AiAgent, roster: AiAgent[], mode: GroupChatMode, round = 0, models?: Map<string, string>, phase: GroupPhase = 'solo'): string {
    const base = agent.builtIn ? DEFAULT_IDENTITY : identityText(agent);
    const who = (a: AiAgent) => (models?.get(a.agentId) ? `${a.name} (${models.get(a.agentId)})` : a.name);
    const colleagues = roster.filter((a) => a.agentId !== agent.agentId).map(who);
    const self = models?.get(agent.agentId) ? `You run on ${models.get(agent.agentId)}.` : '';
    const other = roster.find((a) => a.agentId !== agent.agentId)?.name ?? 'Name';
    if (mode === 'individual' && phase !== 'solo') {
      return [
        base,
        self,
        '',
        `You are answering in a multi-AI comparison with ${user.name}${colleagues.length ? ` — ${colleagues.join(', ')} ${colleagues.length > 1 ? 'are' : 'is'} answering the same message separately; you do not see their replies and they don't see yours` : ''}. Give a full, direct answer in your own way — this is not a back-and-forth group conversation.`,
        `If the person wants something DONE (a workflow built, a message sent, something run or saved), do not do it here: explain exactly how you would do it. They pick one of you afterwards with @Name to do it.`,
      ].join('\n');
    }
    const intro = `This is a GROUP CHAT, like a real team discussion between different AIs: your colleagues ${colleagues.join(', ') || '(none right now)'} and ${user.name}. Earlier lines are shown as "<name>: <message>", oldest first.`;
    const talk = 'Talk like a real colleague, not a search engine: give your own view and reasoning, use your general knowledge freely, and bring your own ideas.';
    if (phase === 'lead') {
      return [
        base,
        self,
        '',
        intro,
        `WRAP-UP — you lead. The discussion above is finished. ${user.name} wants ONE result, not one per AI.`,
        '1. Write the ONE plan the group agreed on, as a short list, starting with "Agreed plan:". Include what is still unknown that the person must confirm.',
        '2. If the person asked for something to be DONE (build a workflow, send, run, save), request that ONE action now with the right tool, and put the agreed plan in "say". It is shown to the person with an Approve button — nothing happens before they approve.',
        '   Details still unknown (which connection, a Firebase collection, a field name, a chat id…) are NOT a reason to wait or to guess: draft it with those parts left as REPLACE_ME. Before anything is saved, the person is asked each of them as choices taken from their real connections and records, and the workflow is saved only once it is complete and ready to publish. Never invent a field or collection name, and don\'t ask the person for these yourself.',
        '   Request at most ONE action. Never create something that already exists in this chat.',
        '3. Only if it is truly unclear WHAT to build, do not act: give the plan and ask the person the questions instead.',
        'If the person only asked a question and the discussion already answered it fully, reply with exactly: [pass]',
      ].join('\n');
    }
    if (phase === 'solo') {
      return [
        base,
        self,
        '',
        intro,
        `${user.name} asked YOU this time. ${talk}`,
        'If they want something done, you may request ONE action with a tool — it waits for their approval. Never create something that already exists in this chat.',
        'Speak only as yourself.',
      ].join('\n');
    }
    return [
      base,
      self,
      '',
      intro,
      talk,
      round === 0
        ? "Answer the person's latest message in your own way. If a colleague already answered, do not repeat them: add something new, a different angle, or say where you disagree and why."
        : 'This is a follow-up round: react to what your colleagues just said — build on it, challenge it, correct a mistake, or ask one of them a question. Move the discussion towards ONE agreed plan.',
      `PLAN FIRST, ACT LATER: during the discussion nobody builds, sends, runs or saves anything — you do not have those tools now, and you must not say you did. If the person wants something done, propose HOW (trigger, steps, who gets what, what could go wrong) and review your colleagues' plans. Look-up tools are fine.`,
      `After the discussion, one of you will sum up the ONE agreed plan and send it to ${user.name} to approve.`,
      `To speak to a colleague directly, write @Name (e.g. "@${other} what do you think?") — they will get a turn to reply.`,
      'Keep it conversational: usually 2-6 sentences. Give a longer, full answer (a list, a draft, steps) when the person asks for one. Speak only as yourself.',
      'When you agree with the plan on the table and have nothing new to add, reply with exactly: [pass]',
    ].join('\n');
  }

  private async transcriptFor(chatId: string, self: AiAgent, roster: AiAgent[]): Promise<TranscriptEntry[]> {
    const names = new Map(roster.map((a) => [a.agentId, a.name]));
    // A still-waiting-for-approval message is not yet something the agent really "said" — left out,
    // same as a 1:1 chat never replays the "say" sentence of a paused action into its own transcript.
    const messages = (await this.repos.assistant.listMessages(chatId, 200)).filter((m) => m.status !== 'waiting_approval');
    return messages.map((m): TranscriptEntry =>
      m.role === 'user' ? { role: 'user', text: m.text } : { role: 'assistant', text: `${m.agentId === self.agentId ? 'You' : (names.get(m.agentId ?? '') ?? 'A colleague')}: ${m.text}` },
    );
  }
}
