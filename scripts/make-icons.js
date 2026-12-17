// Renders public/brand/logo.svg into the PNG icons the PWA manifest and notifications use, with the locally
// installed Microsoft Edge (or Chrome) through puppeteer-core. Run after changing the logo: npm run icons
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { ROOT } from '../src/config/files.js';

const BROWSER = process.env.BROWSER_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const svg = readFileSync(join(ROOT, 'public', 'brand', 'logo.svg'), 'utf8');
const out = (f) => join(ROOT, 'public', 'brand', f);
const targets = [
  { file: 'icon-192.png', size: 192, pad: 0, bg: 'transparent' },
  { file: 'icon-512.png', size: 512, pad: 0, bg: 'transparent' },
  { file: 'icon-512-maskable.png', size: 512, pad: 0.12, bg: '#0f7a5c' }, // safe zone for Android masks
  { file: 'badge-96.png', size: 96, pad: 0, bg: 'transparent', mono: true }, // status-bar badge: white on transparent
];

const browser = await puppeteer.launch({ executablePath: BROWSER, headless: true, args: ['--no-first-run', '--no-default-browser-check'] });
try {
  const page = await browser.newPage();
  for (const t of targets) {
    await page.setViewport({ width: t.size, height: t.size, deviceScaleFactor: 1 });
    const inner = Math.round(t.size * (1 - 2 * t.pad));
    const img = t.mono ? svg.replace(/fill="#0f7a5c"/g, 'fill="none"').replace(/#ffd166/g, '#ffffff') : svg;
    await page.setContent(`<html><body style="margin:0;background:${t.bg};display:grid;place-items:center;width:${t.size}px;height:${t.size}px">
      <div style="width:${inner}px;height:${inner}px">${img.replace('<svg ', `<svg width="${inner}" height="${inner}" `)}</div></body></html>`);
    await page.screenshot({ path: out(t.file), omitBackground: t.bg === 'transparent' });
    console.log('wrote', t.file);
  }
} finally {
  await browser.close();
}
