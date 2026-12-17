// Admin API: users, contacts, campaigns, templates, journeys, opt-outs, lead requests, business profile,
// queue health. These replace the Apps Script functions that were run by hand from the script editor.
import express, { Router } from 'express';
import { z } from 'zod';
import { createUser, hashPassword, validatePassword } from '../../domain/auth.js';
import { addRecipients, createCampaign, getCampaign, previewCampaign, retryLimited, startCampaign, stopCampaign, testCampaign } from '../../domain/campaigns.js';
import { addJourneyEvent, cancelJourney, journeySettings, setJourneyMode } from '../../domain/journeys.js';
import { submitTemplate, syncTemplates } from '../../domain/templates.js';
import { notFound } from '../../lib/errors.js';
import { tx } from '../../db/pool.js';
import { adminOrIntegration, requireAdmin, requireUser } from '../middleware/security.js';
import { decodeCursor, page, pageQuery, waIdParam } from '../validate.js';

const id = z.coerce.number().int().positive();
const templateName = z.string().regex(/^[a-z0-9_]{1,512}$/, 'Template names use a-z, 0-9 and _.');
const audienceRow = z.object({
  waId: z.string().max(30), name: z.string().max(120).optional(), segment: z.string().max(120).optional(), course: z.string().max(120).optional(),
  priority: z.string().max(40).optional(), city: z.string().max(80).optional(), notes: z.string().max(500).optional(), send: z.boolean().optional(),
});
const campaignBody = z.object({
  key: z.string().trim().min(1).max(120), name: z.string().max(120).optional(), about: z.string().max(500).optional(),
  kind: z.enum(['template', 'lead_list']).default('template'), templateName, language: z.string().max(15).default('en'),
  headerMediaUrl: z.string().url().optional(), bodyVars: z.array(z.string().max(200)).max(10).default(['{first}']),
  notBefore: z.coerce.date().optional(), notAfter: z.coerce.date().optional(), audience: z.array(audienceRow).max(50_000).default([]),
});

