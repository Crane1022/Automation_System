import { z } from 'zod';
import { TIMEZONE_OPTIONS, type Item } from '@widebed/shared';
import { defineNode, NodeError } from '../types.js';
import { DateValueError, difference, readDate, TIME_UNITS, ZonedDate } from './zoned-date.js';

/* Steps that change data without code: Edit Fields, Sort, Remove duplicates, Date & Time. */

const keyValue = z.array(z.object({ key: z.string(), value: z.unknown() })).default([]);

/** Reads "guest.name" or "rooms[0].name" from an object. */
export function getPath(obj: unknown, path: string): unknown {
  const parts = path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let cur: unknown = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Sets "guest.name" in an object, making the in-between objects. Returns false for unsafe names. */
export function setPath(obj: Record<string, unknown>, path: string, value: unknown): boolean {
  const parts = path.split('.').map((p) => p.trim()).filter(Boolean);
  if (!parts.length || parts.some((p) => UNSAFE_KEYS.has(p))) return false;
  let cur: Record<string, unknown> = obj;
  for (const p of parts.slice(0, -1)) {
    const next = cur[p];
    if (!next || typeof next !== 'object' || Array.isArray(next)) cur[p] = {};
    else cur[p] = { ...(next as Record<string, unknown>) };
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]!] = value;
  return true;
}

function deletePath(obj: Record<string, unknown>, path: string) {
  const parts = path.split('.').map((p) => p.trim()).filter(Boolean);
  let cur: unknown = obj;
  for (const p of parts.slice(0, -1)) {
    if (!cur || typeof cur !== 'object') return;
    const next = (cur as Record<string, unknown>)[p];
    if (!next || typeof next !== 'object') return;
    (cur as Record<string, unknown>)[p] = Array.isArray(next) ? [...next] : { ...(next as Record<string, unknown>) };
    cur = (cur as Record<string, unknown>)[p];
  }
  if (cur && typeof cur === 'object') delete (cur as Record<string, unknown>)[parts[parts.length - 1]!];
}

const fieldList = (s: string | undefined) => (s ?? '').split(/[,\n]/).map((x) => x.trim()).filter(Boolean);

/** A field name ("checkInDate", "guest.name") or a {{ formula }}. */
function valueOf(ctx: { resolve: <T>(v: T, item?: Item, i?: number) => T }, spec: string, item: Item, i: number): unknown {
  return spec.includes('{{') ? ctx.resolve(spec, item, i) : getPath(item.json, spec.trim());
}

/* ---------------------------------------------------------------- Edit Fields */

export const editFieldsNode = defineNode({
  descriptor: {
    type: 'data.editFields',
    version: 1,
    displayName: 'Edit Fields',
    description: 'Add, change, rename or remove fields — no code needed.',
    category: 'data',
    icon: 'pencil-line',
    isTrigger: false,
    inputs: [{ id: 'main' }],
    outputs: [{ id: 'main' }],
    itemByItem: true,
    fields: [
      {
        key: 'fields',
        label: 'Fields to set',
        type: 'keyValue',
        expressions: true,
        default: [{ key: '', value: '' }],
        keyPlaceholder: 'Name, e.g. guestName',
        valuePlaceholder: 'Value, e.g. {{ $json.name.trim() }}',
        help: 'One line per field. Use a dot for a field inside another one (guest.phone). A value that is only one {{ formula }} keeps its type (number, list…).',
      },
      { key: 'keepOthers', label: 'Keep the other fields too', type: 'boolean', default: true, help: 'Off: the item has only the fields listed above.' },
      { key: 'rename', label: 'Rename fields (optional)', type: 'keyValue', default: [], keyPlaceholder: 'Old name', valuePlaceholder: 'New name', showIf: { key: 'keepOthers', equals: [true] } },
      { key: 'remove', label: 'Remove fields (optional)', type: 'string', placeholder: 'password, internalNotes', help: 'Field names separated by commas.', showIf: { key: 'keepOthers', equals: [true] } },
    ],
    inputSchema: { description: 'Any items.' },
    outputSchema: { description: 'The same items with the fields changed.', example: [{ json: { guestName: 'Aisyah', phone: '60123456789', checkIn: '2026-12-01' } }] },
    retryable: true,
    available: true,
    docs: [
      '### Edit Fields',
      'Tidies data for the next steps, like n8n’s **Edit Fields (Set)**.',
      '',
      '- **Fields to set** — name on the left, value on the right. Values can use formulas: `{{ $json.name.trim() }}`, `{{ $json.phone.replace("+", "") }}`.',
      '- **Keep the other fields too** — off gives a clean item with only these fields.',
      '- **Rename** and **Remove** work on the item as it arrives; the new fields are set after that.',
    ].join('\n'),
  },
  configSchema: z.object({
    fields: keyValue,
    keepOthers: z.boolean().default(true),
    rename: keyValue,
    remove: z.string().optional(),
  }),
  async execute(ctx) {
    const out: Item[] = ctx.items.map((item, i) => {
      let json: Record<string, unknown> = ctx.config.keepOthers ? structuredClone(item.json) : {};
      if (ctx.config.keepOthers) {
        for (const r of ctx.config.rename) {
          const from = r.key.trim();
          const to = String(r.value ?? '').trim();
          if (!from || !to || from === to) continue;
          const v = getPath(json, from);
          if (v === undefined) continue;
          deletePath(json, from);
          if (!setPath(json, to, v)) throw new NodeError(`“${to}” can’t be used as a field name`, { code: 'BAD_FIELD' });
        }
        for (const f of fieldList(ctx.config.remove)) deletePath(json, f);
      }
      for (const f of ctx.config.fields) {
        const name = f.key.trim();
        if (!name) continue;
        const value = ctx.resolve(f.value, item, i);
        if (!setPath(json, name, value)) throw new NodeError(`“${name}” can’t be used as a field name`, { code: 'BAD_FIELD' });
      }
      return { json };
    });
    return { outputs: { main: out } };
  },
});

