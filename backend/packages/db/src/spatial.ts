import {
  CoordinatesSchema,
  DomainError,
  ServiceTypeSchema,
  parseIncidentId,
  parseJurisdictionId,
  parseResponderId,
  type ServiceType,
} from '@orbit/contracts';
import { Prisma } from '@prisma/client';
import type { RawQueryClient } from './outbox.js';

export interface RawExecuteClient {
  $executeRaw(query: Prisma.Sql): Promise<number>;
}

export interface FindNearestEligibleRespondersParams {
  readonly jurisdictionId: string;
  readonly serviceType: ServiceType;
  readonly lat: number;
  readonly lng: number;
  readonly radiusMeters?: number;
  readonly jurisdictionWide?: boolean;
  readonly maxStalenessSeconds?: number;
  readonly limit?: number;
}

export interface EligibleResponderCandidate {
  readonly id: string;
  readonly unitId: string;
  readonly phoneNumber: string | null;
  readonly lat: number;
  readonly lng: number;
  readonly distanceMeters: number;
  readonly observedAt: Date;
}

export interface UpsertResponderLocationParams {
  readonly responderId: string;
  readonly lat: number;
  readonly lng: number;
  readonly seq: number | bigint;
  readonly observedAt: Date | string;
  readonly accuracy?: number | null;
  readonly heading?: number | null;
}

export interface UpsertIncidentPointParams {
  readonly incidentId: string;
  readonly lat: number;
  readonly lng: number;
}

function parseCoordinates(
  lat: number,
  lng: number
): { readonly lat: number; readonly lng: number } {
  const parsed = CoordinatesSchema.safeParse({ lat, lng });
  if (!parsed.success) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'Invalid coordinates: lat must be [-90, 90] and lng must be [-180, 180]',
      details: { issues: parsed.error.issues },
    });
  }
  return parsed.data;
}

function parseObservedAt(observedAt: Date | string): Date {
  const date = observedAt instanceof Date ? observedAt : new Date(observedAt);
  if (Number.isNaN(date.getTime())) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'observedAt must be a valid Date or ISO-8601 timestamp',
    });
  }
  return date;
}

function parseBigIntSeq(seq: number | bigint): bigint {
  if (typeof seq === 'bigint') {
    if (seq < 0n) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: 'seq must be a non-negative integer',
      });
    }
    return seq;
  }

  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'seq must be a non-negative safe integer',
    });
  }
  return BigInt(seq);
}

/**
 * Finds the nearest on-duty responders in the same jurisdiction with fresh GPS
 * telemetry inside `radiusMeters` and no active (`released_at IS NULL`) assignment.
 */
