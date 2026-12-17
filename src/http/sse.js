// Server-Sent Events hub. One LISTEN connection per app instance receives the domain NOTIFYs; bursts are
// coalesced every 250 ms and pushed to every signed-in browser, which then refreshes its view.
import pg from 'pg';
import { CHANNEL } from '../domain/events.js';

export function createSseHub(ctx) {
  const clients = new Set();
  let listener = null;
  let stopped = false;
  let pending = null;
  let heartbeat = null;

  function flush() {
    const batch = pending;
    pending = null;
    const data = JSON.stringify({ nums: [...batch.nums].slice(0, 200), types: [...batch.types] });
    for (const res of clients) res.write(`event: change\ndata: ${data}\n\n`);
  }

  function onNotify(msg) {
    let evt = {};
    try { evt = JSON.parse(msg.payload); } catch { /* ignore */ }
    if (!pending) { pending = { nums: new Set(), types: new Set() }; setTimeout(flush, 250); }
    if (evt.num) pending.nums.add(evt.num);
    if (evt.type) pending.types.add(evt.type);
  }

  async function connect(attempt = 0) {
    if (stopped) return;
    listener = new pg.Client({ connectionString: ctx.env.DATABASE_URL, application_name: 'app-listen' });
    listener.on('notification', onNotify);
    listener.on('error', (err) => {
      ctx.log.warn({ err: err.message }, 'SSE listen connection lost; reconnecting');
      listener = null;
      setTimeout(() => connect(attempt + 1), Math.min(30_000, 1000 * 2 ** attempt));
    });
    try {
      await listener.connect();
      await listener.query(`LISTEN ${CHANNEL}`);
    } catch (err) {
      ctx.log.warn({ err: err.message }, 'SSE listen connect failed; retrying');
      listener?.end().catch(() => {});
      listener = null;
      setTimeout(() => connect(attempt + 1), Math.min(30_000, 1000 * 2 ** attempt));
    }
  }

  return {
    async start() {
      await connect();
      heartbeat = setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 25_000);
    },
    handler(req, res) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.write('retry: 5000\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
    },
    get clients() { return clients.size; },
    async stop() {
      stopped = true;
      clearInterval(heartbeat);
      for (const res of clients) res.end();
      clients.clear();
      await listener?.end().catch(() => {});
    },
  };
}
