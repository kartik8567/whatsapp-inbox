// Media files (photos, voice notes, documents) are fetched from WhatsApp once and kept in object storage:
// WhatsApp's own media URLs expire, and the team needs to open them later.
import { createHash } from 'node:crypto';
import { publish } from './events.js';

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'application/pdf': 'pdf' };

export async function downloadMedia(ctx, mediaId) {
  const { rows } = await ctx.db.query('SELECT * FROM media WHERE id = $1', [mediaId]);
  const md = rows[0];
  if (!md || md.status === 'stored') return 'nothing to do';
  try {
    const info = await ctx.wa.getMedia(md.wa_media_id);
    const bytes = await ctx.wa.downloadMedia(info.url);
    const sha = createHash('sha256').update(bytes).digest('hex');
    const expected = info.sha256 || md.sha256;
    if (expected && /^[0-9a-f]{64}$/i.test(expected) && expected.toLowerCase() !== sha) throw new Error('checksum mismatch');
    const mime = (info.mime_type || md.mime_type || 'application/octet-stream').split(';')[0];
    const d = new Date();
    const key = `media/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${md.wa_media_id.replace(/[^\w.-]/g, '_')}.${EXT[mime] || 'bin'}`;
    await ctx.storage.put(key, bytes, mime);
    await ctx.db.query(
      `UPDATE media SET status = 'stored', s3_key = $2, mime_type = $3, sha256 = $4, file_size = $5, stored_at = now(), error = NULL WHERE id = $1`,
      [md.id, key, mime, sha, bytes.length]);
    const who = await ctx.db.query('SELECT c.wa_id FROM messages m JOIN contacts c ON c.id = m.contact_id WHERE m.media_id = $1 LIMIT 1', [md.id]);
    if (who.rows[0]) await publish(ctx.db, 'media', { num: who.rows[0].wa_id });
    return 'stored';
  } catch (err) {
    await ctx.db.query(`UPDATE media SET error = $2 WHERE id = $1`, [md.id, String(err.message).slice(0, 300)]);
    if (err.retryable === false || /checksum|too large|refusing/.test(err.message)) {
      await ctx.db.query(`UPDATE media SET status = 'failed' WHERE id = $1`, [md.id]);
      return 'failed';
    }
    throw err;
  }
}
