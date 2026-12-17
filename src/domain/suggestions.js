// Drafts a suggested reply for the latest incoming message of a conversation.
import { publish } from './events.js';

export async function suggestReply(ctx, { conversationId, messageId }) {
  const { rows } = await ctx.db.query(
    `SELECT m.id, m.direction, m.body, c.wa_id, COALESCE(c.name, c.profile_name) AS name
     FROM messages m JOIN contacts c ON c.id = m.contact_id
     WHERE m.conversation_id = $1 ORDER BY m.created_at DESC, m.id DESC LIMIT 12`, [conversationId]);
  const latest = rows[0];
  if (!latest || latest.id !== messageId || latest.direction !== 'in') return 'stale'; // someone answered already
  const transcript = rows.slice().reverse().map((r) => `${r.direction === 'in' ? 'Them' : 'Us'}: ${r.body}`).join('\n');
  const text = await ctx.suggester.suggest({ name: latest.name, lastText: latest.body, transcript });
  if (!text) return 'none';
  const upd = await ctx.db.query(
    `UPDATE conversations SET suggested_reply = $2, suggested_for_message_id = $3, updated_at = now()
     WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id = $1 AND direction = 'out'
       AND created_at > (SELECT created_at FROM messages WHERE id = $3))`,
    [conversationId, text, messageId]);
  if (upd.rowCount) await publish(ctx.db, 'suggestion', { num: latest.wa_id });
  return upd.rowCount ? 'suggested' : 'stale';
}
