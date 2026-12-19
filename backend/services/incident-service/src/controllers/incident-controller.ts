import { z } from 'zod';
import {
  DomainError,
  IncidentIdSchema,
  IncidentStatusSchema,
  JurisdictionIdSchema,
  ServiceTypeSchema,
  UserIdSchema,
} from '@orbit/contracts';
import type { incidentV1 } from '@orbit/proto';
import type { IncidentRecord } from '../models/incident-repository.js';
import type { CallerIdentity, IncidentDomainService } from '../services/incident-domain-service.js';

const optionalJurisdictionIdSchema = z
  .string()
  .trim()
  .transform((value) => (value.length === 0 ? undefined : value))
  .pipe(JurisdictionIdSchema.optional());

const optionalUserIdSchema = z
  .string()
  .trim()
  .transform((value) => (value.length === 0 ? undefined : value))
  .pipe(UserIdSchema.optional());

const ListIncidentsProtoSchema = z.object({
  jurisdictionId: optionalJurisdictionIdSchema,
  statuses: z.array(IncidentStatusSchema),
  limit: z.number().int().nonnegative(),
  cursor: z.string(),
});

const GetIncidentProtoSchema = z.object({
  incidentId: IncidentIdSchema,
  jurisdictionId: optionalJurisdictionIdSchema,
});

const ApproveIncidentProtoSchema = z.object({
  incidentId: IncidentIdSchema,
  jurisdictionId: optionalJurisdictionIdSchema,
  expectedVersion: z.number().int().positive('expectedVersion must be a positive integer'),
  notes: z.string().max(2000),
  dispatchServices: z.array(ServiceTypeSchema),
  actorId: optionalUserIdSchema,
});

const RejectIncidentProtoSchema = z.object({
  incidentId: IncidentIdSchema,
  jurisdictionId: optionalJurisdictionIdSchema,
  expectedVersion: z.number().int().positive('expectedVersion must be a positive integer'),
  reason: z.string().trim().min(1, 'reason must not be empty').max(2000),
  actorId: optionalUserIdSchema,
});

