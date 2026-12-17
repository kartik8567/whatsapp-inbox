import { Router } from 'express';
import { notFound } from '../../lib/errors.js';
import { rateLimit, requireUser } from '../middleware/security.js';

const INLINE = /^(image\/(jpeg|png|webp|gif)|audio\/|video\/|application\/pdf)/;

export function portalRoutes(ctx, { view, sse }) {
  const r = Router();
  const perUser = (req) => req.user?.id ?? req.ip;

  // The dashboard/chats read model (see domain/portalView.js). Cached until data changes.
  r.get('/portal/view', requireUser, rateLimit(ctx, 'view', { limit: 60, windowMs: 60_000, key: perUser }), async (req, res, next) => {
    try {
      const v = await view.get({ fresh: req.query.fresh === '1' });
      const etag = `W/"v${v.version}"`;
      res.setHeader('cache-control', 'no-store');
      res.setHeader('etag', etag);
      if (req.headers['if-none-match'] === etag) return res.status(304).end();
      res.type('application/json').send(v.json);
    } catch (err) { next(err); }
  });

  r.get('/events', requireUser, (req, res) => sse.handler(req, res));

  r.get('/media/:id', requireUser, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) throw notFound();
      const { rows } = await ctx.db.query(`SELECT s3_key, mime_type, filename FROM media WHERE id = $1 AND status = 'stored'`, [id]);
      if (!rows[0]) throw notFound('File not found');
      const obj = await ctx.storage.get(rows[0].s3_key);
      const mime = rows[0].mime_type || 'application/octet-stream';
      res.setHeader('content-type', mime);
      if (obj.contentLength) res.setHeader('content-length', String(obj.contentLength));
      res.setHeader('cache-control', 'private, max-age=86400');
      const name = (rows[0].filename || rows[0].s3_key.split('/').pop()).replace(/[^\w.-]/g, '_');
      res.setHeader('content-disposition', `${INLINE.test(mime) ? 'inline' : 'attachment'}; filename="${name}"`);
      obj.stream.on('error', next).pipe(res);
    } catch (err) { next(err); }
  });
  return r;
}
