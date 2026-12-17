// Template campaigns (ported from the cold-lead sender, the webinar senders and the nurture sender):
// draft with an audience -> preview who would get it -> test to one number -> start -> a background tick
// sends in batches inside the send window -> stop switch. Each person gets each campaign at most once.
import { tx } from '../db/pool.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { firstName, startsWithAny, toWaId } from '../lib/phone.js';
import { ensureConversation, upsertContact } from './contacts.js';
import { publish } from './events.js';
import { createOutbound, systemCampaign } from './outbound.js';
import { buildTemplatePayload, renderBody } from './templatePayload.js';

const BATCH = 500;

export async function createCampaign(ctx, input, userId) {
  return tx(ctx.db, async (db) => {
    const exists = await db.query('SELECT 1 FROM campaigns WHERE key = $1', [input.key]);
    if (exists.rows[0]) throw conflict(`A campaign called "${input.key}" already exists.`, 'exists');
    const { rows } = await db.query(
      `INSERT INTO campaigns (key, name, about, kind, template_name, template_language, header_media_url, body_vars, not_before, not_after, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [input.key, input.name || null, input.about || null, input.kind, input.templateName, input.language, input.headerMediaUrl || null,
        JSON.stringify(input.bodyVars), input.notBefore || null, input.notAfter || null, userId || null],
    );
    const added = await addRecipients(db, rows[0].id, input.audience || []);
    return { ...rows[0], ...added };
  });
}

export async function addRecipients(db, campaignId, audience) {
  let added = 0;
  const invalid = [];
  let rowNo = (await db.query('SELECT COALESCE(max(row_no), 0) AS n FROM campaign_recipients WHERE campaign_id = $1', [campaignId])).rows[0].n;
  for (const a of audience) {
    const waId = toWaId(a.waId);
    if (!waId) { invalid.push(a.waId); continue; }
    const who = [a.course, a.segment, a.city].filter(Boolean).join(' · ') || null;
    const contact = await upsertContact(db, { waId, name: a.name, who });
    await ensureConversation(db, contact.id);
    const r = await db.query(
      `INSERT INTO campaign_recipients (campaign_id, contact_id, row_no, name, segment, course_interest, priority, city, notes, send)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (campaign_id, contact_id) DO NOTHING RETURNING id`,
      [campaignId, contact.id, ++rowNo, a.name || null, a.segment || null, a.course || null, a.priority || null, a.city || null, a.notes || null, a.send !== false],
    );
    if (r.rows[0]) added++;
  }
  return { added, invalid };
}

/** Why a recipient would be skipped, or null. Order follows the original senders. */
export function skipReason(ctx, r, category) {
  if (r.opted_out_at) return 'said STOP';
  if (!r.send) return r.skip_reason || 'Send? = no';
  if (ctx.brand.testNumbers.includes(r.wa_id) || ctx.messaging.teamNumbers.includes(r.wa_id)) return 'team / test number';
  if (startsWithAny(r.wa_id, ctx.messaging.restrictedPrefixes)) return 'restricted country';
  if (category === 'MARKETING' && startsWithAny(r.wa_id, ctx.messaging.marketingBlockedPrefixes)) return 'marketing not delivered to this country code';
  return null;
}

async function templateFor(db, campaign) {
  const t = (await db.query('SELECT * FROM templates WHERE name = $1 AND language = $2', [campaign.template_name, campaign.template_language])).rows[0];
  if (!t) throw conflict(`Template ${campaign.template_name} isn't known yet. Sync templates first.`, 'template_missing');
  return t;
}

export function varsFor(campaign, r) {
  const map = { '{first}': firstName(r.name || r.contact_name), '{name}': r.name || r.contact_name || 'there', '{course}': r.course_interest || '', '{segment}': r.segment || '' };
  return (campaign.body_vars || []).map((v) => String(v).replace(/\{(first|name|course|segment)\}/g, (k) => map[k] ?? ''));
}

const recipientsQuery = `
  SELECT r.*, c.wa_id, c.opted_out_at, c.name AS contact_name, cv.id AS conversation_id
  FROM campaign_recipients r JOIN contacts c ON c.id = r.contact_id JOIN conversations cv ON cv.contact_id = c.id
  WHERE r.campaign_id = $1 AND r.message_id IS NULL`;

export async function previewCampaign(ctx, id) {
  const c = await getCampaign(ctx.db, id);
  const t = await templateFor(ctx.db, c);
  const { rows } = await ctx.db.query(recipientsQuery, [id]);
  const skipped = {};
  const sample = [];
  let willSend = 0;
  for (const r of rows) {
    const why = skipReason(ctx, r, t.category);
    if (why) { skipped[why] = (skipped[why] || 0) + 1; continue; }
    willSend++;
    if (sample.length < 10) sample.push({ waId: r.wa_id, name: r.name, body: renderBody(t.components, varsFor(c, r)) });
  }
  return { campaign: c.key, template: t.name, templateStatus: t.status, category: t.category, pending: rows.length, willSend, skipped, sample };
}

export async function testCampaign(ctx, id, to) {
  const allowed = [...ctx.brand.testNumbers, ...ctx.messaging.teamNumbers];
  const waId = toWaId(to || ctx.brand.testNumbers[0]);
  if (!allowed.includes(waId)) throw badRequest('Test sends only go to a test or team number from the config.');
  return tx(ctx.db, async (db) => {
    const c = await getCampaign(db, id);
    const t = await templateFor(db, c);
    if (t.status !== 'APPROVED') throw conflict(`Template ${t.name} is ${t.status}.`, 'template_not_approved');
    const contact = await upsertContact(db, { waId, name: 'Test phone' });
    const conv = await ensureConversation(db, contact.id);
    const campaignId = await systemCampaign(db, `${c.key} (TEST)`, 'direct', t.name);
    const vars = varsFor(c, { name: 'Test', course_interest: 'Sample course', segment: 'Test' });
    const msg = await createOutbound(db, {
      conversationId: conv.id, contactId: contact.id, source: 'campaign', kind: 'template', templateName: t.name, campaignId,
      body: renderBody(t.components, vars), payload: buildTemplatePayload({ to: waId, template: t, vars, mediaUrl: c.header_media_url }),
    });
    return { to: waId, messageId: msg.id };
  });
}

export async function startCampaign(ctx, id) {
  const c = await getCampaign(ctx.db, id);
  const t = await templateFor(ctx.db, c);
  if (t.status !== 'APPROVED') throw conflict(`Template ${t.name} is ${t.status}; it must be APPROVED before sending.`, 'template_not_approved');
  if (!['draft', 'stopped', 'done'].includes(c.status)) throw conflict(`The campaign is already ${c.status}.`, 'bad_state');
  const { rows } = await ctx.db.query(`UPDATE campaigns SET status = 'sending', started_at = COALESCE(started_at, now()), updated_at = now() WHERE id = $1 RETURNING *`, [id]);
  return rows[0];
}

export async function stopCampaign(ctx, id) {
  return tx(ctx.db, async (db) => {
    const c = await getCampaign(db, id);
    await db.query(`UPDATE campaigns SET status = 'stopped', updated_at = now() WHERE id = $1`, [id]);
    const q = await db.query(
      `UPDATE messages SET status = 'failed', error_title = 'Not sent: campaign stopped', failed_at = now(), updated_at = now()
       WHERE campaign_id = $1 AND status = 'queued'`, [id]);
    return { key: c.key, cancelled: q.rowCount };
  });
}

/** Resend to people Meta held back with the per-person marketing limit (131049), like coldRetrySend. */
export async function retryLimited(ctx, id) {
  return tx(ctx.db, async (db) => {
    const c = await getCampaign(db, id);
    const { rows } = await db.query(
      `UPDATE campaign_recipients r SET message_id = NULL, send = true,
         notes = 'Resent: was ' || COALESCE(m.error_code::text, '') || ' ' || COALESCE(m.error_title, '') || COALESCE(' | ' || r.notes, ''),
         updated_at = now()
       FROM messages m, contacts c
       WHERE r.message_id = m.id AND c.id = r.contact_id AND r.campaign_id = $1 AND m.status = 'failed' AND m.error_code = 131049
         AND c.opted_out_at IS NULL
       RETURNING r.id`, [id]);
    if (rows.length) await db.query(`UPDATE campaigns SET status = 'sending', updated_at = now() WHERE id = $1`, [id]);
    return { key: c.key, requeued: rows.length };
  });
}

/** Background tick: sends the next batch for every campaign that is 'sending' and inside its window. */
export async function campaignsTick(ctx) {
  const { rows: live } = await ctx.db.query(`SELECT * FROM campaigns WHERE status = 'sending' ORDER BY id`);
  let queued = 0;
  for (const c of live) {
    const now = Date.now();
    if (c.not_before && now < new Date(c.not_before).getTime()) continue;
    if (c.not_after && now > new Date(c.not_after).getTime()) {
      await ctx.db.query(`UPDATE campaign_recipients SET skip_reason = 'send window ended', updated_at = now() WHERE campaign_id = $1 AND message_id IS NULL AND send`, [c.id]);
      await ctx.db.query(`UPDATE campaigns SET status = 'done', updated_at = now() WHERE id = $1`, [c.id]);
      continue;
    }
    queued += await tx(ctx.db, async (db) => {
      const t = await templateFor(db, c);
      const { rows } = await db.query(`${recipientsQuery} AND r.send ORDER BY r.row_no NULLS LAST, r.id LIMIT ${BATCH} FOR UPDATE OF r SKIP LOCKED`, [c.id]);
      let n = 0;
      for (const r of rows) {
        const why = skipReason(ctx, r, t.category);
        if (why) {
          await db.query('UPDATE campaign_recipients SET send = false, skip_reason = $2, updated_at = now() WHERE id = $1', [r.id, why]);
          continue;
        }
        const vars = varsFor(c, r);
        const msg = await createOutbound(db, {
          conversationId: r.conversation_id, contactId: r.contact_id, source: 'campaign', kind: 'template', templateName: t.name,
          campaignId: c.id, body: renderBody(t.components, vars),
          payload: buildTemplatePayload({ to: r.wa_id, template: t, vars, mediaUrl: c.header_media_url }),
          idempotencyKey: `campaign:${c.id}:${r.contact_id}:${r.notes?.startsWith('Resent') ? r.updated_at.getTime() : 0}`,
        });
        if (msg) {
          await db.query('UPDATE campaign_recipients SET message_id = $2, updated_at = now() WHERE id = $1', [r.id, msg.id]);
          n++;
        }
      }
      if (rows.length < BATCH) await db.query(`UPDATE campaigns SET status = 'done', updated_at = now() WHERE id = $1`, [c.id]);
      if (n) await publish(db, 'campaign', { key: c.key });
      return n;
    });
  }
  return queued;
}

export async function getCampaign(db, id) {
  const { rows } = await db.query('SELECT * FROM campaigns WHERE id = $1', [id]);
  if (!rows[0]) throw notFound('Campaign not found');
  return rows[0];
}
