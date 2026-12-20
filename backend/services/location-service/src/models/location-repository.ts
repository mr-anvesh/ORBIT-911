import { z } from 'zod';
import {
  DomainError,
  ServiceTypeSchema,
  parseJurisdictionId,
  parseResponderId,
  parseSeqNumber,
  parseUnitId,
  type Coordinates,
  type IncidentId,
  type JurisdictionId,
  type ResponderDutyStatus,
  type ResponderId,
  type SeqNumber,
  type ServiceType,
  type UnitId,
  type WsServerEvent,
} from '@orbit/contracts';
import {
  Prisma,
  findNearestEligibleResponders,
  upsertResponderLocation,
  type Prisma as PrismaNamespace,
  type Responder as PrismaResponder,
} from '@orbit/db';
import type { Logger } from '@orbit/observability';
import {
  appendLocationStreamEvent,
  getCachedEta as getRedisCachedEta,
  getUnitState,
  removeResponderGeo,
  searchNearestResponders,
  setCachedEta as setRedisCachedEta,
  updateUnitStateIfNewer,
  upsertResponderGeo,
  type CacheRedisClient,
  type GeoRedisClient,
  type LocationStreamEvent,
  type StreamRedisClient,
  type UnitStateRedisClient,
} from '@orbit/redis';

export type LocationRedisClient = GeoRedisClient &
  UnitStateRedisClient &
  Pick<StreamRedisClient, 'xadd'> &
  Pick<CacheRedisClient, 'get' | 'setex'>;
import { haversineDistanceMeters } from '../utils/geo.js';

export const LOCATION_DUTY_STATUSES = ['on-duty', 'off-duty', 'busy'] as const;
export type LocationDutyStatus = (typeof LOCATION_DUTY_STATUSES)[number];
export const LocationDutyStatusSchema = z.enum(LOCATION_DUTY_STATUSES);

/**
 * Maps location-service duty statuses to `@orbit/contracts` / `@orbit/redis` `ResponderDutyStatus`.
 * `'busy'` maps to `'dispatched'` so busy units are excluded from free-unit GEO lookups.
 */
export function toRedisDutyStatus(status: LocationDutyStatus): ResponderDutyStatus {
  return status === 'busy' ? 'dispatched' : status;
}

export function fromRedisDutyStatus(status: ResponderDutyStatus): LocationDutyStatus {
  return status === 'dispatched' ? 'busy' : status;
}

export interface LocationPrismaClient {
  readonly responder: {
    upsert(args: PrismaNamespace.ResponderUpsertArgs): Promise<PrismaResponder>;
    findUnique(args: PrismaNamespace.ResponderFindUniqueArgs): Promise<PrismaResponder | null>;
    findMany(args: PrismaNamespace.ResponderFindManyArgs): Promise<PrismaResponder[]>;
  };
  $queryRaw<T = unknown>(query: PrismaNamespace.Sql): Promise<T>;
  $executeRaw(query: PrismaNamespace.Sql): Promise<number>;
}

export interface ResponderRecord {
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly jurisdictionId: JurisdictionId;
  readonly serviceType: ServiceType;
  readonly phoneNumber: string | null;
  readonly status: LocationDutyStatus;
  readonly updatedAt: Date;
}

export interface UpsertResponderDutyInput {
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly jurisdictionId: JurisdictionId;
  readonly serviceType: ServiceType;
  readonly phoneNumber?: string;
  readonly status: LocationDutyStatus;
  readonly updatedAt: Date;
}

export interface IngestLocationInput {
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly jurisdictionId: JurisdictionId;
  readonly serviceType: ServiceType;
  readonly lat: number;
  readonly lng: number;
  readonly accuracyMeters?: number;
  readonly headingDegrees?: number;
  readonly observedAt: string;
  readonly seq: SeqNumber;
  readonly status?: LocationDutyStatus;
}

export type IngestLocationStorageResult =
  | { readonly accepted: true; readonly latestSeq: SeqNumber }
  | {
      readonly accepted: false;
      readonly rejectionReason: 'stale_seq';
      readonly latestSeq: SeqNumber;
    };

export interface FindCandidatesQuery {
  readonly jurisdictionId: JurisdictionId;
  readonly serviceType: ServiceType;
  readonly targetLat: number;
  readonly targetLng: number;
  readonly jurisdictionWide?: boolean;
  readonly radiusMeters: number;
  readonly limit: number;
  readonly maxStalenessSeconds: number;
  readonly nowMs: number;
}

