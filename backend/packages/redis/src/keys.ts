import { createHash } from 'node:crypto';
import type {
  IdempotencyKey,
  IncidentId,
  JurisdictionId,
  ServiceType,
  UnitId,
} from '@orbit/contracts';
import {
  ServiceTypeSchema,
  parseIdempotencyKey,
  parseIncidentId,
  parseJurisdictionId,
  parseUnitId,
} from '@orbit/contracts';
import { validationError } from './types.js';

const WHITESPACE_OR_BRACE_REGEX = /[\s{}]/;

/**
 * Shared Redis stream key for responder GPS ingestion.
 */
export const LOCATION_INGEST_STREAM_KEY = 'orbit:stream:location_ingest' as const;

export interface RateLimitClusterKeys {
  readonly hashTag: string;
  readonly baseKey: string;
  readonly windowKey: string;
  readonly seqKey: string;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function assertSafeKeySegment(label: string, value: string): string {
  if (value.length === 0 || WHITESPACE_OR_BRACE_REGEX.test(value) || hasControlChar(value)) {
    throw validationError(
      `Invalid ${label}: expected non-empty segment without whitespace, braces, or control characters`
    );
  }
  return value;
}

/**
 * Wraps a Cluster hash tag in `{...}` after ensuring it cannot break brace boundaries.
 */
export function buildClusterHashTag(tag: string): string {
  assertSafeKeySegment('hashTag', tag);
  return `{${tag}}`;
}

/**
 * Builds the Redis GEO sorted-set key for active responders in a jurisdiction and service type.
 */
export function geoIndexKey(jurisdictionId: JurisdictionId, serviceType: ServiceType): string {
  const validJurisdiction = parseJurisdictionId(jurisdictionId);
  const validService = ServiceTypeSchema.parse(serviceType);
  return `orbit:geo:${validJurisdiction}:${validService}`;
}

/**
 * Builds the Redis Hash key storing monotonic responder freshness and state.
 */
export function unitStateKey(unitId: UnitId): string {
  const validUnit = parseUnitId(unitId);
  return `orbit:unit:state:${validUnit}`;
}

/**
 * Returns the canonical GPS ingestion Redis Stream key.
 */
export function locationIngestStreamKey(): string {
  return LOCATION_INGEST_STREAM_KEY;
}

/**
 * Builds the Redis cache key for route and ETA results between a unit and an incident.
 */
export function etaCacheKey(incidentId: IncidentId, unitId: UnitId): string {
  const validIncident = parseIncidentId(incidentId);
  const validUnit = parseUnitId(unitId);
  return `orbit:cache:eta:${validIncident}:${validUnit}`;
}

/**
 * Computes a deterministic SHA-256 hex digest for geocoding cache lookups.
 */
export function hashGeoQuery(query: string): string {
  const normalized = query.trim().toLowerCase().replace(/\s+/g, ' ');
  if (normalized.length === 0) {
    throw validationError('Invalid geocode query: expected non-empty string');
  }
  return createHash('sha256').update(normalized).digest('hex');
}

/**
 * Builds the Redis cache key for geocoding / reverse-geocoding responses.
 */
export function geoCacheKey(hash: string): string {
  const validHash = assertSafeKeySegment('geoCacheHash', hash);
  return `orbit:cache:geo:${validHash}`;
}

/**
 * Builds a Redis Cluster hash-tagged rate-limit base key (`orbit:rl:{scope:principalId}`).
 */
export function rateLimitKey(scope: string, principalId: string): string {
  const validScope = assertSafeKeySegment('rateLimitScope', scope);
  const validPrincipal = assertSafeKeySegment('rateLimitPrincipalId', principalId);
  const tag = buildClusterHashTag(`${validScope}:${validPrincipal}`);
  return `orbit:rl:${tag}`;
}

/**
 * Builds the Cluster-safe multi-key bundle sharing a single `{scope:principalId}` hash tag.
 */
export function rateLimitClusterKeys(scope: string, principalId: string): RateLimitClusterKeys {
  const validScope = assertSafeKeySegment('rateLimitScope', scope);
  const validPrincipal = assertSafeKeySegment('rateLimitPrincipalId', principalId);
  const tag = buildClusterHashTag(`${validScope}:${validPrincipal}`);
  const baseKey = `orbit:rl:${tag}`;
  return {
    hashTag: tag,
    baseKey,
    windowKey: `${baseKey}:window`,
    seqKey: `${baseKey}:seq`,
  };
}

/**
 * Builds the Redis fast-path idempotency key for a gateway or dispatch route.
 */
export function idempotencyKey(route: string, key: IdempotencyKey | string): string {
  const validRoute = assertSafeKeySegment('idempotencyRoute', route);
  const validKey = parseIdempotencyKey(key);
  return `orbit:idem:${validRoute}:${validKey}`;
}

/**
 * Builds the Pub/Sub channel for jurisdiction-scoped dispatcher dashboard deltas.
 */
export function realtimeJurisdictionChannel(jurisdictionId: JurisdictionId): string {
  const validJurisdiction = parseJurisdictionId(jurisdictionId);
  return `orbit:rt:jurisdiction:${validJurisdiction}`;
}

/**
 * Builds the Pub/Sub channel for unit-scoped assignment and navigation deltas.
 */
export function realtimeUnitChannel(unitId: UnitId): string {
  const validUnit = parseUnitId(unitId);
  return `orbit:rt:unit:${validUnit}`;
}

/**
 * Builds the Pub/Sub channel for caller tracking deltas on a single incident.
 */
export function realtimeIncidentChannel(incidentId: IncidentId): string {
  const validIncident = parseIncidentId(incidentId);
  return `orbit:rt:incident:${validIncident}`;
}
