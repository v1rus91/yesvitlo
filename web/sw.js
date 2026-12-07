// Service worker єСвітло: push-сповіщення + запуск без мережі.
const CACHE = 'yesvitlo-v1';
const SHELL = ['./', 'style.css', 'app.js', 'ui.js', 'stats.js', 'charts.js', 'sheets.js', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// Спершу мережа (завжди свіжа версія), кеш — лише коли мережі немає. API не кешуємо.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.includes('/api/') || url.pathname.includes('/hook/')) return;
  e.respondWith(
    fetch(e.request).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('./'))),
  );
});

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch { d = { title: 'єСвітло', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(Promise.all([
    self.registration.showNotification(d.title || 'єСвітло', {
      body: d.body || '',
      tag: d.tag || 'yesvitlo',
      renotify: true,
      icon: 'icons/icon-192.png',
      badge: 'icons/badge.png',
      timestamp: d.ts || Date.now(),
      vibrate: d.kind === 'off' ? [200, 100, 200, 100, 400] : [200, 100, 200],
      data: { share: d.share || null, houseId: d.houseId || null },
    }),
    self.clients.matchAll({ type: 'window' }).then((cs) => cs.forEach((c) => c.postMessage({ type: 'refresh' }))),
  ]));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const target = self.registration.scope + (e.notification.data?.share ? `#s/${e.notification.data.share}` : '');
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    const open = cs.find((c) => c.url.startsWith(self.registration.scope));
    return open ? open.focus() : self.clients.openWindow(target);
  }));
});