export interface LocationCandidate {
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly phoneNumber: string;
  readonly serviceType: ServiceType;
  readonly lat: number;
  readonly lng: number;
  readonly distanceMeters: number;
  readonly observedAt: string;
}

export interface FindCandidatesResult {
  readonly candidates: readonly LocationCandidate[];
  readonly fallbackUsed: boolean;
}

export interface CachedEtaEntry {
  readonly durationSeconds: number;
  readonly distanceMeters: number;
  readonly encodedPolyline?: string;
  readonly origin: Coordinates;
  readonly destination: Coordinates;
  readonly computedAt: string;
  readonly approximate: boolean;
}

export interface ResponderIdentity {
  readonly unitId: UnitId;
  readonly serviceType: ServiceType;
}

export interface LocationRepository {
  upsertResponderDuty(input: UpsertResponderDutyInput): Promise<ResponderRecord>;
  resolveResponderServiceType?(unitId: UnitId): Promise<ServiceType | null>;
  resolveResponderById?(responderId: ResponderId): Promise<ResponderIdentity | null>;
  ingestLocation(input: IngestLocationInput): Promise<IngestLocationStorageResult>;
  findNearestFreeCandidates(query: FindCandidatesQuery): Promise<FindCandidatesResult>;
  getCachedEta(incidentId: IncidentId, unitId: UnitId): Promise<CachedEtaEntry | null>;
  setCachedEta(
    incidentId: IncidentId,
    unitId: UnitId,
    value: CachedEtaEntry,
    ttlSeconds: number
  ): Promise<void>;
}

interface StoredLocationState {
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly jurisdictionId: JurisdictionId;
  readonly serviceType: ServiceType;
  readonly lat: number;
  readonly lng: number;
  readonly accuracyMeters?: number;
  readonly headingDegrees?: number;
  readonly observedAt: string;
  readonly seq: SeqNumber;
}

interface StoredEtaEntry {
  readonly value: CachedEtaEntry;
  readonly expiresAtMs: number;
}

export interface InMemoryLocationRepositoryOptions {
  readonly nowMs?: () => number;
}

/**
 * Deterministic in-memory `LocationRepository` for fast unit and gRPC tests.
 */
export class InMemoryLocationRepository implements LocationRepository {
  private readonly nowMs: () => number;
  private readonly respondersById = new Map<ResponderId, ResponderRecord>();
  private readonly responderIdByUnitId = new Map<UnitId, ResponderId>();
  private readonly locationsByUnitId = new Map<UnitId, StoredLocationState>();
  private readonly streamEvents: LocationStreamEvent[] = [];
  private readonly etaCache = new Map<string, StoredEtaEntry>();

