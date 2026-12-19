import { z } from 'zod';
import {
  AssignmentIdSchema,
  AssignmentStatusSchema,
  DomainError,
  IdempotencyKeySchema,
  IncidentIdSchema,
  JurisdictionIdSchema,
  ResponderIdSchema,
  ServiceTypeSchema,
  UnitIdSchema,
  parseAssignmentId,
  parseIdempotencyKey,
  parseIncidentId,
  parseJurisdictionId,
  parseResponderId,
  parseUnitId,
} from '@orbit/contracts';
import type { dispatchV1, Metadata } from '@orbit/proto';
import type { AssignmentRecord } from '../models/dispatch-repository.js';
import type { DispatchDomainService } from '../services/dispatch-domain-service.js';

const TriggerDispatchProtoSchema = z.object({
  incidentId: IncidentIdSchema,
  services: z.array(ServiceTypeSchema),
  expectedIncidentVersion: z.number().int().positive('expectedIncidentVersion must be positive'),
  idempotencyKey: IdempotencyKeySchema,
  jurisdictionId: JurisdictionIdSchema,
});

const AckAssignmentProtoSchema = z.object({
  assignmentId: AssignmentIdSchema,
  responderId: ResponderIdSchema,
  unitId: UnitIdSchema,
  status: z.string().trim(),
  acknowledgedAt: z.string().trim(),
});

const GetActiveAssignmentProtoSchema = z
  .object({
    responderId: z.string().trim(),
    unitId: z.string().trim(),
  })
  .superRefine((val, ctx) => {
    if (val.responderId.length === 0 && val.unitId.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'Either responderId or unitId is required',
      });
    }
    if (val.responderId.length > 0 && !ResponderIdSchema.safeParse(val.responderId).success) {
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid responderId: expected UUID',
        path: ['responderId'],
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

function toAssignmentDetailProto(assignment: AssignmentRecord): dispatchV1.AssignmentDetail {
  return {
    assignmentId: assignment.id,
    incidentId: assignment.incidentId,
    responderId: assignment.responderId,
    unitId: assignment.unitId,
    serviceType: assignment.serviceType,
    status: assignment.status,
    createdAt: assignment.createdAt.toISOString(),
    releasedAt: assignment.releasedAt !== null ? assignment.releasedAt.toISOString() : '',
    incidentLat: assignment.incidentLat,
    incidentLng: assignment.incidentLng,
    incidentAddress: assignment.incidentAddress,
    incidentSummary: assignment.incidentSummary,
    aiSeverity: assignment.aiSeverity,
  };
}

/**
 * Boundary controller translating validated `orbit.dispatch.v1` proto requests
 * to `DispatchDomainService` calls and formatting proto responses.
 */
export class DispatchController {
  private readonly domainService: DispatchDomainService;

  public constructor(domainService: DispatchDomainService) {
    this.domainService = domainService;
  }

  public async triggerDispatch(
    request: dispatchV1.TriggerDispatchRequest,
    correlationId?: string,
    callerMetadata?: Metadata
  ): Promise<dispatchV1.TriggerDispatchResponse> {
    const input = parseProtoInput(TriggerDispatchProtoSchema, request);
    const result = await this.domainService.triggerDispatch({
      incidentId: parseIncidentId(input.incidentId),
      services: input.services,
      expectedIncidentVersion: input.expectedIncidentVersion,
      idempotencyKey: parseIdempotencyKey(input.idempotencyKey),
      jurisdictionId: parseJurisdictionId(input.jurisdictionId),
      ...(correlationId !== undefined ? { correlationId } : {}),
      ...(callerMetadata !== undefined ? { callerMetadata } : {}),
    });

    return {
      dispatchOperationId: result.dispatchOperationId,
      coverage: result.coverage.map((entry) => ({
        serviceType: entry.serviceType,
        status: entry.status,
        assignedUnitId: entry.assignedUnitId,
      })),
    };
  }

  public async acknowledgeAssignment(
    request: dispatchV1.AckAssignmentRequest,
    correlationId?: string
  ): Promise<dispatchV1.AckAssignmentResponse> {
    const input = parseProtoInput(AckAssignmentProtoSchema, request);
    const statusRaw = input.status.length > 0 ? input.status : 'acknowledged';
    const parsedStatus = parseProtoInput(AssignmentStatusSchema, statusRaw);

    const acknowledgedAtIso =
      input.acknowledgedAt.length > 0
        ? parseProtoInput(z.iso.datetime(), input.acknowledgedAt)
        : new Date().toISOString();

    const assignment = await this.domainService.acknowledgeAssignment({
      assignmentId: parseAssignmentId(input.assignmentId),
      responderId: parseResponderId(input.responderId),
      unitId: parseUnitId(input.unitId),
      status: parsedStatus,
      acknowledgedAt: new Date(acknowledgedAtIso),
      ...(correlationId !== undefined ? { correlationId } : {}),
    });

    return {
      assignment: toAssignmentDetailProto(assignment),
    };
  }

  public async getActiveAssignment(
    request: dispatchV1.GetActiveAssignmentRequest
  ): Promise<dispatchV1.GetActiveAssignmentResponse> {
    const input = parseProtoInput(GetActiveAssignmentProtoSchema, request);
    const result = await this.domainService.getActiveAssignment({
      ...(input.responderId.length > 0 ? { responderId: parseResponderId(input.responderId) } : {}),
      ...(input.unitId.length > 0 ? { unitId: parseUnitId(input.unitId) } : {}),
    });

    if (!result.hasActive || result.assignment === undefined) {
      return { hasActive: false };
    }

    return {
      hasActive: true,
      assignment: toAssignmentDetailProto(result.assignment),
    };
  }
}
