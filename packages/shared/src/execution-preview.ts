import type { Execution, ExecutionStep } from './execution.js';

/**
 * Execution “Preview” tab (1 Dec 2026): the run told in plain words for people who do not read JSON.
 * Built only from what the run logged (each step's type, input and output), so it works for every workflow.
 * Steps it does not know get a plain “Ran: N items out” line.
 */

export interface PreviewStep {
  no: number;
  name: string;
  status: ExecutionStep['status'];
  /** One plain sentence: what this step did. */
  text: string;
  stepId: string;
}
export interface PreviewField { label: string; value: string }
export interface PreviewChatLine {
  who: 'visitor' | 'bot' | 'event';
  name: string;
  text: string;
  /** The visitor answered a form: one label/value per box. */
  answers?: PreviewField[];
  /** The bot's reply showed a form with these boxes. */
  formBoxes?: string[];
}
export interface PreviewSaved {
  where: string;
  /** How many records were saved there in this run. */
  count: number;
  note: string;
  /** Each saved record: its id and its short fields (empty for older runs and private contact parts). */
  records: { id: string; fields: PreviewField[] }[];
}
export interface PreviewEmail {
  step: string;
  from: string;
  to: string;
  /** Safe test: who it would have gone to. */
  meantFor?: string;
  /** Preview (send nothing): written down only, not sent. */
  notSent?: boolean;
  /** The email step's “Why this email goes out” note. */
  why?: string;
  cc: string;
  bcc: string;
  subject: string;
  html: boolean;
  body: string;
}
export interface RunPreview {
  headline: string;
  detail: string;
  steps: PreviewStep[];
  skipped: string[];
  chat: PreviewChatLine[];
  saved: PreviewSaved[];
  emails: PreviewEmail[];
  /** Email steps that ran but kept no copy of the email (runs from before the Preview update). */
  emailStepsNotRecorded: string[];
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
const cut = (s: string, n = 140) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The logged output, as handle → items (null when it was not logged or was too big to keep). */
function outputsOf(s: ExecutionStep): Record<string, Json[]> | null {
  const o = s.outputData;
  if (!isObj(o)) return null;
  // Too big to keep: only the small “preview” output may have been kept.
  if (o.truncated) return Array.isArray(o.previewItems) ? { preview: o.previewItems.filter(isObj) } : null;
  const res: Record<string, Json[]> = {};
  for (const [h, list] of Object.entries(o)) if (Array.isArray(list)) res[h] = list.filter(isObj);
  return res;
}
/** The output was too big to keep, so counts are unknown. */
const tooBig = (s: ExecutionStep) => isObj(s.outputData) && !!s.outputData.truncated;
const inputOf = (s: ExecutionStep): Json[] => (Array.isArray(s.inputData) ? s.inputData.filter(isObj) : []);
const firstOut = (s: ExecutionStep): Json | undefined => {
  const o = outputsOf(s);
  return o ? Object.entries(o).find(([h, l]) => h !== 'preview' && l.length)?.[1][0] : undefined;
};
const countOut = (s: ExecutionStep) => {
  const o = outputsOf(s);
  return o ? Object.entries(o).filter(([h]) => h !== 'preview').reduce((n, [, l]) => n + l.length, 0) : 0;
};
/** The output handles that got items (an IF's true / false, a Switch's case). */
const takenHandles = (s: ExecutionStep) => {
  const o = outputsOf(s);
  return o ? Object.entries(o).filter(([h, l]) => h !== 'preview' && l.length).map(([h]) => h) : [];
};

/** “Contact me?: Yes\nProperty name: X” → [{label, value}]. Lines without “label: value” are left out. */
export function parseFormAnswers(text: string): PreviewField[] {
  const out: PreviewField[] = [];
  for (const line of text.split('\n')) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const label = line.slice(0, i).trim(), value = line.slice(i + 1).trim();
    if (label && value && label.length <= 60) out.push({ label, value });
  }
  return out;
}
/** The boxes of a [[ask: A; B (choice: x/y); C (optional)]] form in a reply, and the reply without it. */
export function splitAskForm(reply: string): { text: string; boxes: string[] } {
  const m = reply.indexOf('[[ask');
  if (m === -1) return { text: reply.trim(), boxes: [] };
  const end = reply.indexOf(']]', m);
  const inner = reply.slice(m + 5, end === -1 ? undefined : end).replace(/^\s*:/, '');
  const boxes = inner.split(';').map((b) => b.replace(/\(.*\)\s*$/, '').trim()).filter(Boolean);
  return { text: (reply.slice(0, m) + (end === -1 ? '' : reply.slice(end + 2))).trim(), boxes };
}

