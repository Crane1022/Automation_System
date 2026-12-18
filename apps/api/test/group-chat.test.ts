import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { blankAgent } from '@widebed/shared';
import { loadConfig } from '../src/config.js';
import { buildContext, startProcessing } from '../src/bootstrap.js';
import { createApp } from '../src/create-app.js';
import { createMemoryRepositories } from '../src/repositories/memory.js';
import type { TokenVerifier } from '../src/auth/verifier.js';

/**
 * AI Group Chat (2+ AI employees sharing one thread) — apps/api/src/assistant/group-chat.ts.
 * Own isolated app/context (not assistant.test.ts's) since the scripted AI "brain" here needs to
 * answer differently per AI employee, keyed off which one's identity appears in its system prompt.
 */

type Brain = (prompt: string, system: string) => object | Promise<object>;
let brain: Brain = () => ({ answer: 'Hello!' });

const verifier: TokenVerifier = { verify: async (t) => ({ uid: t.replace('tok-', ''), email: `${t}@x.com`, name: t, emailVerified: true }) };
const as = (uid: string) => ({ Authorization: `Bearer tok-${uid}` });
const repos = createMemoryRepositories();
const ctx = buildContext(
  loadConfig({ NODE_ENV: 'test', FIREBASE_PROJECT_ID: 't', ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), RATE_LIMIT_PER_MINUTE: '100000' } as any),
  repos,
  verifier,
  {
    assistantWorkflowWait: { waitMs: 5000, pollMs: 20 },
    credentialOverrides: {
      aiFetch: async (_url, init) => {
        const body = JSON.parse(init.body ?? '{}');
        const system = body.messages?.[0]?.role === 'system' ? body.messages[0].content : '';
        const prompt = body.messages?.at(-1)?.content ?? '';
        return { status: 200, json: { model: body.model, choices: [{ message: { content: JSON.stringify(await brain(prompt, system)) } }] } };
      },
    },
  },
);
startProcessing(ctx);
const app = createApp(ctx);

const agentId: Record<string, string> = {};
let aiId = '';

async function makeAgent(name: string, toolsOverride: Partial<ReturnType<typeof blankAgent>['tools']> = {}) {
  const input = { ...blankAgent(), name, aiCredentialId: aiId, tools: { ...blankAgent().tools, ...toolsOverride } };
  const r = await request(app).post('/api/agents').set(as('it')).send(input);
  expect(r.status).toBe(201);
  agentId[name] = r.body.agentId;
}

/** Polls until the group has stopped replying or is waiting for an approval (the fake AI resolves instantly, so this is quick). */
async function waitIdle(chatId: string) {
  // run_workflow polls the execution every ~1s (see tools.ts), so this needs real headroom, not just a few ticks.
  for (let i = 0; i < 400; i++) {
    const r = await request(app).get(`/api/group-chats/${chatId}`).set(as('it'));
    if (r.body.chat.status !== 'running') return r.body;
    await new Promise((res) => setTimeout(res, 25));
  }
  throw new Error('group chat never went idle');
}

beforeAll(async () => {
  await repos.users.create({ uid: 'it', name: 'Super Admin', email: 'it@x.com', role: 'super_admin', department: null, status: 'active', createdAt: new Date().toISOString(), lastLoginAt: null });
  const ai = await request(app).post('/api/credentials/ai').set(as('it')).send({ name: 'Test AI', service: 'openai', apiKey: 'sk-test-key-0000' });
  aiId = ai.body.credentialId;
  await makeAgent('Gemini Girl');
  await makeAgent('Claude Buddy');
});

afterAll(() => ctx.shutdown());

