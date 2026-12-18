import type { NodeRegistry } from '@widebed/nodes';
import { validateWorkflow } from '@widebed/engine';
import {
  PROVIDER_LABELS,
  type AppUser,
  type Credential,
  type StickyNote,
  type Workflow,
  type WorkflowDefinition,
  type WorkflowDetailsForm,
  type WorkflowDetailsQuestion,
  type WorkflowNode,
} from '@widebed/shared';
import type { Repositories } from '../repositories/types.js';
import type { CredentialService } from '../services/credential-service.js';
import { badRequest, conflict, notFound } from '../lib/http-error.js';
import { newId, nowIso } from '../lib/ids.js';

/**
 * Missing details of an AI-drafted workflow.
 *
 * An AI can draft the shape of a workflow, but it can't know which of your connections to use, which
 * Firebase collection holds the bookings, or what the fields in those records are called — and a
 * guess (`bookings != "sent"`) makes a workflow that publishes fine and then quietly does the wrong
 * thing. So before a draft is saved, this works out everything still missing and turns it into
 * questions whose choices come from real data: the person's own connections, that connection's
 * allowed collections, and the fields found in a few real records. Only when every answer is in
 * and the workflow passes the same check Publish uses is it saved — ready to publish.
 */

const MARK = 'REPLACE_ME';
/** How a Firebase where-clause reads in a question's help line. */
const OP_WORDS: Record<string, string> = { '==': 'is', '!=': 'isn’t', '<': 'is below', '<=': 'is at most', '>': 'is above', '>=': 'is at least', in: 'is one of', 'not-in': 'isn’t one of', 'array-contains': 'contains' };
/** Fields every Firebase Read item has, or that come from the trigger rather than the records. */
const BUILT_IN = new Set(['id', 'path', 'body', 'headers', 'query', 'params', 'event', 'data', 'payload', 'now', 'item', 'items']);
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,99}$/;
const MAX_SAMPLES = 12;

type Target =
  | { q: string; kind: 'credential'; nodeIds: string[] }
  | { q: string; kind: 'collection'; nodeIds: string[] }
  | { q: string; kind: 'field'; orig: string; nodeIds: string[] }
  | { q: string; kind: 'text'; nodeId: string; path: (string | number)[]; dataKey?: string };

/** What a sample of records looked like: every field seen, and the fields that every record had. */
type Sample = { fields: string[]; always: string[] };

export interface DetailsDraft {
  name: string;
  description: string;
  department: string | null;
  definition: WorkflowDefinition;
  targets: Target[];
  /** key "credentialId|collection" */
  samples: Record<string, Sample>;
}

export interface DetailsResult {
  questions: WorkflowDetailsQuestion[];
  /** Things no answer can fix (e.g. no Gmail connection at all) — said to the person instead. */
  blockers: string[];
  draft: DetailsDraft;
}

interface Deps {
  user: AppUser;
  department: string | null;
  credentials: CredentialService;
  registry: NodeRegistry;
}