/* ---------------------------------------------------------------- Sort */

type SortKind = 'auto' | 'text' | 'number' | 'date';

function sortKey(v: unknown, kind: SortKind, zone: string): { t: number; v: number | string } | null {
  if (v === null || v === undefined || v === '') return null;
  if (kind === 'number' || (kind === 'auto' && (typeof v === 'number' || (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()))))) {
    const n = Number(v);
    return Number.isFinite(n) ? { t: 0, v: n } : kind === 'number' ? null : { t: 2, v: String(v) };
  }
  if (kind === 'date' || (kind === 'auto' && typeof v === 'string' && /^\d{4}-\d{2}-\d{2}|^\d{1,2}[/.-]\d{1,2}[/.-]\d{4}$/.test(v.trim())) || (kind === 'auto' && typeof v === 'object')) {
    try {
      const d = readDate(v, zone);
      if (d) return { t: 1, v: d.ms };
    } catch {
      if (kind === 'date') return null;
    }
  }
  return { t: 2, v: typeof v === 'object' ? JSON.stringify(v) : String(v) };
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export const sortNode = defineNode({
  descriptor: {
    type: 'logic.sort',
    version: 1,
    displayName: 'Sort',
    description: 'Put items in order, e.g. by check-in date or by name.',
    category: 'logic',
    icon: 'arrow-down-wide-narrow',
    isTrigger: false,
    inputs: [{ id: 'main' }],
    outputs: [{ id: 'main' }],
    fields: [
      { key: 'field', label: 'Sort by', type: 'string', required: true, expressions: true, placeholder: 'checkInDate', help: 'A field name (checkInDate, guest.name) or a formula like {{ $json.name.toLowerCase() }}.' },
      {
        key: 'order',
        label: 'Order',
        type: 'select',
        default: 'asc',
        options: [
          { label: 'A → Z · smallest first · oldest first', value: 'asc' },
          { label: 'Z → A · biggest first · newest first', value: 'desc' },
        ],
      },
      {
        key: 'kind',
        label: 'Compare as',
        type: 'select',
        default: 'auto',
        options: [
          { label: 'Work it out (numbers, dates, text)', value: 'auto' },
          { label: 'Text', value: 'text' },
          { label: 'Numbers', value: 'number' },
          { label: 'Dates', value: 'date' },
        ],
      },
      { key: 'thenBy', label: 'Then by (optional)', type: 'string', expressions: true, placeholder: 'guestName', help: 'Used when two items have the same value above.' },
      {
        key: 'thenOrder',
        label: 'Then order',
        type: 'select',
        default: 'asc',
        options: [
          { label: 'A → Z · smallest first · oldest first', value: 'asc' },
          { label: 'Z → A · biggest first · newest first', value: 'desc' },
        ],
      },
    ],
    inputSchema: { description: 'Any items.' },
    outputSchema: { description: 'The same items in the new order. Items with an empty value go last.' },
    retryable: false,
    available: true,
    docs: [
      '### Sort',
      'Puts items in order. Dates like `2026-12-01` and `01/12/2026` (day first) are compared as dates, numbers as numbers, and text ignores upper/lower case (`Room 2` comes before `Room 10`).',
      'Items whose value is empty always go **last**.',
    ].join('\n'),
  },
  configSchema: z.object({
    field: z.string().trim().min(1, 'Choose what to sort by'),
    order: z.enum(['asc', 'desc']).default('asc'),
    kind: z.enum(['auto', 'text', 'number', 'date']).default('auto'),
    thenBy: z.string().optional(),
    thenOrder: z.enum(['asc', 'desc']).default('asc'),
  }),
  async execute(ctx) {
    const zone = 'Asia/Kuala_Lumpur';
    const { field, order, kind, thenBy, thenOrder } = ctx.config;
    const rows = ctx.items.map((item, i) => ({
      item,
      i,
      a: sortKey(valueOf(ctx, field, item, i), kind, zone),
      b: thenBy?.trim() ? sortKey(valueOf(ctx, thenBy, item, i), 'auto', zone) : null,
    }));
    const cmp = (x: ReturnType<typeof sortKey>, y: ReturnType<typeof sortKey>, dir: 'asc' | 'desc') => {
      if (!x && !y) return 0;
      if (!x) return 1; // empty last, whatever the order
      if (!y) return -1;
      const r = x.t !== y.t ? x.t - y.t : typeof x.v === 'number' && typeof y.v === 'number' ? x.v - y.v : collator.compare(String(x.v), String(y.v));
      return dir === 'asc' ? r : -r;
    };
    rows.sort((p, q) => cmp(p.a, q.a, order) || cmp(p.b, q.b, thenOrder) || p.i - q.i);
    return { outputs: { main: rows.map((r) => r.item) } };
  },
});

