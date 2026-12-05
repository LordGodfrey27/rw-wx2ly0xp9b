// Live Wire service worker: lets the installed app open instantly and show the last stories when offline.
// News freshness is never faked: data is always fetched from the network first; the cached copy is only a fallback.
const CACHE = 'lw-v2';
const SHELL = ['./', './manifest.webmanifest', './icon-192.png', './icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return; // fonts, X embeds: browser default
  if (url.pathname.endsWith('/version.json')) return; // always live; offline -> app shows it is not live
  const key = url.pathname.endsWith('/data.json') ? new Request(url.origin + url.pathname) : e.request;
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(key, copy)); }
    return res;
  }).catch(() => caches.match(key, { ignoreSearch: true }).then((r) => r || caches.match('./'))));
});