describe('Creating a group chat', () => {
  it('needs at least 2 and at most 4 AI employees', async () => {
    const one = await request(app).post('/api/group-chats').set(as('it')).send({ agentIds: [agentId['Gemini Girl']] });
    expect(one.status).toBe(400);
    await makeAgent('A3');
    await makeAgent('A4');
    await makeAgent('A5');
    const five = await request(app)
      .post('/api/group-chats')
      .set(as('it'))
      .send({ agentIds: [agentId['Gemini Girl'], agentId['Claude Buddy'], agentId['A3'], agentId['A4'], agentId['A5']] });
    expect(five.status).toBe(400);
  });

  it('creates the chat with its roster, separate from single-agent chats', async () => {
    const r = await request(app).post('/api/group-chats').set(as('it')).send({ agentIds: [agentId['Gemini Girl'], agentId['Claude Buddy']] });
    expect(r.status).toBe(201);
    expect(r.body.participantAgentIds).toEqual([agentId['Gemini Girl'], agentId['Claude Buddy']]);
    const got = await request(app).get(`/api/group-chats/${r.body.chatId}`).set(as('it'));
    expect(got.body.roster.map((a: any) => a.name).sort()).toEqual(['Claude Buddy', 'Gemini Girl']);
    // Every roster entry is the same AgentSummary a 1:1 chat picker would show — including which AI company it's connected to.
    expect(got.body.roster.every((a: any) => a.aiService === 'openai')).toBe(true);
    // A group chat must never show up as, or be reachable through, a single-agent chat.
    expect((await request(app).get('/api/assistant/chats').set(as('it'))).body.items.find((c: any) => c.chatId === r.body.chatId)).toBeUndefined();
    expect((await request(app).get(`/api/assistant/chats/${r.body.chatId}`).set(as('it'))).status).toBe(404);
  });

  it('can be renamed by its owner (never to an empty name), and by no one else', async () => {
    await repos.users.create({ uid: 'other', name: 'Other', email: 'other@x.com', role: 'super_admin', department: null, status: 'active', createdAt: new Date().toISOString(), lastLoginAt: null });
    const g = (await request(app).post('/api/group-chats').set(as('it')).send({ agentIds: [agentId['Gemini Girl'], agentId['Claude Buddy']] })).body;
    const ok = await request(app).patch(`/api/group-chats/${g.chatId}`).set(as('it')).send({ title: '  Booking   ideas  ' });
    expect(ok.status).toBe(200);
    expect(ok.body.title).toBe('Booking ideas');
    expect((await request(app).get(`/api/group-chats/${g.chatId}`).set(as('it'))).body.chat.title).toBe('Booking ideas');
    expect((await request(app).get('/api/group-chats').set(as('it'))).body.items.find((c: any) => c.chatId === g.chatId).title).toBe('Booking ideas');
    expect((await request(app).patch(`/api/group-chats/${g.chatId}`).set(as('it')).send({ title: '   ' })).status).toBe(400);
    expect((await request(app).patch(`/api/group-chats/${g.chatId}`).set(as('other')).send({ title: 'Mine now' })).status).toBe(404);
  });
});

