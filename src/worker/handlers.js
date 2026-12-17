// queue name -> handler(ctx, payload). Every handler is safe to run twice for the same payload.
import { campaignsTick } from '../domain/campaigns.js';
import { processWebhookEvent } from '../domain/inbound.js';
import { recoverStale } from '../domain/jobs.js';
import { journeysTick } from '../domain/journeys.js';
import { downloadMedia } from '../domain/media.js';
import { optOut } from '../domain/optout.js';
import { notifyInbound } from '../domain/push.js';
import { sendQueuedMessage } from '../domain/sender.js';
import { suggestReply } from '../domain/suggestions.js';
import { syncTemplates } from '../domain/templates.js';
import { tx } from '../db/pool.js';
import { isOptOut } from '../lib/intents.js';

export const handlers = {
  'webhook.process': (ctx, p) => processWebhookEvent(ctx, p.eventId),
  'message.send': (ctx, p) => sendQueuedMessage(ctx, p.messageId),
  'media.download': (ctx, p) => downloadMedia(ctx, p.mediaId),
  'reply.suggest': (ctx, p) => suggestReply(ctx, p),
  'push.notify': (ctx, p) => notifyInbound(ctx, p.messageId),
  'campaigns.tick': (ctx) => campaignsTick(ctx),
  'journeys.tick': (ctx) => journeysTick(ctx),
  'templates.sync': (ctx) => syncTemplates(ctx),
  'optout.sweep': (ctx) => optOutSweep(ctx),
  'jobs.recover': (ctx) => recoverStale(ctx.db),
  cleanup: (ctx) => cleanup(ctx),
};

// Cron-style schedules (replace the Apps Script time triggers).
export const schedules = [
  { name: 'campaigns.tick', everyMs: 30_000 },
  { name: 'journeys.tick', everyMs: 60_000 },
  { name: 'templates.sync', everyMs: 10 * 60_000, runAtStart: true },
  { name: 'optout.sweep', everyMs: 60 * 60_000 },
  { name: 'jobs.recover', everyMs: 60_000 },
  { name: 'cleanup', everyMs: 6 * 60 * 60_000 },
];

/** Hourly safety net (StopRequests.gs): any recent opt-out phrase that wasn't acted on is acted on now. */
export async function optOutSweep(ctx) {
  const { rows } = await ctx.db.query(
    `SELECT m.id AS message_id, m.body, m.created_at AS at, c.wa_id FROM messages m JOIN contacts c ON c.id = m.contact_id
     WHERE m.direction = 'in' AND m.created_at > now() - interval '3 days' AND c.opted_out_at IS NULL
     ORDER BY m.created_at`);
  let stopped = 0;
  for (const r of rows) {
    if (!isOptOut(r.body)) continue;
    const done = await tx(ctx.db, async (db) => {
      const contact = (await db.query('SELECT * FROM contacts WHERE wa_id = $1 FOR UPDATE', [r.wa_id])).rows[0];
      return optOut(db, { contact, messageId: r.message_id, text: r.body, at: r.at, brandTz: ctx.brand.timezone });
    });
    if (done) stopped++;
  }
  return { stopped };
}

export async function cleanup(ctx) {
  const q = (sql) => ctx.db.query(sql).then((r) => r.rowCount);
  return {
    jobs: await q(`DELETE FROM jobs WHERE (status = 'done' AND finished_at < now() - interval '3 days') OR (status = 'dead' AND finished_at < now() - interval '30 days')`),
    sessions: await q('DELETE FROM sessions WHERE expires_at < now()'),
    rateLimits: await q(`DELETE FROM rate_limits WHERE reset_at < now() - interval '1 day'`),
    webhookEvents: await q(`DELETE FROM webhook_events WHERE processed_at < now() - interval '14 days'`),
    pairBuckets: await q(`DELETE FROM send_buckets WHERE key LIKE 'pair:%' AND updated_at < now() - interval '1 day'`),
  };
}
