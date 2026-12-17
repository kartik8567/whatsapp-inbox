import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import request from 'supertest';
import { createApp } from '../src/http/app.js';
import { queueReply } from '../src/domain/replies.js';
import { sendQueuedMessage } from '../src/domain/sender.js';
import { WhatsAppApiError } from '../src/providers/whatsapp.js';
import { addUser, drain, minutesAgo, ORIGIN, receive, setup } from './helpers.js';

describe('agent replies and the 24-hour window', () => {
  let ctx, app, agent;
  before(async () => {
    ctx = await setup({ AUTOREPLY_ENABLED: 'false' });
    app = createApp(ctx, { sse: { handler: (req, res) => res.end() } });
    await addUser(ctx);
    agent = request.agent(app);
    await agent.post('/api/v1/session').send({ email: 'agent@test.example', password: 'correct-horse-battery' });
  });
  after(() => ctx.db.end());
  const reply = (num, text, key) => {
    const r = agent.post(`/api/v1/conversations/${num}/replies`).set('origin', ORIGIN);
    if (key) r.set('idempotency-key', key);
    return r.send({ text });
  };

  it('queues a free-form reply inside the window and the worker sends it', async () => {
    await receive(ctx, '447700900700', 'Do I need coding experience?', { at: minutesAgo(30) });
    const res = await reply('447700900700', 'No coding needed to start!');
    assert.equal(res.status, 202);
    assert.equal(res.body.status, 'queued');
    await drain(ctx);
    const { rows: [m] } = await ctx.db.query('SELECT status, wamid, sent_by_user_id, payload FROM messages WHERE id = $1', [res.body.id]);
    assert.equal(m.status, 'sent');
    assert.match(m.wamid, /^wamid\.MEM/);
    assert.ok(m.sent_by_user_id);
    assert.equal(ctx.wa.sent.at(-1).text.body, 'No coding needed to start!');
  });

  it('the same Idempotency-Key saves the reply once', async () => {
    const a = await reply('447700900700', 'Classes are on Tuesday evenings.', 'retry-key-123');
    const b = await reply('447700900700', 'Classes are on Tuesday evenings.', 'retry-key-123');
    assert.equal(a.status, 202);
    assert.equal(b.status, 200);
    assert.equal(b.body.replayed, true);
    assert.equal(a.body.id, b.body.id);
  });

  it('refuses free-form replies outside the 24-hour window, and to numbers that never wrote', async () => {
    await receive(ctx, '447700900701', 'Hello?', { at: minutesAgo(25 * 60) });
    const closed = await reply('447700900701', 'Sorry for the delay');
    assert.equal(closed.status, 409);
    assert.equal(closed.body.error, 'The 24-hour reply window has closed');
    const never = await reply('447700900799', 'Hi');
    assert.equal(never.status, 404);
    assert.equal(never.body.error, 'No message from that number in the Inbox');
  });

  it('re-checks the window at send time (a reply queued just before it closed is not sent)', async () => {
    await receive(ctx, '447700900702', 'Can you call me?', { at: minutesAgo(60) });
    const q = await queueReply(ctx, { waId: '447700900702', text: 'Calling you now', userId: null });
    await ctx.db.query(`UPDATE conversations SET last_inbound_at = now() - interval '25 hours' WHERE contact_id = (SELECT id FROM contacts WHERE wa_id = '447700900702')`);
    assert.equal(await sendQueuedMessage(ctx, q.id), 'window closed');
    const { rows: [m] } = await ctx.db.query('SELECT status, error_code FROM messages WHERE id = $1', [q.id]);
    assert.deepEqual([m.status, m.error_code], ['failed', 131047]);
  });

  it('retries a send when WhatsApp is briefly unavailable, and gives up cleanly on a permanent error', async () => {
    await drain(ctx); // send what earlier tests queued, so the injected failure hits this message
    await receive(ctx, '447700900703', 'Hi there', { at: minutesAgo(5) });
    await drain(ctx);
    const q1 = await queueReply(ctx, { waId: '447700900703', text: 'First try fails', userId: null });
    ctx.wa.failNext(new WhatsAppApiError('throughput', { code: 130429, retryable: true }));
    await drain(ctx, { queues: ['message.send'] });
    const { rows: [job] } = await ctx.db.query(`SELECT status, attempts, run_at > now() AS later FROM jobs WHERE dedupe_key = $1`, [`send:${q1.id}`]);
    assert.deepEqual([job.status, job.attempts, job.later], ['queued', 1, true]);
    assert.equal((await ctx.db.query('SELECT status FROM messages WHERE id = $1', [q1.id])).rows[0].status, 'queued');
    await ctx.db.query(`UPDATE jobs SET run_at = now() WHERE dedupe_key = $1`, [`send:${q1.id}`]);
    await drain(ctx, { queues: ['message.send'] });
    assert.equal((await ctx.db.query('SELECT status FROM messages WHERE id = $1', [q1.id])).rows[0].status, 'sent');

    const q2 = await queueReply(ctx, { waId: '447700900703', text: 'Rejected', userId: null });
    ctx.wa.failNext(new WhatsAppApiError('bad param', { code: 100, title: 'Invalid parameter', retryable: false }));
    await drain(ctx, { queues: ['message.send'] });
    const { rows: [m2] } = await ctx.db.query('SELECT status, error_title FROM messages WHERE id = $1', [q2.id]);
    assert.deepEqual([m2.status, m2.error_title], ['failed', 'Invalid parameter']);
  });

  it('never resends a message left mid-send by a crashed worker', async () => {
    await receive(ctx, '447700900704', 'Hello', { at: minutesAgo(5) });
    const q = await queueReply(ctx, { waId: '447700900704', text: 'Maybe sent', userId: null });
    await ctx.db.query(`UPDATE messages SET status = 'sending' WHERE id = $1`, [q.id]);
    const before = ctx.wa.sent.length;
    assert.equal(await sendQueuedMessage(ctx, q.id), 'ambiguous');
    assert.equal(ctx.wa.sent.length, before);
  });

  it('defers (not fails) when the per-person pair limit says wait', async () => {
    const { takePairSlot } = await import('../src/domain/sendLimits.js');
    const { Defer } = await import('../src/lib/errors.js');
    await takePairSlot(ctx.db, 999, 5000);
    await assert.rejects(takePairSlot(ctx.db, 999, 5000), (err) => err instanceof Defer);
  });

  it('shows the reply in the portal view on the row of their last message, with who sent it', async () => {
    const view = await agent.get('/api/v1/portal/view?fresh=1');
    const row = view.body.tabs.inbox.find((r) => r[1] === '+447700900700' && r[6] === 'No coding needed to start!');
    assert.ok(row, 'reply sits on the row of their message');
    assert.match(row[7], /^Sent /);
    assert.equal(row[12], 'Test Agent');
  });
});
