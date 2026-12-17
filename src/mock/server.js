// Mock WhatsApp Cloud API. Speaks enough of the Graph protocol for the app to run end to end without Meta:
//   POST /:v/:phoneId/messages              accepts sends, returns a wamid, then fires signed status webhooks
//   GET|POST /:v/:wabaId/message_templates  template list / submit (new ones are approved after a short wait)
//   GET /:v/:mediaId + GET /media-bytes/:id media lookup and download (bytes need the bearer token)
//   POST /:v/:appId/uploads + POST /:v/upload:<id>   resumable upload -> handle
//   GET|POST /:v/:phoneId/whatsapp_business_profile
// A simulator plays the leads: new inbound messages every ~45 s (text, button taps, photos, documents,
// locations, the odd STOP) and replies to what agents send, so the demo feels alive.
// Control: POST /__mock/inbound, GET /__mock/messages, POST /__mock/simulator, GET /healthz.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import express from 'express';
import pino from 'pino';
import { BUSINESS, CAPTIONS, FOLLOWUPS, OPENERS, PLACES, TEMPLATES, makePdf, makePng, personas, rng } from '../seed/data.js';

const env = {
  port: Number(process.env.MOCK_PORT || 8213),
  token: process.env.MOCK_TOKEN || 'mock-token',
  secret: process.env.MOCK_APP_SECRET || '',
  webhookUrl: process.env.MOCK_WEBHOOK_URL || 'http://localhost:8203/webhooks/whatsapp',
  publicUrl: (process.env.MOCK_PUBLIC_URL || 'http://localhost:8213').replace(/\/$/, ''),
  simulator: !['false', '0'].includes(String(process.env.MOCK_SIMULATOR || 'true')),
  simEveryMs: Number(process.env.MOCK_SIM_INTERVAL_MS || 45_000),
  approveMs: Number(process.env.MOCK_APPROVE_MS || 20_000),
  maxPerSecond: Number(process.env.MOCK_MAX_MPS || 80),
  speed: Number(process.env.MOCK_STATUS_SPEED || 1),
};
const log = pino({ name: 'mock-whatsapp', level: process.env.LOG_LEVEL || 'info' });
const r = rng(Number(process.env.MOCK_SEED || Date.now() % 100000));
const people = personas();
const byNum = new Map(people.map((p) => [p.waId, p]));

const templates = new Map(TEMPLATES.map((t, i) => [t.name, { id: String(900 + i), name: t.name, language: 'en', status: 'APPROVED', category: t.category, components: t.components }]));
const media = new Map();
const sent = [];
const lastTemplate = new Map(); // num -> wamid of the last template we were asked to send them
const stopped = new Set();
let profile = { about: 'Courses that get you hired in data.', description: 'Brightpath Academy (demo)', websites: ['https://brightpath.example'], vertical: 'EDU', email: 'hello@brightpath.example', profile_picture_url: '' };
let secondCount = 0;
let secondStart = Date.now();
let simTimer = null;

const wamid = () => `wamid.MOCK${randomBytes(12).toString('hex').toUpperCase()}`;
const nowTs = () => String(Math.floor(Date.now() / 1000));
const later = (ms, fn) => setTimeout(() => fn().catch((err) => log.warn({ err: err.message }, 'mock task failed')), Math.max(0, ms / env.speed));

// ---------------------------------------------------------------- webhooks out
async function deliver(value, { duplicate = false } = {}) {
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: BUSINESS.wabaId, changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: BUSINESS.waId, phone_number_id: BUSINESS.phoneNumberId }, ...value } }] }] });
  const sig = `sha256=${createHmac('sha256', env.secret).update(body).digest('hex')}`;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      const res = await fetch(env.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, body, signal: AbortSignal.timeout(10_000) });
      if (res.ok) break;
      log.warn({ status: res.status, attempt }, 'webhook not accepted, retrying');
    } catch (err) { log.warn({ err: err.message, attempt }, 'webhook delivery failed, retrying'); }
    await new Promise((ok) => setTimeout(ok, 1000 * 2 ** attempt));
  }
  // Meta delivers some webhooks more than once; so do we, to keep the app honest.
  if (!duplicate && r.chance(0.05)) later(1500, () => deliver(value, { duplicate: true }));
}