/* ---------------------------------------------------------------- Remove duplicates */

function dedupeKey(v: unknown, ignoreCase: boolean): string {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v).trim();
  if (ignoreCase) s = s.toLowerCase();
  return s;
}

export const removeDuplicatesNode = defineNode({
  descriptor: {
    type: 'logic.removeDuplicates',
    version: 1,
    displayName: 'Remove Duplicates',
    description: 'Keep one item per phone, email or booking — drop the repeats.',
    category: 'logic',
    icon: 'copy-minus',
    isTrigger: false,
    inputs: [{ id: 'main' }],
    outputs: [
      { id: 'main', label: 'Kept' },
      { id: 'duplicates', label: 'Duplicates' },
    ],
    fields: [
      {
        key: 'compare',
        label: 'Items are the same when',
        type: 'select',
        default: 'fields',
        options: [
          { label: 'These fields are the same', value: 'fields' },
          { label: 'Every field is the same', value: 'all' },
        ],
      },
      { key: 'fields', label: 'Fields', type: 'string', placeholder: 'phoneKey, email', help: 'Field names separated by commas. All of them must match.', showIf: { key: 'compare', equals: ['fields'] } },
      {
        key: 'keep',
        label: 'Keep',
        type: 'select',
        default: 'first',
        options: [
          { label: 'The first one', value: 'first' },
          { label: 'The last one', value: 'last' },
        ],
      },
      { key: 'ignoreCase', label: 'Ignore upper/lower case and spaces around', type: 'boolean', default: true },
      { key: 'skipEmpty', label: 'Never treat empty values as duplicates', type: 'boolean', default: true, help: 'On: two items that both have no email are both kept.' },
    ],
    inputSchema: { description: 'Any items.' },
    outputSchema: { description: '“Kept”: one item per value, in the original order. “Duplicates”: the ones that were dropped.' },
    retryable: false,
    available: true,
    docs: [
      '### Remove Duplicates',
      'Stops the same guest getting the same message twice when they appear in several rows.',
      'Example: compare **phoneKey** to send one WhatsApp per phone number.',
      'Connect the **Duplicates** output if you want to see or log the ones that were dropped.',
    ].join('\n'),
  },
  configSchema: z
    .object({
      compare: z.enum(['fields', 'all']).default('fields'),
      fields: z.string().optional(),
      keep: z.enum(['first', 'last']).default('first'),
      ignoreCase: z.boolean().default(true),
      skipEmpty: z.boolean().default(true),
    })
    .refine((c) => c.compare === 'all' || fieldList(c.fields).length > 0, { message: 'Name at least one field to compare', path: ['fields'] }),
  async execute(ctx) {
    const { compare, keep, ignoreCase, skipEmpty } = ctx.config;
    const names = fieldList(ctx.config.fields);
    const keyFor = (item: Item): string | null => {
      if (compare === 'all') return dedupeKey(item.json, false);
      const parts = names.map((n) => dedupeKey(getPath(item.json, n), ignoreCase));
      if (skipEmpty && parts.every((p) => p === '')) return null;
      return JSON.stringify(parts);
    };
    const order = keep === 'last' ? [...ctx.items].reverse() : ctx.items;
    const seen = new Set<string>();
    const kept = new Set<Item>();
    const duplicates: Item[] = [];
    for (const item of order) {
      const k = keyFor(item);
      if (k === null || !seen.has(k)) {
        if (k !== null) seen.add(k);
        kept.add(item);
      } else duplicates.push(item);
    }
    return { outputs: { main: ctx.items.filter((i) => kept.has(i)), duplicates: keep === 'last' ? duplicates.reverse() : duplicates } };
  },
});

