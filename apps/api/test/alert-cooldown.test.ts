import { describe, expect, it } from 'vitest';
import { DEFAULT_SYSTEM_SETTINGS } from '@widebed/shared';
import { createMemoryRepositories } from '../src/repositories/memory.js';
import { createFirestoreRepositories } from '../src/repositories/firestore.js';
import type { Repositories, StoredExecution } from '../src/repositories/types.js';
import type { CredentialService } from '../src/services/credential-service.js';
import { ALERT_RETRY_AFTER_MS, SystemService } from '../src/services/system-service.js';
import { createFakeFirestore } from './fake-firestore.js';

/**
 * Regression: the failure-alert cooldown used to live in each process's memory, so N workers
 * could send N emails for the same workflow per cooldown. It is now a shared, atomic lease.
 */

const COOLDOWN_MIN = 60;

function failedRun(id: string, workflowId: string): StoredExecution {
  return {
    executionId: id, workflowId, workflowName: 'Night audit', department: null, workflowVersion: 1, workflowVersionId: 'v',
    isTestRun: false, status: 'failed', triggerType: 'schedule', initiatedBy: null, idempotencyKey: null, retryOf: null,
    createdAt: new Date().toISOString(), startedAt: null, completedAt: new Date().toISOString(), duration: 1, errorSummary: 'Room list is empty',
    stepCount: 1, triggerItems: [], triggerNodeId: 's',
  } as StoredExecution;
}

async function setup(repos: Repositories, runs: number) {
  await repos.settings.set('system', { ...DEFAULT_SYSTEM_SETTINGS, alerts: { enabled: true, emails: ['ops@widebed.test'], credentialId: 'cred_google', cooldownMinutes: COOLDOWN_MIN } });
  for (let i = 0; i < runs; i++) await repos.executions.createIfAbsent(failedRun(`exe_${i}`, 'wf_1'));
}

/** One SystemService per "worker process", all sharing the same database. */
function workers(repos: Repositories, count: number, clock: { now: number }, send: (to: string[]) => Promise<void>) {
  const credentials = { sendSystemEmail: async (_c: string, to: string[]) => send(to) } as unknown as CredentialService;
  return Array.from({ length: count }, () => new SystemService({ repos, credentials, publicBaseUrl: 'https://automation.test', now: () => clock.now }));
}

const stores: [string, () => Repositories][] = [
  ['memory', () => createMemoryRepositories()],
  ['firestore (fake)', () => createFirestoreRepositories(createFakeFirestore().db, { retentionDays: 1 })],
];

for (const [name, make] of stores) {
  describe(`failure alert cooldown shared across workers: ${name}`, () => {
    it('sends exactly one email when several workers handle failures of one workflow at once', async () => {
      const repos = make();
      await setup(repos, 6);
      const clock = { now: Date.parse('2026-12-17T08:00:00Z') };
      let sent = 0;
      const ws = workers(repos, 3, clock, async () => {
        await new Promise((r) => setTimeout(r, 5)); // a slow mail server widens the race window
        sent++;
      });
      const results = await Promise.all(Array.from({ length: 6 }, (_, i) => ws[i % 3]!.onRunFailed(`exe_${i}`)));
      expect(results.filter((r) => r === 'sent')).toHaveLength(1);
      expect(results.filter((r) => r === 'skipped')).toHaveLength(5);
      expect(sent).toBe(1);

      // Still quiet just before the cooldown ends — on any worker.
      clock.now += COOLDOWN_MIN * 60_000 - 1;
      expect(await ws[2]!.onRunFailed('exe_0')).toBe('skipped');
      // After it expires, the next failure alerts again (once).
      clock.now += 1;
      const after = await Promise.all([ws[0]!.onRunFailed('exe_1'), ws[1]!.onRunFailed('exe_2')]);
      expect(after.sort()).toEqual(['sent', 'skipped']);
      expect(sent).toBe(2);
    });

    it('a failed send shortens the cooldown to the retry delay instead of the full period', async () => {
      const repos = make();
      await setup(repos, 3);
      const clock = { now: Date.parse('2026-12-17T08:00:00Z') };
      let fail = true;
      let sent = 0;
      const [a, b] = workers(repos, 2, clock, async () => {
        if (fail) throw new Error('Gmail: access was revoked');
        sent++;
      });
      expect(await a!.onRunFailed('exe_0')).toBe('error');
      // Within the retry delay: no hammering of the broken connection.
      clock.now += ALERT_RETRY_AFTER_MS - 1;
      expect(await b!.onRunFailed('exe_1')).toBe('skipped');
      // After the retry delay (far less than the 60 min cooldown) another worker tries again.
      clock.now += 1;
      fail = false;
      expect(await b!.onRunFailed('exe_1')).toBe('sent');
      expect(sent).toBe(1);
      // And that success starts a full cooldown.
      clock.now += ALERT_RETRY_AFTER_MS;
      expect(await a!.onRunFailed('exe_2')).toBe('skipped');
    });

    it('cooldowns are per workflow', async () => {
      const repos = make();
      await setup(repos, 1);
      await repos.executions.createIfAbsent(failedRun('exe_other', 'wf_2'));
      const clock = { now: Date.parse('2026-12-17T08:00:00Z') };
      let sent = 0;
      const [a, b] = workers(repos, 2, clock, async () => void sent++);
      expect(await Promise.all([a!.onRunFailed('exe_0'), b!.onRunFailed('exe_other')])).toEqual(['sent', 'sent']);
      expect(sent).toBe(2);
    });
  });
}
