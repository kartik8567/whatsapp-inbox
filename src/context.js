// Wires configuration, the database pool and the third-party providers into one context object that the
// HTTP layer, the worker and the scripts share. Tests pass overrides (memory providers, a test database).
import { loadEnv } from './config/env.js';
import { loadFiles } from './config/files.js';
import { createPool } from './db/pool.js';
import { createLogger } from './lib/logger.js';
import { createNotifier } from './providers/notifier.js';
import { createPushSender } from './providers/push.js';
import { createStorage } from './providers/storage.js';
import { createSuggester } from './providers/suggest.js';
import { createWhatsAppClient } from './providers/whatsapp.js';

export function buildContext(name, overrides = {}) {
  const env = overrides.env || loadEnv();
  const files = { ...loadFiles(), ...(overrides.files || {}) };
  const log = overrides.log || createLogger(env, name);
  const db = overrides.db || createPool(env, log, name);
  return {
    name, env, ...files, log, db,
    wa: overrides.wa || createWhatsAppClient(env, log),
    storage: overrides.storage || createStorage(env),
    push: overrides.push || createPushSender(env, log),
    suggester: overrides.suggester || createSuggester(env, files, log),
    notifier: overrides.notifier || createNotifier(env, log),
  };
}