/* ---------------------------------------------------------------- Date & Time */

export const DATE_FORMATS = [
  { label: '2026-12-01 (yyyy-MM-dd)', value: 'yyyy-MM-dd' },
  { label: '01/12/2026 (dd/MM/yyyy)', value: 'dd/MM/yyyy' },
  { label: '1 Dec 2026', value: 'd MMM yyyy' },
  { label: 'Tuesday, 1 December 2026', value: 'EEEE, d MMMM yyyy' },
  { label: '2:30 PM', value: 'h:mm a' },
  { label: '1 Dec 2026, 2:30 PM', value: 'd MMM yyyy, h:mm a' },
  { label: '2026-12-01 14:30', value: 'yyyy-MM-dd HH:mm' },
  { label: 'Full ISO time (2026-12-01T06:30:00.000Z)', value: 'ISO' },
  { label: 'My own format…', value: 'custom' },
];

const unitOptions = TIME_UNITS.map((u) => ({ label: u[0]!.toUpperCase() + u.slice(1), value: u }));

export const dateTimeNode = defineNode({
  descriptor: {
    type: 'data.dateTime',
    version: 1,
    displayName: 'Date & Time',
    description: 'Add or take away days, change how a date looks, or count the days between two dates.',
    category: 'data',
    icon: 'calendar-clock',
    isTrigger: false,
    inputs: [{ id: 'main' }],
    outputs: [{ id: 'main' }],
    itemByItem: true,
    fields: [
      {
        key: 'action',
        label: 'What to do',
        type: 'select',
        default: 'add',
        options: [
          { label: 'Add or take away time', value: 'add' },
          { label: 'Change how a date looks', value: 'format' },
          { label: 'Time between two dates', value: 'between' },
          { label: 'The date and time now', value: 'now' },
        ],
      },
      { key: 'date', label: 'Date', type: 'string', expressions: true, placeholder: '{{ $json.checkInDate }}', help: 'e.g. 2026-12-01, 01/12/2026, 2026-12-01 14:00, or a Firebase timestamp.', showIf: { key: 'action', equals: ['add', 'format', 'between'] } },
      {
        key: 'direction',
        label: 'Add or take away',
        type: 'select',
        default: 'subtract',
        options: [
          { label: 'Take away (earlier)', value: 'subtract' },
          { label: 'Add (later)', value: 'add' },
        ],
        showIf: { key: 'action', equals: ['add'] },
      },
      { key: 'amount', label: 'How many', type: 'string', expressions: true, default: '1', placeholder: '1', showIf: { key: 'action', equals: ['add'] } },
      { key: 'unit', label: 'Of', type: 'select', default: 'days', options: unitOptions, showIf: { key: 'action', equals: ['add', 'between'] } },
      { key: 'date2', label: 'Until date', type: 'string', expressions: true, placeholder: '{{ $json.checkOutDate }} — empty = now', help: 'The answer is “Until date” minus “Date”: negative when it is earlier.', showIf: { key: 'action', equals: ['between'] } },
      { key: 'format', label: 'Show the result as', type: 'select', default: 'yyyy-MM-dd', options: DATE_FORMATS, showIf: { key: 'action', equals: ['add', 'format', 'now'] } },
      { key: 'customFormat', label: 'Own format', type: 'string', placeholder: "d MMM yyyy 'at' h:mm a", help: 'yyyy year · MM / MMM / MMMM month · dd / d day · EEEE weekday · HH / h hour · mm minutes · a AM/PM. Text in quotes stays as it is.', showIf: { key: 'format', equals: ['custom'] } },
      { key: 'saveAs', label: 'Save the result as field', type: 'string', default: 'date', placeholder: 'reminderDate' },
      { key: 'timezone', label: 'Time zone', type: 'timezone', default: 'Asia/Kuala_Lumpur', options: TIMEZONE_OPTIONS },
      { key: 'ifEmpty', label: 'If the date is empty', type: 'select', default: 'empty', options: [{ label: 'Leave the result empty', value: 'empty' }, { label: 'Fail the step', value: 'fail' }], showIf: { key: 'action', equals: ['add', 'format', 'between'] } },
    ],
    inputSchema: { description: 'Any items.' },
    outputSchema: { description: 'The same items plus the result field.', example: [{ json: { checkInDate: '2026-12-01', date: '2026-11-30' } }] },
    retryable: true,
    available: true,
    docs: [
      '### Date & Time',
      'Dates without a time count as midnight in the chosen time zone (Malaysia by default). Day-first dates like `01/12/2026` are read as 1 December.',
      '',
      '- **Add or take away** — e.g. the day before check-in: *Take away 1 day* from `{{ $json.checkInDate }}`.',
      '- **Change how a date looks** — e.g. `1 Dec 2026` for emails.',
      '- **Time between** — e.g. nights stayed: days from check-in until check-out. Days are counted as calendar days in the time zone.',
    ].join('\n'),
  },
  configSchema: z
    .object({
      action: z.enum(['add', 'format', 'between', 'now']).default('add'),
      date: z.unknown().optional(),
      direction: z.enum(['add', 'subtract']).default('subtract'),
      amount: z.unknown().default('1'),
      unit: z.enum(TIME_UNITS).default('days'),
      date2: z.unknown().optional(),
      format: z.string().default('yyyy-MM-dd'),
      customFormat: z.string().optional(),
      saveAs: z.string().trim().min(1, 'Name the field for the result').default('date'),
      timezone: z.string().min(1).default('Asia/Kuala_Lumpur'),
      ifEmpty: z.enum(['empty', 'fail']).default('empty'),
    })
    .refine((c) => c.format !== 'custom' || !!c.customFormat?.trim(), { message: 'Type your own format', path: ['customFormat'] }),
  async execute(ctx) {
    const zone = ctx.config.timezone;
    try {
      new Intl.DateTimeFormat('en', { timeZone: zone });
    } catch {
      throw new NodeError(`Unknown time zone “${zone}”`, { code: 'BAD_TIMEZONE' });
    }
    const out = ctx.items.map((item, i) => {
      const c = ctx.resolve(ctx.config, item, i);
      const fmt = c.format === 'custom' ? String(c.customFormat ?? '') : c.format;
      let result: unknown;
      try {
        if (c.action === 'now') {
          result = new ZonedDate(Date.now(), zone).format(fmt);
        } else {
          const d = readDate(c.date, zone);
          if (!d) {
            if (c.ifEmpty === 'fail') throw new NodeError('The date is empty for this item', { code: 'EMPTY_DATE' });
            result = c.action === 'between' ? null : '';
          } else if (c.action === 'format') {
            result = d.format(fmt);
          } else if (c.action === 'add') {
            const n = Number(String(c.amount ?? '').trim());
            if (!Number.isFinite(n)) throw new NodeError(`“How many” must be a number (got “${String(c.amount)}”)`, { code: 'BAD_AMOUNT' });
            result = d.plus(c.direction === 'subtract' ? -n : n, c.unit).format(fmt);
          } else {
            const d2 = readDate(c.date2, zone) ?? new ZonedDate(Date.now(), zone);
            result = difference(d, d2, c.unit);
          }
        }
      } catch (err) {
        if (err instanceof DateValueError) throw new NodeError(err.message, { code: 'BAD_DATE' });
        throw err;
      }
      const json = { ...item.json };
      if (!setPath(json, c.saveAs, result)) throw new NodeError(`“${c.saveAs}” can’t be used as a field name`, { code: 'BAD_FIELD' });
      return { json };
    });
    return { outputs: { main: out } };
  },
});

