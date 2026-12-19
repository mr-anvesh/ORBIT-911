import type { ResponderDutyStatus, SeqNumber, UnitId } from '@orbit/contracts';
import {
  CoordinatesSchema,
  ResponderDutyStatusSchema,
  parseSeqNumber,
  parseUnitId,
} from '@orbit/contracts';
import { unitStateKey } from './keys.js';
import type { RedisCommandClient } from './types.js';
import {
  assertIsoDatetime,
  internalRedisError,
  parseFiniteNumberFromRedis,
  parseNonNegativeIntFromRedis,
  parsePositiveInt,
} from './types.js';

export type UnitStateRedisClient = Pick<RedisCommandClient, 'eval' | 'hgetall'>;

export const DEFAULT_UNIT_STATE_TTL_SECONDS = 60;

/**
 * Atomic Lua script enforcing monotonic `seq` updates (`incomingSeq > lastSeq`)
 * on `orbit:unit:state:{unitId}` with hash fields `{lat, lng, seq, observedAt, status}`
 * and TTL refresh on accepted writes.
 */
export const UPDATE_UNIT_STATE_IF_NEWER_LUA = `
local key = KEYS[1]
local incomingSeq = tonumber(ARGV[3])
local existingSeqRaw = redis.call('HGET', key, 'seq')
if existingSeqRaw ~= false and existingSeqRaw ~= nil then
  local existingSeq = tonumber(existingSeqRaw)
  if existingSeq ~= nil and incomingSeq <= existingSeq then
    return {0, existingSeqRaw}
  end
end
redis.call('HSET', key,
  'lat', ARGV[1],
  'lng', ARGV[2],
  'seq', ARGV[3],
  'observedAt', ARGV[4],
  'status', ARGV[5]
)
local ttl = tonumber(ARGV[6])
if ttl ~= nil and ttl > 0 then
  redis.call('EXPIRE', key, ttl)
end
return {1, ARGV[3]}
`.trim();

export interface UpdateUnitStateInput {
  readonly unitId: UnitId;
  readonly lat: number;
  readonly lng: number;
  readonly seq: SeqNumber;
  readonly observedAt: string;
  readonly status: ResponderDutyStatus;
  readonly ttlSeconds?: number;
}

export interface UnitState {
  readonly unitId: UnitId;
  readonly lat: number;
  readonly lng: number;
  readonly seq: SeqNumber;
  readonly observedAt: string;
  readonly status: ResponderDutyStatus;
}

export type UpdateUnitStateResult =
  | { readonly accepted: true; readonly seq: SeqNumber }
  | { readonly accepted: false; readonly reason: 'stale_seq'; readonly lastSeq: SeqNumber };

function parseLuaUpdateResult(raw: unknown): UpdateUnitStateResult {
  if (!Array.isArray(raw) || raw.length < 2) {
    throw internalRedisError('Malformed Lua result from updateUnitStateIfNewer', { raw });
  }

  const flag = parseNonNegativeIntFromRedis(raw[0], 'updateUnitState flag');
  const seqNum = parseSeqNumber(parseNonNegativeIntFromRedis(raw[1], 'updateUnitState seq'));

  if (flag === 1) {
    return { accepted: true, seq: seqNum };
  }
  if (flag === 0) {
    return { accepted: false, reason: 'stale_seq', lastSeq: seqNum };
  }

  throw internalRedisError('Unexpected flag from updateUnitStateIfNewer Lua script', { flag });
}

/**
 * Atomically updates a responder unit's live state hash if `seq` is strictly greater
 * than the currently stored `seq`. Rejects stale or duplicate out-of-order fixes.
 */
export async function updateUnitStateIfNewer(
  client: UnitStateRedisClient,
  input: UpdateUnitStateInput
): Promise<UpdateUnitStateResult> {
  const key = unitStateKey(input.unitId);
  const coords = CoordinatesSchema.parse({ lat: input.lat, lng: input.lng });
  const seq = parseSeqNumber(input.seq);
  const status = ResponderDutyStatusSchema.parse(input.status);
  const observedAt = assertIsoDatetime(input.observedAt, 'observedAt');

  const ttlSeconds =
    input.ttlSeconds !== undefined
      ? parsePositiveInt(input.ttlSeconds, 'ttlSeconds')
      : DEFAULT_UNIT_STATE_TTL_SECONDS;

  const raw = await client.eval(
    UPDATE_UNIT_STATE_IF_NEWER_LUA,
    1,
    key,
    String(coords.lat),
    String(coords.lng),
    String(seq),
    observedAt,
    status,
    String(ttlSeconds)
  );

  return parseLuaUpdateResult(raw);
}

/**
 * Reads and validates the current responder state hash, returning `null` if absent or expired.
 */
export async function getUnitState(
  client: Pick<UnitStateRedisClient, 'hgetall'>,
  unitId: UnitId
): Promise<UnitState | null> {
  const validUnitId = parseUnitId(unitId);
  const raw = await client.hgetall(unitStateKey(validUnitId));
  if (Object.keys(raw).length === 0) {
    return null;
  }

  const lat = parseFiniteNumberFromRedis(raw['lat'], 'unitState.lat');
  const lng = parseFiniteNumberFromRedis(raw['lng'], 'unitState.lng');
  const coords = CoordinatesSchema.parse({ lat, lng });
  const seq = parseSeqNumber(parseNonNegativeIntFromRedis(raw['seq'], 'unitState.seq'));
  const observedAt = raw['observedAt'];
  if (typeof observedAt !== 'string' || observedAt.length === 0) {
    throw internalRedisError('Missing observedAt in unitState hash');
  }
  const parsedStatus = ResponderDutyStatusSchema.safeParse(raw['status']);
  if (!parsedStatus.success) {
    throw internalRedisError('Invalid status in unitState hash', { status: raw['status'] });
  }

  return {
    unitId: validUnitId,
    lat: coords.lat,
    lng: coords.lng,
    seq,
    observedAt,
    status: parsedStatus.data,
  };
}
