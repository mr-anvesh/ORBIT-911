import type { CallerLocation, Coordinates, IncidentId, UnitId } from '@orbit/contracts';
import { CallerLocationSchema, CoordinatesSchema } from '@orbit/contracts';
import { etaCacheKey, geoCacheKey } from './keys.js';
import type { RedisCommandClient } from './types.js';
import {
  internalRedisError,
  parseJsonRecord,
  parseNonNegativeIntFromRedis,
  parsePositiveInt,
  validationError,
} from './types.js';

export type CacheRedisClient = Pick<RedisCommandClient, 'get' | 'setex' | 'del'>;

export const DEFAULT_ETA_CACHE_TTL_SECONDS = 15;
export const DEFAULT_GEO_CACHE_TTL_SECONDS = 86_400;

export interface CachedEta {
  readonly durationSeconds: number;
  readonly distanceMeters: number;
  readonly encodedPolyline?: string;
  readonly origin: Coordinates;
  readonly destination: Coordinates;
  readonly computedAt: string;
}

export interface CachedGeocode {
  readonly location: CallerLocation;
  readonly formattedAddress?: string;
  readonly cachedAt: string;
}

function validateCachedEta(value: unknown, fromRedis: boolean): CachedEta {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw fromRedis
      ? internalRedisError('Invalid ETA cache payload in Redis')
      : validationError('Invalid ETA cache payload');
  }
  const rec: Record<string, unknown> = { ...value };

  const durationSeconds = parseNonNegativeIntFromRedis(
    rec['durationSeconds'],
    'eta.durationSeconds'
  );
  const distanceMeters = parseNonNegativeIntFromRedis(rec['distanceMeters'], 'eta.distanceMeters');
  const origin = CoordinatesSchema.parse(rec['origin']);
  const destination = CoordinatesSchema.parse(rec['destination']);
  const computedAt = rec['computedAt'];
  if (typeof computedAt !== 'string' || Number.isNaN(Date.parse(computedAt))) {
    throw fromRedis
      ? internalRedisError('Invalid computedAt in ETA cache')
      : validationError('Invalid computedAt in ETA cache payload');
  }

  const encodedPolyline = rec['encodedPolyline'];
  if (encodedPolyline !== undefined && typeof encodedPolyline !== 'string') {
    throw fromRedis
      ? internalRedisError('Invalid encodedPolyline in ETA cache')
      : validationError('Invalid encodedPolyline in ETA cache payload');
  }

  return {
    durationSeconds,
    distanceMeters,
    origin,
    destination,
    computedAt,
    ...(encodedPolyline !== undefined ? { encodedPolyline } : {}),
  };
}

function validateCachedGeocode(value: unknown, fromRedis: boolean): CachedGeocode {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw fromRedis
      ? internalRedisError('Invalid geocode cache payload in Redis')
      : validationError('Invalid geocode cache payload');
  }
  const rec: Record<string, unknown> = { ...value };
  const location = CallerLocationSchema.parse(rec['location']);
  const cachedAt = rec['cachedAt'];
  if (typeof cachedAt !== 'string' || Number.isNaN(Date.parse(cachedAt))) {
    throw fromRedis
      ? internalRedisError('Invalid cachedAt in geocode cache')
      : validationError('Invalid cachedAt in geocode cache payload');
  }

  const formattedAddress = rec['formattedAddress'];
  if (formattedAddress !== undefined && typeof formattedAddress !== 'string') {
    throw fromRedis
      ? internalRedisError('Invalid formattedAddress in geocode cache')
      : validationError('Invalid formattedAddress in geocode cache payload');
  }

  return {
    location,
    cachedAt,
    ...(formattedAddress !== undefined ? { formattedAddress } : {}),
  };
}

/**
 * Fetches a cached route/ETA calculation for an incident-unit pair.
 */
export async function getCachedEta(
  client: Pick<CacheRedisClient, 'get'>,
  incidentId: IncidentId,
  unitId: UnitId
): Promise<CachedEta | null> {
  const raw = await client.get(etaCacheKey(incidentId, unitId));
  if (raw === null) {
    return null;
  }
  return validateCachedEta(parseJsonRecord(raw, 'etaCache'), true);
}

/**
 * Caches a route/ETA calculation with a short TTL (`SETEX`, default 15 seconds).
 */
export async function setCachedEta(
  client: Pick<CacheRedisClient, 'setex'>,
  incidentId: IncidentId,
  unitId: UnitId,
  value: CachedEta,
  ttlSeconds: number = DEFAULT_ETA_CACHE_TTL_SECONDS
): Promise<void> {
  const key = etaCacheKey(incidentId, unitId);
  const ttl = parsePositiveInt(ttlSeconds, 'ttlSeconds');
  const validated = validateCachedEta(value, false);
  await client.setex(key, ttl, JSON.stringify(validated));
}

/**
 * Invalidates cached route/ETA data when a responder moves significantly or assignment changes.
 */
export async function invalidateCachedEta(
  client: Pick<CacheRedisClient, 'del'>,
  incidentId: IncidentId,
  unitId: UnitId
): Promise<number> {
  return client.del(etaCacheKey(incidentId, unitId));
}

/**
 * Fetches a cached geocoding or reverse-geocoding response by normalized query hash.
 */
export async function getCachedGeocode(
  client: Pick<CacheRedisClient, 'get'>,
  hash: string
): Promise<CachedGeocode | null> {
  const raw = await client.get(geoCacheKey(hash));
  if (raw === null) {
    return null;
  }
  return validateCachedGeocode(parseJsonRecord(raw, 'geoCache'), true);
}

/**
 * Stores a geocoding response in Redis (`SETEX`, default 24 hours).
 */
export async function setCachedGeocode(
  client: Pick<CacheRedisClient, 'setex'>,
  hash: string,
  value: CachedGeocode,
  ttlSeconds: number = DEFAULT_GEO_CACHE_TTL_SECONDS
): Promise<void> {
  const key = geoCacheKey(hash);
  const ttl = parsePositiveInt(ttlSeconds, 'ttlSeconds');
  const validated = validateCachedGeocode(value, false);
  await client.setex(key, ttl, JSON.stringify(validated));
}

/**
 * Removes a cached geocode entry by query hash.
 */
export async function invalidateCachedGeocode(
  client: Pick<CacheRedisClient, 'del'>,
  hash: string
): Promise<number> {
  return client.del(geoCacheKey(hash));
}
