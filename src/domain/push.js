// Phone/browser notifications for the inbox (ported from lib/push.js): a VAPID key pair made on first use,
// up to 40 subscribed devices, one pop-up per incoming WhatsApp message, gone devices dropped.
import { badRequest } from '../lib/errors.js';
import { generateVapidKeys } from '../providers/push.js';

const MAX_DEVICES = 40;

export async function vapidKeys(ctx) {
  const have = await ctx.db.query(`SELECT value FROM settings WHERE key = 'vapid'`);
  if (have.rows[0]) return have.rows[0].value;
  // First use: make a pair. ON CONFLICT keeps whichever instance won the race, and everyone reads that one.
  await ctx.db.query(`INSERT INTO settings (key, value) VALUES ('vapid', $1) ON CONFLICT (key) DO NOTHING`, [JSON.stringify(generateVapidKeys())]);
  const { rows } = await ctx.db.query(`SELECT value FROM settings WHERE key = 'vapid'`);
  return rows[0].value;
}

export function cleanSubscription(sub) {
  const endpoint = String(sub?.endpoint || '');
  const p256dh = String(sub?.keys?.p256dh || '');
  const auth = String(sub?.keys?.auth || '');
  if (!/^https:\/\//.test(endpoint) || endpoint.length > 1000 || !p256dh || !auth || p256dh.length > 200 || auth.length > 100) return null;
  return { endpoint, p256dh, auth };
}

export async function addDevice(ctx, userId, sub, device) {
  const clean = cleanSubscription(sub);
  if (!clean) throw badRequest("That notification subscription isn't valid.");
  await vapidKeys(ctx);
  await ctx.db.query(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, device) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth,
       device = EXCLUDED.device, last_seen_at = now()`,
    [userId, clean.endpoint, clean.p256dh, clean.auth, String(device || 'Device').slice(0, 80)],
  );
  await ctx.db.query(`DELETE FROM push_subscriptions WHERE id NOT IN (SELECT id FROM push_subscriptions ORDER BY last_seen_at DESC LIMIT ${MAX_DEVICES})`);
  return deviceCount(ctx);
}

export async function removeDevice(ctx, endpoint) {
  await ctx.db.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [String(endpoint || '')]);
  return deviceCount(ctx);
}

const deviceCount = async (ctx) => (await ctx.db.query('SELECT count(*)::int AS n FROM push_subscriptions')).rows[0].n;

export async function notifyDevices(ctx, payload, { onlyEndpoint } = {}) {
  const { rows } = onlyEndpoint
    ? await ctx.db.query('SELECT * FROM push_subscriptions WHERE endpoint = $1', [onlyEndpoint])
    : await ctx.db.query('SELECT * FROM push_subscriptions');
  if (!rows.length) return { sent: 0, reason: 'no devices' };
  const keys = await vapidKeys(ctx);
  const vapid = { subject: `mailto:${ctx.brand.contactEmail}`, publicKey: keys.publicKey, privateKey: keys.privateKey };
  let sent = 0;
  const gone = [];
  await Promise.all(rows.map(async (sub) => {
    const r = await ctx.push.send(sub, payload, vapid);
    if (r.ok) sent++;
    else if (r.gone) gone.push(sub.endpoint);
  }));
  if (gone.length) await ctx.db.query('DELETE FROM push_subscriptions WHERE endpoint = ANY($1)', [gone]);
  return { sent, dropped: gone.length };
}

export async function notifyInbound(ctx, messageId) {
  const { rows } = await ctx.db.query(
    `SELECT m.body, c.wa_id, COALESCE(c.name, c.profile_name) AS name FROM messages m JOIN contacts c ON c.id = m.contact_id WHERE m.id = $1`, [messageId]);
  if (!rows[0]) return { sent: 0 };
  const { wa_id: num, name, body } = rows[0];
  const text = String(body || '').trim() || 'New message';
  return notifyDevices(ctx, {
    title: name ? `${name} · +${num}` : `+${num}`,
    body: text.length > 160 ? `${text.slice(0, 157)}…` : text,
    num, tag: `wa-${num}`, url: `/wa/chats.html#n=${num}`, ts: Date.now(),
  });
}
