// Browser push delivery. Real Web Push (VAPID) when PUSH_ENABLED=true, otherwise a logging mock that
// reports every device as reached, so the bell's "Send a test" works in a local demo.
import * as webpush from 'web-push';

export function createPushSender(env, log) {
  if (!env.PUSH_ENABLED) {
    return {
      kind: 'log',
      async send(sub, payload) { log.info({ endpoint: sub.endpoint.slice(0, 60), title: payload.title }, 'push (mock): would notify device'); return { ok: true }; },
    };
  }
  return {
    kind: 'webpush',
    async send(sub, payload, vapid) {
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(payload), {
          vapidDetails: vapid, TTL: 86_400, urgency: 'high', timeout: 8000,
        });
        return { ok: true };
      } catch (err) {
        const gone = err?.statusCode === 404 || err?.statusCode === 410;
        if (!gone) log.warn({ status: err?.statusCode, body: String(err?.body || err?.message).slice(0, 160) }, 'push failed');
        return { ok: false, gone };
      }
    },
  };
}

export const generateVapidKeys = () => webpush.generateVAPIDKeys();
