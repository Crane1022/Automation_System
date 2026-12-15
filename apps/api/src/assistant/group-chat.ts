import {
  redactErrorMessage,
  type AgentApproval,
  type AiAgent,
  type AppUser,
  type AssistantChat,
  type AssistantMessage,
  type AssistantMessageStatus,
  type GroupChatMode,
} from '@widebed/shared';
import type { Repositories, StoredAssistantChat } from '../repositories/types.js';
import { badRequest, conflict, notFound } from '../lib/http-error.js';
import { newId, nowIso } from '../lib/ids.js';
import { DEFAULT_IDENTITY, runAgent, type AgentOutcome, type TranscriptEntry } from './agent.js';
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

  async delete(user: AppUser, chatId: string) {
    await this.ownGroupChat(user, chatId);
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
    const ids = opts.respondentIds?.length ? [...new Set(opts.respondentIds)] : roster.map((a) => a.agentId);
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
    let outcome: AgentOutcome;
    try {
      outcome = await runAgent({
        ai: await this.assistant.aiForAgent(user, agent),
        identity: this.identityFor(user, agent, roster, 'discussion'),
        context: await this.assistant.contextForParticipant(user, await this.assistant.toolsForParticipant(user, chatId, agent), agent),
        tools: await this.assistant.toolsForParticipant(user, chatId, agent),
        transcript: await this.transcriptFor(chatId, agent, roster),
        interactive: true,
        resume: { tool: p.tool, input: p.input, approved: approve },
        signal: ctrl.signal,
        maxRounds: agent.maxSteps,
        maxTokens: agent.maxOutputTokens,
        gate: this.approvals?.gateFor({ chatId, inChat: true }),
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
      updatedAt: nowIso(),
    });
    await this.repos.assistant.updateChat(chatId, { status: 'idle', updatedAt: nowIso() });
  }

  /** One round's worth of turns for the chosen respondents, stopping the whole thing early on a pause, Stop, or (in discussion mode) a round where nobody had anything to add. */
  private async run(user: AppUser, chatId: string, roster: AiAgent[], respondents: AiAgent[], mode: GroupChatMode, ctrl: AbortController) {
    let ended: 'paused' | 'stopped' | null = null;
    try {
      const rounds = mode === 'individual' ? 1 : MAX_ROUNDS;
      for (let round = 0; round < rounds && !ended; round++) {
        let anySpoke = false;
        for (const agent of respondents) {
          const r = await this.turn(user, chatId, agent, roster, mode, ctrl);
          if (r === 'paused' || r === 'stopped') {
            ended = r;
            break;
          }
          if (r === 'spoke') anySpoke = true;
        }
        if (mode === 'discussion' && !anySpoke && !ended) break;
      }
    } finally {
      this.running.delete(chatId);
      if (!ended) await this.repos.assistant.updateChat(chatId, { status: 'idle', updatedAt: nowIso() });
    }
  }

  /** One AI employee's turn: reads the shared transcript so far, maybe replies, maybe asks to do something. */
  private async turn(user: AppUser, chatId: string, agent: AiAgent, roster: AiAgent[], mode: GroupChatMode, ctrl: AbortController): Promise<TurnResult> {
    const tools = await this.assistant.toolsForParticipant(user, chatId, agent);
    let outcome: AgentOutcome;
    try {
      outcome = await runAgent({
        ai: await this.assistant.aiForAgent(user, agent),
        identity: this.identityFor(user, agent, roster, mode),
        context: await this.assistant.contextForParticipant(user, tools, agent),
        tools,
        transcript: await this.transcriptFor(chatId, agent, roster),
        interactive: true,
        signal: ctrl.signal,
        maxRounds: agent.maxSteps,
        maxTokens: agent.maxOutputTokens,
        gate: this.approvals?.gateFor({ chatId, inChat: true }),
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
      await this.pause(user, chatId, agent, outcome);
      return 'paused';
    }
    if (outcome.kind === 'stopped') {
      await this.post(chatId, agent.agentId, 'Stopped.', 'stopped');
      return 'stopped';
    }
    const said = outcome.kind === 'answer' || outcome.kind === 'ask' || outcome.kind === 'limit' ? outcome.text.trim() : '';
    if (mode === 'discussion' && (!said || PASS.test(said))) return 'passed';
    await this.post(chatId, agent.agentId, said || '(No reply.)');
    return 'spoke';
  }

  /** Stores the action as a real Approval Center request and shows it as a waiting card in the chat, same as a 1:1 chat. */
  private async pause(user: AppUser, chatId: string, agent: AiAgent, outcome: Extract<AgentOutcome, { kind: 'approval' }>, existingMessageId?: string) {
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
      await this.repos.assistant.addMessage({ messageId, chatId, role: 'assistant', agentId: agent.agentId, text, status: 'waiting_approval', steps: [], pending, createdAt: at, updatedAt: at });
    }
    const p: Pending = { agentId: agent.agentId, tool: outcome.tool, input: outcome.input, messageId, approvalId: ap?.approvalId ?? null };
    await this.repos.assistant.updateChat(chatId, { status: 'waiting', pendingJson: JSON.stringify(p), updatedAt: nowIso() });
  }

  private async post(chatId: string, agentId: string, text: string, status: AssistantMessageStatus = 'done') {
    const at = nowIso();
    await this.repos.assistant.addMessage({ messageId: newId('msg'), chatId, role: 'assistant', agentId, text, status, steps: [], createdAt: at, updatedAt: at });
    await this.repos.assistant.updateChat(chatId, { updatedAt: nowIso() });
  }

  private identityFor(user: AppUser, agent: AiAgent, roster: AiAgent[], mode: GroupChatMode): string {
    const base = agent.builtIn ? DEFAULT_IDENTITY : identityText(agent);
    const colleagues = roster.filter((a) => a.agentId !== agent.agentId).map((a) => a.name);
    if (mode === 'individual') {
      return `${base}\n\nYou are answering in a multi-AI comparison with ${user.name}${colleagues.length ? ` — ${colleagues.join(', ')} ${colleagues.length > 1 ? 'are' : 'is'} answering the same message separately; you do not see their replies and they don't see yours` : ''}. Give a full, direct answer — this is not a back-and-forth group conversation.`;
    }
    return [
      base,
      '',
      `This is a GROUP CHAT with your colleagues (${colleagues.join(', ') || 'none right now'}) and ${user.name}. Earlier lines are shown as "<name>: <message>", oldest first.`,
      "Reply naturally and briefly (2-4 sentences) to whatever is most worth responding to — the person's message, or something a colleague just said. Stay in character as yourself; don't speak for anyone else.",
      'If you truly have nothing useful to add this round, reply with exactly: [pass]',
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
