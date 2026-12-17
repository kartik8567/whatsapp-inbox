// Errors that carry an HTTP status and a message that is safe to show to the user.
export class HttpError extends Error {
  constructor(status, message, { code, details } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.expose = true;
  }
}
export const badRequest = (msg, details) => new HttpError(400, msg, { code: 'bad_request', details });
export const unauthorized = (msg = 'signin') => new HttpError(401, msg, { code: 'unauthorized' });
export const forbidden = (msg = 'Forbidden') => new HttpError(403, msg, { code: 'forbidden' });
export const notFound = (msg = 'Not found') => new HttpError(404, msg, { code: 'not_found' });
export const conflict = (msg, code = 'conflict') => new HttpError(409, msg, { code });
export const tooMany = (msg, retryAfter) => Object.assign(new HttpError(429, msg, { code: 'rate_limited' }), { retryAfter });

// Worker side: RetryableError -> try again with backoff; Defer -> try again later without counting an attempt.
export class RetryableError extends Error {}
export class Defer extends Error {
  constructor(ms, reason) { super(reason || 'deferred'); this.ms = ms; }
}
