// Phone numbers are stored as WhatsApp ids: digits only, with the country code, no "+".
export const digits = (v) => String(v ?? '').replace(/\D/g, '');

/** "+44 7700 900123" / "0044…" -> "447700900123", or "" when it can't be a WhatsApp number. */
export function toWaId(v) {
  let d = digits(v);
  if (d.startsWith('00')) d = d.slice(2);
  return /^[1-9]\d{6,15}$/.test(d) ? d : '';
}

export const startsWithAny = (waId, prefixes) => prefixes.some((p) => waId.startsWith(p));

/** First name for "Hi {first}": a word that looks like a name, else "there". */
export function firstName(name) {
  const w = String(name || '').trim().split(/\s+/)[0] || '';
  if (!/^[\p{L}][\p{L}.'-]{1,19}$/u.test(w)) return 'there';
  return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
}
