const CACHE_NAME = 'jtech-webgl-v1';

const shouldCacheAsset = url => {
  if (!url.pathname.startsWith('/games/') && !url.pathname.startsWith('/assets/')) {
    return false;
  }
  // Skip .partN chunks (already cached in IndexedDB) and .mp4 range streams
  if (/\.part\d+(\.gz)?$/i.test(url.pathname) || /\.mp4$/i.test(url.pathname)) {
    return false;
  }
  return /\.(js|wasm|br|gz|unityweb|data|json|jpeg|jpg|png|webp)$/i.test(url.pathname);
};

self.addEventListener('install', event => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || request.headers.has('range')) return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !shouldCacheAsset(url)) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request);
    if (cached) return cached;

    const response = await fetch(request);
    if (response && response.ok && response.status === 200) {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  })());
});