  public constructor(options: InMemoryLocationRepositoryOptions = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  public getStreamEvents(): readonly LocationStreamEvent[] {
    return [...this.streamEvents];
  }

  public getLatestLocation(unitId: UnitId): StoredLocationState | undefined {
    return this.locationsByUnitId.get(unitId);
  }

  public async upsertResponderDuty(input: UpsertResponderDutyInput): Promise<ResponderRecord> {
    const existingByUnit = this.responderIdByUnitId.get(input.unitId);
    const existing =
      existingByUnit !== undefined ? this.respondersById.get(existingByUnit) : undefined;

    if (
      existing !== undefined &&
      (existing.responderId !== input.responderId ||
        existing.jurisdictionId !== input.jurisdictionId)
    ) {
      throw new DomainError({
        code: 'FORBIDDEN',
        message: 'Responder does not own the requested unitId',
      });
    }

    const registered = this.respondersById.get(input.responderId);
    if (registered !== undefined && registered.unitId !== input.unitId) {
      throw new DomainError({
        code: 'CONFLICT',
        message: 'Responder is already registered to a different unit',
      });
    }

    const record: ResponderRecord = {
      responderId: input.responderId,
      unitId: input.unitId,
      jurisdictionId: input.jurisdictionId,
      serviceType: input.serviceType,
      phoneNumber: input.phoneNumber ?? existing?.phoneNumber ?? null,
      status: input.status,
      updatedAt: input.updatedAt,
    };

    this.respondersById.set(record.responderId, record);
    this.responderIdByUnitId.set(record.unitId, record.responderId);
    return record;
  }

  public async resolveResponderServiceType(unitId: UnitId): Promise<ServiceType | null> {
    const responderId = this.responderIdByUnitId.get(unitId);
    if (responderId === undefined) {
      return null;
    }
    return this.respondersById.get(responderId)?.serviceType ?? null;
  }

  public async resolveResponderById(responderId: ResponderId): Promise<ResponderIdentity | null> {
    const record = this.respondersById.get(responderId);
    if (record === undefined) {
      return null;
    }
    return { unitId: record.unitId, serviceType: record.serviceType };
  }

  public async ingestLocation(input: IngestLocationInput): Promise<IngestLocationStorageResult> {
    const current = this.locationsByUnitId.get(input.unitId);
    if (current !== undefined && input.seq <= current.seq) {
      return {
        accepted: false,
        rejectionReason: 'stale_seq',
        latestSeq: current.seq,
      };
    }

    const next: StoredLocationState = {
      responderId: input.responderId,
      unitId: input.unitId,
      jurisdictionId: input.jurisdictionId,
      serviceType: input.serviceType,
      lat: input.lat,
      lng: input.lng,
      observedAt: input.observedAt,
      seq: input.seq,
      ...(input.accuracyMeters !== undefined ? { accuracyMeters: input.accuracyMeters } : {}),
      ...(input.headingDegrees !== undefined ? { headingDegrees: input.headingDegrees } : {}),
    };

    this.locationsByUnitId.set(input.unitId, next);

    const dutyStatus = this.resolveDutyStatus(input.unitId, input.status);
    this.streamEvents.push({
      responderId: input.responderId,
      unitId: input.unitId,
      jurisdictionId: input.jurisdictionId,
      serviceType: input.serviceType,
      lat: input.lat,
      lng: input.lng,
      seq: input.seq,
      observedAt: input.observedAt,
      status: toRedisDutyStatus(dutyStatus),
      ...(input.accuracyMeters !== undefined ? { accuracy: input.accuracyMeters } : {}),
      ...(input.headingDegrees !== undefined ? { heading: input.headingDegrees } : {}),
    });

    return { accepted: true, latestSeq: input.seq };
  }

  public async findNearestFreeCandidates(
    query: FindCandidatesQuery
  ): Promise<FindCandidatesResult> {
    const target: Coordinates = { lat: query.targetLat, lng: query.targetLng };
    const maxAgeMs = query.maxStalenessSeconds * 1000;
    const candidates: LocationCandidate[] = [];

    for (const loc of this.locationsByUnitId.values()) {
      if (loc.jurisdictionId !== query.jurisdictionId || loc.serviceType !== query.serviceType) {
        continue;
      }

      const responderId = this.responderIdByUnitId.get(loc.unitId);
      const responder =
        responderId !== undefined ? this.respondersById.get(responderId) : undefined;
      if (responder !== undefined && responder.status !== 'on-duty') {
        continue;
      }

      const observedMs = Date.parse(loc.observedAt);
      if (Number.isNaN(observedMs) || query.nowMs - observedMs > maxAgeMs) {
        continue;
      }

      const distanceMeters = query.jurisdictionWide
        ? 0
        : haversineDistanceMeters(target, { lat: loc.lat, lng: loc.lng });
      if (distanceMeters > query.radiusMeters) {
        continue;
      }

      candidates.push({
        responderId: responder?.responderId ?? loc.responderId,
        unitId: loc.unitId,
        phoneNumber: responder?.phoneNumber ?? '',
        serviceType: loc.serviceType,
        lat: loc.lat,
        lng: loc.lng,
        distanceMeters,
        observedAt: loc.observedAt,
      });
    }

    candidates.sort((a, b) =>
      query.jurisdictionWide
        ? Date.parse(b.observedAt) - Date.parse(a.observedAt) || a.unitId.localeCompare(b.unitId)
        : a.distanceMeters - b.distanceMeters
    );
    return {
      candidates: candidates.slice(0, query.limit),
      fallbackUsed: false,
    };
  }

  public async getCachedEta(
    incidentId: IncidentId,
    unitId: UnitId
  ): Promise<CachedEtaEntry | null> {
    const key = `${incidentId}:${unitId}`;
    const entry = this.etaCache.get(key);
    if (entry === undefined) {
      return null;
    }
    if (this.nowMs() >= entry.expiresAtMs) {
      this.etaCache.delete(key);
      return null;
    }
    return entry.value;
  }

  public async setCachedEta(
    incidentId: IncidentId,
    unitId: UnitId,
    value: CachedEtaEntry,
    ttlSeconds: number
  ): Promise<void> {
    const key = `${incidentId}:${unitId}`;
    this.etaCache.set(key, {
      value,
      expiresAtMs: this.nowMs() + ttlSeconds * 1000,
    });
  }

  private resolveDutyStatus(unitId: UnitId, explicit?: LocationDutyStatus): LocationDutyStatus {
    if (explicit !== undefined) {
      return explicit;
    }
    const responderId = this.responderIdByUnitId.get(unitId);
    const responder = responderId !== undefined ? this.respondersById.get(responderId) : undefined;
    return responder?.status ?? 'on-duty';
  }
}

export interface CompositeLocationRepositoryOptions {
  readonly redis: LocationRedisClient | null;
  readonly prisma: LocationPrismaClient;
  readonly logger?: Logger;
  readonly unitStateTtlSeconds?: number;
  readonly publishMapUpdate?: (
    jurisdictionId: JurisdictionId,
    update: Extract<WsServerEvent, { type: 'map.delta' }>['updates'][number]
  ) => Promise<void>;
}

function parseDutyStatusFromDb(raw: string): LocationDutyStatus {
  if (raw === 'on-duty' || raw === 'off-duty' || raw === 'busy') {
    return raw;
  }
  if (raw === 'dispatched') {
    return 'busy';
  }
  return 'off-duty';
}

interface UpsertedResponderRow {
  readonly id: string;
  readonly unit_id: string;
  readonly jurisdiction_id: string;
  readonly service_type: string;
  readonly phone_number: string | null;
  readonly status: string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

function mapUpsertedResponderRow(row: UpsertedResponderRow): ResponderRecord {
  return {
    responderId: parseResponderId(row.id),
    unitId: parseUnitId(row.unit_id),
    jurisdictionId: parseJurisdictionId(row.jurisdiction_id),
    serviceType: ServiceTypeSchema.parse(row.service_type),
    phoneNumber: row.phone_number,
    status: parseDutyStatusFromDb(row.status),
    updatedAt: row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at),
  };
}

/**
 * Production `LocationRepository` pairing Redis hot-tier GEO/state/streams/cache
 * with durable Postgres/PostGIS fallback when Redis is unavailable or throws.
 */
export class CompositeLocationRepository implements LocationRepository {
  private readonly redis: LocationRedisClient | null;
  private readonly prisma: LocationPrismaClient;
  private readonly logger: Logger | undefined;
  private readonly unitStateTtlSeconds: number;
  private readonly publishMapUpdate: CompositeLocationRepositoryOptions['publishMapUpdate'];
  private readonly serviceTypeByUnitId = new Map<UnitId, ServiceType>();
  private readonly identityByResponderId = new Map<ResponderId, ResponderIdentity>();

