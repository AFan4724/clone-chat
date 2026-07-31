self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data?.json() || {};
  } catch {
    payload = {};
  }
  event.waitUntil(self.registration.showNotification(
    String(payload.title || "新消息"),
    {
      body: String(payload.body || "收到一条新消息"),
      icon: "/app-icon-192.png",
      badge: "/app-icon-192.png",
      tag: String(payload.tag || `message-${Date.now()}`),
      data: {
        url: String(payload.url || "/"),
        messageId: String(payload.messageId || ""),
      },
    },
  ));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/", self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      if (new URL(client.url).origin !== self.location.origin) continue;
      await client.navigate(target);
      return client.focus();
    }
    return self.clients.openWindow(target);
  })());
});