/** Collection names people know by another name. */
const PLACES: Record<string, string> = {
  websiteOwnerLeads: 'PMS · Owner Leads (website lead)',
  offlineBookings: 'PMS · Bookings',
  offlineInquiries: 'PMS · Tenant leads',
  tenants: 'PMS · Tenants',
  newOwnerListings: 'PMS · Owner listings',
};
function placeOf(path: string): { where: string; isPrivate: boolean } {
  const parts = path.split('/').filter(Boolean);
  const top = parts[0] ?? path;
  return { where: PLACES[top] ?? top, isPrivate: parts.includes('private') };
}
const label = (k: string) => k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
/** Short, readable fields of a saved document (no long text, no objects, at most 8). */
function fieldsOf(data: unknown): PreviewField[] {
  if (!isObj(data)) return [];
  return Object.entries(data)
    .filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v) && str(v) !== '' && str(v).length <= 200)
    .slice(0, 8)
    .map(([k, v]) => ({ label: label(k), value: str(v) }));
}

/** One sentence for a step that ran. */
function describe(s: ExecutionStep): string {
  if (s.status === 'failed') return `Failed: ${s.error?.message ?? 'unknown error'}`;
  if (s.status === 'cancelled') return 'Stopped (the run was cancelled)';
  const outs = outputsOf(s);
  if (isObj(s.outputData) && s.outputData.reusedFromEarlierRun) return 'Kept the result from the earlier run (not repeated)';
  const first = firstOut(s);
  const n = countOut(s);
  if (tooBig(s) && !['comm.gmailSend', 'comm.respondWebhook', 'data.firebaseCreate', 'data.firebaseUpdate'].includes(s.nodeType)) {
    return s.nodeType === 'data.firebaseRead' || s.nodeType === 'comm.sheetsRead' ? 'Found many records (too many to show here)' : 'Ran (the result was too big to show here)';
  }
  const handles = takenHandles(s);
  switch (s.nodeType) {
    case 'trigger.webhook': {
      const body = isObj(first?.body) ? first!.body : {};
      const who = isObj(body.profile) ? str(body.profile.name) : '';
      if (body.action === 'end') return `${who || 'The visitor'} clicked End chat`;
      if (str(body.message)) return `${who || 'Someone'} sent: “${cut(str(body.message).replace(/\n/g, ' · '), 100)}”`;
      return 'A web request came in';
    }
    case 'trigger.manual': return 'Started by hand';
    case 'trigger.schedule': return 'Started by the schedule';
    case 'trigger.event': return 'Started by an event';
    case 'trigger.workflowCall': return 'Started by another workflow';
    case 'trigger.workflowError': return 'Started because another workflow failed';
    case 'logic.if': return handles.includes('true') ? 'Answer: Yes' : handles.includes('false') ? 'Answer: No' : 'No item passed';
    case 'logic.switch': return handles.length ? `Went the “${handles.map((h) => h.replace(/^c_/, '')).join(', ')}” way` : 'No item matched';
    case 'logic.filter': return `${plural(n, 'item')} kept`;
    case 'ai.classify': return first?.category ? `Decided: ${str(first.category)}${first.reason ? ` (${cut(str(first.reason), 90)})` : ''}` : 'Sorted the items';
    case 'ai.chatbot': {
      const looks = Array.isArray(first?.lookups) ? first!.lookups.filter(isObj) : [];
      const lists = [...new Set(looks.map((l) => str(l.list)).filter(Boolean))];
      return `Wrote a reply${lists.length ? ` · searched ${lists.join(', ')}` : ' · searched no list'}`;
    }
    case 'ai.chatForget': return 'Forgot this chat (memory cleared)';
    case 'ai.chat': case 'ai.agent': return 'AI wrote an answer';
    case 'ai.extract': return 'AI picked out the details';
    case 'comm.respondWebhook': {
      const sent = outs?.preview?.[0];
      const reply = sent ? str(sent.reply) || str(sent.text) : '';
      return reply ? `Sent the reply: “${cut(splitAskForm(reply).text.replace(/\n+/g, ' '), 90)}”` : 'Sent the reply';
    }
    case 'comm.sheetsRead': return `Read ${plural(n, 'row')} from the sheet`;
    case 'comm.sheetsCreateRow': return `Added ${plural(n, 'row')} to the sheet`;
    case 'comm.sheetsUpdateRow': return `Updated ${plural(n, 'row')} in the sheet`;
    case 'comm.gmailSend': {
      const mails = outs?.preview ?? [];
      if (!mails.length) return n ? `Sent ${plural(n, 'email')}` : 'Sent the email';
      const to = [...new Set(mails.map((m) => str(m.meantFor) || str(m.to)).filter(Boolean))];
      return `${mails.every((m) => m.notSent === true) ? 'Would send (preview, not sent)' : 'Sent'} ${plural(mails.length, 'email')} to ${to.slice(0, 3).join(', ')}${to.length > 3 ? ` and ${to.length - 3} more` : ''}`;
    }
    case 'comm.gmailRead': return `Read ${plural(n, 'email')}`;
    case 'comm.telegram': return 'Sent a Telegram message';
    case 'comm.ghlMessage': return 'Sent a GoHighLevel message';
    case 'data.firebaseRead': return n ? `Found ${plural(n, 'record')}` : 'Found no record';
    case 'data.firebaseCreate': case 'data.firebaseUpdate': {
      const path = str(first?.path) || str(outs?.preview?.[0]?.path);
      if (n > 1 || (outs?.preview?.length ?? 0) > 1) return `Saved ${plural(Math.max(n, outs?.preview?.length ?? 0), 'record')} to ${placeOf(path).where}`;
      if (!path) return 'Saved';
      const p = placeOf(path);
      return p.isPrivate ? `Saved the private contact details (${p.where})` : `Saved to ${p.where}`;
    }
    case 'data.firebaseDelete': return `Deleted ${plural(n, 'record')}`;
    case 'data.firebaseNextNumber': {
      const nums = (outs?.main ?? []).map((i) => Object.values(i.json ?? {}).find((v) => v && typeof v === 'object' && 'next' in (v as object)) as { next?: unknown } | undefined).map((v) => v?.next).filter((v) => v !== undefined);
      return nums.length === 1 ? `Took number ${String(nums[0])} from the counter` : `Took ${plural(nums.length || n, 'number')} from the counter`;
    }
    case 'data.editFields': {
      const f = first ? Object.entries(first).filter(([, v]) => typeof v === 'string' && v).slice(-1)[0] : undefined;
      return f ? `Set ${label(f[0])}: ${cut(str(f[1]), 90)}` : 'Set the fields';
    }
    case 'data.httpRequest': return 'Called a web address';
    case 'data.code': return 'Ran code';
    case 'logic.wait': return 'Waited';
    default: return outs ? `Ran · ${plural(n, 'item')} out` : 'Ran';
  }
}

