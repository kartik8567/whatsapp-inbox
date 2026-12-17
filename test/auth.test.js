import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import request from 'supertest';
import { createApp } from '../src/http/app.js';
import { addUser, ORIGIN, setup } from './helpers.js';

describe('sign-in, sessions and request guards', () => {
  let ctx, app;
  before(async () => {
    ctx = await setup();
    app = createApp(ctx, { sse: { handler: (req, res) => res.end() } });
    await addUser(ctx, { email: 'agent@test.example', role: 'agent' });
    await addUser(ctx, { email: 'admin@test.example', name: 'Admin', role: 'admin' });
  });
  after(() => ctx.db.end());

  const login = (agent, email, password = 'correct-horse-battery') => agent.post('/api/v1/session').set('origin', ORIGIN).send({ email, password });

  it('reports signed-out state and whether any account exists', async () => {
    const res = await request(app).get('/api/v1/session');
    assert.deepEqual(res.body, { signedIn: false, ready: true, user: null });
  });

  it('refuses a wrong password with one generic message', async () => {
    const res = await login(request(app), 'agent@test.example', 'wrong-password-123');
    assert.equal(res.status, 401);
    assert.equal(res.body.error, 'Wrong email or password.');
    const unknown = await login(request(app), 'nobody@test.example', 'wrong-password-123');
    assert.equal(unknown.body.error, 'Wrong email or password.');
  });

  it('signs in with an HttpOnly SameSite cookie and keeps several agents signed in at once', async () => {
    const a = request.agent(app);
    const b = request.agent(app);
    const ra = await login(a, 'agent@test.example');
    assert.equal(ra.status, 200);
    const cookie = ra.headers['set-cookie'][0];
    assert.match(cookie, /^wainbox_session=/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    assert.equal((await login(b, 'admin@test.example')).status, 200);
    assert.equal((await a.get('/api/v1/session')).body.user.email, 'agent@test.example');
    assert.equal((await b.get('/api/v1/session')).body.user.role, 'admin');
    assert.equal((await a.get('/api/v1/portal/view')).status, 200);
  });

  it('protects the API: 401 without a session, 403 for agents on admin routes', async () => {
    assert.equal((await request(app).get('/api/v1/portal/view')).status, 401);
    const a = request.agent(app);
    await login(a, 'agent@test.example');
    assert.equal((await a.get('/api/v1/users')).status, 403);
    const admin = request.agent(app);
    await login(admin, 'admin@test.example');
    const users = await admin.get('/api/v1/users');
    assert.equal(users.status, 200);
    assert.equal(users.body.items.length, 2);
    assert.ok(!('password_hash' in users.body.items[0]));
  });

  it('rejects state-changing requests from another origin (CSRF)', async () => {
    const a = request.agent(app);
    await login(a, 'agent@test.example');
    const res = await a.post('/api/v1/conversations/447700900600/replies').set('origin', 'https://evil.example').send({ text: 'hi' });
    assert.equal(res.status, 403);
    const crossSite = await a.post('/api/v1/conversations/447700900600/replies').set('sec-fetch-site', 'cross-site').send({ text: 'hi' });
    assert.equal(crossSite.status, 403);
  });

  it('validates input and returns a clear 400', async () => {
    const bad = await request(app).post('/api/v1/session').send({ email: 'not-an-email', password: '' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'validation');
    const json = await request(app).post('/api/v1/session').set('content-type', 'application/json').send('{bad json');
    assert.equal(json.status, 400);
  });

  it('signing out ends that session only', async () => {
    const a = request.agent(app);
    const b = request.agent(app);
    await login(a, 'agent@test.example');
    await login(b, 'agent@test.example');
    assert.equal((await a.delete('/api/v1/session').set('origin', ORIGIN)).status, 200);
    assert.equal((await a.get('/api/v1/portal/view')).status, 401);
    assert.equal((await b.get('/api/v1/portal/view')).status, 200);
  });

  it('a disabled account is signed out everywhere and cannot sign in', async () => {
    const admin = request.agent(app);
    await login(admin, 'admin@test.example');
    const a = request.agent(app);
    await login(a, 'agent@test.example');
    const { body: users } = await admin.get('/api/v1/users');
    const agent = users.items.find((u) => u.email === 'agent@test.example');
    assert.equal((await admin.patch(`/api/v1/users/${agent.id}`).set('origin', ORIGIN).send({ disabled: true })).status, 200);
    assert.equal((await a.get('/api/v1/portal/view')).status, 401);
    assert.equal((await login(request(app), 'agent@test.example')).status, 401);
  });

  it('rate-limits sign-in attempts per email', async () => {
    let last;
    for (let i = 0; i < 9; i++) last = await login(request(app), 'admin@test.example', `wrong-password-${i}`);
    assert.equal(last.status, 429);
    assert.equal(last.body.error, 'Too many tries. Wait 10 minutes.');
    assert.ok(Number(last.headers['retry-after']) > 0);
  });

  it('accepts the integration API key for journey events, and nothing else', async () => {
    const ok = await request(app).post('/api/v1/journeys/events').set('authorization', 'Bearer integration-key-for-tests-0001')
      .send({ key: 'k1', template: 'bp_payment_received', to: '+44 7700 900601' });
    assert.equal(ok.status, 200); // journeys are off by default: accepted, not queued
    assert.equal(ok.body.queued, false);
    const bad = await request(app).post('/api/v1/journeys/events').set('authorization', 'Bearer wrong').send({ key: 'k1', template: 'x', to: '1' });
    assert.equal(bad.status, 401);
  });
});
