import { PROVIDER_LABELS, type AppUser, type Execution, type MochiAnswer, type MochiSource } from '@widebed/shared';
import { canViewExecution, scopeFilter } from '../routes/executions.js';
import type { Repositories } from '../repositories/types.js';
import type { CredentialService } from './credential-service.js';
import type { KnowledgeService } from './knowledge.js';
import type { AssistantService } from '../assistant/service.js';
import type { AuditFn } from './audit.js';

/**
 * Mochi: a read-only help guide. Unlike AI Staff, it never runs a Skill, never has a risk/approval
 * gate to pass through, and never writes anything — there is simply no write-capable object
 * reachable from here, so there is nothing a prompt-injected answer could do beyond produce text.
 *
 * Every factual claim Mochi makes must come from one of two places, both gathered here, before the
 * model ever sees the question:
 *   1. a maintained help guide (Company Knowledge, folder "mochi-help" — see MOCHI_HELP_GUIDES), or
 *   2. a narrow, read-only, already-permission-checked lookup against the user's own real data.
 * If neither turns up anything, the model is never called: a fixed, honest reply is returned
 * instead, so "no API key configured" or "I don't know" never gets a confident-sounding made-up
 * answer standing in for it.
 */

export const MOCHI_HELP_GUIDES: { title: string; text: string }[] = [
  {
    title: 'Workflows',
    text:
      'Workflows are the automations you build: a trigger (what starts it) followed by steps (what it does). Open "Workflows" in the sidebar to see every workflow you can access.\n' +
      'Common tasks: click "New workflow" to start one from scratch, or go to "Templates" to start from a ready-made one. A new workflow is a draft — nothing runs until you open it, add a trigger and steps, then publish it from the editor. A workflow only runs on its own once it is both published and switched on.\n' +
      'Common errors: "This workflow is not valid yet" in the editor means a required field is missing on one of its steps (often a connection/credential that has not been chosen) — open the flagged step and fill it in. A workflow that never starts is usually still a draft, not yet published, or switched off.\n' +
      'Related screens: Workflows, Templates, the workflow editor (open a workflow to reach it).',
  },
  {
    title: 'Executions',
    text:
      'Every time a workflow runs — automatically or manually — it creates an execution, visible under "Executions", newest first.\n' +
      'Common tasks: open an execution to see its steps in order, each with its own status. A failed step shows the error it hit. Some failed executions can be retried or resumed from the step that failed.\n' +
      'Common errors: "failed" means a step hit an error — open it to read the message on that step; it usually names the problem (for example a missing connection, or the outside service refusing the request). "running" for a long time usually means it is waiting on an outside service to respond.\n' +
      'Related screens: Executions, the execution detail page (open an execution to reach it).',
  },
  {
    title: 'Credentials and integrations',
    text:
      'Credentials are the saved connections to outside systems (Firebase/PMS projects, Google accounts, API keys/tokens, event sources). Open "Credentials" to see and add them; "Integrations" shows a simpler at-a-glance view of what is and is not connected yet.\n' +
      'Common tasks: add a connection under Credentials with the button matching what you are connecting (for example "Connect a Firebase project", "Connect an AI service", "Save an API key or token"). Once saved, a workflow step or AI Settings can then pick that connection.\n' +
      'Common errors: "belongs to another department" means the connection is restricted to a different department than the one trying to use it — an IT Admin can widen it. "needs attention" / an error status means the connection stopped working (for example an expired token) and needs to be reconnected. Secrets are encrypted on the server and are never shown again once saved — to change one, replace the connection rather than looking for the old value.\n' +
      'Related screens: Credentials, Integrations.',
  },
  {
    title: 'AI Settings',
    text:
      'AI Settings is where you connect AI services, switch AI staff on, and choose what AI inside workflows is allowed to use.\n' +
      'Common tasks: pick an AI connection (added first under Credentials) to power AI features. If AI Staff is currently hidden in your app, an admin has turned it off for now — Mochi (this guide) is the current in-app assistant instead.\n' +
      'Common errors: an AI-powered step or guide that says no AI service is set up means AI Settings has no AI connection chosen yet.\n' +
      'Related screens: AI Settings, Credentials.',
  },
  {
    title: 'Templates and Schedules',
    text:
      'Templates are ready-made workflows you can start from and then adjust — nothing runs until you publish your copy. Schedules lists workflows that run by themselves at set times.\n' +
      'Common tasks: open Templates and start from one close to what you need. To make a workflow run on a timetable, put a Schedule Trigger step in it, publish the workflow, then switch it on — it will then appear under Schedules.\n' +
      'Common errors: a workflow missing from Schedules is usually either not published yet, switched off, or has no Schedule Trigger step.\n' +
      'Related screens: Templates, Schedules.',
  },
];

/** A real, permitted place to send someone next — never invented per-answer. */
const GUIDE_ROUTES: Record<string, { label: string; to: string }> = {
  Workflows: { label: 'Open Workflows', to: '/workflows' },
  Executions: { label: 'Open Executions', to: '/executions' },
  'Credentials and integrations': { label: 'Open Credentials', to: '/credentials' },
  'AI Settings': { label: 'Open AI Settings', to: '/ai-agents' },
  'Templates and Schedules': { label: 'Open Templates', to: '/templates' },
};