const humanize = (k: string) =>
  k
    .replace(/[_.-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .trim();
const isFirebase = (n: WorkflowNode) => n.type === 'data.firebaseRead' || n.type === 'data.firebaseUpdate';
const hasMark = (v: unknown) => typeof v === 'string' && v.includes(MARK);
/** Collections a connection may use, without the wildcard ones ("owners/*\/private") a person can't pick. */
const listable = (c: Credential) => ((c.details?.allowedCollections as string[] | undefined) ?? []).filter((p) => p && !p.includes('*'));

/** Every `{{ … $json.name … }}` field name used in a value (only the first part of $json.a.b). */
function refsIn(v: unknown, out: Set<string>) {
  if (typeof v === 'string') {
    for (const m of v.matchAll(/\$json\.([A-Za-z_][A-Za-z0-9_]*)/g)) out.add(m[1]!);
    for (const m of v.matchAll(/\$json\[\s*["']([^"']+)["']\s*\]/g)) out.add(m[1]!);
  } else if (Array.isArray(v)) v.forEach((x) => refsIn(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => refsIn(x, out));
}

/** Field names a workflow makes itself (Edit fields, Date & time "save as", a read's "add as"), so they are never asked about. */
function madeByWorkflow(def: WorkflowDefinition) {
  const made = new Set<string>();
  for (const n of def.nodes) {
    const c = (n.config ?? {}) as Record<string, any>;
    if (typeof c.saveAs === 'string' && c.saveAs) made.add(c.saveAs.split('.')[0]!);
    if (Array.isArray(c.fields)) for (const f of c.fields) if (typeof f?.key === 'string') made.add(f.key.split('.')[0]!);
  }
  return made;
}

function downstream(def: WorkflowDefinition, from: string) {
  const seen = new Set<string>();
  const queue = [from];
  while (queue.length) {
    const id = queue.shift()!;
    for (const c of def.connections) if (c.source === id && !seen.has(c.target)) (seen.add(c.target), queue.push(c.target));
  }
  return seen;
}

function parseData(v: unknown): Record<string, unknown> | null {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v !== 'string') return null;
  try {
    const o = JSON.parse(v);
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch {
    return null;
  }
}

async function sampleOf(credentials: CredentialService, credentialId: string, department: string | null, collection: string): Promise<Sample> {
  try {
    const access = await credentials.firestoreAccess(credentialId, department);
    const docs = await access.query(collection, { where: [], limit: 20 });
    const seen = new Map<string, number>();
    for (const d of docs) for (const k of Object.keys((d.data ?? {}) as object)) seen.set(k, (seen.get(k) ?? 0) + 1);
    const fields = [...seen.keys()].sort((a, b) => a.localeCompare(b));
    return { fields, always: docs.length ? fields.filter((f) => seen.get(f) === docs.length) : [] };
  } catch {
    return { fields: [], always: [] };
  }
}

/** Works out what a drafted workflow still needs and asks it as choices. Changes nothing. */
export async function askForDetails(d: Deps, base: { name: string; description: string; definition: WorkflowDefinition }): Promise<DetailsResult> {
  const def = base.definition;
  const questions: WorkflowDetailsQuestion[] = [];
  const targets: Target[] = [];
  const blockers: string[] = [];
  const samples: Record<string, Sample> = {};
  const visible = (await d.credentials.listVisible(d.user).catch(() => [] as Credential[])).filter((c) => c.status === "connected");

  /* ---------------------------------------------------------------- connections */
  const credQ = new Map<string, WorkflowDetailsQuestion>(); // by provider
  const credOptions = new Map<string, Credential[]>();
  for (const n of def.nodes) {
    const provider = d.registry.get(n.type)?.descriptor.credentialProvider;
    if (!provider || n.credentialId) continue;
    const id = `cred_${provider}`;
    let q = credQ.get(provider);
    if (!q) {
      const mine = visible.filter((c) => c.provider === provider);
      const label = PROVIDER_LABELS[provider as keyof typeof PROVIDER_LABELS] ?? provider;
      if (!mine.length) {
        blockers.push(`There is no ${label} connection you can use yet, so "${n.name}" can't work. Add one in Credentials, then ask again.`);
        continue;
      }
      credOptions.set(provider, mine);
      q = {
        id,
        kind: 'credential',
        label: provider === 'firebase_service_account' ? 'Firebase connection' : provider === 'google_oauth' ? 'Email sent from (Google account)' : `${label} connection`,
        help: '',
        options: mine.map((c) => ({ value: c.credentialId, label: c.name })),
        // An API key could belong to any service (GoHighLevel, Telegram…), so even a single one is never picked for the person.
        ...(mine.length === 1 && provider !== 'api_key' ? { value: mine[0]!.credentialId, auto: true } : {}),
      };
      credQ.set(provider, q);
      questions.push(q);
      targets.push({ q: id, kind: 'credential', nodeIds: [] });
    }
    (targets.find((t) => t.q === id) as Extract<Target, { kind: 'credential' }>).nodeIds.push(n.id);
  }
  for (const q of credQ.values()) {
    const names = (targets.find((t) => t.q === q.id) as Extract<Target, { kind: 'credential' }>).nodeIds.map((id) => def.nodes.find((n) => n.id === id)?.name).filter(Boolean);
    q.help = `Used by ${names.map((x) => `“${x}”`).join(', ')}`;
  }

  /* ---------------------------------------------------------------- Firebase collections */
  const fbQ = credQ.get('firebase_service_account');
  const fbCreds = credOptions.get('firebase_service_account') ?? [];
  const fixedFbCred = def.nodes.find((n) => isFirebase(n) && n.credentialId)?.credentialId ?? null;
  const fbCandidates = fbCreds.length ? fbCreds : visible.filter((c) => c.credentialId === fixedFbCred);
  /** Which collection question (or fixed name) each Firebase node reads/writes. */
  const collOf = new Map<string, { q?: string; name?: string }>();
  for (const n of def.nodes.filter(isFirebase)) {
    const c = String((n.config as any)?.collection ?? '').trim();
    const known = c && !hasMark(c) && fbCandidates.length > 0 && fbCandidates.every((cr) => listable(cr).includes(c) || !listable(cr).length);
    // The AI's pick is shown (and can be changed) whenever there is anything to choose between.
    const choices = fbCandidates.reduce((sum, cr) => sum + listable(cr).length, 0);
    if (known && choices <= 1) {
      collOf.set(n.id, { name: c });
      continue;
    }
    const id = `coll_${(c && !hasMark(c) ? c : 'unknown').replace(/[^A-Za-z0-9]/g, '_')}`;
    let q = questions.find((x) => x.id === id);
    if (!q) {
      const opts = fbCandidates.flatMap((cr) => listable(cr).map((p) => ({ value: p, label: p, for: cr.credentialId })));
      const onlyOne = fbCandidates.length === 1 && opts.length === 1;
      q = {
        id,
        kind: opts.length ? 'collection' : 'text',
        label: 'Which Firebase collection holds these records?',
        help: known ? `The AI picked “${c}”.` : c && !hasMark(c) ? `The AI guessed “${c}”, which this connection can't use.` : 'From the connection’s allowed collections.',
        ...(opts.length ? { options: opts, dependsOn: fbQ ? [fbQ.id] : [] } : {}),
        ...(onlyOne ? { value: opts[0]!.value, auto: true } : known ? { value: c } : {}),
      };
      questions.push(q);
      targets.push({ q: id, kind: 'collection', nodeIds: [] });
    }
    (targets.find((t) => t.q === id) as Extract<Target, { kind: 'collection' }>).nodeIds.push(n.id);
    collOf.set(n.id, { q: id });
  }

  /* ---------------------------------------------------------------- record samples */
  const combos: { cred: string; coll: string }[] = [];
  for (const [, where] of collOf) {
    const colls = where.name ? [where.name] : (questions.find((x) => x.id === where.q)?.options ?? []).map((o) => o.value);
    for (const cr of fbCandidates) for (const coll of colls) {
      if (where.q && !questions.find((x) => x.id === where.q)?.options?.some((o) => o.value === coll && o.for === cr.credentialId)) continue;
      if (!combos.some((x) => x.cred === cr.credentialId && x.coll === coll)) combos.push({ cred: cr.credentialId, coll });
    }
  }
  await Promise.all(combos.slice(0, MAX_SAMPLES).map(async (x) => (samples[`${x.cred}|${x.coll}`] = await sampleOf(d.credentials, x.cred, d.department, x.coll))));

  /* ---------------------------------------------------------------- field names */
  const made = madeByWorkflow(def);
  /** One question per field name and collection, shared by the read, the steps after it and the update. */
  const fieldQ = (collKey: string, orig: string, use: 'check' | 'use' | 'write', node: WorkflowNode, extra: string) => {
    const where = collOf.get(node.id)!;
    const id = `fld_${collKey}_${orig}`.replace(/[^A-Za-z0-9_]/g, '_');
    let q = questions.find((x) => x.id === id);
    const deps = [fbQ?.id, where.q].filter(Boolean) as string[];
    const keyFor = (cred: string, coll: string) => [fbQ ? cred : null, where.q ? coll : null].filter((v) => v !== null).join('|');
    const relevant = combos.filter((x) => (where.name ? x.coll === where.name : questions.find((y) => y.id === where.q)?.options?.some((o) => o.value === x.coll && o.for === x.cred)));
    if (!q) {
      const opts = relevant.flatMap((x) => (samples[`${x.cred}|${x.coll}`]?.fields ?? []).map((f) => ({ value: f, label: f, for: keyFor(x.cred, x.coll) })));
      const fits = !hasMark(orig) && opts.some((o) => o.value === orig);
      q = {
        id,
        kind: opts.length ? 'field' : 'text',
        label: '',
        help: '',
        ...(opts.length ? { options: opts, dependsOn: deps } : {}),
        ...(fits ? { value: orig } : !hasMark(orig) && !opts.length ? { value: orig } : {}),
      };
      questions.push(q);
      targets.push({ q: id, kind: 'field', orig, nodeIds: [] });
    }
    const t = targets.find((x) => x.q === id) as Extract<Target, { kind: 'field' }>;
    if (!t.nodeIds.includes(node.id)) t.nodeIds.push(node.id);
    // The label follows the most telling use: a check beats a write, a write beats a plain use.
    const rank = { check: 3, write: 2, use: 1 } as const;
    const was = (q as any)._rank ?? 0;
    if (rank[use] > was) {
      (q as any)._rank = rank[use];
      q.label = use === 'check' ? 'Which field marks a record as already done?' : use === 'write' ? `Which field should “${node.name}” fill in?` : `Which field holds the ${humanize(orig)}?`;
      const guess = hasMark(orig) ? 'The AI didn’t know this field.' : `The AI guessed “${orig}”.`;
      q.help = use === 'check' ? `Only records where it ${extra} are used. ${guess}` : use === 'write' ? `It saves ${extra}. ${guess}` : guess;
    }
    if (use === 'write') q.allowNew = true;
  };

  for (const r of def.nodes.filter((n) => n.type === 'data.firebaseRead')) {
    const where = collOf.get(r.id)!;
    const collKey = where.q ?? where.name!;
    const fieldsHere = () => {
      if (where.q) return null; // collection still to choose: always ask
      const keys = Object.keys(samples).filter((k) => k.endsWith(`|${where.name}`));
      return keys.length === 1 ? samples[keys[0]!]!.fields : null; // several connections: ask
    };
    const known = (f: string) => {
      const fs = fieldsHere();
      return !!fs && fs.length > 0 && fs.includes(f);
    };
    const cfg = (r.config ?? {}) as Record<string, any>;
    for (const w of Array.isArray(cfg.where) ? cfg.where : []) {
      const f = String(w?.field ?? '');
      if (!f || (known(f) && !hasMark(f))) continue;
      fieldQ(collKey, f, 'check', r, `${OP_WORDS[String(w.op ?? '==')] ?? String(w.op ?? '==')} ${JSON.stringify(w.value ?? '')}`);
    }
    const after = downstream(def, r.id);
    const refs = new Set<string>();
    for (const n of def.nodes) if (after.has(n.id) && n.type !== 'data.firebaseUpdate') refsIn(n.config, refs);
    for (const n of def.nodes) if (after.has(n.id) && n.type === 'data.firebaseUpdate') refsIn((n.config as any)?.docId, refs);
    for (const f of refs) {
      if (BUILT_IN.has(f) || made.has(f) || known(f)) continue;
      fieldQ(collKey, f, 'use', r, '');
    }
  }
  for (const u of def.nodes.filter((n) => n.type === 'data.firebaseUpdate')) {
    const where = collOf.get(u.id)!;
    const collKey = where.q ?? where.name!;
    const data = parseData((u.config as any)?.data);
    if (!data) continue;
    for (const [k, v] of Object.entries(data)) {
      const keys = where.q ? [] : Object.keys(samples).filter((s) => s.endsWith(`|${where.name}`));
      const fs = keys.length === 1 ? samples[keys[0]!]!.fields : null;
      const alreadyAsked = questions.some((q) => q.id === `fld_${collKey}_${k}`.replace(/[^A-Za-z0-9_]/g, '_'));
      if (!alreadyAsked && !hasMark(k) && fs && fs.includes(k)) continue;
      fieldQ(collKey, k, 'write', u, typeof v === 'string' ? (v.includes('{{') ? 'a value from the run' : `“${v}”`) : typeof v === 'boolean' || typeof v === 'number' ? String(v) : 'a value');
      if (hasMark(v)) {
        const id = `txt_${u.id}_data_${k}`.replace(/[^A-Za-z0-9_]/g, '_');
        questions.push({ id, kind: 'text', label: `Value to save in “${u.name}”`, help: 'The AI didn’t know this value.' });
        targets.push({ q: id, kind: 'text', nodeId: u.id, path: ['data'], dataKey: k });
      }
    }
  }

  /* ---------------------------------------------------------------- anything else left as REPLACE_ME */
  const handled = (n: WorkflowNode, path: (string | number)[]) =>
    (isFirebase(n) && (path[0] === 'collection' || path[0] === 'data' || (path[0] === 'where' && path[2] === 'field')));
  const walk = (n: WorkflowNode, v: unknown, path: (string | number)[]) => {
    if (hasMark(v) && !handled(n, path)) {
      const id = `txt_${n.id}_${path.join('_')}`.replace(/[^A-Za-z0-9_]/g, '_');
      const last = String([...path].reverse().find((p) => typeof p === 'string') ?? 'value');
      questions.push({ id, kind: 'text', label: `${n.name}: ${humanize(last)}`, help: 'The AI didn’t know this value.' });
      targets.push({ q: id, kind: 'text', nodeId: n.id, path });
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(n, x, [...path, i]));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(n, x, [...path, k]);
  };
  for (const n of def.nodes) walk(n, n.config ?? {}, []);

  for (const q of questions) delete (q as any)._rank;
  return { questions, blockers, draft: { ...base, department: d.department, targets, samples } };
}

/* ======================================================================= filling it in */

/** The options a question offers once the questions it depends on are answered. */
export function optionsFor(q: WorkflowDetailsQuestion, answers: Record<string, string>) {
  if (!q.options) return [];
  if (!q.dependsOn?.length) return q.options;
  const key = q.dependsOn.map((id) => answers[id] ?? '').join('|');
  return q.options.filter((o) => (o.for ?? '') === key);
}

/** Checks every answer against its own choices and fills the draft in. Throws a 400 listing what's wrong. */
export function applyDetails(draft: DetailsDraft, questions: WorkflowDetailsQuestion[], given: Record<string, unknown>): { definition: WorkflowDefinition; answers: Record<string, string> } {
  const answers: Record<string, string> = {};
  const problems: string[] = [];
  for (const q of questions) {
    const raw = given[q.id] ?? q.value;
    const v = typeof raw === 'string' ? raw.trim() : '';
    if (!v) {
      if (!q.optional) problems.push(`Answer “${q.label}”`);
      continue;
    }
    if (v.includes(MARK) || v.length > 500) {
      problems.push(`“${q.label}” needs a real value`);
      continue;
    }
    if (q.kind !== 'text') {
      const allowed = optionsFor(q, answers).some((o) => o.value === v);
      if (!allowed && !(q.allowNew && FIELD_NAME.test(v))) {
        problems.push(`“${v}” isn't one of the choices for “${q.label}”`);
        continue;
      }
    } else if (q.id.startsWith('fld_') && !FIELD_NAME.test(v)) {
      problems.push(`“${v}” isn't a valid field name`);
      continue;
    }
    answers[q.id] = v;
  }
  if (problems.length) throw badRequest(problems.join('. '));

  const def: WorkflowDefinition = JSON.parse(JSON.stringify(draft.definition));
  const node = (id: string) => def.nodes.find((n) => n.id === id)!;
  for (const t of draft.targets) {
    const v = answers[t.q];
    if (v === undefined) continue;
    if (t.kind === 'credential') for (const id of t.nodeIds) node(id).credentialId = v;
    else if (t.kind === 'collection') for (const id of t.nodeIds) (node(id).config as any).collection = v;
    else if (t.kind === 'text') {
      const n = node(t.nodeId);
      if (t.dataKey !== undefined) {
        const data = parseData((n.config as any).data) ?? {};
        data[t.dataKey] = v;
        (n.config as any).data = JSON.stringify(data);
      } else {
        let at: any = n.config;
        for (const p of t.path.slice(0, -1)) at = at[p];
        at[t.path[t.path.length - 1]!] = v;
      }
    }
  }
  // Field renames last, so they also reach values filled in above.
  for (const t of draft.targets) {
    if (t.kind !== 'field' || answers[t.q] === undefined || answers[t.q] === t.orig) continue;
    renameField(def, t.nodeIds, t.orig, answers[t.q]!);
  }
  moveMissingFieldChecks(def, draft, answers);
  return { definition: def, answers };
}

/** Renames one record field everywhere it is used: the read's filters, {{ $json.x }} in later steps and the update's data. */
function renameField(def: WorkflowDefinition, nodeIds: string[], from: string, to: string) {
  const scope = new Set<string>();
  for (const id of nodeIds) {
    scope.add(id);
    const n = def.nodes.find((x) => x.id === id);
    if (n?.type === 'data.firebaseRead') for (const d of downstream(def, id)) scope.add(d);
  }
  const esc = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const refRe = new RegExp(`\\$json\\.${esc}(?![A-Za-z0-9_])`, 'g');
  const swap = (v: unknown): unknown =>
    typeof v === 'string' ? v.replace(refRe, `$json.${to}`) : Array.isArray(v) ? v.map(swap) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)])) : v;
  for (const n of def.nodes) {
    if (!scope.has(n.id)) continue;
    const c = n.config as Record<string, any>;
    if (n.type === 'data.firebaseRead' && Array.isArray(c.where)) for (const w of c.where) if (w?.field === from) w.field = to;
    if (n.type === 'data.firebaseUpdate') {
      const data = parseData(c.data);
      if (data && from in data) {
        const next: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(data)) next[k === from ? to : k] = v;
        c.data = JSON.stringify(next);
      }
    }
    if (n.type === 'logic.filter' || n.type === 'logic.if' || n.type === 'logic.switch' || nodeIds.includes(n.id) || scope.has(n.id)) n.config = swap(n.config) as any;
  }
}

