// Agent replies (free-form, only inside the 24-hour window) and one-off template sends (any time).
import { tx } from '../db/pool.js';
import { conflict, notFound, badRequest } from '../lib/errors.js';
import { startsWithAny, toWaId } from '../lib/phone.js';
import { ensureConversation, upsertContact } from './contacts.js';
import { publish } from './events.js';
import { createOutbound, systemCampaign, textPayload } from './outbound.js';
import { buildTemplatePayload, renderBody } from './templatePayload.js';

export async function queueReply(ctx, { waId, text, userId, idempotencyKey }) {
  return tx(ctx.db, async (db) => {
    if (idempotencyKey) {
      const prior = await db.query('SELECT id, status FROM messages WHERE idempotency_key = $1', [idempotencyKey]);
      if (prior.rows[0]) return { ...prior.rows[0], replayed: true };
    }
    const { rows } = await db.query(
      `SELECT c.id AS contact_id, c.wa_id, cv.id AS conversation_id, cv.last_inbound_at
       FROM contacts c JOIN conversations cv ON cv.contact_id = c.id WHERE c.wa_id = $1 FOR UPDATE OF cv`,
      [waId],
    );
    const c = rows[0];
    if (!c || !c.last_inbound_at) throw notFound('No message from that number in the Inbox');
    if (Date.now() - new Date(c.last_inbound_at).getTime() > ctx.messaging.replyWindowHours * 3600_000) {
      throw conflict('The 24-hour reply window has closed', 'window_closed');
    }
    const msg = await createOutbound(db, {
      conversationId: c.conversation_id, contactId: c.contact_id, source: 'agent', kind: 'text', body: text,
      payload: textPayload(c.wa_id, text), userId, idempotencyKey,
    });
    if (!msg) {
      const again = await db.query('SELECT id, status FROM messages WHERE idempotency_key = $1', [idempotencyKey]);
      return { ...again.rows[0], replayed: true };
    }
    await db.query('UPDATE conversations SET suggested_reply = NULL WHERE id = $1', [c.conversation_id]);
    await publish(db, 'message', { num: c.wa_id, direction: 'out' });
    return { id: msg.id, status: msg.status };
  });
}

/** Approved template to one person; allowed outside the 24-hour window. */
export async function sendTemplateTo(ctx, { waId: raw, templateName, language = 'en', vars = [], mediaUrl = null, buttons = [], name = null, userId = null, idempotencyKey = null }) {
  const waId = toWaId(raw);
  if (!waId) throw badRequest('That WhatsApp number is not valid.');
  return tx(ctx.db, async (db) => {
    const t = (await db.query('SELECT * FROM templates WHERE name = $1 AND language = $2', [templateName, language])).rows[0];
    if (!t) throw notFound(`Template ${templateName} (${language}) not found. Sync templates first.`);
    if (t.status !== 'APPROVED') throw conflict(`Template ${templateName} is ${t.status}, not APPROVED.`, 'template_not_approved');
    const contact = await upsertContact(db, { waId, name });
    if (contact.opted_out_at && t.category === 'MARKETING') throw conflict('This person asked to stop; marketing templates are blocked.', 'opted_out');
    if (t.category === 'MARKETING' && startsWithAny(waId, ctx.messaging.marketingBlockedPrefixes)) {
      throw conflict('Marketing templates are not delivered to this country code.', 'marketing_blocked');
    }
    const conv = await ensureConversation(db, contact.id);
    const campaignId = await systemCampaign(db, 'Direct templates', 'direct');
    const msg = await createOutbound(db, {
      conversationId: conv.id, contactId: contact.id, source: 'api', kind: 'template', templateName: t.name, campaignId,
      body: renderBody(t.components, vars), payload: buildTemplatePayload({ to: waId, template: t, vars, mediaUrl, buttons }), userId, idempotencyKey,
    });
    await publish(db, 'message', { num: waId, direction: 'out' });
    return msg ? { id: msg.id, status: msg.status } : { replayed: true };
  });
}
