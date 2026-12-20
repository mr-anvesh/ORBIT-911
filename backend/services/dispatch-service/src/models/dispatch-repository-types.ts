import {
  AiSeveritySchema,
  AssignmentStatusSchema,
  CallerLocationSchema,
  DispatchAcknowledgedEventV1Schema,
  DispatchAttemptRequestedEventV1Schema,
  DispatchAttemptStatusSchema,
  DomainError,
  IncidentStatusSchema,
  ServiceTypeSchema,
  parseAssignmentId,
  parseAttemptId,
  parseE164Phone,
  parseIdempotencyKey,
  parseIncidentId,
  parseJurisdictionId,
  parseResponderId,
  parseUnitId,
  type AiSeverity,
  type AssignmentId,
  type AssignmentStatus,
  type AttemptId,
  type CallerLocation,
  type CorrelationId,
  type DispatchAttemptStatus,
  type E164PhoneNumber,
  type IdempotencyKey,
  type IncidentId,
  type IncidentStatus,
  type JurisdictionId,
  type ResponderId,
  type ServiceType,
  type UnitId,
} from '@orbit/contracts';
import type {
  DispatchAssignment as PrismaDispatchAssignment,
  DispatchAttempt as PrismaDispatchAttempt,
  Incident as PrismaIncident,
  OutboxEvent as PrismaOutboxEvent,
  OutboxTransactionClient,
  Prisma,
  Responder as PrismaResponder,
  TransactionalClient,
} from '@orbit/db';

export interface DispatchIncidentRecord {
  readonly id: IncidentId;
  readonly jurisdictionId: JurisdictionId;
  readonly status: IncidentStatus;
  readonly version: number;
  readonly callerLocation: CallerLocation | null;
  readonly aiRecommendedDispatch: readonly ServiceType[];
  readonly aiSummary: string | null;
  readonly aiSeverity: AiSeverity | null;
}

export interface DispatchResponderRecord {
  readonly id: ResponderId;
  readonly jurisdictionId: JurisdictionId;
  readonly unitId: UnitId;
  readonly serviceType: ServiceType;
  readonly phoneNumber: E164PhoneNumber | null;
  readonly status: 'off-duty' | 'on-duty' | 'dispatched';
}

export interface AssignmentRecord {
  readonly id: AssignmentId;
  readonly incidentId: IncidentId;
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly serviceType: ServiceType;
  readonly status: AssignmentStatus;
  readonly createdAt: Date;
  readonly releasedAt: Date | null;
  readonly incidentLat: number;
  readonly incidentLng: number;
  readonly incidentAddress: string;
  readonly incidentSummary: string;
  readonly aiSeverity: string;
}

export interface DispatchAttemptRecord {
  readonly id: AttemptId;
  readonly assignmentId: AssignmentId;
  readonly provider: string;
  readonly targetPhone: E164PhoneNumber;
  readonly idempotencyKey: IdempotencyKey;
  readonly status: DispatchAttemptStatus;
  readonly deadlineAt: Date;
  readonly createdAt: Date;
}

export interface AttemptWithAssignmentRecord {
  readonly attempt: DispatchAttemptRecord;
  readonly assignment: AssignmentRecord;
}

export interface DispatchOutboxEventRecord {
  readonly id: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly payload: unknown;
  readonly createdAt: Date;
}

export interface ReserveUnitAndCreateAttemptInput {
  readonly incidentId: IncidentId;
  readonly jurisdictionId: JurisdictionId;
  readonly expectedIncidentVersion: number;
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly serviceType: ServiceType;
  readonly targetPhone: E164PhoneNumber;
  readonly provider: string;
  readonly idempotencyKey: IdempotencyKey;
  readonly deadlineAt: Date;
  readonly correlationId: CorrelationId;
  readonly now: Date;
}

export type ReserveUnitAndCreateAttemptResult =
  | {
      readonly status: 'reserved';
      readonly assignment: AssignmentRecord;
      readonly attempt: DispatchAttemptRecord;
      readonly outboxEvent: DispatchOutboxEventRecord;
    }
  | {
      readonly status: 'idempotent_replay';
      readonly assignment: AssignmentRecord;
      readonly attempt: DispatchAttemptRecord;
    }
  | { readonly status: 'idempotency_conflict' }
  | { readonly status: 'unit_conflict' }
  | { readonly status: 'service_already_assigned' }
  | { readonly status: 'incident_not_found' }
  | { readonly status: 'forbidden' }
  | { readonly status: 'invalid_incident_status'; readonly currentStatus: IncidentStatus }
  | { readonly status: 'version_conflict'; readonly currentVersion: number };

