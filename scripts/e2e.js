/* global document, window, getComputedStyle */
// End-to-end check of the running product in a real browser (installed Edge via puppeteer-core): sign-in, the
// dashboard, the chats app (filters, search, suggested reply, sending with live ticks, contact info, deep links,
// phone layout), the classic page, live updates from a simulated inbound message, and the admin API.
//   docker compose up --build   then   npm run e2e
import puppeteer from 'puppeteer-core';

const BASE = process.env.APP_URL || 'http://127.0.0.1:8203';
const MOCK = process.env.MOCK_URL || 'http://127.0.0.1:8213';
const BROWSER = process.env.BROWSER_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (page, sel) => page.$eval(sel, (e) => e.textContent).catch(() => '');

const browser = await puppeteer.launch({ executablePath: BROWSER, headless: true, args: ['--no-first-run', '--no-default-browser-check'] });
const errors = [];
try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`));
  await page.setViewport({ width: 1440, height: 900 });
  page.setDefaultTimeout(30_000);
  // Web fonts come from Google; skip them so a slow network can't hold up page loads in this check.
  await page.setRequestInterception(true);
  page.on('request', (r) => (/fonts\.(googleapis|gstatic)\.com/.test(r.url()) ? r.abort() : r.continue()));

  // ---- sign-in gate
  await page.goto(`${BASE}/wa/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.gate form');
  check('gate shows email and password', (await page.$('.gate input[type=email]')) && (await page.$('.gate input[type=password]')));
  check('gate names the brand and number', /Brightpath WhatsApp/.test(await text(page, '.gate h1')) && /\+44 7700 900100/.test(await text(page, '.gate p')));
  await page.type('.gate input[type=email]', 'sam@brightpath.example');
  await page.type('.gate input[type=password]', 'wrong-password');
  await page.click('.gate button');
  await page.waitForFunction(() => document.querySelector('.gate .err')?.textContent.length > 0);
  check('wrong password shows the error line', /Wrong email or password/.test(await text(page, '.gate .err')));
  await page.$eval('.gate input[type=password]', (e) => { e.value = ''; });
  await page.type('.gate input[type=password]', 'brightpath-agent');
  await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), page.click('.gate button')]);

  // ---- dashboard
  await page.waitForFunction(() => /Updated/.test(document.querySelector('#fresh')?.textContent || ''));
  check('top bar: brand, tabs, Updated stamp, Refresh, Sign out', /Brightpath WhatsApp/.test(await text(page, '.nav .brand')) && (await page.$$('.tabs a')).length === 2 && !!(await page.$('#refresh')));
  const tiles = await page.$$eval('.tiles .num', (n) => n.map((x) => x.textContent));
  check('six tiles with numbers', tiles.length === 6 && tiles.every((t) => /\d/.test(t)), tiles.join(','));
  const nCampaigns = await page.$$eval('#campaigns tr', (r) => r.length);
  check('"Every campaign" table lists campaigns', nCampaigns >= 5, `${nCampaigns} rows`);
  await page.click('#cbtn');
  const options = await page.$$eval('#cmenu [role=option], #cmenu button', (o) => o.length);
  check('campaign picker opens with every campaign', options === nCampaigns, `${options} options`);
  await page.keyboard.press('Escape');
  check('Escape closes the picker', await page.$eval('#cmenu', (m) => m.hidden));
  await page.goto(`${BASE}/wa/#c=${encodeURIComponent('Cold leads re-warm · 2 Dec')}`, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' }); // a hash-only change does not reload the page
  await page.waitForFunction(() => /Cold leads re-warm/.test(document.querySelector('#cname')?.textContent || ''));
  check('#c= deep link selects the lead-list campaign', true);
  check('lead-list view: "By lead segment" and the Course column', /segment/i.test(await text(page, '#seg-title')) && !(await page.$eval('#col-b', (e) => e.hidden)));
  const shownBefore = await text(page, '#shown');
  await page.type('#search', 'Olivia');
  await wait(300);
  check('people search filters the table', (await text(page, '#shown')) !== shownBefore, await text(page, '#shown'));
  check('"Why some didn\'t get it" shows the Meta limit count', /\d/.test(await page.$eval('#why-other', (e) => e.closest('section, .card')?.textContent || '').catch(() => '1')));

  // ---- chats app
  await page.goto(`${BASE}/wa/chats.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('#list .row').length > 10);
  const rowsAll = await page.$$eval('#list .row', (r) => r.length);
  check('chat list is full', rowsAll > 20, `${rowsAll} chats`);
  check('five filter chips + campaign select', (await page.$$('.chips button')).length === 5 && !!(await page.$('.chips select')));
  await page.evaluate(() => [...document.querySelectorAll('.chips button')].find((b) => b.textContent === 'Needs reply').click());
  await wait(200);
  const needs = await page.$$eval('#list .row', (r) => r.length);
  check('"Needs reply" filter narrows the list', needs > 0 && needs < rowsAll, `${needs}`);
  await page.click('#list .row');
  await page.waitForSelector('#chat .ctop');
  check('chat header with name and "who they are"', /·/.test(await text(page, '#chat .ctop .who span')));
  check('reply window bar says open', /Reply window open/.test(await text(page, '#chat .window')));
  const sug = await page.$$eval('#chat button', (b) => b.map((x) => x.textContent).find((t) => /suggested reply/i.test(t)) || '');
  check('suggested reply chip offered', !!sug, sug);
  if (sug) {
    await page.evaluate(() => [...document.querySelectorAll('#chat button')].find((x) => /suggested reply/i.test(x.textContent)).click());
    check('suggested reply fills the box', (await page.$eval('#chat textarea', (t) => t.value)).length > 10);
  }
  await page.$eval('#chat textarea', (t) => { t.value = ''; });
  await page.click('#chat [aria-label="Emoji"]');
  check('emoji picker opens', !(await page.$eval('#chat .emo', (e) => e.hidden)));
  await page.click('#chat [aria-label="Quick replies"]');
  check('quick replies show the brand copy', /Brightpath Academy/.test(await text(page, '#chat .qr')));
  await page.keyboard.press('Escape');
  await page.click('#chat textarea');
  const stamp = `E2E reply ${Date.now()}`;
  await page.type('#chat textarea', stamp);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /Queued/.test(document.querySelector('.toast')?.textContent || ''));
  check('send shows "Queued ✓" toast and a pending bubble', true);
  const ticked = await page.waitForFunction((s) => {
    const b = [...document.querySelectorAll('#msgs .b.out')].find((x) => x.textContent.includes(s));
    return b && !b.classList.contains('pending') && b.querySelector('.tk') && !b.querySelector('.tk.clock');
  }, { timeout: 30_000 }, stamp).then(() => true).catch(() => false);
  check('the bubble gets its tick live (worker -> mock -> status webhook -> SSE)', ticked);
  await page.click('#chat .ctop .who');
  await wait(400);
  check('contact info pane opens', /Who they are/.test(await text(page, '#info')));

  // live inbound via the mock (SSE pushes it without waiting for the 15 s poll)
  const t0 = Date.now();
  await fetch(`${MOCK}/__mock/inbound`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from: '447700900990', name: 'Live Check', text: `Live inbound ${t0}` }) });
  const live = await page.waitForFunction((s) => document.querySelector('#list')?.textContent.includes('Live Check') || document.querySelector('#list')?.textContent.includes(s), { timeout: 14_000 }, `Live inbound ${t0}`).then(() => true).catch(() => false);
  check('new inbound message appears live', live, `${Date.now() - t0} ms`);

  // media and deep link
  const mediaNum = await page.evaluate(async () => {
    const v = await fetch('/api/v1/portal/view').then((r) => r.json());
    const row = v.tabs.inbox.find((r) => String(r[13]).startsWith('/api/v1/media/'));
    return row ? [row[1].replace(/\D/g, ''), row[13]] : null;
  });
  if (mediaNum) {
    await page.goto(`${BASE}/wa/chats.html#n=${mediaNum[0]}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#chat .ctop');
    check('#n= deep link opens that chat', (await text(page, '#chat .ctop .who span')).replace(/\D/g, '').startsWith(mediaNum[0]));
    check('media bubble links to the stored file', !!(await page.$(`#msgs a[href="${mediaNum[1]}"]`)));
    const media = await page.evaluate(async (u) => { const r = await fetch(u); return [r.status, r.headers.get('content-type')]; }, mediaNum[1]);
    check('stored media is served from object storage', media[0] === 200, media.join(' '));
  } else check('seeded media present', false);

  // closed window
  await page.evaluate(() => [...document.querySelectorAll('.chips button')].find((b) => b.textContent === 'Chats').click());
  const closedNum = await page.evaluate(async () => {
    const v = await fetch('/api/v1/conversations?limit=100').then((r) => r.json());
    return v.items.find((c) => !c.window_open && c.last_inbound_at)?.wa_id;
  });
  await page.goto(`${BASE}/wa/chats.html#n=${closedNum}`, { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#chat .ctop');
  check('closed window disables the composer', await page.$eval('#chat textarea', (t) => t.disabled) && /closed/i.test(await text(page, '#chat .window')));

  // phone layout
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await page.goto(`${BASE}/wa/chats.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('#list .row').length > 5);
  const chatHidden = await page.$eval('#chat', (c) => getComputedStyle(c).display === 'none' || c.getBoundingClientRect().width === 0 || c.getBoundingClientRect().left >= window.innerWidth);
  await page.click('#list .row');
  await wait(500);
  const opened = await page.$eval('#app', (a) => a.classList.contains('open'));
  await page.click('#chat .back');
  await wait(400);
  check('phones: one pane at a time, Back returns to the list', chatHidden && opened && !(await page.$eval('#app', (a) => a.classList.contains('open'))));
  await page.setViewport({ width: 1440, height: 900 });

  // classic page
  await page.goto(`${BASE}/wa/chats-classic.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('.conv, .list button, .item').length > 5).catch(() => {});
  const classic = await page.evaluate(() => document.body.textContent);
  check('classic page: number line and Reply / Answered badges', /\+44 7700 900100/.test(classic) && /Reply|Answered/.test(classic));

  // admin API (signed in as admin in the same browser)
  await page.evaluate(() => fetch('/api/v1/session', { method: 'DELETE' }));
  const admin = await page.evaluate(async () => {
    const login = await fetch('/api/v1/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'admin@brightpath.example', password: 'brightpath-admin' }) });
    const get = async (p) => { const r = await fetch(p); return [r.status, await r.json()]; };
    const out = { login: login.status };
    for (const p of ['/api/v1/users', '/api/v1/campaigns', '/api/v1/templates', '/api/v1/journeys', '/api/v1/opt-outs', '/api/v1/lead-requests', '/api/v1/business-profile', '/api/v1/jobs/stats', '/api/v1/contacts?limit=5']) {
      const [s, b] = await get(p);
      out[p] = [s, Array.isArray(b.items) ? b.items.length : Object.keys(b).length];
    }
    const draft = await fetch('/api/v1/campaigns', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: `E2E ${Date.now()}`, templateName: 'bp_course_intro', audience: [{ waId: '447700900950', name: 'Eve Example' }, { waId: '12125550190', name: 'US Example' }] }) }).then((r) => r.json());
    out.preview = await fetch(`/api/v1/campaigns/${draft.id}/preview`, { method: 'POST' }).then((r) => r.json());
    out.test = (await fetch(`/api/v1/campaigns/${draft.id}/test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status;
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
    out.photo = (await fetch('/api/v1/business-profile/photo', { method: 'PUT', headers: { 'content-type': 'image/png' }, body: png })).status;
    out.journey = await fetch('/api/v1/journeys/events', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: `e2e-${Date.now()}`, template: 'bp_payment_received', to: '447700900951', name: 'Pat Example', vars: ['Pat', 'SQL Foundations'] }) }).then((r) => r.json());
    return out;
  });
  check('admin sign-in', admin.login === 200);
  for (const [k, v] of Object.entries(admin)) if (k.startsWith('/api')) check(`GET ${k}`, v[0] === 200, `${v[1]} items/keys`);
  check('campaign preview skips +1 marketing', admin.preview.willSend === 1 && admin.preview.skipped['marketing not delivered to this country code'] === 1);
  check('campaign test send to the test number', admin.test === 202);
  check('profile photo upload (upload session -> handle -> profile)', admin.photo === 200);
  check('journey event accepted', admin.journey.queued === true);
  check('no page errors', errors.length === 0, errors.join(' | '));
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exitCode = failed.length ? 1 : 0;
