-- WhatsApp inbox: initial schema.
-- Conventions: bigint identity keys, timestamptz(3) everywhere, phone numbers stored as digits only (wa_id).

-- Bumped by statement triggers on the tables the portal view reads. The app compares last_value to know
-- whether its cached view is still current (cheap: no row lock, no table scan).
CREATE SEQUENCE data_version_seq;

CREATE FUNCTION bump_data_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM nextval('data_version_seq');
  RETURN NULL;
END $$;

-- ---------------------------------------------------------------- people who use the inbox
CREATE TABLE users (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email         text NOT NULL,
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  role          text NOT NULL DEFAULT 'agent' CHECK (role IN ('agent', 'admin')),
  password_hash text NOT NULL,
  disabled      boolean NOT NULL DEFAULT false,
  created_at    timestamptz(3) NOT NULL DEFAULT now(),
  last_login_at timestamptz(3)
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

CREATE TABLE sessions (
  token_hash   text PRIMARY KEY,                -- sha256 of the cookie value; the raw token is never stored
  user_id      bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at   timestamptz(3) NOT NULL DEFAULT now(),
  expires_at   timestamptz(3) NOT NULL,
  last_seen_at timestamptz(3) NOT NULL DEFAULT now(),
  ip           text,
  user_agent   text
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

-- Fixed-window counters shared by every app instance (login attempts, API rate limits).
CREATE TABLE rate_limits (
  key      text PRIMARY KEY,
  count    integer NOT NULL,
  reset_at timestamptz(3) NOT NULL
);

-- Small runtime settings that admins change without a deploy (journey mode, VAPID keys).
CREATE TABLE settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz(3) NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- contacts and conversations
CREATE TABLE contacts (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  wa_id           text NOT NULL UNIQUE CHECK (wa_id ~ '^[0-9]{7,16}$'),
  name            text,                         -- best known name (lead list, then WhatsApp profile)
  profile_name    text,                         -- WhatsApp profile name from the last webhook
  who             text,                         -- "who they are": lead-list line shown in the chat header
  opted_out_at    timestamptz(3),
  opt_out_message text,
  created_at      timestamptz(3) NOT NULL DEFAULT now(),
  updated_at      timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX contacts_opted_out_idx ON contacts (opted_out_at) WHERE opted_out_at IS NOT NULL;

CREATE TABLE conversations (
  id                       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contact_id               bigint NOT NULL UNIQUE REFERENCES contacts (id) ON DELETE CASCADE,
  last_inbound_at          timestamptz(3),         -- opens the 24-hour customer-service window
  last_message_at          timestamptz(3),
  suggested_reply          text,
  suggested_for_message_id bigint,
  created_at               timestamptz(3) NOT NULL DEFAULT now(),
  updated_at               timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX conversations_last_message_idx ON conversations (last_message_at DESC NULLS LAST);

-- ---------------------------------------------------------------- templates and campaigns
CREATE TABLE templates (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name            text NOT NULL CHECK (name ~ '^[a-z0-9_]+$' AND length(name) <= 512),
  language        text NOT NULL DEFAULT 'en',
  category        text NOT NULL CHECK (category IN ('MARKETING', 'UTILITY', 'AUTHENTICATION')),
  status          text NOT NULL DEFAULT 'PENDING',
  components      jsonb NOT NULL DEFAULT '[]',
  meta_id         text,
  rejected_reason text,
  synced_at       timestamptz(3),
  created_at      timestamptz(3) NOT NULL DEFAULT now(),
  updated_at      timestamptz(3) NOT NULL DEFAULT now(),
  UNIQUE (name, language)
);

CREATE TABLE campaigns (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  key               text NOT NULL UNIQUE CHECK (length(key) BETWEEN 1 AND 120),
  name              text,                       -- "name on dashboard" (editable)
  about             text,                       -- one-line description (editable)
  kind              text NOT NULL DEFAULT 'template' CHECK (kind IN ('template', 'lead_list', 'journey', 'direct')),
  template_name     text,
  template_language text NOT NULL DEFAULT 'en',
  header_media_url  text,
  body_vars         jsonb NOT NULL DEFAULT '["{first}"]',
  status            text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sending', 'done', 'stopped')),
  show              boolean NOT NULL DEFAULT true,
  not_before        timestamptz(3),                -- send window
  not_after         timestamptz(3),
  created_by        bigint REFERENCES users (id),
  created_at        timestamptz(3) NOT NULL DEFAULT now(),
  started_at        timestamptz(3),
  first_sent_at     timestamptz(3),
  updated_at        timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX campaigns_sending_idx ON campaigns (status) WHERE status = 'sending';

-- ---------------------------------------------------------------- media and messages
CREATE TABLE media (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  wa_media_id text NOT NULL UNIQUE,
  mime_type   text,
  sha256      text,
  file_size   bigint,
  filename    text,
  s3_key      text,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'stored', 'failed')),
  error       text,
  created_at  timestamptz(3) NOT NULL DEFAULT now(),
  stored_at   timestamptz(3)
);

CREATE TABLE messages (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id      bigint NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  contact_id           bigint NOT NULL REFERENCES contacts (id) ON DELETE CASCADE,
  direction            text NOT NULL CHECK (direction IN ('in', 'out')),
  source               text NOT NULL CHECK (source IN ('inbound', 'agent', 'auto_reply', 'campaign', 'journey', 'api')),
  kind                 text NOT NULL CHECK (kind IN ('text', 'template', 'interactive', 'button', 'media', 'location',
                                                     'contacts', 'reaction', 'unsupported')),
  body                 text NOT NULL DEFAULT '',
  wamid                text UNIQUE,             -- WhatsApp message id; UNIQUE makes webhook retries harmless
  context_wamid        text,                    -- the message of ours they replied to
  template_name        text,
  campaign_id          bigint REFERENCES campaigns (id),          -- outbound: the campaign it belongs to
  credited_campaign_id bigint REFERENCES campaigns (id),          -- inbound: the campaign it answers
  credit_how           text,
  media_id             bigint REFERENCES media (id),
  payload              jsonb,                   -- outbound request body (sent as-is by the worker)
  status               text NOT NULL CHECK (status IN ('received', 'queued', 'sending', 'sent', 'delivered', 'read', 'failed')),
  error_code           integer,
  error_title          text,
  sent_by_user_id      bigint REFERENCES users (id),
  idempotency_key      text UNIQUE,
  created_at           timestamptz(3) NOT NULL DEFAULT now(),        -- inbound: WhatsApp timestamp
  sent_at              timestamptz(3),
  delivered_at         timestamptz(3),
  read_at              timestamptz(3),
  failed_at            timestamptz(3),
  updated_at           timestamptz(3) NOT NULL DEFAULT now(),
  CHECK ((direction = 'in') = (source = 'inbound'))
);
CREATE INDEX messages_contact_time_idx ON messages (contact_id, created_at);
CREATE INDEX messages_campaign_idx ON messages (campaign_id) WHERE campaign_id IS NOT NULL;
CREATE INDEX messages_created_idx ON messages (created_at DESC);
CREATE INDEX messages_queued_idx ON messages (contact_id) WHERE status IN ('queued', 'sending');
CREATE INDEX messages_inbound_body_idx ON messages (created_at) WHERE direction = 'in';

-- Every status callback we were sent, once per (message, status): retries are absorbed by the key.
CREATE TABLE message_status_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  wamid       text NOT NULL,
  status      text NOT NULL,
  occurred_at timestamptz(3) NOT NULL,
  error_code  integer,
  error_title text,
  created_at  timestamptz(3) NOT NULL DEFAULT now(),
  UNIQUE (wamid, status)
);

CREATE TABLE campaign_recipients (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id     bigint NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  contact_id      bigint NOT NULL REFERENCES contacts (id),
  row_no          integer,
  name            text,
  segment         text,
  course_interest text,
  priority        text,
  city            text,
  notes           text,
  send            boolean NOT NULL DEFAULT true,
  skip_reason     text,
  message_id      bigint REFERENCES messages (id),
  reply_text      text,
  replied_at      timestamptz(3),
  created_at      timestamptz(3) NOT NULL DEFAULT now(),
  updated_at      timestamptz(3) NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, contact_id)              -- each person gets each campaign message at most once
);
CREATE INDEX campaign_recipients_todo_idx ON campaign_recipients (campaign_id) WHERE message_id IS NULL AND send;
CREATE INDEX campaign_recipients_contact_idx ON campaign_recipients (contact_id);

-- ---------------------------------------------------------------- webhook intake and the job queue
CREATE TABLE webhook_events (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  body_sha256  text NOT NULL UNIQUE,            -- the exact same delivery twice is stored once
  payload      jsonb NOT NULL,
  received_at  timestamptz(3) NOT NULL DEFAULT now(),
  processed_at timestamptz(3)
);

CREATE TABLE jobs (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  queue        text NOT NULL,
  payload      jsonb NOT NULL DEFAULT '{}',
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'dead')),
  run_at       timestamptz(3) NOT NULL DEFAULT now(),
  attempts     integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 6,
  last_error   text,
  dedupe_key   text UNIQUE,
  locked_by    text,
  locked_at    timestamptz(3),
  created_at   timestamptz(3) NOT NULL DEFAULT now(),
  finished_at  timestamptz(3)
);
CREATE INDEX jobs_ready_idx ON jobs (run_at, id) WHERE status = 'queued';
CREATE INDEX jobs_running_idx ON jobs (locked_at) WHERE status = 'running';
CREATE INDEX jobs_finished_idx ON jobs (finished_at) WHERE status IN ('done', 'dead');

