import pino from 'pino';

export function createLogger(env, name) {
  return pino({
    name,
    level: env.NODE_ENV === 'test' ? (process.env.LOG_LEVEL || 'silent') : env.LOG_LEVEL,
    base: { service: name },
    redact: { paths: ['req.headers.cookie', 'req.headers.authorization', 'password', '*.password', 'token'], remove: true },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}
