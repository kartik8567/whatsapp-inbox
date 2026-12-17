// HTTP server process. Validates config, checks the database, starts the SSE hub and serves the app.
// On SIGTERM it stops taking traffic (readyz goes 503), drains open requests and closes the pool.
import { buildContext } from './context.js';
import { createApp } from './http/app.js';
import { createSseHub } from './http/sse.js';

async function main() {
  let ctx;
  try { ctx = buildContext('app'); }
  catch (err) { console.error(err.message); process.exit(1); }
  const { env, log } = ctx;
  const state = { shuttingDown: false };
  const sse = createSseHub(ctx);
  await sse.start();
  const app = createApp(ctx, { sse, state });
  const server = app.listen(env.PORT, () => log.info({ port: env.PORT, wa: env.waProvider, storage: env.STORAGE_PROVIDER }, 'app listening'));
  server.keepAliveTimeout = 65_000; // longer than a typical load balancer idle timeout
  server.headersTimeout = 66_000;

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    state.shuttingDown = true;
    log.info({ signal }, 'shutting down');
    const force = setTimeout(() => { log.warn('grace period over, exiting'); process.exit(1); }, env.SHUTDOWN_GRACE_MS).unref();
    await sse.stop();
    server.close(async () => {
      await ctx.db.end().catch(() => {});
      clearTimeout(force);
      log.info('bye');
      process.exit(0);
    });
    server.closeIdleConnections?.();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (err) => log.error({ err }, 'unhandled rejection'));
}

main().catch((err) => { console.error(err); process.exit(1); });
