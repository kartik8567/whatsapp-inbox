// When the bot answers by itself. Same switches as the original (on/off, a test allow-list), plus two guards:
// no instant reply to a message that is already an hour old (a delayed webhook), and the catch-all
// "our team will reply soon" goes out at most once per cooldown so a chatting lead isn't spammed.
export async function autoReplyAllowed(db, ctx, { contact, conv, intent, at }) {
  if (!ctx.env.AUTOREPLY_ENABLED || !ctx.autoreply.enabled) return false;
  if (!(ctx.autoreply.intents || []).includes(intent)) return false;
  if (Date.now() - new Date(at).getTime() > 60 * 60_000) return false;
  if (ctx.env.autoreplyAllow.length && !ctx.env.autoreplyAllow.includes(contact.wa_id)) return false;
  if (contact.opted_out_at && intent !== 'stop') return false;
  if (intent === 'other' && ctx.autoreply.otherCooldownMinutes > 0) {
    const { rows } = await db.query(
      `SELECT 1 FROM messages WHERE conversation_id = $1 AND source IN ('auto_reply', 'agent')
         AND created_at > now() - ($2 || ' minutes')::interval LIMIT 1`,
      [conv.id, String(ctx.autoreply.otherCooldownMinutes)],
    );
    if (rows[0]) return false;
  }
  return true;
}
