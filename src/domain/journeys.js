// Journeys: event-triggered template messages (ported from WaJourney.gs). Other systems post events
// ("cart abandoned", "payment received", "call booked") with a due time; a tick sends what is due, re-checking
// every rule at send time. Modes: off (events ignored), test (everything goes to one test number), live.
import { tx } from '../db/pool.js';
import { badRequest } from '../lib/errors.js';
import { startsWithAny, toWaId } from '../lib/phone.js';
import { hhmm, localMinutes } from '../lib/time.js';
import { ensureConversation, upsertContact } from './contacts.js';
import { createOutbound, systemCampaign } from './outbound.js';
import { getSetting, setSetting } from './settings.js';
import { bodyParamCount, buildTemplatePayload, renderBody } from './templatePayload.js';

export async function journeySettings(ctx) {
  return getSetting(ctx.db, 'journeys', { mode: 'off', testTo: ctx.brand.testNumbers[0] || '' });
}

export async function setJourneyMode(ctx, { mode, testTo }) {
  const cur = await journeySettings(ctx);
  const next = { mode, testTo: testTo ? toWaId(testTo) : cur.testTo };
  if (mode === 'test' && !next.testTo) throw badRequest('Test mode needs a test number.');
  return tx(ctx.db, async (db) => {
    // Going live: queued test messages are dropped, so nothing from before the switch is ever sent.
    if (mode === 'live' && cur.mode !== 'live') {
      await db.query(`UPDATE journey_messages SET status = 'expired', detail = detail || ' | test mode ended', updated_at = now() WHERE mode = 'test' AND status = 'queued'`);
    }
    await setSetting(db, 'journeys', next);
    return next;
  });
}

export async function addJourneyEvent(ctx, ev) {
  const s = await journeySettings(ctx);
  if (s.mode === 'off') return { queued: false, reason: 'journeys are off' };
  const to = toWaId(ev.to);
  if (!to) throw badRequest('That WhatsApp number is not valid.');
  const { rows } = await ctx.db.query(
    `INSERT INTO journey_messages (mode, dedupe_key, template_name, to_wa_id, name, vars, media_url, buttons, due_at, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9, now()), $10)
     ON CONFLICT (mode, dedupe_key) DO NOTHING RETURNING id`,
    [s.mode, ev.key, ev.template, to, ev.name || null, JSON.stringify(ev.vars || []), ev.mediaUrl || null, JSON.stringify(ev.buttons || []), ev.dueAt || null, ev.detail || ''],
  );
  return rows[0] ? { queued: true, id: rows[0].id, mode: s.mode } : { queued: false, reason: 'duplicate key' };
}

export async function cancelJourney(ctx, { key, to, template }) {
  const conds = ["status = 'queued'"];
  const args = [];
  if (key) { args.push(key); conds.push(`dedupe_key = $${args.length}`); }
  if (to) { args.push(toWaId(to)); conds.push(`to_wa_id = $${args.length}`); }
  if (template) { args.push(template); conds.push(`template_name = $${args.length}`); }
  if (args.length === 0) throw badRequest('Give a key, a number or a template.');
  const r = await ctx.db.query(`UPDATE journey_messages SET status = 'skipped', detail = detail || ' | cancelled by event', updated_at = now() WHERE ${conds.join(' AND ')}`, args);
  return { cancelled: r.rowCount };
}

