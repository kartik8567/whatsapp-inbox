// WhatsApp Cloud API webhook.
//   GET  : Meta's one-time verification handshake (hub.verify_token must match WA_VERIFY_TOKEN).
//   POST : messages and delivery statuses. The signature is checked over the raw bytes, the event is stored
//          and a job queued in one statement, and Meta gets 200 at once; the worker does the rest.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import express, { Router } from 'express';

export function verifySignature(raw, header, secret) {
  if (!secret) return true; // only possible outside production (env validation requires the secret there)
  if (!header || !header.startsWith('sha256=')) return false;
  const want = Buffer.from(createHmac('sha256', secret).update(raw).digest('hex'));
  const got = Buffer.from(header.slice(7));
  return want.length === got.length && timingSafeEqual(want, got);
}

export function webhookRoutes(ctx) {
  const r = Router();
  r.get('/webhooks/whatsapp', (req, res) => {
    const token = String(ctx.env.WA_VERIFY_TOKEN || '');
    const ok = req.query['hub.mode'] === 'subscribe' && token !== '' && req.query['hub.verify_token'] === token;
    if (!ok) return res.status(403).type('text').send('forbidden');
    res.status(200).type('text').send(String(req.query['hub.challenge'] || ''));
  });

  r.post('/webhooks/whatsapp', express.raw({ type: () => true, limit: '2mb' }), async (req, res, next) => {
    try {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!verifySignature(raw, req.headers['x-hub-signature-256'], ctx.env.WA_APP_SECRET)) {
        req.log.warn('webhook signature mismatch');
        return res.status(401).type('text').send('bad signature');
      }
      let payload;
      try { payload = JSON.parse(raw.toString('utf8')); }
      catch { req.log.warn('webhook body is not JSON'); return res.status(200).type('text').send('ok'); }
      const sha = createHash('sha256').update(raw).digest('hex');
      const { rows } = await ctx.db.query(
        `WITH ev AS (
           INSERT INTO webhook_events (body_sha256, payload) VALUES ($1, $2)
           ON CONFLICT (body_sha256) DO NOTHING RETURNING id)
         INSERT INTO jobs (queue, payload, dedupe_key)
         SELECT 'webhook.process', jsonb_build_object('eventId', id), 'webhook:' || id FROM ev
         RETURNING id`,
        [sha, payload],
      );
      if (!rows[0]) req.log.info({ sha }, 'duplicate webhook delivery ignored');
      res.status(200).type('text').send('ok');
    } catch (err) { next(err); }
  });
  return r;
}