describe('The group talking to the person and each other (discussion mode)', () => {
  it('a colleague who passes is hidden; the round stops once everyone passes', async () => {
    const chat = (await request(app).post('/api/group-chats').set(as('it')).send({ agentIds: [agentId['Gemini Girl'], agentId['Claude Buddy']] })).body;
    const calls: Record<string, number> = {};
    brain = (_p, system) => {
      const name = system.includes('You are Gemini Girl') ? 'Gemini Girl' : 'Claude Buddy';
      calls[name] = (calls[name] ?? 0) + 1;
      if (name === 'Gemini Girl') return { answer: calls[name] === 1 ? 'Hello there, team!' : '[pass]' };
      return { answer: '[pass]' };
    };
    const send = await request(app).post(`/api/group-chats/${chat.chatId}/messages`).set(as('it')).send({ text: 'Hi everyone' });
    expect(send.status).toBe(202);
    const after = await waitIdle(chat.chatId);
    const spoken = after.messages.filter((m: any) => m.role === 'assistant');
    expect(spoken).toHaveLength(1);
    expect(spoken[0]).toMatchObject({ agentId: agentId['Gemini Girl'], text: 'Hello there, team!' });
    // One round where Gemini Girl spoke (so the group kept going), then one where both passed (so it stopped) — not the 3-round cap.
    // Then Gemini Girl (asked first, so the lead) gets the wrap-up turn, and passes too (nothing to sum up).
    expect(calls['Gemini Girl']).toBe(3);
    expect(calls['Claude Buddy']).toBe(2);
  });

  it('never runs more than 3 rounds, even if nobody ever passes', async () => {
    const chat = (await request(app).post('/api/group-chats').set(as('it')).send({ agentIds: [agentId['Gemini Girl'], agentId['Claude Buddy']] })).body;
    brain = (_p, system) => ({ answer: system.includes('You are Gemini Girl') ? 'Still going, Gemini here.' : 'Still going, Claude here.' });
    await request(app).post(`/api/group-chats/${chat.chatId}/messages`).set(as('it')).send({ text: 'Keep talking' });
    const after = await waitIdle(chat.chatId);
    const spoken = after.messages.filter((m: any) => m.role === 'assistant');
    expect(spoken).toHaveLength(7); // 3 rounds × 2 colleagues, then the lead's wrap-up
    // (messages written in the same millisecond have no fixed order in the test store, so find it rather than take the last)
    expect(spoken.filter((m: any) => m.kind === 'plan')).toMatchObject([{ agentId: agentId['Gemini Girl'] }]);
  });

  it('only the chosen AI employees answer when respondentIds is given', async () => {
    const chat = (await request(app).post('/api/group-chats').set(as('it')).send({ agentIds: [agentId['Gemini Girl'], agentId['Claude Buddy']] })).body;
    // Always a real (non-pass) answer, so this also proves respondentIds — not passing — is why Claude Buddy never speaks.
    brain = () => ({ answer: 'Only me should say this.' });
    await request(app).post(`/api/group-chats/${chat.chatId}/messages`).set(as('it')).send({ text: 'Just you, Gemini', respondentIds: [agentId['Gemini Girl']] });
    const after = await waitIdle(chat.chatId);
    const spoken = after.messages.filter((m: any) => m.role === 'assistant');
    expect(spoken.length).toBeGreaterThan(0);
    expect(spoken.every((m: any) => m.agentId === agentId['Gemini Girl'])).toBe(true);
  });

  it('“@Gemini …” (first name is enough) only asks Gemini Girl; a colleague she @mentions joins in', async () => {
    const chat = (await request(app).post('/api/group-chats').set(as('it')).send({ agentIds: [agentId['Gemini Girl'], agentId['Claude Buddy']] })).body;
    brain = () => ({ answer: 'Only me should say this.' });
    await request(app).post(`/api/group-chats/${chat.chatId}/messages`).set(as('it')).send({ text: '@Gemini what is a good welcome message?' });
    let spoken = (await waitIdle(chat.chatId)).messages.filter((m: any) => m.role === 'assistant');
    expect(spoken.length).toBeGreaterThan(0);
    expect(spoken.every((m: any) => m.agentId === agentId['Gemini Girl'])).toBe(true);

    const chat2 = (await request(app).post('/api/group-chats').set(as('it')).send({ agentIds: [agentId['Gemini Girl'], agentId['Claude Buddy']] })).body;
    const said: Record<string, number> = {};
    brain = (_p, system) => {
      const name = system.includes('You are Gemini Girl') ? 'Gemini Girl' : 'Claude Buddy';
      said[name] = (said[name] ?? 0) + 1;
      if (said[name] > 1) return { answer: '[pass]' };
      return { answer: name === 'Gemini Girl' ? 'Try “Welcome home!” — @Claude Buddy, would you change it?' : 'I would add the check-in time.' };
    };
    await request(app).post(`/api/group-chats/${chat2.chatId}/messages`).set(as('it')).send({ text: '@Gemini Girl suggest a welcome message' });
    spoken = (await waitIdle(chat2.chatId)).messages.filter((m: any) => m.role === 'assistant');
    expect(spoken.map((m: any) => m.agentId)).toEqual([agentId['Gemini Girl'], agentId['Claude Buddy']]);
  });

  it('tells each AI it is a real discussion, that it may use its own general knowledge, and which round it is in', async () => {
    const chat = (await request(app).post('/api/group-chats').set(as('it')).send({ agentIds: [agentId['Gemini Girl'], agentId['Claude Buddy']] })).body;
    const systems: string[] = [];
    brain = (_p, system) => {
      systems.push(system);
      return { answer: systems.length <= 2 ? 'My view: yes.' : '[pass]' };
    };
    await request(app).post(`/api/group-chats/${chat.chatId}/messages`).set(as('it')).send({ text: 'Is a 3pm check-in normal for hotels?' });
    await waitIdle(chat.chatId);
    expect(systems[0]).toContain('answer fully from your own knowledge');
    expect(systems[0]).toContain('like a real team discussion between different AIs');
    expect(systems[0]).toContain("Answer the person's latest message in your own way");
    expect(systems[2]).toContain('This is a follow-up round');
  });

  it("offers the full 1:1-chat tool set (memory, calculator, workflows, Skills) gated by this AI employee's own capabilities", async () => {
    await makeAgent('Capable Bot', { workflows: true, skills: 'all' });
    const chat = (await request(app).post('/api/group-chats').set(as('it')).send({ agentIds: [agentId['Capable Bot'], agentId['Gemini Girl']] })).body;
    const seen: string[] = [];
    brain = (_p, system) => {
      if (system.includes('You are Capable Bot')) seen.push(system);
      return { answer: seen.length === 1 ? 'Here is my idea.' : '[pass]' };
    };
    // Capable Bot is first in the group, so it leads the wrap-up.
    await request(app).post(`/api/group-chats/${chat.chatId}/messages`).set(as('it')).send({ text: 'Anyone there?' });
    await waitIdle(chat.chatId);
    // While discussing: look-up tools only — nobody can build, send or run anything.
    expect(seen[0]).toContain('run_calculation');
    expect(seen[0]).not.toContain('- run_workflow:');
    expect(seen[0]).not.toContain('- skill_propose_workflow:');
    expect(seen[0]).toContain('PLAN FIRST, ACT LATER');
    // The wrap-up gets the full tool set.
    const seenSystem = seen.find((x) => x.includes('WRAP-UP'))!;
    expect(seenSystem).toBeTruthy();
    expect(seenSystem).toContain('run_calculation');
    expect(seenSystem).toContain('run_workflow');
    expect(seenSystem).toContain('skill_propose_workflow');
    // Never offered to a group turn (see AssistantService.toolsForParticipant): no browser session/live-view yet, and delegation is a separate, one-way system.
    expect(seenSystem).not.toContain('browser_open');
  });
});

