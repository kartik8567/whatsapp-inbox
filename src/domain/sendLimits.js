// Outbound rate limits shared by every worker (rows in send_buckets):
//   - a token bucket per business phone number (messages per second, bursts up to one second's worth)
//   - a minimum gap between two messages to the same person (WhatsApp's pair rate limit)
// When a limit says "not yet", the job is deferred, not failed.
import { Defer } from '../lib/errors.js';

export async function takeSendToken(db, key, ratePerSecond) {
  const { rows } = await db.query(
    `INSERT INTO send_buckets (key, tokens, updated_at) VALUES ($1, $2 - 1, clock_timestamp())
     ON CONFLICT (key) DO UPDATE SET
       tokens = LEAST($2, send_buckets.tokens + EXTRACT(EPOCH FROM (clock_timestamp() - send_buckets.updated_at)) * $2) - 1,
       updated_at = clock_timestamp()
     WHERE LEAST($2, send_buckets.tokens + EXTRACT(EPOCH FROM (clock_timestamp() - send_buckets.updated_at)) * $2) >= 1
     RETURNING tokens`,
    [key, ratePerSecond],
  );
  if (!rows[0]) throw new Defer(Math.ceil(1000 / ratePerSecond) + Math.random() * 50, 'send rate limit');
}

export async function takePairSlot(db, contactId, minIntervalMs) {
  if (!minIntervalMs) return;
  const { rows } = await db.query(
    `INSERT INTO send_buckets (key, tokens, updated_at) VALUES ($1, 0, clock_timestamp())
     ON CONFLICT (key) DO UPDATE SET updated_at = clock_timestamp()
     WHERE send_buckets.updated_at < clock_timestamp() - ($2 || ' milliseconds')::interval
     RETURNING 1`,
    [`pair:${contactId}`, String(minIntervalMs)],
  );
  if (!rows[0]) throw new Defer(minIntervalMs, 'pair rate limit');
}
