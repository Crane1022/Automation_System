import { z } from 'zod';
import { hostAllowed, type Item } from '@widebed/shared';
import { defineNode, NodeError, requireService, type ApiKeyAccess, type NodeExecutionContext } from '../types.js';
import type { SafeHttpClient } from '../http/safe-http.js';

/*
 * Messages to guests and staff through services Widebed already uses:
 *   GoHighLevel (WhatsApp / SMS / live chat) and Telegram (staff alerts).
 * Both use an “API key / token” connection, so the key is encrypted and only
 * ever sent to the websites listed on the connection.
 */

async function keyFor(ctx: NodeExecutionContext<any>, credentialId: string, host: string, what: string): Promise<ApiKeyAccess> {
  if (!credentialId.trim()) throw new NodeError(`Choose the ${what} connection (Credentials → API key / token)`, { code: 'NO_CREDENTIAL' });
  const key = await requireService(ctx.services, 'apiKey', 'API key connections')(credentialId.trim());
  if (!hostAllowed(host, key.allowedDomains)) {
    throw new NodeError(`The connection “${key.name}” may only be sent to ${key.allowedDomains.join(', ') || '(no websites listed)'}. Add ${host} to it.`, { code: 'KEY_HOST_BLOCKED' });
  }
  return key;
}

function parseJson(body: string): any {
  try {
    return body ? JSON.parse(body) : null;
  } catch {
    return null;
  }
}

/** “+60 12-345 6789” → “+60123456789”. A number without a country code gets +60 (Malaysia). */
export function normalisePhone(raw: unknown, defaultCountry = '60'): string {
  let digits = String(raw ?? '').replace(/[^\d+]/g, '');
  if (digits.startsWith('00')) digits = `+${digits.slice(2)}`;
  if (digits.startsWith('+')) return `+${digits.slice(1).replace(/\D/g, '')}`;
  digits = digits.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0')) return `+${defaultCountry}${digits.slice(1)}`;
  if (digits.startsWith(defaultCountry)) return `+${digits}`;
  return `+${defaultCountry}${digits}`;
}

/* ---------------------------------------------------------------- GoHighLevel */

const GHL = 'https://services.leadconnectorhq.com';
export const GHL_HOST = 'services.leadconnectorhq.com';

export interface GhlMessageParams {
  to: 'phone' | 'contact';
  channel: 'WhatsApp' | 'SMS' | 'Live_Chat';
  message: string;
  phone?: string;
  name?: string;
  locationId?: string;
  contactId?: string;
}

export interface GhlMessageResult {
  messageId: string | null;
  conversationId: string | null;
  contactId: string;
  channel: 'WhatsApp' | 'SMS' | 'Live_Chat';
}

/**
 * The one place that actually talks to GoHighLevel over HTTP (COMMS-02: this used to be
 * duplicated — once here for the workflow node, once with a raw untracked `fetch()` in the
 * `send_guest_reminder` AI Skill, each with its own phone normalisation, error parsing and no
 * shared SSRF/host-allowlist guarantee). Both call sites now share: phone normalisation, the
 * host-allowlist check on the connection, the request format/API versions, error parsing, and —
 * because `http` here is always the SSRF-guarded `SafeHttpClient`, never a raw `fetch` — the same
 * protection against a connection being pointed at an internal address.
 */