function status(id, to, st, { category = 'service', error = null } = {}) {
  const s = { id, status: st, timestamp: nowTs(), recipient_id: to };
  if (st !== 'failed') s.conversation = { id: createHash('md5').update(to).digest('hex'), origin: { type: category } };
  if (st === 'sent' || st === 'delivered') s.pricing = { billable: true, pricing_model: 'PMP', category };
  if (error) s.errors = [{ code: error.code, title: error.title, message: error.title, error_data: { details: error.details } }];
  return deliver({ statuses: [s] });
}

async function inbound(from, message, name) {
  const p = byNum.get(from);
  const msg = { from, id: wamid(), timestamp: nowTs(), ...message };
  await deliver({ contacts: [{ profile: { name: name || p?.name || 'WhatsApp user' }, wa_id: from }], messages: [msg] });
  return msg.id;
}

// ---------------------------------------------------------------- outcome of a send
const FAIL = {
  blocked: { code: 131026, title: 'Message undeliverable', details: 'Unable to deliver message: the person may not be on WhatsApp or has blocked the number.' },
  limit: { code: 131049, title: 'This message was not delivered to maintain healthy ecosystem engagement.', details: 'Per-user marketing limit reached.' },
};
function plan(payload) {
  const to = payload.to;
  const tpl = payload.type === 'template' ? templates.get(payload.template?.name) : null;
  const marketing = tpl?.category === 'MARKETING';
  if (to.endsWith('13')) return { fail: FAIL.blocked };
  if (marketing && (to.endsWith('47') || to.endsWith('87') || to.endsWith('29'))) return { fail: FAIL.limit };
  return { read: r.chance(0.72), category: marketing ? 'marketing' : tpl ? 'utility' : 'service' };
}

function lifecycle(id, payload) {
  const to = payload.to;
  const p = plan(payload);
  if (p.fail) { later(r.int(400, 1500), () => status(id, to, 'failed', { error: p.fail })); return; }
  later(r.int(300, 900), () => status(id, to, 'sent', { category: p.category }));
  later(r.int(1500, 3500), () => status(id, to, 'delivered', { category: p.category }));
  if (p.read) later(r.int(5000, 25_000), () => status(id, to, 'read', { category: p.category }));
  if (!env.simulator || stopped.has(to)) return;
  // The person sometimes answers.
  if (payload.type === 'text' && r.chance(0.55)) later(r.int(9000, 30_000), () => inbound(to, { type: 'text', text: { body: r.pick(FOLLOWUPS) } }).then(() => {}));
  if (payload.type === 'template' && r.chance(0.18)) {
    const quick = (templates.get(payload.template.name)?.components || []).find((c) => c.type === 'BUTTONS')?.buttons?.filter((b) => b.type === 'QUICK_REPLY') || [];
    if (quick.length) {
      const b = r.pick(quick);
      later(r.int(8000, 40_000), () => inbound(to, { type: 'button', button: { text: b.text, payload: b.text }, context: { from: BUSINESS.waId, id } }).then(() => {}));
    }
  }
}

// ---------------------------------------------------------------- simulator
function addMedia(kind) {
  const id = String(Date.now()) + String(r.int(1000, 9999));
  const bytes = kind === 'image' ? makePng(160, [r.int(20, 220), r.int(20, 220), r.int(20, 220)]) : makePdf(`Brightpath demo · ${r.pick(CAPTIONS)}`);
  const mime = kind === 'image' ? 'image/png' : 'application/pdf';
  const filename = kind === 'document' ? `${r.pick(['cv', 'transcript', 'certificate', 'id-proof'])}.pdf` : null;
  media.set(id, { bytes, mime, filename, sha256: createHash('sha256').update(bytes).digest('hex') });
  return { id, mime_type: mime, sha256: media.get(id).sha256, ...(filename ? { filename } : {}) };
}

