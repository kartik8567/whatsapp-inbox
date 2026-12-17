# WhatsApp Inbox

A shared WhatsApp inbox and campaign dashboard for teams that sell or support over the
**WhatsApp Business Cloud API**: several agents answer leads from one business number, see who
received, opened and answered every template campaign, and never break WhatsApp's 24-hour rule.

It is the production rebuild of an internal tool that an online-course company used every day. The
screens are the same ones the team used (the HTML, CSS and JavaScript were carried over; see
[docs/PARITY.md](docs/PARITY.md)); everything behind them was rebuilt as a long-running Node.js service
with PostgreSQL, a job worker and object storage. The demo brand is the fictional **Brightpath Academy**,
and every contact, number and message in the demo is synthetic.

![Chats app](docs/screenshots/05-chat-open.png)

## Who it is for

Small teams (admissions, sales, support) whose leads arrive on WhatsApp: from ads, a website button or a
template campaign. Meta's own inbox is one person on one phone; this gives the whole team one inbox in the
browser (installable on phones), with campaign analytics next to the conversations.

## Features

**Chats** (`/wa/chats.html`): a WhatsApp-style app.
- Every conversation in one list: unread counts, "Needs reply", "Window open", search over names, numbers and
  messages, filter by campaign.
- Reply-window bar on every chat (time left, "closing" under 4 hours, composer locked once it has closed).
- Ticks that move by themselves: clock → sent → delivered → blue (read), ⚠ with the reason on failure.
- Suggested reply for each new message (rule-based; Claude if `ANTHROPIC_API_KEY` is set), quick replies
  with `{first}`, emoji picker, per-chat drafts, optimistic send with Try again.
- Campaign messages and the campaign a lead is answering are shown in the thread.
- Photos and documents are downloaded once and kept in S3, so they still open after WhatsApp's links expire.
- Live: a new message or status reaches every open browser in about a second (Server-Sent Events).
- Push notifications to phones and desktops (Web Push), installable as an app (PWA).

