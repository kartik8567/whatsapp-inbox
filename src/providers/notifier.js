// Team notifications for events other systems may care about (advisor requests, opt-outs).
// Default: a log line. With NOTIFY_WEBHOOK_URL: a JSON POST (Slack/Teams/Zapier-style incoming webhook).
export function createNotifier(env, log, { fetchImpl = fetch } = {}) {
  if (!env.NOTIFY_WEBHOOK_URL) {
    return { kind: 'log', async notify(type, data) { log.info({ event: type, ...data }, `notify: ${type}`); } };
  }
  return {
    kind: 'webhook',
    async notify(type, data) {
      try {
        const res = await fetchImpl(env.NOTIFY_WEBHOOK_URL, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type, at: new Date().toISOString(), data, text: `${type}: ${JSON.stringify(data)}` }),
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) log.warn({ status: res.status, type }, 'notify webhook answered non-2xx');
      } catch (err) { log.warn({ err: err.message, type }, 'notify webhook failed'); }
    },
  };
}