export async function journeysTick(ctx, now = new Date()) {
  const s = await journeySettings(ctx);
  if (s.mode === 'off') return { sent: 0 };
  const J = ctx.messaging.journeys;
  const { rows: due } = await ctx.db.query(
    `SELECT j.*, t.status AS tpl_status, t.category, t.components, t.language
     FROM journey_messages j LEFT JOIN templates t ON t.name = j.template_name AND t.language = 'en'
     WHERE j.status = 'queued' AND j.mode = $1 AND j.due_at <= $2 ORDER BY j.due_at, j.id LIMIT 200`,
    [s.mode, now],
  );
  if (!due.length) return { sent: 0 };
  const mins = localMinutes(ctx.brand.timezone, now);
  const dayTime = mins >= hhmm(J.quietHoursStart) && mins < hhmm(J.quietHoursEnd);
  const set = (id, status, detail, extra = {}) => ctx.db.query(
    `UPDATE journey_messages SET status = $2, detail = $3, message_id = COALESCE($4, message_id), sent_at = COALESCE($5, sent_at), updated_at = now() WHERE id = $1`,
    [id, status, detail, extra.messageId || null, extra.sentAt || null]);
  const lastMkt = new Map((await ctx.db.query(
    `SELECT j.to_wa_id, max(j.sent_at) AS at FROM journey_messages j JOIN templates t ON t.name = j.template_name
     WHERE j.status = 'sent' AND j.mode = $1 AND t.category = 'MARKETING' GROUP BY j.to_wa_id`, [s.mode])).rows.map((r) => [r.to_wa_id, r.at.getTime()]));
  const optedOut = new Set((await ctx.db.query(
    'SELECT wa_id FROM contacts WHERE opted_out_at IS NOT NULL AND wa_id = ANY($1)', [due.map((d) => d.to_wa_id)])).rows.map((r) => r.wa_id));

  let sent = 0;
  for (const r of due) {
    if (sent >= J.maxPerTick) break;
    const maxAge = J.maxAgeHours[r.template_name] || J.defaultMaxAgeHours;
    if ((now - r.due_at) / 3600e3 > maxAge) { await set(r.id, 'expired', `${r.detail} | not sent within ${maxAge} h`); continue; }
    if (r.tpl_status !== 'APPROVED') continue; // waits for Meta approval (until max age)
    if (!J.anyTimeTemplates.includes(r.template_name) && !dayTime) continue; // waits for the morning
    const mkt = r.category === 'MARKETING';
    let why = '';
    if (ctx.messaging.teamNumbers.includes(r.to_wa_id)) why = 'team';
    else if (optedOut.has(r.to_wa_id)) why = 'said STOP on WhatsApp';
    else if (startsWithAny(r.to_wa_id, ctx.messaging.restrictedPrefixes)) why = 'restricted country';
    else if (bodyParamCount(r.components) > (r.vars || []).length) why = 'missing variables';
    else if (mkt && startsWithAny(r.to_wa_id, ctx.messaging.marketingBlockedPrefixes)) why = 'marketing template not allowed for this country code';
    if (why) { await set(r.id, 'skipped', `${r.detail} | ${why}`); continue; }
    if (mkt && lastMkt.has(r.to_wa_id) && now - lastMkt.get(r.to_wa_id) < J.marketingGapHours * 3600e3) continue; // try again later

    const dest = s.mode === 'live' ? r.to_wa_id : s.testTo;
    const messageId = await tx(ctx.db, async (db) => {
      const contact = await upsertContact(db, { waId: dest, name: dest === r.to_wa_id ? r.name : null });
      const conv = await ensureConversation(db, contact.id);
      const campaignId = await systemCampaign(db, `Journey · ${r.template_name}`, 'journey', r.template_name);
      const tpl = { name: r.template_name, language: r.language, components: r.components };
      const msg = await createOutbound(db, {
        conversationId: conv.id, contactId: contact.id, source: 'journey', kind: 'template', templateName: r.template_name, campaignId,
        body: renderBody(r.components, r.vars), idempotencyKey: `journey:${r.id}`,
        payload: buildTemplatePayload({ to: dest, template: tpl, vars: r.vars, mediaUrl: r.media_url, buttons: r.buttons }),
      });
      return msg?.id;
    });
    await set(r.id, 'sent', `${r.detail} | ${r.category}${dest !== r.to_wa_id ? ` | TEST → ${dest}` : ''}`, { messageId, sentAt: now });
    if (mkt) lastMkt.set(r.to_wa_id, now.getTime());
    sent++;
  }
  return { sent };
}
