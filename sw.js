/* IRON.LOG Service Worker – Offline-Cache (© 2026 Markus Felser) */
const CACHE = 'ironlog-v18';
const CORE = ['./', './index.html', './manifest.json', './garmin-catalog.js', './garmin.js', './garmin-codec.js', './garmin-ble.js', './garmin-connect.js', './garmin-sync.js'];
const CACHEABLE_CDN = /^(?:fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net)$/;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(CORE.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// HTTP-Cache von GitHub Pages (max-age=600) umgehen: immer beim Server nachfragen
// (bei unveränderter Datei nur kurze 304-Antwort), damit Updates sofort ankommen.
const FRESH = { cache: 'no-cache' };

// Strategie: Netz zuerst für App-HTML und lokale JS-Module (damit Updates sofort ankommen),
// Cache-Fallback offline; Fonts/CDN cache-first mit Nachladen;
// API-Aufrufe (Cloudflare Worker Garmin Sync, OpenFoodFacts) niemals cachen.
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const reqUrl = new URL(e.request.url);
  if (e.request.headers.has('Authorization') || reqUrl.pathname.startsWith('/api/')) return;
  const isSameOrigin = reqUrl.origin === self.location.origin;
  if (!isSameOrigin && !CACHEABLE_CDN.test(reqUrl.hostname)) return;
  const isNav = e.request.mode === 'navigate' || e.request.destination === 'document';
  if (isNav) {
    e.respondWith(
      fetch(e.request, FRESH).then(resp => {
        if (resp && resp.ok) caches.open(CACHE).then(c => c.put('./index.html', resp.clone()));
        return resp;
      }).catch(() => caches.match('./index.html').then(r => r || caches.match('./')))
    );
    return;
  }
  if (isSameOrigin && reqUrl.pathname.endsWith('.js')) {
    e.respondWith(
      fetch(e.request, FRESH).then(resp => {
        if (resp && resp.ok) caches.open(CACHE).then(c => c.put(e.request, resp.clone()));
        return resp;
      }).catch(() => caches.match(e.request))
    );
    return;
  }
  e.respondWith(
    caches.match(e.request).then(hit => {
      const net = fetch(e.request).then(resp => {
        if (resp && resp.ok) caches.open(CACHE).then(c => c.put(e.request, resp.clone()));
        return resp;
      }).catch(() => hit);
      return hit || net;
    })
  );
});
