import { Router } from 'express';
import { z } from 'zod';
import { addDevice, notifyDevices, removeDevice, vapidKeys } from '../../domain/push.js';
import { rateLimit, requireUser } from '../middleware/security.js';

export function pushRoutes(ctx) {
  const r = Router();
  const limit = rateLimit(ctx, 'push', { limit: 30, windowMs: 60_000, key: (req) => req.user?.id ?? req.ip });
  r.get('/push/key', requireUser, limit, async (req, res, next) => {
    try { res.json({ key: (await vapidKeys(ctx)).publicKey }); } catch (err) { next(err); }
  });
  r.post('/push/subscriptions', requireUser, limit, async (req, res, next) => {
    try {
      const b = z.object({ subscription: z.any(), device: z.string().max(200).optional() }).parse(req.body || {});
      res.json({ ok: true, devices: await addDevice(ctx, req.user.id, b.subscription, b.device) });
    } catch (err) { next(err); }
  });
  r.delete('/push/subscriptions', requireUser, limit, async (req, res, next) => {
    try { res.json({ ok: true, devices: await removeDevice(ctx, String(req.body?.endpoint || '')) }); } catch (err) { next(err); }
  });
  r.post('/push/test', requireUser, limit, async (req, res, next) => {
    try {
      const r2 = await notifyDevices(ctx, {
        title: ctx.brand.portalName, body: 'Notifications are on ✅ New WhatsApp messages will show up like this.',
        tag: 'wa-test', url: '/wa/chats.html', ts: Date.now(),
      }, { onlyEndpoint: String(req.body?.endpoint || '') });
      res.json({ ok: r2.sent > 0, ...r2 });
    } catch (err) { next(err); }
  });
  return r;
}
