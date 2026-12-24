/* global self, clients, URL */
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  let data;
  try { data = event.data?.json() || {}; } catch { data = { body: event.data?.text() }; }
  const icon = typeof data.icon === 'string' && /^\/push-icon\.png\?v=(?:[a-f0-9]{20}|\d{10,16}|default)$/.test(data.icon)
    ? data.icon : '/push-icon.png';
  const options = {
    body: typeof data.body === 'string' ? data.body.slice(0, 400) : 'New tender updates are available.',
    icon,
    badge: icon,
    data: { url: typeof data.url === 'string' ? data.url : '/tenders' },
  };
  if (typeof data.image === 'string' && /^\/assets\/[a-zA-Z0-9_.-]+\.(png|webp|jpg|jpeg)$/i.test(data.image)) options.image = data.image;
  event.waitUntil(self.registration.showNotification(
    typeof data.title === 'string' ? data.title.slice(0, 100) : 'Golden Tender', options,
  ));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const path = event.notification.data?.url;
  const url = new URL(typeof path === 'string' && /^\/(?!\/)/.test(path) ? path : '/tenders', self.location.origin);
  if (url.origin !== self.location.origin) return;
  event.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async windows => {
    const existing = windows.find(window => window.url === url.href);
    if (existing) return existing.focus();
    return clients.openWindow(url.href);
  }));
});
