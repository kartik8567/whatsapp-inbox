// WhatsApp portal: shared sign-in, top bar and data loading for /wa pages.
// The data comes from the API server (/api/v1/*); brand strings come from window.BRAND (/wa/brand.js).
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const el = (tag, props = {}, ...kids) => {
    const n = Object.assign(document.createElement(tag), props);
    for (const k of kids) n.append(k);
    return n;
  };

  // Grid (first row = headers) -> objects; rows whose key column is blank are skipped.
  function rows(grid, keyCol) {
    const g = Array.isArray(grid) ? grid : [];
    const head = (g[0] || []).map((h) => String(h));
    const out = g.slice(1)
      .filter((r) => r && String(r[keyCol] ?? "").trim() !== "")
      .map((r, i) => {
        const o = Object.fromEntries(head.map((h, j) => [h, r[j] == null ? "" : String(r[j])]));
        Object.defineProperty(o, "_row", { value: i + 2 });
        Object.defineProperty(o, "_cells", { value: r });
        return o;
      });
    out.columns = head;
    return out;
  }

  let refreshNow = () => {};

  function showGate(message) {
    document.body.replaceChildren();
    const err = el("p", { className: "err", textContent: message || "" });
    const email = el("input", { type: "email", autocomplete: "username", placeholder: "Email", required: true });
    email.setAttribute("aria-label", "Email");
    const input = el("input", { type: "password", autocomplete: "current-password", placeholder: "Password", required: true });
    input.setAttribute("aria-label", "Password");
    const btn = el("button", { type: "submit", textContent: "Sign in" });
    const form = el("form", {},
      el("h1", { textContent: BRAND.portalName }),
      el("p", { textContent: `Dashboard and Chats for the ${BRAND.whatsappNumber} number. Sign in with your team account.` }),
      email, input, btn, err);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      btn.disabled = true; btn.textContent = "Signing in…"; err.textContent = "";
      try {
        const r = await fetch("/api/v1/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: email.value, password: input.value }) });
        const b = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(b.error || "Sign-in failed.");
        location.reload();
      } catch (x) {
        err.textContent = x.message; btn.disabled = false; btn.textContent = "Sign in"; input.select();
      }
    });
    document.body.append(el("main", { className: "gate" }, form));
    email.focus();
  }

  function nav(current) {
    const tabs = el("nav", { className: "tabs" });
    tabs.setAttribute("aria-label", "Pages");
    for (const [href, label, key] of [["/wa/", "Dashboard", "dash"], ["/wa/chats.html", "Chats", "chats"]]) {
      const a = el("a", { href, textContent: label });
      if (key === current) a.setAttribute("aria-current", "page");
      tabs.append(a);
    }
    const fresh = el("span", { id: "fresh", textContent: "Loading…" });
    const refresh = el("button", { type: "button", className: "btn", id: "refresh", textContent: "Refresh" });
    const bellBtn = bell();
    const out = el("button", { type: "button", className: "btn", textContent: "Sign out" });
    out.addEventListener("click", async () => { await fetch("/api/v1/session", { method: "DELETE" }).catch(() => {}); location.reload(); });
    const bar = el("header", { className: "nav" },
      el("div", { className: "nav-in" },
        el("div", { className: "brand" }, el("i"), BRAND.portalName), tabs,
        el("div", { className: "navr" }, bellBtn, fresh, refresh, out)));
    document.body.prepend(bar);
    return { fresh, refresh };
  }

  async function load(fresh) {
    const r = await fetch("/api/v1/portal/view" + (fresh ? "?fresh=1" : ""), { cache: "no-store" });
    const b = await r.json().catch(() => ({}));
    if (r.status === 401) { showGate(); throw Object.assign(new Error("signin"), { quiet: true }); }
    if (!r.ok) throw new Error(b.error || "Couldn't load the data.");
    return { inbox: rows(b.tabs.inbox, 3), inboxAll: rows(b.tabs.inbox, 1), log: rows(b.tabs.log, 1), leads: rows(b.tabs.leads, 3),
      campaignsTab: rows(b.tabs.campaigns || [], 0), cold: b.cold || null, at: b.at };
  }

  async function reply(num, text) {
    // The Idempotency-Key makes a retried request (flaky network) save the reply once, not twice.
    const key = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
    const r = await fetch("/api/v1/conversations/" + encodeURIComponent(digits(num)) + "/replies", { method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify({ text }) });
    const b = await r.json().catch(() => ({}));
    if (r.status === 401) { showGate("Your sign-in ran out. Sign in again; the reply wasn't saved."); throw Object.assign(new Error("signin"), { quiet: true }); }
    if (!r.ok) throw new Error(b.error || "The reply wasn't saved.");
    return b;
  }

  /** Starts a page: checks sign-in, draws the bar, then calls render(data) now and every `every` ms. */
  async function start({ page, render, every = 30000 }) {
    const s = await fetch("/api/v1/session", { cache: "no-store" }).then((r) => r.json()).catch(() => ({}));
    if (!s.signedIn) { showGate(s.ready === false ? "No team accounts exist yet. An admin creates them with: npm run cli -- create-user" : ""); return; }
    const { fresh, refresh } = nav(page);
    let busy = false;
    const tick = async (force) => {
      if (busy) return;
      busy = true;
      try {
        const data = await load(force);
        render(data);
        fresh.textContent = "Updated " + new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      } catch (e) {
        if (!e.quiet) { fresh.textContent = "Couldn't refresh"; render(null, e.message); }
      } finally { busy = false; }
    };
    refresh.addEventListener("click", () => tick(true));
    refreshNow = () => tick(true);
    liveUpdates();
    listenToWorker();
    keepSubscribed();
    document.addEventListener("visibilitychange", () => { if (!document.hidden) tick(false); });
    setInterval(() => { if (!document.hidden) tick(false); }, every);
    await tick(false);
  }

  // ---- Campaigns: one list for the Dashboard and Chats ----
  // Every template send is in the campaign log (one row per message, column Campaign = its name) and shows up here
  // by itself. A lead-list campaign (data.cold) is read from the lead list, one row per person.
  // Names and one-line descriptions come from the campaigns table (the server adds a row for every new campaign by
  // itself; edit the name and about, or hide one, through the admin API). CATALOG is only the fallback.
  const CATALOG = BRAND.campaignCatalog || {};
  const OWNER = (BRAND.testNumbers || [])[0] || ""; // the owner's test phone: sent copies, never counted
  const digits = (v) => String(v || "").replace(/\D/g, "");

  /** -> { list: newest first [{key, name, bio, template, sentAt, ts, cold, rows, count}], creditOf(num, ts, wamid) -> {key, how} | null } */
  function campaigns(data) {
    const sends = [];
    const COLD = data.cold;
    const coldRows = !COLD ? [] : data.leads.filter((r) => String(r["#"]).trim() !== "TEST" && String(r["WA message id"] || "").startsWith("wamid"));
    if (COLD) for (const r of coldRows) sends.push({ key: COLD.key, num: digits(r["WhatsApp no."]), ts: COLD.ts, wamid: String(r["WA message id"]) });
    const groups = new Map();
    for (const r of data.log) {
      const key = String(r.Campaign || "").trim();
      if (!key || /\(TEST\)/i.test(key)) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
      sends.push({ key, num: digits(r["WhatsApp no."]), ts: Number(r.sent_ts) || 0, wamid: String(r["WA message id"] || "") });
    }
    const byWamid = new Map(sends.filter((s) => s.wamid).map((s) => [s.wamid, s.key]));
    const creditOf = (num, ts, wamid) => {
      const hit = byWamid.get(String(wamid || "").trim());
      if (hit) return { key: hit, how: "Replied to that message" };
      const n = digits(num), t = Number(ts) || 0;
      const prior = sends.filter((s) => s.num === n && (!t || s.ts <= t)).sort((a, b) => b.ts - a.ts)[0];
      return prior ? { key: prior.key, how: "Latest campaign they got before writing" } : null;
    };
    // Sheet tab "8 · Campaigns": A campaign, B name on dashboard, C about, D template, E first sent, F show (yes/no)
    const sheet = new Map();
    for (const r of data.campaignsTab || []) {
      const cells = r._cells || [];
      const key = String(cells[0] || "").trim();
      if (key) sheet.set(key, { name: String(cells[1] || "").trim(), bio: String(cells[2] || "").trim(), sent: String(cells[4] || "").trim(), show: String(cells[5] || "").trim().toLowerCase() });
    }
    const describe = (c) => {
      const info = CATALOG[c.template] || {}, own = sheet.get(c.key) || {};
      c.count = c.cold ? c.rows.length : new Set(c.rows.map((r) => digits(r["WhatsApp no."])).filter((n) => n !== OWNER)).size;
      c.name = own.name || info.name || c.key;
      c.bio = own.bio || info.bio || `WhatsApp template ${c.template || "(unknown)"} sent to ${c.count} people.`;
      if (own.sent) c.sentAt = own.sent;
      c.hidden = own.show === "no";
      return c;
    };
    const list = COLD ? [describe({ ...COLD, cold: true, rows: coldRows })] : [];
    for (const [key, rows] of groups) {
      const ts = Math.min(...rows.map((r) => Number(r.sent_ts) || Infinity));
      list.push(describe({ key, template: String(rows[0].Template || ""), sentAt: String(rows[0]["Sent at"] || ""), ts: isFinite(ts) ? ts : 0, cold: false, rows }));
    }
    list.sort((a, b) => b.ts - a.ts);
    // Hidden campaigns still count when crediting replies, so their chats aren't given to another campaign.
    return { list: list.filter((c) => !c.hidden), creditOf, OWNER };
  }

  // ---- Notifications: a pop-up for every new WhatsApp message, like WhatsApp itself ----
  const canPush = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const installed = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  const keyBytes = (b64) => {
    const s = atob((b64 + "=".repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  };
  function deviceName() {
    const ua = navigator.userAgent;
    const os = /android/i.test(ua) ? "Android" : isIOS ? "iPhone/iPad" : /windows/i.test(ua) ? "Windows" : /mac/i.test(ua) ? "Mac" : "Device";
    const br = /edg\//i.test(ua) ? "Edge" : /chrome|crios/i.test(ua) ? "Chrome" : /firefox|fxios/i.test(ua) ? "Firefox" : /safari/i.test(ua) ? "Safari" : "Browser";
    return os + " · " + br + (installed() ? " (app)" : "");
  }
  const PUSH = { "push-key": ["GET", "/api/v1/push/key"], "push-on": ["POST", "/api/v1/push/subscriptions"],
    "push-off": ["DELETE", "/api/v1/push/subscriptions"], "push-test": ["POST", "/api/v1/push/test"] };
  async function api(op, body) {
    const [method, path] = PUSH[op];
    const r = await fetch(path, body
      ? { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      : { cache: "no-store" });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(b.error || "Something went wrong. Try again.");
    return b;
  }
  const registration = () => navigator.serviceWorker.register("/wa/sw.js", { scope: "/wa/" });
  async function currentSub() {
    const reg = await navigator.serviceWorker.getRegistration("/wa/");
    return reg ? reg.pushManager.getSubscription() : null;
  }
  async function turnOn() {
    if (isIOS && !installed()) throw new Error("On iPhone, first add this page to your Home Screen: tap Share, then 'Add to Home Screen'. Open the " + BRAND.chatsName + " icon and turn notifications on there.");
    if (!canPush()) throw new Error("This browser can't show notifications. Use Chrome on Android or on a computer.");
    const perm = await Notification.requestPermission();
    if (perm !== "granted") throw new Error("Notifications are blocked for this site. Allow them in the browser's site settings (the icon next to the address), then try again.");
    const reg = await registration();
    await navigator.serviceWorker.ready;
    const { key } = await api("push-key");
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
    await api("push-on", { subscription: sub.toJSON(), device: deviceName() });
    await api("push-test", { endpoint: sub.endpoint });
  }
  async function turnOff() {
    const sub = await currentSub();
    if (sub) {
      await api("push-off", { endpoint: sub.endpoint }).catch(() => {});
      await sub.unsubscribe().catch(() => {});
    }
  }
  /** Bell button in the top bar: turn on, send a test, turn off. */
  function bell() {
    const wrap = el("div", { className: "bell" });
    const btn = el("button", { type: "button", className: "btn bell-btn", textContent: "🔔 Notifications" });
    const pop = el("div", { className: "bell-pop" });
    pop.hidden = true;
    wrap.append(btn, pop);
    const say = (kids) => { pop.replaceChildren(...kids); pop.hidden = false; };
    async function draw() {
      const sub = canPush() ? await currentSub().catch(() => null) : null;
      const on = !!sub && Notification.permission === "granted";
      btn.textContent = on ? "🔔 Notifications on" : "🔕 Turn on notifications";
      btn.classList.toggle("on", on);
      return on;
    }
    btn.addEventListener("click", async () => {
      if (!pop.hidden) { pop.hidden = true; return; }
      const on = await draw();
      if (!on) {
        btn.disabled = true;
        btn.textContent = "Turning on…";
        try {
          await turnOn();
          say([el("b", { textContent: "Notifications are on ✅" }), el("p", { textContent: "You'll get a pop-up for every new WhatsApp message, even with this page closed. A test one is on its way." })]);
        } catch (e) {
          say([el("b", { textContent: "Couldn't turn on notifications" }), el("p", { textContent: e.message })]);
        } finally { btn.disabled = false; draw(); }
        return;
      }
      const test = el("button", { type: "button", className: "btn", textContent: "Send a test" });
      const off = el("button", { type: "button", className: "btn", textContent: "Turn off on this device" });
      const note = el("p", { textContent: "This device gets a pop-up for every new WhatsApp message." });
      test.addEventListener("click", async () => {
        try {
          const sub = await currentSub();
          await api("push-test", { endpoint: sub && sub.endpoint });
          note.textContent = "Test sent. It should pop up in a few seconds.";
        } catch (e) { note.textContent = e.message; }
      });
      off.addEventListener("click", async () => { await turnOff(); pop.hidden = true; draw(); });
      say([el("b", { textContent: "Notifications are on" }), note, el("div", { className: "bell-acts" }, test, off)]);
    });
    document.addEventListener("click", (e) => { if (!wrap.contains(e.target)) pop.hidden = true; });
    draw();
    return wrap;
  }
  // A device that was already on re-registers with the server on each visit (cheap, and heals a lost list).
  async function keepSubscribed() {
    if (!canPush() || Notification.permission !== "granted") return;
    try {
      await registration();
      const sub = await currentSub();
      if (sub) await api("push-on", { subscription: sub.toJSON(), device: deviceName() });
    } catch (e) { /* leave it as it was */ }
  }
  // Live updates: the server pushes a "change" event (Server-Sent Events) whenever a message, reply or status
  // lands, and the page refreshes at once instead of waiting for its next poll. EventSource reconnects by itself.
  let live = null, liveTimer = 0;
  function liveUpdates() {
    if (live || !("EventSource" in window)) return;
    live = new EventSource("/api/v1/events");
    live.addEventListener("change", () => { clearTimeout(liveTimer); liveTimer = setTimeout(() => refreshNow(), 150); });
  }
  function listenToWorker() {
    if (!("serviceWorker" in navigator)) return;
    navigator.serviceWorker.addEventListener("message", (e) => {
      const d = e.data || {};
      if (d.type === "wa-new") refreshNow();
      if (d.type === "wa-open" && d.url) {
        const u = new URL(d.url);
        if (location.pathname === u.pathname) { location.hash = u.hash; refreshNow(); }
        else location.href = d.url;
      }
    });
  }

  /** For pages that draw their own layout (the Chats app): checks sign-in, then hands back the helpers. */
  async function boot() {
    const s = await fetch("/api/v1/session", { cache: "no-store" }).then((r) => r.json()).catch(() => ({}));
    if (!s.signedIn) { showGate(s.ready === false ? "No team accounts exist yet. An admin creates them with: npm run cli -- create-user" : ""); return null; }
    liveUpdates();
    listenToWorker();
    keepSubscribed();
    return {
      load,
      bell,
      onNew: (fn) => { refreshNow = fn; },
      signOut: async () => { await fetch("/api/v1/session", { method: "DELETE" }).catch(() => {}); location.reload(); },
    };
  }

  window.WA = { start, boot, reply, rows, el, $, campaigns, digits };
})();
