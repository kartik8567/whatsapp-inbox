import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import request from 'supertest';
import { INBOX_HEADERS, LEAD_HEADERS, LOG_HEADERS } from '../src/domain/portalView.js';
import { createApp } from '../src/http/app.js';
import { seed } from '../src/seed/seed.js';
import { setup } from './helpers.js';

describe('portal pages and the read model behind them', () => {
  let ctx, app, agent;
  before(async () => {
    ctx = await setup();
    await seed(ctx, { log: {} });
    app = createApp(ctx, { sse: { handler: (req, res) => res.end() } });
    agent = request.agent(app);
    await agent.post('/api/v1/session').send({ email: 'sam@brightpath.example', password: 'brightpath-agent' });
  });
  after(() => ctx.db.end());

  it('serves the sheet-shaped view the original pages were written against', async () => {
    const res = await agent.get('/api/v1/portal/view');
    assert.equal(res.status, 200);
    const { tabs, cold } = res.body;
    assert.deepEqual(tabs.inbox[0], INBOX_HEADERS);
    assert.deepEqual(tabs.log[0], LOG_HEADERS);
    assert.deepEqual(tabs.leads[0], LEAD_HEADERS);
    assert.ok(tabs.inbox.length > 60);
    assert.ok(tabs.log.length > 150);
    assert.equal(tabs.leads.length, 102);
    assert.equal(cold.template, 'bp_rewarm_cold_leads');
    assert.ok(tabs.leads.some((r) => r[0] === 'TEST'), 'the team phone row is marked TEST');
    assert.ok(tabs.inbox.some((r) => r[13].startsWith('/api/v1/media/')), 'stored media is linked');
    assert.ok(tabs.leads.some((r) => /^STOP: asked to stop/.test(r[23])), 'opt-outs are noted on the lead list');
  });

  it('answers 304 while nothing changed, and a new version after a write', async () => {
    const first = await agent.get('/api/v1/portal/view');
    const etag = first.headers.etag;
    assert.equal((await agent.get('/api/v1/portal/view').set('if-none-match', etag)).status, 304);
    await ctx.db.query(`UPDATE contacts SET who = 'changed' WHERE id = 1`);
    const after = await agent.get('/api/v1/portal/view').set('if-none-match', etag);
    assert.equal(after.status, 200);
    assert.notEqual(after.headers.etag, etag);
  });

  it('renders the original pages with the brand filled in and a CSP nonce on every script', async () => {
    for (const path of ['/wa/', '/wa/chats.html', '/wa/chats-classic.html']) {
      const res = await request(app).get(path);
      assert.equal(res.status, 200);
      assert.doesNotMatch(res.text, /\{\{/);
      assert.match(res.text, /Brightpath/);
      const nonce = /script-src [^;]*'nonce-([^']+)'/.exec(res.headers['content-security-policy'])[1];
      const scripts = res.text.match(/<script[^>]*>/g);
      assert.ok(scripts.length >= 3);
      for (const s of scripts) assert.ok(s.includes(`nonce="${nonce}"`), `${path}: ${s}`);
    }
    const brand = await request(app).get('/wa/brand.js');
    assert.match(brand.text, /window\.BRAND = Object\.freeze\(\{"name":"Brightpath Academy"/);
    const manifest = await request(app).get('/wa/manifest.webmanifest');
    assert.equal(JSON.parse(manifest.text).short_name, 'Brightpath Chats');
    const sw = await request(app).get('/wa/sw.js');
    assert.match(sw.text, /\/brand\/icon-192\.png/);
    assert.equal((await request(app).get('/wa')).status, 301);
    assert.equal((await request(app).get('/')).headers.location, '/wa/');
  });

  it('health endpoints, JSON 404s and security headers', async () => {
    assert.deepEqual((await request(app).get('/healthz')).body, { ok: true });
    assert.deepEqual((await request(app).get('/readyz')).body, { ok: true });
    const nf = await request(app).get('/api/v1/nope');
    assert.equal(nf.status, 404);
    assert.equal(nf.body.error, 'Not found');
    const res = await request(app).get('/healthz');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.ok(res.headers['x-request-id']);
    assert.equal(res.headers['x-powered-by'], undefined);
  });

  it('readyz turns 503 while shutting down', async () => {
    const state = { shuttingDown: true };
    const draining = createApp(ctx, { sse: { handler: () => {} }, state });
    assert.equal((await request(draining).get('/readyz')).status, 503);
  });

  it('lists conversations with paging and the window state', async () => {
    const p1 = await agent.get('/api/v1/conversations?limit=10');
    assert.equal(p1.body.items.length, 10);
    assert.ok(p1.body.items.some((c) => c.window_open));
    const p2 = await agent.get(`/api/v1/conversations?limit=10&cursor=${encodeURIComponent(p1.body.nextCursor)}`);
    assert.equal(p2.body.items.length, 10);
    assert.equal(new Set([...p1.body.items, ...p2.body.items].map((c) => c.id)).size, 20);
  });

  it('registers a push device and notifies it about new messages', async () => {
    const sub = { endpoint: 'https://push.example/abc', keys: { p256dh: 'BPk'.padEnd(80, 'x'), auth: 'auth-secret-1' } };
    const on = await agent.post('/api/v1/push/subscriptions').send({ subscription: sub, device: 'Test · Edge' });
    assert.equal(on.body.devices, 1);
    const key = await agent.get('/api/v1/push/key');
    assert.ok(key.body.key.length > 40);
    const t = await agent.post('/api/v1/push/test').send({ endpoint: sub.endpoint });
    assert.equal(t.body.sent, 1);
    assert.equal(ctx.pushed.at(-1).payload.tag, 'wa-test');
    const bad = await agent.post('/api/v1/push/subscriptions').send({ subscription: { endpoint: 'http://insecure' } });
    assert.equal(bad.status, 400);
  });
});
