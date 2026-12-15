import { Router } from 'express';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { ah } from '../middleware/errors.js';

/**
 * /api/mochi — Mochi, the read-only in-app help guide. Every signed-in user can ask it questions;
 * it never exposes more than the signed-in user could already see (MochiService enforces that by
 * reusing the same permission-checked lookups the rest of the app uses), and it never runs an
 * action, so there is nothing here beyond "ask a question, get an answer".
 */
export function mochiRouter(ctx: AppContext) {
  const r = Router();

  r.post('/ask', ah(async (req, res) => {
    const { message } = z.object({ message: z.string().trim().min(1).max(2000) }).parse(req.body);
    res.json(await ctx.mochi.ask(req.user!, message));
  }));

  return r;
}
