import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { addJourneyEvent, cancelJourney, journeysTick, setJourneyMode } from '../src/domain/journeys.js';
import { TEMPLATES } from '../src/seed/data.js';
import { drain, receive, setup } from './helpers.js';

// 14:00 and 23:00 London time on a winter day (UTC+0).
const DAY = new Date('2026-12-10T14:00:00Z');
const NIGHT = new Date('2026-12-10T23:00:00Z');

describe('journeys (event-driven template messages)', () => {
  let ctx;
  before(async () => {
    ctx = await setup({ AUTOREPLY_ENABLED: 'false' });
    for (const t of TEMPLATES) {
      await ctx.db.query(`INSERT INTO templates (name, category, status, components) VALUES ($1, $2, 'APPROVED', $3)`, [t.name, t.category, JSON.stringify(t.components)]);
    }
  });
  after(() => ctx.db.end());
  const ev = (o) => ({ key: `k-${Math.random()}`, template: 'bp_course_intro', to: '447700900900', name: 'Grace Hopper', vars: ['Grace'], dueAt: new Date('2026-12-10T13:00:00Z'), detail: 'test', ...o });

  it('ignores events while journeys are off', async () => {
    assert.deepEqual(await addJourneyEvent(ctx, ev()), { queued: false, reason: 'journeys are off' });
  });

  it('test mode sends everything to the test number', async () => {
    await setJourneyMode(ctx, { mode: 'test', testTo: '447700900001' });
    await addJourneyEvent(ctx, ev({ key: 'pay-1', template: 'bp_payment_received', vars: ['Grace', 'SQL Foundations'] }));
    assert.equal((await addJourneyEvent(ctx, ev({ key: 'pay-1', template: 'bp_payment_received', vars: ['Grace', 'SQL'] }))).reason, 'duplicate key');
    assert.equal((await journeysTick(ctx, DAY)).sent, 1);
    await drain(ctx);
    assert.equal(ctx.wa.sent.at(-1).to, '447700900001');
  });

  it('going live drops queued test messages', async () => {
    await addJourneyEvent(ctx, ev({ key: 'left-over', dueAt: new Date('2027-01-01T00:00:00Z') }));
    await setJourneyMode(ctx, { mode: 'live' });
    const { rows } = await ctx.db.query(`SELECT status FROM journey_messages WHERE dedupe_key = 'left-over'`);
    assert.equal(rows[0].status, 'expired');
  });

  it('marketing waits for daytime; the payment receipt goes any time', async () => {
    await addJourneyEvent(ctx, ev({ key: 'mkt-night', to: '447700900901' }));
    await addJourneyEvent(ctx, ev({ key: 'pay-night', to: '447700900902', template: 'bp_payment_received', vars: ['Grace', 'SQL'] }));
    assert.equal((await journeysTick(ctx, NIGHT)).sent, 1);
    const { rows } = await ctx.db.query(`SELECT dedupe_key, status FROM journey_messages WHERE dedupe_key IN ('mkt-night', 'pay-night') ORDER BY dedupe_key`);
    assert.deepEqual(rows.map((r) => r.status), ['queued', 'sent']);
    assert.equal((await journeysTick(ctx, new Date('2026-12-11T10:00:00Z'))).sent, 1);
  });

  it('skips team numbers, STOPs, +1 marketing and missing variables; expires old events', async () => {
    await receive(ctx, '447700900903', 'stop sending me messages');
    await addJourneyEvent(ctx, ev({ key: 'team', to: '447700900002' }));
    await addJourneyEvent(ctx, ev({ key: 'stopped', to: '447700900903' }));
    await addJourneyEvent(ctx, ev({ key: 'us', to: '12125550160' }));
    await addJourneyEvent(ctx, ev({ key: 'vars', to: '447700900904', template: 'bp_rewarm_cold_leads', vars: ['Only one'] }));
    await addJourneyEvent(ctx, ev({ key: 'old', to: '447700900905', dueAt: new Date('2026-12-01T10:00:00Z') }));
    await journeysTick(ctx, DAY);
    const { rows } = await ctx.db.query(`SELECT dedupe_key, status, detail FROM journey_messages WHERE dedupe_key IN ('team', 'stopped', 'us', 'vars', 'old') ORDER BY dedupe_key`);
    const by = Object.fromEntries(rows.map((r) => [r.dedupe_key, r]));
    assert.equal(by.team.status, 'skipped');
    assert.match(by.stopped.detail, /said STOP/);
    assert.match(by.us.detail, /marketing template not allowed/);
    assert.match(by.vars.detail, /missing variables/);
    assert.equal(by.old.status, 'expired');
  });

  it('one marketing message per person per 20 hours', async () => {
    await addJourneyEvent(ctx, ev({ key: 'gap-1', to: '447700900906' }));
    await addJourneyEvent(ctx, ev({ key: 'gap-2', to: '447700900906', template: 'bp_open_evening_invite' }));
    assert.equal((await journeysTick(ctx, DAY)).sent, 1);
    const { rows } = await ctx.db.query(`SELECT status FROM journey_messages WHERE dedupe_key = 'gap-2'`);
    assert.equal(rows[0].status, 'queued');
  });

  it('events can be cancelled before they go out', async () => {
    await addJourneyEvent(ctx, ev({ key: 'cancel-me', dueAt: new Date('2027-02-01T00:00:00Z') }));
    assert.equal((await cancelJourney(ctx, { key: 'cancel-me' })).cancelled, 1);
  });
});
