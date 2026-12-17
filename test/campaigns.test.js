import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import request from 'supertest';
import { createApp } from '../src/http/app.js';
import { campaignsTick } from '../src/domain/campaigns.js';
import { TEMPLATES } from '../src/seed/data.js';
import { addUser, drain, ORIGIN, receive, setup, webhookBody } from './helpers.js';
import { createHmac } from 'node:crypto';

describe('campaigns, opt-outs and lead lists', () => {
  let ctx, app, admin, id;
  before(async () => {
    ctx = await setup({ AUTOREPLY_ENABLED: 'false' });
    app = createApp(ctx, { sse: { handler: (req, res) => res.end() } });
    for (const t of TEMPLATES) ctx.wa.templates.set(t.name, { name: t.name, language: 'en', status: 'APPROVED', category: t.category, components: t.components });
    await addUser(ctx, { email: 'admin@test.example', role: 'admin' });
    admin = request.agent(app);
    await admin.post('/api/v1/session').send({ email: 'admin@test.example', password: 'correct-horse-battery' });
  });
  after(() => ctx.db.end());

  it('syncs templates from WhatsApp', async () => {
    const res = await admin.post('/api/v1/templates/sync').set('origin', ORIGIN);
    assert.equal(res.status, 200);
    const list = await admin.get('/api/v1/templates');
    assert.equal(list.body.items.length, TEMPLATES.length);
    assert.ok(list.body.items.every((t) => t.status === 'APPROVED'));
  });

  it('creates a campaign with an audience and previews who would get it', async () => {
    const audience = [
      { waId: '+44 7700 900801', name: 'Ada Lovelace', course: 'SQL Foundations' },
      { waId: '447700900802', name: 'Alan Turing', course: 'Python for Data Science' },
      { waId: '12125550150', name: 'US Lead' },
      { waId: '447700900001', name: 'Team phone' },
      { waId: '447700900803', name: 'Said Stop' },
      { waId: '447700900804', name: 'No Send', send: false },
      { waId: 'not a number', name: 'Bad' },
    ];
    const res = await admin.post('/api/v1/campaigns').set('origin', ORIGIN)
      .send({ key: 'Re-warm test', templateName: 'bp_rewarm_cold_leads', bodyVars: ['{first}', '{course}'], audience });
    assert.equal(res.status, 201);
    assert.equal(res.body.added, 6);
    assert.deepEqual(res.body.invalid, ['not a number']);
    id = res.body.id;
    await receive(ctx, '447700900803', 'STOP');
    const p = await admin.post(`/api/v1/campaigns/${id}/preview`).set('origin', ORIGIN);
    assert.equal(p.body.willSend, 2);
    assert.deepEqual(p.body.skipped, { 'marketing not delivered to this country code': 1, 'team / test number': 1, 'said STOP': 1, 'Send? = no': 1 });
    const ada = p.body.sample.find((s) => s.name === 'Ada Lovelace');
    assert.match(ada.body, /Hi Ada, you asked us about SQL Foundations/);
  });

  it('a duplicate campaign key is a 409', async () => {
    const res = await admin.post('/api/v1/campaigns').set('origin', ORIGIN).send({ key: 'Re-warm test', templateName: 'bp_rewarm_cold_leads' });
    assert.equal(res.status, 409);
  });

  it('test sends only go to configured test numbers', async () => {
    const bad = await admin.post(`/api/v1/campaigns/${id}/test`).set('origin', ORIGIN).send({ to: '447700900801' });
    assert.equal(bad.status, 400);
    const ok = await admin.post(`/api/v1/campaigns/${id}/test`).set('origin', ORIGIN).send({});
    assert.equal(ok.status, 202);
  });

  it('start + tick queues each eligible person once; the worker sends them', async () => {
    assert.equal((await admin.post(`/api/v1/campaigns/${id}/start`).set('origin', ORIGIN)).body.status, 'sending');
    assert.equal(await campaignsTick(ctx), 2);
    assert.equal(await campaignsTick(ctx), 0);
    // Adding the same people again does not create second rows.
    const again = await admin.post(`/api/v1/campaigns/${id}/recipients`).set('origin', ORIGIN).send({ audience: [{ waId: '447700900801' }] });
    assert.equal(again.body.added, 0);
    await drain(ctx);
    const sent = ctx.wa.sent.filter((s) => s.type === 'template' && s.template.name === 'bp_rewarm_cold_leads');
    assert.equal(sent.length, 3); // two people + the test copy
    const ada = sent.find((s) => s.to === '447700900801');
    assert.deepEqual(ada.template.components[0].parameters.map((x) => x.text), ['Ada', 'SQL Foundations']);
    const { rows } = await ctx.db.query(`SELECT r.name, r.send, r.skip_reason FROM campaign_recipients r WHERE r.campaign_id = $1 AND r.message_id IS NULL ORDER BY r.row_no`, [id]);
    assert.deepEqual(rows.map((r) => [r.name, r.send, r.skip_reason]), [
      ['US Lead', false, 'marketing not delivered to this country code'], ['Team phone', false, 'team / test number'],
      ['Said Stop', false, 'said STOP'], ['No Send', false, null]]);
  });

  it('retry-limited resends only to people Meta held back with 131049', async () => {
    const { rows: [m] } = await ctx.db.query(`SELECT m.id, m.wamid FROM messages m JOIN contacts c ON c.id = m.contact_id WHERE c.wa_id = '447700900802' AND m.campaign_id = $1`, [id]);
    const body = JSON.stringify(webhookBody({ statuses: [{ id: m.wamid, status: 'failed', timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: '447700900802', errors: [{ code: 131049, title: 'limit' }] }] }));
    await request(app).post('/webhooks/whatsapp').set('content-type', 'application/json')
      .set('x-hub-signature-256', `sha256=${createHmac('sha256', 'test-app-secret').update(body).digest('hex')}`).send(body);
    await drain(ctx);
    const r = await admin.post(`/api/v1/campaigns/${id}/retry-limited`).set('origin', ORIGIN);
    assert.equal(r.body.requeued, 1);
    assert.equal(await campaignsTick(ctx), 1);
  });

  it('STOP marks the contact, notes the lead list and blocks marketing templates', async () => {
    const { rows: [c] } = await ctx.db.query(`SELECT opted_out_at, opt_out_message FROM contacts WHERE wa_id = '447700900803'`);
    assert.ok(c.opted_out_at);
    const { rows: [r] } = await ctx.db.query(`SELECT send, notes FROM campaign_recipients r JOIN contacts c ON c.id = r.contact_id WHERE c.wa_id = '447700900803'`);
    assert.equal(r.send, false);
    assert.match(r.notes, /^STOP: asked to stop on WhatsApp/);
    assert.equal(ctx.notified.some((n) => n.type === 'contact.opted_out'), true);
    const t = await admin.post('/api/v1/conversations/447700900803/templates').set('origin', ORIGIN).send({ template: 'bp_course_intro', vars: ['Said'] });
    assert.equal(t.status, 409);
    const list = await admin.get('/api/v1/opt-outs');
    assert.equal(list.body.items[0].wa_id, '447700900803');
  });

  it('stop cancels what is still queued', async () => {
    const res = await admin.post('/api/v1/campaigns').set('origin', ORIGIN)
      .send({ key: 'Stop me', templateName: 'bp_course_intro', audience: [{ waId: '447700900810' }, { waId: '447700900811' }] });
    await admin.post(`/api/v1/campaigns/${res.body.id}/start`).set('origin', ORIGIN);
    await campaignsTick(ctx);
    const stop = await admin.post(`/api/v1/campaigns/${res.body.id}/stop`).set('origin', ORIGIN);
    assert.equal(stop.body.cancelled, 2);
  });

  it('lists campaigns with delivery counts and pages through recipients', async () => {
    const list = await admin.get('/api/v1/campaigns');
    const c = list.body.items.find((x) => x.id === id);
    assert.equal(c.recipients, 6);
    const p1 = await admin.get(`/api/v1/campaigns/${id}/recipients?limit=4`);
    assert.equal(p1.body.items.length, 4);
    assert.ok(p1.body.nextCursor);
    const p2 = await admin.get(`/api/v1/campaigns/${id}/recipients?limit=4&cursor=${encodeURIComponent(p1.body.nextCursor)}`);
    assert.equal(p2.body.items.length, 2);
    assert.equal(p2.body.nextCursor, null);
  });
});
