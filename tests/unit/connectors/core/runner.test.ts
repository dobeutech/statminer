import {
  buildConnectorCacheKey,
  ConnectorFailure,
  ConnectorRunner,
  evaluateFallbackEligibility,
  InMemoryConnectorCache,
  MAX_OUTAGE_FALLBACK_AGE_MS,
  normalizeConnectorError,
  redactSecrets,
  SlidingWindowRateLimiter,
} from '@/lib/connectors/core';
import type {
  Clock,
  ConnectorAdapter,
  ConnectorFetchContext,
  ConnectorRequest,
} from '@/lib/connectors/core';
import type { Observation } from '@/types/observation';

class ManualClock implements Clock {
  private currentMs: number;

  constructor(isoTimestamp: string) {
    this.currentMs = Date.parse(isoTimestamp);
  }

  now(): number {
    return this.currentMs;
  }

  advance(ms: number): void {
    this.currentMs += ms;
  }

  set(isoTimestamp: string): void {
    this.currentMs = Date.parse(isoTimestamp);
  }
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function makeFixtureObservation(
  retrievedAt: string,
  overrides: Partial<Observation> = {}
): Observation {
  return {
    value: 3.7,
    unit: 'percent',
    place: 'United States',
    period: { start: '2026-01-01', end: '2026-01-31' },
    seriesId: 'UNRATE',
    source: {
      visibility: 'public',
      name: 'Fixture Labor Stats',
      url: 'https://data.example.gov/series/UNRATE',
    },
    retrievedAt,
    ...overrides,
  };
}

describe('ConnectorRunner — provenance, 7-day outage fallback, and rate limits', () => {
  it('returns live validated observations with provenance and retrieval label', async () => {
    const clock = new ManualClock('2026-06-01T12:00:00.000Z');
    const runner = new ConnectorRunner({ clock });

    const adapter: ConnectorAdapter = {
      id: 'fixture-bls',
      name: 'Fixture Labor Stats',
      async fetch(_request, ctx) {
        return { observations: [makeFixtureObservation(ctx.retrievedAt)] };
      },
    };

    const result = await runner.fetch(adapter, { seriesId: 'UNRATE' });

    expect(result.status).toBe('live');
    if (result.status !== 'live') return;
    expect(result.observations).toHaveLength(1);
    expect(result.provenance).toEqual({
      sourceId: 'fixture-bls',
      sourceName: 'Fixture Labor Stats',
      seriesId: 'UNRATE',
      retrievedAt: '2026-06-01T12:00:00.000Z',
    });
    expect(result.retrievalLabel).toContain('2026-06-01');
  });

  it('serves cached fallback within 7 days and labels the original retrieval date', async () => {
    const clock = new ManualClock('2026-06-01T12:00:00.000Z');
    const runner = new ConnectorRunner({ clock });

    let shouldFail = false;
    const adapter: ConnectorAdapter = {
      id: 'fixture-fred',
      name: 'Fixture Macro',
      async fetch(_request, ctx) {
        if (shouldFail) {
          throw new ConnectorFailure({
            code: 'upstream_error',
            message: 'HTTP 503 Service Unavailable',
            statusCode: 503,
          });
        }
        return { observations: [makeFixtureObservation(ctx.retrievedAt)] };
      },
    };

    const initial = await runner.fetch(adapter, { seriesId: 'UNRATE' });
    expect(initial.status).toBe('live');

    shouldFail = true;
    // Advance to 6 days, 23 hours, 59 minutes, 59 seconds later.
    clock.advance(7 * DAY_MS - 1000);
    const fallback = await runner.fetch(adapter, { seriesId: 'UNRATE' });

    expect(fallback.status).toBe('cached_fallback');
    if (fallback.status !== 'cached_fallback') return;
    expect(fallback.observations).toHaveLength(1);
    expect(fallback.provenance.retrievedAt).toBe('2026-06-01T12:00:00.000Z');
    expect(fallback.retrievalLabel).toContain('Cached fallback from 2026-06-01');
    expect(fallback.cacheAgeMs).toBe(7 * DAY_MS - 1000);
    expect(fallback.fallbackReason.code).toBe('upstream_error');
  });

  it('allows exact 7-day boundary and refuses to serve rows older than 7 days', async () => {
    const clock = new ManualClock('2026-06-01T00:00:00.000Z');
    const runner = new ConnectorRunner({ clock });

    let shouldFail = false;
    const adapter: ConnectorAdapter = {
      id: 'fixture-wb',
      name: 'Fixture World Bank',
      async fetch(_request, ctx) {
        if (shouldFail) {
          throw new ConnectorFailure({ code: 'network_error', message: 'ECONNRESET' });
        }
        return { observations: [makeFixtureObservation(ctx.retrievedAt)] };
      },
    };

    await runner.fetch(adapter, { seriesId: 'UNRATE' });
    shouldFail = true;

    // Exact 7-day boundary is still eligible.
    clock.advance(MAX_OUTAGE_FALLBACK_AGE_MS);
    const atBoundary = await runner.fetch(adapter, { seriesId: 'UNRATE' });
    expect(atBoundary.status).toBe('cached_fallback');

    // 1 ms past 7 days must NOT serve stale rows.
    clock.advance(1);
    const pastBoundary = await runner.fetch(adapter, { seriesId: 'UNRATE' });
    expect(pastBoundary.status).toBe('missing');
    if (pastBoundary.status !== 'missing') return;
    expect(pastBoundary.sourceId).toBe('fixture-wb');
    expect(pastBoundary.sourceName).toBe('Fixture World Bank');
    expect(pastBoundary.seriesId).toBe('UNRATE');
    expect(pastBoundary.staleCacheExpired).toBe(true);
    expect(pastBoundary.lastRetrievedAt).toBe('2026-06-01T00:00:00.000Z');
    expect(pastBoundary.error.code).toBe('network_error');
  });

  it('caps configured maxFallbackAgeMs at 7 days', async () => {
    const clock = new ManualClock('2026-06-01T00:00:00.000Z');
    // Caller asks for 14 days; runner must still enforce the 7-day ceiling.
    const runner = new ConnectorRunner({ clock, maxFallbackAgeMs: 14 * DAY_MS });

    let fail = false;
    const adapter: ConnectorAdapter = {
      id: 'fixture-cap',
      name: 'Fixture Cap',
      async fetch(_req, ctx) {
        if (fail) throw new Error('boom');
        return { observations: [makeFixtureObservation(ctx.retrievedAt)] };
      },
    };

    await runner.fetch(adapter, { seriesId: 'UNRATE' });
    fail = true;
    clock.advance(8 * DAY_MS);

    const result = await runner.fetch(adapter, { seriesId: 'UNRATE' });
    expect(result.status).toBe('missing');
    if (result.status === 'missing') {
      expect(result.staleCacheExpired).toBe(true);
    }
  });

  it('rejects cached fallback when an inner observation timestamp is older than 7 days', async () => {
    const clock = new ManualClock('2026-06-10T00:00:00.000Z');
    const cache = new InMemoryConnectorCache();
    const request: ConnectorRequest = { seriesId: 'UNRATE' };
    const key = buildConnectorCacheKey('fixture-mixed', request);

    cache.set(key, {
      sourceId: 'fixture-mixed',
      sourceName: 'Fixture Mixed',
      seriesId: 'UNRATE',
      // Wrapper claims recent retrieval, but the observation inside is 8 days old.
      retrievedAt: '2026-06-09T00:00:00.000Z',
      observations: [makeFixtureObservation('2026-06-02T00:00:00.000Z')],
    });

    const runner = new ConnectorRunner({ clock, cache });
    const adapter: ConnectorAdapter = {
      id: 'fixture-mixed',
      name: 'Fixture Mixed',
      async fetch() {
        throw new ConnectorFailure({ code: 'upstream_error', message: '502 Bad Gateway' });
      },
    };

    const result = await runner.fetch(adapter, request);
    expect(result.status).toBe('missing');
    if (result.status === 'missing') {
      expect(result.staleCacheExpired).toBe(true);
      expect(result.lastRetrievedAt).toBe('2026-06-02T00:00:00.000Z');
    }
  });

  it('rejects invalid observations from an adapter and falls back to valid cache when available', async () => {
    const clock = new ManualClock('2026-06-01T12:00:00.000Z');
    const runner = new ConnectorRunner({ clock });

    let returnCorrupt = false;
    const adapter: ConnectorAdapter = {
      id: 'fixture-invalid',
      name: 'Fixture Validator',
      async fetch(_req, ctx) {
        if (returnCorrupt) {
          return {
            observations: [
              makeFixtureObservation(ctx.retrievedAt, {
                source: {
                  visibility: 'public',
                  name: 'Leaky Source',
                  url: 'https://api.example.gov/data?api_key=supersecret',
                },
              }),
            ],
          };
        }
        return { observations: [makeFixtureObservation(ctx.retrievedAt)] };
      },
    };

    expect((await runner.fetch(adapter, { seriesId: 'UNRATE' })).status).toBe('live');

    returnCorrupt = true;
    clock.advance(HOUR_MS);
    const result = await runner.fetch(adapter, { seriesId: 'UNRATE' });

    expect(result.status).toBe('cached_fallback');
    if (result.status === 'cached_fallback') {
      expect(result.fallbackReason.code).toBe('invalid_response');
    }
  });

  it('enforces local rate limits without calling the adapter and resumes after the window elapses', async () => {
    const clock = new ManualClock('2026-06-01T12:00:00.000Z');
    const runner = new ConnectorRunner({ clock });

    let calls = 0;
    const adapter: ConnectorAdapter = {
      id: 'fixture-rl',
      name: 'Fixture Rate Limited',
      rateLimit: { maxRequests: 1, windowMs: 60_000 },
      async fetch(_req, ctx) {
        calls += 1;
        return { observations: [makeFixtureObservation(ctx.retrievedAt)] };
      },
    };

    const first = await runner.fetch(adapter, { seriesId: 'UNRATE' });
    expect(first.status).toBe('live');
    expect(calls).toBe(1);

    clock.advance(10_000);
    const second = await runner.fetch(adapter, { seriesId: 'UNRATE' });
    expect(calls).toBe(1); // Adapter was NOT called while rate limited.
    expect(second.status).toBe('cached_fallback');
    if (second.status === 'cached_fallback') {
      expect(second.fallbackReason.code).toBe('rate_limited');
      expect(second.fallbackReason.retryAfterMs).toBe(50_000);
    }

    // Advance past the 60s window.
    clock.advance(50_000);
    const third = await runner.fetch(adapter, { seriesId: 'UNRATE' });
    expect(calls).toBe(2);
    expect(third.status).toBe('live');
  });

  it('honors bounded upstream 429 retryAfterMs cooldowns', async () => {
    const clock = new ManualClock('2026-06-01T12:00:00.000Z');
    const runner = new ConnectorRunner({ clock });

    let calls = 0;
    let upstreamLimited = true;
    const adapter: ConnectorAdapter = {
      id: 'fixture-429',
      name: 'Fixture Upstream 429',
      rateLimit: { maxRequests: 10, windowMs: 60_000, maxRetryAfterMs: 30_000 },
      async fetch(_req, ctx) {
        calls += 1;
        if (upstreamLimited) {
          throw new ConnectorFailure({
            code: 'rate_limited',
            message: '429 Too Many Requests',
            statusCode: 429,
            retryAfterMs: 120_000, // Exceeds maxRetryAfterMs, must be capped at 30_000.
          });
        }
        return { observations: [makeFixtureObservation(ctx.retrievedAt)] };
      },
    };

    const first = await runner.fetch(adapter, { seriesId: 'UNRATE' });
    expect(first.status).toBe('missing');
    expect(calls).toBe(1);

    // 15 seconds later: still inside capped 30s cooldown -> adapter skipped.
    clock.advance(15_000);
    const duringCooldown = await runner.fetch(adapter, { seriesId: 'UNRATE' });
    expect(duringCooldown.status).toBe('missing');
    expect(calls).toBe(1);
    if (duringCooldown.status === 'missing') {
      expect(duringCooldown.error.code).toBe('rate_limited');
      expect(duringCooldown.error.retryAfterMs).toBe(15_000);
    }

    // 15 more seconds (30s total): cooldown expired -> adapter called again.
    upstreamLimited = false;
    clock.advance(15_000);
    const recovered = await runner.fetch(adapter, { seriesId: 'UNRATE' });
    expect(recovered.status).toBe('live');
    expect(calls).toBe(2);
  });

  it('loads healthy sources in a batch even when another source fails or is rate limited', async () => {
    const clock = new ManualClock('2026-06-01T12:00:00.000Z');
    const runner = new ConnectorRunner({ clock });

    const healthyAdapter: ConnectorAdapter = {
      id: 'source-a',
      name: 'Source A',
      async fetch(req, ctx) {
        return { observations: [makeFixtureObservation(ctx.retrievedAt, { seriesId: req.seriesId })] };
      },
    };

    let bFails = false;
    const fallbackAdapter: ConnectorAdapter = {
      id: 'source-b',
      name: 'Source B',
      async fetch(req, ctx) {
        if (bFails) {
          throw new ConnectorFailure({ code: 'timeout', message: 'Request timed out' });
        }
        return { observations: [makeFixtureObservation(ctx.retrievedAt, { seriesId: req.seriesId })] };
      },
    };

    const brokenAdapter: ConnectorAdapter = {
      id: 'source-c',
      name: 'Source C',
      async fetch() {
        throw new ConnectorFailure({ code: 'upstream_error', message: '500 Internal Error' });
      },
    };

    // Prime cache for Source B.
    await runner.fetch(fallbackAdapter, { seriesId: 'CPI' });
    bFails = true;
    clock.advance(2 * DAY_MS);

    const batch = await runner.fetchBatch([
      { adapter: healthyAdapter, request: { seriesId: 'GDP' } },
      { adapter: fallbackAdapter, request: { seriesId: 'CPI' } },
      { adapter: brokenAdapter, request: { seriesId: 'PCE' } },
    ]);

    expect(batch.liveCount).toBe(1);
    expect(batch.cachedFallbackCount).toBe(1);
    expect(batch.missingCount).toBe(1);
    expect(batch.results[0].status).toBe('live');
    expect(batch.results[1].status).toBe('cached_fallback');
    expect(batch.results[2].status).toBe('missing');
  });

  it('validates requests before invoking the adapter', async () => {
    const runner = new ConnectorRunner();
    let called = false;
    const adapter: ConnectorAdapter = {
      id: 'source-x',
      name: 'Source X',
      async fetch(_req: ConnectorRequest, _ctx: ConnectorFetchContext) {
        called = true;
        return { observations: [] };
      },
    };

    const blank = await runner.fetch(adapter, { seriesId: '   ' });
    expect(blank.status).toBe('missing');
    expect(called).toBe(false);

    const inverted = await runner.fetch(adapter, {
      seriesId: 'GDP',
      period: { start: '2026-12-31', end: '2026-01-01' },
    });
    expect(inverted.status).toBe('missing');
    expect(called).toBe(false);

    const malformedDate = await runner.fetch(adapter, {
      seriesId: 'GDP',
      period: { start: '2026-02-30' },
    });
    expect(malformedDate.status).toBe('missing');
    expect(called).toBe(false);
  });

  it('enforces upstream 429 cooldowns even when adapter has no static rateLimit config', async () => {
    const clock = new ManualClock('2026-06-01T12:00:00.000Z');
    const runner = new ConnectorRunner({ clock });

    let calls = 0;
    let shouldLimit = true;
    const adapter: ConnectorAdapter = {
      id: 'fixture-429-no-config',
      name: 'Fixture Upstream Only',
      async fetch(_req, ctx) {
        calls += 1;
        if (shouldLimit) {
          throw new ConnectorFailure({
            code: 'rate_limited',
            message: '429 Too Many Requests',
            statusCode: 429,
            retryAfterMs: 20_000,
          });
        }
        return { observations: [makeFixtureObservation(ctx.retrievedAt)] };
      },
    };

    expect((await runner.fetch(adapter, { seriesId: 'UNRATE' })).status).toBe('missing');
    expect(calls).toBe(1);

    clock.advance(10_000);
    const blocked = await runner.fetch(adapter, { seriesId: 'UNRATE' });
    expect(blocked.status).toBe('missing');
    expect(calls).toBe(1);
    if (blocked.status === 'missing') {
      expect(blocked.error.code).toBe('rate_limited');
      expect(blocked.error.retryAfterMs).toBe(10_000);
    }

    shouldLimit = false;
    clock.advance(10_000);
    expect((await runner.fetch(adapter, { seriesId: 'UNRATE' })).status).toBe('live');
    expect(calls).toBe(2);
  });

  it('evaluates 7-day fallback against post-failure time when clock crosses boundary during fetch', async () => {
    const clock = new ManualClock('2026-06-01T00:00:00.000Z');
    const runner = new ConnectorRunner({ clock });

    let slowFail = false;
    const adapter: ConnectorAdapter = {
      id: 'fixture-slow-fail',
      name: 'Fixture Slow Fail',
      async fetch(_req, ctx) {
        if (slowFail) {
          // Simulate a hanging request that times out 2 seconds later, crossing the 7-day boundary.
          clock.advance(2_000);
          throw new ConnectorFailure({ code: 'timeout', message: 'Request timed out' });
        }
        return { observations: [makeFixtureObservation(ctx.retrievedAt)] };
      },
    };

    await runner.fetch(adapter, { seriesId: 'UNRATE' });
    slowFail = true;
    // Start 1 second before the 7-day limit; failure happens 1 second after.
    clock.advance(MAX_OUTAGE_FALLBACK_AGE_MS - 1_000);

    const result = await runner.fetch(adapter, { seriesId: 'UNRATE' });
    expect(result.status).toBe('missing');
    if (result.status === 'missing') {
      expect(result.staleCacheExpired).toBe(true);
    }
  });

  it('isolates an invalid rateLimitOverride inside fetchBatch without rejecting other calls', async () => {
    const clock = new ManualClock('2026-06-01T12:00:00.000Z');
    const runner = new ConnectorRunner({ clock });

    const goodAdapter: ConnectorAdapter = {
      id: 'good',
      name: 'Good Source',
      async fetch(_req, ctx) {
        return { observations: [makeFixtureObservation(ctx.retrievedAt)] };
      },
    };

    const batch = await runner.fetchBatch([
      { adapter: goodAdapter, request: { seriesId: 'GDP' } },
      {
        adapter: goodAdapter,
        request: { seriesId: 'CPI' },
        rateLimitOverride: { maxRequests: 0, windowMs: 1000 },
      },
    ]);

    expect(batch.liveCount).toBe(1);
    expect(batch.missingCount).toBe(1);
    expect(batch.results[0].status).toBe('live');
    expect(batch.results[1].status).toBe('missing');
    if (batch.results[1].status === 'missing') {
      expect(batch.results[1].error.code).toBe('invalid_request');
    }
  });
});

describe('Connector error redaction and normalization', () => {
  it('redacts query credentials, headers, standalone assignments, bearer tokens, and URL userinfo from errors', () => {
    const raw =
      'Failed GET https://user:secret@api.example.com/v1?api_key=abc123&access_token=xyz999 x-api-key: hdr456 Ocp-Apim-Subscription-Key: sub789 api_key=prose000 Authorization: Bearer eyJhbGciOi.payload.sig';
    const redacted = redactSecrets(raw);

    expect(redacted).not.toContain('secret');
    expect(redacted).not.toContain('abc123');
    expect(redacted).not.toContain('xyz999');
    expect(redacted).not.toContain('hdr456');
    expect(redacted).not.toContain('sub789');
    expect(redacted).not.toContain('prose000');
    expect(redacted).not.toContain('eyJhbGciOi');
    expect(redacted).toContain('[redacted]');
  });

  it('normalizes AbortError to retryable timeout', () => {
    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    const normalized = normalizeConnectorError(abortErr);

    expect(normalized.code).toBe('timeout');
    expect(normalized.retryable).toBe(true);
  });
});

describe('Connector cache and rate-limiter helpers', () => {
  it('produces identical cache keys regardless of params key insertion order or empty period', () => {
    const k1 = buildConnectorCacheKey('fred', {
      seriesId: 'GDP',
      params: { frequency: 'q', units: 'lin' },
    });
    const k2 = buildConnectorCacheKey('fred', {
      seriesId: 'GDP',
      period: {},
      params: { units: 'lin', frequency: 'q' },
    });
    expect(k1).toBe(k2);
  });

  it('evicts the least recently used entry when InMemoryConnectorCache exceeds capacity', () => {
    const cache = new InMemoryConnectorCache(2);
    const makeEntry = (seriesId: string) => ({
      sourceId: 's',
      sourceName: 'S',
      seriesId,
      retrievedAt: '2026-06-01T00:00:00.000Z',
      observations: [],
    });

    cache.set('k1', makeEntry('A'));
    cache.set('k2', makeEntry('B'));
    // Touch k1 so k2 becomes oldest.
    expect(cache.get('k1')?.seriesId).toBe('A');
    cache.set('k3', makeEntry('C'));

    expect(cache.size).toBe(2);
    expect(cache.get('k2')).toBeNull();
    expect(cache.get('k1')?.seriesId).toBe('A');
    expect(cache.get('k3')?.seriesId).toBe('C');
  });

  it('rejects clock-skewed future cache entries in evaluateFallbackEligibility', () => {
    const nowMs = Date.parse('2026-06-01T00:00:00.000Z');
    const evaluation = evaluateFallbackEligibility(
      {
        sourceId: 's',
        sourceName: 'S',
        seriesId: 'A',
        retrievedAt: '2026-06-02T00:00:00.000Z',
        observations: [makeFixtureObservation('2026-06-02T00:00:00.000Z')],
      },
      nowMs
    );
    expect(evaluation.eligible).toBe(false);
    if (!evaluation.eligible) {
      expect(evaluation.expired).toBe(false);
    }
  });

  it('rejects invalid rate-limit configuration', () => {
    const limiter = new SlidingWindowRateLimiter();
    expect(() => limiter.consume('s', { maxRequests: 0, windowMs: 1000 })).toThrow(RangeError);
    expect(() => limiter.consume('s', { maxRequests: 1, windowMs: 0 })).toThrow(RangeError);
  });
});
