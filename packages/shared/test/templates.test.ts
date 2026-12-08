import { describe, expect, it } from 'vitest';
import { templateSafeDefinition } from '../src/templates.js';
import type { NodeDescriptor } from '../src/nodes.js';
import type { WorkflowDefinition } from '../src/workflow.js';

/**
 * Phase 2 F12 — a saved template must never keep a real connection id, whether it sits in the
 * node's own `credentialId` or in a credential-typed config field (e.g. the AI Chatbot's "Google
 * account", the HTTP Request node's "Sign in with"). `GET /templates` returns every saved template
 * to every caller, so a leftover id here is a cross-user credential leak, not just a UX nit.
 */

const chatbotDescriptor = { fields: [{ key: 'googleConnection', label: 'Google account', type: 'credential', credentialProvider: 'google_oauth' }] } as unknown as NodeDescriptor;
const httpDescriptor = { fields: [{ key: 'auth', label: 'Sign in with', type: 'credential', credentialProvider: 'api_key' }] } as unknown as NodeDescriptor;
const descriptorOf = (type: string) => (type === 'ai.chatbot' ? chatbotDescriptor : type === 'data.httpRequest' ? httpDescriptor : undefined);

describe('templateSafeDefinition — Phase 2 F12 (strip every credential reference, not just credentialId)', () => {
  it('clears the top-level credentialId, same as before', () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [{ id: 'n1', type: 'comm.gmailSend', name: 'Email', position: { x: 0, y: 0 }, config: {}, credentialId: 'cred-real-123' }],
      connections: [],
    };
    expect(templateSafeDefinition(def, descriptorOf).nodes[0]!.credentialId).toBeNull();
  });

  it('also clears a credential-typed config field declared on the node descriptor (the confirmed leak)', () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [{ id: 'n1', type: 'ai.chatbot', name: 'AI Chatbot', position: { x: 0, y: 0 }, config: { googleConnection: 'cred-google-real-456', instructions: 'Be nice' } }],
      connections: [],
    };
    const safe = templateSafeDefinition(def, descriptorOf);
    expect(safe.nodes[0]!.config!.googleConnection).toBe('');
    expect(safe.nodes[0]!.config!.instructions).toBe('Be nice'); // unrelated config is untouched
  });

  it('clears both the top-level credentialId AND a config-level connection on the same node', () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [{ id: 'n1', type: 'data.httpRequest', name: 'Call API', position: { x: 0, y: 0 }, config: { auth: 'cred-api-key-789', url: 'https://example.com' }, credentialId: 'cred-unused' }],
      connections: [],
    };
    const safe = templateSafeDefinition(def, descriptorOf);
    expect(safe.nodes[0]!.credentialId).toBeNull();
    expect(safe.nodes[0]!.config!.auth).toBe('');
    expect(safe.nodes[0]!.config!.url).toBe('https://example.com');
  });

  it('does not throw and leaves config untouched for a node type the registry does not know (descriptorOf returns undefined)', () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [{ id: 'n1', type: 'logic.filter', name: 'Filter', position: { x: 0, y: 0 }, config: { conditions: [] } }],
      connections: [],
    };
    expect(() => templateSafeDefinition(def, descriptorOf)).not.toThrow();
    expect(templateSafeDefinition(def, descriptorOf).nodes[0]!.config).toEqual({ conditions: [] });
  });

  it('does not mutate the original definition (returns a deep copy)', () => {
    const def: WorkflowDefinition = {
      schemaVersion: 1,
      nodes: [{ id: 'n1', type: 'ai.chatbot', name: 'AI Chatbot', position: { x: 0, y: 0 }, config: { googleConnection: 'cred-google-real' } }],
      connections: [],
    };
    templateSafeDefinition(def, descriptorOf);
    expect(def.nodes[0]!.config!.googleConnection).toBe('cred-google-real');
  });
});
