import crypto from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { buildContext, startProcessing } from '../src/bootstrap.js';
import { createApp } from '../src/create-app.js';
import { createMemoryRepositories } from '../src/repositories/memory.js';
import type { TokenVerifier } from '../src/auth/verifier.js';

/**
 * Phase 2 Complete Implementation — credential findings.
 *   F8  — real cursor-based credential pagination (no silent 500-item cap, per-page permission enforcement)
 *   F10 — one consistent, auditable rotation action across provider types (event_source, api_key, ai_provider, website_login)
 *   F11 — credential disable/revoke (safe disable without deletion; unusable by new runs; audited)
 */

const people: Record<string, { role: string; department: string | null }> = {
  it: { role: 'it_admin', department: 'IT' }, // credential.manage, full visibility
  sales: { role: 'department_manager', department: 'Sales' }, // no credential.manage, sees only null-department + own department
  ops: { role: 'department_manager', department: 'Ops' }, // no credential.manage
};
const verifier: TokenVerifier = { verify: async (t) => ({ uid: t.replace('tok-', ''), email: `${t}@x.com`, name: t.replace('tok-', ''), emailVerified: true }) };
const as = (uid: string) => ({ Authorization: `Bearer tok-${uid}` });
const repos = createMemoryRepositories();
let aiStatus = 200;
const ctx = buildContext(
  loadConfig({ NODE_ENV: 'test', FIREBASE_PROJECT_ID: 't', ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), RATE_LIMIT_PER_MINUTE: '100000', ASSISTANT_BROWSER: 'false' } as any),
  repos,
  verifier,
  {
    credentialOverrides: {
      aiFetch: async (_url, init) => {
        const body = JSON.parse(init.body ?? '{}');
        if (aiStatus !== 200) return { status: aiStatus, json: { error: { message: 'Incorrect API key provided: sk-old-and-bad' } } };
        return { status: 200, json: { model: body.model, choices: [{ message: { content: 'OK' } }] } };
      },
    },
  },
);
startProcessing(ctx);
const app = createApp(ctx);

beforeAll(async () => {
  for (const [uid, p] of Object.entries(people)) {
    await repos.users.create({ uid, name: uid.toUpperCase(), email: `${uid}@x.com`, role: p.role as any, department: p.department, status: 'active', createdAt: new Date().toISOString(), lastLoginAt: null });
  }
  // 7 IT-department-only event-source credentials + 2 department-less ones ("Ops" never appears, so the
  // Sales user below should only ever see the 2 shared ones, on every page, no matter the page size).
  for (let i = 0; i < 7; i++) {
    const c = await request(app).post('/api/credentials/event-source').set(as('it')).send({ name: `IT only ${String(i).padStart(2, '0')}` });
    await repos.credentials.update(c.body.credential.credentialId, { department: 'IT' });
  }
  for (let i = 0; i < 2; i++) {
    await request(app).post('/api/credentials/event-source').set(as('it')).send({ name: `Shared ${String(i).padStart(2, '0')}` });
  }
});

describe('F8 — credential pagination', () => {
  it('never returns more items than the requested limit, and pages cover every credential exactly once', async () => {
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let guard = 0; guard < 20; guard++) {
      const res = await request(app).get('/api/credentials').set(as('it')).query(cursor ? { limit: 3, cursor } : { limit: 3 });
      expect(res.status).toBe(200);
      expect(res.body.items.length).toBeLessThanOrEqual(3);
      for (const c of res.body.items) {
        expect(seen.has(c.credentialId)).toBe(false); // never repeated across pages
        seen.add(c.credentialId);
      }
      if (!res.body.nextCursor) break;
      cursor = res.body.nextCursor;
      expect(guard).toBeLessThan(19);
    }
    expect(seen.size).toBe(9); // 7 IT-only + 2 shared
  });

  it('enforces department visibility on every page, not just the first', async () => {
    // A department-scoped user with no credential.manage may only ever see the 2 department-less
    // ("shared") credentials — never one of the 7 IT-only ones — on any page, with any page size.
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let guard = 0; guard < 20; guard++) {
      const res = await request(app).get('/api/credentials').set(as('sales')).query(cursor ? { limit: 2, cursor } : { limit: 2 });
      expect(res.status).toBe(200);
      for (const c of res.body.items) {
        expect(c.name.startsWith('IT only')).toBe(false);
        seen.add(c.credentialId);
      }
      if (!res.body.nextCursor) break;
      cursor = res.body.nextCursor;
      expect(guard).toBeLessThan(19);
    }
    expect(seen.size).toBe(2);
  });

  it('defaults to a bounded page when no limit is given, and the response shape includes nextCursor', async () => {
    const res = await request(app).get('/api/credentials').set(as('it'));
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.items)).toBe(true);
    expect('nextCursor' in res.body).toBe(true);
    expect(res.body.google).toBeTruthy();
  });
});

