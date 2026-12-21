/* DELTA Smart Home v276 offline shell. Optional voice engine is fetched only on voice activation. */
const CACHE_NAME = 'delta-shell-v297-web';
const BASE_PATH = new URL('.', self.location.href).pathname;
const APP_SHELL = [BASE_PATH];
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Install only same-origin app assets; never wait for an optional third-party CDN.
    await cache.addAll(APP_SHELL);
    try { await cache.add(BASE_PATH + 'manifest.webmanifest'); } catch (_) {}
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key.startsWith('delta-shell-') && key !== CACHE_NAME) await caches.delete(key);
    await self.clients.claim();
  })());
});
self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});
self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin && (req.mode === 'navigate' || url.pathname === BASE_PATH || url.pathname === BASE_PATH + 'manifest.webmanifest')) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4500);
      try {
        const fresh = await fetch(req, { signal: controller.signal });
        if (fresh && fresh.ok) cache.put(req, fresh.clone()).catch(()=>{});
        return fresh;
      } catch (_) {
        return (await cache.match(req)) || (await cache.match(BASE_PATH)) || new Response('برنامه دلتا هنوز ذخیره آفلاین نشده است. ابتدا یک‌بار با اینترنت برنامه را باز کنید.', {status:503, headers:{'Content-Type':'text/plain; charset=utf-8'}});
      } finally {
        clearTimeout(timeout);
      }
    })());
  }
});
