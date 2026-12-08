const CACHE_NAME = 'remotepc-v1';
const SHELL_ASSETS = ['/', '/manifest.json', '/icon.svg'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(SHELL_ASSETS)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('remotepc-') && k !== CACHE_NAME).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/ws') || url.pathname.startsWith('/api/') || req.headers.get('upgrade') === 'websocket') return;
  const isShell = req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html';
  const cacheKey = isShell ? '/' : url.pathname;
  if (!isShell && url.pathname !== '/manifest.json' && url.pathname !== '/icon.svg') return;
  e.respondWith(fetch(req).then((res) => {
    if (res && res.ok && res.type === 'basic') {
      const clone = res.clone();
      caches.open(CACHE_NAME).then((c) => c.put(cacheKey, clone)).catch(() => {});
    }
    return res;
  }).catch(() => caches.match(cacheKey).then((cached) => cached || new Response('Offline', { status: 503 }))));
});
