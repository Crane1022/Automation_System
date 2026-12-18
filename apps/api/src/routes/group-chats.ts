import { Router } from 'express';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { ah } from '../middleware/errors.js';

/** /api/group-chats — AI Group Chat: 2-4 AI employees sharing one thread with the person and each other. */
export function groupChatsRouter(ctx: AppContext) {
  const r = Router();
  const svc = ctx.groupChats;

  r.get('/', ah(async (req, res) => res.json({ items: await svc.list(req.user!) })));
  r.post('/', ah(async (req, res) => {
    const body = z.object({ title: z.string().max(80).optional(), agentIds: z.array(z.string().max(100)).min(2).max(4) }).parse(req.body);
    res.status(201).json(await svc.create(req.user!, body.title, body.agentIds));
  }));
  r.get('/:id', ah(async (req, res) => res.json(await svc.get(req.user!, req.params.id))));
  r.patch('/:id', ah(async (req, res) => {
    const body = z.object({ title: z.string().max(200) }).parse(req.body);
    res.json(await svc.rename(req.user!, req.params.id, body.title));
  }));
  r.delete('/:id', ah(async (req, res) => {
    await svc.delete(req.user!, req.params.id);
    res.status(204).end();
  }));
  r.post('/:id/messages', ah(async (req, res) => {
    const body = z
      .object({ text: z.string().max(2000), respondentIds: z.array(z.string().max(100)).max(4).optional(), mode: z.enum(['discussion', 'individual']).optional() })
      .parse(req.body);
    res.status(202).json(await svc.send(req.user!, req.params.id, body.text, { respondentIds: body.respondentIds, mode: body.mode }));
  }));
  r.post('/:id/decision', ah(async (req, res) => {
    const body = z.object({ approve: z.boolean(), confirmWord: z.string().max(20).optional() }).parse(req.body);
    await svc.decide(req.user!, req.params.id, body.approve, body.confirmWord);
    await ctx.audit({ actorId: req.user!.uid, action: body.approve ? 'groupchat.approve' : 'groupchat.decline', resourceType: 'assistantChat', resourceId: req.params.id });
    res.status(202).json({ ok: true });
  }));
  r.post('/:id/stop', ah(async (req, res) => {
    await svc.stop(req.user!, req.params.id);
    res.json({ ok: true });
  }));
  r.post('/:id/retry', ah(async (req, res) => {
    res.status(202).json(await svc.retry(req.user!, req.params.id));
  }));

  return r;
}
