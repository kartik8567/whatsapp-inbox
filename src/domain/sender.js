// The message.send job: re-checks the rules at send time, respects the rate limits, calls the WhatsApp API
// and records the result. Delivery after that is tracked from the status webhooks.
import { RetryableError } from '../lib/errors.js';
import { publish } from './events.js';
import { takePairSlot, takeSendToken } from './sendLimits.js';

export async function sendQueuedMessage(ctx, messageId) {
  const { db } = ctx;
  const { rows } = await db.query(
    `SELECT m.*, c.wa_id, c.opted_out_at, cv.last_inbound_at
     FROM messages m JOIN contacts c ON c.id = m.contact_id JOIN conversations cv ON cv.id = m.conversation_id
     WHERE m.id = $1`,
    [messageId],
  );
  const m = rows[0];
  if (!m || !['queued', 'sending'].includes(m.status)) return 'nothing to do';

  // A row still 'sending' means a worker stopped between calling the API and saving the answer. WhatsApp has
  // no idempotency key, so sending again could deliver it twice: flag it for a human instead.
  if (m.status === 'sending') {
    await markFailed(ctx, m, null, 'Unclear whether it went out (the sender stopped mid-send). Check WhatsApp before sending again.');
    return 'ambiguous';
  }
  const windowMs = ctx.messaging.replyWindowHours * 3600_000;
  if (m.kind !== 'template' && (!m.last_inbound_at || Date.now() - new Date(m.last_inbound_at).getTime() > windowMs)) {
    await markFailed(ctx, m, 131047, 'the 24-hour reply window closed before it went out');
    return 'window closed';
  }
  if (['campaign', 'journey'].includes(m.source) && m.opted_out_at) {
    await markFailed(ctx, m, null, 'they asked to stop');
    return 'opted out';
  }

  await takePairSlot(db, m.contact_id, ctx.env.PAIR_MIN_INTERVAL_MS);
  await takeSendToken(db, `phone:${ctx.env.WA_PHONE_NUMBER_ID || 'default'}`, ctx.env.SEND_RATE_PER_SECOND);

  const claimed = await db.query(`UPDATE messages SET status = 'sending', updated_at = now() WHERE id = $1 AND status = 'queued' RETURNING id`, [m.id]);
  if (!claimed.rows[0]) return 'taken';

  let wamid;
  try {
    ({ wamid } = await ctx.wa.sendMessage(m.payload));
  } catch (err) {
    if (err.retryable) {
      await db.query(`UPDATE messages SET status = 'queued', updated_at = now() WHERE id = $1 AND status = 'sending'`, [m.id]);
      throw new RetryableError(`WhatsApp API: ${err.message}`);
    }
    await markFailed(ctx, m, err.code || null, err.title || err.message);
    return 'failed';
  }
  await db.query(
    `UPDATE messages SET wamid = $2, status = CASE WHEN status = 'sending' THEN 'sent' ELSE status END,
       sent_at = COALESCE(sent_at, now()), updated_at = now() WHERE id = $1`,
    [m.id, wamid],
  );
  if (m.campaign_id) await db.query('UPDATE campaigns SET first_sent_at = COALESCE(first_sent_at, now()), updated_at = now() WHERE id = $1', [m.campaign_id]);
  await publish(db, 'status', { num: m.wa_id, status: 'sent' });
  return 'sent';
}

async function markFailed(ctx, m, code, title) {
  await ctx.db.query(
    `UPDATE messages SET status = 'failed', error_code = $2, error_title = $3, failed_at = now(), updated_at = now() WHERE id = $1`,
    [m.id, code, String(title || 'not sent').slice(0, 300)],
  );
  await publish(ctx.db, 'status', { num: m.wa_id, status: 'failed' });
}