async function simulateOne() {
  const p = r.pick(people.filter((x) => !stopped.has(x.waId)));
  const roll = r.next();
  let message;
  if (roll < 0.55) message = { type: 'text', text: { body: r.pick(OPENERS) } };
  else if (roll < 0.70) message = { type: 'text', text: { body: r.pick(FOLLOWUPS) } };
  else if (roll < 0.80 && lastTemplate.size) {
    const [num, id] = r.pick([...lastTemplate.entries()]);
    return inbound(num, { type: 'button', button: { text: 'Send me the guide', payload: 'Send me the guide' }, context: { from: BUSINESS.waId, id } });
  } else if (roll < 0.87) message = { type: 'image', image: { ...addMedia('image'), caption: r.pick(CAPTIONS) } };
  else if (roll < 0.92) message = { type: 'document', document: addMedia('document') };
  else if (roll < 0.97) message = { type: 'location', location: { latitude: 53.48 + r.next() / 10, longitude: -2.24 + r.next() / 10, ...r.pick(PLACES) } };
  else { stopped.add(p.waId); message = { type: 'text', text: { body: 'STOP' } }; }
  return inbound(p.waId, message);
}

function scheduleSim() {
  clearTimeout(simTimer);
  if (!env.simulator) return;
  const wait = env.simEveryMs * (0.5 + r.next());
  simTimer = setTimeout(async () => {
    try { await simulateOne(); } catch (err) { log.warn({ err: err.message }, 'simulated message failed'); }
    scheduleSim();
  }, wait);
}

// ---------------------------------------------------------------- HTTP
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));
const graphError = (res, status, code, message, extra = {}) => res.status(status).json({ error: { message, type: 'OAuthException', code, ...extra, fbtrace_id: randomBytes(8).toString('hex') } });
const auth = (req, res, next) => {
  const m = /^(Bearer|OAuth)\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!m || m[2] !== env.token) return graphError(res, 401, 190, 'Invalid OAuth access token.');
  next();
};

app.get('/healthz', (req, res) => res.json({ ok: true, sent: sent.length, templates: templates.size }));
app.get('/__mock/messages', (req, res) => res.json({ items: sent.slice(-200) }));
app.post('/__mock/inbound', async (req, res) => {
  const { from, name, text, type = 'text', context } = req.body || {};
  if (!/^\d{7,16}$/.test(String(from || ''))) return res.status(400).json({ error: 'from must be digits' });
  let message;
  if (type === 'image' || type === 'document') message = { type, [type]: { ...addMedia(type), ...(text ? { caption: text } : {}) } };
  else if (type === 'button') message = { type, button: { text, payload: text }, ...(context ? { context: { from: BUSINESS.waId, id: context } } : {}) };
  else message = { type: 'text', text: { body: String(text || 'Hello') }, ...(context ? { context: { from: BUSINESS.waId, id: context } } : {}) };
  res.json({ wamid: await inbound(String(from), message, name) });
});
app.post('/__mock/simulator', (req, res) => {
  env.simulator = !!req.body?.enabled;
  if (req.body?.everyMs) env.simEveryMs = Number(req.body.everyMs);
  scheduleSim();
  res.json({ enabled: env.simulator, everyMs: env.simEveryMs });
});
app.get('/media-bytes/:id', auth, (req, res) => {
  const m = media.get(req.params.id);
  if (!m) return res.status(404).end();
  res.type(m.mime).send(m.bytes);
});

