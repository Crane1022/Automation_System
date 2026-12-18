/**
 * Phase 1 "easy for staff" (2 Dec 2026): plain-language errors and run summaries, the
 * schedule-timer heartbeat, missed scheduled runs, "what needs attention", and the safe
 * lead counter (Firebase Next Number).
 */
import crypto from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import type { WorkflowDefinition, WorkflowNode } from '@widebed/shared';
import { explainError, summarizeRun } from '@widebed/shared';
import { loadConfig } from '../src/config.js';
import { buildContext, startProcessing } from '../src/bootstrap.js';
import { createApp } from '../src/create-app.js';
import { createMemoryRepositories } from '../src/repositories/memory.js';
import type { TokenVerifier } from '../src/auth/verifier.js';
import { findMissedRuns, recordCronVisit, timerStatus, TIMER_LATE_AFTER_MS, occurrencesBetween } from '../src/services/attention.js';
import { runDueSchedules } from '../src/services/schedule-tick.js';
import { scheduleTriggerSchema } from '@widebed/nodes';
import { createFakeFirestore } from './fake-firestore.js';

const SECRET = 'test-cron-secret-0123456789abcdef';
const verifier: TokenVerifier = {
  async verify(token) {
    if (token !== 'tok-boss') throw new Error('bad token');
    return { uid: 'boss', email: 'boss@widebed.com', name: 'boss', emailVerified: false };
  },
};
const as = { Authorization: 'Bearer tok-boss' };
const config = loadConfig({
  NODE_ENV: 'test',
  FIREBASE_PROJECT_ID: 'widebed-automation',
  ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
  PUBLIC_BASE_URL: 'https://automation.test',
  RATE_LIMIT_PER_MINUTE: '10000',
  CRON_SECRET: SECRET,
  CRON_WAIT_SECONDS: '5',
} as any);
const repos = createMemoryRepositories();
const fake = createFakeFirestore();
const ctx = buildContext(config, repos, verifier, { credentialOverrides: { connectFirestore: () => fake.db } });
startProcessing(ctx);
const app = createApp(ctx);

const n = (id: string, type: string, cfg: Record<string, unknown> = {}, extra: Partial<WorkflowNode> = {}): WorkflowNode => ({ id, type, name: id, position: { x: 0, y: 0 }, config: cfg, ...extra });
async function activeWorkflow(name: string, def: WorkflowDefinition) {
  const id = (await request(app).post('/api/workflows').set(as).send({ name })).body.workflowId as string;
  await request(app).put(`/api/workflows/${id}/draft`).set(as).send({ definition: def });
  const pub = await request(app).post(`/api/workflows/${id}/publish`).set(as);
  expect(pub.status).toBeLessThan(300);
  await request(app).post(`/api/workflows/${id}/activate`).set(as);
  return id;
}
const daily9 = { mode: 'daily', time: '09:00', timezone: 'Asia/Kuala_Lumpur' };
/** Pretend the live version was published long ago, so earlier occurrences count. */
const longAgo = new Set<string>();
const getVersion = repos.versions.get.bind(repos.versions);
repos.versions.get = async (id) => {
  const v = await getVersion(id);
  if (v && longAgo.has(id)) v.publishedAt = '2026-01-01T00:00:00.000Z';
  return v;
};
async function publishedLongAgo(workflowId: string) {
  longAgo.add((await repos.workflows.get(workflowId))!.publishedVersionId!);
}

beforeAll(async () => {
  await repos.users.create({ uid: 'boss', name: 'boss', email: 'boss@widebed.com', role: 'super_admin', department: null, status: 'active', createdAt: new Date().toISOString(), lastLoginAt: null });
});

