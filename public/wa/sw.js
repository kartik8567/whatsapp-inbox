// WhatsApp portal: background worker that shows a pop-up for every new WhatsApp message,
// even when the portal tab is closed (and, once installed on a phone, like a normal app).
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { body: e.data ? e.data.text() : "" }; }
  e.waitUntil((async () => {
    await self.registration.showNotification(d.title || "New WhatsApp message", {
      body: d.body || "",
      tag: d.tag || "wa",
      renotify: true,
      icon: "{{brand.icons.icon192}}",
      badge: "{{brand.icons.badge96}}",
      timestamp: d.ts || Date.now(),
      vibrate: [180, 80, 180],
      data: { url: d.url || "/wa/chats.html", num: d.num || "" },
    });
    // An open portal page refreshes its chats straight away.
    const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of open) c.postMessage({ type: "wa-new", num: d.num || "" });
  })());
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || "/wa/chats.html", self.location.origin).href;
  e.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const chats = open.find((c) => c.url.includes("/wa/chats.html")) || open.find((c) => c.url.includes("/wa/"));
    if (chats) {
      await chats.focus();
      chats.postMessage({ type: "wa-open", url });
      return;
    }
    await self.clients.openWindow(url);
  })());
});
