// Fills an empty database with a realistic, fully synthetic demo: team accounts, approved templates, a lead-list
// campaign and four template campaigns with delivery outcomes, about 45 live conversations (open, closing and
// closed reply windows, agent replies, auto-replies, photos and documents in object storage, a STOP), journey
// sends and advisor requests. Times are relative to now, so the demo always looks current.
import { createHash, randomBytes } from 'node:crypto';
import { hashPassword } from '../domain/auth.js';
import { displayText, replyFor } from '../domain/autoreply.js';
import { optOut } from '../domain/optout.js';
import { renderBody } from '../domain/templatePayload.js';
import { tx } from '../db/pool.js';
import { AGENT_REPLIES, BUSINESS, CAPTIONS, FOLLOWUPS, OPENERS, TEMPLATES, makePdf, makePng, personas, rng, whoLine } from './data.js';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const wamid = () => `wamid.SEED${randomBytes(12).toString('hex').toUpperCase()}`;

export const DEMO_USERS = [
  { email: 'admin@brightpath.example', name: 'Alex Morgan', role: 'admin', envKey: 'SEED_ADMIN_PASSWORD', fallback: 'brightpath-admin' },
  { email: 'sam@brightpath.example', name: 'Sam Patel', role: 'agent', envKey: 'SEED_AGENT_PASSWORD', fallback: 'brightpath-agent' },
  { email: 'jordan@brightpath.example', name: 'Jordan Lee', role: 'agent', envKey: 'SEED_AGENT_PASSWORD', fallback: 'brightpath-agent' },
];

export async function isEmpty(db) {
  return (await db.query('SELECT NOT EXISTS (SELECT 1 FROM users) AND NOT EXISTS (SELECT 1 FROM contacts) AS empty')).rows[0].empty;
}

