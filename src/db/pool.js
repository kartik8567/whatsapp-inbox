import pg from 'pg';

// bigint ids and counts fit in a JS number for this app's scale; parse them as numbers, not strings.
pg.types.setTypeParser(20, (v) => Number(v));

export function createPool(env, log, appName) {
  const pool = new pg.Pool({
    connectionString: env.DATABASE_URL,
    max: env.DATABASE_POOL_MAX,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    application_name: appName,
    statement_timeout: 15_000,
  });
  pool.on('error', (err) => log.error({ err }, 'idle database client error'));
  return pool;
}

/** Runs fn(client) inside BEGIN/COMMIT; rolls back on any error. */
export async function tx(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
