// A Postgres-backed job queue: INSERT to enqueue, `FOR UPDATE SKIP LOCKED` to claim, so any number of
// worker processes share the work without double-processing. A statement trigger NOTIFYs 'jobs' on insert.
import { Defer, RetryableError } from '../lib/errors.js';

/** Adds a job. With a dedupeKey, a second enqueue of the same key is a no-op (returns null). */
export async function enqueue(db, queue, payload = {}, { runAt = null, dedupeKey = null, maxAttempts = 6 } = {}) {
  const { rows } = await db.query(
    `INSERT INTO jobs (queue, payload, run_at, dedupe_key, max_attempts)
     VALUES ($1, $2, COALESCE($3, now()), $4, $5)
     ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
    [queue, payload, runAt, dedupeKey, maxAttempts],
  );
  return rows[0]?.id ?? null;
}

/** Claims up to `limit` ready jobs for this worker. */
export async function claim(db, workerId, limit) {
  const { rows } = await db.query(
    `UPDATE jobs SET status = 'running', locked_by = $1, locked_at = now(), attempts = attempts + 1
     WHERE id IN (
       SELECT id FROM jobs WHERE status = 'queued' AND run_at <= now()
       ORDER BY run_at, id FOR UPDATE SKIP LOCKED LIMIT $2)
     RETURNING id, queue, payload, attempts, max_attempts`,
    [workerId, limit],
  );
  return rows.sort((a, b) => a.id - b.id); // RETURNING order is not guaranteed; keep arrival order
}

export const complete = (db, id) =>
  db.query(`UPDATE jobs SET status = 'done', finished_at = now(), locked_by = NULL, last_error = NULL WHERE id = $1`, [id]);

/** Exponential backoff with jitter: ~2 s, 4 s, 8 s … capped at 10 minutes. */
export function backoffMs(attempt, base = 2000, cap = 600_000) {
  const exp = Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp / 2 + Math.random() * (exp / 2));
}

/** Records a failure: Defer -> later without using an attempt; retryable -> backoff; else or out of attempts -> dead. */
export async function fail(db, job, err) {
  if (err instanceof Defer) {
    await db.query(
      `UPDATE jobs SET status = 'queued', attempts = attempts - 1, run_at = now() + ($2 || ' milliseconds')::interval, locked_by = NULL WHERE id = $1`,
      [job.id, String(Math.max(50, Math.round(err.ms)))],
    );
    return 'deferred';
  }
  const permanent = err && err.permanent === true;
  const msg = String(err?.stack || err?.message || err).slice(0, 2000);
  if (!permanent && job.attempts < job.max_attempts) {
    await db.query(
      `UPDATE jobs SET status = 'queued', run_at = now() + ($2 || ' milliseconds')::interval, last_error = $3, locked_by = NULL WHERE id = $1`,
      [job.id, String(backoffMs(job.attempts)), msg],
    );
    return 'retry';
  }
  await db.query(`UPDATE jobs SET status = 'dead', finished_at = now(), last_error = $2, locked_by = NULL WHERE id = $1`, [job.id, msg]);
  return 'dead';
}

/** Jobs left 'running' by a worker that died are put back in the queue. */
export async function recoverStale(db, olderThanMs = 5 * 60_000) {
  const { rowCount } = await db.query(
    `UPDATE jobs SET status = 'queued', locked_by = NULL, last_error = 'recovered after a worker stopped'
     WHERE status = 'running' AND locked_at < now() - ($1 || ' milliseconds')::interval`,
    [String(olderThanMs)],
  );
  return rowCount;
}

export { Defer, RetryableError };
