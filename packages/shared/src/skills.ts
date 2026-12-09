/**
 * AI Skills — well-defined business capabilities an AI employee can discover and run.
 *
 * A Skill sits on top of the existing tool groups (`AgentTools`): it still needs the
 * underlying capability (e.g. `pms`) switched on for the AI employee, and still goes through
 * the same risk/approval gate every other tool does (see `apps/api/src/assistant/agent.ts`).
 * This file only holds the shape the frontend (Skills Library) and the allow-list on
 * `AgentTools.skills` need; the schemas and handlers are server-only (`apps/api/src/assistant/skills.ts`).
 */

import type { RiskLevel } from './approvals.js';

export type SkillCategory = 'bookings' | 'guest-communication' | 'operations' | 'finance' | 'automation';

export const SKILL_CATEGORY_LABELS: Record<SkillCategory, string> = {
  bookings: 'Bookings',
  'guest-communication': 'Guest communication',
  operations: 'Operations',
  finance: 'Finance',
  automation: 'Automation',
};

export type SkillStatus = 'active' | 'disabled';

/** What the Skills Library (and any "what can this AI employee do" screen) shows. Never the schemas or handler. */
export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  category: SkillCategory;
  version: number;
  status: SkillStatus;
  /** AgentTools groups this Skill needs switched on before an AI employee may use it. */
  requiredCapabilities: string[];
  /** The Skill's own risk level (read-only Skills are 1; a Skill that sends a message or writes data is higher). */
  risk: RiskLevel;
  /** Which system it touches, e.g. "PMS", "Guest messaging", "Workflows". */
  target: string;
}

/** `a` or `b` may be `'all'` (every skill) or a list of skill ids. Same shape as `AgentTools.websites`. */
export function intersectSkills(a: string[] | 'all', b: string[] | 'all'): string[] | 'all' {
  if (a === 'all') return b;
  if (b === 'all') return a;
  const bs = new Set(b);
  return a.filter((id) => bs.has(id));
}
