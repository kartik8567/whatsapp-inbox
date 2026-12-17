// Webhook processing (runs in the worker). One transaction per message / status so a retry after a crash
// only redoes what didn't commit; UNIQUE keys on wamid and (wamid, status) make repeats harmless.
import { tx } from '../db/pool.js';
import { RetryableError } from '../lib/errors.js';
import { intentOf, isOptOut } from '../lib/intents.js';
import { autoReplyAllowed } from './autoreplyPolicy.js';
import { replyFor, displayText } from './autoreply.js';
import { creditFor, ensureConversation, upsertContact } from './contacts.js';
import { publish } from './events.js';
import { enqueue } from './jobs.js';
import { optOut } from './optout.js';
import { createOutbound } from './outbound.js';
import { parseWebhook } from './parse.js';

export async function processWebhookEvent(ctx, eventId) {
  const { rows } = await ctx.db.query('SELECT payload, processed_at FROM webhook_events WHERE id = $1', [eventId]);
  if (!rows[0] || rows[0].processed_at) return { skipped: true };
  const { messages, statuses } = parseWebhook(rows[0].payload);
  let inbound = 0;
  for (const m of messages) if (await handleInbound(ctx, m)) inbound++;
  for (const s of statuses) await handleStatus(ctx, s);
  await ctx.db.query('UPDATE webhook_events SET processed_at = now() WHERE id = $1', [eventId]);
  return { inbound, statuses: statuses.length };
}

export async function handleInbound(ctx, m) {
  const after = [];
  const stored = await tx(ctx.db, async (db) => {
    const contact = await upsertContact(db, { waId: m.from, profileName: m.name });
    const conv = await ensureConversation(db, contact.id);
    const credit = await creditFor(db, { contactId: contact.id, contextWamid: m.context, at: m.at });

    let mediaId = null;
    if (m.media?.id) {
      const md = await db.query(
        `INSERT INTO media (wa_media_id, mime_type, sha256, filename) VALUES ($1, $2, $3, $4)
         ON CONFLICT (wa_media_id) DO UPDATE SET wa_media_id = EXCLUDED.wa_media_id RETURNING id, status`,
        [m.media.id, m.media.mime, m.media.sha256, m.media.filename],
      );
      mediaId = md.rows[0].id;
    }

    const ins = await db.query(
      `INSERT INTO messages (conversation_id, contact_id, direction, source, kind, body, wamid, context_wamid,
                             credited_campaign_id, credit_how, media_id, status, created_at)
       VALUES ($1, $2, 'in', 'inbound', $3, $4, $5, $6, $7, $8, $9, 'received', $10)
       ON CONFLICT (wamid) DO NOTHING RETURNING id`,
      [conv.id, contact.id, m.kind, m.text, m.wamid, m.context, credit.campaignId, credit.how, mediaId, m.at],
    );
    if (!ins.rows[0]) return null; // a retry of a message we already have
    const messageId = ins.rows[0].id;

    await db.query(
      `UPDATE conversations SET last_inbound_at = GREATEST(COALESCE(last_inbound_at, $2), $2),
         last_message_at = GREATEST(COALESCE(last_message_at, $2), $2), suggested_reply = NULL, updated_at = now()
       WHERE id = $1`,
      [conv.id, m.at],
    );
    if (credit.campaignId) {
      await db.query(
        `UPDATE campaign_recipients SET reply_text = $3, replied_at = $4, updated_at = now()
         WHERE campaign_id = $1 AND contact_id = $2 AND (replied_at IS NULL OR replied_at <= $4)`,
        [credit.campaignId, contact.id, m.text.slice(0, 500), m.at],
      );
    }

    const intent = intentOf(m.intentText || m.text);
    const wantsStop = intent === 'stop' || isOptOut(m.text);
    if (wantsStop) {
      const actions = await optOut(db, { contact, messageId, text: m.text, at: m.at, brandTz: ctx.brand.timezone });
      if (actions) after.push(() => ctx.notifier.notify('contact.opted_out', { waId: contact.wa_id, name: contact.name || contact.profile_name, message: m.text, actions }));
    }
    if (intent === 'advisor') {
      const lr = await db.query(
        `INSERT INTO lead_requests (contact_id, message_id, source, interest, notes) VALUES ($1, $2, 'whatsapp-bot', $3, $4)
         ON CONFLICT (message_id) DO NOTHING RETURNING id`,
        [contact.id, messageId, `${ctx.autoreply.event.tag}: wants an advisor`, `WhatsApp: ${m.text}`.slice(0, 500)],
      );
      if (lr.rows[0]) after.push(() => ctx.notifier.notify('lead.advisor_requested', { waId: contact.wa_id, name: m.name || contact.name, message: m.text }));
    }

    if (mediaId) await enqueue(db, 'media.download', { mediaId }, { dedupeKey: `media:${mediaId}` });
    await enqueue(db, 'push.notify', { messageId }, { dedupeKey: `push:${messageId}`, maxAttempts: 3 });
    if (!wantsStop) await enqueue(db, 'reply.suggest', { conversationId: conv.id, messageId }, { dedupeKey: `suggest:${messageId}`, maxAttempts: 3 });

    if (await autoReplyAllowed(db, ctx, { contact, conv, intent, at: m.at })) {
      const msg = replyFor(intent, m.name || contact.name, { event: ctx.autoreply.event, brand: ctx.brand });
      await createOutbound(db, {
        conversationId: conv.id, contactId: contact.id, source: 'auto_reply', kind: msg.type === 'text' ? 'text' : 'interactive',
        body: displayText(msg), payload: { to: contact.wa_id, ...msg }, idempotencyKey: `auto:${messageId}`,
      });
    }
    await publish(db, 'message', { num: contact.wa_id, direction: 'in' });
    return messageId;
  });
  for (const fn of after) await fn().catch((err) => ctx.log.warn({ err }, 'after-commit notify failed'));
  return stored;
}