  public constructor(options: CompositeLocationRepositoryOptions) {
    this.redis = options.redis;
    this.prisma = options.prisma;
    this.logger = options.logger;
    this.unitStateTtlSeconds = options.unitStateTtlSeconds ?? 60;
    this.publishMapUpdate = options.publishMapUpdate;
  }

  public async upsertResponderDuty(input: UpsertResponderDutyInput): Promise<ResponderRecord> {
    const rows = await this.prisma.$queryRaw<UpsertedResponderRow[]>(
      Prisma.sql`
        INSERT INTO responders (id, unit_id, jurisdiction_id, service_type, phone_number, status, updated_at)
        VALUES (
          ${input.responderId}::uuid,
          ${input.unitId},
          ${input.jurisdictionId}::uuid,
          ${input.serviceType},
          ${input.phoneNumber ?? null},
          ${input.status},
          ${input.updatedAt}
        )
        ON CONFLICT (unit_id) DO UPDATE SET
          service_type = EXCLUDED.service_type,
          phone_number = COALESCE(EXCLUDED.phone_number, responders.phone_number),
          status = EXCLUDED.status,
          updated_at = EXCLUDED.updated_at
        WHERE responders.id = EXCLUDED.id
          AND responders.jurisdiction_id = EXCLUDED.jurisdiction_id
        RETURNING id, unit_id, jurisdiction_id, service_type, phone_number, status, created_at, updated_at
      `
    ).catch((error: unknown) => {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2010' &&
        error.meta?.code === '23505'
      ) {
        throw new DomainError({
          code: 'CONFLICT',
          message: 'Responder is already registered to a different unit',
        });
      }
      throw error;
    });

