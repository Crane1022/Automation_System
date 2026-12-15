import crypto from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { buildContext, startProcessing } from '../src/bootstrap.js';
import { createApp } from '../src/create-app.js';
import { createMemoryRepositories } from '../src/repositories/memory.js';
import type { TokenVerifier } from '../src/auth/verifier.js';

/** Milestone 3.3/3.4 — /api/comms: admin management of guest opt-outs and the communication audit. */
const people: Record<string, { role: string; department: string | null }> = {
  it: { role: 'it_admin', department: 'IT' },
  emp: { role: 'employee', department: 'Ops' },
};
const verifier: TokenVerifier = { verify: async (t) => ({ uid: t.replace('tok-', ''), email: `${t}@x.com`, name: t, emailVerified: true }) };
const as = (uid: string) => ({ Authorization: `Bearer tok-${uid}` });
const repos = createMemoryRepositories();
const ctx = buildContext(
  loadConfig({ NODE_ENV: 'test', FIREBASE_PROJECT_ID: 't', ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), RATE_LIMIT_PER_MINUTE: '10000' } as any),
  repos,
  verifier,
);
startProcessing(ctx);
const app = createApp(ctx);

beforeAll(async () => {
  for (const [uid, p] of Object.entries(people)) {
    await repos.users.create({ uid, name: uid, email: `${uid}@x.com`, role: p.role as any, department: p.department, status: 'active', createdAt: new Date().toISOString(), lastLoginAt: null });
  }
});

describe('/api/comms', () => {
  it('requires comms.manage — an employee cannot set or view opt-outs', async () => {
    await request(app).post('/api/comms/opt-out').set(as('emp')).send({ phone: '0111111111', channel: 'WhatsApp', scope: 'all' }).expect(403);
    await request(app).get('/api/comms/opt-outs').set(as('emp')).expect(403);
    await request(app).get('/api/comms/history').set(as('emp')).query({ phone: '0111111111' }).expect(403);
  });

  it('an IT Admin can opt a guest out, see it listed, then opt them back in', async () => {
    await request(app).post('/api/comms/opt-out').set(as('it')).send({ phone: '0122222222', channel: 'WhatsApp', scope: 'all' }).expect(204);
    const list = await request(app).get('/api/comms/opt-outs').set(as('it')).expect(200);
    expect(list.body.items).toContainEqual(expect.objectContaining({ phone: '+60122222222', channel: 'WhatsApp', scope: 'all' }));

    await request(app).post('/api/comms/opt-in').set(as('it')).send({ phone: '0122222222', channel: 'WhatsApp' }).expect(204);
    const after = await request(app).get('/api/comms/opt-outs').set(as('it')).expect(200);
    expect(after.body.items.some((r: any) => r.phone === '+60122222222')).toBe(false);
  });

  it('records an audit entry for the opt-out decision', async () => {
    await request(app).post('/api/comms/opt-out').set(as('it')).send({ phone: '0133333333', channel: 'SMS', scope: 'marketing' }).expect(204);
    const audit = await repos.audit.list(1000);
    expect(audit.items.some((a) => a.action === 'comms.optOut' && a.actorId === 'it')).toBe(true);
  });

  it('returns a guest’s communication history, newest first', async () => {
    await ctx.comms.logCommunication({ recipient: '0144444444', channel: 'WhatsApp', category: 'transactional', status: 'sent', messageId: 'm1', source: { kind: 'skill', name: 'send_guest_reminder' } });
    await ctx.comms.logCommunication({ recipient: '0144444444', channel: 'WhatsApp', category: 'transactional', status: 'blocked_optout', source: { kind: 'node', name: 'comm.ghlMessage' } });
    const res = await request(app).get('/api/comms/history').set(as('it')).query({ phone: '0144444444' }).expect(200);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items[0].status).toBe('blocked_optout'); // most recent first
    expect(res.body.items[1].status).toBe('sent');
  });
});
