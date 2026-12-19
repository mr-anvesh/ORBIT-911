import type { IdempotencyKey } from '@orbit/contracts';
import { idempotencyKey } from './keys.js';
import type { RedisCommandClient } from './types.js';
import {
  internalRedisError,
  parseJsonRecord,
  parseNonNegativeIntFromRedis,
  parsePositiveInt,
} from './types.js';

export type IdempotencyRedisClient = Pick<RedisCommandClient, 'eval' | 'set' | 'del'>;

export const DEFAULT_IDEMPOTENCY_TTL_SECONDS = 86_400;

/**
 * Atomic Lua script implementing `SET NX EX` semantics while returning any pre-existing record
 * in a single round-trip.
 */
export const CLAIM_IDEMPOTENCY_LUA = `
local existing = redis.call('GET', KEYS[1])
if existing ~= false and existing ~= nil then
  return {0, existing}
end
redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]))
return {1, ARGV[1]}
`.trim();

interface InProgressRecord {
  readonly state: 'in_progress';
  readonly requestHash?: string;
  readonly createdAt: string;
}

interface CompletedRecord {
  readonly state: 'completed';
  readonly requestHash?: string;
  readonly responseStatus: number;
  readonly responseBody: unknown;
  readonly completedAt: string;
}

type StoredIdempotencyRecord = InProgressRecord | CompletedRecord;

export interface ClaimIdempotencyInput {
  readonly route: string;
  readonly key: IdempotencyKey | string;
  readonly requestHash?: string;
  readonly ttlSeconds?: number;
  readonly nowIso?: string;
}

export interface CompleteIdempotencyInput {
  readonly route: string;
  readonly key: IdempotencyKey | string;
  readonly requestHash?: string;
  readonly responseStatus: number;
  readonly responseBody: unknown;
  readonly ttlSeconds?: number;
  readonly nowIso?: string;
}

export interface ReleaseIdempotencyInput {
  readonly route: string;
  readonly key: IdempotencyKey | string;
}

export type ClaimIdempotencyResult =
  | { readonly status: 'acquired' }
  | { readonly status: 'in_progress' }
  | {
      readonly status: 'completed';
      readonly responseStatus: number;
      readonly responseBody: unknown;
      readonly completedAt: string;
    }
  | { readonly status: 'conflict'; readonly existingRequestHash: string };

function parseStoredIdempotencyRecord(rawJson: string): StoredIdempotencyRecord {
  const rec = parseJsonRecord(rawJson, 'idempotency');
  const state = rec['state'];
  const requestHash = typeof rec['requestHash'] === 'string' ? rec['requestHash'] : undefined;

  if (state === 'in_progress') {
    const createdAt = rec['createdAt'];
    if (typeof createdAt !== 'string' || createdAt.length === 0) {
      throw internalRedisError('Missing createdAt in in_progress idempotency record');
    }
    return {
      state: 'in_progress',
      createdAt,
      ...(requestHash !== undefined ? { requestHash } : {}),
    };
  }

  if (state === 'completed') {
    const responseStatus = rec['responseStatus'];
    const completedAt = rec['completedAt'];
    if (
      typeof responseStatus !== 'number' ||
      !Number.isSafeInteger(responseStatus) ||
      typeof completedAt !== 'string' ||
      completedAt.length === 0
    ) {
      throw internalRedisError('Malformed completed idempotency record');
    }
    return {
      state: 'completed',
      responseStatus,
      responseBody: rec['responseBody'],
      completedAt,
      ...(requestHash !== undefined ? { requestHash } : {}),
    };
  }

  throw internalRedisError('Unknown idempotency record state in Redis', { state });
}

/**
 * Atomically claims an idempotency key for `(route, key)`.
 * Returns `'acquired'` for first execution, `'in_progress'` for concurrent duplicates,
 * `'completed'` for replays, or `'conflict'` if `requestHash` differs from the original payload.
 */
export async function claimIdempotencyKey(
  client: Pick<IdempotencyRedisClient, 'eval'>,
  input: ClaimIdempotencyInput
): Promise<ClaimIdempotencyResult> {
  const redisKey = idempotencyKey(input.route, input.key);
  const ttl =
    input.ttlSeconds !== undefined
      ? parsePositiveInt(input.ttlSeconds, 'ttlSeconds')
      : DEFAULT_IDEMPOTENCY_TTL_SECONDS;
  const createdAt = input.nowIso ?? new Date().toISOString();

  const initialRecord: InProgressRecord = {
    state: 'in_progress',
    createdAt,
    ...(input.requestHash !== undefined ? { requestHash: input.requestHash } : {}),
  };

  const raw = await client.eval(
    CLAIM_IDEMPOTENCY_LUA,
    1,
    redisKey,
    JSON.stringify(initialRecord),
    String(ttl)
  );

  if (!Array.isArray(raw) || raw.length < 2 || typeof raw[1] !== 'string') {
    throw internalRedisError('Malformed Lua result from claimIdempotencyKey', { raw });
  }

  const acquiredFlag = parseNonNegativeIntFromRedis(raw[0], 'idempotency.acquired');
  if (acquiredFlag === 1) {
    return { status: 'acquired' };
  }
  if (acquiredFlag !== 0) {
    throw internalRedisError('Unexpected flag from claimIdempotencyKey Lua script', {
      acquiredFlag,
    });
  }

  const existing = parseStoredIdempotencyRecord(raw[1]);
  if (
    input.requestHash !== undefined &&
    existing.requestHash !== undefined &&
    existing.requestHash !== input.requestHash
  ) {
    return {
      status: 'conflict',
      existingRequestHash: existing.requestHash,
    };
  }

  if (existing.state === 'in_progress') {
    return { status: 'in_progress' };
  }

  return {
    status: 'completed',
    responseStatus: existing.responseStatus,
    responseBody: existing.responseBody,
    completedAt: existing.completedAt,
  };
}

/**
 * Records the final response payload for an acquired idempotency key so retries replay deterministically.
 */
export async function completeIdempotencyKey(
  client: Pick<IdempotencyRedisClient, 'set'>,
  input: CompleteIdempotencyInput
): Promise<void> {
  const redisKey = idempotencyKey(input.route, input.key);
  const ttl =
    input.ttlSeconds !== undefined
      ? parsePositiveInt(input.ttlSeconds, 'ttlSeconds')
      : DEFAULT_IDEMPOTENCY_TTL_SECONDS;
  const responseStatus = parsePositiveInt(input.responseStatus, 'responseStatus');
  const completedAt = input.nowIso ?? new Date().toISOString();

  const completedRecord: CompletedRecord = {
    state: 'completed',
    responseStatus,
    responseBody: input.responseBody,
    completedAt,
    ...(input.requestHash !== undefined ? { requestHash: input.requestHash } : {}),
  };

  await client.set(redisKey, JSON.stringify(completedRecord), 'EX', ttl);
}

/**
 * Releases an in-progress idempotency key when an operation fails before committing.
 */
export async function releaseIdempotencyKey(
  client: Pick<IdempotencyRedisClient, 'del'>,
  input: ReleaseIdempotencyInput
): Promise<number> {
  const redisKey = idempotencyKey(input.route, input.key);
  return client.del(redisKey);
}
