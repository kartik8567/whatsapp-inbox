# Parity checklist

The original system had three pages (`/wa/` dashboard, `/wa/chats.html` WhatsApp-style chats app,
`/wa/chats-classic.html` two-pane inbox), one Vercel function (`/api/wa?op=…`), the WhatsApp webhook function
(`/api/whatsapp`) and Apps Script code over Google Sheets (portal view/reply, inbox sender, campaign senders,
journeys, templates, opt-outs, business profile).

This file lists every screen and feature of the original and where it lives now. A box is ticked once the
feature is ported **and** was checked against the running `docker compose` stack: by the browser walkthrough
(`npm run e2e`, 46 checks), by the API test suite (`npm test`), or by hand in Edge (desktop and a phone-sized
window, light and dark). Things a script cannot see (the notification beep, the installed app's badge, the
iPhone "Add to Home Screen" hint) were checked by reading the ported code against the original line by line.

Rule for the frontend: the original HTML, CSS and JavaScript were copied and changed only where needed
(API paths, brand values instead of hard-coded company data, per-user sign-in instead of one shared password,
copy that described the old backend's timing). Every such change is listed under "Deliberate changes" at the end.

## 1. Shared shell (`wa.js`, `wa.css`)

- [x] Sign-in gate replaces the page when signed out; error line; button shows "Signing in…"; field re-selected on error
- [x] "Portal isn't set up yet" message when the server has no users (was: no password set)
- [x] Top bar: brand dot + name, Dashboard / Chats tabs with current-page pill, "Updated h:mm" stamp, Refresh, Sign out
- [x] Data loader: tabs `inbox`, `inboxAll`, `log`, `leads`, `campaignsTab` as header-keyed row objects with `_row` and `_cells`
- [x] Polling: every 30 s (dashboard 60 s, chats 15 s), on tab focus, and on Refresh (`fresh=1` bypasses the cache)
- [x] "Couldn't refresh" stamp and error passed to the page; 401 sends the user back to the gate
- [x] Reply helper: 401 says "Your sign-in ran out … the reply wasn't saved"
- [x] `WA.campaigns(data)`: campaign list newest first, cold/lead-list campaign from the leads tab, names/bios from the campaigns tab with a fallback, hidden campaigns (`show = no`) still used for crediting, test numbers not counted, "(TEST)" campaigns skipped
- [x] Reply crediting rule: replied-to message id first, else the latest campaign sent to that number before the reply
- [x] Notifications bell: "Turn on notifications" / "Notifications on", pop-over with Send a test / Turn off on this device, iPhone "Add to Home Screen" hint, unsupported-browser and blocked-permission messages, closes on outside click
- [x] Device re-registers its subscription on every visit (heals a lost list)
- [x] Service-worker messages: `wa-new` refreshes, `wa-open` opens the chat from a tapped notification
- [x] Light and dark themes (prefers-color-scheme), same colours

## 2. Dashboard (`/wa/`)

- [x] Campaign picker: name, "Sent … · N people · M campaigns in all", bio; menu with every campaign; Arrow keys, Escape, outside click; current option marked
- [x] `#c=<campaign>` deep link and "Open this campaign's chats →" link
- [x] "Template … · from <business number>" line
- [x] Take-away sentence (delivered of sent, opened, held back by Meta's limit)
- [x] Six tiles: Sent, Delivered (% of sent), Read (% of delivered), Replied or tapped, Not delivered, Opted out
- [x] Funnel Sent → Delivered → Read → Replied with bar widths, fading opacity, % of sent, tooltips
- [x] "Why some didn't get it": Meta limit, blocked / not on WhatsApp, country restricted, Other (only when > 0), waiting
- [x] "Every campaign" table, click a name to select it and scroll up, current row highlighted
- [x] By lead segment (lead-list campaign) / By country (template campaigns) table with read % of sent
- [x] People table: stage chips with counts (All, Opened, Replied, Delivered not opened, Waiting, Not delivered), search by name/number/country/segment, "Showing X of Y people", status pills, Course/Segment columns only for the lead-list campaign
- [x] Status glossary (`<details>`)
- [x] Error line keeps the last good copy on screen
- [x] Opted-out count: lead-list "STOP" note, or a reply that starts with "stop"

## 3. Chats app (`/wa/chats.html`)

List pane
- [x] Header: title + "updated h:mm" / "connecting…" / "offline · retrying", bell, ⋮ menu (Refresh now, Mark all as read, Campaign dashboard, Classic chats page, Sign out)
- [x] Search: name, number (3+ digits), who they are, any message text
- [x] Filter chips (Chats, Unread, Needs reply, Window open, Everyone messaged), remembered on the device
- [x] Campaign select ("All campaigns" + every campaign with date)
- [x] Rows: coloured initials avatar, name, list time (time / Yesterday / weekday / date), preview with ticks or "📣 campaign", "Xh left" pill under 4 h, unread badge
- [x] 150 rows then "Show N more" (300 at a time); empty states for each filter
- [x] Unread count in the tab title and the installed app's badge
- [x] Unread tracking per device (`seen` + first-visit base), "Mark all as read"

Conversation pane
- [x] Header: back (phones), avatar, name, number · who they are; tap opens contact info
- [x] Lock notice, day separators (Today / Yesterday / weekday / date), bubbles grouped within 10 minutes
- [x] Ticks: clock (queued), one tick (sent), two ticks (delivered), blue (read), ⚠ (failed)
- [x] Campaign message bubble: "📣 Campaign message", campaign name, bio, "Not delivered: reason"
- [x] Quote of the campaign message they replied to
- [x] Media messages: label (📷 Photo, 🎥 Video, 🎤 Voice message, 📄 Document, Sticker, 📍 Location, 👤 Contact, reaction) + caption
- [x] WhatsApp formatting: *bold*, _italic_, ~strike~, ```mono```, links (DOM nodes, never innerHTML)
- [x] Reply-window bar: open with time left, "closing" style under 4 h, closed text (closed X ago / never wrote), composer disabled when closed
- [x] "✨ Use the suggested reply" chip
- [x] Emoji picker, quick replies saved on the device with {first}, add and delete
- [x] Enter sends on desktop, Shift+Enter new line, auto-growing box, per-chat drafts kept on the device
- [x] Optimistic send: clock tick at once, "Queued ✓" toast, failed bubble with Try again / Delete
- [x] Jump-to-newest button, keeps scroll position when not at the bottom
- [x] Beep on a new incoming message while the page is visible
- [x] Welcome screen with logo, number and privacy note

Contact info pane
- [x] Large avatar, name, number, Call / Copy no. (toast) / Own WhatsApp
- [x] Who they are, reply window, campaign messages they got (with status and time), message counts, link to the campaign dashboard

Layout and navigation
- [x] Three columns on desktop (list | chat | info), one pane at a time on phones, Back via browser history
- [x] `#n=<number>` opens a chat (also from a tapped notification)
- [x] Polls every 15 s, refreshes on focus, re-counts the window every minute

## 4. Classic chats (`/wa/chats-classic.html`)

- [x] "Replies go out from … <number>" line
- [x] Conversation list: search name/number, campaign filter with chat counts, badges Reply / Window closed / Answered, "↩ campaign" line, needs-reply first
- [x] Thread: name, number · who, "Replied to campaign: …", window pill (open / soon / closed), bubbles with campaign tag and "how we know"
- [x] Reply status line: Sent …, NOT SENT …, Sending…, Queued
- [x] "Use suggested reply", Ctrl+Enter to send, hint lines, disabled when the window has closed
- [x] `#n=` opens a chat, `#c=` pre-filters a campaign, Back on phones

## 5. PWA and notifications

- [x] Web app manifest (name, icons, theme colour, start URL `/wa/chats.html`, scope `/wa/`)
- [x] Service worker: shows a notification per push (title "Name · +number", body, tag per number, renotify, icon, badge, vibrate), tells open pages to refresh, click focuses an open chats page or opens a new one
- [x] Server: VAPID key pair made on first use and stored; subscribe (validated, de-duplicated, at most 40 devices), unsubscribe, test to one device, gone devices (404/410) dropped
- [x] A push to every subscribed device for every incoming message (body cut at 160 characters)

## 6. Backend: API and webhook (`api/wa.js`, `api/whatsapp.js`, `lib/*`)

- [x] `status` / `login` / `logout` with an HttpOnly cookie (now per-user sessions, see changes)
- [x] Login rate limit (8 tries / 10 min), same-origin check on writes, rate limits on data (60/min), reply (20/min), push (30/min)
- [x] View endpoint with a short server cache and `fresh=1`
- [x] Reply endpoint: number needs 7+ digits, text 1–4000 characters, "No message from that number", "The 24-hour reply window has closed"
- [x] Reply attaches to the latest incoming row when it has no reply yet, else a new reply-only row (same shape in the view)
- [x] Webhook GET verification (`hub.mode=subscribe`, `hub.verify_token`, echo `hub.challenge`, else 403)
- [x] Webhook POST: `X-Hub-Signature-256` HMAC-SHA256 over the raw body, constant-time compare, 401 on mismatch; invalid JSON still answered 200
- [x] Answer Meta at once and do the work after (now: store + queue, worker processes)
- [x] Inbound parsing: text, template button, interactive button/list replies, media with caption or file name, location, contacts, reaction, unsupported; profile names; `context.id`
- [x] Status parsing: sent / delivered / read / failed with error code and title
- [x] Duplicate deliveries ignored (was an in-memory map for one hour, now database constraints)
- [x] Auto-reply bot: intents stop / remind / advisor / zoom(join) / hello / other, interactive replies (CTA URL with image header, reply buttons ≤ 3, titles ≤ 20 chars), event details from config
- [x] Auto-reply test lock (`WA_ALLOW` list) and dry run when no token is set
- [x] "Talk to an advisor" saves a lead request and notifies the team
- [x] Dry-run send logging when the WhatsApp API isn't configured

## 7. Backend: Apps Script logic

Inbox and tracking (`WaPortal.gs`, webhook script `saveWa_`, `waLogStatus_`, `waCampaignFor_`, mailer `waInboxSend`)
- [x] Every incoming message stored with name, who they are, campaign credit and how we know, replied-to id
- [x] Per-recipient tracking: sent → delivered → read → replied / failed, with delivered/read/failed times and reason
- [x] Failure reasons by code (131049 marketing limit, 131050 marketing off, 130497 country, 131026 blocked / not on WhatsApp)
- [x] Lead-list status derived from the tracking columns (the sheet's ARRAYFORMULA)
- [x] Reply or button tap written to the recipient; "Stop updates" tap marks Send? = no + STOP note
- [x] Queued replies sent by a background job with the status written back ("Sent …" / "NOT SENT: …"), window re-checked at send time
- [x] Campaigns sheet sync: every campaign gets an editable row (name, about, hide); "(TEST)" campaigns skipped
- [x] Suggested reply drafted for each incoming message (was a Claude draft in column F)

Campaign senders (`ColdLeadsWA.gs`, `Webinar20WA.gs`, `NurtureWA.gs`)
- [x] Template campaign to an audience with body variables (first name) and an image header
- [x] Lead-list import (name, number, course, segment, notes) for the lead-list dashboard view
- [x] Safety gate: dry run / preview until the campaign is explicitly started; test send to one number first
- [x] Skips: opted out (said STOP), team/test numbers, bad numbers, marketing to +1 numbers, restricted prefixes
- [x] Each person gets each campaign message at most once
- [x] Send windows (not before / not after) and a stop switch
- [x] Resend to people Meta held back (131049) for a campaign (`coldRetrySend`)

Journeys (`WaJourney.gs`)
- [x] Event-triggered template queue with due time and de-duplication key
- [x] Modes off / test (everything to one test number) / live, switching starts from now (no backlog)
- [x] Quiet hours (9:30–21:00 local) except transactional templates; 1 marketing message per person per 20 h
- [x] Never to opted-out or team numbers; marketing never to +1 numbers; restricted prefixes skipped
- [x] Waits for template approval; expires after the template's max age; at most N sends per tick
- [x] Journey log with queued / sent / skipped / failed / expired and the reason

Templates (`WaJourneyTemplates.gs`, `NurtureWA.gs` create/status)
- [x] List templates and their review status from the WhatsApp Business Account (cached)
- [x] Submit a template (header media uploaded for a handle first), skip names that already exist
- [x] Preview (read-only) and status check

Opt-outs (`StopRequests.gs`)
- [x] Opt-out phrase detection (STOP, unsubscribe, opt out, stop reminders/updates/messages, don't send, remove me)
- [x] Contact marked opted out; every queued campaign and journey send for them cancelled; excluded from future sends
- [x] Stop log: number, name, their message, when, what was turned off
- [x] Hourly sweep as a safety net

Business profile (`WaProfile.gs`)
- [x] Set the profile photo (upload session → handle → profile update) and read the profile

## Deliberate changes

| What | Why |
|---|---|
| One shared password → per-user accounts (email + password, agent/admin roles) | Real auth, several agents at once, audit of who replied. The gate gained an email field; nothing else in it changed. |
| `/api/wa?op=…` → REST paths under `/api/v1` | Proper resources; the frontend's fetch calls were re-pointed, nothing else. |
| Reply now goes out in seconds through a queue | Copy that said "within about 5 minutes" now says "in a few seconds". |
| Media files are downloaded to object storage | Media bubbles link to the stored file instead of "The file isn't saved here". |
| Live updates over Server-Sent Events | Pages still poll as before; an SSE event triggers the same refresh at once. |
| Hard-coded company name, number, people, campaigns, coupons, URLs | Read from `config/brand.json`; the demo brand is the fictional Brightpath Academy. |
| Inline scripts carry a CSP nonce | Needed for a strict Content-Security-Policy; the script bodies are unchanged. |
| Hard-coded time zone label | Comes from the brand config (`timezone`, `timezoneLabel`). |
| Auto-reply intents are configurable (`config/autoreply.json` → `intents`) | The original answered all six intents. The demo answers button taps and STOP only (`join`, `remind`, `advisor`, `stop`) so the simulated leads' free-text questions wait for an agent; add `hello` and `other` to get the original behaviour. |
| Dashboard outside-click handler checks that the picker exists | The original threw a console error on clicks while the sign-in gate was showing; no visible change. |
| Lead-list data comes with the view (`cold` block) instead of a second sheet read | Same numbers on screen; one request instead of two. |

## Not ported, and why

| Original | Why not | Replacement |
|---|---|---|
| Journey detectors that read the company's lead sheets, checkout sheet, enrolments sheet and CRM activity log | They are tied to one company's spreadsheets | `POST /api/v1/journeys/events`: any system posts an event (template, number, variables, due time, key) |
| Stop propagation into the company's other systems (lead database follow-ups, webinar email audiences) | Those systems are not part of this product | Opt-outs are stored here and sent as a `contact.opted_out` event to `NOTIFY_WEBHOOK_URL` |
| Webinar-specific copy, Zoom links, posters, coupon codes, salary lines | Company content | Auto-reply event details live in `config/autoreply.json` (fictional demo event) |
| Spreadsheet formula-injection guard on replies | There is no spreadsheet | Parameterised SQL |
| Vercel Blob storage for push devices and keys | Platform-specific | `push_subscriptions` table and `settings` row |
| Apps Script `LockService`, `CacheService`, `PropertiesService` | Platform-specific | Postgres transactions, `FOR UPDATE SKIP LOCKED`, `settings` table |
