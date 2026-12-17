// Live updates. Domain code calls publish() inside its transaction; Postgres delivers the NOTIFY only on
// commit, to every app instance LISTENing on 'wa_events', which forwards it to browsers over SSE.
export const CHANNEL = 'wa_events';

export async function publish(db, type, data = {}) {
  await db.query('SELECT pg_notify($1, $2)', [CHANNEL, JSON.stringify({ type, ...data, at: Date.now() })]);
}
