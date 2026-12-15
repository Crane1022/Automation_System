import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition, WorkflowNode } from '@widebed/shared';
import { createDefaultRegistry, type NodeServices } from './helpers.js';
import { runWorkflow } from '../src/index.js';

/**
 * Milestone 3.3/3.4 — the comm.ghlMessage node must check `services.comms` before sending to a
 * phone number and log every attempt through it. This is the workflow-node half of the same
 * enforcement apps/api/test/skill-guest-reminder-consent.test.ts checks for the AI Skill half —
 * both call through the one `MessagingComplianceServices` the platform injects.
 */

const registry = createDefaultRegistry();
const node = (id: string, type: string, config: Record<string, unknown> = {}, extra: Partial<WorkflowNode> = {}): WorkflowNode => ({ id, type, name: id, position: { x: 0, y: 0 }, config, ...extra });
const edge = (source: string, target: string, sourceHandle = 'main', targetHandle = 'main') => ({ id: `${source}-${target}-${sourceHandle}`, source, sourceHandle, target, targetHandle });

const def: WorkflowDefinition = {
  schemaVersion: 1,
  nodes: [
    node('t', 'trigger.manual'),
    node('g', 'comm.ghlMessage', { channel: 'WhatsApp', to: 'phone', phone: '{{ $json.phone }}', name: 'Jane', locationId: 'loc_1', message: 'Hi', category: 'transactional', keepItem: false }, { credentialId: 'cred-1' }),
  ],
  connections: [edge('t', 'g')],
};

async function run(services: Partial<NodeServices>, items: unknown[] = [{ phone: '0123456789' }]) {
  return runWorkflow({
    executionId: 'e',
    workflowId: 'w',
    definition: def,
    registry,
    services: {
      http: { request: async (req) => (req.url.endsWith('/contacts/upsert') ? { status: 200, statusText: '', headers: {}, body: JSON.stringify({ contact: { id: 'c_1' } }), url: req.url } : { status: 200, statusText: '', headers: {}, body: JSON.stringify({ messageId: 'm_1' }), url: req.url }) },
      apiKey: async () => ({ name: 'GHL', headerName: 'Authorization', value: 'Bearer pit-test', allowedDomains: ['services.leadconnectorhq.com'] }),
      ...services,
    } as NodeServices,
    triggerItems: items.map((json) => ({ json: json as Record<string, unknown> })),
  });
}

