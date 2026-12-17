import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { backoffMs, claim, complete, Defer, enqueue, fail, recoverStale, RetryableError } from '../src/domain/jobs.js';
import { createPool } from '../src/db/pool.js';
import { setup } from './helpers.js';

describe('Postgres job queue', () => {
  let ctx;
  before(async () => { ctx = await setup(); });
  after(() => ctx.db.end());
  beforeEach(() => ctx.db.query('DELETE FROM jobs'));

  it('dedupe keys make a second enqueue a no-op', async () => {
    assert.ok(await enqueue(ctx.db, 'q', { a: 1 }, { dedupeKey: 'same' }));
    assert.equal(await enqueue(ctx.db, 'q', { a: 2 }, { dedupeKey: 'same' }), null);
    assert.equal((await ctx.db.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n, 1);
  });

  it('two workers claiming at once never get the same job (SKIP LOCKED)', async () => {
    for (let i = 0; i < 40; i++) await enqueue(ctx.db, 'q', { i });
    const other = createPool(ctx.env, ctx.log, 'test-2');
    try {
      const [a, b] = await Promise.all([claim(ctx.db, 'w1', 25), claim(other, 'w2', 25)]);
      const ids = [...a, ...b].map((j) => j.id);
      assert.equal(ids.length, 40);
      assert.equal(new Set(ids).size, 40);
    } finally { await other.end(); }
  });

  it('jobs scheduled for later are not claimed early', async () => {
    await enqueue(ctx.db, 'q', {}, { runAt: new Date(Date.now() + 60_000) });
    assert.equal((await claim(ctx.db, 'w', 10)).length, 0);
  });

  it('retryable failures back off; the last attempt goes dead', async () => {
    await enqueue(ctx.db, 'q', {}, { maxAttempts: 2 });
    let [job] = await claim(ctx.db, 'w', 1);
    assert.equal(await fail(ctx.db, job, new RetryableError('flaky')), 'retry');
    const { rows: [j1] } = await ctx.db.query('SELECT status, run_at > now() AS later, last_error FROM jobs');
    assert.deepEqual([j1.status, j1.later], ['queued', true]);
    assert.match(j1.last_error, /flaky/);
    await ctx.db.query('UPDATE jobs SET run_at = now()');
    [job] = await claim(ctx.db, 'w', 1);
    assert.equal(job.attempts, 2);
    assert.equal(await fail(ctx.db, job, new Error('still broken')), 'dead');
  });

  it('a deferral (rate limit) reschedules without using an attempt', async () => {
    await enqueue(ctx.db, 'q', {}, { maxAttempts: 1 });
    const [job] = await claim(ctx.db, 'w', 1);
    assert.equal(await fail(ctx.db, job, new Defer(200)), 'deferred');
    const { rows: [j] } = await ctx.db.query('SELECT status, attempts FROM jobs');
    assert.deepEqual([j.status, j.attempts], ['queued', 0]);
  });

  it('permanent errors go dead at once; completed jobs are done', async () => {
    await enqueue(ctx.db, 'q', {});
    await enqueue(ctx.db, 'q', {});
    const [a, b] = await claim(ctx.db, 'w', 2);
    assert.equal(await fail(ctx.db, a, Object.assign(new Error('no handler'), { permanent: true })), 'dead');
    await complete(ctx.db, b.id);
    const { rows } = await ctx.db.query('SELECT status FROM jobs ORDER BY id');
    assert.deepEqual(rows.map((r) => r.status), ['dead', 'done']);
  });

  it('jobs left running by a dead worker are recovered', async () => {
    await enqueue(ctx.db, 'q', {});
    await claim(ctx.db, 'w', 1);
    await ctx.db.query(`UPDATE jobs SET locked_at = now() - interval '10 minutes'`);
    assert.equal(await recoverStale(ctx.db), 1);
    assert.equal((await claim(ctx.db, 'w2', 1)).length, 1);
  });

  it('backoff grows and is capped', () => {
    assert.ok(backoffMs(1) <= 2000);
    assert.ok(backoffMs(4) >= 8000 && backoffMs(4) <= 16000);
    assert.ok(backoffMs(30) <= 600_000);
  });

  it('the per-number token bucket allows a burst, then defers', async () => {
    const { takeSendToken } = await import('../src/domain/sendLimits.js');
    for (let i = 0; i < 4; i++) await takeSendToken(ctx.db, 'phone:test', 5);
    let deferred = 0;
    for (let i = 0; i < 4; i++) await takeSendToken(ctx.db, 'phone:test', 5).catch((err) => { if (err instanceof Defer) deferred++; });
    assert.ok(deferred >= 2, `expected deferrals once the bucket is empty, got ${deferred}`);
  });
});
