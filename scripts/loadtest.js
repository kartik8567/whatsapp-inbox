// Load test for the webhook endpoint: every request is a unique, correctly signed WhatsApp delivery (an inbound
// text from a fictional UK number), so nothing is short-circuited by the duplicate check. After the run it
// waits for the worker to drain the backlog and reports both numbers.
//   npm run loadtest                       (defaults match docker compose)
//   CONNECTIONS=100 DURATION=30 npm run loadtest
// Run it against a throwaway stack: it adds thousands of messages (docker compose down -v resets everything).
import { createHmac, randomBytes } from 'node:crypto';
import autocannon from 'autocannon';
import pg from 'pg';

const URL_ = process.env.TARGET || 'http://127.0.0.1:8203/webhooks/whatsapp';
const SECRET = process.env.WA_APP_SECRET || 'mock-app-secret-local-only';
const DB = process.env.DATABASE_URL || 'postgres://wainbox:wainbox@127.0.0.1:5643/wainbox';
const connections = Number(process.env.CONNECTIONS || 50);
const duration = Number(process.env.DURATION || 20);

function body() {
  const from = `447700900${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`;
  return JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'LOADTEST', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { phone_number_id: 'loadtest' }, contacts: [{ wa_id: from, profile: { name: 'Load Test' } }],
    messages: [{ from, id: `wamid.LOAD${randomBytes(10).toString('hex')}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'load test message' } }] } }] }] });
}

const db = new pg.Pool({ connectionString: DB, max: 2 });
const backlog = async () => (await db.query(`SELECT count(*)::int AS n FROM jobs WHERE status IN ('queued', 'running') AND queue = 'webhook.process'`)).rows[0].n;
const before = (await db.query('SELECT count(*)::int AS n FROM webhook_events')).rows[0].n;

console.log(`POST ${URL_}  ·  ${connections} connections  ·  ${duration} s`);
const result = await autocannon({
  url: URL_, connections, duration, method: 'POST',
  requests: [{ setupRequest: (req) => { const b = body(); return { ...req, body: b, headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(b).digest('hex')}` } }; } }],
});
const t0 = Date.now();
const stored = (await db.query('SELECT count(*)::int AS n FROM webhook_events')).rows[0].n - before;
let left = await backlog();
const peak = left;
while (left > 0 && Date.now() - t0 < 10 * 60_000) { await new Promise((r) => setTimeout(r, 1000)); left = await backlog(); }
const drainS = (Date.now() - t0) / 1000;
await db.end();

const summary = {
  requests: result.requests.total, non2xx: result.non2xx, errors: result.errors, timeouts: result.timeouts,
  reqPerSec: { avg: result.requests.average, p50: result.requests.p50 },
  latencyMs: { p50: result.latency.p50, p90: result.latency.p90, p99: result.latency.p99, max: result.latency.max },
  eventsStored: stored, backlogAtEnd: peak, workerDrainSeconds: Number(drainS.toFixed(1)),
  workerMsgsPerSec: peak ? Number(((peak) / Math.max(drainS, 0.001)).toFixed(0)) : null,
};
console.log(JSON.stringify(summary, null, 2));
