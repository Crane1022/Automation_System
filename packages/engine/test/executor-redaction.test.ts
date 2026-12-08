import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { WorkflowDefinition } from '@widebed/shared';
import { NodeError, NodeRegistry, createSafeHttpClient, defineNode, manualTrigger } from '@widebed/nodes';
import { runWorkflow } from '../src/index.js';

const http = createSafeHttpClient({ allowPrivateNetworks: true, allowedPrivateHosts: [], maxResponseBytes: 1024, maxRedirects: 1, defaultTimeoutMs: 1000 });

/**
 * Phase 2A — F1: a thrown node error whose message echoes a credential-shaped value (the way some
 * provider error bodies do) must not land verbatim in step.error / RunResult.error.
 */

const throwingNode = defineNode({
  descriptor: {
    type: 'test.throws',
    version: 1,
    displayName: 'Throws',
    description: 'Test-only node that always fails with a configurable message.',
    category: 'data',
    icon: 'bug',
    isTrigger: false,
    inputs: [{ id: 'main' }],
    outputs: [{ id: 'main' }],
    fields: [],
    inputSchema: { description: 'test' },
    outputSchema: { description: 'test', example: [] },
    retryable: false,
    available: true,
    docs: 'Test-only node.',
  },
  configSchema: z.object({ message: z.string() }),
  async execute(ctx) {
    throw new NodeError(ctx.config.message, { code: 'TEST_FAIL' });
  },
});

function registry() {
  return new NodeRegistry().register(manualTrigger).register(throwingNode);
}

function workflowWithError(message: string): WorkflowDefinition {
  return {
    schemaVersion: 1,
    nodes: [
      { id: 't', type: 'trigger.manual', name: 'Start', position: { x: 0, y: 0 }, config: {} },
      { id: 'f', type: 'test.throws', name: 'Fails', position: { x: 1, y: 0 }, config: { message } },
    ],
    connections: [{ id: 'c1', source: 't', sourceHandle: 'main', target: 'f', targetHandle: 'main' }],
  };
}

describe('runWorkflow — step.error secret redaction (Phase 2A F1)', () => {
  it('redacts a credential-shaped value that follows a secret-looking label in a thrown error message', async () => {
    const res = await runWorkflow({
      executionId: 'e1',
      workflowId: 'w1',
      definition: workflowWithError('Invalid api key: sk-test-abc123xyz'),
      registry: registry(),
      services: { http },
    });
    expect(res.status).toBe('failed');
    expect(res.error?.message).not.toContain('sk-test-abc123xyz');
    expect(res.error?.message).toContain('[REDACTED]');
    expect(res.error?.message).toContain('Invalid api key'); // useful debugging context survives

    const step = res.steps.find((s) => s.nodeId === 'f')!;
    expect(step.error?.message).not.toContain('sk-test-abc123xyz');
    expect(step.error?.message).toContain('[REDACTED]');
  });

  it('redacts a token embedded after "token:" and after "password="', async () => {
    const res1 = await runWorkflow({ executionId: 'e2', workflowId: 'w1', definition: workflowWithError('token: abcdef123456 expired'), registry: registry(), services: { http } });
    expect(res1.error?.message).not.toContain('abcdef123456');

    const res2 = await runWorkflow({ executionId: 'e3', workflowId: 'w1', definition: workflowWithError('auth failed, password=Sup3rSecret9'), registry: registry(), services: { http } });
    expect(res2.error?.message).not.toContain('Sup3rSecret9');
  });

  it('leaves an ordinary error message untouched', async () => {
    const res = await runWorkflow({ executionId: 'e4', workflowId: 'w1', definition: workflowWithError('The booking was not found'), registry: registry(), services: { http } });
    expect(res.error?.message).toBe('The booking was not found');
  });

  it('does not over-redact ordinary prose that merely contains a secret-looking word', async () => {
    const res = await runWorkflow({ executionId: 'e5', workflowId: 'w1', definition: workflowWithError('The session token expired, please retry'), registry: registry(), services: { http } });
    // "expired" has no digit and isn't long enough to look secret-shaped, so it must survive untouched.
    expect(res.error?.message).toBe('The session token expired, please retry');
  });

  it('redacts a Bearer-scheme token even when a filler word sits between the label and "Bearer" (Phase 2A Finding 1)', async () => {
    const res = await runWorkflow({ executionId: 'e6', workflowId: 'w1', definition: workflowWithError('Authorization header was Bearer AKIAIOSFODNN7EXAMPLE'), registry: registry(), services: { http } });
    expect(res.error?.message).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(res.error?.message).toContain('[REDACTED]');
  });

  it('redacts a PEM private-key block (Phase 2A Finding 1)', async () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEA\n-----END PRIVATE KEY-----';
    const res = await runWorkflow({ executionId: 'e7', workflowId: 'w1', definition: workflowWithError(`Connection failed: ${pem}`), registry: registry(), services: { http } });
    expect(res.error?.message).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEA');
    expect(res.error?.message).toContain('[REDACTED]');
  });
});
