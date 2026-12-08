/**
 * Plain-language helpers for the workflow editor (Phase 3: easier editor).
 * Pure functions only, so they are easy to test:
 *  - the publish checklist (connections, last test, what changed, reminders)
 *  - Everyday / Advanced step settings
 *  - insert buttons for data from earlier steps
 */
import type { CredentialProvider } from './credentials.js';
import { PROVIDER_LABELS } from './credentials.js';
import type { DefinitionDiff } from './diff.js';
import type { FieldDescriptor, NodeDescriptor, ValidationIssue } from './nodes.js';

/* ================================================================== connections */

export interface ConnectionChoice {
  credentialId: string;
  name: string;
  provider: string;
  status: 'connected' | 'error' | 'pending' | 'disabled';
  /** e.g. the Gmail address or Firebase project, to tell connections apart. */
  detail?: string;
}

export interface ConnectionGroup {
  provider: string;
  /** "Google account (Gmail)" */
  label: string;
  /** Steps of this kind that run (switched-off steps are left out). */
  total: number;
  /** Steps with no connection chosen. */
  missing: { nodeId: string; name: string }[];
  /** Steps whose connection is signed out / broken. */
  signedOut: { nodeId: string; name: string; connection: string }[];
  /** Steps whose connection the user cannot see (shared by someone else). They still run. */
  unknown: { nodeId: string; name: string }[];
  /** Connections that could fill every missing step at once (only ones that work). */
  fillWith: ConnectionChoice[];
}

type StepLike = { id: string; name: string; type: string; credentialId?: string | null; disabled?: boolean };

/** Groups the steps that need a connection by kind, and lists what is missing or signed out. */
export function connectionGroups(
  nodes: StepLike[],
  descriptorOf: (type: string) => Pick<NodeDescriptor, 'credentialProvider'> | undefined,
  connections: ConnectionChoice[],
): ConnectionGroup[] {
  const byId = new Map(connections.map((c) => [c.credentialId, c]));
  const groups = new Map<string, ConnectionGroup>();
  for (const n of nodes) {
    if (n.disabled) continue;
    const provider = descriptorOf(n.type)?.credentialProvider;
    if (!provider) continue;
    let g = groups.get(provider);
    if (!g) {
      g = {
        provider,
        label: PROVIDER_LABELS[provider as CredentialProvider] ?? 'Connection',
        total: 0,
        missing: [],
        signedOut: [],
        unknown: [],
        fillWith: connections.filter((c) => c.provider === provider && c.status !== 'error' && c.status !== 'disabled'),
      };
      groups.set(provider, g);
    }
    g.total++;
    const id = n.credentialId?.trim();
    if (!id) g.missing.push({ nodeId: n.id, name: n.name });
    else if (!byId.has(id)) g.unknown.push({ nodeId: n.id, name: n.name });
    else if (byId.get(id)!.status === 'error' || byId.get(id)!.status === 'disabled') g.signedOut.push({ nodeId: n.id, name: n.name, connection: byId.get(id)!.name });
  }
  return [...groups.values()];
}

/** "email step" / "Firebase step": what one step of this kind is called in a sentence. */
export function stepNoun(provider: string, count: number): string {
  const one = provider === 'google_oauth' ? 'email step' : provider === 'firebase_service_account' ? 'Firebase step' : provider === 'ai_provider' ? 'AI step' : 'step';
  return count === 1 ? one : `${one}s`;
}

/** Button text: Use “Support inbox” for all 3 email steps. */
export function fillAllLabel(connectionName: string, provider: string, count: number): string {
  return count === 1 ? `Use “${connectionName}” for this ${stepNoun(provider, 1)}` : `Use “${connectionName}” for all ${count} ${stepNoun(provider, count)}`;
}

/** Sets the connection on the given steps (returns new node objects; others are unchanged). */
export function fillConnection<T extends { id: string; credentialId?: string | null }>(nodes: T[], nodeIds: string[], credentialId: string): T[] {
  const ids = new Set(nodeIds);
  return nodes.map((n) => (ids.has(n.id) ? { ...n, credentialId } : n));
}

/* ================================================================== last test */

export type TestState = 'ok' | 'none' | 'failed' | 'stale' | 'running';

export interface LastTest {
  executionId: string;
  status: string;
  createdAt: string;
  startedAt?: string | null;
}