const ResolveIncidentProtoSchema = z.object({
  incidentId: IncidentIdSchema,
  jurisdictionId: optionalJurisdictionIdSchema,
  expectedVersion: z.number().int().positive('expectedVersion must be a positive integer'),
  resolutionNotes: z.string().max(2000),
  actorId: optionalUserIdSchema,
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

function toProtoLocation(record: IncidentRecord): incidentV1.CallerLocation | undefined {
  if (record.callerLocation === null) {
    return undefined;
  }
  return {
    lat: record.callerLocation.lat,
    lng: record.callerLocation.lng,
    address: record.callerLocation.address ?? '',
  };
}

function toProtoSummary(record: IncidentRecord): incidentV1.IncidentSummary {
  const callerLocation = toProtoLocation(record);
  return {
    id: record.id,
    jurisdictionId: record.jurisdictionId,
    callId: record.callId ?? '',
    callerPhone: record.callerPhone ?? '',
    ...(callerLocation !== undefined ? { callerLocation } : {}),
    aiClassification: record.aiClassification ?? '',
    aiSeverity: record.aiSeverity ?? '',
    aiSummary: record.aiSummary ?? '',
    aiRecommendedDispatch: [...record.aiRecommendedDispatch],
    aiStatus: record.aiStatus,
    status: record.status,
    version: record.version,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

function toProtoDetail(record: IncidentRecord): incidentV1.IncidentDetail {
  const callerLocation = toProtoLocation(record);
  return {
    id: record.id,
    jurisdictionId: record.jurisdictionId,
    callId: record.callId ?? '',
    callerPhone: record.callerPhone ?? '',
    ...(callerLocation !== undefined ? { callerLocation } : {}),
    transcript: record.transcript ?? '',
    aiClassification: record.aiClassification ?? '',
    aiSeverity: record.aiSeverity ?? '',
    aiSummary: record.aiSummary ?? '',
    aiRecommendedDispatch: [...record.aiRecommendedDispatch],
    aiNotes: record.aiNotes ?? '',
    aiStatus: record.aiStatus,
    status: record.status,
    adminNotes: record.adminNotes ?? '',
    dispatchLogJson: '[]',
    version: record.version,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    assignments: record.assignments.map((assignment) => ({
      id: assignment.id,
      responderId: assignment.responderId,
      unitId: assignment.unitId,
      serviceType: assignment.serviceType,
      status: assignment.status,
      createdAt: assignment.createdAt.toISOString(),
      releasedAt: assignment.releasedAt !== null ? assignment.releasedAt.toISOString() : '',
    })),
  };
}

/**
 * Boundary controller translating validated `orbit.incident.v1` proto requests
 * to `IncidentDomainService` calls and formatting proto responses.
 */
export class IncidentController {
  private readonly domainService: IncidentDomainService;

  public constructor(domainService: IncidentDomainService) {
    this.domainService = domainService;
  }

  public async listIncidents(
    request: incidentV1.ListIncidentsRequest,
    caller: CallerIdentity
  ): Promise<incidentV1.ListIncidentsResponse> {
    const input = parseProtoInput(ListIncidentsProtoSchema, request);
    const result = await this.domainService.listIncidents({
      caller,
      ...(input.jurisdictionId !== undefined
        ? { requestedJurisdictionId: input.jurisdictionId }
        : {}),
      ...(input.statuses.length > 0 ? { statuses: input.statuses } : {}),
      ...(input.limit > 0 ? { limit: input.limit } : {}),
      ...(input.cursor.length > 0 ? { cursor: input.cursor } : {}),
    });

    return {
      incidents: result.incidents.map(toProtoSummary),
      nextCursor: result.nextCursor,
      hasMore: result.hasMore,
    };
  }

  public async getIncident(
    request: incidentV1.GetIncidentRequest,
    caller: CallerIdentity
  ): Promise<incidentV1.GetIncidentResponse> {
    const input = parseProtoInput(GetIncidentProtoSchema, request);
    const incident = await this.domainService.getIncident({
      caller,
      incidentId: input.incidentId,
      ...(input.jurisdictionId !== undefined
        ? { requestedJurisdictionId: input.jurisdictionId }
        : {}),
    });

    return {
      incident: toProtoDetail(incident),
    };
  }

  public async approveIncident(
    request: incidentV1.ApproveIncidentRequest,
    caller: CallerIdentity
  ): Promise<incidentV1.ApproveIncidentResponse> {
    const input = parseProtoInput(ApproveIncidentProtoSchema, request);
    const incident = await this.domainService.approveIncident({
      caller,
      incidentId: input.incidentId,
      ...(input.jurisdictionId !== undefined
        ? { requestedJurisdictionId: input.jurisdictionId }
        : {}),
      ...(input.actorId !== undefined ? { requestedActorId: input.actorId } : {}),
      expectedVersion: input.expectedVersion,
      notes: input.notes,
      ...(input.dispatchServices.length > 0 ? { dispatchServices: input.dispatchServices } : {}),
    });

    return {
      incident: toProtoDetail(incident),
    };
  }

  public async rejectIncident(
    request: incidentV1.RejectIncidentRequest,
    caller: CallerIdentity
  ): Promise<incidentV1.RejectIncidentResponse> {
    const input = parseProtoInput(RejectIncidentProtoSchema, request);
    const incident = await this.domainService.rejectIncident({
      caller,
      incidentId: input.incidentId,
      ...(input.jurisdictionId !== undefined
        ? { requestedJurisdictionId: input.jurisdictionId }
        : {}),
      ...(input.actorId !== undefined ? { requestedActorId: input.actorId } : {}),
      expectedVersion: input.expectedVersion,
      reason: input.reason,
    });

    return {
      incident: toProtoDetail(incident),
    };
  }

  public async resolveIncident(
    request: incidentV1.ResolveIncidentRequest,
    caller: CallerIdentity
  ): Promise<incidentV1.ResolveIncidentResponse> {
    const input = parseProtoInput(ResolveIncidentProtoSchema, request);
    const incident = await this.domainService.resolveIncident({
      caller,
      incidentId: input.incidentId,
      ...(input.jurisdictionId !== undefined
        ? { requestedJurisdictionId: input.jurisdictionId }
        : {}),
      ...(input.actorId !== undefined ? { requestedActorId: input.actorId } : {}),
      expectedVersion: input.expectedVersion,
      resolutionNotes: input.resolutionNotes,
    });

    return {
      incident: toProtoDetail(incident),
    };
  }
}
