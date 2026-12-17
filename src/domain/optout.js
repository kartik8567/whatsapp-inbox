// Opt-outs (ported from StopRequests.gs and the campaign trackers). When someone asks to stop:
//   - the contact is marked opted out (future campaign and journey sends skip them)
//   - queued campaign / journey messages to them are cancelled
//   - their lead-list rows get Send? = no and a STOP note
//   - one row in opt_out_events records what was turned off
import { publish } from './events.js';

export async function optOut(db, { contact, messageId = null, text, at, brandTz }) {
  if (contact.opted_out_at) return null;
  const actions = [];
  await db.query('UPDATE contacts SET opted_out_at = $2, opt_out_message = $3, updated_at = now() WHERE id = $1', [contact.id, at, String(text).slice(0, 200)]);
  actions.push('marked opted out');

  const cancelled = await db.query(
    `UPDATE messages SET status = 'failed', error_title = 'Not sent: they asked to stop', failed_at = now(), updated_at = now()
     WHERE contact_id = $1 AND status IN ('queued') AND source IN ('campaign', 'journey')`,
    [contact.id],
  );
  if (cancelled.rowCount) actions.push(`${cancelled.rowCount} queued campaign/journey message(s) cancelled`);

  const day = new Intl.DateTimeFormat('en-GB', { timeZone: brandTz, day: 'numeric', month: 'short' }).format(at);
  const rec = await db.query(
    `UPDATE campaign_recipients SET send = false, skip_reason = COALESCE(skip_reason, 'said STOP'),
       notes = 'STOP: asked to stop on WhatsApp ' || $2 || COALESCE(' | ' || notes, ''), updated_at = now()
     WHERE contact_id = $1 AND (notes IS NULL OR notes NOT LIKE 'STOP%')`,
    [contact.id, day],
  );
  if (rec.rowCount) actions.push(`campaign lists: Send? = no on ${rec.rowCount} row(s)`);

  const j = await db.query(
    `UPDATE journey_messages SET status = 'skipped', detail = detail || ' | said STOP', updated_at = now()
     WHERE to_wa_id = $1 AND status = 'queued'`,
    [contact.wa_id],
  );
  if (j.rowCount) actions.push(`${j.rowCount} journey message(s) skipped`);

  await db.query(
    `INSERT INTO opt_out_events (contact_id, message_id, their_text, asked_at, actions) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (contact_id) DO NOTHING`,
    [contact.id, messageId, String(text).slice(0, 200), at, actions],
  );
  await publish(db, 'contact', { num: contact.wa_id });
  return actions;
}
