import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import request from 'supertest';
import { createApp } from '../src/http/app.js';
import { drain, minutesAgo, setup, textMessage, ts, webhookBody } from './helpers.js';

const sign = (body, secret = 'test-app-secret') => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
const post = (app, obj, { secret } = {}) => {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  return request(app).post('/webhooks/whatsapp').set('content-type', 'application/json').set('x-hub-signature-256', sign(body, secret)).send(body);
};

describe('WhatsApp webhook', () => {
  let ctx, app;
  before(async () => { ctx = await setup(); app = createApp(ctx, { sse: { handler: () => {} } }); });
  after(() => ctx.db.end());

  it('answers the GET verification handshake only with the right token', async () => {
    const ok = await request(app).get('/webhooks/whatsapp').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'test-verify-token', 'hub.challenge': '12345' });
    assert.equal(ok.status, 200);
    assert.equal(ok.text, '12345');
    const bad = await request(app).get('/webhooks/whatsapp').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '1' });
    assert.equal(bad.status, 403);
  });

  it('rejects a body whose X-Hub-Signature-256 does not match', async () => {
    const res = await post(app, webhookBody(textMessage('447700900500', 'hi')), { secret: 'wrong-secret' });
    assert.equal(res.status, 401);
    const missing = await request(app).post('/webhooks/whatsapp').set('content-type', 'application/json').send('{}');
    assert.equal(missing.status, 401);
    assert.equal((await ctx.db.query('SELECT count(*)::int AS n FROM webhook_events')).rows[0].n, 0);
  });

  it('stores a signed delivery once and queues one job, even when Meta sends it twice', async () => {
    const body = JSON.stringify(webhookBody(textMessage('447700900501', 'Is the course online?', { id: 'wamid.DUP1' })));
    assert.equal((await post(app, body)).status, 200);
    assert.equal((await post(app, body)).status, 200);
    const { rows } = await ctx.db.query(`SELECT count(*)::int AS n FROM jobs WHERE queue = 'webhook.process'`);
    assert.equal(rows[0].n, 1);
  });

  it('acknowledges a signed body that is not JSON (so Meta does not retry it forever)', async () => {
    assert.equal((await post(app, 'not json')).status, 200);
  });

  it('processing creates the contact, the message and opens the 24-hour window', async () => {
    await drain(ctx);
    const { rows } = await ctx.db.query(
      `SELECT c.wa_id, c.profile_name, m.body, m.direction, cv.last_inbound_at FROM messages m JOIN contacts c ON c.id = m.contact_id
       JOIN conversations cv ON cv.id = m.conversation_id WHERE m.wamid = 'wamid.DUP1'`);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].wa_id, '447700900501');
    assert.equal(rows[0].profile_name, 'Test Lead');
    assert.equal(rows[0].direction, 'in');
    assert.ok(rows[0].last_inbound_at);
    // The same message inside a different delivery (new body bytes) is still stored only once.
    const again = webhookBody({ ...textMessage('447700900501', 'Is the course online?', { id: 'wamid.DUP1' }), statuses: [] });
    again.entry[0].id = 'WABA-retry';
    await post(app, again);
    await drain(ctx);
    assert.equal((await ctx.db.query(`SELECT count(*)::int AS n FROM messages WHERE wamid = 'wamid.DUP1'`)).rows[0].n, 1);
  });

  it('applies status callbacks forward only, whatever order they arrive in', async () => {
    const { rows: [c] } = await ctx.db.query(`SELECT c.id, cv.id AS cv FROM contacts c JOIN conversations cv ON cv.contact_id = c.id WHERE wa_id = '447700900501'`);
    await ctx.db.query(`INSERT INTO messages (conversation_id, contact_id, direction, source, kind, body, wamid, status) VALUES ($1, $2, 'out', 'agent', 'text', 'Yes, fully online', 'wamid.OUT1', 'sent')`, [c.cv, c.id]);
    const st = (status, extra = {}) => ({ id: 'wamid.OUT1', status, timestamp: ts(new Date()), recipient_id: '447700900501', ...extra });
    await post(app, webhookBody({ statuses: [st('read')] }));
    await post(app, webhookBody({ statuses: [st('delivered')] }));
    await post(app, webhookBody({ statuses: [st('failed', { errors: [{ code: 131026, title: 'Message undeliverable' }] })] }));
    await drain(ctx);
    const { rows: [m] } = await ctx.db.query(`SELECT status, delivered_at, read_at, error_code FROM messages WHERE wamid = 'wamid.OUT1'`);
    assert.equal(m.status, 'read');
    assert.ok(m.delivered_at && m.read_at);
    assert.equal(m.error_code, null, 'a failure never overrides a message that reached the phone');
    assert.equal((await ctx.db.query(`SELECT count(*)::int AS n FROM message_status_events WHERE wamid = 'wamid.OUT1'`)).rows[0].n, 3);
  });

  it('records failures with their code for messages that did not arrive', async () => {
    const { rows: [c] } = await ctx.db.query(`SELECT c.id, cv.id AS cv FROM contacts c JOIN conversations cv ON cv.contact_id = c.id WHERE wa_id = '447700900501'`);
    await ctx.db.query(`INSERT INTO messages (conversation_id, contact_id, direction, source, kind, body, wamid, status) VALUES ($1, $2, 'out', 'campaign', 'template', 'Hi', 'wamid.OUT2', 'sent')`, [c.cv, c.id]);
    await post(app, webhookBody({ statuses: [{ id: 'wamid.OUT2', status: 'failed', timestamp: ts(new Date()), recipient_id: '447700900501',
      errors: [{ code: 131049, title: 'not delivered', error_data: { details: 'healthy ecosystem' } }] }] }));
    await drain(ctx);
    const { rows: [m] } = await ctx.db.query(`SELECT status, error_code, error_title FROM messages WHERE wamid = 'wamid.OUT2'`);
    assert.deepEqual([m.status, m.error_code, m.error_title], ['failed', 131049, 'healthy ecosystem']);
  });

  it('downloads media to object storage and serves it to signed-in users only', async () => {
    const bytes = Buffer.from('%PDF-1.4 test');
    ctx.wa.media.set('MEDIA1', { mime: 'application/pdf', sha256: null, bytes });
    await post(app, webhookBody({ contacts: [{ wa_id: '447700900502', profile: { name: 'Doc Sender' } }],
      messages: [{ from: '447700900502', id: 'wamid.DOC1', timestamp: ts(new Date()), type: 'document', document: { id: 'MEDIA1', mime_type: 'application/pdf', filename: 'cv.pdf' } }] }));
    await drain(ctx);
    const { rows: [md] } = await ctx.db.query(`SELECT id, status, s3_key, file_size FROM media WHERE wa_media_id = 'MEDIA1'`);
    assert.equal(md.status, 'stored');
    assert.equal(md.file_size, bytes.length);
    assert.ok(ctx.storage.objects.has(md.s3_key));
    const { rows: [m] } = await ctx.db.query(`SELECT body, kind FROM messages WHERE wamid = 'wamid.DOC1'`);
    assert.equal(m.kind, 'media');
    assert.match(m.body, /^📄 Document: cv\.pdf/);
    assert.equal((await request(app).get(`/api/v1/media/${md.id}`)).status, 401);
  });

  it('ignores a message timestamp from the future and keeps the window honest', async () => {
    await post(app, webhookBody(textMessage('447700900503', 'hello', { at: minutesAgo(-600) })));
    await drain(ctx);
    const { rows: [cv] } = await ctx.db.query(`SELECT cv.last_inbound_at FROM conversations cv JOIN contacts c ON c.id = cv.contact_id WHERE c.wa_id = '447700900503'`);
    assert.ok(new Date(cv.last_inbound_at).getTime() <= Date.now() + 1000);
  });
});