describe('F11 — credential disable/revoke', () => {
  it('disable requires credential.manage, is audited, and makes the connection unusable by any new run — even in its own department', async () => {
    const created = await request(app).post('/api/credentials/api-key').set(as('it')).send({ name: 'Ops API key', department: 'Ops', headerName: 'X-API-Key', value: 'secret-ops-key-1', allowedDomains: ['example.com'] });
    const id = created.body.credentialId;

    // Works for its own department before disabling.
    await expect(ctx.credentials.apiKey(id, 'Ops')).resolves.toMatchObject({ value: 'secret-ops-key-1' });

    const refused = await request(app).post(`/api/credentials/${id}/disable`).set(as('ops'));
    expect(refused.status).toBe(403);

    const before = (await repos.audit.list(500)).items.filter((l) => l.action === 'credential.disable').length;
    const disabled = await request(app).post(`/api/credentials/${id}/disable`).set(as('it'));
    expect(disabled.status).toBe(200);
    expect(disabled.body.status).toBe('disabled');
    const after = (await repos.audit.list(500)).items.filter((l) => l.action === 'credential.disable').length;
    expect(after).toBe(before + 1);

    // Rejected on its very next use, even for its own department (disabling is not a department thing).
    await expect(ctx.credentials.apiKey(id, 'Ops')).rejects.toMatchObject({ code: 'CREDENTIAL_DISABLED' });

    // A department-scoped user (no credential.manage) still never sees it as usable, same as before.
    await expect(ctx.credentials.apiKey(id, 'Sales')).rejects.toThrow();
  });

  it('testing a disabled connection does not silently re-enable it; enabling is its own action and is also audited', async () => {
    const created = await request(app).post('/api/credentials/api-key').set(as('it')).send({ name: 'Re-enable me', headerName: 'X-API-Key', value: 'secret-reenable-1', allowedDomains: ['example.com'] });
    const id = created.body.credentialId;
    await request(app).post(`/api/credentials/${id}/disable`).set(as('it'));

    const tested = await request(app).post(`/api/credentials/${id}/test`).set(as('it'));
    expect(tested.status).toBe(200);
    expect((await repos.credentials.get(id))!.status).toBe('disabled'); // test() alone never re-enables it

    const patched = await request(app).patch(`/api/credentials/${id}`).set(as('it')).send({ value: 'secret-reenable-2' });
    expect(patched.status).toBe(200);
    expect(patched.body.status).toBe('disabled'); // editing alone never re-enables it either

    const before = (await repos.audit.list(500)).items.filter((l) => l.action === 'credential.enable').length;
    const enabled = await request(app).post(`/api/credentials/${id}/enable`).set(as('it'));
    expect(enabled.status).toBe(200);
    expect(enabled.body.status).toBe('connected');
    const after = (await repos.audit.list(500)).items.filter((l) => l.action === 'credential.enable').length;
    expect(after).toBe(before + 1);

    await expect(ctx.credentials.apiKey(id, null)).resolves.toMatchObject({ value: 'secret-reenable-2' });
  });

  it('a disabled credential stays visible (so it can be re-enabled) but is excluded from the GET /credentials page as "usable" nowhere else changes', async () => {
    const created = await request(app).post('/api/credentials/api-key').set(as('it')).send({ name: 'Still visible', headerName: 'X-API-Key', value: 'secret-visible-1', allowedDomains: ['example.com'] });
    const id = created.body.credentialId;
    await request(app).post(`/api/credentials/${id}/disable`).set(as('it'));
    const list = await request(app).get('/api/credentials').set(as('it')).query({ limit: 200 });
    expect(list.body.items.find((c: any) => c.credentialId === id)?.status).toBe('disabled');
  });

  it('review fix — enabling a connection that is not disabled (e.g. "error") is refused, not silently accepted without a live check', async () => {
    const created = await request(app).post('/api/credentials/api-key').set(as('it')).send({ name: 'Never disabled', headerName: 'X-API-Key', value: 'secret-never-disabled', allowedDomains: ['example.com'] });
    const id = created.body.credentialId;
    const res = await request(app).post(`/api/credentials/${id}/enable`).set(as('it'));
    expect(res.status).toBe(400);
    expect((await repos.credentials.get(id))!.status).toBe('connected'); // unchanged
  });
});

