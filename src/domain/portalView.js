// The portal's read model. The dashboard and chats pages were written against four spreadsheet tabs
// (Inbox, Campaign log, Lead list, Campaigns), each a grid whose first row is the headers. This module
// projects the normalized tables into exactly that shape, so the proven UI code runs unchanged on top of
// Postgres. The result is cached in memory and rebuilt only when data_version_seq moves.
import { shortStamp } from '../lib/time.js';

const MAX_ROWS = { inbox: 3000, log: 3000, leads: 1000, campaigns: 500 };
export const INBOX_HEADERS = ['Received', 'WhatsApp no.', 'Name', 'Their message', 'Who they are', 'Suggested reply', 'Our reply',
  'Reply status', 'received_ts', 'Campaign they replied to', 'How we know', 'replied-to message id', 'Replied by', 'Media'];
export const LOG_HEADERS = ['Sent at', 'WhatsApp no.', 'Name', 'Campaign', 'Template', 'WA message id', 'sent_ts', 'Status',
  'Delivered at', 'Read (opened) at', 'Failed / blocked reason'];
export const LEAD_HEADERS = ['#', 'Priority', 'Segment', 'Name', 'First name', 'WhatsApp no.', 'Channel', 'Template', 'Course interest',
  'Email', 'City', 'Country', 'Last enquiry', 'Days since enquiry', 'Last contacted', 'Stage', 'Objection', 'Lead IDs', 'Last remarks',
  'Other numbers', 'Send?', 'Sent at', 'Reply / button tapped (latest)', 'Notes', 'WA message id', 'Status', 'Delivered at',
  'Read (opened) at', 'Failed / blocked reason', 'Replied at'];
export const CAMPAIGN_HEADERS = ['Campaign', 'Name on dashboard', 'About', 'Template', 'First sent', 'Show'];

const epoch = (d) => (d ? String(Math.floor(new Date(d).getTime() / 1000)) : '');

export function createPortalView(ctx) {
  let cache = null;
  let building = null;

  async function version() {
    const { rows } = await ctx.db.query('SELECT last_value FROM data_version_seq');
    return Number(rows[0].last_value);
  }

  async function get({ fresh = false } = {}) {
    const v = await version();
    if (!fresh && cache && cache.version === v) return cache;
    if (!building) {
      building = build(ctx).then((body) => { cache = { version: v, body, json: JSON.stringify(body) }; return cache; })
        .finally(() => { building = null; });
    }
    return building;
  }
  return { get, version };
}

export async function build(ctx) {
  const tz = ctx.brand.timezone;
  const stamp = (d) => shortStamp(d, tz);
  const reason = (code, title) => [code, ctx.messaging.failureReasons[String(code)] || '', title].filter(Boolean).join(' · ');
  const [inbox, log, leads, campaigns] = await Promise.all([inboxGrid(ctx, stamp), logGrid(ctx, stamp, reason), leadsGrid(ctx, stamp, reason), campaignsGrid(ctx, stamp)]);
  return { tabs: { inbox, log, leads: leads.grid, campaigns }, cold: leads.cold, at: new Date().toISOString() };
}

export function replyStatus(m, stamp) {
  switch (m.status) {
    case 'queued': return '';
    case 'sending': return 'Sending…';
    case 'sent': return `Sent ${stamp(m.sent_at || m.created_at)}`;
    case 'delivered': return `Sent ${stamp(m.sent_at || m.created_at)} · delivered`;
    case 'read': return `Sent ${stamp(m.sent_at || m.created_at)} · read`;
    case 'failed': return `NOT SENT: ${m.error_title || 'WhatsApp refused it'}`;
    default: return '';
  }
}

async function inboxGrid(ctx, stamp) {
  const { rows } = await ctx.db.query(
    `SELECT * FROM (
       SELECT m.id, m.direction, m.source, m.body, m.status, m.context_wamid, m.created_at, m.sent_at, m.error_title,
              c.wa_id, COALESCE(c.name, c.profile_name) AS name, c.who, cv.suggested_reply, cv.suggested_for_message_id,
              k.key AS credit_key, m.credit_how, u.name AS sent_by, md.id AS media_id, md.status AS media_status
       FROM messages m
       JOIN contacts c ON c.id = m.contact_id
       JOIN conversations cv ON cv.id = m.conversation_id
       LEFT JOIN campaigns k ON k.id = m.credited_campaign_id
       LEFT JOIN users u ON u.id = m.sent_by_user_id
       LEFT JOIN media md ON md.id = m.media_id
       WHERE m.kind <> 'template' AND m.created_at > now() - interval '120 days'
       ORDER BY m.created_at DESC, m.id DESC LIMIT $1) x
     ORDER BY created_at, id`,
    [MAX_ROWS.inbox * 2],
  );
  // One row per incoming message; our reply goes on the row of their latest message if that row has no
  // reply yet, otherwise on a reply-only row (the same rule the sheet used).
  const out = [];
  const lastRow = new Map();
  const lastInTs = new Map();
  for (const m of rows) {
    const num = m.wa_id;
    if (m.direction === 'in') {
      const ts = epoch(m.created_at);
      lastInTs.set(num, ts);
      const row = { t: m.created_at, cells: [stamp(m.created_at), `+${num}`, m.name || '', m.body, m.who || '',
        m.suggested_for_message_id === m.id && m.suggested_reply ? m.suggested_reply : '', '', '', ts,
        m.credit_key || '', m.credit_how || '', m.context_wamid || '', '', m.media_status === 'stored' ? `/api/v1/media/${m.media_id}` : ''], hasReply: false, inbound: true };
      out.push(row);
      lastRow.set(num, row);
      continue;
    }
    const by = m.source === 'auto_reply' ? 'Auto-reply' : m.sent_by || '';
    const prev = lastRow.get(num);
    if (prev && prev.inbound && !prev.hasReply) {
      prev.cells[5] = '';
      prev.cells[6] = m.body;
      prev.cells[7] = replyStatus(m, stamp);
      prev.cells[12] = by;
      prev.hasReply = true;
    } else {
      const row = { t: m.created_at, cells: [stamp(m.created_at), `+${num}`, m.name || '', '', m.who || '', '', m.body, replyStatus(m, stamp),
        lastInTs.get(num) || '', '', '', '', by, ''], hasReply: true, inbound: false };
      out.push(row);
      lastRow.set(num, row);
    }
  }
  return [INBOX_HEADERS, ...out.slice(-MAX_ROWS.inbox).map((r) => r.cells)];
}