-- Wake sleeping workers as soon as work is added.
CREATE FUNCTION notify_jobs() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('jobs', '');
  RETURN NULL;
END $$;
CREATE TRIGGER jobs_notify AFTER INSERT ON jobs FOR EACH STATEMENT EXECUTE FUNCTION notify_jobs();

-- Token buckets for the outbound send rate (per business number) shared by every worker.
CREATE TABLE send_buckets (
  key        text PRIMARY KEY,
  tokens     double precision NOT NULL,
  updated_at timestamptz(3) NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- notifications, journeys, opt-outs, leads
CREATE TABLE push_subscriptions (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id      bigint REFERENCES users (id) ON DELETE CASCADE,
  endpoint     text NOT NULL UNIQUE CHECK (endpoint ~ '^https://' AND length(endpoint) <= 1000),
  p256dh       text NOT NULL CHECK (length(p256dh) <= 200),
  auth         text NOT NULL CHECK (length(auth) <= 100),
  device       text NOT NULL DEFAULT 'Device',
  created_at   timestamptz(3) NOT NULL DEFAULT now(),
  last_seen_at timestamptz(3) NOT NULL DEFAULT now()
);

CREATE TABLE journey_messages (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  mode          text NOT NULL CHECK (mode IN ('test', 'live')),
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'skipped', 'failed', 'expired')),
  dedupe_key    text NOT NULL,
  template_name text NOT NULL,
  to_wa_id      text NOT NULL,
  name          text,
  vars          jsonb NOT NULL DEFAULT '[]',
  media_url     text,
  buttons       jsonb NOT NULL DEFAULT '[]',
  due_at        timestamptz(3) NOT NULL DEFAULT now(),
  detail        text NOT NULL DEFAULT '',
  message_id    bigint REFERENCES messages (id),
  sent_at       timestamptz(3),
  created_at    timestamptz(3) NOT NULL DEFAULT now(),
  updated_at    timestamptz(3) NOT NULL DEFAULT now(),
  UNIQUE (mode, dedupe_key)
);
CREATE INDEX journey_messages_due_idx ON journey_messages (due_at) WHERE status = 'queued';