/* ---------------------------------------------------------------- Group and Sum */

/** "RM 1,234.50" → 1234.5; empty or not a number → null. */
export function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean' || v === null || v === undefined) return null;
  const s = String(v).replace(/(rm|myr|usd|\$|,|\s)/gi, '');
  if (!/^-?\d*\.?\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export const TOTAL_KINDS = [
  { label: 'Count items', value: 'count' },
  { label: 'Sum', value: 'sum' },
  { label: 'Average', value: 'average' },
  { label: 'Smallest', value: 'min' },
  { label: 'Biggest', value: 'max' },
  { label: 'Count different values', value: 'countUnique' },
  { label: 'List of the values', value: 'list' },
  { label: 'Values joined as text', value: 'join' },
  { label: 'First value', value: 'first' },
];

export const groupSumNode = defineNode({
  descriptor: {
    type: 'logic.groupSum',
    version: 1,
    displayName: 'Group and Sum',
    description: 'Totals per unit, owner or month: count, sum, average, smallest, biggest…',
    category: 'logic',
    icon: 'sigma',
    isTrigger: false,
    inputs: [{ id: 'main' }],
    outputs: [{ id: 'main' }],
    fields: [
      { key: 'groupBy', label: 'Group by (optional)', type: 'string', placeholder: 'unitName, month', help: 'Field names separated by commas. Empty: one total for all items.' },
      {
        key: 'totals',
        label: 'Totals',
        type: 'list',
        default: [{ kind: 'count', field: '', as: 'count' }, { kind: 'sum', field: 'amount', as: 'totalAmount' }],
        addLabel: 'Add a total',
        itemFields: [
          { key: 'kind', label: 'Work out', type: 'select', default: 'sum', options: TOTAL_KINDS },
          { key: 'field', label: 'Of field', type: 'string', placeholder: 'amount (not needed for Count items)' },
          { key: 'as', label: 'Save as', type: 'string', placeholder: 'totalAmount' },
        ],
      },
      { key: 'decimals', label: 'Round to decimals', type: 'number', default: 2, help: 'For sum, average, smallest and biggest. Empty or -1 = no rounding.' },
    ],
    inputSchema: { description: 'Any items, e.g. one per booking or payment.' },
    outputSchema: { description: 'One item per group: the group fields plus the totals.', example: [{ json: { unitName: 'B-12-03', count: 4, totalAmount: 1880 } }] },
    retryable: false,
    available: true,
    docs: [
      '### Group and Sum',
      'Like a pivot table. Example — income per unit: **Group by** `unitName`, total **Sum** of `amount` saved as `income`.',
      '',
      'Numbers written as text work too (`"RM 1,234.50"`). Values that are not numbers are left out of sum / average / smallest / biggest.',
      'Groups keep the order in which they first appear.',
    ].join('\n'),
  },
  configSchema: z.object({
    groupBy: z.string().optional(),
    totals: z
      .array(z.object({ kind: z.enum(['count', 'sum', 'average', 'min', 'max', 'countUnique', 'list', 'join', 'first']).default('sum'), field: z.string().default(''), as: z.string().default('') }))
      .min(1, 'Add at least one total')
      .max(30),
    decimals: z.coerce.number().int().min(-1).max(10).default(2),
  }),
  async execute(ctx) {
    const keys = fieldList(ctx.config.groupBy);
    for (const t of ctx.config.totals) {
      if (t.kind !== 'count' && !t.field.trim()) throw new NodeError(`Choose the field for “${TOTAL_KINDS.find((k) => k.value === t.kind)?.label}”`, { code: 'NO_FIELD' });
    }
    const groups = new Map<string, { key: Record<string, unknown>; items: Item[] }>();
    for (const item of ctx.items) {
      const values = keys.map((k) => getPath(item.json, k) ?? null);
      const id = JSON.stringify(values.map((v) => (typeof v === 'string' ? v.trim() : v)));
      if (!groups.has(id)) {
        const key: Record<string, unknown> = {};
        keys.forEach((k, i) => setPath(key, k, values[i]));
        groups.set(id, { key, items: [] });
      }
      groups.get(id)!.items.push(item);
    }
    const round = (n: number) => (ctx.config.decimals >= 0 ? Number(n.toFixed(ctx.config.decimals)) : n);
    const out: Item[] = [...groups.values()].map(({ key, items }) => {
      const json: Record<string, unknown> = structuredClone(key);
      for (const t of ctx.config.totals) {
        const name = (t.as || (t.kind === 'count' ? 'count' : `${t.kind}_${t.field}`)).trim();
        const raw = t.kind === 'count' ? [] : items.map((i) => getPath(i.json, t.field.trim()));
        const present = raw.filter((v) => v !== undefined && v !== null && v !== '');
        const nums = raw.map(toNumber).filter((n): n is number => n !== null);
        let v: unknown;
        switch (t.kind) {
          case 'count': v = items.length; break;
          case 'sum': v = round(nums.reduce((a, b) => a + b, 0)); break;
          case 'average': v = nums.length ? round(nums.reduce((a, b) => a + b, 0) / nums.length) : null; break;
          case 'min': v = nums.length ? round(Math.min(...nums)) : null; break;
          case 'max': v = nums.length ? round(Math.max(...nums)) : null; break;
          case 'countUnique': v = new Set(present.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x).trim().toLowerCase()))).size; break;
          case 'list': v = present; break;
          case 'join': v = present.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', '); break;
          case 'first': v = present[0] ?? null; break;
        }
        if (!setPath(json, name, v)) throw new NodeError(`“${name}” can’t be used as a field name`, { code: 'BAD_FIELD' });
      }
      return { json };
    });
    return { outputs: { main: out } };
  },
});

