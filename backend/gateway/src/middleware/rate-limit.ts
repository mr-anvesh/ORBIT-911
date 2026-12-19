import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { getRequestAuth } from '@orbit/auth-middleware';
import { DomainError } from '@orbit/contracts';
import type { Logger } from '@orbit/observability';
import { checkRateLimit, type RateLimitRedisClient, type RateLimitResult } from '@orbit/redis';

export interface RateLimitMiddlewareOptions {
  readonly scope: string;
  readonly limit: number;
  readonly windowMs: number;
  readonly redis?: RateLimitRedisClient;
  readonly logger?: Logger;
  readonly keyGenerator?: (req: Request) => string;
  readonly now?: () => number;
}

class InMemorySlidingWindowLimiter {
  private readonly buckets = new Map<string, number[]>();

  public check(key: string, limit: number, windowMs: number, nowMs: number): RateLimitResult {
    const windowStart = nowMs - windowMs;
    const existing = this.buckets.get(key) ?? [];
    const active = existing.filter((timestamp) => timestamp > windowStart);

    if (active.length >= limit) {
      this.buckets.set(key, active);
      const oldest = active[0] ?? nowMs;
      const resetAtMs = oldest + windowMs;
      const retryAfterMs = Math.max(0, resetAtMs - nowMs);
      return {
        allowed: false,
        limit,
        currentCount: active.length,
        remaining: 0,
        resetAtMs,
        retryAfterMs,
      };
    }

    active.push(nowMs);
    this.buckets.set(key, active);
    const oldest = active[0] ?? nowMs;
    return {
      allowed: true,
      limit,
      currentCount: active.length,
      remaining: Math.max(0, limit - active.length),
      resetAtMs: oldest + windowMs,
      retryAfterMs: 0,
    };
  }
}

function sanitizePrincipalSegment(raw: string): string {
  let result = '';
  for (const ch of raw.trim()) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f || ch === '{' || ch === '}' || /\s/.test(ch)) {
      result += '_';
    } else {
      result += ch;
    }
  }
  return result.length > 0 ? result : 'anonymous';
}

function defaultPrincipalId(req: Request): string {
  const auth = getRequestAuth(req);
  if (auth !== undefined) {
    return `user:${auth.sub}`;
  }
  const ip = req.ip ?? req.socket.remoteAddress ?? 'anonymous';
  return sanitizePrincipalSegment(ip);
}

function applyRateLimitHeaders(res: Response, result: RateLimitResult): void {
  res.setHeader('X-RateLimit-Limit', String(result.limit));
  res.setHeader('X-RateLimit-Remaining', String(result.remaining));
  res.setHeader('X-RateLimit-Reset', String(Math.ceil(result.resetAtMs / 1000)));
  if (!result.allowed) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))));
  }
}

/**
 * Sliding-window rate-limiting middleware backed by `@orbit/redis` `checkRateLimit`,
 * with an in-memory sliding-window fallback when Redis is not configured and graceful fail-open on Redis errors.
 */
export function createRateLimitMiddleware(options: RateLimitMiddlewareOptions): RequestHandler {
  const inMemoryLimiter = new InMemorySlidingWindowLimiter();
  const now = options.now ?? Date.now;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const rawPrincipal = options.keyGenerator ? options.keyGenerator(req) : defaultPrincipalId(req);
    const principalId = sanitizePrincipalSegment(rawPrincipal);
    const nowMs = now();

    let result: RateLimitResult;

    if (options.redis !== undefined) {
      try {
        result = await checkRateLimit(options.redis, {
          scope: options.scope,
          principalId,
          limit: options.limit,
          windowMs: options.windowMs,
          nowMs,
        });
      } catch (error) {
        const log = req.log ?? options.logger;
        log?.warn(
          { err: error, scope: options.scope, principalId },
          'Redis rate limit check failed; failing open'
        );
        next();
        return;
      }
    } else {
      result = inMemoryLimiter.check(
        `${options.scope}:${principalId}`,
        options.limit,
        options.windowMs,
        nowMs
      );
    }

    applyRateLimitHeaders(res, result);

    if (!result.allowed) {
      throw new DomainError({
        code: 'RATE_LIMITED',
        message: 'Rate limit exceeded',
        details: {
          scope: options.scope,
          limit: result.limit,
          retryAfterMs: result.retryAfterMs,
        },
      });
    }

    next();
  };
}