export interface AcknowledgeAssignmentInput {
  readonly assignmentId: AssignmentId;
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly nextStatus: AssignmentStatus;
  readonly acknowledgedAt: Date;
  readonly correlationId: CorrelationId;
}

export type AcknowledgeAssignmentResult =
  | {
      readonly status: 'acknowledged';
      readonly assignment: AssignmentRecord;
      readonly outboxEvent: DispatchOutboxEventRecord;
    }
  | { readonly status: 'not_found' }
  | { readonly status: 'forbidden' };

export interface GetActiveAssignmentQuery {
  readonly responderId?: ResponderId;
  readonly unitId?: UnitId;
}

export interface DispatchRepository {
  getIncidentForDispatch(
    incidentId: IncidentId,
    jurisdictionId: JurisdictionId
  ): Promise<DispatchIncidentRecord | null>;
  findAttemptByIdempotencyKey(
    idempotencyKey: IdempotencyKey
  ): Promise<AttemptWithAssignmentRecord | null>;
  reserveUnitAndCreateAttemptAtomic(
    input: ReserveUnitAndCreateAttemptInput
  ): Promise<ReserveUnitAndCreateAttemptResult>;
  acknowledgeAssignmentAtomic(
    input: AcknowledgeAssignmentInput
  ): Promise<AcknowledgeAssignmentResult>;
  getActiveAssignment(query: GetActiveAssignmentQuery): Promise<AssignmentRecord | null>;
}

export type PrismaAssignmentWithRelations = PrismaDispatchAssignment & {
  responder: PrismaResponder;
  incident: PrismaIncident;
};

export type PrismaAttemptWithRelations = PrismaDispatchAttempt & {
  assignment: PrismaAssignmentWithRelations;
};

export interface LockedIncidentRow {
  readonly id: string;
  readonly jurisdiction_id: string;
  readonly status: string;
  readonly version: number;
  readonly caller_location: unknown;
  readonly ai_recommended_dispatch: unknown;
  readonly ai_summary: string | null;
  readonly ai_severity: string | null;
}

export interface LockedResponderRow {
  readonly id: string;
  readonly jurisdiction_id: string;
  readonly unit_id: string;
  readonly service_type: string;
  readonly phone_number: string | null;
  readonly status: string;
}

export interface DispatchPrismaTx extends OutboxTransactionClient {
  $queryRaw<TResult = unknown>(query: Prisma.Sql): Promise<TResult>;
  readonly incident: {
    update(args: Prisma.IncidentUpdateArgs): Promise<PrismaIncident>;
  };
  readonly responder: {
    update(args: Prisma.ResponderUpdateArgs): Promise<PrismaResponder>;
  };
  readonly dispatchAssignment: {
    create(args: {
      data: Prisma.DispatchAssignmentUncheckedCreateInput;
      include: { responder: true; incident: true };
    }): Promise<PrismaAssignmentWithRelations>;
    findFirst(
      args: Prisma.DispatchAssignmentFindFirstArgs
    ): Promise<PrismaDispatchAssignment | null>;
    findUnique(args: {
      where: Prisma.DispatchAssignmentWhereUniqueInput;
      include: { responder: true; incident: true };
    }): Promise<PrismaAssignmentWithRelations | null>;
    update(args: {
      where: Prisma.DispatchAssignmentWhereUniqueInput;
      data: Prisma.DispatchAssignmentUncheckedUpdateInput;
      include: { responder: true; incident: true };
    }): Promise<PrismaAssignmentWithRelations>;
  };
  readonly dispatchAttempt: {
    findUnique(args: {
      where: Prisma.DispatchAttemptWhereUniqueInput;
      include: { assignment: { include: { responder: true; incident: true } } };
    }): Promise<PrismaAttemptWithRelations | null>;
    findFirst(args: Prisma.DispatchAttemptFindFirstArgs): Promise<PrismaDispatchAttempt | null>;
    create(args: Prisma.DispatchAttemptCreateArgs): Promise<PrismaDispatchAttempt>;
    update(args: Prisma.DispatchAttemptUpdateArgs): Promise<PrismaDispatchAttempt>;
  };
}

