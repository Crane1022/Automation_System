import { afterEach, describe, expect, it } from 'vitest';
import { gmailSend, gmailSendPace } from '../src/nodes/gmail.js';
import type { SafeHttpRequest } from '../src/http/safe-http.js';

/**
 * Google's per-minute sending limit ("Quota exceeded for quota metric 'Total Query Cost' …").
 * A refused email was not sent, so the step waits and sends that same email again; any other
 * failure (a 5xx, where the email may have gone out) is never re-sent.
 */
const QUOTA = {
  status: 403,
  body: {
    error: {
      code: 403,
      message: "Quota exceeded for quota metric 'Total Query Cost' and limit 'Units per minute per user' of service 'gmail.googleapis.com' for consumer 'project_number:1'.",
      errors: [{ reason: 'rateLimitExceeded' }],
    },
  },
};

function run(answers: Array<{ status: number; body: unknown }>, items = 3) {
  const calls: SafeHttpRequest[] = [];
  const logs: string[] = [];
  let n = 0;
  const ctx: any = {
    node: { id: 'n1', type: 'comm.gmailSend', name: 'Email', credentialId: 'cred_g', position: { x: 0, y: 0 }, config: {} },
    config: { to: 'ops@example.com', subject: 'Booking {{ i }}', body: 'Hi', format: 'text', keepItem: false },
    items: Array.from({ length: items }, (_, i) => ({ json: { i } })),
    resolve: (v: unknown) => v,
    log: (m: string) => logs.push(m),
    services: {
      googleToken: async () => ({ accessToken: 't', email: 'support@example.com' }),
      http: {
        async request(req: SafeHttpRequest) {
          calls.push(req);
          const a = answers[n++] ?? { status: 200, body: { id: `m${n}`, threadId: `t${n}` } };
          return { status: a.status, statusText: '', headers: {}, body: JSON.stringify(a.body), url: req.url };
        },
      },
    },
  };
  return { out: gmailSend.execute(ctx), calls, logs };
}

const before = { ...gmailSendPace, waitsMs: [...gmailSendPace.waitsMs] };
afterEach(() => Object.assign(gmailSendPace, before));

describe('Gmail Send Email — Google sending limit', () => {
  it('waits and sends the refused email again, then carries on with the rest', async () => {
    Object.assign(gmailSendPace, { gapMs: 0, waitsMs: [0, 0, 0, 0] });
    const { out, calls, logs } = run([{ status: 200, body: { id: 'a', threadId: 'a' } }, QUOTA, QUOTA]);
    const res = (await out) as any;
    expect(res.outputs.main).toHaveLength(3); // every email sent exactly once
    expect(calls).toHaveLength(5); // email 2 was refused twice, then sent
    expect(logs.filter((l) => l.includes('sending email 2 of 3 again (it was not sent)'))).toHaveLength(2);
  });

  it('stops with a clear message after waiting about 2 minutes, saying how many went out', async () => {
    Object.assign(gmailSendPace, { gapMs: 0, waitsMs: [0, 0] });
    const { out, calls } = run([{ status: 200, body: { id: 'a', threadId: 'a' } }, QUOTA, QUOTA, QUOTA]);
    await expect(out).rejects.toMatchObject({ code: 'GMAIL_RATE_LIMIT', message: expect.stringMatching(/1 of 3 emails were sent; email 2 and the rest were not/) });
    expect(calls).toHaveLength(4);
  });

  it('never re-sends after a server error, where the email may already have gone out', async () => {
    Object.assign(gmailSendPace, { gapMs: 0, waitsMs: [0, 0, 0, 0] });
    const { out, calls } = run([{ status: 503, body: { error: { message: 'Backend Error' } } }]);
    await expect(out).rejects.toMatchObject({ code: 'GMAIL_ERROR' });
    expect(calls).toHaveLength(1);
  });

  it('says how many emails went out when a later one fails for another reason', async () => {
    Object.assign(gmailSendPace, { gapMs: 0, waitsMs: [0, 0, 0, 0] });
    const { out } = run([{ status: 200, body: { id: 'a', threadId: 'a' } }, { status: 200, body: { id: 'b', threadId: 'b' } }, { status: 400, body: { error: { message: 'Invalid To header' } } }]);
    await expect(out).rejects.toMatchObject({ message: 'Gmail: Invalid To header — 2 of 3 emails were sent before this; the rest were not.' });
  });

  it('pauses between emails of a batch (not before the first)', async () => {
    Object.assign(gmailSendPace, { gapMs: 40, waitsMs: [0] });
    const t0 = Date.now();
    await run([], 3).out;
    expect(Date.now() - t0).toBeGreaterThanOrEqual(75);
  });
});