export function adminRoutes(ctx) {
  const r = Router();
  const integ = adminOrIntegration(ctx);

  // ---- users
  r.get('/users', requireAdmin, async (req, res, next) => {
    try { res.json({ items: (await ctx.db.query('SELECT id, email, name, role, disabled, created_at, last_login_at FROM users ORDER BY id')).rows }); } catch (err) { next(err); }
  });
  r.post('/users', requireAdmin, async (req, res, next) => {
    try {
      const b = z.object({ email: z.string().email(), name: z.string().min(1).max(80), role: z.enum(['agent', 'admin']).default('agent'), password: z.string() }).parse(req.body || {});
      res.status(201).json(await createUser(ctx.db, b));
    } catch (err) { next(err); }
  });
  r.patch('/users/:id', requireAdmin, async (req, res, next) => {
    try {
      const uid = id.parse(req.params.id);
      const b = z.object({ name: z.string().min(1).max(80).optional(), role: z.enum(['agent', 'admin']).optional(), disabled: z.boolean().optional(), password: z.string().optional() }).parse(req.body || {});
      if (b.password) validatePassword(b.password);
      const hash = b.password ? await hashPassword(b.password) : null;
      const out = await tx(ctx.db, async (db) => {
        const { rows } = await db.query(
          `UPDATE users SET name = COALESCE($2, name), role = COALESCE($3, role), disabled = COALESCE($4, disabled), password_hash = COALESCE($5, password_hash)
           WHERE id = $1 RETURNING id, email, name, role, disabled`, [uid, b.name, b.role, b.disabled, hash]);
        if (!rows[0]) throw notFound('User not found');
        if (b.disabled || b.password) await db.query('DELETE FROM sessions WHERE user_id = $1', [uid]); // sign them out everywhere
        return rows[0];
      });
      res.json(out);
    } catch (err) { next(err); }
  });

  // ---- contacts
  r.get('/contacts', requireUser, async (req, res, next) => {
    try {
      const q = pageQuery.extend({ q: z.string().max(100).optional(), optedOut: z.enum(['true', 'false']).optional() }).parse(req.query);
      const cur = decodeCursor(q.cursor);
      const args = [q.limit + 1];
      const where = ['true'];
      if (cur) { args.push(cur.t, cur.id); where.push(`(created_at, id) < ($${args.length - 1}, $${args.length})`); }
      if (q.q) { args.push(`%${q.q.toLowerCase()}%`); where.push(`(lower(COALESCE(name, profile_name, '')) LIKE $${args.length} OR wa_id LIKE $${args.length})`); }
      if (q.optedOut) where.push(q.optedOut === 'true' ? 'opted_out_at IS NOT NULL' : 'opted_out_at IS NULL');
      const { rows } = await ctx.db.query(`SELECT id, wa_id, name, profile_name, who, opted_out_at, created_at FROM contacts WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $1`, args);
      res.json(page(rows, q.limit, 'created_at'));
    } catch (err) { next(err); }
  });
  r.patch('/contacts/:waId', requireUser, async (req, res, next) => {
    try {
      const waId = waIdParam.parse(req.params.waId);
      const b = z.object({ name: z.string().max(120).optional(), who: z.string().max(300).optional() }).parse(req.body || {});
      const { rows } = await ctx.db.query('UPDATE contacts SET name = COALESCE($2, name), who = COALESCE($3, who), updated_at = now() WHERE wa_id = $1 RETURNING wa_id, name, who', [waId, b.name, b.who]);
      if (!rows[0]) throw notFound('Contact not found');
      res.json(rows[0]);
    } catch (err) { next(err); }
  });

  // ---- campaigns
  r.get('/campaigns', requireUser, async (req, res, next) => {
    try {
      const { rows } = await ctx.db.query(
        `SELECT k.*, s.sent, s.delivered, s.read, s.failed, s.queued,
                (SELECT count(*)::int FROM campaign_recipients r WHERE r.campaign_id = k.id) AS recipients
         FROM campaigns k LEFT JOIN LATERAL (
           SELECT count(*) FILTER (WHERE status IN ('sent','delivered','read'))::int AS sent, count(*) FILTER (WHERE status IN ('delivered','read'))::int AS delivered,
                  count(*) FILTER (WHERE status = 'read')::int AS read, count(*) FILTER (WHERE status = 'failed')::int AS failed,
                  count(*) FILTER (WHERE status IN ('queued','sending'))::int AS queued
           FROM messages m WHERE m.campaign_id = k.id) s ON true
         ORDER BY COALESCE(k.first_sent_at, k.created_at) DESC`);
      res.json({ items: rows });
    } catch (err) { next(err); }
  });
  r.post('/campaigns', requireAdmin, async (req, res, next) => {
    try { res.status(201).json(await createCampaign(ctx, campaignBody.parse(req.body || {}), req.user.id)); } catch (err) { next(err); }
  });
  r.get('/campaigns/:id', requireUser, async (req, res, next) => {
    try { res.json(await getCampaign(ctx.db, id.parse(req.params.id))); } catch (err) { next(err); }
  });
  r.patch('/campaigns/:id', requireAdmin, async (req, res, next) => {
    try {
      const b = z.object({ name: z.string().max(120).nullable().optional(), about: z.string().max(500).nullable().optional(), show: z.boolean().optional(),
        notBefore: z.coerce.date().nullable().optional(), notAfter: z.coerce.date().nullable().optional() }).parse(req.body || {});
      const { rows } = await ctx.db.query(
        `UPDATE campaigns SET name = CASE WHEN $2 THEN $3 ELSE name END, about = CASE WHEN $4 THEN $5 ELSE about END, show = COALESCE($6, show),
           not_before = CASE WHEN $7 THEN $8 ELSE not_before END, not_after = CASE WHEN $9 THEN $10 ELSE not_after END, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [id.parse(req.params.id), 'name' in b, b.name ?? null, 'about' in b, b.about ?? null, b.show ?? null, 'notBefore' in b, b.notBefore ?? null, 'notAfter' in b, b.notAfter ?? null]);
      if (!rows[0]) throw notFound('Campaign not found');
      res.json(rows[0]);
    } catch (err) { next(err); }
  });
  r.get('/campaigns/:id/recipients', requireUser, async (req, res, next) => {
    try {
      const cid = id.parse(req.params.id);
      const q = pageQuery.parse(req.query);
      const cur = decodeCursor(q.cursor);
      const { rows } = await ctx.db.query(
        `SELECT r.id, r.created_at, r.row_no, r.name, r.segment, r.course_interest, r.send, r.skip_reason, r.notes, r.reply_text, r.replied_at,
                c.wa_id, c.opted_out_at, m.status, m.error_code, m.error_title, m.sent_at, m.delivered_at, m.read_at
         FROM campaign_recipients r JOIN contacts c ON c.id = r.contact_id LEFT JOIN messages m ON m.id = r.message_id
         WHERE r.campaign_id = $1 ${cur ? 'AND (r.created_at, r.id) < ($3, $4)' : ''} ORDER BY r.created_at DESC, r.id DESC LIMIT $2`,
        cur ? [cid, q.limit + 1, cur.t, cur.id] : [cid, q.limit + 1]);
      res.json(page(rows, q.limit, 'created_at'));
    } catch (err) { next(err); }
  });
  r.post('/campaigns/:id/recipients', requireAdmin, async (req, res, next) => {
    try {
      const cid = id.parse(req.params.id);
      const audience = z.array(audienceRow).max(50_000).parse(req.body?.audience || []);
      await getCampaign(ctx.db, cid);
      res.json(await tx(ctx.db, (db) => addRecipients(db, cid, audience)));
    } catch (err) { next(err); }
  });
  r.post('/campaigns/:id/preview', requireAdmin, async (req, res, next) => {
    try { res.json(await previewCampaign(ctx, id.parse(req.params.id))); } catch (err) { next(err); }
  });
  r.post('/campaigns/:id/test', requireAdmin, async (req, res, next) => {
    try { res.status(202).json(await testCampaign(ctx, id.parse(req.params.id), req.body?.to)); } catch (err) { next(err); }
  });
  r.post('/campaigns/:id/start', requireAdmin, async (req, res, next) => {
    try { res.json(await startCampaign(ctx, id.parse(req.params.id))); } catch (err) { next(err); }
  });
  r.post('/campaigns/:id/stop', requireAdmin, async (req, res, next) => {
    try { res.json(await stopCampaign(ctx, id.parse(req.params.id))); } catch (err) { next(err); }
  });
  r.post('/campaigns/:id/retry-limited', requireAdmin, async (req, res, next) => {
    try { res.json(await retryLimited(ctx, id.parse(req.params.id))); } catch (err) { next(err); }
  });

  // ---- templates
  r.get('/templates', requireUser, async (req, res, next) => {
    try { res.json({ items: (await ctx.db.query('SELECT name, language, category, status, components, rejected_reason, synced_at, updated_at FROM templates ORDER BY name')).rows }); } catch (err) { next(err); }
  });
  r.post('/templates/sync', requireAdmin, async (req, res, next) => {
    try { res.json(await syncTemplates(ctx)); } catch (err) { next(err); }
  });
  r.post('/templates', requireAdmin, async (req, res, next) => {
    try {
      const b = z.object({
        name: templateName, language: z.string().max(15).default('en'), category: z.enum(['MARKETING', 'UTILITY', 'AUTHENTICATION']),
        components: z.array(z.record(z.string(), z.any())).min(1).max(10),
        headerExample: z.object({ base64: z.string().max(7_000_000), mimeType: z.enum(['image/jpeg', 'image/png', 'video/mp4', 'application/pdf']) }).optional(),
      }).parse(req.body || {});
      res.status(201).json(await submitTemplate(ctx, b));
    } catch (err) { next(err); }
  });

  // ---- journeys
  r.get('/journeys', requireAdmin, async (req, res, next) => {
    try {
      const q = pageQuery.extend({ status: z.enum(['queued', 'sent', 'skipped', 'failed', 'expired']).optional() }).parse(req.query);
      const cur = decodeCursor(q.cursor);
      const args = [q.limit + 1];
      const where = ['true'];
      if (q.status) { args.push(q.status); where.push(`status = $${args.length}`); }
      if (cur) { args.push(cur.t, cur.id); where.push(`(created_at, id) < ($${args.length - 1}, $${args.length})`); }
      const { rows } = await ctx.db.query(`SELECT * FROM journey_messages WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $1`, args);
      res.json({ settings: await journeySettings(ctx), ...page(rows, q.limit, 'created_at') });
    } catch (err) { next(err); }
  });
  r.put('/journeys/settings', requireAdmin, async (req, res, next) => {
    try { res.json(await setJourneyMode(ctx, z.object({ mode: z.enum(['off', 'test', 'live']), testTo: z.string().max(30).optional() }).parse(req.body || {}))); } catch (err) { next(err); }
  });
  r.post('/journeys/events', integ, async (req, res, next) => {
    try {
      const ev = z.object({
        key: z.string().min(1).max(200), template: templateName, to: z.string().max(30), name: z.string().max(120).optional(),
        vars: z.array(z.string().max(1000)).max(20).default([]), mediaUrl: z.string().url().optional(), buttons: z.array(z.string().max(500)).max(3).default([]),
        dueAt: z.coerce.date().optional(), detail: z.string().max(300).optional(),
      }).parse(req.body || {});
      const out = await addJourneyEvent(ctx, ev);
      res.status(out.queued ? 202 : 200).json(out);
    } catch (err) { next(err); }
  });
  r.post('/journeys/cancel', integ, async (req, res, next) => {
    try { res.json(await cancelJourney(ctx, z.object({ key: z.string().max(200).optional(), to: z.string().max(30).optional(), template: templateName.optional() }).parse(req.body || {}))); } catch (err) { next(err); }
  });

  // ---- opt-outs and lead requests
  r.get('/opt-outs', requireUser, async (req, res, next) => {
    try {
      res.json({ items: (await ctx.db.query(
        `SELECT o.created_at AS checked_at, c.wa_id, COALESCE(c.name, c.profile_name) AS name, o.their_text, o.asked_at, o.actions
         FROM opt_out_events o JOIN contacts c ON c.id = o.contact_id ORDER BY o.created_at DESC LIMIT 500`)).rows });
    } catch (err) { next(err); }
  });
  r.get('/lead-requests', requireUser, async (req, res, next) => {
    try {
      res.json({ items: (await ctx.db.query(
        `SELECT l.created_at, c.wa_id, COALESCE(c.name, c.profile_name) AS name, l.source, l.interest, l.notes
         FROM lead_requests l JOIN contacts c ON c.id = l.contact_id ORDER BY l.created_at DESC LIMIT 500`)).rows });
    } catch (err) { next(err); }
  });

  // ---- business profile (WaProfile.gs)
  r.get('/business-profile', requireAdmin, async (req, res, next) => {
    try { res.json(await ctx.wa.getBusinessProfile()); } catch (err) { next(err); }
  });
  r.put('/business-profile/photo', requireAdmin, express.raw({ type: ['image/png', 'image/jpeg'], limit: '5mb' }), async (req, res, next) => {
    try {
      if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Send the image as the body (image/png or image/jpeg).' });
      const handle = await ctx.wa.uploadForHandle(req.body, req.headers['content-type']);
      const result = await ctx.wa.updateBusinessProfile({ profile_picture_handle: handle });
      res.json({ ok: true, result, profile: await ctx.wa.getBusinessProfile() });
    } catch (err) { next(err); }
  });

  // ---- queue health
  r.get('/jobs/stats', requireAdmin, async (req, res, next) => {
    try {
      res.json({ items: (await ctx.db.query(
        `SELECT queue, status, count(*)::int AS n, min(run_at) FILTER (WHERE status = 'queued') AS oldest_ready
         FROM jobs GROUP BY queue, status ORDER BY queue, status`)).rows });
    } catch (err) { next(err); }
  });
  return r;
}