describe('explainError (plain words)', () => {
  it('recognises a signed-out Google account', () => {
    const e = explainError('Email: Rent payment reminder: Connection “Gmail account” needs attention: Google access was revoked or expired — reconnect the account');
    expect(e.kind).toBe('google_signed_out');
    expect(e.title).toBe('The Google account is signed out');
    expect(e.todo[0]!.fix).toBe('credentials');
    expect(e.needsFixFirst).toBe(true);
  });
  it('counts steps with no connection in a setup error, and says nothing ran', () => {
    const e = explainError('Workflow is invalid: Email: Check-in tomorrow: choose a connection (Credentials); Email: Welcome: choose a connection (Credentials); Email: Thank you: choose a connection (Credentials)');
    expect(e.kind).toBe('setup_missing_connection');
    expect(e.title).toBe('3 steps have no connection chosen');
    expect(e.why).toMatch(/Nothing ran/);
  });
  it('knows limits, timeouts and paused servers are temporary', () => {
    expect(explainError('Shortzy answers: The AI service is busy or the account has no credit left (429).').temporary).toBe(true);
    expect(explainError('Execution timed out after 300000 ms').kind).toBe('too_slow');
    expect(explainError('Stopped: the server running it was paused or restarted before it finished (it went over the time limit).').kind).toBe('server_paused');
  });
  it('keeps the original message when it does not recognise it', () => {
    const e = explainError('Something odd: 0xBEEF');
    expect(e.kind).toBe('other');
    expect(e.why).toContain('0xBEEF');
  });
  it('does not mistake "original" for a website problem', () => {
    expect(explainError('Could not parse the original value').kind).not.toBe('website_not_allowed');
  });
});

describe('summarizeRun (one sentence per run)', () => {
  const step = (nodeName: string, nodeType: string, itemCount: number, status: 'success' | 'failed' = 'success') => ({ nodeName, nodeType, status, itemCount });
  it('counts emails and saved records', () => {
    expect(summarizeRun({ status: 'success', errorSummary: null, steps: [step('t', 'trigger.schedule', 1), step('Rent', 'comm.gmailSend', 4), step('Welcome', 'comm.gmailSend', 7), step('Mark sent', 'data.firebaseUpdate', 11)] }))
      .toBe('Sent 11 emails and saved or changed 11 records.');
  });
  it('says when nothing needed sending', () => {
    expect(summarizeRun({ status: 'success', errorSummary: null, steps: [step('t', 'trigger.schedule', 1), step('Read', 'data.firebaseRead', 0)] })).toMatch(/^Finished\. Nothing needed sending/);
  });
  it('says where it stopped, why, and whether anything was already sent', () => {
    const msg = 'Email: Rent: Connection “Gmail account” needs attention: Google access was revoked or expired — reconnect the account';
    expect(summarizeRun({ status: 'failed', errorSummary: msg, failedStepName: 'Email: Rent', steps: [step('t', 'trigger.schedule', 1), step('Email: Rent', 'comm.gmailSend', 0, 'failed')] }))
      .toBe('Stopped at “Email: Rent”: the Google account is signed out. Nothing was sent or changed.');
    expect(summarizeRun({ status: 'failed', errorSummary: msg, failedStepName: 'Email: Rent', steps: [step('Welcome', 'comm.gmailSend', 2), step('Email: Rent', 'comm.gmailSend', 0, 'failed')] }))
      .toMatch(/Before stopping it sent 2 emails\.$/);
  });

  it('counts the emails a sending step sent before it stopped part-way (never "nothing was sent")', () => {
    const msg = "Email Ops: Gmail: Google's sending limit for this account was still reached after waiting about 2 minutes. 37 of 100 emails were sent; email 38 and the rest were not. Run it again later, or send fewer at a time.";
    expect(summarizeRun({ status: 'failed', errorSummary: msg, failedStepName: 'Email Ops', steps: [step('t', 'trigger.schedule', 1), step('Email Ops', 'comm.gmailSend', 0, 'failed')] }))
      .toMatch(/ 37 emails of 100 went out before it stopped; the rest were not sent\.$/);
  });
});