const CONNECTION_WORDS = /\b(connect\w*|credential\w*|integrat\w*|api[ -]?key\w*|token\w*|ghl|gohighlevel|telegram|gmail|firebase|pms|google|service[ -]?account)\b/i;
const FAILURE_WORDS = /\b(fail\w*|error\w*|stuck|broke\w*|not working|didn'?t run|won'?t run|crash\w*)\b/i;

function connectionsSummary(items: Awaited<ReturnType<CredentialService['listVisiblePage']>>['items']): string {
  if (!items.length) return 'No connections have been added yet (Credentials page is empty).';
  return items.map((c) => `- ${c.name} (${PROVIDER_LABELS[c.provider]}): ${c.status}`).join('\n');
}

function failuresSummary(items: Execution[]): string {
  if (!items.length) return 'No failed executions found in what you can see.';
  return items.map((e) => `- "${e.workflowName}", ${e.createdAt}: ${e.errorSummary ?? 'failed (no error message recorded)'}`).join('\n');
}

const SYSTEM_PROMPT = [
  'You are Mochi, a read-only help guide inside the Widebed Automation app, for someone who may be completely new to it.',
  'You may ONLY use the information given to you below, under "Help guides" and "Your current data". Never state a feature, route, setting, or status that is not written there.',
  'Explain things in plain language and short sentences. Explain an unfamiliar term the first time you use it.',
  'If this is a how-to question, give ONE step at a time as a short numbered list, naming the real screen/control from the guide text, not invented UI labels.',
  'Never claim to have done anything yourself — you can only explain and point to a screen, never act.',
  'If the given information does not actually answer the question, say plainly that you cannot verify it from the help guides or the data you were given, instead of guessing.',
  'Keep the answer concise; the person can ask for more detail.',
].join('\n');

const CANNOT_VERIFY = "I can't verify that from Widebed's help guides or your current data, so I won't guess. Try rephrasing, or ask an admin if this is about something specific to your account.";

export class MochiService {
  constructor(
    private repos: Repositories,
    private credentials: CredentialService,
    private knowledge: KnowledgeService,
    private assistant: Pick<AssistantService, 'settings'>,
    private audit: AuditFn,
  ) {}

  async ask(user: AppUser, message: string): Promise<MochiAnswer> {
    const question = message.trim().slice(0, 2000);
    const sources: MochiSource[] = [];
    const context: string[] = [];

    const hits = await this.knowledge.search(user, question, { limit: 4 });
    const guideTitles = new Set<string>();
    for (const h of hits) {
      if (guideTitles.size >= 2 || guideTitles.has(h.title)) continue;
      guideTitles.add(h.title);
      context.push(`Help guide "${h.title}":\n${h.text}`);
      sources.push({ kind: 'guide', label: h.title });
    }

    // The single best-ranked guide, not every one that happened to match — a far more precise
    // "where to go next" than averaging across whatever else scored above zero.
    let openRoute: MochiAnswer['openRoute'] = hits.length ? GUIDE_ROUTES[hits[0].title] ?? null : null;

    if (CONNECTION_WORDS.test(question)) {
      const page = await this.credentials.listVisiblePage(user, 50);
      context.push(`Your current data — your connections (Credentials page):\n${connectionsSummary(page.items)}`);
      sources.push({ kind: 'live', label: 'Your connections' });
      openRoute = openRoute ?? { label: 'Open Credentials', to: '/credentials' };
    }

    if (FAILURE_WORDS.test(question)) {
      const filter = scopeFilter(user, { status: 'failed' });
      const page = await this.repos.executions.list(filter, 5);
      const visible = page.items.filter((e) => canViewExecution(user, e));
      context.push(`Your current data — your 5 most recent failed executions:\n${failuresSummary(visible)}`);
      sources.push({ kind: 'live', label: 'Your recent failed executions' });
      openRoute = openRoute ?? { label: 'Open Executions', to: '/executions' };
    }

    void this.audit({ actorId: user.uid, action: 'mochi.ask', resourceType: 'mochi', resourceId: 'ask', metadata: { grounded: context.length > 0 } }).catch(() => undefined);

    if (!context.length) return { text: CANNOT_VERIFY, sources: [], grounded: false, openRoute: null };

    const { aiCredentialId } = await this.assistant.settings();
    if (!aiCredentialId) {
      // No AI connection chosen yet (AI Settings) — still useful: hand back what was actually
      // found, verbatim, rather than silently failing or inventing a composed answer.
      return { text: context.join('\n\n'), sources, grounded: true, openRoute };
    }

    const prompt = [`Help guides and data relevant to the question:`, context.join('\n\n'), '', `Question: ${question}`].join('\n');
    try {
      const res = await this.credentials.ai(aiCredentialId, user.department, { system: SYSTEM_PROMPT, prompt, maxTokens: 700 }, {});
      return { text: res.text.trim() || CANNOT_VERIFY, sources, grounded: true, openRoute };
    } catch {
      // Same reasoning as propose_workflow's AUDIT-04 fix: never let an upstream AI error (which
      // can echo request content) reach the chat — fall back to the verified raw material instead.
      return { text: context.join('\n\n'), sources, grounded: true, openRoute };
    }
  }
}
