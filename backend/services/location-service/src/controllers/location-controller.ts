import { z } from 'zod';
import {
  CoordinatesSchema,
  DomainError,
  E164PhoneNumberSchema,
  IncidentIdSchema,
  JurisdictionIdSchema,
  ResponderIdSchema,
  SeqNumberSchema,
  ServiceTypeSchema,
  UnitIdSchema,
} from '@orbit/contracts';
import type { locationV1 } from '@orbit/proto';
import { LocationDutyStatusSchema } from '../models/location-repository.js';
import {
  MAX_NEARBY_RADIUS_METERS,
  MAX_NEARBY_RESULT_COUNT,
  type LocationDomainService,
} from '../services/location-domain-service.js';

const OptionalServiceTypeSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  ServiceTypeSchema.optional()
);

const IngestLocationProtoSchema = z
  .object({
    responderId: ResponderIdSchema,
    unitId: UnitIdSchema,
    jurisdictionId: JurisdictionIdSchema,
    serviceType: OptionalServiceTypeSchema,
    lat: z.number(),
    lng: z.number(),
    accuracyMeters: z.number().finite().nonnegative(),
    headingDegrees: z.number().finite().min(0).max(360),
    observedAt: z.iso.datetime(),
    seq: SeqNumberSchema,
  })
  .superRefine((val, ctx) => {
    const coords = CoordinatesSchema.safeParse({ lat: val.lat, lng: val.lng });
    if (!coords.success) {
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid coordinates: lat must be [-90, 90] and lng must be [-180, 180]',
      });
    }
  });

const FindCandidatesProtoSchema = z
  .object({
    jurisdictionId: JurisdictionIdSchema,
    serviceType: ServiceTypeSchema,
    targetLat: z.number(),
    targetLng: z.number(),
    radiusMeters: z.number().finite().nonnegative(),
    jurisdictionWide: z.boolean().optional(),
    limit: z.number().int().min(0).max(100),
    maxStalenessSeconds: z.number().int().nonnegative(),
  })
  .superRefine((val, ctx) => {
    const coords = CoordinatesSchema.safeParse({ lat: val.targetLat, lng: val.targetLng });
    if (!coords.success) {
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid target coordinates: lat must be [-90, 90] and lng must be [-180, 180]',
      });
    }
  });

const ComputeRouteEtaProtoSchema = z
  .object({
    incidentId: z.string().trim(),
    unitId: z.string().trim(),
    originLat: z.number(),
    originLng: z.number(),
    destinationLat: z.number(),
    destinationLng: z.number(),
    includePolyline: z.boolean(),
  })
  .superRefine((val, ctx) => {
    if (!CoordinatesSchema.safeParse({ lat: val.originLat, lng: val.originLng }).success) {
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid origin coordinates: lat must be [-90, 90] and lng must be [-180, 180]',
      });
    }
    if (
      !CoordinatesSchema.safeParse({ lat: val.destinationLat, lng: val.destinationLng }).success
    ) {
      ctx.addIssue({
        code: 'custom',
        message:
          'Invalid destination coordinates: lat must be [-90, 90] and lng must be [-180, 180]',
      });
    }
    if (val.incidentId.length > 0 && !IncidentIdSchema.safeParse(val.incidentId).success) {
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid incidentId: expected UUID',
        path: ['incidentId'],
      });
    }
    if (val.unitId.length > 0 && !UnitIdSchema.safeParse(val.unitId).success) {
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid unitId: expected 1-64 alphanumeric/._- characters',
        path: ['unitId'],
      });
    }
  });

const SetResponderDutyProtoSchema = z
  .object({
    responderId: ResponderIdSchema,
    unitId: UnitIdSchema,
    jurisdictionId: JurisdictionIdSchema,
    serviceType: ServiceTypeSchema,
    phoneNumber: z.string().trim(),
    status: LocationDutyStatusSchema,
  })
  .superRefine((val, ctx) => {
    if (val.status === 'on-duty' && val.phoneNumber.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'phoneNumber is required when status is on-duty',
        path: ['phoneNumber'],
      });
      return;
    }
    if (val.phoneNumber.length > 0 && !E164PhoneNumberSchema.safeParse(val.phoneNumber).success) {
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid phoneNumber: expected E.164 format (+ followed by 7-15 digits)',
        path: ['phoneNumber'],
      });
    }
  });

const NearbyPlacesProtoSchema = z
  .object({
    lat: z.number(),
    lng: z.number(),
    radiusMeters: z.number().finite().min(0).max(MAX_NEARBY_RADIUS_METERS),
    includedTypes: z.array(z.string().trim().min(1)).max(20),
    maxResultCount: z.number().int().min(0).max(MAX_NEARBY_RESULT_COUNT),
  })
  .superRefine((val, ctx) => {
    const coords = CoordinatesSchema.safeParse({ lat: val.lat, lng: val.lng });
    if (!coords.success) {
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid coordinates: lat must be [-90, 90] and lng must be [-180, 180]',
      });
    }
  });

