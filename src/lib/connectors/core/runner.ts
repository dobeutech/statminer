import { z } from 'zod';
import { ObservationSchema } from '@/lib/data/observation';
import type { Observation } from '@/types/observation';
import {
  buildConnectorCacheKey,
  evaluateFallbackEligibility,
  formatRetrievalLabel,
  InMemoryConnectorCache,
  resolveFallbackWindowMs,
} from './cache';
import { ConnectorFailure, normalizeConnectorError } from './errors';
import { SlidingWindowRateLimiter } from './rate-limit';
import { systemClock } from './types';
import type {
  BatchConnectorCall,
  BatchConnectorResult,
  CachedConnectorEntry,
  Clock,
  ConnectorAdapter,
  ConnectorCache,
  ConnectorError,
  ConnectorRateLimiter,
  ConnectorRequest,
  ConnectorResult,
  ConnectorRunnerOptions,
  RateLimitConfig,
} from './types';

const IsoDateSchema = z.iso.date();

function validateRequest(request: ConnectorRequest): ConnectorError | null {
  if (!request || typeof request.seriesId !== 'string' || request.seriesId.trim() === '') {
    return {
      code: 'invalid_request',
      message: 'Connector request requires a non-blank seriesId',
      retryable: false,
    };
  }
  if (request.period?.start !== undefined && !IsoDateSchema.safeParse(request.period.start).success) {
    return {
      code: 'invalid_request',
      message: 'Connector request period start must be a valid YYYY-MM-DD date',
      retryable: false,
    };
  }
  if (request.period?.end !== undefined && !IsoDateSchema.safeParse(request.period.end).success) {
    return {
      code: 'invalid_request',
      message: 'Connector request period end must be a valid YYYY-MM-DD date',
      retryable: false,
    };
  }
  if (request.period?.start && request.period?.end && request.period.start > request.period.end) {
    return {
      code: 'invalid_request',
      message: 'Connector request period start must not be after end',
      retryable: false,
    };
  }
  return null;
}

function validateObservations(observations: unknown): Observation[] {
  if (!Array.isArray(observations)) {
    throw new ConnectorFailure({
      code: 'invalid_response',
      message: 'Connector adapter must return an array of observations',
      retryable: false,
    });
  }

  const validated: Observation[] = [];
  for (let index = 0; index < observations.length; index += 1) {
    const parsed = ObservationSchema.safeParse(observations[index]);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const fieldPath = firstIssue?.path?.join('.') || 'observation';
      throw new ConnectorFailure({
        code: 'invalid_response',
        message: `Observation ${index} failed validation at ${fieldPath}: ${firstIssue?.message ?? 'invalid value'}`,
        retryable: false,
      });
    }
    validated.push(parsed.data);
  }
  return validated;
}

/**
 * Executes connector adapters with shared provenance validation, bounded rate
 * limiting, and strict seven-day outage fallback.
 */
export class ConnectorRunner {
  private readonly cache: ConnectorCache;
  private readonly rateLimiter: ConnectorRateLimiter;
  private readonly clock: Clock;
  private readonly maxFallbackAgeMs: number;

  constructor(options: ConnectorRunnerOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.cache = options.cache ?? new InMemoryConnectorCache();
    this.rateLimiter = options.rateLimiter ?? new SlidingWindowRateLimiter(this.clock);
    this.maxFallbackAgeMs = resolveFallbackWindowMs(options.maxFallbackAgeMs);
  }

