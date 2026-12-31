import { ObservationSchema } from '@/lib/data/observation';
import type { CachedConnectorEntry, ConnectorCache, ConnectorRequest } from './types';

/** Hard ceiling for outage fallback: 7 days in milliseconds. */
export const MAX_OUTAGE_FALLBACK_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export const DEFAULT_MAX_CACHE_ENTRIES = 500;

/**
 * Deterministic cache key from source ID and non-secret request fields.
 * Sorts parameter keys so equivalent requests share a cache entry.
 */
export function buildConnectorCacheKey(sourceId: string, request: ConnectorRequest): string {
  const sortedParams = request.params
    ? Object.keys(request.params)
        .filter((key) => request.params![key] !== undefined)
        .sort()
        .map((key) => [key, request.params![key]] as const)
    : [];

  const periodStart = request.period?.start ?? null;
  const periodEnd = request.period?.end ?? null;
  const normalizedPeriod =
    periodStart === null && periodEnd === null ? null : { start: periodStart, end: periodEnd };

  return JSON.stringify({
    sourceId,
    seriesId: request.seriesId,
    place: request.place ?? null,
    period: normalizedPeriod,
    params: sortedParams,
  });
}

export function resolveFallbackWindowMs(requestedMs?: number): number {
  if (requestedMs === undefined) {
    return MAX_OUTAGE_FALLBACK_AGE_MS;
  }
  if (!Number.isFinite(requestedMs) || requestedMs < 0) {
    throw new RangeError('maxFallbackAgeMs must be a non-negative finite number');
  }
  return Math.min(requestedMs, MAX_OUTAGE_FALLBACK_AGE_MS);
}

export type FallbackEvaluation =
  | {
      eligible: true;
      entry: CachedConnectorEntry;
      effectiveRetrievedAt: string;
      ageMs: number;
    }
  | {
      eligible: false;
      expired: boolean;
      lastRetrievedAt?: string;
    };

/**
 * Verify that a cached entry is valid, structurally intact, and within the
 * seven-day outage fallback window. Rejects entries whose wrapper or any
 * individual observation timestamp is older than `maxAgeMs` or unparseable.
 */
export function evaluateFallbackEligibility(
  entry: CachedConnectorEntry | null,
  nowMs: number,
  maxAgeMs: number = MAX_OUTAGE_FALLBACK_AGE_MS
): FallbackEvaluation {
  if (!entry || !Array.isArray(entry.observations)) {
    return { eligible: false, expired: false };
  }

  const effectiveMaxAgeMs = resolveFallbackWindowMs(maxAgeMs);
  const entryRetrievedMs = Date.parse(entry.retrievedAt);
  if (!Number.isFinite(entryRetrievedMs)) {
    return { eligible: false, expired: false };
  }

  // Reject clock-skewed future entries rather than serving bogus timestamps.
  const entryAgeMs = nowMs - entryRetrievedMs;
  if (entryAgeMs < 0) {
    return { eligible: false, expired: false };
  }

  if (entryAgeMs > effectiveMaxAgeMs) {
    return {
      eligible: false,
      expired: true,
      lastRetrievedAt: entry.retrievedAt,
    };
  }

  let oldestObservationMs = entryRetrievedMs;
  let oldestRetrievedAt = entry.retrievedAt;

  for (const obs of entry.observations) {
    const parsed = ObservationSchema.safeParse(obs);
    if (!parsed.success) {
      return { eligible: false, expired: false };
    }
    const obsMs = Date.parse(parsed.data.retrievedAt);
    if (!Number.isFinite(obsMs) || nowMs - obsMs < 0) {
      return { eligible: false, expired: false };
    }
    if (obsMs < oldestObservationMs) {
      oldestObservationMs = obsMs;
      oldestRetrievedAt = parsed.data.retrievedAt;
    }
  }

  const effectiveAgeMs = nowMs - oldestObservationMs;
  if (effectiveAgeMs > effectiveMaxAgeMs) {
    return {
      eligible: false,
      expired: true,
      lastRetrievedAt: oldestRetrievedAt,
    };
  }

  return {
    eligible: true,
    entry,
    effectiveRetrievedAt: oldestRetrievedAt,
    ageMs: effectiveAgeMs,
  };
}

/** Format an explicit retrieval label for UI and exports. */
export function formatRetrievalLabel(
  retrievedAt: string,
  mode: 'live' | 'cached_fallback'
): string {
  const datePart = retrievedAt.slice(0, 10);
  if (mode === 'live') {
    return `Retrieved ${datePart} (${retrievedAt})`;
  }
  return `Cached fallback from ${datePart} (${retrievedAt})`;
}

function cloneEntry(entry: CachedConnectorEntry): CachedConnectorEntry {
  return JSON.parse(JSON.stringify(entry)) as CachedConnectorEntry;
}

/** Bounded LRU-style in-memory cache suitable for local development and tests. */
export class InMemoryConnectorCache implements ConnectorCache {
  private readonly maxEntries: number;
  private readonly store = new Map<string, CachedConnectorEntry>();

  constructor(maxEntries: number = DEFAULT_MAX_CACHE_ENTRIES) {
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new RangeError('maxEntries must be a positive integer');
    }
    this.maxEntries = maxEntries;
  }

  get(key: string): CachedConnectorEntry | null {
    const existing = this.store.get(key);
    if (!existing) {
      return null;
    }
    // Refresh recency order on read.
    this.store.delete(key);
    this.store.set(key, existing);
    return cloneEntry(existing);
  }

  set(key: string, entry: CachedConnectorEntry): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, cloneEntry(entry));
  }

  delete(key: string): void {
    this.store.delete(key);
  }

  get size(): number {
    return this.store.size;
  }
}