export async function findNearestEligibleResponders(
  prisma: RawQueryClient,
  params: FindNearestEligibleRespondersParams
): Promise<EligibleResponderCandidate[]> {
  const jurisdictionId = parseJurisdictionId(params.jurisdictionId);
  const serviceParsed = ServiceTypeSchema.safeParse(params.serviceType);
  if (!serviceParsed.success) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'Invalid serviceType: expected police, ambulance, or fire',
    });
  }
  const coords = parseCoordinates(params.lat, params.lng);

  const radiusMeters = params.radiusMeters ?? 25_000;
  if (!Number.isFinite(radiusMeters) || radiusMeters <= 0) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'radiusMeters must be a positive finite number',
    });
  }

  const maxStalenessSeconds = params.maxStalenessSeconds ?? 30;
  if (!Number.isFinite(maxStalenessSeconds) || maxStalenessSeconds <= 0) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'maxStalenessSeconds must be a positive finite number',
    });
  }

  const limit = params.limit ?? 5;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'limit must be an integer between 1 and 100',
    });
  }

  const target = Prisma.sql`ST_SetSRID(ST_MakePoint(${coords.lng}, ${coords.lat}), 4326)::geography`;
  const distance = params.jurisdictionWide
    ? Prisma.sql`0::double precision`
    : Prisma.sql`ST_Distance(p.position, ${target})`;
  const withinRadius = params.jurisdictionWide
    ? Prisma.empty
    : Prisma.sql`AND ST_DWithin(p.position, ${target}, ${radiusMeters})`;
  const order = params.jurisdictionWide
    ? Prisma.sql`p.observed_at DESC, r.unit_id`
    : Prisma.sql`p.position <-> ${target}`;

  const query = Prisma.sql`
    SELECT
      r.id,
      r.unit_id AS "unitId",
      r.phone_number AS "phoneNumber",
      ST_Y(p.position::geometry) AS lat,
      ST_X(p.position::geometry) AS lng,
      ${distance} AS "distanceMeters",
      p.observed_at AS "observedAt"
    FROM responders AS r
    JOIN responder_locations AS p ON p.responder_id = r.id
    WHERE r.jurisdiction_id = ${jurisdictionId}::uuid
      AND r.service_type = ${serviceParsed.data}
      AND r.status = 'on-duty'
      AND p.observed_at > now() - (${maxStalenessSeconds} * interval '1 second')
      ${withinRadius}
      AND NOT EXISTS (
        SELECT 1
        FROM dispatch_assignments AS a
        WHERE a.responder_id = r.id
          AND a.released_at IS NULL
      )
    ORDER BY ${order}
    LIMIT ${limit}
  `;

  return prisma.$queryRaw<EligibleResponderCandidate[]>(query);
}

/**
 * Upserts a responder's latest PostGIS geography position only when the incoming
 * monotonic `seq` is strictly newer than the persisted sequence number.
 */
export async function upsertResponderLocation(
  prisma: RawExecuteClient,
  params: UpsertResponderLocationParams
): Promise<boolean> {
  const responderId = parseResponderId(params.responderId);
  const coords = parseCoordinates(params.lat, params.lng);
  const seq = parseBigIntSeq(params.seq);
  const observedAt = parseObservedAt(params.observedAt);

  const accuracy = params.accuracy ?? null;
  if (accuracy !== null && (!Number.isFinite(accuracy) || accuracy < 0)) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'accuracy must be a non-negative finite number',
    });
  }

  const heading = params.heading ?? null;
  if (heading !== null && (!Number.isFinite(heading) || heading < 0 || heading > 360)) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'heading must be a finite number between 0 and 360',
    });
  }

  const query = Prisma.sql`
    INSERT INTO responder_locations (
      responder_id,
      position,
      seq,
      accuracy,
      heading,
      observed_at,
      updated_at
    )
    VALUES (
      ${responderId}::uuid,
      ST_SetSRID(ST_MakePoint(${coords.lng}, ${coords.lat}), 4326)::geography,
      ${seq},
      ${accuracy},
      ${heading},
      ${observedAt},
      now()
    )
    ON CONFLICT (responder_id) DO UPDATE
    SET
      position = EXCLUDED.position,
      seq = EXCLUDED.seq,
      accuracy = EXCLUDED.accuracy,
      heading = EXCLUDED.heading,
      observed_at = EXCLUDED.observed_at,
      updated_at = now()
    WHERE responder_locations.seq < EXCLUDED.seq
  `;

  const affected = await prisma.$executeRaw(query);
  return affected > 0;
}

/**
 * Sets or updates the PostGIS `caller_point` geography column for an incident.
 */
export async function upsertIncidentPoint(
  prisma: RawExecuteClient,
  params: UpsertIncidentPointParams
): Promise<boolean> {
  const incidentId = parseIncidentId(params.incidentId);
  const coords = parseCoordinates(params.lat, params.lng);

  const query = Prisma.sql`
    UPDATE incidents
    SET
      caller_point = ST_SetSRID(ST_MakePoint(${coords.lng}, ${coords.lat}), 4326)::geography,
      updated_at = now()
    WHERE id = ${incidentId}::uuid
  `;

  const affected = await prisma.$executeRaw(query);
  return affected > 0;
}
