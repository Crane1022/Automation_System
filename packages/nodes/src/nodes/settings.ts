import { z } from 'zod';
import type { Item } from '@widebed/shared';
import { defineNode, NodeError } from '../types.js';

/**
 * Settings (2 Dec 2026): the values staff are allowed to change, kept in one step.
 * The workflow's builder lists the settings once (Advanced). Staff then change the values
 * on the workflow's Settings page as a plain form: switches, day boxes and email lists.
 * Later steps use them as {{ $json.settings.<key> }}.
 */

export const SETTING_KINDS = ['switch', 'number', 'numbers', 'emails', 'text'] as const;
export type SettingKind = (typeof SETTING_KINDS)[number];

const setting = z.object({
  key: z.string().trim().min(1, 'Each setting needs a name').max(60).regex(/^[A-Za-z][A-Za-z0-9_]*$/, 'Setting names: letters, digits and _ only, starting with a letter'),
  label: z.string().max(200).optional().default(''),
  kind: z.enum(SETTING_KINDS).default('text'),
  value: z.union([z.string(), z.number(), z.boolean()]).optional().default(''),
  help: z.string().max(500).optional().default(''),
  group: z.string().max(100).optional().default(''),
});
export type SettingDef = z.infer<typeof setting>;

const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

/** Turns the stored value (usually text from a form) into what later steps get. Throws a plain message when it can't. */
export function settingValue(s: Pick<SettingDef, 'kind' | 'value' | 'label' | 'key'>): unknown {
  const name = s.label || s.key;
  const raw = s.value;
  const text = raw === null || raw === undefined ? '' : String(raw).trim();
  switch (s.kind) {
    case 'switch':
      return raw === true || /^(true|yes|on|1)$/i.test(text);
    case 'number': {
      if (text === '') return null;
      const n = Number(text);
      if (!Number.isFinite(n)) throw new NodeError(`Setting “${name}” must be a number`, { code: 'INVALID_CONFIG' });
      return n;
    }
    case 'numbers': {
      const parts = text.split(/[\s,;]+/).filter(Boolean);
      const nums = parts.map(Number);
      if (nums.some((n) => !Number.isFinite(n))) throw new NodeError(`Setting “${name}” must be numbers separated by commas`, { code: 'INVALID_CONFIG' });
      return [...new Set(nums)];
    }
    case 'emails': {
      const parts = text.split(/[\s,;]+/).filter(Boolean);
      const bad = parts.filter((p) => !EMAIL.test(p));
      if (bad.length) throw new NodeError(`Setting “${name}”: “${bad[0]}” is not an email address`, { code: 'INVALID_CONFIG' });
      return [...new Set(parts)].join(', ');
    }
    default:
      return text;
  }
}

export const settingsNode = defineNode({
  descriptor: {
    type: 'data.settings',
    version: 1,
    displayName: 'Settings',
    description: 'Values staff can change without editing steps: switches, numbers of days, email lists.',
    category: 'data',
    icon: 'sliders-horizontal',
    isTrigger: false,
    inputs: [{ id: 'main' }],
    outputs: [{ id: 'main' }],
    fields: [
      {
        key: 'settings',
        label: 'Settings',
        type: 'list',
        default: [{ key: 'copyTo', label: 'Copy every email to', kind: 'emails', value: '', help: '', group: 'Copies' }],
        addLabel: 'Add a setting',
        itemFields: [
          { key: 'key', label: 'Name used in steps', type: 'string', required: true, placeholder: 'copyTo', help: 'Steps use it as {{ $json.settings.copyTo }}.' },
          { key: 'label', label: 'Label staff see', type: 'string', placeholder: 'Copy every email to' },
          {
            key: 'kind',
            label: 'Kind',
            type: 'select',
            default: 'text',
            options: [
              { label: 'On / off switch', value: 'switch' },
              { label: 'A number', value: 'number' },
              { label: 'Several numbers (7, 1)', value: 'numbers' },
              { label: 'Email addresses', value: 'emails' },
              { label: 'Text', value: 'text' },
            ],
          },
          { key: 'value', label: 'Value', type: 'string', placeholder: 'yes / 7 / 7, 1 / ops@example.com' },
          { key: 'group', label: 'Section on the Settings page', type: 'string', placeholder: 'Which emails' },
          { key: 'help', label: 'Hint for staff', type: 'text' },
        ],
        help: 'Staff change these values on the workflow’s Settings page. Switches: yes or no. Several numbers: separated by commas.',
      },
      { key: 'saveAs', label: 'Add to each item as', type: 'string', default: 'settings', help: 'Later steps use {{ $json.settings.<name> }}.' },
    ],
    inputSchema: { description: 'Any items.' },
    outputSchema: { description: 'The same items with the settings added.', example: [{ json: { bookingNo: 'B-12', settings: { rentDays: [7, 1], copyTo: 'ops@example.com' } } }] },
    retryable: true,
    available: true,
    docs: [
      '### Settings',
      'Keeps the values that staff may change in **one place**, so nobody has to open code or edit ten email steps.',
      '',
      '- Staff change them on the workflow’s **Settings** page (the sliders button at the top of the editor), then press **Publish**.',
      '- Later steps read them as `{{ $json.settings.copyTo }}`. In a Code step: `item.settings.copyTo`.',
      '- Kinds: switch (true / false), number, several numbers (a list such as [7, 1]), email addresses (one tidy comma list), text.',
    ].join('\n'),
  },
  configSchema: z.object({
    settings: z.array(setting).max(60).default([]),
    saveAs: z.string().trim().min(1).max(100).default('settings'),
  }),
  async execute(ctx) {
    const values: Record<string, unknown> = {};
    for (const s of ctx.config.settings) values[s.key] = settingValue(s);
    const out: Item[] = ctx.items.map((it) => ({ json: { ...it.json, [ctx.config.saveAs]: values } }));
    return { outputs: { main: out } };
  },
});