CREATE TABLE opt_out_events (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contact_id bigint NOT NULL REFERENCES contacts (id) ON DELETE CASCADE,
  message_id bigint REFERENCES messages (id),
  their_text text NOT NULL,
  asked_at   timestamptz(3) NOT NULL,
  actions    text[] NOT NULL DEFAULT '{}',
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  UNIQUE (contact_id)                           -- logged the first time someone is stopped
);

CREATE TABLE lead_requests (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contact_id bigint NOT NULL REFERENCES contacts (id) ON DELETE CASCADE,
  message_id bigint UNIQUE REFERENCES messages (id),
  source     text NOT NULL,
  interest   text,
  notes      text,
  created_at timestamptz(3) NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- view-version triggers
CREATE TRIGGER contacts_version AFTER INSERT OR UPDATE OR DELETE ON contacts FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
CREATE TRIGGER conversations_version AFTER INSERT OR UPDATE OR DELETE ON conversations FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
CREATE TRIGGER messages_version AFTER INSERT OR UPDATE OR DELETE ON messages FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
CREATE TRIGGER campaigns_version AFTER INSERT OR UPDATE OR DELETE ON campaigns FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
CREATE TRIGGER recipients_version AFTER INSERT OR UPDATE OR DELETE ON campaign_recipients FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
CREATE TRIGGER media_version AFTER INSERT OR UPDATE OR DELETE ON media FOR EACH STATEMENT EXECUTE FUNCTION bump_data_version();
