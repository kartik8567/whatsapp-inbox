import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { findSession, SESSION_COOKIE } from '../../domain/auth.js';
import { forbidden, tooMany, unauthorized } from '../../lib/errors.js';

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i)] = decodeURIComponent(part.slice(i + 1));
  }
  return out;
}

/** Per-request CSP nonce for the pages' inline scripts. */
export function nonce(req, res, next) {
  res.locals.nonce = randomBytes(16).toString('base64');
  next();
}

/** Loads the signed-in user (if any) from the session cookie. */
export function loadSession(ctx) {
  return async (req, res, next) => {
    try {
      const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
      req.user = token ? await findSession(ctx.db, token) : null;
      req.sessionToken = req.user ? token : null;
      next();
    } catch (err) { next(err); }
  };
}

export const requireUser = (req, res, next) => (req.user ? next() : next(unauthorized()));
export const requireAdmin = (req, res, next) => (!req.user ? next(unauthorized()) : req.user.role === 'admin' ? next() : next(forbidden('Admins only')));

/** For server-to-server calls (journey events): `Authorization: Bearer <INTEGRATION_API_KEY>`, or an admin session. */
export function adminOrIntegration(ctx) {
  const want = ctx.env.INTEGRATION_API_KEY ? createHash('sha256').update(ctx.env.INTEGRATION_API_KEY).digest() : null;
  return (req, res, next) => {
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    if (m && want) {
      const got = createHash('sha256').update(m[1].trim()).digest();
      if (timingSafeEqual(got, want)) { req.integration = true; return next(); }
      return next(unauthorized('Invalid API key'));
    }
    return requireAdmin(req, res, next);
  };
}

/**
 * CSRF defence for state-changing requests: the session cookie is SameSite=Lax, and browsers must show an
 * allowed Origin (or Sec-Fetch-Site same-origin). Requests without either header are non-browser clients.
 */
export function sameOrigin(ctx) {
  return (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.headers.origin;
    if (origin && origin !== 'null') {
      const own = `${req.protocol}://${req.headers.host}`;
      if (origin === own || ctx.env.allowedOrigins.includes(origin)) return next();
      return next(forbidden('Wrong origin'));
    }
    if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) return next(forbidden('Wrong origin'));
    if (origin === 'null') return next(forbidden('Wrong origin'));
    return next();
  };
}

/** Fixed-window rate limit stored in Postgres, so it holds across every app instance. */
export function rateLimit(ctx, name, { limit, windowMs, key = (req) => req.ip, message = 'Too many requests, wait a minute.' }) {
  return async (req, res, next) => {
    try {
      const { rows } = await ctx.db.query(
        `INSERT INTO rate_limits (key, count, reset_at) VALUES ($1, 1, now() + ($2 || ' milliseconds')::interval)
         ON CONFLICT (key) DO UPDATE SET
           count = CASE WHEN rate_limits.reset_at <= now() THEN 1 ELSE rate_limits.count + 1 END,
           reset_at = CASE WHEN rate_limits.reset_at <= now() THEN now() + ($2 || ' milliseconds')::interval ELSE rate_limits.reset_at END
         RETURNING count, reset_at`,
        [`${name}:${key(req)}`, String(windowMs)],
      );
      const { count, reset_at: resetAt } = rows[0];
      res.setHeader('RateLimit-Limit', String(limit));
      res.setHeader('RateLimit-Remaining', String(Math.max(0, limit - count)));
      if (count > limit) return next(tooMany(message, Math.ceil((new Date(resetAt).getTime() - Date.now()) / 1000)));
      next();
    } catch (err) { next(err); }
  };
}
