import { Router } from 'express';
import { z } from 'zod';
import { queueReply, sendTemplateTo } from '../../domain/replies.js';
import { badRequest } from '../../lib/errors.js';
import { decodeCursor, page, pageQuery, waIdParam } from '../validate.js';
import { adminOrIntegration, rateLimit, requireUser } from '../middleware/security.js';

const replyBody = z.object({ text: z.string().trim().min(1, 'A message is needed.').max(4000, 'Messages can be at most 4000 characters.') });
const templateBody = z.object({
  template: z.string().regex(/^[a-z0-9_]+$/), language: z.string().max(15).default('en'),
  vars: z.array(z.string().max(1000)).max(20).default([]), mediaUrl: z.string().url().optional(),
  buttons: z.array(z.string().max(500)).max(3).default([]), name: z.string().max(120).optional(),
});
const idemKey = (req) => {
  const k = req.headers['idempotency-key'];
  if (k && !/^[\w.:-]{8,100}$/.test(k)) throw badRequest('Idempotency-Key must be 8-100 letters, digits, . : _ -');
  return k ? `${req.user ? `u${req.user.id}` : 'api'}:${k}` : null;
};

export function conversationRoutes(ctx) {
  const r = Router();
  const userOrIntegration = (req, res, next) => (req.user ? next() : adminOrIntegration(ctx)(req, res, next));

  r.get('/conversations', requireUser, async (req, res, next) => {
    try {
      const q = pageQuery.extend({ q: z.string().max(100).optional() }).parse(req.query);
      const cur = decodeCursor(q.cursor);
      const args = [q.limit + 1];
      let where = 'cv.last_message_at IS NOT NULL';
      if (cur) { args.push(cur.t, cur.id); where += ` AND (cv.last_message_at, cv.id) < ($${args.length - 1}, $${args.length})`; }
      if (q.q) { args.push(`%${q.q.toLowerCase()}%`); where += ` AND (lower(COALESCE(c.name, c.profile_name, '')) LIKE $${args.length} OR c.wa_id LIKE $${args.length})`; }
      const { rows } = await ctx.db.query(
        `SELECT cv.id, cv.last_message_at, cv.last_inbound_at, c.wa_id, COALESCE(c.name, c.profile_name) AS name, c.who, c.opted_out_at,
                (cv.last_inbound_at > now() - ($${args.length + 1} || ' hours')::interval) AS window_open,
                lm.body AS last_body, lm.direction AS last_direction, lm.status AS last_status
         FROM conversations cv JOIN contacts c ON c.id = cv.contact_id
         LEFT JOIN LATERAL (SELECT body, direction, status FROM messages WHERE conversation_id = cv.id ORDER BY created_at DESC, id DESC LIMIT 1) lm ON true
         WHERE ${where} ORDER BY cv.last_message_at DESC, cv.id DESC LIMIT $1`,
        [...args, String(ctx.messaging.replyWindowHours)]);
      res.json(page(rows, q.limit, 'last_message_at'));
    } catch (err) { next(err); }
  });

  r.get('/conversations/:waId/messages', requireUser, async (req, res, next) => {
    try {
      const waId = waIdParam.parse(req.params.waId);
      const q = pageQuery.parse(req.query);
      const cur = decodeCursor(q.cursor);
      const args = [waId, q.limit + 1];
      let extra = '';
      if (cur) { args.push(cur.t, cur.id); extra = ' AND (m.created_at, m.id) < ($3, $4)'; }
      const { rows } = await ctx.db.query(
        `SELECT m.id, m.direction, m.source, m.kind, m.body, m.status, m.wamid, m.template_name, m.error_code, m.error_title,
                m.created_at, m.sent_at, m.delivered_at, m.read_at, m.media_id, k.key AS campaign, u.name AS sent_by
         FROM messages m JOIN contacts c ON c.id = m.contact_id LEFT JOIN campaigns k ON k.id = COALESCE(m.campaign_id, m.credited_campaign_id)
         LEFT JOIN users u ON u.id = m.sent_by_user_id
         WHERE c.wa_id = $1${extra} ORDER BY m.created_at DESC, m.id DESC LIMIT $2`, args);
      res.json(page(rows, q.limit, 'created_at'));
    } catch (err) { next(err); }
  });

  r.post('/conversations/:waId/replies', requireUser,
    rateLimit(ctx, 'reply', { limit: 20, windowMs: 60_000, key: (req) => req.user.id }),
    async (req, res, next) => {
      try {
        const waId = String(req.params.waId).replace(/\D/g, '').slice(0, 16);
        if (waId.length < 7) return res.status(400).json({ error: 'A number and a message are needed.' });
        const { text } = replyBody.parse(req.body || {});
        const out = await queueReply(ctx, { waId, text, userId: req.user.id, idempotencyKey: idemKey(req) });
        res.status(out.replayed ? 200 : 202).json({ ok: true, ...out });
      } catch (err) { next(err); }
    });

  r.post('/conversations/:waId/templates', userOrIntegration,
    rateLimit(ctx, 'template', { limit: 60, windowMs: 60_000, key: (req) => req.user?.id ?? 'integration' }),
    async (req, res, next) => {
      try {
        const b = templateBody.parse(req.body || {});
        const out = await sendTemplateTo(ctx, { waId: req.params.waId, templateName: b.template, language: b.language, vars: b.vars,
          mediaUrl: b.mediaUrl, buttons: b.buttons, name: b.name, userId: req.user?.id, idempotencyKey: idemKey(req) });
        res.status(out.replayed ? 200 : 202).json({ ok: true, ...out });
      } catch (err) { next(err); }
    });
  return r;
}
