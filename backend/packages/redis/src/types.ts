import type { Cluster, Redis, RedisKey, RedisValue } from 'ioredis';
import { DomainError } from '@orbit/contracts';

/**
 * Concrete ioredis client union returned by {@link createRedisClient}.
 */
export type OrbitRedisClient = Redis | Cluster;

/**
 * Minimal structural command interface satisfied by both `ioredis` `Redis` and `Cluster`
 * instances as well as typed in-memory test stubs.
 */
export interface RedisCommandClient {
  ping(): Promise<string>;
  get(key: RedisKey): Promise<string | null>;
  set(key: RedisKey, value: string | Buffer | number, ...args: RedisValue[]): Promise<unknown>;
  setex(key: RedisKey, seconds: number | string, value: string | Buffer | number): Promise<string>;
  del(...keys: RedisKey[]): Promise<number>;
  hgetall(key: RedisKey): Promise<Record<string, string>>;
  geoadd(key: RedisKey, ...args: RedisValue[]): Promise<number>;
  geosearch(key: RedisKey, ...args: RedisValue[]): Promise<unknown[]>;
  zrem(key: RedisKey, ...members: (string | Buffer | number)[]): Promise<number>;
  xadd(key: RedisKey, ...args: RedisValue[]): Promise<string | null>;
  xgroup(...args: RedisValue[]): Promise<unknown>;
  xreadgroup(...args: RedisValue[]): Promise<unknown[] | null>;
  xack(
    key: RedisKey,
    group: string | Buffer,
    ...ids: (string | Buffer | number)[]
  ): Promise<number>;
  publish(channel: string | Buffer, message: string | Buffer): Promise<number>;
  eval(
    script: string | Buffer,
    numkeys: number | string,
    ...args: (string | Buffer | number)[]
  ): Promise<unknown>;
}

/**
 * Minimal structural Pub/Sub subscriber interface satisfied by `ioredis` clients and test stubs.
 */
export interface RedisSubscriberClient {
  subscribe(...channels: (string | Buffer)[]): Promise<unknown>;
  unsubscribe(...channels: (string | Buffer)[]): Promise<unknown>;
  on(event: 'message', listener: (channel: string, message: string) => void): unknown;
  off(event: 'message', listener: (channel: string, message: string) => void): unknown;
}

export function validationError(message: string, details?: Record<string, unknown>): DomainError {
  return new DomainError({
    code: 'VALIDATION_ERROR',
    message,
    details,
  });
}

export function internalRedisError(
  message: string,
  details?: Record<string, unknown>,
  cause?: unknown
): DomainError {
  return new DomainError({
    code: 'INTERNAL_ERROR',
    message,
    details,
    cause,
  });
}

export function parsePositiveInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw validationError(`Invalid ${label}: expected positive safe integer`, { value });
  }
  return value;
}

export function parsePositiveFiniteNumber(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw validationError(`Invalid ${label}: expected positive finite number`, { value });
  }
  return value;
}

export function assertIsoDatetime(value: string, label: string): string {
  if (value.trim().length === 0 || Number.isNaN(Date.parse(value))) {
    throw validationError(`Invalid ${label}: expected ISO-8601 datetime string`);
  }
  return value;
}

export function parseFiniteNumberFromRedis(raw: unknown, label: string): number {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
  if (!Number.isFinite(num)) {
    throw internalRedisError(`Invalid numeric value from Redis for ${label}`, { raw });
  }
  return num;
}

export function parseNonNegativeIntFromRedis(raw: unknown, label: string): number {
  const num = parseFiniteNumberFromRedis(raw, label);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw internalRedisError(`Invalid non-negative integer from Redis for ${label}`, { raw });
  }
  return num;
}

export function parseJsonRecord(raw: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw internalRedisError(`Malformed JSON in Redis for ${label}`, undefined, err);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw internalRedisError(`Expected JSON object in Redis for ${label}`);
  }
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed)) {
    result[k] = v;
  }
  return result;
}
