// Applies pending SQL migrations. `node scripts/migrate.js --seed-if-empty` also loads the demo data into an empty database.
import { buildContext } from '../src/context.js';
import { migrate } from '../src/db/migrate.js';
import { isEmpty, seed } from '../src/seed/seed.js';

const ctx = buildContext('migrate');
try {
  for (let i = 1; ; i++) {
    try { await ctx.db.query('SELECT 1'); break; }
    catch (err) {
      if (i >= 30) throw err;
      ctx.log.warn({ err: err.message }, 'database not ready yet');
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  const applied = await migrate(ctx.db, ctx.log);
  ctx.log.info({ applied }, applied.length ? 'migrations applied' : 'database is up to date');
  if (process.argv.includes('--seed-if-empty')) {
    if (await isEmpty(ctx.db)) await seed(ctx, { log: ctx.log });
    else ctx.log.info('database already has data; demo seed skipped');
  }
} catch (err) {
  ctx.log.fatal({ err: err.message }, 'migration failed');
  process.exitCode = 1;
} finally {
  await ctx.db.end();
}
