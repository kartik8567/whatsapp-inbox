// Test harness: a real PostgreSQL database (reset per test file), the in-memory WhatsApp client and storage,
// and a drain() that runs queued jobs the way the worker would.
import pg from 'pg';
import pino from 'pino';
import { loadEnv } from '../src/config/env.js';
import { loadFiles } from '../src/config/files.js';
import { migrate } from '../src/db/migrate.js';
import { createPool } from '../src/db/pool.js';
import { claim, complete, fail } from '../src/domain/jobs.js';
import { createMemoryStorage } from '../src/providers/storage.js';
import { createRuleSuggester } from '../src/providers/suggest.js';
import { createMemoryClient } from '../src/providers/whatsapp.js';
import { handlers } from '../src/worker/handlers.js';

export const TEST_DB = process.env.TEST_DATABASE_URL || 'postgres://wainbox:wainbox@127.0.0.1:5643/wainbox_test';
export const ORIGIN = 'http://app.test';

async function ensureDatabase() {
  const u = new URL(TEST_DB);
  const name = decodeURIComponent(u.pathname.slice(1));
  u.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: u.toString() });
  await admin.connect();
  try {
    const { rows } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (!rows[0]) await admin.query(`CREATE DATABASE "${name.replace(/"/g, '')}"`);
  } finally { await admin.end(); }
}

export async function setup(envOverrides = {}) {
  await ensureDatabase();
  const env = loadEnv({
    NODE_ENV: 'test', DATABASE_URL: TEST_DB, LOG_LEVEL: 'silent', WA_PROVIDER: 'memory', STORAGE_PROVIDER: 'memory',
    WA_APP_SECRET: 'test-app-secret', WA_VERIFY_TOKEN: 'test-verify-token', WA_PHONE_NUMBER_ID: '100000000000001',
    INTEGRATION_API_KEY: 'integration-key-for-tests-0001', PAIR_MIN_INTERVAL_MS: '0', SEND_RATE_PER_SECOND: '1000', APP_ORIGIN: ORIGIN, LOGIN_LIMIT_PER_IP: '1000',
    ...envOverrides,
  });
  const log = pino({ level: 'silent' });
  const db = createPool(env, log, 'test');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await migrate(db, {});
  const files = loadFiles();
  const notified = [];
  const pushed = [];
  const ctx = {
    name: 'test', env, ...files, log, db,
    wa: createMemoryClient(),
    storage: createMemoryStorage(),
    push: { kind: 'test', async send(sub, payload) { pushed.push({ endpoint: sub.endpoint, payload }); return { ok: true }; } },
    suggester: createRuleSuggester(files.brand),
    notifier: { kind: 'test', async notify(type, data) { notified.push({ type, data }); } },
    notified, pushed,
  };
  return ctx;
}

/** Runs every job that is ready now (and any they enqueue), like the worker. Returns how many ran. */
export async function drain(ctx, { queues = null, max = 500 } = {}) {
  let ran = 0;
  for (;;) {
    const jobs = (await claim(ctx.db, 'test', 20)).filter((j) => !queues || queues.includes(j.queue));
    if (!jobs.length || ran >= max) return ran;
    for (const job of jobs) {
      ran++;
      try { await handlers[job.queue](ctx, job.payload); await complete(ctx.db, job.id); }
      catch (err) { await fail(ctx.db, job, err); }
    }
  }
}

export const minutesAgo = (n) => new Date(Date.now() - n * 60_000);
export const ts = (d) => String(Math.floor(d.getTime() / 1000));

/** A WhatsApp webhook body with inbound messages and/or statuses. */
export function webhookBody({ messages = [], statuses = [], contacts = [] } = {}) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: 'WABA', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: '100000000000001' }, contacts, messages, statuses } }] }],
  };
}
export function textMessage(from, body, { id = `wamid.T${Math.random().toString(16).slice(2)}`, at = new Date(), name = 'Test Lead', context } = {}) {
  return { contacts: [{ wa_id: from, profile: { name } }], messages: [{ from, id, timestamp: ts(at), type: 'text', text: { body }, ...(context ? { context: { id: context } } : {}) }] };
}

/** Feeds a parsed inbound text straight into the domain (no HTTP), then runs the jobs it queued. */
export async function receive(ctx, from, body, opts = {}) {
  const { processWebhookEvent } = await import('../src/domain/inbound.js');
  const payload = webhookBody(textMessage(from, body, opts));
  const { rows } = await ctx.db.query(`INSERT INTO webhook_events (body_sha256, payload) VALUES (md5(random()::text) || md5(random()::text), $1) RETURNING id`, [payload]);
  await processWebhookEvent(ctx, rows[0].id);
  return payload.entry[0].changes[0].value.messages[0].id;
}

export async function addUser(ctx, { email = 'agent@test.example', name = 'Test Agent', role = 'agent', password = 'correct-horse-battery' } = {}) {
  const { createUser } = await import('../src/domain/auth.js');
  return createUser(ctx.db, { email, name, role, password });
}
