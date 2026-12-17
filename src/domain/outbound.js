// Creating outbound messages. Every send goes through here: a 'queued' row plus a message.send job, in the
// caller's transaction, so a message is never queued without its job (or the other way round).
import { enqueue } from './jobs.js';

export async function createOutbound(db, o) {
  const { rows } = await db.query(
    `INSERT INTO messages (conversation_id, contact_id, direction, source, kind, body, payload, template_name, campaign_id,
                           sent_by_user_id, idempotency_key, status)
     VALUES ($1, $2, 'out', $3, $4, $5, $6, $7, $8, $9, $10, 'queued')
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING *`,
    [o.conversationId, o.contactId, o.source, o.kind, o.body || '', o.payload, o.templateName || null, o.campaignId || null,
      o.userId || null, o.idempotencyKey || null],
  );
  if (!rows[0]) return null; // same idempotency key: already queued
  await enqueue(db, 'message.send', { messageId: rows[0].id }, { dedupeKey: `send:${rows[0].id}`, maxAttempts: 8 });
  await db.query('UPDATE conversations SET last_message_at = GREATEST(COALESCE(last_message_at, $2), $2), updated_at = now() WHERE id = $1',
    [o.conversationId, rows[0].created_at]);
  return rows[0];
}

export const textPayload = (to, body) => ({ to, type: 'text', text: { body, preview_url: true } });

/** Campaign of a given kind, created on first use (journeys, direct template sends, test copies). */
export async function systemCampaign(db, key, kind, templateName = null) {
  const { rows } = await db.query(
    `INSERT INTO campaigns (key, kind, template_name, status, name)
     VALUES ($1, $2, $3, 'done', $1)
     ON CONFLICT (key) DO UPDATE SET updated_at = campaigns.updated_at
     RETURNING id`,
    [key, kind, templateName],
  );
  return rows[0].id;
}
