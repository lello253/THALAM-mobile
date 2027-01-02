const CACHE_NAME = 'thalam-vault-v28';
const NETWORK_TIMEOUT_MS = 2500;

const ASSETS_TO_CACHE = [
  './',
  './index.html',
  './manifest.json',
  './css/styles.css',
  './js/native-storage.js',
  './js/db.js',
  './js/ink-engine.js',
  './js/ocr-engine.js',
  './js/brain3d.js',
  './js/board.js',
  './js/pdf-export.js',
  './js/pdf-import.js',
  './js/split-reference.js',
  './js/vendor/pdf.min.mjs',
  './js/vendor/pdf.worker.min.mjs',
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

function isCoreSameOriginRequest(request, url) {
  if (url.origin !== self.location.origin) return false;
  if (request.mode === 'navigate') return true;
  const p = url.pathname;
  return (
    p.endsWith('/') ||
    p.endsWith('/index.html') ||
    p.endsWith('/manifest.json') ||
    p.includes('/css/') ||
    p.includes('/js/')
  );
}

async function fetchWithTimeout(request, timeoutMs, useNoCache = false) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const req = useNoCache && request.mode !== 'navigate'
      ? new Request(request.url, { method: 'GET', cache: 'no-cache', credentials: request.credentials })
      : request;
    return await fetch(req, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function networkFirstWithTimeout(request) {
  try {
    const res = await fetchWithTimeout(request, NETWORK_TIMEOUT_MS, true);
    if (res && res.status === 200 && (res.type === 'basic' || res.type === 'cors')) {
      const copy = res.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
      return res;
    }
    const cached = await caches.match(request);
    if (cached) return cached;
    return res;
  } catch {
    const cached = await caches.match(request);
    if (cached) return cached;
    if (request.mode === 'navigate') {
      const fallbackIndex = await caches.match('./index.html');
      if (fallbackIndex) return fallbackIndex;
    }
    throw new Error('Offline e risorsa non in cache');
  }
}

async function cacheFirstStrategy(request, isExternalCacheable) {
  const cached = await caches.match(request);
  if (cached) return cached;
  try {
    const res = await fetch(request);
    const shouldCache = res && (
      (res.status === 200 && (res.type === 'basic' || res.type === 'cors')) ||
      (isExternalCacheable && res.type === 'opaque')
    );
    if (shouldCache) {
      const copy = res.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
    }
    return res;
  } catch {
    return cached;
  }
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
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  if (event.request.url && event.request.url.includes('generativelanguage.googleapis.com')) return;
  const reqUrl = new URL(event.request.url);
  if (reqUrl.hostname === 'generativelanguage.googleapis.com') return;
  if (event.request.method !== 'GET') return;
  if (reqUrl.protocol !== 'http:' && reqUrl.protocol !== 'https:') return;

  const isSameOrigin = reqUrl.origin === self.location.origin;

  // Core app assets same-origin: Network-First con timeout 2500ms -> fallback su Cache
  if (isCoreSameOriginRequest(event.request, reqUrl)) {
    event.respondWith(networkFirstWithTimeout(event.request));
    return;
  }

  // Google Fonts & asset statici Tesseract: Cache-First
  const isExternalCacheable = !isSameOrigin && isCacheableExternalRequest(reqUrl);
  if (isSameOrigin || isExternalCacheable) {
    event.respondWith(cacheFirstStrategy(event.request, isExternalCacheable));
  }
});