/**
 * Firestore's "not equal" (and "not in") leaves out records that don't have the field at all — so
 * "alertSent != sent" on a brand-new flag matches nothing and the workflow never sends. When the
 * chosen field isn't on every record, that check moves into a Filter step right after the read
 * (where a missing field counts as "not sent yet"), and the read takes the newest records first.
 */
function moveMissingFieldChecks(def: WorkflowDefinition, draft: DetailsDraft, answers: Record<string, string>) {
  for (const r of def.nodes.filter((n) => n.type === 'data.firebaseRead')) {
    const c = r.config as Record<string, any>;
    if (!Array.isArray(c.where) || !c.where.length) continue;
    const cred = r.credentialId ?? '';
    const sample = draft.samples[`${cred}|${c.collection}`];
    const moved = c.where.filter((w: any) => (w?.op === '!=' || w?.op === 'not-in') && !(sample?.always ?? []).includes(String(w.field)));
    if (!moved.length) continue;
    c.where = c.where.filter((w: any) => !moved.includes(w));
    const conditions: { left: string; operator: string; right?: string }[] = moved.map((w: any) => ({ left: `{{ $json.${w.field} }}`, operator: 'notEquals', right: String(w.value ?? '') }));
    // The "done" field is new, so on the first run every old record looks not-done. Only recent records are
    // taken (as far back as the schedule reaches), so turning it on doesn't email or update years of records.
    const createdField = (sample?.always ?? []).find((f) => /^(createdAt|created_at|created|bookedAt|bookingDate|dateCreated)$/i.test(f));
    if (createdField) conditions.push({ left: `{{ $json.${createdField} }}`, operator: 'withinLastDays', right: String(lookBackDays(def)) });
    const nextIds = def.connections.filter((x) => x.source === r.id).map((x) => x.target);
    const filter = nextIds.length === 1 ? def.nodes.find((n) => n.id === nextIds[0] && n.type === 'logic.filter') : undefined;
    if (filter) {
      const fc = filter.config as Record<string, any>;
      const have = Array.isArray(fc.conditions) ? fc.conditions : [];
      fc.conditions = [...have, ...conditions.filter((k: any) => !have.some((h: any) => h.left === k.left && h.operator === k.operator && h.right === k.right))];
      fc.combine = 'and';
    } else {
      const id = newId('n').slice(0, 12);
      const name = uniqueName(def, 'Skip records already done');
      def.nodes.push({ id, type: 'logic.filter', name, position: { x: r.position.x + 1, y: r.position.y }, config: { conditions, combine: 'and' } });
      for (const x of def.connections) if (x.source === r.id) x.source = id;
      def.connections.push({ id: `c_${id}`, source: r.id, sourceHandle: 'main', target: id, targetHandle: 'main' });
    }
    if (!c.where.length && !c.orderBy) {
      const dateField = (sample?.always ?? []).find((f) => /^(createdAt|created_at|created|bookedAt|bookingDate|updatedAt|updated_at)$/i.test(f));
      if (dateField) Object.assign(c, { orderBy: dateField, direction: 'desc' });
    }
    if (!Number(c.limit)) c.limit = 100;
  }
  void answers;
}

