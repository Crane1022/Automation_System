/**
 * Plain-language explanations for staff with no technical background.
 *
 * Used by the run history ("What happened / Why / What to do"), the home page and the
 * failure alerts. Each rule recognises one family of error messages produced by the
 * platform or by the services it calls. Anything not recognised falls back to the
 * original message, so no information is ever hidden.
 */

export type FixKind = 'credentials' | 'workflow' | 'retry' | 'settings' | 'it';

export interface ExplainedError {
  /** Short headline, e.g. "Gmail is signed out". */
  title: string;
  /** One or two sentences: why it happened, in plain words. */
  why: string;
  /** Steps the person can take, in order. */
  todo: { text: string; fix?: FixKind }[];
  /** True when running again is unlikely to help until something is fixed first. */
  needsFixFirst: boolean;
  /** True when the same error is usually temporary (trying again later often works). */
  temporary: boolean;
  /** Which rule matched ("other" = not recognised). */
  kind: string;
}

interface Rule {
  kind: string;
  test: RegExp;
  build: (m: string) => Omit<ExplainedError, 'kind'>;
}

const RULES: Rule[] = [
  {
    kind: 'google_signed_out',
    test: /google access was revoked|token refresh failed|invalid_grant|reconnect the account|connection secret is missing/i,
    build: () => ({
      title: 'The Google account is signed out',
      why: 'Google ended the sign-in for the connected account, so the system could not send email or read sheets. While the Google sign-in app is in "Testing" mode, Google does this every 7 days.',
      todo: [
        { text: 'Reconnect the Google account on the Credentials page.', fix: 'credentials' },
        { text: 'Then run it again.', fix: 'retry' },
      ],
      needsFixFirst: true,
      temporary: false,
    }),
  },
  {
    kind: 'connection_needs_attention',
    test: /needs attention:|no longer exists|wrong type for this node|belongs to another department/i,
    build: () => ({
      title: 'A connection needs attention',
      why: 'One of the saved logins this workflow uses has a problem, was removed, or belongs to another department.',
      todo: [
        { text: 'Open Credentials and check the connection marked in red.', fix: 'credentials' },
        { text: 'If it was removed, open the workflow and choose another connection.', fix: 'workflow' },
      ],
      needsFixFirst: true,
      temporary: false,
    }),
  },
  {
    kind: 'setup_missing_connection',
    test: /choose a connection|choose a google account|choose an ai connection|choose a firebase connection|no_credential|googleConnection/i,
    build: (m) => {
      const n = countSteps(m);
      return {
        title: n > 1 ? `${n} steps have no connection chosen` : 'A step has no connection chosen',
        why: 'Steps that talk to Gmail, Google Sheets, the PMS or an AI service need to know which saved login to use. Nothing ran, so nothing was sent or changed.',
        todo: [
          { text: 'Open the workflow and choose a connection in each step marked in red.', fix: 'workflow' },
          { text: 'If the connection does not exist yet, add it on the Credentials page first.', fix: 'credentials' },
        ],
        needsFixFirst: true,
        temporary: false,
      };
    },
  },
  {
    kind: 'setup_invalid',
    test: /^workflow is invalid/i,
    build: (m) => ({
      title: 'The workflow has setup problems',
      why: `It did not start because ${countSteps(m) > 1 ? 'some steps are' : 'a step is'} not filled in correctly. Nothing ran, so nothing was sent or changed.`,
      todo: [{ text: 'Open the workflow, fix the steps marked in red, then publish again.', fix: 'workflow' }],
      needsFixFirst: true,
      temporary: false,
    }),
  },
  {
    kind: 'pms_collection_not_allowed',
    test: /is not allowed by connection|collection_forbidden|belongs to the automation platform/i,
    build: () => ({
      title: 'The PMS connection does not allow this',
      why: 'For safety, each PMS connection lists exactly which parts of the PMS it may use. This step tried to use a part that is not on the list.',
      todo: [{ text: 'An admin can add that part (collection) to the connection on the Credentials page.', fix: 'credentials' }],
      needsFixFirst: true,
      temporary: false,
    }),
  },
  {
    kind: 'read_only',
    test: /is read-only|read_only/i,
    build: () => ({
      title: 'The connection is read-only',
      why: 'This step tried to save or change data, but the connection it uses may only read.',
      todo: [{ text: 'Choose a connection that may write, or ask an admin to change it on the Credentials page.', fix: 'credentials' }],
      needsFixFirst: true,
      temporary: false,
    }),
  },
  {
    kind: 'permission_denied',
    test: /permission_denied|not allowed to do this in that project|iam role|firestore_7\b/i,
    build: () => ({
      title: 'Permission was refused',
      why: 'The other system refused the request. The saved login is not allowed to do this there.',
      todo: [{ text: 'Ask IT to check the permissions of that connection.', fix: 'it' }],
      needsFixFirst: true,
      temporary: false,
    }),
  },
  {
    kind: 'ai_key',
    test: /refused the api key|api key not valid|invalid api key|incorrect api key|unauthorized|\b401\b/i,
    build: () => ({
      title: 'The service refused the key',
      why: 'The key saved for this service was not accepted. It may have been deleted or replaced.',
      todo: [
        { text: 'Create a new key with the service and update the connection on the Credentials page.', fix: 'credentials' },
        { text: 'Then run it again.', fix: 'retry' },
      ],
      needsFixFirst: true,
      temporary: false,
    }),
  },
  {
    kind: 'limit_reached',
    test: /no credit|quota|resource_exhausted|rate limit|too many requests|\b429\b|billing|busy/i,
    build: () => ({
      title: 'A usage limit was reached',
      why: 'The outside service (for example the AI service or Google) is busy, or the account reached its spending or usage limit.',
      todo: [
        { text: 'Wait a few minutes and run it again.', fix: 'retry' },
        { text: 'If it keeps happening, check the account’s credit or limit with the service.' },
      ],
      needsFixFirst: false,
      temporary: true,
    }),
  },
  {
    kind: 'model_unavailable',
    test: /is not available for this key|can.t look at pictures/i,
    build: () => ({
      title: 'The chosen AI model is not available',
      why: 'The AI model picked for this step does not work with this key, or cannot do what the step asks.',
      todo: [{ text: 'Pick another AI model on the AI connection (Credentials page).', fix: 'credentials' }],
      needsFixFirst: true,
      temporary: false,
    }),
  },
  {
    kind: 'server_paused',
    test: /server running it was paused|paused or restarted|engine error/i,
    build: () => ({
      title: 'The server stopped before the run finished',
      why: 'The server hosting the system paused or restarted in the middle of this run. This can happen when a run takes longer than the hosting time limit.',
      todo: [
        { text: 'Run it again from where it stopped (steps that finished are not repeated).', fix: 'retry' },
        { text: 'If it happens often, ask IT to look at long-running steps.', fix: 'it' },
      ],
      needsFixFirst: false,
      temporary: true,
    }),
  },
  {
    kind: 'too_slow',
    test: /timed out|took too long|timeout|etimedout/i,
    build: () => ({
      title: 'It took too long',
      why: 'A step waited longer than its time limit for an answer, usually from an outside service.',
      todo: [{ text: 'Run it again. Slow answers are usually temporary.', fix: 'retry' }],
      needsFixFirst: false,
      temporary: true,
    }),
  },
  {
    kind: 'unreachable',
    test: /could not reach|enotfound|econnrefused|econnreset|fetch failed|network|unavailable|firestore_14\b|socket hang up/i,
    build: () => ({
      title: 'An outside service could not be reached',
      why: 'The internet connection to another service failed for a moment, or that service was down.',
      todo: [{ text: 'Wait a few minutes and run it again.', fix: 'retry' }],
      needsFixFirst: false,
      temporary: true,
    }),
  },
  {
    kind: 'already_exists',
    test: /already exists|already_exists|firestore_6\b/i,
    build: () => ({
      title: 'That record already exists',
      why: 'The step tried to create a record with a number or ID that is already used, so nothing was overwritten.',
      todo: [{ text: 'Usually nothing needs doing. If records are missing, tell IT which run this was.', fix: 'it' }],
      needsFixFirst: false,
      temporary: false,
    }),
  },
  {
    kind: 'not_found',
    test: /does not exist|not_found|firestore_5\b|\b404\b/i,
    build: () => ({
      title: 'A record could not be found',
      why: 'The step looked for a record (for example a booking or a row) that is not there. It may have been deleted or its ID changed.',
      todo: [{ text: 'Check the record in the PMS or sheet. If it is correct, ask IT to check the step.', fix: 'it' }],
      needsFixFirst: false,
      temporary: false,
    }),
  },
  {
    kind: 'website_not_allowed',
    test: /\borigin\b|not an allowed website|websites that may call/i,
    build: () => ({
      title: 'The request came from a website that is not allowed',
      why: 'The chat or form was used from a web address that is not on this workflow’s list of allowed websites.',
      todo: [{ text: 'If that website is yours, add it to "Websites that may call it" in the workflow’s first step.', fix: 'workflow' }],
      needsFixFirst: true,
      temporary: false,
    }),
  },
  {
    kind: 'too_much_data',
    test: /produced \d+ items|limit 5\s?000|too large|payload too large|\b413\b/i,
    build: () => ({
      title: 'Too much data at once',
      why: 'A step produced more data than the system handles in one go.',
      todo: [{ text: 'Ask IT to add a filter or limit before that step.', fix: 'it' }],
      needsFixFirst: true,
      temporary: false,
    }),
  },
  {
    kind: 'email_empty',
    test: /“?to”? is empty|no valid email|invalid email/i,
    build: () => ({
      title: 'An email address was missing',
      why: 'The email step had nobody to send to for at least one item, for example a guest with no email in the PMS.',
      todo: [{ text: 'Add the missing email address in the PMS. The next run will pick it up.' }],
      needsFixFirst: false,
      temporary: false,
    }),
  },
  {
    kind: 'cancelled',
    test: /^cancelled/i,
    build: () => ({
      title: 'Someone cancelled the run',
      why: 'A person pressed Cancel while it was running.',
      todo: [{ text: 'Run it again if it should finish.', fix: 'retry' }],
      needsFixFirst: false,
      temporary: false,
    }),
  },
  {
    kind: 'code',
    test: /syntaxerror|referenceerror|typeerror|is not defined|is not a function|cannot read propert/i,
    build: () => ({
      title: 'A custom code step failed',
      why: 'A step that runs custom code hit an error. This usually means the data looked different from what the code expected.',
      todo: [{ text: 'Ask IT to look at the code step named here.', fix: 'it' }],
      needsFixFirst: true,
      temporary: false,
    }),
  },
];

