import { Router } from 'express';

export function healthRoutes(ctx, state) {
  const r = Router();
  // Liveness: the process is up and serving.
  r.get('/healthz', (req, res) => res.json({ ok: true }));
  // Readiness: can take traffic (database reachable, not shutting down).
  r.get('/readyz', async (req, res) => {
    if (state.shuttingDown) return res.status(503).json({ ok: false, reason: 'shutting down' });
    try {
      await ctx.db.query('SELECT 1');
      res.json({ ok: true });
    } catch (err) {
      req.log.warn({ err: err.message }, 'readiness check failed');
      res.status(503).json({ ok: false, reason: 'database unavailable' });
    }
  });
  return r;
}
