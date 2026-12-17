// Loads the synthetic demo data into an empty database (applying migrations first). A database that already has
// users or contacts is left alone: drop it for a fresh demo.
import { buildContext } from '../src/context.js';
import { migrate } from '../src/db/migrate.js';
import { isEmpty, seed } from '../src/seed/seed.js';

const ctx = buildContext('seed');
try {
  await migrate(ctx.db, ctx.log);
  if (!(await isEmpty(ctx.db))) {
    ctx.log.info('database already has data; nothing seeded (drop the database for a fresh demo)');
  } else {
    await seed(ctx, { log: ctx.log, withMedia: !process.argv.includes('--no-media') });
  }
} catch (err) {
  ctx.log.fatal({ err: err.message, stack: err.stack }, 'seed failed');
  process.exitCode = 1;
} finally {
  await ctx.db.end();
}
