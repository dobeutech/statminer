export const CURRENT_STATIC_CACHE_NAME = 'statminer-static-v2';

const ALLOWED_STATIC_PATHS = new Set<string>([
  '/offline.html',
  '/manifest.json',
  '/icon-192.png',
  '/icon-512.png',
]);

const PRIVATE_PATH_PREFIXES = ['/api/', '/auth/', '/sources'];

export interface CacheLike {
  keys(): Promise<readonly { url: string }[]>;
  delete(request: { url: string } | string): Promise<boolean>;
}

export interface CacheStorageLike {
  keys(): Promise<string[]>;
  open(cacheName: string): Promise<CacheLike>;
  delete(cacheName: string): Promise<boolean>;
}

export interface StorageLike {
  clear(): void;
}

/**
 * Only explicit, non-personalized public shell assets may be stored in the
 * service worker cache. Authenticated routes and APIs are never cacheable.
 */
export function isCacheablePublicAsset(pathname: string): boolean {
  if (ALLOWED_STATIC_PATHS.has(pathname)) {
    return true;
  }
  return pathname.startsWith('/_next/static/');
}

/**
 * Determine whether a request/response must bypass service-worker caching.
 */
export function isPrivateRequestOrResponse(input: {
  pathname: string;
  requestHeaders?: Headers | Record<string, string | undefined>;
  responseHeaders?: Headers | Record<string, string | undefined>;
}): boolean {
  if (PRIVATE_PATH_PREFIXES.some((prefix) => input.pathname.startsWith(prefix))) {
    return true;
  }

  const getHeader = (
    headers: Headers | Record<string, string | undefined> | undefined,
    name: string
  ): string | undefined => {
    if (!headers) return undefined;
    if (typeof (headers as Headers).get === 'function') {
      return (headers as Headers).get(name) ?? undefined;
    }
    const record = headers as Record<string, string | undefined>;
    const key = Object.keys(record).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? record[key] : undefined;
  };

  if (getHeader(input.requestHeaders, 'authorization')) {
    return true;
  }

  const cacheControl = (getHeader(input.responseHeaders, 'cache-control') ?? '').toLowerCase();
  if (cacheControl.includes('private') || cacheControl.includes('no-store')) {
    return true;
  }

  if (getHeader(input.responseHeaders, 'set-cookie')) {
    return true;
  }

  return !isCacheablePublicAsset(input.pathname);
}

/**
 * Delete legacy caches (such as statminer-v1.0.0) and evict any non-public
 * entries from the active static cache.
 */
export async function evictLegacyAndPrivateCaches(
  cacheStorage: CacheStorageLike,
  currentCacheName: string = CURRENT_STATIC_CACHE_NAME
): Promise<{ deletedCaches: string[]; evictedUrls: string[] }> {
  const deletedCaches: string[] = [];
  const evictedUrls: string[] = [];

  const names = await cacheStorage.keys();
  for (const name of names) {
    if (name !== currentCacheName) {
      await cacheStorage.delete(name);
      deletedCaches.push(name);
      continue;
    }

    const cache = await cacheStorage.open(name);
    const requests = await cache.keys();
    for (const req of requests) {
      let pathname = '';
      try {
        pathname = new URL(req.url, 'https://statminer.local').pathname;
      } catch {
        pathname = req.url;
      }

      if (!isCacheablePublicAsset(pathname)) {
        await cache.delete(req);
        evictedUrls.push(req.url);
      }
    }
  }

  return { deletedCaches, evictedUrls };
}

/**
 * Clear all client-side caches and browser storage on sign-out or account switch
 * so another user on a shared browser cannot read previous private data online or offline.
 */
export async function clearPrivateStateOnAccountSwitch(input: {
  cacheStorage?: CacheStorageLike;
  localStorage?: StorageLike;
  sessionStorage?: StorageLike;
}): Promise<{ deletedCaches: string[] }> {
  input.localStorage?.clear();
  input.sessionStorage?.clear();

  const deletedCaches: string[] = [];
  if (input.cacheStorage) {
    const names = await input.cacheStorage.keys();
    for (const name of names) {
      await input.cacheStorage.delete(name);
      deletedCaches.push(name);
    }
  }

  return { deletedCaches };
}