describe('F10 — credential rotation', () => {
  it('requires credential.manage and is audited, never carrying the old or new secret', async () => {
    const created = await request(app).post('/api/credentials/event-source').set(as('it')).send({ name: 'Rotate me' });
    const id = created.body.credential.credentialId;
    const oldKey = created.body.key;

    const refused = await request(app).post(`/api/credentials/${id}/rotate`).set(as('ops')).send({});
    expect(refused.status).toBe(403);

    const before = (await repos.audit.list(500)).items.filter((l) => l.action === 'credential.rotate').length;
    const rotated = await request(app).post(`/api/credentials/${id}/rotate`).set(as('it')).send({});
    expect(rotated.status).toBe(200);
    expect(rotated.body.key).toMatch(/^wbe_/);
    expect(rotated.body.key).not.toBe(oldKey);
    const logs = (await repos.audit.list(500)).items.filter((l) => l.action === 'credential.rotate');
    expect(logs.length).toBe(before + 1);
    expect(JSON.stringify(logs[0])).not.toContain(oldKey);
    expect(JSON.stringify(logs[0])).not.toContain(rotated.body.key);
  });

  it('event_source: the old key stops working the moment the new one is issued', async () => {
    const created = await request(app).post('/api/credentials/event-source').set(as('it')).send({ name: 'Rotate event source' });
    const id = created.body.credential.credentialId;
    const oldKey = created.body.key;
    expect((await ctx.credentials.findEventSource(oldKey))?.credentialId).toBe(id);

    const rotated = await request(app).post(`/api/credentials/${id}/rotate`).set(as('it')).send({});
    expect(await ctx.credentials.findEventSource(oldKey)).toBeNull();
    expect((await ctx.credentials.findEventSource(rotated.body.key))?.credentialId).toBe(id);
  });

  it('api_key: rotation requires the new value and swaps it in; the old value stops working', async () => {
    const created = await request(app).post('/api/credentials/api-key').set(as('it')).send({ name: 'Rotate api key', headerName: 'X-API-Key', value: 'old-key-value', allowedDomains: ['example.com'] });
    const id = created.body.credentialId;

    const missing = await request(app).post(`/api/credentials/${id}/rotate`).set(as('it')).send({});
    expect(missing.status).toBe(400);
    await expect(ctx.credentials.apiKey(id, null)).resolves.toMatchObject({ value: 'old-key-value' }); // unchanged by the rejected attempt

    const rotated = await request(app).post(`/api/credentials/${id}/rotate`).set(as('it')).send({ value: 'new-key-value' });
    expect(rotated.status).toBe(200);
    await expect(ctx.credentials.apiKey(id, null)).resolves.toMatchObject({ value: 'new-key-value' });
  });

  it('ai_provider: a rotation that fails its live check changes nothing — the old key keeps working', async () => {
    const created = await request(app).post('/api/credentials/ai').set(as('it')).send({ name: 'Rotate ai', service: 'openai', apiKey: 'sk-old-good-key-aaaaaaaaaa' });
    const id = created.body.credentialId;

    aiStatus = 401;
    const failed = await request(app).post(`/api/credentials/${id}/rotate`).set(as('it')).send({ apiKey: 'sk-new-bad-key-bbbbbbbbbb' });
    expect(failed.status).toBe(400);
    expect(JSON.stringify(failed.body)).not.toContain('sk-new-bad-key-bbbbbbbbbb'); // provider's echoed message is redacted
    aiStatus = 200; // the *old* key was always good; only the rotation's live check needed it to fail
    await expect(ctx.credentials.ai(id, null, { prompt: 'hi' })).resolves.toMatchObject({ text: 'OK' }); // old key still works

    const ok = await request(app).post(`/api/credentials/${id}/rotate`).set(as('it')).send({ apiKey: 'sk-new-good-key-cccccccccc' });
    expect(ok.status).toBe(200);
  });

  it('website_login: rotation requires both the new username and password', async () => {
    const created = await request(app).post('/api/credentials/website').set(as('it')).send({ name: 'Rotate login', loginUrl: 'https://portal.example.com/login', username: 'old-user', password: 'old-pass' });
    const id = created.body.credentialId;

    const missing = await request(app).post(`/api/credentials/${id}/rotate`).set(as('it')).send({ username: 'new-user' });
    expect(missing.status).toBe(400);

    const rotated = await request(app).post(`/api/credentials/${id}/rotate`).set(as('it')).send({ username: 'new-user', password: 'new-pass' });
    expect(rotated.status).toBe(200);
    await expect(ctx.credentials.websiteLogin(id, null)).resolves.toMatchObject({ username: 'new-user', password: 'new-pass' });
  });

  it('firebase service accounts and Google connections point to their own re-auth flow instead of rotating', async () => {
    const created = await request(app).post('/api/credentials/firebase').set(as('it')).send({
      name: 'Rotate firebase',
      serviceAccountJson: JSON.stringify({ type: 'service_account', project_id: 'p1', client_email: 'a@p1.iam.gserviceaccount.com', private_key: 'x' }),
      allowedCollections: ['orders'],
    });
    const id = created.body.credentialId;
    const res = await request(app).post(`/api/credentials/${id}/rotate`).set(as('it')).send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/upload a new key file/);
  });
});
