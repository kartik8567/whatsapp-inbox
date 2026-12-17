// Worker process entry: background jobs and schedules. Run several for more throughput.
import { buildContext } from '../context.js';
import { handlers, schedules } from './handlers.js';
import { createRunner } from './runner.js';

const ctx = buildContext('worker');

async function main() {
  for (let i = 1; ; i++) {
    try { await ctx.storage.ensureBucket(); break; }
    catch (err) {
      if (i >= 30) throw err;
      ctx.log.warn({ err: err.message, attempt: i }, 'object storage not ready yet');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  const runner = createRunner(ctx, { handlers, schedules, concurrency: ctx.env.WORKER_CONCURRENCY });
  await runner.start();
  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    ctx.log.info({ signal }, 'worker shutting down: finishing in-flight jobs');
    await runner.stop(ctx.env.SHUTDOWN_GRACE_MS);
    await ctx.db.end();
    ctx.log.info('worker stopped');
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => { ctx.log.fatal({ err }, 'worker failed to start'); process.exit(1); });