**Dashboard** (`/wa/`): per campaign, sent → delivered → read → replied, why messages did not arrive
(Meta's marketing limit, blocked / not on WhatsApp, country restricted), opt-outs, a breakdown by
country or lead segment, and a searchable table of every person and their stage.

**Classic chats** (`/wa/chats-classic.html`): the earlier two-pane inbox, kept because some of the team
preferred it.

**Behind the screens**
- Webhook with Meta's verification handshake and `X-Hub-Signature-256` checks on the raw body.
- Outbound queue with retries, exponential backoff, a per-number send rate and a per-person gap.
- The 24-hour customer-service window enforced when a reply is accepted and again when it is sent.
- Template campaigns: audience upload, preview of who would be skipped and why, test send to a team phone,
  send windows, stop switch, resend to people held back by Meta's marketing limit. Each person gets each
  campaign once.
- Journeys: other systems post events ("payment received", "application started") that become template
  messages, with quiet hours, one marketing message per person per 20 hours, and test/live modes.
- STOP / opt-out handling: detected in any phrasing, future campaign and journey sends are cancelled, the
  lead list is annotated, and an `contact.opted_out` event can go to Slack/Teams/Zapier.
- Auto-replies for button taps (remind me, talk to an advisor, send the link), advisor requests saved.
- Per-user accounts (agent / admin), the reply shows who sent it, several agents signed in at once.

## Screenshots

| | |
|---|---|
| ![Sign in](docs/screenshots/01-sign-in.png) | ![Dashboard](docs/screenshots/02-dashboard.png) |
| ![Chats](docs/screenshots/04-chats.png) | ![Contact info](docs/screenshots/06-contact-info.png) |
| ![Classic chats](docs/screenshots/07-chats-classic.png) | ![Phone, dark](docs/screenshots/09-mobile-dark-chat.png) |

The full dashboard page: [docs/screenshots/03-dashboard-full.png](docs/screenshots/03-dashboard-full.png).

## Run it

Requirements: Docker with Compose. One command:

```bash
docker compose up --build
```

Open <http://localhost:8203> and sign in:

| Account | Email | Password | Role |
|---|---|---|---|
| Agent | `sam@brightpath.example` | `brightpath-agent` | agent |
| Agent | `jordan@brightpath.example` | `brightpath-agent` | agent |
| Admin | `admin@brightpath.example` | `brightpath-admin` | admin |

These are demo accounts created by the seed on an empty database (`SEED_ADMIN_PASSWORD` and
`SEED_AGENT_PASSWORD` change them). The stack:

| Service | Port | What it is |
|---|---|---|
| `app` | 8203 | HTTP server: pages, API, webhook, live updates |
| `worker` | (none) | background jobs and schedules |
| `postgres` | 5643 | PostgreSQL 16 |
| `minio` | 9203 / 9204 (console) | S3-compatible storage for media |
| `mock-whatsapp` | 8213 | fake WhatsApp Cloud API that plays the leads |
| `migrate` | (none) | one-shot: migrations, then the demo seed if the database is empty |

The mock accepts sends, answers with real-looking message ids, sends signed `sent` / `delivered` / `read`
(or `failed`) webhooks back, writes a new inbound message every ~45 seconds (questions, button taps, photos,
documents, locations, the odd STOP) and sometimes answers what an agent sends. To trigger one yourself:

```bash
curl -X POST localhost:8213/__mock/inbound -H 'content-type: application/json' \
  -d '{"from":"447700900321","name":"Test Lead","text":"Hi, is there a weekend class?"}'
```

`docker compose down -v` removes everything, including the data.

### Without Docker

Node.js 24, a PostgreSQL 16 database and (optionally) S3/MinIO:

```bash
npm ci
cp .env.example .env       # then edit DATABASE_URL etc.
npm run seed               # migrations + demo data (or: npm run migrate)
npm start                  # app on :8203
npm run worker             # in a second terminal
npm run mock               # optional: the fake WhatsApp API on :8213
```

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    D[Dashboard /wa/]
    C[Chats app /wa/chats.html]
    SW[Service worker]
  end
  Meta[WhatsApp Cloud API<br/>or the mock] -- "webhooks (signed)" --> APP
  D & C -- "REST /api/v1 + cookie" --> APP[app: Express 5]
  APP -- "SSE /api/v1/events" --> C
  APP <--> PG[(PostgreSQL 16)]
  PG -- "LISTEN/NOTIFY" --> APP
  W[worker: job runner + schedules] <--> PG
  W -- "send, media, templates" --> Meta
  W -- "media files" --> S3[(S3 / MinIO)]
  APP -- "stream media" --> S3
  W -- "Web Push" --> SW
```

- **app** handles HTTP only: pages, the JSON API, the webhook (store and queue, nothing else) and the SSE
  stream. Stateless; run as many as you like behind a load balancer.
- **worker** claims jobs from a Postgres table with `FOR UPDATE SKIP LOCKED` (any number of workers share
  the queue safely), wakes on `NOTIFY`, and runs cron-style schedules (campaign and journey ticks, template
  sync, the hourly opt-out sweep, stale-job recovery, cleanup) that replace the old Apps Script triggers.
  A schedule slot is a job with a unique key, so two workers never run the same tick.
- **Live updates**: every write that changes what agents see calls `pg_notify('wa_events')` inside its
  transaction, so the event is delivered only if the change committed. Each app instance holds one `LISTEN`
  connection, coalesces events for 250 ms and pushes them to its browsers, which re-fetch the view.
- **Read model**: the pages were written against four spreadsheet tabs. `src/domain/portalView.js` builds the
  same grids from the normalized tables, cached until a statement-level trigger bumps a version sequence;
  the endpoint answers `304` when nothing changed.
- **Providers** behind interfaces: WhatsApp (`graph` / `dryrun` / `memory`), storage (`s3` / `memory`), push
  (`webpush` / log), reply suggestions (`rules` / Claude), team notifications (log / webhook). The real one is
  used when its settings are present; tests use the in-memory ones.

### Webhook sequence

```mermaid
sequenceDiagram
  participant Meta as WhatsApp Cloud API
  participant App as app
  participant DB as PostgreSQL
  participant W as worker
  participant B as Browsers
  Meta->>App: POST /webhooks/whatsapp (raw body + X-Hub-Signature-256)
  App->>App: HMAC-SHA256 over raw bytes, timing-safe compare (401 if wrong)
  App->>DB: one statement: INSERT webhook_events (unique body hash) + INSERT job
  App-->>Meta: 200 (duplicate delivery: still 200, nothing queued)
  DB-->>W: NOTIFY jobs
  W->>DB: claim job (SKIP LOCKED)
  W->>DB: per message, one transaction: contact, conversation window,<br/>message (unique wamid), campaign credit, opt-out, auto-reply, follow-up jobs
  W->>DB: per status: status event (unique wamid+status), forward-only update
  DB-->>App: NOTIFY wa_events (on commit)
  App-->>B: SSE "change" -> page refreshes
  W->>Meta: auto-reply / queued sends (rate-limited, retried)
  W->>Meta: GET media -> download -> S3
```

## Data model

```mermaid
erDiagram
  users ||--o{ sessions : has
  users ||--o{ messages : "sent_by"
  contacts ||--|| conversations : has
  contacts ||--o{ messages : has
  conversations ||--o{ messages : contains
  campaigns ||--o{ campaign_recipients : targets
  contacts ||--o{ campaign_recipients : "is"
  campaigns ||--o{ messages : "sent / credited"
  messages }o--o| media : attaches
  messages ||--o{ message_status_events : "by wamid"
  contacts ||--o| opt_out_events : logs
  contacts ||--o{ lead_requests : asks
  journey_messages }o--o| messages : becomes
```

| Table | Notes |
|---|---|
| `contacts` | `wa_id` unique (digits only), names, "who they are", `opted_out_at` |
| `conversations` | one per contact; `last_inbound_at` drives the 24-hour window; suggested reply |
| `messages` | in and out; `wamid` UNIQUE (webhook retries are harmless), `idempotency_key` UNIQUE (client retries), status `queued → sending → sent → delivered → read` or `failed` with code |
| `message_status_events` | every callback once, `UNIQUE (wamid, status)` |
| `templates` | synced from the WhatsApp Business Account, with review status |
| `campaigns`, `campaign_recipients` | `UNIQUE (campaign_id, contact_id)`: each person gets each campaign once |
| `journey_messages` | event-driven sends, `UNIQUE (mode, dedupe_key)` |
| `webhook_events` | raw deliveries, unique body hash |
| `jobs` | the queue: status, attempts, `run_at`, `dedupe_key` unique, partial index on ready jobs |
| `send_buckets` | token bucket per phone number, last-send time per person |
| `media`, `push_subscriptions`, `opt_out_events`, `lead_requests`, `users`, `sessions`, `rate_limits`, `settings` | |

Schema: [migrations/001_init.sql](migrations/001_init.sql). Timestamps are `timestamptz(3)` so they round-trip
through JavaScript dates exactly (keyset pagination depends on it).

## The 24-hour window and template rules

WhatsApp lets a business send **free-form messages only within 24 hours of the customer's last message**.
Outside that window only **approved templates** may be sent.

- A reply is refused with `409 The 24-hour reply window has closed` when it is submitted outside the window,
  and `404 No message from that number in the Inbox` if the person never wrote.
- The worker checks again just before sending: a reply queued at 23h59m that reaches the front of the queue
  after the window closed is marked failed (code 131047) instead of being sent and rejected by Meta.
- The chats app shows the time left, warns under 4 hours, and locks the composer when the window is closed.
- Templates can be sent any time (campaigns, journeys, `POST /api/v1/conversations/:waId/templates`), but:
  only `APPROVED` templates; marketing templates never to people who opted out, never to country codes in
  `marketingBlockedPrefixes` (US/Canada by default: Meta does not deliver marketing templates there), never
  to `restrictedPrefixes`; journeys respect quiet hours (except templates listed as any-time) and send at most
  one marketing message per person per 20 hours.
- Meta's per-person marketing limit (131049) is shown separately on the dashboard, and an admin can resend to
  exactly those people later (`POST /api/v1/campaigns/:id/retry-limited`).

## Why not serverless + Sheets

The first version ran on Vercel functions and Google Apps Script over a Google Sheet. It worked for one team,
and it hit these limits:

| Problem | Serverless + Sheets | This version |
|---|---|---|
| Webhook work after the response | `waitUntil` with a time limit; long work could be cut off | store + queue in one statement, a worker does the rest with retries |
| Duplicate webhooks | an in-memory map per function instance (lost on cold start) | unique constraints on `wamid` and `(wamid, status)` |
| Concurrency | Apps Script `LockService` around a whole sheet | row-level transactions, `SKIP LOCKED` job claiming |
| Sending | a time trigger every 5 minutes read the sheet | a queue: replies go out in about a second, with backoff and rate limits |
| Scale | 6-minute script runtime, sheet row limits, API quotas | Postgres with indexes; app and worker scale horizontally |
| Live updates | polling every 15–60 s | LISTEN/NOTIFY + Server-Sent Events |
| Auth | one shared password | per-user accounts, roles, sessions, rate limits |
| Media | not stored (WhatsApp links expire) | downloaded to S3 |
| Testing | manual | 59 automated tests against a real database, CI |

## Configuration and branding

Environment variables are validated at startup with zod; a bad value stops the process with a clear message.
See [.env.example](.env.example). The ones that matter most:

| Variable | Purpose |
|---|---|
| `DATABASE_URL`, `DATABASE_POOL_MAX` | PostgreSQL connection and pool size |
| `APP_ORIGIN`, `EXTRA_ORIGINS` | allowed origins for state-changing requests (CSRF check) |
| `WA_TOKEN`, `WA_PHONE_NUMBER_ID`, `WA_BUSINESS_ACCOUNT_ID`, `WA_APP_ID` | Cloud API access; without a token sends are dry-run (logged) |
| `WA_APP_SECRET`, `WA_VERIFY_TOKEN` | webhook signature secret and verification token (required in production) |
| `WA_API_BASE_URL` | `https://graph.facebook.com` (or the mock) |
| `STORAGE_PROVIDER`, `S3_*` | media storage |
| `SEND_RATE_PER_SECOND`, `PAIR_MIN_INTERVAL_MS` | outbound rate limits |
| `INTEGRATION_API_KEY` | bearer key for other systems posting journey events / templates |
| `PUSH_ENABLED`, `ANTHROPIC_API_KEY`, `NOTIFY_WEBHOOK_URL` | optional integrations |

**Brand** lives in one file, [config/brand.json](config/brand.json): names, WhatsApp number, website,
time zone and its label, colours (light and dark), logo and icons, test numbers, quick replies. Pages get it
three ways: tokens in the HTML filled at startup, `window.BRAND` from `/wa/brand.js`, and colour variables
from `/wa/brand.css`. Replace `public/brand/logo.svg` and run `npm run icons` to regenerate the PNG icons.
[config/messaging.json](config/messaging.json) holds the sending rules (window length, blocked prefixes,
team numbers, quiet hours, failure-reason texts) and [config/autoreply.json](config/autoreply.json) the
auto-reply content and which intents get one.

## Connecting a real WhatsApp number

1. In Meta for Developers, create an app with the **WhatsApp** product and add (or migrate) your number.
   Note the **phone number ID**, **WhatsApp Business Account ID** and **app ID**; make a **system-user token**
   with `whatsapp_business_messaging` and `whatsapp_business_management`; copy the **app secret**.
2. Deploy the app on HTTPS. Set `WA_TOKEN`, `WA_PHONE_NUMBER_ID`, `WA_BUSINESS_ACCOUNT_ID`, `WA_APP_ID`,
   `WA_APP_SECRET`, a long random `WA_VERIFY_TOKEN`, and remove `WA_API_BASE_URL` (defaults to Graph).
3. In the app's WhatsApp → Configuration, set the callback URL to `https://<your-host>/webhooks/whatsapp`
   and the verify token to `WA_VERIFY_TOKEN`; subscribe to the `messages` field.
4. Templates are synced every 10 minutes (or `npm run cli -- templates-sync`).
5. Keep `AUTOREPLY_ALLOW=<your phone>` while testing: only that number gets auto-replies. Remove it to go live.
6. Create real accounts: `PASSWORD='…' npm run cli -- create-user you@company.com "Your Name" admin`, and
   do not run the demo seed against a production database.

## API reference

All endpoints are under `/api/v1`, JSON in and out, signed in with the session cookie unless noted.
Writes need a same-origin request (`Origin` / `Sec-Fetch-Site`). Errors: `{ "error": "message", "code": "…" }`.
Lists use keyset pagination: `?limit=50&cursor=<nextCursor>`.

| Method and path | Who | What |
|---|---|---|
| `GET /session` · `POST /session` · `DELETE /session` | anyone | sign-in state, sign in `{email, password}` (rate-limited), sign out |
| `GET /portal/view[?fresh=1]` | agent | the dashboard / chats read model (ETag, 304) |
| `GET /events` | agent | Server-Sent Events: `change` with the numbers that changed |
| `GET /conversations?q=&limit=&cursor=` | agent | conversations, newest first, with window state |
| `GET /conversations/:waId/messages` | agent | a thread, newest first |
| `POST /conversations/:waId/replies` `{text}` | agent | free-form reply (202 queued; `Idempotency-Key` header supported) |
| `POST /conversations/:waId/templates` `{template, vars, mediaUrl, buttons}` | agent or API key | one approved template, any time |
| `GET /media/:id` | agent | stream a stored photo / document |
| `GET /push/key` · `POST|DELETE /push/subscriptions` · `POST /push/test` | agent | Web Push |
| `GET /contacts` · `PATCH /contacts/:waId` | agent | contacts, edit name / "who they are" |
| `GET /campaigns` · `GET /campaigns/:id` · `GET /campaigns/:id/recipients` | agent | campaigns with delivery counts, recipients |
| `POST /campaigns` · `PATCH /campaigns/:id` · `POST /campaigns/:id/recipients` | admin | create with audience, rename / hide / send window, add people |
| `POST /campaigns/:id/preview` · `/test` · `/start` · `/stop` · `/retry-limited` | admin | the campaign workflow |
| `GET /templates` · `POST /templates/sync` · `POST /templates` | agent / admin | list, sync from Meta, submit for review |
| `GET /journeys` · `PUT /journeys/settings` `{mode, testTo}` | admin | journey log, off / test / live |
| `POST /journeys/events` · `POST /journeys/cancel` | admin or API key | queue / cancel an event-driven message |
| `GET /opt-outs` · `GET /lead-requests` | agent | stop log, advisor requests |
| `GET /business-profile` · `PUT /business-profile/photo` (image body) | admin | WhatsApp business profile |
| `GET /users` · `POST /users` · `PATCH /users/:id` | admin | team accounts (disable signs them out everywhere) |
| `GET /jobs/stats` | admin | queue depth by queue and status |

Outside `/api/v1`: `GET|POST /webhooks/whatsapp` (Meta), `GET /healthz` (liveness), `GET /readyz`
(database reachable and not shutting down). Admin tasks are also available from the command line:
`npm run cli` lists them.

## Testing

```bash
docker compose up -d postgres          # or point TEST_DATABASE_URL at any PostgreSQL 16
npm test                               # 59 tests, node:test + Supertest, real PostgreSQL
npm run lint
npm run e2e                            # browser walkthrough of the running stack (installed Edge/Chrome)
```

The tests reset a separate database (`wainbox_test`) per file and use in-memory WhatsApp, storage and push
providers. They cover the webhook (handshake, signatures, duplicate deliveries, out-of-order statuses, media
to storage), auth (cookies, several agents at once, CSRF, rate limiting, disabled users, roles), replies (the
window at submit and send time, idempotency, retries, permanent errors, no double send after a crash), the
queue (SKIP LOCKED with two pools, backoff, deferral, dead jobs, stale-lock recovery, token bucket),
campaigns (preview skip reasons, once per person, retry-limited, stop), opt-outs, journeys (modes, quiet hours,
20-hour gap, skips, expiry), the read model (shape, 304s) and the pages (brand tokens, CSP nonces). CI runs lint
and tests against a PostgreSQL service on every push ([.github/workflows/ci.yml](.github/workflows/ci.yml)).

## Load test

`npm run loadtest` fires unique, correctly signed webhook deliveries at `POST /webhooks/whatsapp` with
autocannon, then waits for the worker to drain the backlog.

Measured on 17 Dec 2026, from a container on the compose network, 20 connections for 30 s
(`CONNECTIONS=20 DURATION=30`). The machine was not idle: Docker Desktop's VM has 4 CPUs and 1.9 GB of RAM,
shared with about twenty containers from other projects, one of which used 1.6 CPUs throughout. Read these as
a floor, not a ceiling.

| Metric | Result |
|---|---|
| Requests answered | 1,141 in 30 s, **0 errors, 0 non-2xx, 0 timeouts** |
| Throughput | 38 req/s average |
| Latency (webhook acknowledged) | p50 314 ms · p90 936 ms · p99 3,026 ms · max 3,855 ms |
| Webhook deliveries stored during the run | 1,162 (all 1,141 load requests plus the mock's own status callbacks) |
| Worker backlog at the end | 825 jobs, drained in 58.9 s (about 14 messages/s on one worker) |

What the numbers show: the webhook never failed or timed out under load because it only does one indexed
insert before answering; the slow part is processing, which happens in the worker and can be scaled out by
running more worker containers (they share the queue through `SKIP LOCKED`). On an unshared machine the same
run is expected to be several times faster; rerun `npm run loadtest` on your own hardware for real numbers.

## Deploying to AWS

A written guide; nothing in the repo deploys automatically.

1. **Network**: a VPC with two public subnets (ALB) and two private subnets (tasks, database), NAT for
   outbound calls to Meta. Security groups: ALB → app on 8203; app and worker → RDS on 5432.
2. **Database**: RDS for PostgreSQL 16, Multi-AZ for production, automated backups, `rds.force_ssl=1`.
   Size the pool: `DATABASE_POOL_MAX` × (app tasks + worker tasks) must stay under `max_connections`
   (add RDS Proxy if you scale far).
3. **Storage**: an S3 bucket for media, Block Public Access on, SSE-S3 or KMS encryption, a lifecycle rule if
   you want old media to expire. Leave `S3_ENDPOINT` and the keys unset: the SDK uses the task role.
4. **Secrets**: AWS Secrets Manager for `DATABASE_URL`, `WA_TOKEN`, `WA_APP_SECRET`, `WA_VERIFY_TOKEN`,
   `INTEGRATION_API_KEY` (and optional keys), injected into the task definitions as `secrets`.
5. **Image**: build the Dockerfile and push to ECR (the image runs as the non-root `node` user and has a
   `HEALTHCHECK` on `/readyz`).
6. **ECS on Fargate**: two services from the same image.
   - `app`: command `node src/server.js`, port 8203, behind an **ALB** with an ACM certificate (HTTPS only),
     target-group health check `GET /readyz`, deregistration delay ~20 s (the app stops reporting ready on
     SIGTERM and drains), idle timeout above 60 s for the SSE stream. Env: `NODE_ENV=production`,
     `TRUST_PROXY=1`, `APP_ORIGIN=https://inbox.example.com`. Scale on CPU or request count.
   - `worker`: command `node src/worker/index.js`, no load balancer, `stopTimeout` 30 s (it finishes in-flight
     jobs). Scale on queue depth (`GET /api/v1/jobs/stats` or a CloudWatch metric from it).
   - Task roles: the worker needs `s3:PutObject`, the app `s3:GetObject` on the bucket.
   - Migrations: run `node scripts/migrate.js` as a one-off ECS task before each deploy (an advisory lock makes
     concurrent runs safe).
7. **Logs**: the `awslogs` driver to CloudWatch; logs are JSON (pino) with a request id per request.
8. **Meta**: point the webhook at `https://inbox.example.com/webhooks/whatsapp`.

## Roadmap

- Agent assignment and "who is typing" on a chat; internal notes.
- Outbound media (send a PDF or photo from the composer).
- Template builder screen for admins (the API exists).
- Metrics endpoint (Prometheus) for queue depth, send latency and webhook lag.
- Per-tenant brand and number (several businesses in one deployment).
- Retention policy for message bodies and media.

## Project layout

```
src/
  server.js, worker/        entry points (HTTP app, job worker)
  http/                     Express app, routes, middleware, SSE hub, page rendering
  domain/                   inbound processing, sending, campaigns, journeys, opt-outs, read model, auth
  providers/                WhatsApp, storage, push, suggestions, notifications (real + mock)
  mock/server.js            the fake WhatsApp Cloud API
  seed/                     synthetic demo data
public/wa/                  the original pages (dashboard, chats, classic, service worker, styles)
config/                     brand, messaging rules, auto-reply content
migrations/                 SQL migrations
scripts/                    migrate, seed, cli, load test, e2e, screenshots, icons
test/                       node:test suites
```

## License

MIT, see [LICENSE](LICENSE).