    const row = rows[0];
    if (row === undefined) {
      throw new DomainError({
        code: 'FORBIDDEN',
        message: 'Responder does not own the requested unitId',
      });
    }

    const record = mapUpsertedResponderRow(row);
    this.cacheServiceType(record.unitId, record.serviceType);
    this.cacheResponderIdentity(record.responderId, {
      unitId: record.unitId,
      serviceType: record.serviceType,
    });

    if (this.redis !== null) {
      try {
        if (record.status !== 'on-duty') {
          await removeResponderGeo(this.redis, {
            jurisdictionId: record.jurisdictionId,
            serviceType: record.serviceType,
            unitId: record.unitId,
          });
        } else {
          const existingState = await getUnitState(this.redis, record.unitId);
          if (existingState !== null) {
            await upsertResponderGeo(this.redis, {
              jurisdictionId: record.jurisdictionId,
              serviceType: record.serviceType,
              unitId: record.unitId,
              coordinates: { lat: existingState.lat, lng: existingState.lng },
            });
          }
        }
      } catch (error) {
        this.logger?.warn(
          { err: error, unitId: record.unitId },
          'Failed to sync responder duty status to Redis; Postgres remains authoritative'
        );
      }
    }

    return record;
  }

  private cacheServiceType(unitId: UnitId, serviceType: ServiceType): void {
    if (this.serviceTypeByUnitId.size >= 10_000 && !this.serviceTypeByUnitId.has(unitId)) {
      this.serviceTypeByUnitId.clear();
    }
    this.serviceTypeByUnitId.set(unitId, serviceType);
  }

  private cacheResponderIdentity(responderId: ResponderId, identity: ResponderIdentity): void {
    if (this.identityByResponderId.size >= 10_000 && !this.identityByResponderId.has(responderId)) {
      this.identityByResponderId.clear();
    }
    this.identityByResponderId.set(responderId, identity);
  }

  public async resolveResponderById(responderId: ResponderId): Promise<ResponderIdentity | null> {
    const cached = this.identityByResponderId.get(responderId);
    if (cached !== undefined) {
      return cached;
    }
    const row = await this.prisma.responder.findUnique({
      where: { id: responderId },
      select: { unitId: true, serviceType: true },
    });
    if (row === null) {
      return null;
    }
    const identity: ResponderIdentity = {
      unitId: parseUnitId(row.unitId),
      serviceType: ServiceTypeSchema.parse(row.serviceType),
    };
    this.cacheResponderIdentity(responderId, identity);
    this.cacheServiceType(identity.unitId, identity.serviceType);
    return identity;
  }

  public async resolveResponderServiceType(unitId: UnitId): Promise<ServiceType | null> {
    const cached = this.serviceTypeByUnitId.get(unitId);
    if (cached !== undefined) {
      return cached;
    }
    const row = await this.prisma.responder.findUnique({
      where: { unitId },
      select: { serviceType: true },
    });
    if (row === null) {
      return null;
    }
    const serviceType = ServiceTypeSchema.parse(row.serviceType);
    this.cacheServiceType(unitId, serviceType);
    return serviceType;
  }

