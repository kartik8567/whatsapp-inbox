import { ZodError } from 'zod';
import { HttpError } from '../../lib/errors.js';

export const notFoundHandler = (req, res) => res.status(404).json({ error: 'Not found' });

// One place that turns errors into responses: user-facing messages for expected errors, a generic message
// plus a request id for everything else (the details stay in the logs).
// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  if (err instanceof ZodError) {
    return res.status(400).json({ error: err.issues[0]?.message || 'Invalid request', code: 'validation', details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
  }
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON', code: 'bad_json' });
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large', code: 'too_large' });
  if (err instanceof HttpError) {
    if (err.retryAfter) res.setHeader('Retry-After', String(err.retryAfter));
    return res.status(err.status).json({ error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) });
  }
  if (err?.name === 'WhatsAppApiError') {
    req.log?.warn({ err: err.message, code: err.code }, 'WhatsApp API call failed');
    return res.status(502).json({ error: `WhatsApp said: ${err.title || err.message}`, code: 'whatsapp_error', waCode: err.code ?? null });
  }
  req.log?.error({ err }, 'unhandled error');
  res.status(500).json({ error: 'Something went wrong. Try again in a moment.', requestId: req.id });
}