describe('comm.ghlMessage — guest consent and communication audit (Milestone 3.3/3.4)', () => {
  it('sends normally and logs a "sent" entry when there is no opt-out on file', async () => {
    const calls: unknown[] = [];
    const r = await run({
      comms: {
        checkConsent: async () => ({ allowed: true }),
        logCommunication: async (e) => { calls.push(e); },
      },
    });
    expect(r.status).toBe('success');
    expect(r.outputs.g.main).toEqual([{ json: { messageId: 'm_1', conversationId: null, contactId: 'c_1', channel: 'WhatsApp' } }]);
    expect(calls).toEqual([{ recipient: '+60123456789', channel: 'WhatsApp', category: 'transactional', status: 'sent', messageId: 'm_1', source: { kind: 'node', name: 'comm.ghlMessage' } }]);
  });

  it('never calls GoHighLevel, and logs "blocked_optout", when the guest has opted out', async () => {
    let httpCalled = false;
    const calls: unknown[] = [];
    const r = await run({
      http: { request: async (req) => { httpCalled = true; return { status: 200, statusText: '', headers: {}, body: '{}', url: req.url }; } },
      comms: {
        checkConsent: async () => ({ allowed: false, reason: 'This guest has opted out of all messages on this channel' }),
        logCommunication: async (e) => { calls.push(e); },
      },
    });
    expect(r.status).toBe('success'); // a blocked send is not a node failure — it's a normal, handled outcome
    expect(httpCalled).toBe(false);
    expect(r.outputs.g.main).toEqual([{ json: { blocked: true, reason: 'This guest has opted out of all messages on this channel', channel: 'WhatsApp' } }]);
    expect(calls).toEqual([{ recipient: '+60123456789', channel: 'WhatsApp', category: 'transactional', status: 'blocked_optout', source: { kind: 'node', name: 'comm.ghlMessage' } }]);
  });

  it('logs "failed" (not "sent") when GoHighLevel itself rejects the message', async () => {
    const calls: unknown[] = [];
    const r = await run({
      http: { request: async (req) => (req.url.endsWith('/contacts/upsert') ? { status: 200, statusText: '', headers: {}, body: JSON.stringify({ contact: { id: 'c_1' } }), url: req.url } : { status: 422, statusText: '', headers: {}, body: JSON.stringify({ message: 'template required' }), url: req.url }) },
      comms: {
        checkConsent: async () => ({ allowed: true }),
        logCommunication: async (e) => { calls.push(e); },
      },
    });
    expect(r.status).toBe('failed');
    expect(calls).toEqual([{ recipient: '+60123456789', channel: 'WhatsApp', category: 'transactional', status: 'failed', source: { kind: 'node', name: 'comm.ghlMessage' } }]);
  });

  it('sends unchecked when sending to a bare contact ID (no phone to match against an opt-out)', async () => {
    const checked: unknown[] = [];
    const contactDef: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [node('t', 'trigger.manual'), node('g', 'comm.ghlMessage', { channel: 'SMS', to: 'contact', contactId: 'c_9', message: 'Hi', category: 'transactional', keepItem: false }, { credentialId: 'cred-1' })],
      connections: [edge('t', 'g')],
    };
    const r = await runWorkflow({
      executionId: 'e', workflowId: 'w', definition: contactDef, registry,
      services: {
        http: { request: async (req) => ({ status: 200, statusText: '', headers: {}, body: JSON.stringify({ messageId: 'm_3' }), url: req.url }) },
        apiKey: async () => ({ name: 'GHL', headerName: 'Authorization', value: 'Bearer pit-test', allowedDomains: ['services.leadconnectorhq.com'] }),
        comms: { checkConsent: async (...a) => { checked.push(a); return { allowed: true }; }, logCommunication: async () => {} },
      } as NodeServices,
      triggerItems: [{ json: {} }],
    });
    expect(r.status).toBe('success');
    expect(checked).toEqual([]); // consent is never even asked about — see the node's own "Message type" field help text
  });

  it('refuses to send (fails closed) when sending to a phone and no comms service is wired at all', async () => {
    let httpCalled = false;
    const r = await run({
      http: { request: async (req) => { httpCalled = true; return { status: 200, statusText: '', headers: {}, body: '{}', url: req.url }; } },
      comms: undefined,
    });
    expect(r.status).toBe('failed');
    expect(httpCalled).toBe(false); // never reached GoHighLevel — a missing compliance service is not "no opt-outs"
    expect(r.error?.code).toBe('COMMS_NOT_CONFIGURED');
  });

  it('never retries a failed send, even when the saved workflow sets an explicit retry policy', async () => {
    // comm.ghlMessage declares retryable: false specifically so a guest never gets the same
    // message twice; a saved node.retry config must not be able to override that (regression
    // test for the independent review's P4-01 finding).
    let sendAttempts = 0;
    const retryDef: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        node('t', 'trigger.manual'),
        node('g', 'comm.ghlMessage', { channel: 'WhatsApp', to: 'phone', phone: '0123456789', name: 'Jane', locationId: 'loc_1', message: 'Hi', category: 'transactional', keepItem: false }, { credentialId: 'cred-1', retry: { maxAttempts: 5, backoffMs: 0 } }),
      ],
      connections: [edge('t', 'g')],
    };
    const r = await runWorkflow({
      executionId: 'e', workflowId: 'w', definition: retryDef, registry,
      services: {
        http: {
          request: async (req) => {
            if (req.url.endsWith('/contacts/upsert')) return { status: 200, statusText: '', headers: {}, body: JSON.stringify({ contact: { id: 'c_1' } }), url: req.url };
            sendAttempts++;
            return { status: 503, statusText: '', headers: {}, body: JSON.stringify({ message: 'busy' }), url: req.url }; // looks retryable (5xx)
          },
        },
        apiKey: async () => ({ name: 'GHL', headerName: 'Authorization', value: 'Bearer pit-test', allowedDomains: ['services.leadconnectorhq.com'] }),
        comms: { checkConsent: async () => ({ allowed: true }), logCommunication: async () => {} },
      } as NodeServices,
      triggerItems: [{ json: {} }],
    });
    expect(r.status).toBe('failed');
    expect(sendAttempts).toBe(1); // exactly one attempt — the node.retry: {maxAttempts: 5} was not honoured
  });
});