const RANK = ['queued', 'sending', 'sent', 'delivered', 'read'];

export async function handleStatus(ctx, s) {
  if (!['sent', 'delivered', 'read', 'failed'].includes(s.status)) return false;
  return tx(ctx.db, async (db) => {
    const ev = await db.query(
      `INSERT INTO message_status_events (wamid, status, occurred_at, error_code, error_title) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (wamid, status) DO NOTHING RETURNING id`,
      [s.wamid, s.status, s.at, s.error?.code ?? null, s.error?.title ?? null],
    );
    if (!ev.rows[0]) return false;
    // Callbacks can arrive out of order (read before delivered): a status only moves forward, and a failure
    // never overrides a message that already reached the phone.
    const { rows } = await db.query(
      `UPDATE messages SET
         status = CASE
           WHEN $2 = 'failed' THEN CASE WHEN status IN ('delivered', 'read') THEN status ELSE 'failed' END
           WHEN COALESCE(array_position($6::text[], $2), 0) > COALESCE(array_position($6::text[], status), 0) THEN $2
           ELSE status END,
         sent_at      = CASE WHEN $2 IN ('sent', 'delivered', 'read') THEN COALESCE(sent_at, $3) ELSE sent_at END,
         delivered_at = CASE WHEN $2 IN ('delivered', 'read') THEN COALESCE(delivered_at, $3) ELSE delivered_at END,
         read_at      = CASE WHEN $2 = 'read' THEN COALESCE(read_at, $3) ELSE read_at END,
         -- a late "delivered"/"read" after a "failed" means it did arrive: the failure is cleared
         failed_at    = CASE WHEN $2 = 'failed' AND status NOT IN ('delivered', 'read') THEN COALESCE(failed_at, $3)
                             WHEN $2 IN ('delivered', 'read') THEN NULL ELSE failed_at END,
         error_code   = CASE WHEN $2 = 'failed' AND status NOT IN ('delivered', 'read') THEN $4
                             WHEN $2 IN ('delivered', 'read') THEN NULL ELSE error_code END,
         error_title  = CASE WHEN $2 = 'failed' AND status NOT IN ('delivered', 'read') THEN $5
                             WHEN $2 IN ('delivered', 'read') THEN NULL ELSE error_title END,
         updated_at = now()
       WHERE wamid = $1
       RETURNING contact_id, (SELECT wa_id FROM contacts WHERE id = messages.contact_id) AS wa_id`,
      [s.wamid, s.status, s.at, s.error?.code ?? null, s.error?.title ?? null, RANK],
    );
    // A status can beat the sender to the database (the API answered, the wamid isn't saved yet). Roll back and
    // let the job retry shortly; statuses for messages this app never sent stop being retried after two minutes.
    if (!rows[0] && Date.now() - s.at.getTime() < 120_000) throw new RetryableError(`status ${s.status} for a message not saved yet`);
    if (rows[0]) await publish(db, 'status', { num: rows[0].wa_id, status: s.status });
    return !!rows[0];
  });
}
