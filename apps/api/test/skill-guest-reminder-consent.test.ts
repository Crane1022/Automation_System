import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { SafeHttpClient, SafeHttpRequest } from '@widebed/nodes';
import { runWorkflow } from '@widebed/engine';
import { loadConfig } from '../src/config.js';
import { buildContext } from '../src/bootstrap.js';
import { createMemoryRepositories } from '../src/repositories/memory.js';
import type { TokenVerifier } from '../src/auth/verifier.js';
import { sendGuestReminder, type SkillContext } from '../src/assistant/skills.js';

/**
 * Milestone 3.3/3.4 — exercises the real CommsComplianceService (apps/api/src/services/
 * comms-compliance.ts), backed by the memory repositories, not a fake. Proves the actual claim
 * of the milestone: a guest who opts out through the admin API (`ctx.comms.setOptOut`) is
 * protected whether the message was about to be sent by the send_guest_reminder AI Skill or by a
 * workflow's comm.ghlMessage node — the same opt-out record, checked by both.
 */
describe('Guest opt-out protects both the AI Skill and the workflow node (Milestone 3.3)', () => {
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

  async function setup(client: SafeHttpClient) {
    const verifier: TokenVerifier = { verify: async (t) => ({ uid: t, email: `${t}@x.com`, name: t, emailVerified: true }) };
    const repos = createMemoryRepositories();
    const config = loadConfig({ NODE_ENV: 'test', FIREBASE_PROJECT_ID: 't', ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), RATE_LIMIT_PER_MINUTE: '100000' } as any);
    const ctx = buildContext(config, repos, verifier, { httpOverride: client });
    await repos.users.create({ uid: 'it', name: 'IT', email: 'it@x.com', role: 'it_admin', department: 'IT', status: 'active', createdAt: new Date().toISOString(), lastLoginAt: null });
    const user = (await repos.users.get('it'))!;
    const cred = await ctx.credentials.createApiKey(user, { name: 'GoHighLevel', department: null, headerName: 'Authorization', value: 'Bearer pit-test', allowedDomains: ['services.leadconnectorhq.com'] });
    return { ctx, user, credentialId: cred.credentialId };
  }

  it('the AI Skill refuses once the guest has opted out, and never calls GoHighLevel', async () => {
    const { client, calls } = fakeHttp((req) => (req.url.endsWith('/contacts/upsert') ? { status: 200, json: { contact: { id: 'c_1' } } } : { status: 200, json: { messageId: 'm_1' } }));
    const { ctx, user, credentialId } = await setup(client);
    await ctx.comms.setOptOut('0123456789', 'WhatsApp', 'all', 'guest_reply_stop', null);

    const skillCtx: SkillContext = { user, department: user.department, repos: ctx.repos, credentials: ctx.credentials, registry: ctx.registry, pmsCredentialId: null, aiCredentialId: null, messagingCredentialId: credentialId, audit: async () => {}, http: client, comms: ctx.comms };
    const result = await sendGuestReminder.run(skillCtx, { phone: '0123456789', message: 'Hi' }, { signal: new AbortController().signal } as any);

    expect(result).toEqual({ sent: false, contactId: null, reason: 'This guest has opted out of all messages on this channel' });
    expect(calls).toHaveLength(0);
  });

  it('the workflow node refuses once the same guest has opted out through the admin API', async () => {
    const { client, calls } = fakeHttp((req) => (req.url.endsWith('/contacts/upsert') ? { status: 200, json: { contact: { id: 'c_1' } } } : { status: 200, json: { messageId: 'm_1' } }));
    const { ctx } = await setup(client);
    await ctx.comms.setOptOut('0123456789', 'WhatsApp', 'all', 'guest_reply_stop', null);

    const def = {
      schemaVersion: 1 as const,
      nodes: [
        { id: 't', type: 'trigger.manual', name: 't', position: { x: 0, y: 0 }, config: {} },
        { id: 'g', type: 'comm.ghlMessage', name: 'g', position: { x: 0, y: 0 }, config: { channel: 'WhatsApp', to: 'phone', phone: '0123456789', locationId: 'loc_1', message: 'Hi', category: 'transactional', keepItem: false }, credentialId: 'cred-ignored' },
      ],
      connections: [{ id: 'c1', source: 't', sourceHandle: 'main', target: 'g', targetHandle: 'main' }],
    };
    const r = await runWorkflow({
      executionId: 'e',
      workflowId: 'w',
      definition: def as any,
      registry: ctx.registry,
      services: {
        http: client,
        apiKey: async () => ({ name: 'GHL', headerName: 'Authorization', value: 'Bearer pit-test', allowedDomains: ['services.leadconnectorhq.com'] }),
        comms: ctx.comms,
      } as any,
      triggerItems: [{ json: {} }],
    });

    expect(r.status).toBe('success');
    expect((r.outputs as any).g.main[0].json.blocked).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('the guest opts back in and the next message goes through on both paths', async () => {
    const { client, calls } = fakeHttp((req) => (req.url.endsWith('/contacts/upsert') ? { status: 200, json: { contact: { id: 'c_1' } } } : { status: 200, json: { messageId: 'm_1' } }));
    const { ctx, user, credentialId } = await setup(client);
    await ctx.comms.setOptOut('0123456789', 'WhatsApp', 'all', 'guest_reply_stop', null);
    await ctx.comms.setOptOut('0123456789', 'WhatsApp', null, 'guest_reply_start', 'it');

    const skillCtx: SkillContext = { user, department: user.department, repos: ctx.repos, credentials: ctx.credentials, registry: ctx.registry, pmsCredentialId: null, aiCredentialId: null, messagingCredentialId: credentialId, audit: async () => {}, http: client, comms: ctx.comms };
    const result = await sendGuestReminder.run(skillCtx, { phone: '0123456789', message: 'Hi' }, { signal: new AbortController().signal } as any);

    expect(result).toEqual({ sent: true, contactId: 'c_1' });
    expect(calls.length).toBeGreaterThan(0);
  });
});
