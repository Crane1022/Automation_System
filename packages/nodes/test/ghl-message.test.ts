import { describe, expect, it } from 'vitest';
import { sendGhlMessage, GHL_HOST, type GhlMessageParams } from '../src/nodes/messaging.js';
import type { ApiKeyAccess } from '../src/types.js';
import type { SafeHttpClient, SafeHttpRequest } from '../src/http/safe-http.js';

/**
 * COMMS-02 — `sendGhlMessage` is the one place both the `comm.ghlMessage` workflow node and the
 * `send_guest_reminder` AI Skill talk to GoHighLevel. These tests exercise it directly against a
 * fake `SafeHttpClient` (no real network, no real SSRF layer — that is covered separately in
 * safe-http-redirects.test.ts) to lock down: phone vs. contact addressing, the host-allowlist
 * check on the connection, and error propagation from a failed call.
 */

function fakeKey(allowedDomains: string[] = [GHL_HOST]): ApiKeyAccess {
  return { name: 'GoHighLevel', headerName: 'Authorization', value: 'Bearer pit-test', allowedDomains };
}

function fakeHttp(handler: (req: SafeHttpRequest) => { status: number; json: unknown }): SafeHttpClient {
  const calls: SafeHttpRequest[] = [];
  const client = {
    calls,
    async request(req: SafeHttpRequest) {
      calls.push(req);
      const { status, json } = handler(req);
      return { status, statusText: '', headers: {}, body: JSON.stringify(json), url: req.url };
    },
  };
  return client as unknown as SafeHttpClient & { calls: SafeHttpRequest[] };
}

const baseParams: GhlMessageParams = { to: 'phone', channel: 'WhatsApp', message: 'Hi there', phone: '0123456789', name: 'Jane', locationId: 'loc_1' };

describe('sendGhlMessage', () => {
  it('upserts the contact by phone, then sends the message, and normalises the phone number', async () => {
    const http = fakeHttp((req) => {
      if (req.url.endsWith('/contacts/upsert')) return { status: 200, json: { contact: { id: 'c_1' } } };
      return { status: 200, json: { messageId: 'm_1', conversationId: 'conv_1' } };
    }) as SafeHttpClient & { calls: SafeHttpRequest[] };

    const result = await sendGhlMessage(http, fakeKey(), baseParams);
    expect(result).toEqual({ messageId: 'm_1', conversationId: 'conv_1', contactId: 'c_1', channel: 'WhatsApp' });

    const upsertCall = http.calls.find((c) => c.url.endsWith('/contacts/upsert'))!;
    expect(JSON.parse(upsertCall.body!)).toEqual({ phone: '+60123456789', locationId: 'loc_1', name: 'Jane' });
    expect(upsertCall.credentialHeaderNames).toEqual(['Authorization']);

    const sendCall = http.calls.find((c) => c.url.endsWith('/conversations/messages'))!;
    expect(JSON.parse(sendCall.body!)).toEqual({ type: 'WhatsApp', contactId: 'c_1', message: 'Hi there' });
  });

  it('sends straight to an existing contact id, skipping the upsert call', async () => {
    const http = fakeHttp(() => ({ status: 200, json: { messageId: 'm_2', conversationId: 'conv_2' } })) as SafeHttpClient & { calls: SafeHttpRequest[] };
    const result = await sendGhlMessage(http, fakeKey(), { to: 'contact', channel: 'SMS', message: 'Hi', contactId: 'c_9' });
    expect(result).toEqual({ messageId: 'm_2', conversationId: 'conv_2', contactId: 'c_9', channel: 'SMS' });
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]!.url).toContain('/conversations/messages');
  });

  it('rejects a connection whose allowed websites do not include GoHighLevel', async () => {
    const http = fakeHttp(() => ({ status: 200, json: {} }));
    await expect(sendGhlMessage(http, fakeKey(['example.com']), baseParams)).rejects.toThrow(/may only be sent to/);
  });

  it('surfaces a GoHighLevel error from the upsert call instead of sending a message', async () => {
    const http = fakeHttp(() => ({ status: 422, json: { message: 'Invalid phone number' } })) as SafeHttpClient & { calls: SafeHttpRequest[] };
    await expect(sendGhlMessage(http, fakeKey(), baseParams)).rejects.toThrow(/Invalid phone number/);
    expect(http.calls).toHaveLength(1); // never reached /conversations/messages
  });

  it('fails clearly when the phone number is too short to be real', async () => {
    const http = fakeHttp(() => ({ status: 200, json: {} }));
    await expect(sendGhlMessage(http, fakeKey(), { ...baseParams, phone: '123' })).rejects.toThrow(/not a phone number/);
  });
});