export interface DispatchPrismaClient extends TransactionalClient<DispatchPrismaTx> {
  readonly incident: {
    findFirst(args: Prisma.IncidentFindFirstArgs): Promise<PrismaIncident | null>;
  };
  readonly dispatchAssignment: {
    findFirst(args: {
      where: Prisma.DispatchAssignmentWhereInput;
      orderBy: Prisma.DispatchAssignmentOrderByWithRelationInput;
      include: { responder: true; incident: true };
    }): Promise<PrismaAssignmentWithRelations | null>;
  };
  readonly dispatchAttempt: {
    findUnique(args: {
      where: Prisma.DispatchAttemptWhereUniqueInput;
      include: { assignment: { include: { responder: true; incident: true } } };
    }): Promise<PrismaAttemptWithRelations | null>;
  };
}

function parseCallerLocation(raw: unknown): CallerLocation | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const parsed = CallerLocationSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function parseRecommendedDispatch(raw: unknown): ServiceType[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const services: ServiceType[] = [];
  for (const item of raw) {
    const parsed = ServiceTypeSchema.safeParse(item);
    if (parsed.success && !services.includes(parsed.data)) {
      services.push(parsed.data);
    }
  }
  return services;
}

export function parseIncidentStatusOrThrow(raw: string, incidentId: string): IncidentStatus {
  const parsed = IncidentStatusSchema.safeParse(raw);
  if (!parsed.success) {
    throw new DomainError({
      code: 'INTERNAL_ERROR',
      message: `Invalid persisted incident status '${raw}' for incident ${incidentId}`,
    });
  }
  return parsed.data;
}

export function parseAssignmentStatusOrThrow(raw: string, assignmentId: string): AssignmentStatus {
  const parsed = AssignmentStatusSchema.safeParse(raw);
  if (!parsed.success) {
    throw new DomainError({
      code: 'INTERNAL_ERROR',
      message: `Invalid persisted assignment status '${raw}' for assignment ${assignmentId}`,
    });
  }
  return parsed.data;
}

export function parseAttemptStatusOrThrow(raw: string, attemptId: string): DispatchAttemptStatus {
  const parsed = DispatchAttemptStatusSchema.safeParse(raw);
  if (!parsed.success) {
    throw new DomainError({
      code: 'INTERNAL_ERROR',
      message: `Invalid persisted attempt status '${raw}' for attempt ${attemptId}`,
    });
  }
  return parsed.data;
}

function parseServiceTypeOrThrow(raw: string, entityLabel: string): ServiceType {
  const parsed = ServiceTypeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new DomainError({
      code: 'INTERNAL_ERROR',
      message: `Invalid persisted serviceType '${raw}' for ${entityLabel}`,
    });
  }
  return parsed.data;
}

export function mapIncidentRecord(row: {
  id: string;
  jurisdictionId: string;
  status: string;
  version: number;
  callerLocation: unknown;
  aiRecommendedDispatch: unknown;
  aiSummary: string | null;
  aiSeverity: string | null;
}): DispatchIncidentRecord {
  const parsedSeverity = AiSeveritySchema.safeParse(row.aiSeverity);
  return {
    id: parseIncidentId(row.id),
    jurisdictionId: parseJurisdictionId(row.jurisdictionId),
    status: parseIncidentStatusOrThrow(row.status, row.id),
    version: row.version,
    callerLocation: parseCallerLocation(row.callerLocation),
    aiRecommendedDispatch: parseRecommendedDispatch(row.aiRecommendedDispatch),
    aiSummary: row.aiSummary,
    aiSeverity: parsedSeverity.success ? parsedSeverity.data : null,
  };
}