/** How many days back a run should look so nothing between two runs is missed: a day for daily (or more often), a week for weekly, a month for monthly. */
function lookBackDays(def: WorkflowDefinition): number {
  const t = def.nodes.find((n) => n.type === 'trigger.schedule');
  const cron = String((t?.config as any)?.cron ?? '').trim().split(/\s+/);
  if ((t?.config as any)?.mode === 'cron' && cron.length >= 5) {
    if (cron[2] !== '*' && !cron[2]!.startsWith('*/')) return 31;
    if (cron[4] !== '*') return 7;
  }
  return 1;
}

function uniqueName(def: WorkflowDefinition, name: string) {
  let n = name;
  for (let i = 2; def.nodes.some((x) => x.name === n); i++) n = `${name} ${i}`;
  return n;
}

/* ======================================================================= saving */

/** A short, true note on a finished draft: built only from the definition, never written by the AI. */
/** Says so on the note when the run only takes recent records (see moveMissingFieldChecks). */
function recentOnlyLine(def: WorkflowDefinition): string[] {
  for (const n of def.nodes) {
    const c = ((n.config as any)?.conditions ?? []).find((x: any) => x?.operator === 'withinLastDays');
    if (n.type === 'logic.filter' && c) {
      const days = Number(c.right);
      return [`Only records created ${days === 1 ? 'today or yesterday' : `in the last ${days} days`} are picked, so old records are left alone. Change it in "${n.name}".`, ''];
    }
  }
  return [];
}

