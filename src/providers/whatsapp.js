// WhatsApp Cloud API client behind one interface, with three implementations:
//   graph  - the real Graph API (or the mock service, which speaks the same protocol)
//   dryrun - logs what would be sent and returns a fake message id (no token configured)
//   memory - in-process fake for tests
import { randomUUID } from 'node:crypto';

export class WhatsAppApiError extends Error {
  constructor(message, { status = 0, code = 0, title = '', retryable = false } = {}) {
    super(message);
    this.name = 'WhatsAppApiError';
    this.status = status;
    this.code = code;
    this.title = title || message;
    this.retryable = retryable;
  }
}

// Graph error codes worth retrying: throughput / pair-rate limits, transient platform errors.
const RETRYABLE_CODES = new Set([1, 2, 4, 17, 341, 80007, 130429, 131000, 131016, 131056, 133004]);
const MAX_MEDIA_BYTES = 64 * 1024 * 1024;

export function createWhatsAppClient(env, log, { fetchImpl = fetch } = {}) {
  if (env.waProvider === 'memory') return createMemoryClient();
  if (env.waProvider === 'dryrun') return createDryRunClient(log);
  return createGraphClient({
    baseUrl: env.WA_API_BASE_URL, version: env.WA_API_VERSION, token: env.WA_TOKEN, phoneNumberId: env.WA_PHONE_NUMBER_ID,
    wabaId: env.WA_BUSINESS_ACCOUNT_ID, appId: env.WA_APP_ID, fetchImpl,
  });
}

export function createGraphClient({ baseUrl, version, token, phoneNumberId, wabaId, appId, fetchImpl = fetch, timeoutMs = 10_000 }) {
  const root = `${baseUrl.replace(/\/$/, '')}/${version}`;
  const mediaHosts = [new URL(baseUrl).host, '.fbsbx.com', '.facebook.com', '.whatsapp.net', '.fbcdn.net'];

  async function call(method, path, { json, body, headers = {}, auth = 'Bearer' } = {}) {
    let res;
    try {
      res = await fetchImpl(path.startsWith('http') ? path : `${root}${path}`, {
        method,
        headers: { authorization: `${auth} ${token}`, ...(json ? { 'content-type': 'application/json' } : {}), ...headers },
        body: json ? JSON.stringify(json) : body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new WhatsAppApiError(`WhatsApp API unreachable: ${err.message}`, { retryable: true });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      const e = data.error || {};
      const code = Number(e.code) || 0;
      throw new WhatsAppApiError(e.message || `WhatsApp API answered ${res.status}`, {
        status: res.status, code, title: e.error_data?.details || e.message,
        retryable: res.status >= 500 || res.status === 429 || RETRYABLE_CODES.has(code),
      });
    }
    return data;
  }

  return {
    kind: 'graph',
    async sendMessage(payload) {
      const data = await call('POST', `/${phoneNumberId}/messages`, { json: { messaging_product: 'whatsapp', recipient_type: 'individual', ...payload } });
      const wamid = data.messages?.[0]?.id;
      if (!wamid) throw new WhatsAppApiError('WhatsApp API returned no message id', { retryable: false });
      return { wamid };
    },
    async listTemplates() {
      const out = [];
      let path = `/${wabaId}/message_templates?fields=name,status,category,language,components,id,rejected_reason&limit=100`;
      for (let page = 0; page < 20 && path; page++) {
        const data = await call('GET', path);
        out.push(...(data.data || []));
        const after = data.paging?.cursors?.after;
        path = data.paging?.next && after ? `/${wabaId}/message_templates?fields=name,status,category,language,components,id,rejected_reason&limit=100&after=${encodeURIComponent(after)}` : null;
      }
      return out;
    },
    createTemplate: (tpl) => call('POST', `/${wabaId}/message_templates`, { json: tpl }),
    getMedia: (mediaId) => call('GET', `/${encodeURIComponent(mediaId)}`),
    async downloadMedia(url) {
      const u = new URL(url);
      if (u.protocol !== 'https:' && u.host !== new URL(baseUrl).host) throw new WhatsAppApiError('refusing non-https media URL');
      if (!mediaHosts.some((h) => (h.startsWith('.') ? u.host.endsWith(h) : u.host === h))) throw new WhatsAppApiError(`refusing media host ${u.host}`);
      const res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) })
        .catch((err) => { throw new WhatsAppApiError(`media download failed: ${err.message}`, { retryable: true }); });
      if (!res.ok) throw new WhatsAppApiError(`media download answered ${res.status}`, { status: res.status, retryable: res.status >= 500 });
      const len = Number(res.headers.get('content-length') || 0);
      if (len > MAX_MEDIA_BYTES) throw new WhatsAppApiError('media file is too large');
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_MEDIA_BYTES) throw new WhatsAppApiError('media file is too large');
      return buf;
    },
    /** Resumable upload (used for template header examples and the profile photo) -> handle. */
    async uploadForHandle(bytes, type) {
      const sess = await call('POST', `/${appId}/uploads?file_length=${bytes.length}&file_type=${encodeURIComponent(type)}`);
      const up = await call('POST', `/${sess.id}`, { body: bytes, headers: { file_offset: '0', 'content-type': type }, auth: 'OAuth' });
      return up.h;
    },
    getBusinessProfile: () => call('GET', `/${phoneNumberId}/whatsapp_business_profile?fields=about,description,websites,vertical,email,profile_picture_url`),
    updateBusinessProfile: (fields) => call('POST', `/${phoneNumberId}/whatsapp_business_profile`, { json: { messaging_product: 'whatsapp', ...fields } }),
  };
}

