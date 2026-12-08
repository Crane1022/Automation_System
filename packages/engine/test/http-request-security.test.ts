import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition, WorkflowNode } from '@widebed/shared';
import { createDefaultRegistry, type NodeServices } from './helpers.js';
import { runWorkflow } from '../src/index.js';

/**
 * P0 Issues 2 & 3 — the HTTP Request node must (a) refuse to accept a sensitive
 * header as plain workflow config, forcing credentials through the encrypted
 * "API key / token" connection instead, and (b) tell the safe-http client which
 * header carries that credential's secret so it is dropped on a cross-origin
 * redirect, whatever the header is named.
 */

const registry = createDefaultRegistry();

const node = (id: string, type: string, config: Record<string, unknown> = {}, extra: Partial<WorkflowNode> = {}): WorkflowNode => ({
  id,
  type,
  name: id,
  position: { x: 0, y: 0 },
  config,
  ...extra,
});
const edge = (source: string, target: string, sourceHandle = 'main', targetHandle = 'main') => ({
  id: `${source}-${target}-${sourceHandle}`,
  source,
  sourceHandle,
  target,
  targetHandle,
});

async function run(def: WorkflowDefinition, items: unknown[], services: Partial<NodeServices> = {}) {
  return runWorkflow({
    executionId: 'e',
    workflowId: 'w',
    definition: def,
    registry,
    services: { http: { request: async () => { throw new Error('no network in tests'); } }, ...services } as NodeServices,
    triggerItems: items.map((json) => ({ json: json as Record<string, unknown> })),
  });
}

describe('HTTP Request node — second-round Finding 1 (custom credential-shaped header names)', () => {
  // These are not on the exact SENSITIVE_HEADER_NAMES list — proving the schema rejects
  // by pattern, not just by matching a fixed enumerated set of names.
  const customNames = ['X-Internal-Auth-Token', 'X-Partner-Credential', 'Client-Session-Id', 'X-Signing-Key'];

  for (const name of customNames) {
    it(`blocks the workflow (pre-execution) when a plain header is named "${name}"`, async () => {
      const def: WorkflowDefinition = {
        schemaVersion: 1,
        nodes: [node('t', 'trigger.manual'), node('h', 'data.httpRequest', { url: 'http://127.0.0.1:1/x', headers: [{ key: name, value: 'secret' }] })],
        connections: [edge('t', 'h')],
      };
      await expect(run(def, [{}])).rejects.toThrow(/must come from a credential/);
    });
  }

  it('still accepts a header name that merely contains a risky substring (X-Idempotency-Key)', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [node('t', 'trigger.manual'), node('h', 'data.httpRequest', { url: 'http://127.0.0.1:1/x', headers: [{ key: 'X-Idempotency-Key', value: 'idem-123' }] })],
      connections: [edge('t', 'h')],
    };
    const r = await run(def, [{}], { http: { request: async (req) => ({ status: 200, statusText: 'OK', headers: {}, body: '{}', url: req.url }) } });
    expect(r.status).toBe('success');
  });
});

describe('HTTP Request node — P0 Issue 3 (config schema rejects sensitive headers)', () => {
  const sensitiveNames = ['Authorization', 'X-Api-Key', 'X-Auth-Token', 'Cookie', 'X-Goog-Api-Key', 'X-Amz-Security-Token'];

  for (const name of sensitiveNames) {
    it(`blocks the workflow (pre-execution) when a plain header is named "${name}"`, async () => {
      const def: WorkflowDefinition = {
        schemaVersion: 1,
        nodes: [node('t', 'trigger.manual'), node('h', 'data.httpRequest', { url: 'http://127.0.0.1:1/x', headers: [{ key: name, value: 'secret' }] })],
        connections: [edge('t', 'h')],
      };
      await expect(run(def, [{}])).rejects.toThrow(/Authorization.*must come from a credential/);
    });
  }

  it('accepts ordinary, non-sensitive headers', async () => {
    let received: Record<string, string> | undefined;
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [
        node('t', 'trigger.manual'),
        node('h', 'data.httpRequest', { url: 'http://127.0.0.1:1/x', headers: [{ key: 'X-Request-Id', value: 'abc' }] }),
      ],
      connections: [edge('t', 'h')],
    };
    const r = await run(def, [{}], {
      http: {
        request: async (req) => {
          received = req.headers;
          return { status: 200, statusText: 'OK', headers: {}, body: '{}', url: req.url };
        },
      },
    });
    expect(r.status).toBe('success');
    expect(received?.['X-Request-Id']).toBe('abc');
  });
});

