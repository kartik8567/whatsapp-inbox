/* global document */
// Captures the README screenshots from a running stack (docker compose up) with the locally installed Edge.
//   APP_URL=http://localhost:8203 npm run screenshots
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { ROOT } from '../src/config/files.js';

const BASE = process.env.APP_URL || 'http://127.0.0.1:8203';
const BROWSER = process.env.BROWSER_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const EMAIL = process.env.DEMO_EMAIL || 'sam@brightpath.example';
const PASSWORD = process.env.DEMO_PASSWORD || 'brightpath-agent';
const dir = join(ROOT, 'docs', 'screenshots');
mkdirSync(dir, { recursive: true });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({ executablePath: BROWSER, headless: true, args: ['--no-first-run', '--no-default-browser-check', '--lang=en-GB'] });
const errors = [];
try {
  const page = await browser.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${page.url()}: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`));
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });

  await page.goto(`${BASE}/wa/`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('.gate form');
  await page.screenshot({ path: join(dir, '01-sign-in.png') });
  await page.type('.gate input[type=email]', EMAIL);
  await page.type('.gate input[type=password]', PASSWORD);
  await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle2' }), page.click('.gate button')]);
  await page.waitForFunction(() => /Updated/.test(document.querySelector('#fresh')?.textContent || ''), { timeout: 20000 });
  await wait(800);
  await page.screenshot({ path: join(dir, '02-dashboard.png') });
  await page.screenshot({ path: join(dir, '03-dashboard-full.png'), fullPage: true });

  await page.goto(`${BASE}/wa/chats.html`, { waitUntil: 'networkidle2' });
  await page.waitForFunction(() => document.querySelectorAll('#list .row').length > 5, { timeout: 20000 });
  await wait(500);
  await page.screenshot({ path: join(dir, '04-chats.png') });
  // Open the most recent chat that is waiting for a reply.
  await page.click('#list .row');
  await wait(900);
  await page.screenshot({ path: join(dir, '05-chat-open.png') });
  await page.evaluate(() => document.querySelector('.chat header .ic[title="Contact info"], [aria-label="Contact info"]')?.click());
  await wait(700);
  await page.screenshot({ path: join(dir, '06-contact-info.png') });

  await page.goto(`${BASE}/wa/chats-classic.html`, { waitUntil: 'networkidle2' });
  await wait(1500);
  await page.screenshot({ path: join(dir, '07-chats-classic.png') });

  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await page.goto(`${BASE}/wa/chats.html`, { waitUntil: 'networkidle2' });
  await page.waitForFunction(() => document.querySelectorAll('#list .row').length > 5, { timeout: 20000 });
  await wait(500);
  await page.screenshot({ path: join(dir, '08-mobile-dark-list.png') });
  await page.click('#list .row');
  await wait(900);
  await page.screenshot({ path: join(dir, '09-mobile-dark-chat.png') });
  console.log('screenshots written to docs/screenshots');
  if (errors.length) { console.log('browser errors:'); for (const e of errors) console.log('  ', e); }
} finally {
  await browser.close();
}