  public async ingestLocation(input: IngestLocationInput): Promise<IngestLocationStorageResult> {
    if (this.redis !== null) {
      try {
        const dutyStatus = await this.resolveResponderDutyStatus(input.unitId, input.status);
        const redisStatus = toRedisDutyStatus(dutyStatus);

        const updateResult = await updateUnitStateIfNewer(this.redis, {
          unitId: input.unitId,
          lat: input.lat,
          lng: input.lng,
          seq: input.seq,
          observedAt: input.observedAt,
          status: redisStatus,
          ttlSeconds: this.unitStateTtlSeconds,
        });

        if (!updateResult.accepted) {
          return {
            accepted: false,
            rejectionReason: 'stale_seq',
            latestSeq: updateResult.lastSeq,
          };
        }

        if (dutyStatus === 'on-duty') {
          await upsertResponderGeo(this.redis, {
            jurisdictionId: input.jurisdictionId,
            serviceType: input.serviceType,
            unitId: input.unitId,
            coordinates: { lat: input.lat, lng: input.lng },
          });
        } else {
          await removeResponderGeo(this.redis, {
            jurisdictionId: input.jurisdictionId,
            serviceType: input.serviceType,
            unitId: input.unitId,
          });
        }

        await appendLocationStreamEvent(this.redis, {
          responderId: input.responderId,
          unitId: input.unitId,
          jurisdictionId: input.jurisdictionId,
          serviceType: input.serviceType,
          lat: input.lat,
          lng: input.lng,
          seq: input.seq,
          observedAt: input.observedAt,
          status: redisStatus,
          ...(input.accuracyMeters !== undefined ? { accuracy: input.accuracyMeters } : {}),
          ...(input.headingDegrees !== undefined ? { heading: input.headingDegrees } : {}),
        });

        if (this.publishMapUpdate !== undefined) {
          try {
            await this.publishMapUpdate(input.jurisdictionId, {
              responderId: input.responderId,
              unitId: input.unitId,
              serviceType: input.serviceType,
              status: redisStatus,
              location: { lat: input.lat, lng: input.lng },
              observedAt: input.observedAt,
              ...(input.headingDegrees !== undefined ? { heading: input.headingDegrees } : {}),
            });
          } catch (error) {
            this.logger?.warn(
              { err: error, unitId: input.unitId },
              'Failed to publish responder map update'
            );
          }
        }

        return { accepted: true, latestSeq: updateResult.seq };
      } catch (error) {
        this.logger?.warn(
          { err: error, unitId: input.unitId },
          'Redis location ingest failed; falling back to PostGIS upsert'
        );
      }
    }

    const updated = await upsertResponderLocation(this.prisma, {
      responderId: input.responderId,
      lat: input.lat,
      lng: input.lng,
      seq: input.seq,
      observedAt: input.observedAt,
      accuracy: input.accuracyMeters ?? null,
      heading: input.headingDegrees ?? null,
    });

    if (updated) {
      return { accepted: true, latestSeq: input.seq };
    }

    const rows = await this.prisma.$queryRaw<Array<{ seq: bigint | number }>>(
      Prisma.sql`SELECT seq FROM responder_locations WHERE responder_id = ${input.responderId}::uuid LIMIT 1`
    );
    const currentSeq = rows[0]?.seq;
    const latestSeq = currentSeq !== undefined ? parseSeqNumber(Number(currentSeq)) : input.seq;
    return {
      accepted: false,
      rejectionReason: 'stale_seq',
      latestSeq,
    };
  }

  public async findNearestFreeCandidates(
    query: FindCandidatesQuery
  ): Promise<FindCandidatesResult> {
    if (this.redis !== null && !query.jurisdictionWide) {
      try {
        const candidates = await this.findCandidatesFromRedis(this.redis, query);
        return { candidates, fallbackUsed: false };
      } catch (error) {
        this.logger?.warn(
          {
            err: error,
            jurisdictionId: query.jurisdictionId,
            serviceType: query.serviceType,
          },
          'Redis GEO candidate lookup failed; falling back to PostGIS'
        );
      }
    }

    const rows = await findNearestEligibleResponders(this.prisma, {
      jurisdictionId: query.jurisdictionId,
      serviceType: query.serviceType,
      lat: query.targetLat,
      lng: query.targetLng,
      ...(query.jurisdictionWide === true ? { jurisdictionWide: true } : {}),
      radiusMeters: query.radiusMeters,
      maxStalenessSeconds: query.maxStalenessSeconds,
      limit: query.limit,
    });

    const candidates: LocationCandidate[] = rows.map((row) => ({
      responderId: parseResponderId(row.id),
      unitId: parseUnitId(row.unitId),
      phoneNumber: row.phoneNumber ?? '',
      serviceType: query.serviceType,
      lat: row.lat,
      lng: row.lng,
      distanceMeters: row.distanceMeters,
      observedAt:
        row.observedAt instanceof Date ? row.observedAt.toISOString() : String(row.observedAt),
    }));

    return { candidates, fallbackUsed: true };
  }