export function buildRunPreview(exec: Pick<Execution, 'status' | 'duration' | 'errorSummary'> & { safeTest?: Execution['safeTest'] }, steps: ExecutionStep[]): RunPreview {
  const ran = steps.filter((s) => s.status !== 'skipped');
  const skipped = steps.filter((s) => s.status === 'skipped').map((s) => s.nodeName);
  const list: PreviewStep[] = ran.map((s, i) => ({ no: i + 1, name: s.nodeName, status: s.status, text: describe(s), stepId: s.stepId }));

  // The conversation: what the visitor sent, what the chatbot replied.
  const chat: PreviewChatLine[] = [];
  const trig = steps.find((s) => s.nodeType === 'trigger.webhook' && s.status === 'success');
  const body = trig && isObj(firstOut(trig)?.body) ? (firstOut(trig)!.body as Json) : null;
  const visitor = body && isObj(body.profile) ? str(body.profile.name) || 'Visitor' : 'Visitor';
  if (body?.action === 'end') chat.push({ who: 'event', name: visitor, text: `${visitor} clicked End chat` });
  else if (body && str(body.message)) {
    const msg = str(body.message);
    const answers = msg.includes('?:') ? parseFormAnswers(msg) : [];
    chat.push(answers.length ? { who: 'visitor', name: visitor, text: 'Filled in the form', answers } : { who: 'visitor', name: visitor, text: msg });
  }
  const respond = steps.find((s) => s.nodeType === 'comm.respondWebhook' && s.status === 'success');
  const sent = respond ? outputsOf(respond)?.preview?.[0] : undefined;
  let reply = sent ? str(sent.reply) || str(sent.text) : '';
  if (!reply) {
    const bot = steps.find((s) => s.nodeType === 'ai.chatbot' && s.status === 'success');
    reply = bot ? str(firstOut(bot)?.output).split('[[lead')[0]!.trim() : '';
  }
  if (reply && body) {
    const { text, boxes } = splitAskForm(reply);
    chat.push({ who: 'bot', name: 'Reply sent', text, ...(boxes.length ? { formBoxes: boxes } : {}) });
  }

  // What was saved (Firebase Create / Update), grouped by place.
  const saved: PreviewSaved[] = [];
  for (const s of steps) {
    if (s.status !== 'success' || (s.nodeType !== 'data.firebaseCreate' && s.nodeType !== 'data.firebaseUpdate')) continue;
    const outs = outputsOf(s);
    const items = outs?.main?.length ? outs.main : outs?.preview ?? [];
    for (const item of items) {
      const path = str(item.path);
      if (!path) continue;
      const p = placeOf(path);
      if (p.isPrivate) {
        const parent = saved.find((x) => x.where === p.where);
        if (parent && !parent.note.includes('privately')) parent.note += ' Contact details saved privately.';
        if (!parent) saved.push({ where: p.where, count: 0, note: 'Contact details saved privately.', records: [] });
        continue;
      }
      const data = outs?.preview?.find((x) => str(x.path) === path)?.data;
      let group = saved.find((x) => x.where === p.where);
      if (!group) saved.push((group = { where: p.where, count: 0, note: s.nodeType === 'data.firebaseCreate' ? 'New records.' : 'Saved (new or updated).', records: [] }));
      group.count++;
      group.records.push({ id: path.split('/').filter(Boolean).slice(-1)[0] ?? path, fields: fieldsOf(data) });
    }
  }

  // Emails sent (Gmail Send), as they went out.
  const emails: PreviewEmail[] = [];
  const emailStepsNotRecorded: string[] = [];
  for (const s of steps) {
    if (s.status !== 'success' || s.nodeType !== 'comm.gmailSend') continue;
    if (!outputsOf(s)?.preview) { emailStepsNotRecorded.push(s.nodeName); continue; }
    for (const m of outputsOf(s)?.preview ?? []) {
      emails.push({ step: s.nodeName, from: str(m.from), to: str(m.to), ...(str(m.meantFor) ? { meantFor: str(m.meantFor) } : {}), cc: str(m.cc), bcc: str(m.bcc),
        ...(m.notSent === true ? { notSent: true } : {}), ...(str(m.why) ? { why: str(m.why) } : {}),
        subject: str(m.subject), html: m.html === true, body: str(m.body) });
    }
  }

  const failed = steps.find((s) => s.status === 'failed');
  const time = exec.duration == null ? '' : ` in ${exec.duration < 1000 ? `${exec.duration} ms` : `${(exec.duration / 1000).toFixed(1)} seconds`}`;
  const detail = `${ran.length} of ${plural(steps.length, 'step')} ran${time}.`
    + (skipped.length ? ` ${skipped.length === 1 ? '1 step was' : `${skipped.length} steps were`} skipped because ${skipped.length === 1 ? 'it was' : 'they were'} not needed this time.` : '')
    + (failed ? ` “${failed.nodeName}” failed.` : exec.status === 'success' ? ' Nothing failed.' : '');

  // Headline: the visitor's action, then what came of it.
  // A preview (send nothing) run: nothing was sent or saved, so say what would have happened.
  const isPreview = !!exec.safeTest?.dryRun || (emails.length > 0 && emails.every((e) => e.notSent));
  const parts: string[] = [];
  if (body?.action === 'end') parts.push(`${visitor} clicked End chat.`);
  else if (chat[0]?.answers) parts.push(`${visitor} filled in the form.`);
  else if (body && str(body.message)) parts.push(`${visitor} sent a message.`);
  else if (list[0]) parts.push(`${list[0].text}.`);
  if (reply) parts.push(body?.action === 'end' ? 'A goodbye was sent.' : 'A reply was sent.');
  if (emails.length) {
    const to = [...new Set(emails.map((e) => e.meantFor || e.to))];
    parts.push(`${isPreview ? 'Would send' : 'Sent'} ${plural(emails.length, 'email')} to ${to.slice(0, 2).join(', ')}${to.length > 2 ? ` and ${to.length - 2} more` : ''}.`);
  }
  const mainSaves = saved.filter((x) => x.count);
  if (mainSaves.length) parts.push(`${isPreview ? 'Would save' : 'Saved'} ${mainSaves.map((x) => (x.count > 1 ? `${x.count} records to ${x.where}` : `to ${x.where}`)).join(', ')}.`);
  if (failed) parts.push(`It stopped at “${failed.nodeName}”: ${failed.error?.message ?? exec.errorSummary ?? 'an error'}.`);
  else if (!['success', 'failed', 'cancelled'].includes(exec.status)) parts.push('Still running…');
  if (isPreview) parts.unshift('Preview only, nothing was sent or changed.');

  return { headline: parts.join(' ') || 'The run finished.', detail, steps: list, skipped, chat, saved, emails, emailStepsNotRecorded };
}
