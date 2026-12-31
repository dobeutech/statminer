import type { Observation } from '@/types/observation';

/** Clock abstraction so rate limits and cache fallbacks are deterministic in tests. */
export interface Clock {
  /** Current UTC epoch time in milliseconds. */
  now(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
};

export type ConnectorErrorCode =
  | 'rate_limited'
  | 'timeout'
  | 'network_error'
  | 'upstream_error'
  | 'auth_error'
  | 'not_found'
  | 'invalid_response'
  | 'invalid_request';

export interface ConnectorError {
  code: ConnectorErrorCode;
  message: string;
  retryable: boolean;
  /** Suggested wait before retrying, in milliseconds, when known. */
  retryAfterMs?: number;
  /** Optional HTTP status code from an upstream failure. */
  statusCode?: number;
}

export interface ConnectorRequest {
  /** Logical series identifier requested from the connector. */
  seriesId: string;
  /** Optional inclusive date filter in YYYY-MM-DD format. */
  period?: {
    start?: string;
    end?: string;
  };
  /** Optional geography filter. */
  place?: string;
  /** Optional additional non-secret query parameters (primitives only). */
  params?: Record<string, string | number | boolean>;
}

export interface ConnectorFetchContext {
  /** UTC epoch milliseconds at the start of the fetch. */
  nowMs: number;
  /** UTC ISO-8601 timestamp (`Z` suffix) derived from `nowMs`. */
  retrievedAt: string;
  /** Optional abort signal for cooperative cancellation. */
  signal?: AbortSignal;
}

export interface ConnectorProvenance {
  sourceId: string;
  sourceName: string;
  seriesId: string;
  /** UTC ISO-8601 timestamp (`Z` suffix) when the observations were retrieved. */
  retrievedAt: string;
}

export interface ConnectorRawResult {
  observations: Observation[];
}

export interface RateLimitConfig {
  /** Maximum requests allowed per sliding window. */
  maxRequests: number;
  /** Sliding window duration in milliseconds. */
  windowMs: number;
  /** Upper bound on honor-time for upstream Retry-After hints (default 5 minutes). */
  maxRetryAfterMs?: number;
}

export interface ConnectorAdapter {
  /** Stable identifier for this connector (e.g. 'fred', 'census', 'custom_01'). */
  readonly id: string;
  /** Human-readable source name shown in citations and missing-source notices. */
  readonly name: string;
  /** Optional default rate-limit policy for this connector. */
  readonly rateLimit?: RateLimitConfig;
  /** Execute a single fetch for the requested series. Must not leak credentials. */
  fetch(request: ConnectorRequest, context: ConnectorFetchContext): Promise<ConnectorRawResult>;
}

export interface CachedConnectorEntry {
  sourceId: string;
  sourceName: string;
  seriesId: string;
  /** UTC ISO-8601 timestamp (`Z` suffix) of the successful fetch. */
  retrievedAt: string;
  observations: Observation[];
}

export interface ConnectorCache {
  get(key: string): Promise<CachedConnectorEntry | null> | CachedConnectorEntry | null;
  set(key: string, entry: CachedConnectorEntry): Promise<void> | void;
  delete(key: string): Promise<void> | void;
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
  /** UTC ISO-8601 timestamp when the next request will be permitted. */
  resetAt: string;
}

export interface ConnectorRateLimiter {
  consume(sourceId: string, config?: RateLimitConfig): RateLimitDecision;
  recordUpstreamLimit(sourceId: string, retryAfterMs: number, maxRetryAfterMs?: number): void;
}

export interface LiveConnectorResult {
  status: 'live';
  provenance: ConnectorProvenance;
  observations: Observation[];
  /** Explicit retrieval label for UI and exports. */
  retrievalLabel: string;
}

export interface CachedFallbackConnectorResult {
  status: 'cached_fallback';
  provenance: ConnectorProvenance;
  observations: Observation[];
  /** Explicit label including the original retrieval date for UI and exports. */
  retrievalLabel: string;
  /** Age of the cached fallback in milliseconds at the time it was served. */
  cacheAgeMs: number;
  /** Underlying error that triggered the fallback. */
  fallbackReason: ConnectorError;
}

export interface MissingConnectorResult {
  status: 'missing';
  sourceId: string;
  sourceName: string;
  seriesId: string;
  error: ConnectorError;
  /** True when a cached entry existed but exceeded the 7-day outage fallback window. */
  staleCacheExpired: boolean;
  /** UTC ISO-8601 retrieval timestamp of the expired cache entry, if one existed. */
  lastRetrievedAt?: string;
}

export type ConnectorResult =
  | LiveConnectorResult
  | CachedFallbackConnectorResult
  | MissingConnectorResult;

export interface ConnectorRunnerOptions {
  cache?: ConnectorCache;
  rateLimiter?: ConnectorRateLimiter;
  clock?: Clock;
  /**
   * Maximum age for outage fallback in milliseconds.
   * Defaults to 7 days and is strictly capped at 7 days per product requirements.
   */
  maxFallbackAgeMs?: number;
}

export interface BatchConnectorCall {
  adapter: ConnectorAdapter;
  request: ConnectorRequest;
  rateLimitOverride?: RateLimitConfig;
}

export interface BatchConnectorResult {
  results: ConnectorResult[];
  liveCount: number;
  cachedFallbackCount: number;
  missingCount: number;
}