  public async getCachedEta(
    incidentId: IncidentId,
    unitId: UnitId
  ): Promise<CachedEtaEntry | null> {
    if (this.redis === null) {
      return null;
    }
    try {
      const cached = await getRedisCachedEta(this.redis, incidentId, unitId);
      if (cached === null) {
        return null;
      }
      return {
        ...cached,
        approximate: false,
      };
    } catch (error) {
      this.logger?.warn(
        { err: error, incidentId, unitId },
        'Failed to read ETA cache from Redis; proceeding as cache miss'
      );
      return null;
    }
  }

  public async setCachedEta(
    incidentId: IncidentId,
    unitId: UnitId,
    value: CachedEtaEntry,
    ttlSeconds: number
  ): Promise<void> {
    if (this.redis === null || value.approximate) {
      return;
    }
    try {
      await setRedisCachedEta(
        this.redis,
        incidentId,
        unitId,
        {
          durationSeconds: value.durationSeconds,
          distanceMeters: value.distanceMeters,
          origin: value.origin,
          destination: value.destination,
          computedAt: value.computedAt,
          ...(value.encodedPolyline !== undefined
            ? { encodedPolyline: value.encodedPolyline }
            : {}),
        },
        ttlSeconds
      );
    } catch (error) {
      this.logger?.warn({ err: error, incidentId, unitId }, 'Failed to write ETA cache to Redis');
    }
  }

  private async resolveResponderDutyStatus(
    unitId: UnitId,
    explicit?: LocationDutyStatus
  ): Promise<LocationDutyStatus> {
    if (explicit !== undefined) {
      return explicit;
    }
    if (this.redis !== null) {
      const existingState = await getUnitState(this.redis, unitId);
      if (existingState !== null) {
        return fromRedisDutyStatus(existingState.status);
      }
    }
    const row = await this.prisma.responder.findUnique({ where: { unitId } });
    if (row !== null) {
      return parseDutyStatusFromDb(row.status);
    }
    return 'on-duty';
  }

  private async findCandidatesFromRedis(
    redis: LocationRedisClient,
    query: FindCandidatesQuery
  ): Promise<readonly LocationCandidate[]> {
    const geoCandidates = await searchNearestResponders(redis, {
      jurisdictionId: query.jurisdictionId,
      serviceType: query.serviceType,
      center: { lat: query.targetLat, lng: query.targetLng },
      radiusMeters: query.radiusMeters,
      limit: Math.min(query.limit * 3, 100),
      sort: 'ASC',
    });

    if (geoCandidates.length === 0) {
      return [];
    }

    const maxAgeMs = query.maxStalenessSeconds * 1000;
    const fresh: Array<{
      readonly unitId: UnitId;
      readonly distanceMeters: number;
      readonly lat: number;
      readonly lng: number;
      readonly observedAt: string;
    }> = [];

    for (const candidate of geoCandidates) {
      const state = await getUnitState(redis, candidate.unitId);
      if (state === null || state.status !== 'on-duty') {
        continue;
      }
      const observedMs = Date.parse(state.observedAt);
      if (Number.isNaN(observedMs) || query.nowMs - observedMs > maxAgeMs) {
        continue;
      }
      fresh.push({
        unitId: candidate.unitId,
        distanceMeters: candidate.distanceMeters,
        lat: state.lat,
        lng: state.lng,
        observedAt: state.observedAt,
      });
    }

    if (fresh.length === 0) {
      return [];
    }

    const responders = await this.prisma.responder.findMany({
      where: {
        unitId: { in: fresh.map((item) => item.unitId) },
        jurisdictionId: query.jurisdictionId,
        serviceType: query.serviceType,
        status: 'on-duty',
        assignments: { none: { releasedAt: null } },
      },
    });

    const responderByUnit = new Map<UnitId, PrismaResponder>();
    for (const responder of responders) {
      responderByUnit.set(parseUnitId(responder.unitId), responder);
    }

    const resolved: LocationCandidate[] = [];
    for (const item of fresh) {
      const responder = responderByUnit.get(item.unitId);
      if (responder === undefined) {
        continue;
      }
      resolved.push({
        responderId: parseResponderId(responder.id),
        unitId: item.unitId,
        phoneNumber: responder.phoneNumber ?? '',
        serviceType: query.serviceType,
        lat: item.lat,
        lng: item.lng,
        distanceMeters: item.distanceMeters,
        observedAt: item.observedAt,
      });
      if (resolved.length >= query.limit) {
        break;
      }
    }

    return resolved;
  }
}