app.post('/:v/:phoneId/messages', auth, (req, res) => {
  const p = req.body || {};
  if (req.params.phoneId !== BUSINESS.phoneNumberId) return graphError(res, 400, 100, 'Unsupported post request. Object does not exist.');
  if (!/^\d{7,16}$/.test(String(p.to || ''))) return graphError(res, 400, 100, 'Invalid parameter', { error_data: { details: 'to must be a phone number' } });
  if (Date.now() - secondStart > 1000) { secondStart = Date.now(); secondCount = 0; }
  if (++secondCount > env.maxPerSecond) return graphError(res, 429, 130429, 'Rate limit hit', { error_data: { details: 'Cloud API message throughput has been reached.' } });
  if (p.type === 'template') {
    const t = templates.get(p.template?.name);
    if (!t) return graphError(res, 404, 132001, 'Template name does not exist in the translation', { error_data: { details: `template name (${p.template?.name}) does not exist in en` } });
    if (t.status !== 'APPROVED') return graphError(res, 400, 132001, 'Template is not approved yet');
  } else if (!['text', 'image', 'document', 'interactive', 'reaction'].includes(p.type)) {
    return graphError(res, 400, 131051, 'Unsupported message type');
  }
  const id = wamid();
  sent.push({ at: new Date().toISOString(), id, to: p.to, type: p.type, template: p.template?.name, text: p.text?.body });
  if (sent.length > 2000) sent.splice(0, sent.length - 2000);
  if (p.type === 'template') lastTemplate.set(p.to, id);
  if (lastTemplate.size > 500) lastTemplate.delete(lastTemplate.keys().next().value);
  lifecycle(id, p);
  res.json({ messaging_product: 'whatsapp', contacts: [{ input: p.to, wa_id: p.to }], messages: [{ id, ...(p.type === 'template' ? { message_status: 'accepted' } : {}) }] });
});

app.get('/:v/:wabaId/message_templates', auth, (req, res) => {
  res.json({ data: [...templates.values()], paging: { cursors: { before: 'b', after: 'a' } } });
});
app.post('/:v/:wabaId/message_templates', auth, (req, res) => {
  const t = req.body || {};
  if (!/^[a-z0-9_]{1,512}$/.test(String(t.name || ''))) return graphError(res, 400, 100, 'Invalid parameter', { error_data: { details: 'name must be lowercase letters, digits and _' } });
  if (templates.has(t.name)) return graphError(res, 400, 2388023, 'Message template already exists', { error_user_title: 'Template already exists' });
  const id = String(1000 + templates.size);
  templates.set(t.name, { id, name: t.name, language: t.language || 'en', status: 'PENDING', category: t.category || 'MARKETING', components: t.components || [] });
  later(env.approveMs, async () => {
    const x = templates.get(t.name);
    if (x) { x.status = /reject/.test(t.name) ? 'REJECTED' : 'APPROVED'; if (x.status === 'REJECTED') x.rejected_reason = 'INVALID_FORMAT'; }
  });
  res.json({ id, status: 'PENDING', category: t.category });
});
app.post('/:v/:appId/uploads', auth, (req, res) => res.json({ id: `upload:${randomBytes(8).toString('hex')}` }));
app.get('/:v/:phoneId/whatsapp_business_profile', auth, (req, res) => res.json({ data: [{ ...profile, messaging_product: 'whatsapp' }] }));
app.post('/:v/:phoneId/whatsapp_business_profile', auth, (req, res) => {
  const { messaging_product: mp, profile_picture_handle: handle, ...rest } = req.body || {};
  void mp;
  profile = { ...profile, ...rest, ...(handle ? { profile_picture_url: `${env.publicUrl}/profile/${encodeURIComponent(handle)}.png` } : {}) };
  res.json({ success: true });
});
app.post('/:v/:id', auth, express.raw({ type: () => true, limit: '10mb' }), (req, res) => {
  if (!req.params.id.startsWith('upload:')) return graphError(res, 400, 100, 'Unsupported post request.');
  res.json({ h: `4::${Buffer.from(req.params.id).toString('base64')}:${req.body?.length || 0}` });
});
app.get('/:v/:mediaId', auth, (req, res) => {
  const m = media.get(req.params.mediaId);
  if (!m) return graphError(res, 404, 100, 'Unsupported get request. Object does not exist.');
  res.json({ messaging_product: 'whatsapp', id: req.params.mediaId, url: `${env.publicUrl}/media-bytes/${req.params.mediaId}`, mime_type: m.mime, sha256: m.sha256, file_size: m.bytes.length });
});

const server = app.listen(env.port, () => {
  log.info({ port: env.port, webhook: env.webhookUrl, simulator: env.simulator }, 'mock WhatsApp Cloud API listening');
  scheduleSim();
});
const stop = () => { clearTimeout(simTimer); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
