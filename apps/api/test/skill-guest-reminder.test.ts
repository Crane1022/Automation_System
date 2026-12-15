import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { SafeHttpClient, SafeHttpRequest } from '@widebed/nodes';
import { loadConfig } from '../src/config.js';
import { buildContext } from '../src/bootstrap.js';
import { createMemoryRepositories } from '../src/repositories/memory.js';
import type { TokenVerifier } from '../src/auth/verifier.js';
import { sendGuestReminder, type SkillContext } from '../src/assistant/skills.js';

/**
 * COMMS-02 regression: `send_guest_reminder` used to call GoHighLevel with a raw, untracked
 * `fetch()`. It must now go through the shared, SSRF-guarded `SafeHttpClient` injected as
 * `ctx.http` — never a direct network call of its own — while still returning exactly the same
 * `{ sent, contactId }` contract callers already depend on.
 */
describe('send_guest_reminder Skill (COMMS-02)', () => {
  function fakeHttp(handler: (req: SafeHttpRequest) => { status: number; json: unknown }) {
    const calls: SafeHttpRequest[] = [];
    const client: SafeHttpClient = {
      async request(req) {
        calls.push(req);
        const { status, json } = handler(req);
        return { status, statusText: '', headers: {}, body: JSON.stringify(json), url: req.url };
      },
    };
    return { client, calls };
  }

  async function setup(httpOverride: SafeHttpClient) {
    const verifier: TokenVerifier = { verify: async (t) => ({ uid: t, email: `${t}@x.com`, name: t, emailVerified: true }) };
    const repos = createMemoryRepositories();
    const config = loadConfig({ NODE_ENV: 'test', FIREBASE_PROJECT_ID: 't', ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), RATE_LIMIT_PER_MINUTE: '100000' } as any);
    const ctx = buildContext(config, repos, verifier, { httpOverride });
    await repos.users.create({ uid: 'it', name: 'IT', email: 'it@x.com', role: 'it_admin', department: 'IT', status: 'active', createdAt: new Date().toISOString(), lastLoginAt: null });
    const user = await repos.users.get('it');
    const cred = await ctx.credentials.createApiKey(user!, { name: 'GoHighLevel', department: null, headerName: 'Authorization', value: 'Bearer pit-test', allowedDomains: ['services.leadconnectorhq.com'] });
    return { ctx, user: user!, credentialId: cred.credentialId };
  }

  it('sends through ctx.http (the SSRF-guarded client), never a raw fetch, and returns {sent, contactId}', async () => {
    const { calls, client } = fakeHttp((req) => (req.url.endsWith('/contacts/upsert') ? { status: 200, json: { contact: { id: 'c_42' } } } : { status: 200, json: { messageId: 'm_1' } }));
    const { ctx, user, credentialId } = await setup(client);

    const skillCtx: SkillContext = {
      user,
      department: user.department,
      repos: null as any,
      credentials: ctx.credentials,
      registry: null as any,
      pmsCredentialId: null,
      aiCredentialId: null,
      messagingCredentialId: credentialId,
      audit: async () => {},
      http: client,
      comms: ctx.comms,
    };

    const ac = new AbortController();
    const result = await sendGuestReminder.run(skillCtx, { phone: '0123456789', guestName: 'Jane', message: 'Hello Jane' }, { signal: ac.signal } as any);
    expect(result).toEqual({ sent: true, contactId: 'c_42' });
    expect(calls.some((c) => c.url === 'https://services.leadconnectorhq.com/contacts/upsert')).toBe(true);
    expect(calls.some((c) => c.url === 'https://services.leadconnectorhq.com/conversations/messages')).toBe(true);
    expect(JSON.parse(calls.find((c) => c.url.endsWith('/conversations/messages'))!.body!)).toMatchObject({ type: 'WhatsApp', contactId: 'c_42', message: 'Hello Jane' });
  });

  it('supports SMS when the caller asks for it (the description has always promised SMS, not just WhatsApp)', async () => {
    const { calls, client } = fakeHttp((req) => (req.url.endsWith('/contacts/upsert') ? { status: 200, json: { contact: { id: 'c_1' } } } : { status: 200, json: { messageId: 'm_2' } }));
    const { ctx, user, credentialId } = await setup(client);
    const skillCtx: SkillContext = { user, department: user.department, repos: null as any, credentials: ctx.credentials, registry: null as any, pmsCredentialId: null, aiCredentialId: null, messagingCredentialId: credentialId, audit: async () => {}, http: client, comms: ctx.comms };
    await sendGuestReminder.run(skillCtx, { phone: '0123456789', message: 'Hi', channel: 'SMS' }, { signal: new AbortController().signal } as any);
    expect(JSON.parse(calls.find((c) => c.url.endsWith('/conversations/messages'))!.body!)).toMatchObject({ type: 'SMS' });
  });

  it('rejects when the stored connection is not allowed to reach GoHighLevel', async () => {
    const { client } = fakeHttp(() => ({ status: 200, json: {} }));
    const verifier: TokenVerifier = { verify: async (t) => ({ uid: t, email: `${t}@x.com`, name: t, emailVerified: true }) };
    const repos = createMemoryRepositories();
    const config = loadConfig({ NODE_ENV: 'test', FIREBASE_PROJECT_ID: 't', ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), RATE_LIMIT_PER_MINUTE: '100000' } as any);
    const ctx = buildContext(config, repos, verifier, { httpOverride: client });
    await repos.users.create({ uid: 'it', name: 'IT', email: 'it@x.com', role: 'it_admin', department: 'IT', status: 'active', createdAt: new Date().toISOString(), lastLoginAt: null });
    const user = (await repos.users.get('it'))!;
    const cred = await ctx.credentials.createApiKey(user, { name: 'Wrong', department: null, headerName: 'Authorization', value: 'Bearer x', allowedDomains: ['example.com'] });
    const skillCtx: SkillContext = { user, department: user.department, repos: null as any, credentials: ctx.credentials, registry: null as any, pmsCredentialId: null, aiCredentialId: null, messagingCredentialId: cred.credentialId, audit: async () => {}, http: client, comms: ctx.comms };
    await expect(sendGuestReminder.run(skillCtx, { phone: '0123456789', message: 'Hi' }, { signal: new AbortController().signal } as any)).rejects.toThrow(/may only be sent to/);
  });
});
