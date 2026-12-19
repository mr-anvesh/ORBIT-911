import type { Coordinates, JurisdictionId, ServiceType, UnitId } from '@orbit/contracts';
import { CoordinatesSchema, parseUnitId } from '@orbit/contracts';
import { geoIndexKey } from './keys.js';
import type { RedisCommandClient } from './types.js';
import {
  internalRedisError,
  parseFiniteNumberFromRedis,
  parsePositiveFiniteNumber,
  parsePositiveInt,
} from './types.js';

export type GeoRedisClient = Pick<RedisCommandClient, 'geoadd' | 'geosearch' | 'zrem'>;

export interface UpsertResponderGeoInput {
  readonly jurisdictionId: JurisdictionId;
  readonly serviceType: ServiceType;
  readonly unitId: UnitId;
  readonly coordinates: Coordinates;
}

export interface RemoveResponderGeoInput {
  readonly jurisdictionId: JurisdictionId;
  readonly serviceType: ServiceType;
  readonly unitId: UnitId;
}

export interface SearchNearestRespondersInput {
  readonly jurisdictionId: JurisdictionId;
  readonly serviceType: ServiceType;
  readonly center: Coordinates;
  readonly radiusMeters: number;
  readonly limit?: number;
  readonly sort?: 'ASC' | 'DESC';
}

export interface GeoResponderCandidate {
  readonly unitId: UnitId;
  readonly distanceMeters: number;
  readonly coordinates: Coordinates;
}

const DEFAULT_GEO_SEARCH_LIMIT = 10;

function parseGeoSearchCandidate(entry: unknown): GeoResponderCandidate {
  if (!Array.isArray(entry) || entry.length < 3) {
    throw internalRedisError('Malformed GEOSEARCH entry from Redis', { entry });
  }

  const rawMember: unknown = entry[0];
  const rawDistance: unknown = entry[1];
  const rawCoords: unknown = entry[2];

  const unitId = parseUnitId(rawMember);
  const distanceMeters = parseFiniteNumberFromRedis(rawDistance, 'geosearch distance');

  if (!Array.isArray(rawCoords) || rawCoords.length < 2) {
    throw internalRedisError('Malformed GEOSEARCH coordinates from Redis', { rawCoords });
  }

  const lng = parseFiniteNumberFromRedis(rawCoords[0], 'geosearch lng');
  const lat = parseFiniteNumberFromRedis(rawCoords[1], 'geosearch lat');
  const coordinates = CoordinatesSchema.parse({ lat, lng });

  return {
    unitId,
    distanceMeters,
    coordinates,
  };
}

/**
 * Adds or updates a responder unit's coordinates in the jurisdiction/service GEO index.
 * Note: Redis GEOADD expects longitude before latitude.
 */
export async function upsertResponderGeo(
  client: GeoRedisClient,
  input: UpsertResponderGeoInput
): Promise<number> {
  const key = geoIndexKey(input.jurisdictionId, input.serviceType);
  const unitId = parseUnitId(input.unitId);
  const coords = CoordinatesSchema.parse(input.coordinates);
  return client.geoadd(key, coords.lng, coords.lat, unitId);
}

/**
 * Removes a responder unit from the active jurisdiction/service GEO index.
 */
export async function removeResponderGeo(
  client: GeoRedisClient,
  input: RemoveResponderGeoInput
): Promise<number> {
  const key = geoIndexKey(input.jurisdictionId, input.serviceType);
  const unitId = parseUnitId(input.unitId);
  return client.zrem(key, unitId);
}

/**
 * Searches for nearest responder units within `radiusMeters` using Redis `GEOSEARCH`.
 */
export async function searchNearestResponders(
  client: GeoRedisClient,
  input: SearchNearestRespondersInput
): Promise<readonly GeoResponderCandidate[]> {
  const key = geoIndexKey(input.jurisdictionId, input.serviceType);
  const center = CoordinatesSchema.parse(input.center);
  const radiusMeters = parsePositiveFiniteNumber(input.radiusMeters, 'radiusMeters');
  const limit =
    input.limit !== undefined ? parsePositiveInt(input.limit, 'limit') : DEFAULT_GEO_SEARCH_LIMIT;
  const sort = input.sort ?? 'ASC';

  const rawEntries = await client.geosearch(
    key,
    'FROMLONLAT',
    center.lng,
    center.lat,
    'BYRADIUS',
    radiusMeters,
    'm',
    sort,
    'COUNT',
    limit,
    'WITHDIST',
    'WITHCOORD'
  );

  return rawEntries.map(parseGeoSearchCandidate);
}
