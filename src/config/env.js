// Environment configuration, validated once at startup. A bad value stops the process with a clear message
// instead of failing later in the middle of a request.
import { z } from 'zod';

const bool = (def) => z.enum(['true', 'false', '1', '0', '']).default(def).transform((v) => v === 'true' || v === '1');
const optional = z.string().trim().optional().transform((v) => (v ? v : undefined));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8203),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUST_PROXY: z.string().default('loopback'),

  DATABASE_URL: z.string().url(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),

  // Origins allowed to make state-changing requests (comma list). The app's own origin is always allowed.
  APP_ORIGIN: z.string().url().default('http://localhost:8203'),
  EXTRA_ORIGINS: z.string().default(''),
  COOKIE_SECURE: z.enum(['true', 'false', '']).optional(),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  // Sign-in attempts per 10 minutes. Per email stops password guessing; per IP is higher because offices share one.
  LOGIN_LIMIT_PER_EMAIL: z.coerce.number().int().min(1).default(8),
  LOGIN_LIMIT_PER_IP: z.coerce.number().int().min(1).default(30),

  // WhatsApp Cloud API. The base URL points at the mock service in docker compose.
  WA_API_BASE_URL: z.string().url().default('https://graph.facebook.com'),
  WA_API_VERSION: z.string().regex(/^v\d+\.\d+$/).default('v21.0'),
  WA_TOKEN: optional,
  WA_PHONE_NUMBER_ID: optional,
  WA_BUSINESS_ACCOUNT_ID: optional,
  WA_APP_ID: optional,
  WA_APP_SECRET: optional,
  WA_VERIFY_TOKEN: optional,
  WA_PROVIDER: z.enum(['graph', 'memory', 'dryrun']).optional(),

  // Object storage for media (MinIO locally, S3 in AWS).
  STORAGE_PROVIDER: z.enum(['s3', 'memory']).default('s3'),
  S3_BUCKET: z.string().default('wainbox-media'),
  S3_REGION: z.string().default('us-east-1'),
  S3_ENDPOINT: optional,
  S3_ACCESS_KEY_ID: optional,
  S3_SECRET_ACCESS_KEY: optional,
  S3_FORCE_PATH_STYLE: bool('false'),

  PUSH_ENABLED: bool('false'),
  ANTHROPIC_API_KEY: optional,
  SUGGEST_MODEL: z.string().default('claude-haiku-4-5'),
  NOTIFY_WEBHOOK_URL: z.string().url().optional().or(z.literal('').transform(() => undefined)),
  INTEGRATION_API_KEY: z.string().min(24).optional().or(z.literal('').transform(() => undefined)),

  AUTOREPLY_ENABLED: bool('true'),
  AUTOREPLY_ALLOW: z.string().default(''),

  SEND_RATE_PER_SECOND: z.coerce.number().positive().max(1000).default(20),
  PAIR_MIN_INTERVAL_MS: z.coerce.number().int().min(0).max(60000).default(1000),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(8),
  SHUTDOWN_GRACE_MS: z.coerce.number().int().min(0).max(120000).default(20000),
}).superRefine((env, ctx) => {
  if (env.NODE_ENV === 'production') {
    for (const k of ['WA_APP_SECRET', 'WA_VERIFY_TOKEN']) {
      if (!env[k]) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required in production` });
    }
  }
  if (env.WA_TOKEN && !env.WA_PHONE_NUMBER_ID) {
    ctx.addIssue({ code: 'custom', path: ['WA_PHONE_NUMBER_ID'], message: 'WA_PHONE_NUMBER_ID is required when WA_TOKEN is set' });
  }
  if (env.STORAGE_PROVIDER === 's3' && env.S3_ENDPOINT && !(env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY)) {
    ctx.addIssue({ code: 'custom', path: ['S3_ACCESS_KEY_ID'], message: 'S3 keys are required with a custom S3_ENDPOINT' });
  }
});

export function loadEnv(source = process.env) {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.') || '(env)'}: ${i.message}`);
    const err = new Error(`Invalid configuration:\n${lines.join('\n')}`);
    err.code = 'CONFIG';
    throw err;
  }
  const env = parsed.data;
  env.cookieSecure = env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : env.NODE_ENV === 'production';
  env.allowedOrigins = [env.APP_ORIGIN, ...env.EXTRA_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)]
    .map((o) => new URL(o).origin);
  env.waProvider = env.WA_PROVIDER || (env.WA_TOKEN && env.WA_PHONE_NUMBER_ID ? 'graph' : 'dryrun');
  env.autoreplyAllow = env.AUTOREPLY_ALLOW.split(',').map((s) => s.replace(/\D/g, '')).filter(Boolean);
  return env;
}