/** Was the draft tested since its last save? */
export function testStatus(last: LastTest | null, draftSavedAt: string | null): { state: TestState; text: string } {
  if (!last) return { state: 'none', text: 'Not tested yet. Run a safe test first.' };
  const started = last.startedAt ?? last.createdAt;
  if (draftSavedAt && started < draftSavedAt) return { state: 'stale', text: 'Not tested since your last change.' };
  if (['pending', 'queued', 'running', 'waiting'].includes(last.status)) return { state: 'running', text: 'A test is still running.' };
  if (last.status === 'success') return { state: 'ok', text: 'The last test worked.' };
  if (last.status === 'cancelled') return { state: 'failed', text: 'The last test was stopped before it finished.' };
  return { state: 'failed', text: 'The last test failed. Open it to see why.' };
}

/* ================================================================== what changed */

/** A few sentences about what changed since the live version. */
export function summarizeChanges(d: DefinitionDiff, isFirst = false, max = 4): string[] {
  if (isFirst) return ['This is the first version. Nothing is live yet.'];
  if (d.same) return ['Nothing that changes how it runs.'];
  const list = (names: string[]) => {
    const shown = names.slice(0, max).map((n) => `“${n}”`);
    const more = names.length - shown.length;
    if (more > 0) return `${shown.join(', ')} and ${more} more`;
    return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}` : shown[0]!;
  };
  const out: string[] = [];
  if (d.added.length) out.push(`Added ${d.added.length === 1 ? 'a step' : `${d.added.length} steps`}: ${list(d.added.map((n) => n.name))}.`);
  if (d.removed.length) out.push(`Removed ${d.removed.length === 1 ? 'a step' : `${d.removed.length} steps`}: ${list(d.removed.map((n) => n.name))}.`);
  if (d.changed.length) out.push(`Changed ${d.changed.length === 1 ? 'a step' : `${d.changed.length} steps`}: ${list(d.changed.map((n) => n.name))}.`);
  const links = d.links.added.length + d.links.removed.length;
  if (links) out.push(`${links} ${links === 1 ? 'line between steps was' : 'lines between steps were'} added or removed.`);
  return out;
}

/* ================================================================== reminders */

/** Cleans the reminder list typed in Workflow settings (one per line, no empties, max 10). */
export function cleanReminders(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split('\n') : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of list) {
    const t = String(r ?? '').trim().slice(0, 300);
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
    if (out.length >= 10) break;
  }
  return out;
}

/* ================================================================== the decision */

export interface PublishReadiness {
  /** False when something must be fixed first. */
  canPublish: boolean;
  /** Must be fixed: errors and unticked reminders. */
  blockers: string[];
  /** Can be accepted with the confirm box. */
  warnings: string[];
}

export function publishReadiness(input: {
  issues: Pick<ValidationIssue, 'severity'>[];
  reminders: string[];
  ticked: boolean[];
  connections: ConnectionGroup[];
  test: { state: TestState };
}): PublishReadiness {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const errors = input.issues.filter((i) => i.severity === 'error').length;
  if (errors) blockers.push(errors === 1 ? 'Fix 1 problem first.' : `Fix ${errors} problems first.`);
  const open = input.reminders.filter((_, i) => !input.ticked[i]).length;
  if (open) blockers.push(open === 1 ? 'Tick the reminder.' : `Tick all ${open} reminders.`);
  const missing = input.connections.reduce((a, g) => a + g.missing.length, 0);
  const signedOut = input.connections.reduce((a, g) => a + g.signedOut.length, 0);
  if (missing) warnings.push(missing === 1 ? '1 step has no connection.' : `${missing} steps have no connection.`);
  if (signedOut) warnings.push(signedOut === 1 ? '1 step uses a connection that is signed out.' : `${signedOut} steps use a connection that is signed out.`);
  if (input.test.state !== 'ok') warnings.push(input.test.state === 'none' ? 'It has not been tested.' : input.test.state === 'stale' ? 'It was not tested since your last change.' : input.test.state === 'running' ? 'A test is still running.' : 'The last test did not work.');
  return { canPublish: !blockers.length, blockers, warnings };
}

/* ================================================================== Everyday / Advanced */

const isEmpty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);

/** True when a saved value is different from the field's default (empty counts as default). */
export function differsFromDefault(field: Pick<FieldDescriptor, 'default'>, value: unknown): boolean {
  if (isEmpty(value)) return false;
  if (field.default === undefined) return true;
  return JSON.stringify(value) !== JSON.stringify(field.default);
}

/** Splits a step's fields into Everyday and Advanced, and counts changed advanced fields that are hidden. */
export function splitFields<F extends Pick<FieldDescriptor, 'key' | 'advanced' | 'default'>>(fields: F[], config: Record<string, unknown>, showAdvanced: boolean) {
  const everyday = fields.filter((f) => !f.advanced);
  const advanced = fields.filter((f) => f.advanced);
  const changedHidden = showAdvanced ? [] : advanced.filter((f) => differsFromDefault(f, config[f.key]));
  return { shown: showAdvanced ? fields : everyday, hiddenCount: showAdvanced ? 0 : advanced.length, changedHidden };
}

/* ================================================================== insert data */

const ACRONYMS: Record<string, string> = { id: 'ID', url: 'URL', pms: 'PMS', tms: 'TMS', ic: 'IC', api: 'API', html: 'HTML' };

/** guestName → “Guest name”, check_in_date → “Check in date”, unitID → “Unit ID”. */
export function friendlyFieldName(key: string): string {
  const words = key
    .replace(/[_\-.]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
  if (!words.length) return key;
  return words
    .map((w, i) => ACRONYMS[w] ?? (i === 0 ? w[0]!.toUpperCase() + w.slice(1) : w))
    .join(' ');
}

export interface DataChip {
  key: string;
  label: string;
  /** What gets inserted, e.g. {{ $json.guestName }}. */
  insert: string;
  /** Short example value from the last run. */
  example: string;
}

const SAFE_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** The fields a step can use from the item it receives, as insert buttons (simple values first). */
export function dataChips(item: Record<string, unknown> | null | undefined, max = 40): DataChip[] {
  if (!item || typeof item !== 'object') return [];
  const out: DataChip[] = [];
  for (const [k, v] of Object.entries(item)) {
    if (k.startsWith('_')) continue;
    if (v !== null && typeof v === 'object') continue;
    const path = SAFE_KEY.test(k) ? `$json.${k}` : `$json[${JSON.stringify(k)}]`;
    const s = v === null || v === undefined ? '' : String(v);
    out.push({ key: k, label: friendlyFieldName(k), insert: `{{ ${path} }}`, example: s.length > 40 ? `${s.slice(0, 40)}…` : s });
    if (out.length >= max) break;
  }
  return out;
}

/** Inserts text at the cursor (or replaces the selection); returns the new value and where the cursor goes. */
export function insertAt(value: string, text: string, start?: number | null, end?: number | null): { value: string; cursor: number } {
  const s = start ?? value.length;
  const e = end ?? s;
  const next = value.slice(0, s) + text + value.slice(e);
  return { value: next, cursor: s + text.length };
}

export type TemplatePart = { kind: 'text'; text: string } | { kind: 'data'; label: string; raw: string } | { kind: 'formula'; raw: string };

/**
 * Splits “Hi {{ $json.guestName }}, …” into text and readable data labels.
 * Simple references ($json.x, $('Step').item.json.x) become a label; anything else stays a formula.
 */
export function readableTemplate(text: string): { parts: TemplatePart[]; simple: boolean } {
  const parts: TemplatePart[] = [];
  let simple = true;
  const re = /\{\{([\s\S]*?)\}\}/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push({ kind: 'text', text: text.slice(last, m.index) });
    const inner = m[1]!.trim();
    const own = /^\$json\.([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(inner) ?? /^\$json\[["']([^"']+)["']\]$/.exec(inner);
    const other = /^\$\(\s*'((?:[^'\\]|\\.)+)'\s*\)\.item\.json\.([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(inner);
    if (own) parts.push({ kind: 'data', label: friendlyFieldName(own[1]!), raw: m[0] });
    else if (other) parts.push({ kind: 'data', label: `${friendlyFieldName(other[2]!)} (from ${other[1]!.replace(/\\'/g, "'")})`, raw: m[0] });
    else {
      parts.push({ kind: 'formula', raw: m[0] });
      simple = false;
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ kind: 'text', text: text.slice(last) });
  return { parts, simple };
}

/* ================================================================== next run */

/** “Version 5 will replace version 4 from that run.” */
export function replaceSentence(liveVersion: number | null): string {
  if (!liveVersion) return 'This will be version 1.';
  return `Version ${liveVersion + 1} will replace version ${liveVersion} from that run.`;
}
