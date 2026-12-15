import { Router } from 'express';
import { z } from 'zod';
import { hasPermission } from '@widebed/shared';
import type { AppContext } from '../context.js';
import { ah } from '../middleware/errors.js';
import { forbidden } from '../lib/http-error.js';

/**
 * /api/comms — guest-messaging opt-out (Milestone 3.3) and communication audit (Milestone 3.4).
 * Both the comm.ghlMessage workflow node and the send_guest_reminder AI Skill enforce and log
 * through the same CommsComplianceService (apps/api/src/services/comms-compliance.ts); this
 * router is just the admin view onto that one store.
 */
export function commsRouter(ctx: AppContext) {
  const r = Router();
  const manage = (req: { user?: any }) => {
    if (!hasPermission(req.user, 'comms.manage')) throw forbidden('Only IT Admins and Admins manage guest-messaging consent');
  };

  r.get('/history', ah(async (req, res) => {
    manage(req);
    const phone = z.string().trim().min(5).parse(req.query.phone);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const items = await ctx.comms.listHistory(phone, limit);
    res.json({ items });
  }));

  r.get('/opt-outs', ah(async (req, res) => {
    manage(req);
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const items = await ctx.repos.commsConsent.list(limit);
    res.json({ items });
  }));

  const optOutBody = z.object({ phone: z.string().trim().min(5), channel: z.string().trim().min(1), scope: z.enum(['all', 'marketing']) });
  r.post('/opt-out', ah(async (req, res) => {
    manage(req);
    const body = optOutBody.parse(req.body);
    await ctx.comms.setOptOut(body.phone, body.channel, body.scope, `admin:${req.user!.uid}`, req.user!.uid);
    await ctx.audit({ actorId: req.user!.uid, action: 'comms.optOut', resourceType: 'commsConsent', resourceId: null, metadata: { channel: body.channel, scope: body.scope } });
    res.status(204).end();
  }));

  const optInBody = z.object({ phone: z.string().trim().min(5), channel: z.string().trim().min(1) });
  r.post('/opt-in', ah(async (req, res) => {
    manage(req);
    const body = optInBody.parse(req.body);
    await ctx.comms.setOptOut(body.phone, body.channel, null, `admin:${req.user!.uid}`, req.user!.uid);
    await ctx.audit({ actorId: req.user!.uid, action: 'comms.optIn', resourceType: 'commsConsent', resourceId: null, metadata: { channel: body.channel } });
    res.status(204).end();
  }));

  return r;
}
