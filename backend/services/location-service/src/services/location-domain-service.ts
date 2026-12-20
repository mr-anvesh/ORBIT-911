import {
  DomainError,
  type Coordinates,
  type IncidentId,
  type JurisdictionId,
  type ResponderId,
  type SeqNumber,
  type ServiceType,
  type UnitId,
} from '@orbit/contracts';
import type { Logger } from '@orbit/observability';
import type { LocationServiceConfig } from '../config/index.js';
import type {
  LocationCandidate,
  LocationDutyStatus,
  LocationRepository,
} from '../models/location-repository.js';
import { CircuitBreakerOpenError } from '../utils/circuit-breaker.js';
import { estimateApproximateRoute } from '../utils/geo.js';
import type { GoogleMapsClient, NearbyPlace } from './google-maps-client.js';

export const DEFAULT_CANDIDATE_LIMIT = 5;
export const MAX_CANDIDATE_LIMIT = 100;
export const DEFAULT_NEARBY_RADIUS_METERS = 5_000;
export const MAX_NEARBY_RADIUS_METERS = 50_000;
export const DEFAULT_NEARBY_MAX_RESULT_COUNT = 10;
export const MAX_NEARBY_RESULT_COUNT = 20;

export interface LocationDomainServiceOptions {
  readonly config: LocationServiceConfig;
  readonly repository: LocationRepository;
  readonly googleMapsClient: GoogleMapsClient;
  readonly logger?: Logger;
  readonly nowMs?: () => number;
}

export interface IngestLocationCommand {
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly jurisdictionId: JurisdictionId;
  readonly serviceType?: ServiceType;
  readonly lat: number;
  readonly lng: number;
  readonly accuracyMeters?: number;
  readonly headingDegrees?: number;
  readonly observedAt: string;
  readonly seq: SeqNumber;
}

export interface IngestLocationOutcome {
  readonly accepted: boolean;
  readonly rejectionReason: string;
  readonly latestSeq: number;
}

export interface FindNearestFreeCandidatesCommand {
  readonly jurisdictionId: JurisdictionId;
  readonly serviceType: ServiceType;
  readonly targetLat: number;
  readonly targetLng: number;
  readonly jurisdictionWide?: boolean;
  readonly radiusMeters?: number;
  readonly limit?: number;
  readonly maxStalenessSeconds?: number;
}

export interface FindNearestFreeCandidatesOutcome {
  readonly candidates: readonly LocationCandidate[];
  readonly fallbackUsed: boolean;
}

export interface ComputeRouteEtaCommand {
  readonly incidentId?: IncidentId;
  readonly unitId?: UnitId;
  readonly origin: Coordinates;
  readonly destination: Coordinates;
  readonly includePolyline: boolean;
}

export interface ComputeRouteEtaOutcome {
  readonly durationSeconds: number;
  readonly distanceMeters: number;
  readonly encodedPolyline: string;
  readonly cached: boolean;
  readonly approximate: boolean;
}

export interface SetResponderDutyCommand {
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly jurisdictionId: JurisdictionId;
  readonly serviceType: ServiceType;
  readonly phoneNumber?: string;
  readonly status: LocationDutyStatus;
}

export interface SetResponderDutyOutcome {
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly status: LocationDutyStatus;
  readonly updatedAt: string;
}

export interface NearbyPlacesCommand {
  readonly lat: number;
  readonly lng: number;
  readonly radiusMeters?: number;
  readonly includedTypes?: readonly string[];
  readonly maxResultCount?: number;
}

export interface NearbyPlacesOutcome {
  readonly places: readonly NearbyPlace[];
}

/**
 * Pure domain orchestration for location ingestion, candidate search,
 * route/ETA computation with Google Maps + circuit-breaker fallback, and responder duty state.
 */
export class LocationDomainService {
  private readonly config: LocationServiceConfig;
  private readonly repository: LocationRepository;
  private readonly googleMapsClient: GoogleMapsClient;
  private readonly logger: Logger | undefined;
  private readonly nowMs: () => number;

