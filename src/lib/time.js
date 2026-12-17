// Times shown in the portal are formatted in the brand's time zone, e.g. "16 Dec, 8:30 PM".
const fmtCache = new Map();
function parts(date, tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true, year: 'numeric' });
    fmtCache.set(tz, f);
  }
  return Object.fromEntries(f.formatToParts(date).map((p) => [p.type, p.value]));
}

export function shortStamp(date, tz) {
  if (!date) return '';
  const p = parts(new Date(date), tz);
  return `${p.day} ${p.month.slice(0, 3)}, ${p.hour}:${p.minute} ${String(p.dayPeriod || '').toUpperCase()}`;
}

/** Minutes east of UTC for the zone at the given moment (handles summer time). */
export function utcOffsetMinutes(tz, at = new Date()) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    .formatToParts(at).reduce((o, x) => ({ ...o, [x.type]: x.value }), {});
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60000);
}

/** Minutes after local midnight in the zone. */
export function localMinutes(tz, at = new Date()) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', hour: 'numeric', minute: 'numeric' })
    .formatToParts(at).reduce((o, x) => ({ ...o, [x.type]: x.value }), {});
  return (+p.hour % 24) * 60 + +p.minute;
}

export const hhmm = (s) => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
