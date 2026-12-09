import { Router } from 'express';
import type { AppContext } from '../context.js';
import { ah } from '../middleware/errors.js';

/**
 * /api/skills — read-only catalogue of the registered AI Skills (Skills Library page).
 * Everyone signed in may browse it: it is metadata about what AI employees CAN do, never
 * a way to run one — running a Skill only ever happens inside a chat or task, through the
 * same risk/approval gate every other tool goes through.
 */
export function skillsRouter(ctx: AppContext) {
  const r = Router();
  r.get('/', ah(async (_req, res) => res.json({ items: ctx.skills.summaries() })));
  return r;
}
