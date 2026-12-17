// Serves the portal pages. The HTML files are the original pages with brand tokens ({{brand.chatsName}}) in place
// of the company's strings; they are filled from config/brand.json once at startup. Each response stamps a
// per-request CSP nonce onto the <script> tags, so the pages' inline scripts run under a strict policy.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Router } from 'express';
import { ROOT } from '../config/files.js';
import { utcOffsetMinutes } from '../lib/time.js';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const lookup = (obj, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

export function fill(template, vars, { escape = true } = {}) {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, path) => {
    const v = lookup(vars, path);
    if (v === undefined) throw new Error(`Unknown template token ${m}`);
    return escape ? esc(v) : String(v);
  });
}

export function brandScript(brand, at = new Date()) {
  const pub = {
    name: brand.name, shortName: brand.shortName, portalName: brand.portalName, chatsName: brand.chatsName,
    whatsappNumber: brand.whatsappNumber, website: brand.website, logo: brand.logo, icons: brand.icons, colors: brand.colors,
    timezone: brand.timezone, timezoneLabel: brand.timezoneLabel, utcOffsetMinutes: utcOffsetMinutes(brand.timezone, at),
    locale: brand.locale, testNumbers: brand.testNumbers, quickReplies: brand.quickReplies, campaignCatalog: brand.campaignCatalog,
    storagePrefix: `${brand.shortName.toLowerCase().replace(/[^a-z0-9]+/g, '')}chats.`,
  };
  return `window.BRAND = Object.freeze(${JSON.stringify(pub).replace(/</g, '\\u003c')});\n`;
}

export function brandCss(c) {
  return `/* Generated from config/brand.json */
:root{--accent:${c.accent};--ok:${c.accent};--hd:${c.header};--bg:${c.background}}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){--accent:${c.accentDark};--ok:${c.accentDark};--hd:${c.headerDark};--bg:#0f1513}}
:root[data-theme="dark"]{--accent:${c.accentDark};--ok:${c.accentDark};--hd:${c.headerDark};--bg:#0f1513}
`;
}

export function manifest(brand) {
  return {
    name: brand.chatsName, short_name: brand.chatsName, description: `WhatsApp inbox for ${brand.name}`,
    start_url: '/wa/chats.html', scope: '/wa/', display: 'standalone', background_color: brand.colors.background, theme_color: brand.colors.header,
    icons: [
      { src: brand.icons.icon192, sizes: '192x192', type: 'image/png' },
      { src: brand.icons.icon512, sizes: '512x512', type: 'image/png' },
      { src: brand.icons.maskable512, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}

export function pageRoutes(ctx) {
  const r = Router();
  const dir = join(ROOT, 'public', 'wa');
  const vars = { brand: ctx.brand };
  const pages = {};
  for (const [route, file] of [['/wa/', 'index.html'], ['/wa/index.html', 'index.html'], ['/wa/chats.html', 'chats.html'], ['/wa/chats-classic.html', 'chats-classic.html']]) {
    pages[route] = fill(readFileSync(join(dir, file), 'utf8'), vars);
  }
  const sw = fill(readFileSync(join(dir, 'sw.js'), 'utf8'), vars, { escape: false });
  const css = brandCss(ctx.brand.colors);
  const man = JSON.stringify(manifest(ctx.brand));

  r.get('/', (req, res) => res.redirect(302, '/wa/'));
  // Express routing is not strict about trailing slashes, so '/wa' is told apart from '/wa/' by hand.
  r.get('/wa', (req, res, next) => (req.originalUrl.split('?')[0] === '/wa' ? res.redirect(301, '/wa/') : next()));
  for (const [route, html] of Object.entries(pages)) {
    r.get(route, (req, res) => {
      res.setHeader('cache-control', 'no-cache');
      res.type('html').send(html.replace(/<script(?=[\s>])/g, `<script nonce="${res.locals.nonce}"`));
    });
  }
  r.get('/wa/brand.js', (req, res) => {
    res.setHeader('cache-control', 'no-cache');
    res.type('application/javascript').send(brandScript(ctx.brand));
  });
  r.get('/wa/brand.css', (req, res) => { res.setHeader('cache-control', 'no-cache'); res.type('text/css').send(css); });
  r.get('/wa/manifest.webmanifest', (req, res) => { res.setHeader('cache-control', 'no-cache'); res.type('application/manifest+json').send(man); });
  r.get('/wa/sw.js', (req, res) => {
    res.setHeader('cache-control', 'no-cache');
    res.setHeader('service-worker-allowed', '/wa/');
    res.type('application/javascript').send(sw);
  });
  return r;
}
