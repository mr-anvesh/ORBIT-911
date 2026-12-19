import { rateLimitClusterKeys } from './keys.js';
import type { RedisCommandClient } from './types.js';
import { internalRedisError, parseNonNegativeIntFromRedis, parsePositiveInt } from './types.js';

export type RateLimitRedisClient = Pick<RedisCommandClient, 'eval'>;

/**
 * Cluster-safe Lua sliding-window rate limiter.
 * Both `KEYS[1]` (`windowKey`) and `KEYS[2]` (`seqKey`) share the `{scope:principalId}` hash tag
 * so Redis Cluster routes them to the same hash slot and avoids CROSSSLOT errors.
 */
export const SLIDING_WINDOW_RATE_LIMIT_LUA = `
local windowKey = KEYS[1]
local seqKey = KEYS[2]
local nowMs = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local windowStart = nowMs - windowMs

redis.call('ZREMRANGEBYSCORE', windowKey, '-inf', windowStart)
local currentCount = redis.call('ZCARD', windowKey)

if currentCount >= limit then
  local oldest = redis.call('ZRANGE', windowKey, 0, 0, 'WITHSCORES')
  local resetAtMs = nowMs + windowMs
  if oldest[2] ~= nil then
    resetAtMs = tonumber(oldest[2]) + windowMs
  end
  local retryAfterMs = math.max(0, resetAtMs - nowMs)
  return {0, currentCount, 0, resetAtMs, retryAfterMs}
end

local seq = redis.call('INCR', seqKey)
local member = tostring(nowMs) .. ':' .. tostring(seq)
redis.call('ZADD', windowKey, nowMs, member)
redis.call('PEXPIRE', windowKey, windowMs)
redis.call('PEXPIRE', seqKey, windowMs)

local newCount = currentCount + 1
local remaining = math.max(0, limit - newCount)
local oldest = redis.call('ZRANGE', windowKey, 0, 0, 'WITHSCORES')
local resetAtMs = nowMs + windowMs
if oldest[2] ~= nil then
  resetAtMs = tonumber(oldest[2]) + windowMs
end

return {1, newCount, remaining, resetAtMs, 0}
`.trim();

export interface CheckRateLimitInput {
  readonly scope: string;
  readonly principalId: string;
  readonly limit: number;
  readonly windowMs: number;
  readonly nowMs?: number;
}

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly currentCount: number;
  readonly resetAtMs: number;
  readonly retryAfterMs: number;
}

function parseRateLimitLuaResult(raw: unknown, limit: number): RateLimitResult {
  if (!Array.isArray(raw) || raw.length < 5) {
    throw internalRedisError('Malformed Lua result from checkRateLimit', { raw });
  }

  const allowedFlag = parseNonNegativeIntFromRedis(raw[0], 'rateLimit.allowed');
  if (allowedFlag !== 0 && allowedFlag !== 1) {
    throw internalRedisError('Unexpected allowed flag from rateLimit Lua script', { allowedFlag });
  }

  return {
    allowed: allowedFlag === 1,
    limit,
    currentCount: parseNonNegativeIntFromRedis(raw[1], 'rateLimit.currentCount'),
    remaining: parseNonNegativeIntFromRedis(raw[2], 'rateLimit.remaining'),
    resetAtMs: parseNonNegativeIntFromRedis(raw[3], 'rateLimit.resetAtMs'),
    retryAfterMs: parseNonNegativeIntFromRedis(raw[4], 'rateLimit.retryAfterMs'),
  };
}

/**
 * Evaluates a sliding-window rate limit atomically in Redis/Valkey using Cluster hash-tagged keys.
 */
export async function checkRateLimit(
  client: RateLimitRedisClient,
  input: CheckRateLimitInput
): Promise<RateLimitResult> {
  const limit = parsePositiveInt(input.limit, 'limit');
  const windowMs = parsePositiveInt(input.windowMs, 'windowMs');
  const nowMs = input.nowMs !== undefined ? parsePositiveInt(input.nowMs, 'nowMs') : Date.now();
  const keys = rateLimitClusterKeys(input.scope, input.principalId);

  const raw = await client.eval(
    SLIDING_WINDOW_RATE_LIMIT_LUA,
    2,
    keys.windowKey,
    keys.seqKey,
    String(nowMs),
    String(windowMs),
    String(limit)
  );

  return parseRateLimitLuaResult(raw, limit);
}
