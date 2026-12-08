import { describe, expect, it } from 'vitest';
import { effectiveTools, ownCapableTools } from '../src/agents.js';
import type { AgentTools } from '../src/agents.js';

/**
 * Phase 2 F13 — effectiveTools is the one place that intersects a helper's own tools with a
 * manager's, so the delegation dispatcher and any preview of a helper's capabilities read the
 * same answer and can't drift apart.
 */

const tools = (o: Partial<AgentTools> = {}): AgentTools => ({ memory: false, workflows: false, pms: false, browser: false, websites: 'all', ...o });

describe('effectiveTools — Phase 2 F13', () => {
  it('with no limit, returns the agent\'s own tools unchanged', () => {
    const own = tools({ workflows: true, pms: true });
    expect(effectiveTools(own, null)).toEqual(own);
    expect(effectiveTools(own)).toEqual(own);
  });

  it('never grants a boolean tool the limit does not also have (AND, not OR)', () => {
    const own = tools({ workflows: true, pms: true, browser: true });
    const limit = tools({ workflows: true, pms: false, browser: false });
    const eff = effectiveTools(own, limit);
    expect(eff.workflows).toBe(true);
    expect(eff.pms).toBe(false);
    expect(eff.browser).toBe(false);
  });

  it('knowledge defaults to on (undefined !== false) on both sides', () => {
    expect(effectiveTools(tools(), tools()).knowledge).not.toBe(false);
    expect(effectiveTools(tools({ knowledge: false }), tools()).knowledge).toBe(false);
    expect(effectiveTools(tools(), tools({ knowledge: false })).knowledge).toBe(false);
  });

  it('intersects the allowed-websites list both ways, and "all" never widens the other side', () => {
    expect(effectiveTools(tools({ websites: 'all' }), tools({ websites: ['a', 'b'] })).websites).toEqual(['a', 'b']);
    expect(effectiveTools(tools({ websites: ['a', 'b'] }), tools({ websites: 'all' })).websites).toEqual(['a', 'b']);
    expect(effectiveTools(tools({ websites: ['a', 'b', 'c'] }), tools({ websites: ['b', 'c', 'd'] })).websites).toEqual(['b', 'c']);
    expect(effectiveTools(tools({ websites: 'all' }), tools({ websites: 'all' })).websites).toBe('all');
  });

  it('never narrows memory — it is each AI employee\'s own, unrelated to what a manager can use', () => {
    const own = tools({ memory: true });
    const limit = tools({ memory: false });
    expect(effectiveTools(own, limit).memory).toBe(true);
  });
});

describe('ownCapableTools — Phase 2 F13 review fix (preview/enforcement must agree on the built-in bypass)', () => {
  it('keeps workflows/pms/browser on for the built-in agent even if its own profile turned them off', () => {
    const builtIn = ownCapableTools({ builtIn: true, tools: tools({ workflows: false, pms: false, browser: false }) });
    expect(builtIn.workflows).toBe(true);
    expect(builtIn.pms).toBe(true);
    expect(builtIn.browser).toBe(true);
  });

  it('leaves a non-built-in agent\'s own flags exactly as set', () => {
    const custom = ownCapableTools({ builtIn: false, tools: tools({ workflows: false, pms: true }) });
    expect(custom.workflows).toBe(false);
    expect(custom.pms).toBe(true);
  });

  it('feeding it into effectiveTools still requires the limit to also allow it — the bypass only ever widens the agent\'s own side', () => {
    const builtIn = { builtIn: true, tools: tools({ workflows: false }) };
    const limit = tools({ workflows: false }); // the manager itself has no workflows tool
    expect(effectiveTools(ownCapableTools(builtIn), limit).workflows).toBe(false);
  });
});