async function logGrid(ctx, stamp, reason) {
  const { rows } = await ctx.db.query(
    `SELECT * FROM (
       SELECT m.id, m.created_at, m.sent_at, m.status, m.delivered_at, m.read_at, m.error_code, m.error_title, m.wamid, m.template_name,
              c.wa_id, COALESCE(r.name, c.name, c.profile_name) AS name, k.key
       FROM messages m
       JOIN contacts c ON c.id = m.contact_id
       JOIN campaigns k ON k.id = m.campaign_id
       LEFT JOIN campaign_recipients r ON r.message_id = m.id
       WHERE m.kind = 'template' AND k.kind <> 'lead_list'
       ORDER BY m.created_at DESC, m.id DESC LIMIT $1) x
     ORDER BY created_at, id`,
    [MAX_ROWS.log],
  );
  return [LOG_HEADERS, ...rows.map((m) => [
    stamp(m.sent_at || m.created_at), `+${m.wa_id}`, m.name || '', m.key, m.template_name || '', m.wamid || '', epoch(m.sent_at || m.created_at),
    m.status === 'sending' ? 'queued' : m.status, stamp(m.delivered_at), stamp(m.read_at), m.status === 'failed' ? reason(m.error_code, m.error_title) : '',
  ])];
}

/** Lead-list status, derived like the sheet's formula column: replied > read > delivered > sent > failure kind. */
export function leadStatus(r, stamp) {
  if (r.replied_at) return `replied · ${stamp(r.replied_at)}`;
  switch (r.status) {
    case 'read': return 'read';
    case 'delivered': return 'delivered';
    case 'failed':
      if (r.error_code === 130497) return 'country restricted';
      if (r.error_code === 131026) return 'blocked / not on WhatsApp';
      return `not delivered (${r.error_code || 'error'})`;
    default: return 'sent';
  }
}

async function leadsGrid(ctx, stamp, reason) {
  const { rows: lists } = await ctx.db.query(
    `SELECT * FROM campaigns WHERE kind = 'lead_list' AND first_sent_at IS NOT NULL ORDER BY first_sent_at DESC LIMIT 1`);
  const c = lists[0];
  if (!c) return { grid: [LEAD_HEADERS], cold: null };
  const { rows } = await ctx.db.query(
    `SELECT r.*, c.wa_id, c.opted_out_at, m.wamid, m.status, m.sent_at, m.delivered_at, m.read_at, m.error_code, m.error_title
     FROM campaign_recipients r JOIN contacts c ON c.id = r.contact_id LEFT JOIN messages m ON m.id = r.message_id
     WHERE r.campaign_id = $1 ORDER BY r.row_no NULLS LAST, r.id LIMIT $2`,
    [c.id, MAX_ROWS.leads],
  );
  const grid = [LEAD_HEADERS, ...rows.map((r) => {
    const test = ctx.brand.testNumbers.includes(r.wa_id);
    const first = String(r.name || '').split(/\s+/)[0] || '';
    return [test ? 'TEST' : String(r.row_no || ''), r.priority || '', r.segment || '', r.name || '', first, `+${r.wa_id}`, 'WhatsApp API',
      c.template_name || '', r.course_interest || '', '', r.city || '', '', '', '', '', '', '', '', '', '', r.send ? 'yes' : 'no',
      stamp(r.sent_at), r.reply_text || '', r.notes || '', r.wamid || '', r.wamid ? leadStatus(r, stamp) : '', stamp(r.delivered_at),
      stamp(r.read_at), r.status === 'failed' ? reason(r.error_code, r.error_title) : '', stamp(r.replied_at)];
  })];
  return { grid, cold: { key: c.key, template: c.template_name || '', sentAt: stamp(c.first_sent_at), ts: Math.floor(c.first_sent_at.getTime() / 1000) } };
}

async function campaignsGrid(ctx, stamp) {
  const { rows } = await ctx.db.query(
    `SELECT key, name, about, template_name, first_sent_at, created_at, show FROM campaigns
     ORDER BY COALESCE(first_sent_at, created_at) LIMIT $1`, [MAX_ROWS.campaigns]);
  return [CAMPAIGN_HEADERS, ...rows.map((r) => [r.key, r.name || '', r.about || '', r.template_name || '', stamp(r.first_sent_at || r.created_at), r.show ? 'yes' : 'no'])];
}