function countSteps(message: string): number {
  // Validation messages are "Step A: …; Step B: …".
  return Math.max(1, message.replace(/^workflow is invalid:\s*/i, '').split(';').filter((s) => s.trim()).length);
}

/** Turns an error message into plain words. Never throws. */
export function explainError(message: string | null | undefined): ExplainedError {
  const m = String(message ?? '').trim();
  for (const r of RULES) {
    if (r.test.test(m)) return { kind: r.kind, ...r.build(m) };
  }
  return {
    kind: 'other',
    title: 'Something went wrong',
    why: m ? `The system reported: “${m.length > 300 ? `${m.slice(0, 300)}…` : m}”` : 'No reason was recorded.',
    todo: [
      { text: 'Run it again. If it fails the same way, ask IT and share the link to this run.', fix: 'retry' },
    ],
    needsFixFirst: false,
    temporary: false,
  };
}

/* ------------------------------------------------------------------ run summary */

export interface RunSummaryStep {
  nodeName: string;
  nodeType: string;
  status: 'running' | 'success' | 'failed' | 'skipped' | 'cancelled';
  /** Items the step passed on (its main output). */
  itemCount: number;
}

const SENDS: Record<string, [string, string]> = {
  'comm.gmailSend': ['email', 'emails'],
  'comm.telegram': ['Telegram message', 'Telegram messages'],
  'comm.ghlMessage': ['WhatsApp/SMS message', 'WhatsApp/SMS messages'],
};
const SAVES = new Set(['data.firebaseCreate', 'data.firebaseUpdate', 'data.firebaseDelete', 'comm.sheetsCreateRow', 'comm.sheetsUpdateRow']);

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What the run did, in counts: "Sent 11 emails and saved 3 records." */
export function describeWork(steps: RunSummaryStep[]): { text: string; sentSomething: boolean } {
  const sent = new Map<string, number>();
  let saved = 0;
  let replied = false;
  let pictures = 0;
  for (const s of steps) {
    if (s.status !== 'success') continue;
    const kind = SENDS[s.nodeType];
    if (kind) sent.set(s.nodeType, (sent.get(s.nodeType) ?? 0) + s.itemCount);
    else if (SAVES.has(s.nodeType)) saved += s.itemCount;
    else if (s.nodeType === 'comm.respondWebhook' && s.itemCount > 0) replied = true;
    else if (s.nodeType === 'ai.image') pictures += s.itemCount;
  }
  const parts: string[] = [];
  for (const [type, n] of sent) if (n > 0) parts.push(`sent ${plural(n, SENDS[type]![0], SENDS[type]![1])}`);
  if (saved > 0) parts.push(`saved or changed ${plural(saved, 'record', 'records')}`);
  if (pictures > 0) parts.push(`made ${plural(pictures, 'picture', 'pictures')}`);
  if (replied) parts.push('answered the website visitor');
  const sentSomething = [...sent.values()].some((n) => n > 0) || saved > 0;
  if (!parts.length) return { text: '', sentSomething };
  const joined = parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return { text: joined.charAt(0).toUpperCase() + joined.slice(1), sentSomething };
}

