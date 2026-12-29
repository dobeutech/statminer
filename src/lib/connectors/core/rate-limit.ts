import { systemClock } from './types';
import type { Clock, ConnectorRateLimiter, RateLimitConfig, RateLimitDecision } from './types';

export const DEFAULT_MAX_RETRY_AFTER_MS = 5 * 60 * 1000;

interface SourceWindowState {
  timestamps: number[];
  blockedUntilMs: number;
}

/**
 * Clock-controlled per-source sliding-window rate limiter with upstream cooldown support.
 * Never sleeps; returns a bounded retryAfterMs so callers can immediately evaluate cache fallback.
 */
export class SlidingWindowRateLimiter implements ConnectorRateLimiter {
  private readonly clock: Clock;
  private readonly sources = new Map<string, SourceWindowState>();

  constructor(clock: Clock = systemClock) {
    this.clock = clock;
  }

  consume(sourceId: string, config?: RateLimitConfig): RateLimitDecision {
    const nowMs = this.clock.now();
    const state = this.getOrCreate(sourceId);
    const maxRetryCap =
      config?.maxRetryAfterMs && Number.isFinite(config.maxRetryAfterMs) && config.maxRetryAfterMs > 0
        ? config.maxRetryAfterMs
        : DEFAULT_MAX_RETRY_AFTER_MS;

    if (state.blockedUntilMs > nowMs) {
      const retryAfterMs = Math.min(state.blockedUntilMs - nowMs, maxRetryCap);
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs,
        resetAt: new Date(nowMs + retryAfterMs).toISOString(),
      };
    }

    if (!config) {
      return {
        allowed: true,
        remaining: Number.POSITIVE_INFINITY,
        retryAfterMs: 0,
        resetAt: new Date(nowMs).toISOString(),
      };
    }

    if (!Number.isInteger(config.maxRequests) || config.maxRequests <= 0) {
      throw new RangeError('RateLimitConfig.maxRequests must be a positive integer');
    }
    if (!Number.isFinite(config.windowMs) || config.windowMs <= 0) {
      throw new RangeError('RateLimitConfig.windowMs must be a positive number');
    }

    const windowStart = nowMs - config.windowMs;
    // Drop expired entries and guard against backward clock skew.
    state.timestamps = state.timestamps.filter((ts) => ts > windowStart && ts <= nowMs);

    if (state.timestamps.length >= config.maxRequests) {
      const oldestInWindow = Math.min(...state.timestamps);
      const resetAtMs = oldestInWindow + config.windowMs;
      const retryAfterMs = Math.max(1, resetAtMs - nowMs);
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs,
        resetAt: new Date(resetAtMs).toISOString(),
      };
    }

    state.timestamps.push(nowMs);
    const remaining = Math.max(0, config.maxRequests - state.timestamps.length);
    const oldestInWindow = Math.min(...state.timestamps);
    const resetAtMs = oldestInWindow + config.windowMs;
    return {
      allowed: true,
      remaining,
      retryAfterMs: 0,
      resetAt: new Date(resetAtMs).toISOString(),
    };
  }

  recordUpstreamLimit(
    sourceId: string,
    retryAfterMs: number,
    maxRetryAfterMs: number = DEFAULT_MAX_RETRY_AFTER_MS
  ): void {
    const safeCap =
      Number.isFinite(maxRetryAfterMs) && maxRetryAfterMs > 0
        ? maxRetryAfterMs
        : DEFAULT_MAX_RETRY_AFTER_MS;
    const boundedWait =
      Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? Math.min(retryAfterMs, safeCap)
        : 0;

    if (boundedWait === 0) {
      return;
    }

    const nowMs = this.clock.now();
    const state = this.getOrCreate(sourceId);
    state.blockedUntilMs = Math.max(state.blockedUntilMs, nowMs + boundedWait);
  }

  private getOrCreate(sourceId: string): SourceWindowState {
    let state = this.sources.get(sourceId);
    if (!state) {
      state = { timestamps: [], blockedUntilMs: 0 };
      this.sources.set(sourceId, state);
    }
    return state;
  }
}