/** Steps in the order they run (breadth-first from the steps nothing leads into); unconnected ones last. */
function inRunOrder(def: WorkflowDefinition): WorkflowNode[] {
  const into = new Set(def.connections.map((c) => c.target));
  const queue = def.nodes.filter((n) => !into.has(n.id));
  const seen = new Set<string>();
  const out: WorkflowNode[] = [];
  while (queue.length) {
    const n = queue.shift()!;
    if (seen.has(n.id)) continue;
    seen.add(n.id);
    out.push(n);
    for (const c of def.connections) if (c.source === n.id) {
      const next = def.nodes.find((x) => x.id === c.target);
      if (next && !seen.has(next.id)) queue.push(next);
    }
  }
  return [...out, ...def.nodes.filter((n) => !seen.has(n.id))];
}

export function doneNote(description: string, def: WorkflowDefinition, who: string): StickyNote {
  const lines = [
    'What this does',
    '',
    `Drafted by AI from: "${description.slice(0, 220)}"`,
    `Connections and fields chosen by ${who}.`,
    '',
    'Steps:',
    ...inRunOrder(def).map((n, i) => `${i + 1}. ${n.name}`),
    '',
    ...recentOnlyLine(def),
    'Ready to publish. Tip: use "Run once" first to see it work on real data.',
  ];
  return { id: 'ai-guide', text: lines.join('\n').slice(0, 5000), position: { x: -40, y: -300 }, width: 420, height: 240, color: 'yellow' };
}

