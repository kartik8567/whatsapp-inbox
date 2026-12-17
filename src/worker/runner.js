// The worker loop: claim ready jobs (SKIP LOCKED), run them with bounded concurrency, record the outcome.
// Wakes on NOTIFY 'jobs' and also polls once a second, so a lost notification only costs a second.
import { hostname } from 'node:os';
import pg from 'pg';
import { claim, complete, enqueue, fail } from '../domain/jobs.js';

export function createRunner(ctx, { handlers, schedules = [], concurrency = 4, pollMs = 1000 }) {
  const id = `${hostname()}:${process.pid}`;
  let running = 0;
  let stopping = false;
  let wake = null;
  let listener = null;
  const inflight = new Set();

  async function runJob(job) {
    const fn = handlers[job.queue];
    const t0 = Date.now();
    try {
      if (!fn) throw Object.assign(new Error(`no handler for ${job.queue}`), { permanent: true });
      const result = await fn(ctx, job.payload);
      await complete(ctx.db, job.id);
      ctx.log.debug({ job: job.id, queue: job.queue, ms: Date.now() - t0, result }, 'job done');
    } catch (err) {
      const outcome = await fail(ctx.db, job, err).catch((e) => { ctx.log.error({ err: e }, 'could not record job failure'); return 'unknown'; });
      const level = outcome === 'deferred' ? 'debug' : outcome === 'dead' ? 'error' : 'warn';
      ctx.log[level]({ job: job.id, queue: job.queue, attempt: job.attempts, outcome, err: err.message }, 'job not completed');
    }
  }

  async function loop() {
    while (!stopping) {
      const free = concurrency - running;
      let got = [];
      if (free > 0) {
        try { got = await claim(ctx.db, id, free); }
        catch (err) { ctx.log.error({ err }, 'claim failed'); await sleep(2000); }
      }
      for (const job of got) {
        running++;
        const p = runJob(job).finally(() => { running--; inflight.delete(p); wake?.(); });
        inflight.add(p);
      }
      if (got.length === free && free > 0) continue; // probably more waiting
      await new Promise((r) => { wake = r; setTimeout(r, pollMs); });
      wake = null;
    }
  }

  let schedTimer = null;
  async function scheduleTick(first = false) {
    const now = Date.now();
    for (const s of schedules) {
      const slot = Math.floor(now / s.everyMs);
      const key = first && s.runAtStart ? `cron:${s.name}:start:${slot}:${id}` : `cron:${s.name}:${slot}`;
      await enqueue(ctx.db, s.name, {}, { dedupeKey: key, maxAttempts: 2 }).catch((err) => ctx.log.warn({ err: err.message }, 'schedule enqueue failed'));
    }
  }

  async function listen() {
    listener = new pg.Client({ connectionString: ctx.env.DATABASE_URL, application_name: 'worker-listen' });
    listener.on('notification', () => wake?.());
    listener.on('error', (err) => { ctx.log.warn({ err: err.message }, 'listen connection lost; polling only'); });
    await listener.connect();
    await listener.query('LISTEN jobs');
  }

  return {
    id,
    async start() {
      await listen().catch((err) => ctx.log.warn({ err: err.message }, 'LISTEN failed; polling only'));
      await scheduleTick(true);
      schedTimer = setInterval(() => scheduleTick(), 5000);
      loop();
      ctx.log.info({ worker: id, concurrency }, 'worker started');
    },
    async stop(graceMs = 20_000) {
      stopping = true;
      clearInterval(schedTimer);
      wake?.();
      await Promise.race([Promise.allSettled([...inflight]), sleep(graceMs)]);
      await listener?.end().catch(() => {});
    },
    get busy() { return running; },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