describe('Discuss first, then ONE plan for the person to approve', () => {
  it('two AIs asked to build a workflow: neither builds it while discussing; the lead requests it once, and it waits for Approve', async () => {
    await makeAgent('Planner A', { workflows: true, skills: 'all' });
    await makeAgent('Planner B', { workflows: true, skills: 'all' });
    const chat = (await request(app).post('/api/group-chats').set(as('it')).send({ agentIds: [agentId['Planner A'], agentId['Planner B']] })).body;
    const before = (await repos.workflows.listAll(500)).length;
    const turns: string[] = [];
    brain = (_p, system) => {
      const name = system.includes('You are Planner A') ? 'A' : 'B';
      const phase = system.includes('WRAP-UP') ? 'lead' : 'discuss';
      turns.push(`${name}:${phase}`);
      // Both TRY to build it straight away while discussing — the tool isn't offered, so it can't happen.
      if (phase === 'discuss' && turns.filter((t) => t.startsWith(name)).length === 1)
        return { say: 'Drafting it', tool: 'skill_propose_workflow', input: { description: 'At 9am email new PMS bookings to ops and mark them sent.' } };
      if (phase === 'discuss') return { answer: '[pass]' };
      return { say: 'Agreed plan:\n- Every day at 9am\n- Email new bookings\n- Mark them sent', tool: 'skill_propose_workflow', input: { description: 'Every day at 9am, email each new PMS booking to ops@example.com and mark it sent so it is never emailed twice.' } };
    };
    await request(app).post(`/api/group-chats/${chat.chatId}/messages`).set(as('it')).send({ text: 'Create a workflow: email new PMS bookings at 9am and mark them sent' });
    const after = await waitIdle(chat.chatId);
    // Exactly one request, from the lead, waiting for the person — and nothing was created yet (low risk still asks in a group).
    expect(after.chat.status).toBe('waiting');
    const waiting = after.messages.filter((m: any) => m.status === 'waiting_approval');
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ agentId: agentId['Planner A'], kind: 'plan', pending: { tool: 'skill_propose_workflow' } });
    expect(waiting[0].text).toContain('Agreed plan');
    expect((await repos.workflows.listAll(500)).length).toBe(before);
    expect(turns.at(-1)).toBe('A:lead');
    // Approve → exactly one workflow.
    brain = (prompt, system) => {
      if (system.includes('You turn one plain-English automation request'))
        return { name: 'Morning booking emails', nodes: [{ id: 'n1', type: 'trigger.manual', name: 'Start', config: {} }], connections: [] } as any;
      return { answer: 'Drafted it — review it before publishing.' };
    };
    await request(app).post(`/api/group-chats/${chat.chatId}/decision`).set(as('it')).send({ approve: true });
    const done = await waitIdle(chat.chatId);
    expect((await repos.workflows.listAll(500)).length).toBe(before + 1);
    // The finished message carries a button straight to the new draft.
    const made = (await repos.workflows.listAll(500)).find((w) => w.name === 'Morning booking emails')!;
    const reply = done.messages.find((m: any) => m.messageId === waiting[0].messageId);
    expect(reply.links).toEqual([{ label: 'Open “Morning booking emails”', url: `/workflows/${made.workflowId}/edit` }]);
  });

  it('deleting a group that waits for approval withdraws the request and removes the chat', async () => {
    const chat = (await request(app).post('/api/group-chats').set(as('it')).send({ agentIds: [agentId['Planner A'], agentId['Planner B']] })).body;
    brain = (_p, system) =>
      system.includes('WRAP-UP')
        ? { say: 'Agreed plan:\n- Draft it', tool: 'skill_propose_workflow', input: { description: 'Every Monday at 8am email the week ahead bookings to ops@example.com.' } }
        : { answer: '[pass]' };
    await request(app).post(`/api/group-chats/${chat.chatId}/messages`).set(as('it')).send({ text: 'Make a Monday bookings email workflow' });
    const after = await waitIdle(chat.chatId);
    expect(after.chat.status).toBe('waiting');
    const approvalId = after.messages.find((m: any) => m.status === 'waiting_approval').pending.approvalId;
    expect((await request(app).delete(`/api/group-chats/${chat.chatId}`).set(as('it'))).status).toBe(204);
    expect((await request(app).get(`/api/group-chats/${chat.chatId}`).set(as('it'))).status).toBe(404);
    const stillPending = await ctx.approvals.list({ uid: 'it', role: 'super_admin', department: null } as any, 'pending');
    expect(stillPending.find((a) => a.approvalId === approvalId)).toBeUndefined();
  });
});