  public constructor(options: LocationDomainServiceOptions) {
    this.config = options.config;
    this.repository = options.repository;
    this.googleMapsClient = options.googleMapsClient;
    this.logger = options.logger;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  public async ingestLocation(command: IngestLocationCommand): Promise<IngestLocationOutcome> {
    let unitId = command.unitId;
    let serviceType = command.serviceType;
    if (serviceType === undefined) {
      const unitMatchesResponderId = (unitId as string) === (command.responderId as string);
      if (unitMatchesResponderId) {
        const identity = await this.repository.resolveResponderById?.(command.responderId);
        if (identity !== null && identity !== undefined) {
          unitId = identity.unitId;
          serviceType = identity.serviceType;
        }
      }
      if (serviceType === undefined) {
        const resolved = await this.repository.resolveResponderServiceType?.(unitId);
        if (resolved === null || resolved === undefined) {
          throw new DomainError({
            code: 'VALIDATION_ERROR',
            message:
              'Responder serviceType could not be resolved; call SetResponderDuty first or provide serviceType',
          });
        }
        serviceType = resolved;
      }
    }

    const result = await this.repository.ingestLocation({
      responderId: command.responderId,
      unitId,
      jurisdictionId: command.jurisdictionId,
      serviceType,
      lat: command.lat,
      lng: command.lng,
      observedAt: command.observedAt,
      seq: command.seq,
      ...(command.accuracyMeters !== undefined ? { accuracyMeters: command.accuracyMeters } : {}),
      ...(command.headingDegrees !== undefined ? { headingDegrees: command.headingDegrees } : {}),
    });

    if (!result.accepted) {
      return {
        accepted: false,
        rejectionReason: result.rejectionReason,
        latestSeq: result.latestSeq,
      };
    }

    return {
      accepted: true,
      rejectionReason: '',
      latestSeq: result.latestSeq,
    };
  }

  public async findNearestFreeCandidates(
    command: FindNearestFreeCandidatesCommand
  ): Promise<FindNearestFreeCandidatesOutcome> {
    const radiusMeters =
      command.radiusMeters !== undefined && command.radiusMeters > 0
        ? command.radiusMeters
        : this.config.defaultCandidateRadiusMeters;

    const rawLimit =
      command.limit !== undefined && command.limit > 0 ? command.limit : DEFAULT_CANDIDATE_LIMIT;
    const limit = Math.min(rawLimit, MAX_CANDIDATE_LIMIT);

    const maxStalenessSeconds =
      command.maxStalenessSeconds !== undefined && command.maxStalenessSeconds > 0
        ? command.maxStalenessSeconds
        : this.config.maxLocationStalenessSeconds;

    return this.repository.findNearestFreeCandidates({
      jurisdictionId: command.jurisdictionId,
      serviceType: command.serviceType,
      targetLat: command.targetLat,
      targetLng: command.targetLng,
      ...(command.jurisdictionWide === true ? { jurisdictionWide: true } : {}),
      radiusMeters,
      limit,
      maxStalenessSeconds,
      nowMs: this.nowMs(),
    });
  }

  public async computeRouteEta(command: ComputeRouteEtaCommand): Promise<ComputeRouteEtaOutcome> {
    const canCache = command.incidentId !== undefined && command.unitId !== undefined;

    if (canCache) {
      const cached = await this.repository.getCachedEta(command.incidentId, command.unitId);
      if (cached !== null && (!command.includePolyline || cached.encodedPolyline !== undefined)) {
        return {
          durationSeconds: cached.durationSeconds,
          distanceMeters: cached.distanceMeters,
          encodedPolyline: cached.encodedPolyline ?? '',
          cached: true,
          approximate: cached.approximate,
        };
      }
    }

    if (this.googleMapsClient.isConfigured) {
      try {
        const route = await this.googleMapsClient.computeRoutes({
          origin: command.origin,
          destination: command.destination,
          includePolyline: command.includePolyline,
        });

        if (canCache) {
          await this.repository.setCachedEta(
            command.incidentId,
            command.unitId,
            {
              durationSeconds: route.durationSeconds,
              distanceMeters: route.distanceMeters,
              origin: command.origin,
              destination: command.destination,
              computedAt: new Date(this.nowMs()).toISOString(),
              approximate: false,
              ...(route.encodedPolyline !== undefined
                ? { encodedPolyline: route.encodedPolyline }
                : {}),
            },
            this.config.etaCacheTtlSeconds
          );
        }

        return {
          durationSeconds: route.durationSeconds,
          distanceMeters: route.distanceMeters,
          encodedPolyline: route.encodedPolyline ?? '',
          cached: false,
          approximate: false,
        };
      } catch (error) {
        this.logger?.warn(
          {
            err: error,
            circuitState: this.googleMapsClient.getCircuitState(),
            incidentId: command.incidentId,
            unitId: command.unitId,
          },
          'Google Maps Routes API unavailable; falling back to haversine ETA estimate'
        );
      }
    }

    const estimate = estimateApproximateRoute(command.origin, command.destination);
    return {
      durationSeconds: estimate.durationSeconds,
      distanceMeters: estimate.distanceMeters,
      encodedPolyline: '',
      cached: false,
      approximate: true,
    };
  }

  public async setResponderDuty(
    command: SetResponderDutyCommand
  ): Promise<SetResponderDutyOutcome> {
    const record = await this.repository.upsertResponderDuty({
      responderId: command.responderId,
      unitId: command.unitId,
      jurisdictionId: command.jurisdictionId,
      serviceType: command.serviceType,
      status: command.status,
      updatedAt: new Date(this.nowMs()),
      ...(command.phoneNumber !== undefined ? { phoneNumber: command.phoneNumber } : {}),
    });

    return {
      responderId: record.responderId,
      unitId: record.unitId,
      status: record.status,
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  public async nearbyPlaces(command: NearbyPlacesCommand): Promise<NearbyPlacesOutcome> {
    const radiusMeters =
      command.radiusMeters !== undefined && command.radiusMeters > 0
        ? Math.min(command.radiusMeters, MAX_NEARBY_RADIUS_METERS)
        : DEFAULT_NEARBY_RADIUS_METERS;
    const maxResultCount =
      command.maxResultCount !== undefined && command.maxResultCount > 0
        ? Math.min(command.maxResultCount, MAX_NEARBY_RESULT_COUNT)
        : DEFAULT_NEARBY_MAX_RESULT_COUNT;

    try {
      return await this.googleMapsClient.nearbyPlaces({
        lat: command.lat,
        lng: command.lng,
        radiusMeters,
        maxResultCount,
        ...(command.includedTypes !== undefined && command.includedTypes.length > 0
          ? { includedTypes: command.includedTypes }
          : {}),
      });
    } catch (error) {
      if (error instanceof CircuitBreakerOpenError) {
        throw new DomainError({
          code: 'PROVIDER_UNAVAILABLE',
          message: 'Google Maps Places API circuit breaker is open',
          cause: error,
        });
      }
      throw error;
    }
  }
}