export function createDryRunClient(log) {
  const note = (what, x) => log.info({ dryRun: true, ...x }, `WA DRY RUN: ${what}`);
  return {
    kind: 'dryrun',
    async sendMessage(payload) {
      note('send', { to: payload.to, type: payload.type });
      return { wamid: `wamid.DRYRUN.${randomUUID()}` };
    },
    listTemplates: async () => [],
    createTemplate: async (tpl) => { note('create template', { name: tpl.name }); return { id: 'dryrun', status: 'PENDING' }; },
    getMedia: async () => { throw new WhatsAppApiError('media is not available in dry-run mode'); },
    downloadMedia: async () => { throw new WhatsAppApiError('media is not available in dry-run mode'); },
    uploadForHandle: async () => 'dryrun-handle',
    getBusinessProfile: async () => ({ data: [{}] }),
    updateBusinessProfile: async () => ({ success: true }),
  };
}

export function createMemoryClient() {
  const sent = [];
  const templates = new Map();
  const media = new Map();
  let failures = [];
  const client = {
    kind: 'memory',
    sent, templates, media,
    /** Make the next sendMessage calls throw these errors (one per call). */
    failNext(...errs) { failures.push(...errs); },
    async sendMessage(payload) {
      const f = failures.shift();
      if (f) throw f;
      const wamid = `wamid.MEM${sent.length + 1}.${randomUUID().slice(0, 8)}`;
      sent.push({ ...payload, wamid });
      return { wamid };
    },
    listTemplates: async () => [...templates.values()],
    async createTemplate(tpl) { templates.set(tpl.name, { ...tpl, status: 'PENDING', id: String(templates.size + 1) }); return { id: String(templates.size), status: 'PENDING' }; },
    async getMedia(id) {
      const m = media.get(id);
      if (!m) throw new WhatsAppApiError('media not found', { status: 404, code: 100 });
      return { id, url: `https://memory.test/media/${id}`, mime_type: m.mime, sha256: m.sha256, file_size: m.bytes.length };
    },
    async downloadMedia(url) { return media.get(url.split('/').pop()).bytes; },
    uploadForHandle: async () => 'mem-handle',
    getBusinessProfile: async () => ({ data: [{ about: 'memory' }] }),
    updateBusinessProfile: async (f) => ({ success: true, f }),
  };
  return client;
}