describe('Comparing answers (individual mode)', () => {
  it('every chosen AI employee answers once, independently — no [pass], no extra rounds', async () => {
    const chat = (await request(app).post('/api/group-chats').set(as('it')).send({ agentIds: [agentId['Gemini Girl'], agentId['Claude Buddy']] })).body;
    brain = (_p, system) => ({ answer: system.includes('You are Gemini Girl') ? 'Gemini says 42.' : '[pass]' });
    await request(app).post(`/api/group-chats/${chat.chatId}/messages`).set(as('it')).send({ text: 'What is the answer?', mode: 'individual' });
    const after = await waitIdle(chat.chatId);
    const spoken = after.messages.filter((m: any) => m.role === 'assistant');
    expect(spoken).toHaveLength(2);
    expect(spoken.find((m: any) => m.agentId === agentId['Gemini Girl']).text).toBe('Gemini says 42.');
    // Claude Buddy's literal "[pass]" is posted as-is in individual mode — comparison mode never hides a reply.
    expect(spoken.find((m: any) => m.agentId === agentId['Claude Buddy']).text).toBe('[pass]');
  });
});

describe('Stop', () => {
  it('puts the chat back to idle instead of leaving it stuck "talking" forever', async () => {
    const chat = (await request(app).post('/api/group-chats').set(as('it')).send({ agentIds: [agentId['Gemini Girl'], agentId['Claude Buddy']] })).body;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((res) => (release = res));
    brain = async () => {
      await gate;
      return { answer: 'Hello!' };
    };
    const send = await request(app).post(`/api/group-chats/${chat.chatId}/messages`).set(as('it')).send({ text: 'Hi everyone' });
    expect(send.status).toBe(202);
    // Stop while the first colleague's reply is still in flight, then let it resolve (as the real
    // AI call would after being aborted) and make sure the chat doesn't stay 'running' forever.
    await new Promise((res) => setTimeout(res, 20));
    expect((await request(app).post(`/api/group-chats/${chat.chatId}/stop`).set(as('it'))).status).toBe(200);
    release();
    const after = await waitIdle(chat.chatId);
    expect(after.chat.status).toBe('idle');
    expect(after.messages.at(-1)).toMatchObject({ status: 'stopped', text: 'Stopped.' });
  });
});

