// Pulls messages and delivery statuses out of a WhatsApp Cloud API webhook payload.
import { MEDIA_LABEL } from '../lib/intents.js';
import { toWaId } from '../lib/phone.js';

const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'document', 'sticker']);
const toDate = (ts) => {
  const n = Number(ts);
  const d = Number.isFinite(n) && n > 0 ? new Date(n * 1000) : new Date();
  return d.getTime() > Date.now() + 60_000 ? new Date() : d;
};

export function parseWebhook(payload) {
  const messages = [];
  const statuses = [];
  for (const entry of payload?.entry || []) {
    for (const change of entry?.changes || []) {
      const v = change?.value || {};
      const names = Object.fromEntries((v.contacts || []).map((c) => [c.wa_id, c.profile?.name || '']));
      for (const m of v.messages || []) {
        const from = toWaId(m.from);
        if (!m.id || !from) continue;
        messages.push(normalizeMessage(m, from, names[m.from] || ''));
      }
      for (const s of v.statuses || []) {
        if (!s.id || !s.status) continue;
        const e = s.errors?.[0];
        statuses.push({
          wamid: s.id, to: s.recipient_id, status: String(s.status).toLowerCase(), at: toDate(s.timestamp),
          error: e ? { code: Number(e.code) || 0, title: String(e.error_data?.details || e.title || e.message || '').slice(0, 300) } : null,
        });
      }
    }
  }
  return { messages, statuses };
}

function normalizeMessage(m, from, name) {
  const base = { wamid: m.id, from, name, type: m.type, at: toDate(m.timestamp), context: m.context?.id || null };
  switch (m.type) {
    case 'text':
      return { ...base, kind: 'text', text: String(m.text?.body || ''), intentText: String(m.text?.body || '') };
    case 'button':
      return { ...base, kind: 'button', text: String(m.button?.text || m.button?.payload || ''), intentText: String(m.button?.payload || m.button?.text || '') };
    case 'interactive': {
      const r = m.interactive?.button_reply || m.interactive?.list_reply || {};
      return { ...base, kind: 'button', text: String(r.title || r.id || ''), intentText: String(r.id || r.title || '') };
    }
    case 'location': {
      const l = m.location || {};
      const where = [l.name, l.address].filter(Boolean).join(', ') || (l.latitude != null ? `${l.latitude}, ${l.longitude}` : '');
      return { ...base, kind: 'location', text: MEDIA_LABEL.location + (where ? `: ${where}` : ''), intentText: '' };
    }
    case 'contacts': {
      const who = (m.contacts || []).map((c) => c.name?.formatted_name).filter(Boolean).join(', ');
      return { ...base, kind: 'contacts', text: MEDIA_LABEL.contacts + (who ? `: ${who}` : ''), intentText: '' };
    }
    case 'reaction':
      return { ...base, kind: 'reaction', text: MEDIA_LABEL.reaction + (m.reaction?.emoji ? `: ${m.reaction.emoji}` : ''), intentText: '', context: m.reaction?.message_id || base.context };
    default:
      if (MEDIA_TYPES.has(m.type)) {
        const md = m[m.type] || {};
        const extra = md.caption ? `: ${md.caption}` : m.type === 'document' && md.filename ? `: ${md.filename}` : '';
        return {
          ...base, kind: 'media', text: MEDIA_LABEL[m.type] + extra, intentText: String(md.caption || ''),
          media: { id: String(md.id || ''), mime: md.mime_type || null, sha256: md.sha256 || null, filename: md.filename || null },
        };
      }
      return { ...base, kind: 'unsupported', text: MEDIA_LABEL.unsupported, intentText: '' };
  }
}