/**
 * One sentence for the run history list. Saved with the run when it ends.
 * Examples: "Sent 11 emails and saved or changed 11 records."
 *           "Stopped at “Email: Rent reminder”: the Google account is signed out. Nothing was sent."
 */
export function summarizeRun(input: { status: 'success' | 'failed' | 'cancelled'; errorSummary: string | null; steps: RunSummaryStep[]; failedStepName?: string | null }): string {
  const work = describeWork(input.steps);
  if (input.status === 'success') {
    if (work.text) return `${work.text}.`;
    const ran = input.steps.filter((s) => s.status === 'success').length;
    return ran ? `Finished. Nothing needed sending this time (${plural(ran, 'step', 'steps')} ran).` : 'Finished. There was nothing to do.';
  }
  if (input.status === 'cancelled') return work.text ? `Cancelled. Before that it ${lowerFirst(work.text)}.` : 'Cancelled before anything was sent.';
  const why = explainError(input.errorSummary);
  const where = input.failedStepName ? `Stopped at “${input.failedStepName}”: ` : 'Stopped: ';
  // A sending step that stopped part-way says in its error how many went out ("12 of 40 emails were sent").
  const partial = /(\d+) of (\d+) emails were sent/.exec(input.errorSummary ?? '');
  const partly = partial && Number(partial[1]) > 0 ? `${plural(Number(partial[1]), 'email', 'emails')} of ${partial[2]} went out before it stopped` : '';
  const after = work.sentSomething
    ? ` Before stopping it ${lowerFirst(work.text)}${partly ? `, and ${partly}` : ''}.`
    : partly
      ? ` ${partly.charAt(0).toUpperCase()}${partly.slice(1)}; the rest were not sent.`
      : ' Nothing was sent or changed.';
  return `${where}${lowerFirst(why.title)}.${after}`;
}

function lowerFirst(s: string) {
  // Keep names like "Google" or "PMS" capitalised.
  return /^(Google|PMS|AI|Gmail)\b/.test(s) ? s : s.charAt(0).toLowerCase() + s.slice(1);
}
