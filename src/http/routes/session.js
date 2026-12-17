import { Router } from 'express';
import { z } from 'zod';
import { checkLogin, createSession, deleteSession, SESSION_COOKIE } from '../../domain/auth.js';
import { unauthorized } from '../../lib/errors.js';
import { rateLimit } from '../middleware/security.js';

const loginBody = z.object({ email: z.string().trim().email('Enter your email address.').max(200), password: z.string().min(1, 'Enter your password.').max(200) });

export function sessionRoutes(ctx) {
  const r = Router();
  const cookie = (value, maxAge) => [`${SESSION_COOKIE}=${value}`, 'Path=/', `Max-Age=${maxAge}`, 'HttpOnly', 'SameSite=Lax', ctx.env.cookieSecure ? 'Secure' : ''].filter(Boolean).join('; ');

  r.get('/session', async (req, res, next) => {
    try {
      res.setHeader('cache-control', 'no-store');
      const ready = (await ctx.db.query('SELECT EXISTS (SELECT 1 FROM users WHERE NOT disabled) AS ok')).rows[0].ok;
      res.json({ signedIn: !!req.user, ready, user: req.user ? { name: req.user.name, email: req.user.email, role: req.user.role } : null });
    } catch (err) { next(err); }
  });

  r.post('/session',
    rateLimit(ctx, 'login-ip', { limit: ctx.env.LOGIN_LIMIT_PER_IP, windowMs: 10 * 60_000, message: 'Too many tries. Wait 10 minutes.' }),
    rateLimit(ctx, 'login-email', { limit: ctx.env.LOGIN_LIMIT_PER_EMAIL, windowMs: 10 * 60_000, key: (req) => String(req.body?.email || '').trim().toLowerCase(), message: 'Too many tries. Wait 10 minutes.' }),
    async (req, res, next) => {
      try {
        const { email, password } = loginBody.parse(req.body || {});
        const user = await checkLogin(ctx.db, email, password);
        if (!user) throw unauthorized('Wrong email or password.');
        const token = await createSession(ctx.db, user.id, { ttlDays: ctx.env.SESSION_TTL_DAYS, ip: req.ip, userAgent: req.headers['user-agent'] });
        req.log.info({ user: user.id }, 'signed in');
        res.setHeader('set-cookie', cookie(token, ctx.env.SESSION_TTL_DAYS * 86_400));
        res.setHeader('cache-control', 'no-store');
        res.json({ ok: true, user: { name: user.name, email: user.email, role: user.role } });
      } catch (err) { next(err); }
    });

  r.delete('/session', async (req, res, next) => {
    try {
      if (req.sessionToken) await deleteSession(ctx.db, req.sessionToken);
      res.setHeader('set-cookie', cookie('', 0));
      res.json({ ok: true });
    } catch (err) { next(err); }
  });
  return r;
}
