import { z } from 'zod';
import { badRequest } from '../lib/errors.js';
import { toWaId } from '../lib/phone.js';

export const parse = (schema, value) => schema.parse(value);
export const waIdParam = z.string().transform((v, c) => {
  const w = toWaId(v);
  if (!w) { c.addIssue({ code: 'custom', message: 'A valid WhatsApp number is needed.' }); return z.NEVER; }
  return w;
});

// Keyset pagination: ?limit=&cursor= where the cursor is base64url("<iso time>|<id>") of the last item.
export const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(200).optional(),
});
export function decodeCursor(cursor) {
  if (!cursor) return null;
  try {
    const [t, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
    const d = new Date(t);
    if (Number.isNaN(d.getTime()) || !/^\d+$/.test(id)) throw new Error();
    return { t: d, id: Number(id) };
  } catch { throw badRequest('Invalid cursor'); }
}
export const encodeCursor = (t, id) => Buffer.from(`${new Date(t).toISOString()}|${id}`).toString('base64url');
export function page(rows, limit, timeKey) {
  const more = rows.length > limit;
  const items = more ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  return { items, nextCursor: more && last ? encodeCursor(last[timeKey], last.id) : null };
}
