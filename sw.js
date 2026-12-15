const CACHE_NAME = 'thalam-vault-v19';
const ASSETS_TO_CACHE = [
  './',
  './index.html',
  './manifest.json',
  './css/styles.css',
  './js/db.js',
  './js/ink-engine.js',
  './js/ocr-engine.js',
  './js/brain3d.js',
  './js/board.js',
  './js/pdf-export.js',
  './js/main.js'
];

function isCacheableExternalRequest(url) {
  const host = url.hostname;
  if (host === 'generativelanguage.googleapis.com') return false;
  if (host === 'cdn.jsdelivr.net' || host === 'tessdata.projectnaptha.com') return true;
  if (host === 'fonts.googleapis.com' || host === 'fonts.gstatic.com') return true;
  if (url.pathname.endsWith('.traineddata.gz') || url.pathname.endsWith('.wasm') || url.pathname.endsWith('.wasm.js')) {
    return true;
  }
  return false;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS_TO_CACHE))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(event.request.url);
  if (reqUrl.protocol !== 'http:' && reqUrl.protocol !== 'https:') return;
  if (reqUrl.hostname === 'generativelanguage.googleapis.com') return;

  const isSameOrigin = reqUrl.origin === self.location.origin;
  const isExternalCacheable = !isSameOrigin && isCacheableExternalRequest(reqUrl);

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((res) => {
        const shouldCache = res && (
          (res.status === 200 && (res.type === 'basic' || res.type === 'cors')) ||
          (isExternalCacheable && res.type === 'opaque')
        );
        if (shouldCache && (isSameOrigin || isExternalCacheable)) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(event.request, copy));
        }
        return res;
      }).catch(() => cached);
    })
  );
});