describe('runs keep a plain-language summary', () => {
  it('a finished run saves one sentence about what it did', async () => {
    const def: WorkflowDefinition = { schemaVersion: 1, nodes: [n('m', 'trigger.manual'), n('e', 'data.editFields', { fields: [{ key: 'a', value: '1' }] })], connections: [{ id: 'c', source: 'm', sourceHandle: 'main', target: 'e', targetHandle: 'main' }] };
    const id = (await request(app).post('/api/workflows').set(as).send({ name: 'Summary' })).body.workflowId;
    await request(app).put(`/api/workflows/${id}/draft`).set(as).send({ definition: def });
    const run = await request(app).post(`/api/workflows/${id}/run`).set(as).send({ mode: 'draft' });
    expect(run.status).toBe(202);
    let e: any;
    for (let i = 0; i < 50; i++) {
      e = (await request(app).get(`/api/executions/${run.body.executionId}`).set(as)).body;
      if (e.status === 'success' || e.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(e.errorSummary).toBeNull();
    expect(e.status).toBe('success');
    expect(e.summary).toMatch(/^Finished\./);
  });
});

describe('schedule timer heartbeat', () => {
  it('is "never" until cron-job.org calls, "ok" after a call and "late" after 15 minutes', async () => {
    expect((await timerStatus(ctx)).state).toBe('never');
    expect((await request(app).get('/cron/run-schedules').query({ key: SECRET })).status).toBe(200);
    const s = await timerStatus(ctx);
    expect(s).toMatchObject({ kind: 'outside', state: 'ok' });
    expect((await timerStatus(ctx, Date.parse(s.lastCheckAt!) + TIMER_LATE_AFTER_MS + 1000)).state).toBe('late');
  });
  it('a wrong key is not counted as a visit', async () => {
    await recordCronVisit(ctx, { started: 0, errors: 0 }, Date.parse('2026-01-01T00:00:00Z'));
    await request(app).get('/cron/run-schedules').query({ key: 'wrong' });
    expect((await timerStatus(ctx)).state).toBe('late');
  });
});

describe('missed scheduled runs', () => {
  it('lists daily occurrences in Malaysia time', () => {
    const cfg = scheduleTriggerSchema.parse(daily9);
    const at = occurrencesBetween(cfg, Date.parse('2026-11-18T00:00:00Z'), Date.parse('2026-11-20T02:00:00Z'));
    expect(at.map((x) => new Date(x).toISOString())).toEqual(['2026-11-20T01:00:00.000Z', '2026-11-19T01:00:00.000Z', '2026-11-18T01:00:00.000Z']);
  });

  it('finds a 9:00 AM run that never started, and forgets it once the run happens', async () => {
    const id = await activeWorkflow('Tenant Reminder (test)', { schemaVersion: 1, nodes: [n('s', 'trigger.schedule', daily9)], connections: [] });
    await publishedLongAgo(id);
    const wf = (await repos.workflows.get(id))!;
    // 20 Nov 2026, 10:00 AM Malaysia time: today's 9:00 AM and yesterday's are both missing.
    const now = Date.parse('2026-11-20T02:00:00Z');
    let missed = await findMissedRuns(ctx, [wf], now);
    expect(missed).toHaveLength(1);
    expect(missed[0]).toMatchObject({ workflowName: 'Tenant Reminder (test)', nodeId: 's', count: 2, scheduledFor: '2026-11-20T01:00:00.000Z' });

    // The timer catches up with today's run: only yesterday's is still missing.
    await runDueSchedules(ctx, { now, catchUpMs: 3 * 3_600_000, waitMs: 2000 });
    missed = await findMissedRuns(ctx, [wf], now);
    expect(missed[0]).toMatchObject({ count: 1, scheduledFor: '2026-11-19T01:00:00.000Z' });
  });

  it('a run started by hand after the missed time ("Run it now") clears the warning', async () => {
    const id = await activeWorkflow('Weekly check (test)', { schemaVersion: 1, nodes: [n('s', 'trigger.schedule', daily9)], connections: [] });
    await publishedLongAgo(id);
    const wf = (await repos.workflows.get(id))!;
    const r = await request(app).post(`/api/workflows/${id}/run`).set(as).send({ mode: 'published', triggerNodeId: 's' });
    expect(r.status).toBe(202);
    // "Now" is just after the manual run; every earlier occurrence is covered by it.
    expect(await findMissedRuns(ctx, [wf], Date.now() + 30 * 60_000)).toEqual([]);
  });
});

describe('GET /api/dashboard/attention', () => {
  it('reports a signed-out Google connection and the live workflows that use it', async () => {
    const cred = { credentialId: 'cred_gmail', name: 'Gmail account', provider: 'google_oauth', ownerId: 'boss', department: null, status: 'error', details: {}, encryptedSecretReference: 'x', lastTestedAt: null, lastTestResult: 'Google access was revoked or expired — reconnect the account', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
    await repos.credentials.create(cred as any);
    const def: WorkflowDefinition = { schemaVersion: 1, nodes: [n('m', 'trigger.manual'), n('g', 'comm.gmailSend', { to: 'a@b.com', subject: 's', body: 'b' }, { credentialId: 'cred_gmail' })], connections: [{ id: 'c', source: 'm', sourceHandle: 'main', target: 'g', targetHandle: 'main' }] };
    await activeWorkflow('Guest emails', def);
    const res = await request(app).get('/api/dashboard/attention').set(as);
    expect(res.status).toBe(200);
    const item = res.body.items.find((i: any) => i.title.includes('Gmail account'));
    expect(item).toMatchObject({ severity: 'urgent', title: '“Gmail account” is signed out' });
    expect(item.detail).toContain('Used by: Guest emails');
    expect(res.body.connections[0].usedBy.map((w: any) => w.name)).toEqual(['Guest emails']);
    expect(res.body.timer.kind).toBe('outside');
    expect(Array.isArray(res.body.upcoming)).toBe(true);
  });

  it('the Schedules page gets the timer, missed runs and each schedule\'s last run', async () => {
    const res = await request(app).get('/api/schedules').set(as);
    expect(res.status).toBe(200);
    expect(res.body.timer).toBeTruthy();
    expect(Array.isArray(res.body.missed)).toBe(true);
    expect(typeof res.body.lastRuns).toBe('object');
  });
});

describe('Firebase Next Number (safe lead counter)', () => {
  it('ten visitors at the same moment get ten different numbers', async () => {
    const sa = JSON.stringify({ type: 'service_account', project_id: 'widebed-pms', client_email: 'x@widebed-pms.iam.gserviceaccount.com', private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n' });
    const c = await request(app).post('/api/credentials/firebase').set(as).send({ name: 'PMS', serviceAccountJson: sa, allowedCollections: ['counters'] });
    expect(c.status).toBe(201);
    const access = await ctx.credentials.firestoreAccess(c.body.credentialId, null);
    fake.docs.set('counters/offlineInquiries', { next: 42, label: 'kept' });
    const got = await Promise.all(Array.from({ length: 10 }, () => access.nextNumber!('counters/offlineInquiries', 'next', 1)));
    expect([...got].sort((a, b) => a - b)).toEqual([42, 43, 44, 45, 46, 47, 48, 49, 50, 51]);
    expect(fake.docs.get('counters/offlineInquiries')).toEqual({ next: 52, label: 'kept' });
    // A peek (safe test) does not use a number up.
    expect(await access.nextNumber!('counters/offlineInquiries', 'next', 1, { peek: true })).toBe(52);
    expect(fake.docs.get('counters/offlineInquiries')!.next).toBe(52);
    // No counter yet: starts at the first number.
    expect(await access.nextNumber!('counters/newOne', 'next', 1)).toBe(1);
    expect(fake.docs.get('counters/newOne')).toEqual({ next: 2 });
    // The collection allow-list still applies.
    await expect(access.nextNumber!('other/x', 'next', 1)).rejects.toThrow(/not allowed/);
  });
});

describe('schedules in plain words', () => {
  it('reads simple cron patterns (e.g. from n8n imports) as sentences', async () => {
    const { describeCron, describeSchedule } = await import('@widebed/shared');
    expect(describeCron('0 9 * * *')).toBe('Every day at 9:00 AM');
    expect(describeCron('30 14 * * 1,4')).toBe('Every Monday and Thursday at 2:30 PM');
    expect(describeCron('0 10 25 * *')).toBe('On the 25th of every month at 10:00 AM');
    expect(describeCron('*/5 * * * *')).toBeNull();
    expect(describeSchedule({ mode: 'cron', cron: '*/5 * * * *' })).toBe('Cron “*/5 * * * *”');
  });
});

describe('Phase 2: Settings step and "Preview today\'s emails"', () => {
  it('a preview run sends nothing (even with Gmail signed out), uses the settings and says what would go out', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        n('m', 'trigger.manual'),
        n('s', 'data.settings', { settings: [{ key: 'copyTo', label: 'Copy to', kind: 'emails', value: 'ops@example.com; ops@example.com, cs@example.com' }, { key: 'days', kind: 'numbers', value: '7, 3, 1' }] }),
        // cred_gmail is signed out (status error), see the test above
        n('g', 'comm.gmailSend', { to: 'guest@example.com', cc: '{{ $json.settings.copyTo }}', subject: 'Hello', body: 'b', why: 'Rent due in {{ $json.settings.days[0] }} days' }, { credentialId: 'cred_gmail' }),
      ],
      connections: [
        { id: 'c1', source: 'm', sourceHandle: 'main', target: 's', targetHandle: 'main' },
        { id: 'c2', source: 's', sourceHandle: 'main', target: 'g', targetHandle: 'main' },
      ],
    };
    const id = (await request(app).post('/api/workflows').set(as).send({ name: 'Preview me' })).body.workflowId;
    expect((await request(app).put(`/api/workflows/${id}/draft`).set(as).send({ definition: def })).status).toBe(200);
    const run = await request(app).post(`/api/workflows/${id}/run`).set(as).send({ mode: 'draft', preview: true });
    expect(run.status).toBe(202);
    let e: any;
    for (let i = 0; i < 50; i++) {
      e = (await request(app).get(`/api/executions/${run.body.executionId}`).set(as)).body;
      if (e.status === 'success' || e.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(e.errorSummary).toBeNull();
    expect(e.status).toBe('success');
    expect(e.safeTest).toMatchObject({ dryRun: true });
    expect(e.summary).toBe('Preview: 1 email would go out. Nothing was sent and nothing was changed.');
    const g = e.steps.find((s: any) => s.nodeId === 'g');
    expect(g.outputData.preview[0]).toMatchObject({ to: 'guest@example.com', cc: 'ops@example.com, cs@example.com', notSent: true, why: 'Rent due in 7 days' });
  });

  it('a preview of the live version is refused (it would send for real)', async () => {
    const id = (await request(app).post('/api/workflows').set(as).send({ name: 'No live preview' })).body.workflowId;
    await request(app).put(`/api/workflows/${id}/draft`).set(as).send({ definition: { schemaVersion: 1, nodes: [n('m', 'trigger.manual')], connections: [] } });
    await request(app).post(`/api/workflows/${id}/publish`).set(as);
    const run = await request(app).post(`/api/workflows/${id}/run`).set(as).send({ mode: 'published', preview: true });
    expect(run.status).toBe(400);
    expect((await repos.executions.list({ workflowId: id }, 5)).items).toHaveLength(0);
  });
});