export async function seed(ctx, { now = Date.now(), withMedia = true, log = console } = {}) {
  const r = rng(2026);
  const people = personas();
  const at = (msAgo) => new Date(now - msAgo);
  const tz = ctx.brand.timezone;
  const failureText = ctx.messaging.failureReasons;

  // Media first (outside the transaction: object storage is not transactional).
  const files = [];
  if (withMedia) {
    await ctx.storage.ensureBucket();
    const make = [
      { kind: 'image', mime: 'image/png', bytes: makePng(220, [40, 110, 190]), caption: CAPTIONS[0] },
      { kind: 'image', mime: 'image/png', bytes: makePng(220, [200, 120, 40]), caption: CAPTIONS[1] },
      { kind: 'document', mime: 'application/pdf', bytes: makePdf('Brightpath demo · transcript'), filename: 'transcript.pdf' },
    ];
    for (const [i, f] of make.entries()) {
      const id = `seed-media-${i + 1}`;
      const key = `media/seed/${id}.${f.mime === 'image/png' ? 'png' : 'pdf'}`;
      await ctx.storage.put(key, f.bytes, f.mime);
      files.push({ ...f, id, key, sha: createHash('sha256').update(f.bytes).digest('hex') });
    }
  }

  return tx(ctx.db, async (db) => {
    const q = (sql, args) => db.query(sql, args);
    const one = async (sql, args) => (await q(sql, args)).rows[0];

    // ---------------------------------------------------------------- team
    const users = {};
    for (const u of DEMO_USERS) {
      const pw = process.env[u.envKey] || u.fallback;
      users[u.email] = (await one('INSERT INTO users (email, name, role, password_hash) VALUES ($1, $2, $3, $4) RETURNING id', [u.email, u.name, u.role, await hashPassword(pw)])).id;
    }
    const agents = [users['sam@brightpath.example'], users['jordan@brightpath.example']];

    // ---------------------------------------------------------------- templates
    const tpl = {};
    for (const t of TEMPLATES) {
      await q(`INSERT INTO templates (name, language, category, status, components, meta_id, synced_at) VALUES ($1, 'en', $2, 'APPROVED', $3, $4, now())`,
        [t.name, t.category, JSON.stringify(t.components), String(900 + TEMPLATES.indexOf(t))]);
      tpl[t.name] = t;
    }

    // ---------------------------------------------------------------- contacts + conversations
    const contact = {};
    const test = ctx.brand.testNumbers[0];
    for (const p of [{ waId: test, name: 'Alex Morgan', who: 'Team test phone' }, ...people]) {
      const c = await one(`INSERT INTO contacts (wa_id, name, profile_name, who, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [p.waId, p.name, p.name.split(' ')[0], p.who || whoLine(p), at(30 * DAY)]);
      const cv = await one('INSERT INTO conversations (contact_id, created_at) VALUES ($1, $2) RETURNING id', [c.id, at(30 * DAY)]);
      contact[p.waId] = { ...c, conversation_id: cv.id, persona: p };
    }

    // ---------------------------------------------------------------- helpers
    async function statusTrail(m, outcome, sentAt) {
      const ev = [['sent', sentAt]];
      if (outcome.status === 'delivered' || outcome.status === 'read') ev.push(['delivered', new Date(sentAt.getTime() + r.int(2, 40) * 1000)]);
      if (outcome.status === 'read') ev.push(['read', new Date(sentAt.getTime() + r.int(3, 300) * MIN)]);
      if (outcome.status === 'failed') ev.splice(0, 1, ['failed', new Date(sentAt.getTime() + 2000)]);
      for (const [s, t] of ev) {
        if (t.getTime() > now) continue;
        await q('INSERT INTO message_status_events (wamid, status, occurred_at, error_code, error_title) VALUES ($1, $2, $3, $4, $5)',
          [m.wamid, s, t, s === 'failed' ? outcome.code : null, s === 'failed' ? outcome.title : null]);
      }
      const get = (s) => ev.find((e) => e[0] === s)?.[1] || null;
      return { delivered: get('delivered'), read: get('read') && get('read').getTime() <= now ? get('read') : null };
    }

    function outcomeFor(waId, category) {
      if (waId.endsWith('13')) return { status: 'failed', code: 131026, title: 'Message undeliverable' };
      if (category === 'MARKETING' && (waId.endsWith('47') || waId.endsWith('87') || waId.endsWith('29'))) {
        return { status: 'failed', code: 131049, title: 'This message was not delivered to maintain healthy ecosystem engagement.' };
      }
      const x = r.next();
      return { status: x < 0.64 ? 'read' : x < 0.93 ? 'delivered' : 'sent' };
    }

    async function out({ waId, source, kind, body, sentAt, outcome = { status: 'read' }, campaignId = null, templateName = null, userId = null, payload = null }) {
      const c = contact[waId];
      const id = wamid();
      const m = await one(
        `INSERT INTO messages (conversation_id, contact_id, direction, source, kind, body, wamid, template_name, campaign_id, payload, status,
           error_code, error_title, sent_by_user_id, created_at, sent_at, failed_at)
         VALUES ($1, $2, 'out', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING *`,
        [c.conversation_id, c.id, source, kind, body, id, templateName, campaignId, payload, outcome.status,
          outcome.code || null, outcome.title || null, userId, sentAt, outcome.status === 'failed' ? null : sentAt, outcome.status === 'failed' ? new Date(sentAt.getTime() + 2000) : null]);
      const trail = await statusTrail(m, outcome, sentAt);
      let status = outcome.status;
      if (status === 'read' && !trail.read) status = trail.delivered ? 'delivered' : 'sent';
      await q('UPDATE messages SET status = $2, delivered_at = $3, read_at = $4 WHERE id = $1', [m.id, status, trail.delivered, trail.read]);
      await q('UPDATE conversations SET last_message_at = GREATEST(COALESCE(last_message_at, $2), $2) WHERE id = $1', [c.conversation_id, sentAt]);
      return { ...m, status };
    }

    async function inbound({ waId, kind = 'text', body, atTime, context = null, credit = null, mediaFile = null }) {
      const c = contact[waId];
      let mediaId = null;
      if (mediaFile) {
        mediaId = (await one(`INSERT INTO media (wa_media_id, mime_type, sha256, file_size, filename, s3_key, status, stored_at, created_at)
          VALUES ($1, $2, $3, $4, $5, $6, 'stored', $7, $7) RETURNING id`,
        [mediaFile.id, mediaFile.mime, mediaFile.sha, mediaFile.bytes.length, mediaFile.filename || null, mediaFile.key, atTime])).id;
      }
      const m = await one(
        `INSERT INTO messages (conversation_id, contact_id, direction, source, kind, body, wamid, context_wamid, credited_campaign_id, credit_how, media_id, status, created_at)
         VALUES ($1, $2, 'in', 'inbound', $3, $4, $5, $6, $7, $8, $9, 'received', $10) RETURNING *`,
        [c.conversation_id, c.id, kind, body, wamid(), context, credit?.id || null, credit?.how || null, mediaId, atTime]);
      await q(`UPDATE conversations SET last_inbound_at = GREATEST(COALESCE(last_inbound_at, $2), $2), last_message_at = GREATEST(COALESCE(last_message_at, $2), $2) WHERE id = $1`,
        [c.conversation_id, atTime]);
      if (credit?.recipient) await q('UPDATE campaign_recipients SET reply_text = $2, replied_at = $3 WHERE campaign_id = $4 AND contact_id = $1', [c.id, body, atTime, credit.id]);
      return m;
    }

    async function campaign({ key, name, about, kind = 'template', template, sentAgo, list, vars = (p) => [p.first], buttons = () => [] }) {
      const t = tpl[template];
      const first = at(sentAgo);
      const k = await one(
        `INSERT INTO campaigns (key, name, about, kind, template_name, status, created_by, created_at, started_at, first_sent_at, body_vars)
         VALUES ($1, $2, $3, $4, $5, 'done', $6, $7, $7, $7, $8) RETURNING *`,
        [key, name, about, kind, template, users['admin@brightpath.example'], first, JSON.stringify(kind === 'lead_list' ? ['{first}', '{course}'] : ['{first}'])]);
      const sends = new Map();
      let row = 0;
      for (const p of list) {
        row++;
        const waId = p.waId;
        const usSkip = kind === 'lead_list' && waId.startsWith('1');
        const rec = await one(
          `INSERT INTO campaign_recipients (campaign_id, contact_id, row_no, name, segment, course_interest, priority, city, send, skip_reason, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
          [k.id, contact[waId].id, row, p.name, p.segment || null, p.course || null, p.priority || null, p.city || null, !usSkip,
            usSkip ? 'marketing not delivered to this country code' : null, first]);
        if (usSkip || (kind !== 'lead_list' && waId.startsWith('1') && t.category === 'MARKETING')) continue;
        const sentAt = new Date(first.getTime() + row * r.int(900, 2500));
        const payload = { to: waId, type: 'template', template: { name: template, language: { code: 'en' } } };
        const m = await out({ waId, source: 'campaign', kind: 'template', body: renderBody(t.components, vars(p)), sentAt, outcome: outcomeFor(waId, t.category),
          campaignId: k.id, templateName: template, payload: { ...payload, vars: vars(p), buttons: buttons(p) } });
        await q('UPDATE campaign_recipients SET message_id = $2 WHERE id = $1', [rec.id, m.id]);
        sends.set(waId, { ...m, campaign: k, recipient: kind === 'lead_list' });
      }
      return { campaign: k, sends };
    }

    // ---------------------------------------------------------------- campaigns
    const P = (a, b) => people.slice(a, b);
    const testPersona = { waId: test, name: 'Alex Morgan (test phone)', first: 'Alex', course: 'SQL Foundations', segment: 'Team', priority: 'P3', city: 'London' };
    const cold = await campaign({ key: 'Cold leads re-warm · 2 Dec', name: 'Cold leads re-warm', kind: 'lead_list', template: 'bp_rewarm_cold_leads', sentAgo: 14 * DAY + 3 * HOUR,
      about: 'Nudge to leads with no enquiry in 30+ days: next cohort, early places, offer of an advisor call.', list: [testPersona, ...P(0, 100)], vars: (p) => [p.first, p.course] });
    const invite = await campaign({ key: 'Open evening invite · 7 Dec', name: 'Open evening · invitation', template: 'bp_open_evening_invite', sentAgo: 9 * DAY + 5 * HOUR,
      about: 'Invitation to the free Data Careers Open Evening (Thu 14 Jan, 6:30 PM UK time) with Remind me and Save my seat buttons.', list: P(20, 95) });
    const guide = await campaign({ key: 'Course guide · Data Analytics', name: 'Course guide · Data Analytics', template: 'bp_course_intro', sentAgo: 6 * DAY + 2 * HOUR,
      about: 'Bootcamp intro with the course guide offer, sent to webinar sign-ups and brochure downloads.', list: P(60, 125) });
    const appl = await campaign({ key: 'Application follow-up · 12 Dec', name: 'Application follow-up', template: 'bp_application_followup', sentAgo: 4 * DAY + 6 * HOUR,
      about: 'Reminder to people who started an application and did not finish it, with a link back to their form.', list: P(100, 126), vars: (p) => [p.first, p.course], buttons: () => [randomBytes(4).toString('hex')] });
    const welcome = await campaign({ key: 'Welcome · January cohort', name: 'Welcome · January cohort', template: 'bp_welcome_cohort', sentAgo: 1 * DAY + 4 * HOUR,
      about: 'Welcome note with the first class date for everyone who enrolled in the January cohort.', list: P(130, 142), vars: (p) => [p.first, 'Mon 4 Jan, 7 PM'] });
    // A test send to the team phone: tagged (TEST), so the dashboard leaves it out.
    await campaign({ key: 'Course guide · Data Analytics (TEST)', name: 'Course guide (test)', template: 'bp_course_intro', sentAgo: 6 * DAY + 3 * HOUR, about: 'Test send', list: [testPersona] });

    // Journeys (event-driven utility messages): payment received.
    const jr = await one(`INSERT INTO campaigns (key, name, about, kind, template_name, status, first_sent_at, created_at)
      VALUES ('Journey · bp_payment_received', 'Payment received (journey)', 'Sent automatically when a payment is confirmed.', 'journey', 'bp_payment_received', 'sending', $1, $1) RETURNING *`, [at(3 * DAY)]);
    for (const [i, p] of P(130, 136).entries()) {
      const sentAt = at(3 * DAY - i * 7 * HOUR);
      const vars = [p.first, p.course];
      const m = await out({ waId: p.waId, source: 'journey', kind: 'template', body: renderBody(tpl.bp_payment_received.components, vars), sentAt,
        outcome: outcomeFor(p.waId, 'UTILITY'), campaignId: jr.id, templateName: 'bp_payment_received', payload: { to: p.waId, type: 'template', template: { name: 'bp_payment_received' }, vars } });
      await q(`INSERT INTO journey_messages (mode, status, dedupe_key, template_name, to_wa_id, name, vars, due_at, detail, message_id, sent_at, created_at)
        VALUES ('live', 'sent', $1, 'bp_payment_received', $2, $3, $4, $5, $6, $7, $5, $5)`,
      [`payment:${p.waId}:${i}`, p.waId, p.name, JSON.stringify(vars), sentAt, `payment confirmed · ${p.course}`, m.id]);
    }
    await q(`INSERT INTO journey_messages (mode, status, dedupe_key, template_name, to_wa_id, name, vars, due_at, detail, created_at)
      VALUES ('live', 'queued', $1, 'bp_welcome_cohort', $2, $3, $4, $5, 'enrolled · waits for quiet hours to end', $6)`,
    [`welcome:${people[142].waId}`, people[142].waId, people[142].name, JSON.stringify([people[142].first, 'Mon 4 Jan, 7 PM']), at(-2 * HOUR), at(1 * HOUR)]);

    // ---------------------------------------------------------------- conversations
    const sendsOf = (waId) => [cold, invite, guide, appl, welcome].map((c) => c.sends.get(waId)).filter(Boolean).sort((a, b) => b.created_at - a.created_at);
    const creditFor = (waId, when, context) => {
      const all = sendsOf(waId).filter((s) => s.created_at <= when);
      const hit = context ? all.find((s) => s.wamid === context) : null;
      if (hit) return { id: hit.campaign.id, how: 'Replied to that message', recipient: hit.recipient };
      return all[0] ? { id: all[0].campaign.id, how: 'Latest campaign they got before writing', recipient: all[0].recipient } : null;
    };
    const agentText = (p, i) => AGENT_REPLIES[i % AGENT_REPLIES.length].replace('{first}', p.first);
    const suggestFor = (p) => `Hi ${p.first}! Thanks for your message 😊 ${r.pick(['Our next cohort starts on 1 February, and classes are live online two evenings a week.', 'I can call you today to explain the course and the payment options. What time suits you?', 'Here is the course page with the full details: https://brightpath.example/courses'])}`;

    // People who reply: those whose campaign message was read, plus a few who wrote in first.
    const pool = r.shuffle(people.filter((p) => !p.waId.endsWith('13')).slice(0, 142));
    const plan = [];
    // ages of their latest message (ms ago): 9 fresh unanswered, 7 answered today, 3 closing, the rest older
    const ages = [5 * MIN, 12 * MIN, 26 * MIN, 48 * MIN, 75 * MIN, 2 * HOUR, 3 * HOUR, 4.5 * HOUR, 6 * HOUR,
      7 * HOUR, 9 * HOUR, 11 * HOUR, 13 * HOUR, 15 * HOUR, 17 * HOUR, 19 * HOUR,
      21 * HOUR, 22.5 * HOUR, 23.4 * HOUR,
      ...Array.from({ length: 26 }, (_, i) => 26 * HOUR + i * 11 * HOUR + r.int(0, 5) * HOUR)];
    for (const [i, age] of ages.entries()) plan.push({ p: pool[i], age, i });

    let agentTurn = 0;
    const special = { stop: plan[22], advisor: plan[3], remind: plan[10], photo: plan[1], photo2: plan[14], doc: plan[24], location: plan[28], failedReply: plan[30] };
    for (const { p, age, i } of plan) {
      const lastAt = at(age);
      const sends = sendsOf(p.waId);
      const latest = sends[0];
      const startAt = new Date(lastAt.getTime() - r.int(20, 180) * MIN);
      const unanswered = i < 9 || (i >= 16 && i < 19);
      let t = latest && latest.created_at < startAt ? startAt : new Date(Math.max(startAt.getTime(), (latest?.created_at?.getTime() || 0) + 10 * MIN));
      if (t > lastAt) t = new Date(lastAt.getTime() - 30 * MIN);

      // First message: a button tap on their campaign message, or a question.
      let first;
      if (special.advisor?.p === p && latest) {
        first = await inbound({ waId: p.waId, kind: 'button', body: 'Yes, call me', atTime: t, context: latest.wamid, credit: creditFor(p.waId, t, latest.wamid) });
        const ar = replyFor('advisor', p.name, { event: ctx.autoreply.event, brand: ctx.brand });
        await out({ waId: p.waId, source: 'auto_reply', kind: 'interactive', body: displayText(ar), sentAt: new Date(t.getTime() + 2000), outcome: { status: 'read' }, payload: { to: p.waId, ...ar } });
        await q(`INSERT INTO lead_requests (contact_id, message_id, source, interest, notes, created_at) VALUES ($1, $2, 'whatsapp', $3, $4, $5)`,
          [contact[p.waId].id, first.id, p.course, 'Tapped "Yes, call me" on the re-warm message', t]);
      } else if (special.remind?.p === p) {
        const ctxWamid = invite.sends.get(p.waId)?.wamid || latest?.wamid || null;
        first = await inbound({ waId: p.waId, kind: 'button', body: 'Remind me', atTime: t, context: ctxWamid, credit: creditFor(p.waId, t, ctxWamid) });
        const ar = replyFor('remind', p.name, { event: ctx.autoreply.event, brand: ctx.brand });
        await out({ waId: p.waId, source: 'auto_reply', kind: 'interactive', body: displayText(ar), sentAt: new Date(t.getTime() + 2000), outcome: { status: 'read' }, payload: { to: p.waId, ...ar } });
      } else if (latest && r.chance(0.35)) {
        first = await inbound({ waId: p.waId, kind: 'button', body: r.pick(['Send me the guide', 'Yes, call me', 'Remind me']).replace(/Yes, call me|Remind me/, (x) => (latest.template_name === 'bp_course_intro' ? 'Send me the guide' : x)), atTime: t, context: latest.wamid, credit: creditFor(p.waId, t, latest.wamid) });
      } else {
        first = await inbound({ waId: p.waId, body: OPENERS[i % OPENERS.length], atTime: t, credit: creditFor(p.waId, t, null) });
      }
      void first;

      if (lastAt.getTime() - t.getTime() > 10 * MIN) {
        // An agent answered, and they may have written again.
        const replyAt = new Date(t.getTime() + r.int(4, 25) * MIN);
        const userId = agents[agentTurn++ % agents.length];
        const failed = special.failedReply?.p === p;
        await out({ waId: p.waId, source: 'agent', kind: 'text', body: agentText(p, i), sentAt: replyAt, userId,
          outcome: failed ? { status: 'failed', code: 131047, title: 'Re-engagement message' } : { status: age < 2 * HOUR ? 'delivered' : 'read' },
          payload: { to: p.waId, type: 'text', text: { body: agentText(p, i), preview_url: true } } });
      }

      // Their latest message.
      let body = r.pick(FOLLOWUPS);
      let kind = 'text';
      let mediaFile = null;
      if (special.photo?.p === p && files[0]) { kind = 'media'; mediaFile = files[0]; body = `📷 Photo: ${files[0].caption}`; }
      else if (special.photo2?.p === p && files[1]) { kind = 'media'; mediaFile = files[1]; body = `📷 Photo: ${files[1].caption}`; }
      else if (special.doc?.p === p && files[2]) { kind = 'media'; mediaFile = files[2]; body = `📄 Document: ${files[2].filename}`; }
      else if (special.location?.p === p) { kind = 'location'; body = `📍 Location: Brightpath study hub, ${p.city}`; }
      else if (special.stop?.p === p) body = 'STOP';
      const lastMsg = lastAt.getTime() - t.getTime() > 10 * MIN || kind !== 'text' || body === 'STOP'
        ? await inbound({ waId: p.waId, kind, body, atTime: lastAt, mediaFile, credit: creditFor(p.waId, lastAt, null) })
        : null;

      if (body === 'STOP' && lastMsg) {
        const c = (await q('SELECT * FROM contacts WHERE id = $1', [contact[p.waId].id])).rows[0];
        await optOut(db, { contact: c, messageId: lastMsg.id, text: body, at: lastAt, brandTz: tz });
        const ar = replyFor('stop', p.name, { event: ctx.autoreply.event, brand: ctx.brand });
        await out({ waId: p.waId, source: 'auto_reply', kind: 'text', body: displayText(ar), sentAt: new Date(lastAt.getTime() + 2000), outcome: { status: 'read' }, payload: { to: p.waId, ...ar } });
        continue;
      }
      if (!unanswered && age < 23 * HOUR && lastMsg) {
        const userId = agents[agentTurn++ % agents.length];
        await out({ waId: p.waId, source: 'agent', kind: 'text', body: agentText(p, i + 3), sentAt: new Date(lastAt.getTime() + r.int(3, 12) * MIN), userId,
          outcome: { status: age < 3 * HOUR ? 'delivered' : 'read' }, payload: { to: p.waId, type: 'text', text: { body: agentText(p, i + 3) } } });
      } else if (unanswered) {
        const target = lastMsg || first;
        await q('UPDATE conversations SET suggested_reply = $2, suggested_for_message_id = $3 WHERE contact_id = $1', [contact[p.waId].id, suggestFor(p), target.id]);
      }
    }

    // A message to the team test phone, so it shows as "(test phone)" in the chats.
    await inbound({ waId: test, body: 'Test from the team phone ✅', atTime: at(6 * DAY + 2 * HOUR) });
    await q(`INSERT INTO settings (key, value) VALUES ('journeys', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify({ mode: 'live', testTo: test })]);

    const counts = (await one(`SELECT (SELECT count(*) FROM contacts) AS contacts, (SELECT count(*) FROM messages) AS messages,
      (SELECT count(*) FROM campaigns) AS campaigns, (SELECT count(*) FROM messages WHERE direction = 'in') AS inbound`));
    log.info?.(counts, 'demo data seeded');
    void BUSINESS; void failureText;
    return counts;
  });
}