/* ---------------------------------------------------------------- Split Out */

export const splitOutNode = defineNode({
  descriptor: {
    type: 'logic.splitOut',
    version: 1,
    displayName: 'Split Out',
    description: 'Turn a list inside an item into separate items, e.g. one item per room of a booking.',
    category: 'logic',
    icon: 'list-tree',
    isTrigger: false,
    inputs: [{ id: 'main' }],
    outputs: [{ id: 'main' }],
    fields: [
      { key: 'field', label: 'List field', type: 'string', required: true, placeholder: 'rooms', help: 'The field that holds the list, e.g. rooms or booking.guests.' },
      { key: 'saveAs', label: 'Put each value in field', type: 'string', placeholder: 'room', help: 'Empty: a list of objects becomes the items themselves; other values go in a field with the list’s name.' },
      { key: 'keepOthers', label: 'Keep the other fields of the item', type: 'boolean', default: true },
    ],
    inputSchema: { description: 'Items that hold a list.' },
    outputSchema: { description: 'One item per value in the list. Items whose list is empty or missing are dropped.' },
    retryable: false,
    available: true,
    docs: '### Split Out\nThe opposite of *Combine into One*. Example: a booking `{ bookingId, rooms: [A, B] }` becomes two items `{ bookingId, room: A }` and `{ bookingId, room: B }` (with **Put each value in field** = `room`).',
  },
  configSchema: z.object({ field: z.string().trim().min(1, 'Name the list field'), saveAs: z.string().optional(), keepOthers: z.boolean().default(true) }),
  async execute(ctx) {
    const { field, keepOthers } = ctx.config;
    const saveAs = ctx.config.saveAs?.trim() ?? '';
    const out: Item[] = [];
    for (const item of ctx.items) {
      const list = getPath(item.json, field);
      if (list === undefined || list === null) continue;
      const values = Array.isArray(list) ? list : [list];
      const base: Record<string, unknown> = keepOthers ? structuredClone(item.json) : {};
      if (keepOthers) deletePath(base, field);
      for (const v of values) {
        let json: Record<string, unknown>;
        if (!saveAs && v && typeof v === 'object' && !Array.isArray(v)) json = { ...base, ...(v as Record<string, unknown>) };
        else {
          json = { ...base };
          if (!setPath(json, saveAs || field.split('.').pop()!, v)) throw new NodeError('That field name can’t be used', { code: 'BAD_FIELD' });
        }
        out.push({ json });
      }
    }
    return { outputs: { main: out } };
  },
});