/**
 * The AI places steps at x = 0, 1, 2… (an order, not pixels), which stacks them on the canvas.
 * Such drafts get a left-to-right layout: one column per step of the run, branches in rows below.
 * A definition someone already laid out (any real coordinates) is left as it is.
 */
export function layOut(def: WorkflowDefinition): WorkflowDefinition {
  if (def.nodes.some((n) => Math.abs(n.position?.x ?? 0) > 40 || Math.abs(n.position?.y ?? 0) > 40)) return def;
  const depth = new Map<string, number>();
  for (const n of inRunOrder(def)) {
    const before = def.connections.filter((c) => c.target === n.id).map((c) => depth.get(c.source));
    depth.set(n.id, before.some((d) => d !== undefined) ? Math.max(...before.filter((d): d is number => d !== undefined)) + 1 : 0);
  }
  const rows = new Map<number, number>();
  const nodes = inRunOrder(def).map((n) => {
    const col = depth.get(n.id) ?? 0;
    const row = rows.get(col) ?? 0;
    rows.set(col, row + 1);
    return { ...n, position: { x: col * 300, y: row * 170 } };
  });
  const order = new Map(def.nodes.map((n, i) => [n.id, i]));
  return { ...def, nodes: nodes.sort((a, b) => order.get(a.id)! - order.get(b.id)!) };
}

