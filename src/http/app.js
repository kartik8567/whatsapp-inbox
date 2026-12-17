// The Express application: security headers, request logging with request ids, the webhook (raw body, before any
// JSON parser), the JSON API under /api/v1, the portal pages and static assets, then 404 and the error handler.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { ROOT } from '../config/files.js';
import { createPortalView } from '../domain/portalView.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { loadSession, nonce, sameOrigin } from './middleware/security.js';
import { pageRoutes } from './pages.js';
import { adminRoutes } from './routes/admin.js';
import { conversationRoutes } from './routes/conversations.js';
import { healthRoutes } from './routes/health.js';
import { portalRoutes } from './routes/portal.js';
import { pushRoutes } from './routes/push.js';
import { sessionRoutes } from './routes/session.js';
import { webhookRoutes } from './routes/webhook.js';

export function createApp(ctx, { sse, state = { shuttingDown: false }, view = createPortalView(ctx) } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', ctx.env.TRUST_PROXY === 'true' ? true : ctx.env.TRUST_PROXY === 'false' ? false : ctx.env.TRUST_PROXY);
  app.set('etag', false);

  app.use(pinoHttp({
    logger: ctx.log,
    genReqId: (req, res) => {
      const given = req.headers['x-request-id'];
      const id = typeof given === 'string' && /^[\w-]{6,80}$/.test(given) ? given : randomUUID();
      res.setHeader('x-request-id', id);
      return id;
    },
    autoLogging: { ignore: (req) => req.url === '/healthz' || req.url === '/readyz' || req.url === '/api/v1/events' },
    customLogLevel: (req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
    serializers: { req: (req) => ({ id: req.id, method: req.method, url: req.url }), res: (res) => ({ statusCode: res.statusCode }) },
  }));

  app.use(nonce);
  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", (req, res) => `'nonce-${res.locals.nonce}'`],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:', 'blob:'],
        mediaSrc: ["'self'", 'blob:'],
        connectSrc: ["'self'"],
        workerSrc: ["'self'"],
        manifestSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    hsts: ctx.env.cookieSecure ? undefined : false,
  }));

  app.use(healthRoutes(ctx, state));
  app.use(webhookRoutes(ctx)); // raw body: must come before any JSON parser

  const api = express.Router();
  api.use(sameOrigin(ctx), loadSession(ctx));
  api.use('/campaigns', express.json({ limit: '10mb' })); // audiences can be large
  api.use('/templates', express.json({ limit: '8mb' })); // header examples are base64 images
  api.use(express.json({ limit: '100kb' }));
  api.use(sessionRoutes(ctx));
  api.use(portalRoutes(ctx, { view, sse }));
  api.use(conversationRoutes(ctx));
  api.use(pushRoutes(ctx));
  api.use(adminRoutes(ctx));
  app.use('/api/v1', api);

  app.use(pageRoutes(ctx));
  app.use('/brand', express.static(join(ROOT, 'public', 'brand'), { maxAge: '1h', index: false }));
  app.use('/wa', express.static(join(ROOT, 'public', 'wa'), { maxAge: '5m', index: false }));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