describe('HTTP Request node — P0 Issue 2 (credentialHeaderNames wiring)', () => {
  it('tells the http client which header carries the credential secret, so it can be stripped on redirect', async () => {
    let received: { headers?: Record<string, string>; credentialHeaderNames?: string[] } | undefined;
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [node('t', 'trigger.manual'), node('h', 'data.httpRequest', { url: 'https://api.example.com/x', auth: 'cred-1' })],
      connections: [edge('t', 'h')],
    };
    const r = await run(def, [{}], {
      http: {
        request: async (req) => {
          received = req;
          return { status: 200, statusText: 'OK', headers: {}, body: '{}', url: req.url };
        },
      },
      apiKey: async (id: string) => {
        expect(id).toBe('cred-1');
        return { name: 'My Key', headerName: 'X-Service-Secret', value: 'top-secret-value', allowedDomains: ['api.example.com'] };
      },
    } as Partial<NodeServices>);
    expect(r.status).toBe('success');
    expect(received?.headers?.['X-Service-Secret']).toBe('top-secret-value');
    expect(received?.credentialHeaderNames).toEqual(['X-Service-Secret']);
  });

  it('refuses to send the key to a host not listed on the connection', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [node('t', 'trigger.manual'), node('h', 'data.httpRequest', { url: 'https://evil.example.com/x', auth: 'cred-1' })],
      connections: [edge('t', 'h')],
    };
    const r = await run(def, [{}], {
      apiKey: async () => ({ name: 'My Key', headerName: 'X-Service-Secret', value: 'top-secret-value', allowedDomains: ['api.example.com'] }),
    } as Partial<NodeServices>);
    expect(r.status).toBe('failed');
    expect(r.error?.code).toBe('KEY_HOST_BLOCKED');
  });

  it('omits credentialHeaderNames entirely when no credential is used', async () => {
    let received: { credentialHeaderNames?: string[] } | undefined;
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [node('t', 'trigger.manual'), node('h', 'data.httpRequest', { url: 'https://api.example.com/x' })],
      connections: [edge('t', 'h')],
    };
    const r = await run(def, [{}], {
      http: {
        request: async (req) => {
          received = req;
          return { status: 200, statusText: 'OK', headers: {}, body: '{}', url: req.url };
        },
      },
    });
    expect(r.status).toBe('success');
    expect(received?.credentialHeaderNames).toBeUndefined();
  });
});

describe('HTTP Request node — Phase 2 F9 (URL query-string secret redaction)', () => {
  it('redacts a secret-shaped query param name in the "Invalid URL" error message', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [node('t', 'trigger.manual'), node('h', 'data.httpRequest', { url: 'not a url?api_key=sk-secret123456' })],
      connections: [edge('t', 'h')],
    };
    const r = await run(def, [{}]);
    expect(r.status).toBe('failed');
    expect(r.error?.message).not.toContain('sk-secret123456');
    expect(r.error?.message).toContain('[REDACTED]');
    expect(r.error?.message).toContain('api_key='); // the param name itself stays, only the value is hidden
  });

  it('does not touch an ordinary, non-sensitive query param in the same error', async () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [node('t', 'trigger.manual'), node('h', 'data.httpRequest', { url: 'not a url?page=2&sort=name' })],
      connections: [edge('t', 'h')],
    };
    const r = await run(def, [{}]);
    expect(r.status).toBe('failed');
    expect(r.error?.message).toContain('page=2');
    expect(r.error?.message).toContain('sort=name');
  });
});
