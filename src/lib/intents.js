// What an incoming WhatsApp message means. Ported from the webhook bot (intentOf) and the hourly
// opt-out checker (StopRequests): the same phrases, the same order.

// Broad opt-out phrases: STOP, unsubscribe, opt out, "stop the reminders", "don't send", "remove me" ...
export const OPT_OUT_RE = /^\s*(stop|unsubscribe|opt[\s-]?out)\b|\b(stop|no more)\s+(the\s+|these\s+|your\s+)?(reminders?|updates?|messages?|msgs?|messaging|sending|texts?|spam|notifications?)\b|\b(don'?t|dont|do not)\s+(send|message|msg|text)\b|\bremove me\b/i;

export const isOptOut = (text) => OPT_OUT_RE.test(String(text || ''));

export function intentOf(text) {
  const t = String(text || '').toLowerCase().trim();
  if (!t) return 'other';
  if (/^(stop|stop updates|unsubscribe|opt ?out)\b/.test(t) || isOptOut(t)) return 'stop';
  if (/remind/.test(t)) return 'remind';
  if (/advisor|talk|call|human|counsel/.test(t)) return 'advisor';
  if (/zoom|link|join|yes|attend|register|seat|send me|be there|count me|i'?ll come/.test(t)) return 'join';
  if (/^(hi|hello|hey|hii+|namaste)\b/.test(t)) return 'hello';
  return 'other';
}

// Labels for messages that aren't plain text (shown in the chats and in notifications).
export const MEDIA_LABEL = {
  image: '📷 Photo', video: '🎥 Video', audio: '🎤 Voice message', document: '📄 Document', sticker: 'Sticker',
  location: '📍 Location', contacts: '👤 Contact', reaction: 'Reacted to a message', unsupported: 'Message (open WhatsApp to view)',
};