describe("Preparing a real action needs the person's OK, same as a 1:1 chat", () => {
  let wfId = '';
  beforeAll(async () => {
    const created = await request(app).post('/api/workflows').set(as('it')).send({ name: 'Say hi' });
    wfId = created.body.workflowId;
    const definition = {
      schemaVersion: 1,
      nodes: [
        { id: 't', type: 'trigger.manual', name: 'Start', position: { x: 0, y: 0 }, config: {} },
        { id: 'f', type: 'logic.filter', name: 'Keep', position: { x: 200, y: 0 }, config: { conditions: [{ left: '{{ $json.who }}', operator: 'isNotEmpty', right: '' }] } },
      ],
      connections: [{ id: 'c', source: 't', sourceHandle: 'main', target: 'f', targetHandle: 'main' }],
    };
    await request(app).put(`/api/workflows/${wfId}/draft`).set(as('it')).send({ definition });
    expect((await request(app).post(`/api/workflows/${wfId}/publish`).set(as('it'))).status).toBe(200);
    await makeAgent('Workflow Bot', { workflows: true });
  });

  it('pauses with a real Approval Center request, runs it once approved, and reports the result', async () => {
    const chat = (await request(app).post('/api/group-chats').set(as('it')).send({ agentIds: [agentId['Gemini Girl'], agentId['Workflow Bot']] })).body;
    brain = (prompt, system) => {
      if (!system.includes('You are Workflow Bot')) return { answer: '[pass]' };
      if (prompt.includes('TOOL RESULT of run_workflow')) {
        const lower = prompt.toLowerCase();
        return { answer: lower.includes('"status":"success"') || lower.includes('"status": "success"') ? 'Done, it ran successfully.' : 'It did not finish.' };
      }
      return { say: 'Running it now', tool: 'run_workflow', input: { workflowId: wfId, workflowName: 'Say hi', data: { who: 'Ana' } } };
    };
    await request(app).post(`/api/group-chats/${chat.chatId}/messages`).set(as('it')).send({ text: 'Run Say hi', respondentIds: [agentId['Workflow Bot']] });
    const waiting = await waitIdle(chat.chatId);
    expect(waiting.chat.status).toBe('waiting');
    const pending = waiting.messages.find((m: any) => m.status === 'waiting_approval');
    expect(pending).toBeTruthy();
    expect(pending.agentId).toBe(agentId['Workflow Bot']);
    expect(pending.pending).toMatchObject({ tool: 'run_workflow', label: 'Running workflow Say hi' });
    expect(pending.pending.details).toMatch(/may send emails/);
    expect((await repos.executions.list({ workflowId: wfId }, 10)).items).toHaveLength(0);
    // The SAME Approval Center a 1:1 chat uses — an Admin could decide this from /ai-approvals too.
    const list = await ctx.approvals.list({ uid: 'it', role: 'super_admin', department: null } as any, 'pending');
    expect(list.find((a) => a.chatId === chat.chatId && a.source === 'group')).toBeTruthy();

    const decided = await request(app).post(`/api/group-chats/${chat.chatId}/decision`).set(as('it')).send({ approve: true });
    expect(decided.status).toBe(202);
    const after = await waitIdle(chat.chatId);
    expect(after.chat.status).toBe('idle');
    const finished = after.messages.find((m: any) => m.messageId === pending.messageId);
    expect(finished).toMatchObject({ status: 'done', text: 'Done, it ran successfully.' });
    expect(finished.steps.map((s: any) => s.label)).toContain('You approved');
    expect((await repos.executions.list({ workflowId: wfId }, 10)).items).toHaveLength(1);
  });

  it('does nothing when you say no', async () => {
    const chat = (await request(app).post('/api/group-chats').set(as('it')).send({ agentIds: [agentId['Gemini Girl'], agentId['Workflow Bot']] })).body;
    brain = (prompt, system) => {
      if (!system.includes('You are Workflow Bot')) return { answer: '[pass]' };
      if (prompt.includes('said NO')) return { answer: 'OK, I did not run it.' };
      return { tool: 'run_workflow', input: { workflowId: wfId, workflowName: 'Say hi' } };
    };
    await request(app).post(`/api/group-chats/${chat.chatId}/messages`).set(as('it')).send({ text: 'Run it', respondentIds: [agentId['Workflow Bot']] });
    const waiting = await waitIdle(chat.chatId);
    const pending = waiting.messages.find((m: any) => m.status === 'waiting_approval');
    const before = (await repos.executions.list({ workflowId: wfId }, 10)).items.length;

    await request(app).post(`/api/group-chats/${chat.chatId}/decision`).set(as('it')).send({ approve: false });
    const after = await waitIdle(chat.chatId);
    const finished = after.messages.find((m: any) => m.messageId === pending.messageId);
    expect(finished).toMatchObject({ status: 'done', text: 'OK, I did not run it.' });
    expect((await repos.executions.list({ workflowId: wfId }, 10)).items.length).toBe(before);
  });
});