function parseProtoInput<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: firstIssue?.message ?? 'Invalid request payload',
      cause: parsed.error,
    });
  }
  return parsed.data;
}

/**
 * Boundary controller translating validated `orbit.location.v1` proto requests
 * to `LocationDomainService` calls and formatting proto responses.
 */
export class LocationController {
  private readonly domainService: LocationDomainService;

  public constructor(domainService: LocationDomainService) {
    this.domainService = domainService;
  }

  public async ingestLocation(
    request: locationV1.IngestLocationRequest
  ): Promise<locationV1.IngestLocationResponse> {
    const input = parseProtoInput(IngestLocationProtoSchema, request);
    return this.domainService.ingestLocation({
      responderId: input.responderId,
      unitId: input.unitId,
      jurisdictionId: input.jurisdictionId,
      ...(input.serviceType !== undefined ? { serviceType: input.serviceType } : {}),
      lat: input.lat,
      lng: input.lng,
      accuracyMeters: input.accuracyMeters,
      headingDegrees: input.headingDegrees,
      observedAt: input.observedAt,
      seq: input.seq,
    });
  }

  public async findNearestFreeCandidates(
    request: locationV1.FindCandidatesRequest
  ): Promise<locationV1.FindCandidatesResponse> {
    const input = parseProtoInput(FindCandidatesProtoSchema, request);
    const result = await this.domainService.findNearestFreeCandidates({
      jurisdictionId: input.jurisdictionId,
      serviceType: input.serviceType,
      targetLat: input.targetLat,
      targetLng: input.targetLng,
      ...(input.jurisdictionWide === true ? { jurisdictionWide: true } : {}),
      ...(input.radiusMeters > 0 ? { radiusMeters: input.radiusMeters } : {}),
      ...(input.limit > 0 ? { limit: input.limit } : {}),
      ...(input.maxStalenessSeconds > 0 ? { maxStalenessSeconds: input.maxStalenessSeconds } : {}),
    });

    return {
      candidates: result.candidates.map((candidate) => ({
        responderId: candidate.responderId,
        unitId: candidate.unitId,
        phoneNumber: candidate.phoneNumber,
        serviceType: candidate.serviceType,
        lat: candidate.lat,
        lng: candidate.lng,
        distanceMeters: candidate.distanceMeters,
        observedAt: candidate.observedAt,
      })),
      fallbackUsed: result.fallbackUsed,
    };
  }

  public async computeRouteEta(
    request: locationV1.ComputeRouteEtaRequest
  ): Promise<locationV1.ComputeRouteEtaResponse> {
    const input = parseProtoInput(ComputeRouteEtaProtoSchema, request);
    return this.domainService.computeRouteEta({
      origin: { lat: input.originLat, lng: input.originLng },
      destination: { lat: input.destinationLat, lng: input.destinationLng },
      includePolyline: input.includePolyline,
      ...(input.incidentId.length > 0
        ? { incidentId: IncidentIdSchema.parse(input.incidentId) }
        : {}),
      ...(input.unitId.length > 0 ? { unitId: UnitIdSchema.parse(input.unitId) } : {}),
    });
  }

  public async setResponderDuty(
    request: locationV1.SetResponderDutyRequest
  ): Promise<locationV1.SetResponderDutyResponse> {
    const input = parseProtoInput(SetResponderDutyProtoSchema, request);
    return this.domainService.setResponderDuty({
      responderId: input.responderId,
      unitId: input.unitId,
      jurisdictionId: input.jurisdictionId,
      serviceType: input.serviceType,
      status: input.status,
      ...(input.phoneNumber.length > 0 ? { phoneNumber: input.phoneNumber } : {}),
    });
  }

  public async nearbyPlaces(
    request: locationV1.NearbyPlacesRequest
  ): Promise<locationV1.NearbyPlacesResponse> {
    const input = parseProtoInput(NearbyPlacesProtoSchema, request);
    const result = await this.domainService.nearbyPlaces({
      lat: input.lat,
      lng: input.lng,
      ...(input.radiusMeters > 0 ? { radiusMeters: input.radiusMeters } : {}),
      ...(input.includedTypes.length > 0 ? { includedTypes: input.includedTypes } : {}),
      ...(input.maxResultCount > 0 ? { maxResultCount: input.maxResultCount } : {}),
    });

    return {
      places: result.places.map((place) => ({
        id: place.id,
        name: place.displayName,
        address: place.formattedAddress,
        lat: place.location.lat,
        lng: place.location.lng,
        types: [...place.types],
      })),
    };
  }
}