  async fetch(
    adapter: ConnectorAdapter,
    request: ConnectorRequest,
    options: { rateLimitOverride?: RateLimitConfig; signal?: AbortSignal } = {}
  ): Promise<ConnectorResult> {
    const requestError = validateRequest(request);
    if (requestError) {
      return {
        status: 'missing',
        sourceId: adapter.id,
        sourceName: adapter.name,
        seriesId: request?.seriesId ?? '',
        error: requestError,
        staleCacheExpired: false,
      };
    }

    const nowMs = this.clock.now();
    const retrievedAt = new Date(nowMs).toISOString();
    const cacheKey = buildConnectorCacheKey(adapter.id, request);
    const rateLimit = options.rateLimitOverride ?? adapter.rateLimit;

    let decision;
    try {
      decision = this.rateLimiter.consume(adapter.id, rateLimit);
    } catch (caught) {
      return {
        status: 'missing',
        sourceId: adapter.id,
        sourceName: adapter.name,
        seriesId: request.seriesId,
        error: {
          code: 'invalid_request',
          message: caught instanceof Error ? caught.message : 'Invalid rate-limit configuration',
          retryable: false,
        },
        staleCacheExpired: false,
      };
    }

    if (!decision.allowed) {
      const error: ConnectorError = {
        code: 'rate_limited',
        message: `Source ${adapter.name} is rate limited until ${decision.resetAt}`,
        retryable: true,
        retryAfterMs: decision.retryAfterMs,
        statusCode: 429,
      };
      return this.resolveFallbackOrMissing(adapter, request.seriesId, cacheKey, error);
    }

    try {
      const raw = await adapter.fetch(request, {
        nowMs,
        retrievedAt,
        signal: options.signal,
      });
      const observations = validateObservations(raw?.observations);

      const entry: CachedConnectorEntry = {
        sourceId: adapter.id,
        sourceName: adapter.name,
        seriesId: request.seriesId,
        retrievedAt,
        observations,
      };

      try {
        await this.cache.set(cacheKey, entry);
      } catch {
        // Cache write errors must not fail an otherwise valid live fetch.
      }

      return {
        status: 'live',
        provenance: {
          sourceId: adapter.id,
          sourceName: adapter.name,
          seriesId: request.seriesId,
          retrievedAt,
        },
        observations,
        retrievalLabel: formatRetrievalLabel(retrievedAt, 'live'),
      };
    } catch (caught) {
      const error = normalizeConnectorError(caught);
      if (error.code === 'rate_limited' && error.retryAfterMs && error.retryAfterMs > 0) {
        this.rateLimiter.recordUpstreamLimit(
          adapter.id,
          error.retryAfterMs,
          rateLimit?.maxRetryAfterMs
        );
      }
      return this.resolveFallbackOrMissing(adapter, request.seriesId, cacheKey, error);
    }
  }

  /**
   * Execute multiple connector requests independently so a failure or rate limit
   * on one source never prevents other sources from loading.
   */
  async fetchBatch(
    calls: readonly BatchConnectorCall[],
    options: { signal?: AbortSignal } = {}
  ): Promise<BatchConnectorResult> {
    const results = await Promise.all(
      calls.map((call) =>
        this.fetch(call.adapter, call.request, {
          rateLimitOverride: call.rateLimitOverride,
          signal: options.signal,
        })
      )
    );

    let liveCount = 0;
    let cachedFallbackCount = 0;
    let missingCount = 0;

    for (const result of results) {
      if (result.status === 'live') {
        liveCount += 1;
      } else if (result.status === 'cached_fallback') {
        cachedFallbackCount += 1;
      } else {
        missingCount += 1;
      }
    }

    return {
      results,
      liveCount,
      cachedFallbackCount,
      missingCount,
    };
  }

  private async resolveFallbackOrMissing(
    adapter: ConnectorAdapter,
    seriesId: string,
    cacheKey: string,
    error: ConnectorError
  ): Promise<ConnectorResult> {
    let cached: CachedConnectorEntry | null = null;
    try {
      cached = await this.cache.get(cacheKey);
    } catch {
      cached = null;
    }

    const evaluation = evaluateFallbackEligibility(cached, this.clock.now(), this.maxFallbackAgeMs);
    if (evaluation.eligible) {
      return {
        status: 'cached_fallback',
        provenance: {
          sourceId: evaluation.entry.sourceId,
          sourceName: evaluation.entry.sourceName,
          seriesId: evaluation.entry.seriesId,
          retrievedAt: evaluation.effectiveRetrievedAt,
        },
        observations: evaluation.entry.observations,
        retrievalLabel: formatRetrievalLabel(evaluation.effectiveRetrievedAt, 'cached_fallback'),
        cacheAgeMs: evaluation.ageMs,
        fallbackReason: error,
      };
    }

    return {
      status: 'missing',
      sourceId: adapter.id,
      sourceName: adapter.name,
      seriesId,
      error,
      staleCacheExpired: evaluation.expired,
      ...(evaluation.lastRetrievedAt ? { lastRetrievedAt: evaluation.lastRetrievedAt } : {}),
    };
  }
}