export async function saveDraftWorkflow(repos: Repositories, user: AppUser, department: string | null, name: string, description: string, definition: WorkflowDefinition): Promise<Workflow> {
  const now = nowIso();
  const wf: Workflow = {
    workflowId: newId('wf'),
    name: name.slice(0, 120),
    description: `Drafted by ${user.name} from: "${description.slice(0, 200)}" — review before publishing.`,
    folderId: null,
    ownerId: user.uid,
    department,
    status: 'inactive',
    tags: ['ai-drafted'],
    sharedWith: [],
    draftDefinition: layOut(definition),
    publishedVersion: null,
    publishedVersionId: null,
    eventTriggers: [],
    createdAt: now,
    updatedAt: now,
    publishedAt: null,
  };
  await repos.workflows.create(wf);
  return wf;
}

/** The workflow passes everything Publish checks, and nothing is left as a placeholder. */
export function readyProblems(def: WorkflowDefinition, registry: NodeRegistry): string[] {
  const out = validateWorkflow(def, registry).filter((i) => i.severity === 'error').map((i) => i.message);
  if (JSON.stringify(def).includes(MARK)) out.push('A value is still a placeholder');
  return out;
}

/** The person pressed "Build workflow" on a chat card: check the answers, then save the finished draft. */
export async function submitWorkflowDetails(
  d: { repos: Repositories; credentials: CredentialService; registry: NodeRegistry },
  user: AppUser,
  chatId: string,
  messageId: string,
  given: Record<string, unknown>,
): Promise<{ workflowId: string; editUrl: string; name: string }> {
  const chat = await d.repos.assistant.getChat(chatId);
  if (!chat || chat.ownerId !== user.uid) throw notFound('Chat not found');
  const msg = (await d.repos.assistant.listMessages(chatId, 300)).find((m) => m.messageId === messageId);
  const form = msg?.form;
  if (!msg || !form || !msg.formDraftJson) throw notFound('Nothing is waiting for details here');
  if (form.status !== 'open') throw conflict('This workflow was already built');
  const draft = JSON.parse(msg.formDraftJson) as DetailsDraft;

  const { definition, answers } = applyDetails(draft, form.questions, given);
  // Connections are checked again now: the person must still be able to use each chosen one.
  const visible = new Set((await d.credentials.listVisible(user)).map((c) => c.credentialId));
  for (const n of definition.nodes) if (n.credentialId && !visible.has(n.credentialId)) throw badRequest(`You can't use the connection chosen for “${n.name}” any more. Pick another.`);
  const problems = readyProblems(definition, d.registry);
  if (problems.length) throw badRequest(`It isn't ready to publish yet: ${problems.join('; ')}`);

  definition.settings = { ...(definition.settings ?? {}), stickyNotes: [doneNote(draft.description, definition, user.name)] };
  const wf = await saveDraftWorkflow(d.repos, user, draft.department, draft.name, draft.description, definition);
  const editUrl = `/workflows/${wf.workflowId}/edit`;
  const done: WorkflowDetailsForm = { ...form, status: 'done', workflowId: wf.workflowId, answers };
  const links = [...(msg.links ?? []).filter((l) => l.url !== editUrl), { label: `Open “${wf.name.slice(0, 60)}”`, url: editUrl }];
  await d.repos.assistant.updateMessage(chatId, messageId, { form: done, formDraftJson: null, links, updatedAt: nowIso() });
  return { workflowId: wf.workflowId, editUrl, name: wf.name };
}