export function mapAssignmentRecord(row: PrismaAssignmentWithRelations): AssignmentRecord {
  const location = parseCallerLocation(row.incident.callerLocation);
  return {
    id: parseAssignmentId(row.id),
    incidentId: parseIncidentId(row.incidentId),
    responderId: parseResponderId(row.responderId),
    unitId: parseUnitId(row.responder.unitId),
    serviceType: parseServiceTypeOrThrow(row.serviceType, `assignment ${row.id}`),
    status: parseAssignmentStatusOrThrow(row.status, row.id),
    createdAt: row.createdAt,
    releasedAt: row.releasedAt,
    incidentLat: location?.lat ?? 0,
    incidentLng: location?.lng ?? 0,
    incidentAddress: location?.address ?? '',
    incidentSummary: row.incident.aiSummary ?? '',
    aiSeverity: row.incident.aiSeverity ?? '',
  };
}

export function mapAttemptRecord(row: PrismaDispatchAttempt): DispatchAttemptRecord {
  return {
    id: parseAttemptId(row.id),
    assignmentId: parseAssignmentId(row.assignmentId),
    provider: row.provider,
    targetPhone: parseE164Phone(row.targetPhone),
    idempotencyKey: parseIdempotencyKey(row.idempotencyKey),
    status: parseAttemptStatusOrThrow(row.status, row.id),
    deadlineAt: row.deadlineAt,
    createdAt: row.createdAt,
  };
}

export function mapOutboxRecord(row: PrismaOutboxEvent): DispatchOutboxEventRecord {
  return {
    id: row.id,
    aggregateType: row.aggregateType,
    aggregateId: row.aggregateId,
    eventType: row.eventType,
    payload: row.payload,
    createdAt: row.createdAt,
  };
}

export function buildAttemptRequestedOutboxPayload(input: {
  readonly eventId: string;
  readonly occurredAt: Date;
  readonly correlationId: CorrelationId;
  readonly jurisdictionId: JurisdictionId;
  readonly incidentId: IncidentId;
  readonly assignmentId: AssignmentId;
  readonly attemptId: AttemptId;
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly serviceType: ServiceType;
  readonly targetPhone: E164PhoneNumber;
  readonly idempotencyKey: IdempotencyKey;
  readonly deadlineAt: Date;
}) {
  return DispatchAttemptRequestedEventV1Schema.parse({
    eventId: input.eventId,
    schemaVersion: 1,
    occurredAt: input.occurredAt.toISOString(),
    correlationId: input.correlationId,
    jurisdictionId: input.jurisdictionId,
    eventType: 'dispatch.attempt_requested',
    payload: {
      incidentId: input.incidentId,
      assignmentId: input.assignmentId,
      attemptId: input.attemptId,
      responderId: input.responderId,
      unitId: input.unitId,
      serviceType: input.serviceType,
      targetPhone: input.targetPhone,
      idempotencyKey: input.idempotencyKey,
      deadlineAt: input.deadlineAt.toISOString(),
    },
  });
}

export function buildAcknowledgedOutboxPayload(input: {
  readonly eventId: string;
  readonly occurredAt: Date;
  readonly correlationId: CorrelationId;
  readonly jurisdictionId: JurisdictionId;
  readonly incidentId: IncidentId;
  readonly assignmentId: AssignmentId;
  readonly attemptId?: AttemptId;
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly status?: AssignmentStatus;
  readonly acknowledgedAt: Date;
}) {
  return DispatchAcknowledgedEventV1Schema.parse({
    eventId: input.eventId,
    schemaVersion: 1,
    occurredAt: input.occurredAt.toISOString(),
    correlationId: input.correlationId,
    jurisdictionId: input.jurisdictionId,
    eventType: 'dispatch.acknowledged',
    payload: {
      incidentId: input.incidentId,
      assignmentId: input.assignmentId,
      ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
      responderId: input.responderId,
      unitId: input.unitId,
      ...(input.status !== undefined ? { status: input.status } : {}),
      acknowledgedAt: input.acknowledgedAt.toISOString(),
    },
  });
}

interface PrismaUniqueViolationError {
  readonly code: 'P2002';
  readonly message?: string;
  readonly meta?: { readonly target?: unknown };
}

export function isPrismaUniqueViolation(error: unknown): error is PrismaUniqueViolationError {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

export function uniqueViolationTargetMatches(
  error: PrismaUniqueViolationError,
  token: string
): boolean {
  const target = error.meta?.target;
  if (Array.isArray(target) && target.some((entry) => String(entry).includes(token))) {
    return true;
  }
  if (typeof target === 'string' && target.includes(token)) {
    return true;
  }
  return typeof error.message === 'string' && error.message.includes(token);
}