export async function sendGhlMessage(http: Pick<SafeHttpClient, 'request'>, key: ApiKeyAccess, params: GhlMessageParams, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<GhlMessageResult> {
  if (!hostAllowed(GHL_HOST, key.allowedDomains)) {
    throw new NodeError(`The connection “${key.name}” may only be sent to ${key.allowedDomains.join(', ') || '(no websites listed)'}. Add ${GHL_HOST} to it.`, { code: 'KEY_HOST_BLOCKED' });
  }
  const message = params.message.trim();
  if (!message) throw new NodeError('The message is empty', { code: 'EMPTY_MESSAGE' });

  const call = async (path: string, version: string, body: unknown) => {
    const res = await http.request({
      method: 'POST',
      url: `${GHL}${path}`,
      headers: { [key.headerName]: key.value, Version: version, 'content-type': 'application/json', accept: 'application/json' },
      credentialHeaderNames: [key.headerName],
      body: JSON.stringify(body),
      signal: opts.signal,
      timeoutMs: opts.timeoutMs ?? 20000,
    });
    const data = parseJson(res.body);
    if (res.status >= 400) {
      const msg = Array.isArray(data?.message) ? data.message.join('; ') : data?.message ?? data?.error ?? `HTTP ${res.status}`;
      throw new NodeError(`GoHighLevel: ${msg}`, { code: 'GHL_ERROR', retryable: res.status === 429 || res.status >= 500 });
    }
    return data ?? {};
  };

  let contactId = params.to === 'contact' ? String(params.contactId ?? '').trim() : '';
  if (params.to === 'contact' && !contactId) throw new NodeError('The contact ID is empty', { code: 'NO_CONTACT' });
  if (params.to === 'phone') {
    const phone = normalisePhone(params.phone);
    if (phone.length < 9) throw new NodeError(`“${String(params.phone ?? '')}” is not a phone number`, { code: 'BAD_PHONE' });
    const body: Record<string, unknown> = { phone };
    if (params.locationId?.trim()) body.locationId = params.locationId.trim();
    if (params.name?.trim()) body.name = params.name.trim();
    const r = await call('/contacts/upsert', '2021-07-28', body);
    contactId = r?.contact?.id ?? '';
    if (!contactId) throw new NodeError('GoHighLevel did not return a contact for this phone number', { code: 'GHL_NO_CONTACT' });
  }
  const sent = await call('/conversations/messages', '2021-04-15', { type: params.channel, contactId, message });
  return { messageId: sent.messageId ?? sent.id ?? null, conversationId: sent.conversationId ?? null, contactId, channel: params.channel };
}

export const ghlMessage = defineNode({
  descriptor: {
    type: 'comm.ghlMessage',
    version: 1,
    displayName: 'WhatsApp / SMS (GoHighLevel)',
    description: 'Send a WhatsApp, SMS or live-chat message to a guest through GoHighLevel.',
    category: 'communication',
    icon: 'message-circle',
    isTrigger: false,
    inputs: [{ id: 'main' }],
    outputs: [{ id: 'main' }],
    credentialProvider: 'api_key',
    fields: [
      {
        key: 'channel',
        label: 'Send by',
        type: 'select',
        default: 'WhatsApp',
        options: [
          { label: 'WhatsApp', value: 'WhatsApp' },
          { label: 'SMS', value: 'SMS' },
          { label: 'Live chat (website chat box)', value: 'Live_Chat' },
        ],
      },
      {
        key: 'to',
        label: 'Send to',
        type: 'select',
        default: 'phone',
        options: [
          { label: 'A phone number', value: 'phone' },
          { label: 'A GoHighLevel contact ID', value: 'contact' },
        ],
      },
      { key: 'phone', label: 'Phone number', type: 'string', expressions: true, placeholder: '{{ $json.phone }}', help: 'With or without +60. The contact is found in GoHighLevel, or added if new.', showIf: { key: 'to', equals: ['phone'] } },
      { key: 'name', label: 'Guest name (for new contacts)', type: 'string', expressions: true, placeholder: '{{ $json.guestName }}', showIf: { key: 'to', equals: ['phone'] } },
      { key: 'locationId', label: 'GoHighLevel location ID', type: 'string', expressions: true, placeholder: 've9EPM428h8vShlRW1KT', help: 'GoHighLevel → Settings → Business Profile. Needed to find the contact by phone.', showIf: { key: 'to', equals: ['phone'] } },
      { key: 'contactId', label: 'Contact ID', type: 'string', expressions: true, placeholder: '{{ $json.body.contact_id }}', showIf: { key: 'to', equals: ['contact'] } },
      { key: 'message', label: 'Message', type: 'text', required: true, expressions: true, placeholder: 'Hi {{ $json.guestName }}, your check-in is tomorrow…' },
      {
        key: 'category',
        label: 'Message type',
        type: 'select',
        default: 'transactional',
        options: [
          { label: 'Operational (booking, check-in, issue updates)', value: 'transactional' },
          { label: 'Marketing / promotional', value: 'marketing' },
        ],
        help: 'A guest who opted out of marketing still gets operational messages; a guest who opted out entirely gets neither. Checked only for "A phone number" sends — a GoHighLevel contact ID has no phone to match against an opt-out.',
        showIf: { key: 'to', equals: ['phone'] },
      },
      { key: 'keepItem', label: 'Pass the item on after sending', type: 'boolean', default: false, help: 'On: the next step gets the same item plus messageId and contactId.' },
    ],
    inputSchema: { description: 'Any items. One message is sent per item.' },
    outputSchema: { description: 'One item per message: { messageId, conversationId, contactId, channel }.', example: [{ json: { messageId: 'msg_1', conversationId: 'conv_1', contactId: 'c_1', channel: 'WhatsApp' } }] },
    retryable: false,
    available: true,
    docs: [
      '### WhatsApp / SMS (GoHighLevel)',
      'Sends through your GoHighLevel account, like the Willow chatbot reply.',
      '',
      '**Connection:** Credentials → **API key / token**: website `services.leadconnectorhq.com`, header `Authorization`, key `Bearer pit-…` (your Private Integration token, with Contacts and Conversations allowed).',
      '',
      '**WhatsApp rule:** if the guest has not written to you in the last 24 hours, WhatsApp only delivers **approved template** messages. GoHighLevel then answers with an error, which this step shows.',
      '',
      'Automatic retry is off so a guest never gets the same message twice.',
    ].join('\n'),
  },
  configSchema: z
    .object({
      channel: z.enum(['WhatsApp', 'SMS', 'Live_Chat']).default('WhatsApp'),
      to: z.enum(['phone', 'contact']).default('phone'),
      phone: z.string().optional(),
      name: z.string().optional(),
      locationId: z.string().optional(),
      contactId: z.string().optional(),
      message: z.string().min(1, 'Write the message'),
      category: z.enum(['transactional', 'marketing']).default('transactional'),
      keepItem: z.boolean().default(false),
    })
    .refine((c) => c.to !== 'phone' || !!c.locationId?.trim(), { message: 'Add the GoHighLevel location ID (needed to find a contact by phone)', path: ['locationId'] }),
  async execute(ctx) {
    const out: Item[] = [];
    const safe = ctx.services.safeTest;
    const key = safe ? null : await keyFor(ctx, ctx.node.credentialId ?? '', GHL_HOST, 'GoHighLevel');

    for (let i = 0; i < ctx.items.length; i++) {
      const item = ctx.items[i]!;
      const c = ctx.resolve(ctx.config, item, i);
      const message = String(c.message ?? '').trim();
      if (!message) throw new NodeError('The message is empty for this item', { code: 'EMPTY_MESSAGE' });
      const phone = c.to === 'phone' ? normalisePhone(c.phone) : '';
      if (c.to === 'phone' && phone.length < 9) throw new NodeError(`“${String(c.phone ?? '')}” is not a phone number`, { code: 'BAD_PHONE' });
      if (c.to === 'contact' && !String(c.contactId ?? '').trim()) throw new NodeError('The contact ID is empty for this item', { code: 'NO_CONTACT' });

      if (safe) {
        const who = c.to === 'phone' ? phone : `contact ${c.contactId}`;
        const note = { safeTest: `Not sent (safe test): ${c.channel} to ${who}`, channel: c.channel, message };
        out.push({ json: c.keepItem ? { ...item.json, ...note } : note });
        continue;
      }

      // Milestone 3.3: opt-out is only enforceable when we have a phone to match against it —
      // a bare GoHighLevel contact ID has no phone to check, so it is sent through unchecked.
      // A phone send with no comms service wired fails CLOSED (refuses), not open (sends anyway) —
      // the service is always provided in production; a missing one means mis-wiring, not "no opt-outs".
      const comms = ctx.services.comms;
      if (c.to === 'phone' && !comms) throw new NodeError('Guest-messaging compliance service is not configured', { code: 'COMMS_NOT_CONFIGURED' });
      if (c.to === 'phone' && comms) {
        const check = await comms.checkConsent(phone, c.channel, c.category);
        if (!check.allowed) {
          await comms.logCommunication({ recipient: phone, channel: c.channel, category: c.category, status: 'blocked_optout', source: { kind: 'node', name: 'comm.ghlMessage' } });
          const note = { blocked: true, reason: check.reason ?? 'This guest has opted out', channel: c.channel };
          out.push({ json: c.keepItem ? { ...item.json, ...note } : note });
          continue;
        }
      }

      let sent: GhlMessageResult;
      try {
        sent = await sendGhlMessage(ctx.services.http, key!, {
          to: c.to,
          channel: c.channel,
          message,
          phone: c.phone,
          name: c.name,
          locationId: c.locationId,
          contactId: c.contactId,
        }, { signal: ctx.signal });
      } catch (err) {
        if (c.to === 'phone' && comms) await comms.logCommunication({ recipient: phone, channel: c.channel, category: c.category, status: 'failed', source: { kind: 'node', name: 'comm.ghlMessage' } });
        throw err;
      }
      if (c.to === 'phone' && comms) {
        await comms.logCommunication({ recipient: phone, channel: sent.channel, category: c.category, status: 'sent', messageId: sent.messageId, source: { kind: 'node', name: 'comm.ghlMessage' } });
      }
      const result = { messageId: sent.messageId, conversationId: sent.conversationId, contactId: sent.contactId, channel: sent.channel };
      out.push({ json: c.keepItem ? { ...item.json, ...result } : result });
    }
    return { outputs: { main: out } };
  },
});

/* ---------------------------------------------------------------- Telegram */

const TG_HOST = 'api.telegram.org';

export const telegramSend = defineNode({
  descriptor: {
    type: 'comm.telegram',
    version: 1,
    displayName: 'Telegram Message',
    description: 'Send a message to a Telegram chat or group, e.g. an alert for the ops team.',
    category: 'communication',
    icon: 'send',
    isTrigger: false,
    inputs: [{ id: 'main' }],
    outputs: [{ id: 'main' }],
    credentialProvider: 'api_key',
    fields: [
      { key: 'chatId', label: 'Chat ID', type: 'string', required: true, expressions: true, placeholder: '-1001234567890', help: 'A group ID starts with -100. Add the bot to the group first.' },
      { key: 'text', label: 'Message', type: 'text', required: true, expressions: true, placeholder: '⚠️ {{ $json.workflowName }} failed: {{ $json.error }}' },
      {
        key: 'format',
        label: 'Format',
        type: 'select',
        default: 'plain',
        options: [
          { label: 'Plain text', value: 'plain' },
          { label: 'HTML (<b>bold</b>, <i>italic</i>, links)', value: 'HTML' },
        ],
      },
      { key: 'silent', label: 'Send without a sound', type: 'boolean', default: false },
      { key: 'keepItem', label: 'Pass the item on after sending', type: 'boolean', default: false },
    ],
    inputSchema: { description: 'Any items. One message is sent per item.' },
    outputSchema: { description: 'One item per message: { messageId, chatId }.' },
    retryable: false,
    available: true,
    docs: [
      '### Telegram Message',
      '1. In Telegram, talk to **@BotFather** → `/newbot` → copy the token.',
      '2. Credentials → **API key / token**: website `api.telegram.org`, key = the token (the header name does not matter).',
      '3. Add the bot to your team group, send one message there, and use the group’s chat ID.',
      '',
      'Messages are limited to 4096 characters; longer text is cut.',
    ].join('\n'),
  },
  configSchema: z.object({
    chatId: z.string().min(1, 'Add the chat ID'),
    text: z.string().min(1, 'Write the message'),
    format: z.enum(['plain', 'HTML']).default('plain'),
    silent: z.boolean().default(false),
    keepItem: z.boolean().default(false),
  }),
  async execute(ctx) {
    const out: Item[] = [];
    const safe = ctx.services.safeTest;
    const key = safe ? null : await keyFor(ctx, ctx.node.credentialId ?? '', TG_HOST, 'Telegram');
    const token = key ? key.value.trim().replace(/^Bearer\s+/i, '').replace(/^bot/, '') : '';
    if (key && !/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) throw new NodeError('The Telegram connection does not hold a bot token (it looks like 123456:ABC…)', { code: 'BAD_TOKEN' });
    for (let i = 0; i < ctx.items.length; i++) {
      const item = ctx.items[i]!;
      const c = ctx.resolve(ctx.config, item, i);
      const chatId = String(c.chatId ?? '').trim();
      const text = String(c.text ?? '').slice(0, 4096);
      if (!chatId) throw new NodeError('The chat ID is empty for this item', { code: 'NO_CHAT' });
      if (!text.trim()) throw new NodeError('The message is empty for this item', { code: 'EMPTY_MESSAGE' });
      if (safe) {
        const note = { safeTest: `Not sent (safe test): Telegram to ${chatId}`, text };
        out.push({ json: c.keepItem ? { ...item.json, ...note } : note });
        continue;
      }
      const body: Record<string, unknown> = { chat_id: chatId, text, disable_notification: c.silent };
      if (c.format === 'HTML') body.parse_mode = 'HTML';
      const res = await ctx.services.http.request({
        method: 'POST',
        url: `https://${TG_HOST}/bot${token}/sendMessage`,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctx.signal,
        timeoutMs: 15000,
      });
      const data = parseJson(res.body);
      if (res.status >= 400 || !data?.ok) {
        throw new NodeError(`Telegram: ${data?.description ?? `HTTP ${res.status}`}`, { code: 'TELEGRAM_ERROR', retryable: res.status === 429 || res.status >= 500 });
      }
      const result = { messageId: data.result?.message_id ?? null, chatId };
      out.push({ json: c.keepItem ? { ...item.json, ...result } : result });
    }
    return { outputs: { main: out } };
  },
});
