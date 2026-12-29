// Service Worker for StatMiner PWA
// Private API and authenticated responses MUST bypass the cache.
const CACHE_NAME = 'statminer-static-v2';
const OFFLINE_URL = '/offline.html';

// Only non-personalized public shell assets may be cached.
const PUBLIC_STATIC_PATHS = new Set([
  '/offline.html',
  '/manifest.json',
  '/icon-192.png',
  '/icon-512.png',
]);

const PRIVATE_PATH_PREFIXES = ['/api/', '/auth/', '/sources'];

function isCacheablePublicPath(pathname) {
  return PUBLIC_STATIC_PATHS.has(pathname) || pathname.startsWith('/_next/static/');
}

function isPrivateRequest(request, url) {
  if (PRIVATE_PATH_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) {
    return true;
  }
  if (request.headers && request.headers.has('authorization')) {
    return true;
  }
  return !isCacheablePublicPath(url.pathname);
}

function isPrivateResponse(response) {
  const cacheControl = (response.headers.get('cache-control') || '').toLowerCase();
  if (cacheControl.includes('private') || cacheControl.includes('no-store')) {
    return true;
  }
  if (response.headers.has('set-cookie')) {
    return true;
  }
  return false;
}

async function evictLegacyAndPrivateCaches() {
  const cacheNames = await caches.keys();
  await Promise.all(
    cacheNames.map(async (cacheName) => {
      if (cacheName !== CACHE_NAME) {
        await caches.delete(cacheName);
        return;
      }
      const cache = await caches.open(cacheName);
      const requests = await cache.keys();
      await Promise.all(
        requests.map((req) => {
          const reqUrl = new URL(req.url);
          if (!isCacheablePublicPath(reqUrl.pathname)) {
            return cache.delete(req);
          }
          return Promise.resolve(false);
        })
      );
    })
  );
}

// Install event - cache only public offline shell assets
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(Array.from(PUBLIC_STATIC_PATHS)))
      .then(() => self.skipWaiting())
  );
});

// Activate event - delete legacy caches (e.g. statminer-v1.0.0) and any private entries
self.addEventListener('activate', (event) => {
  event.waitUntil(
    evictLegacyAndPrivateCaches().then(() => self.clients.claim())
  );
});

// Fetch event - bypass cache for all private/API requests; only cache public static assets
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') {
    return;
  }

  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  // Never serve or store private/API/auth responses from the service worker cache.
  if (isPrivateRequest(event.request, url)) {
    if (event.request.mode === 'navigate') {
      event.respondWith(
        fetch(event.request, { cache: 'no-store' }).catch(() => caches.match(OFFLINE_URL))
      );
      return;
    }

    event.respondWith(fetch(event.request, { cache: 'no-store' }));
    return;
  }

  // Only verified public static assets reach the cache-first path.
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) {
        return cached;
      }

      return fetch(event.request).then((response) => {
        if (!response || response.status !== 200 || response.type !== 'basic') {
          return response;
        }
        if (isPrivateResponse(response)) {
          return response;
        }

        const responseToCache = response.clone();
        caches.open(CACHE_NAME).then((cache) => {
          cache.put(event.request, responseToCache);
        });
        return response;
      });
    })
  );
});

// Message handler for client communication (including sign-out / account-switch cache purge)
self.addEventListener('message', (event) => {
  if (!event.data) {
    return;
  }

  if (event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (event.data.type === 'CLEAR_PRIVATE_CACHES' || event.data.type === 'ACCOUNT_CHANGED') {
    event.waitUntil(
      caches.keys().then((names) => Promise.all(names.map((name) => caches.delete(name))))
    );
  }
});
