import { randomUUID } from 'node:crypto';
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
  assertAssignmentTransition,
  canTransitionDispatchAttempt,
  parseAssignmentId,
  parseAttemptId,
  parseCorrelationId,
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
import {
  Prisma,
  insertOutboxEvent,
  withOutboxTransaction,
  type DispatchAssignment as PrismaDispatchAssignment,
  type DispatchAttempt as PrismaDispatchAttempt,
  type Incident as PrismaIncident,
  type OutboxEvent as PrismaOutboxEvent,
  type OutboxTransactionClient,
  type Responder as PrismaResponder,
  type TransactionalClient,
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

type PrismaAssignmentWithRelations = PrismaDispatchAssignment & {
  responder: PrismaResponder;
  incident: PrismaIncident;
};

type PrismaAttemptWithRelations = PrismaDispatchAttempt & {
  assignment: PrismaAssignmentWithRelations;
};

interface LockedIncidentRow {
  readonly id: string;
  readonly jurisdiction_id: string;
  readonly status: string;
  readonly version: number;
  readonly caller_location: unknown;
  readonly ai_recommended_dispatch: unknown;
  readonly ai_summary: string | null;
  readonly ai_severity: string | null;
}

interface LockedResponderRow {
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

function parseIncidentStatusOrThrow(raw: string, incidentId: string): IncidentStatus {
  const parsed = IncidentStatusSchema.safeParse(raw);
  if (!parsed.success) {
    throw new DomainError({
      code: 'INTERNAL_ERROR',
      message: `Invalid persisted incident status '${raw}' for incident ${incidentId}`,
    });
  }
  return parsed.data;
}

function parseAssignmentStatusOrThrow(raw: string, assignmentId: string): AssignmentStatus {
  const parsed = AssignmentStatusSchema.safeParse(raw);
  if (!parsed.success) {
    throw new DomainError({
      code: 'INTERNAL_ERROR',
      message: `Invalid persisted assignment status '${raw}' for assignment ${assignmentId}`,
    });
  }
  return parsed.data;
}

function parseAttemptStatusOrThrow(raw: string, attemptId: string): DispatchAttemptStatus {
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

function mapIncidentRecord(row: {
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

function mapAssignmentRecord(row: PrismaAssignmentWithRelations): AssignmentRecord {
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

function mapAttemptRecord(row: PrismaDispatchAttempt): DispatchAttemptRecord {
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

function mapOutboxRecord(row: PrismaOutboxEvent): DispatchOutboxEventRecord {
  return {
    id: row.id,
    aggregateType: row.aggregateType,
    aggregateId: row.aggregateId,
    eventType: row.eventType,
    payload: row.payload,
    createdAt: row.createdAt,
  };
}

function buildAttemptRequestedOutboxPayload(input: {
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

function buildAcknowledgedOutboxPayload(input: {
  readonly eventId: string;
  readonly occurredAt: Date;
  readonly correlationId: CorrelationId;
  readonly jurisdictionId: JurisdictionId;
  readonly incidentId: IncidentId;
  readonly assignmentId: AssignmentId;
  readonly attemptId?: AttemptId;
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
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
      acknowledgedAt: input.acknowledgedAt.toISOString(),
    },
  });
}

interface PrismaUniqueViolationError {
  readonly code: 'P2002';
  readonly message?: string;
  readonly meta?: { readonly target?: unknown };
}

function isPrismaUniqueViolation(error: unknown): error is PrismaUniqueViolationError {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

function uniqueViolationTargetMatches(error: PrismaUniqueViolationError, token: string): boolean {
  const target = error.meta?.target;
  if (Array.isArray(target) && target.some((entry) => String(entry).includes(token))) {
    return true;
  }
  if (typeof target === 'string' && target.includes(token)) {
    return true;
  }
  return typeof error.message === 'string' && error.message.includes(token);
}

/**
 * PostgreSQL-backed `DispatchRepository` using `@orbit/db` transactional outbox helpers,
 * row-level `FOR UPDATE` locking, and `P2002` handling for the partial unique index
 * `idx_active_assignment` on `dispatch_assignments(responder_id) WHERE released_at IS NULL`.
 */
export class PrismaDispatchRepository implements DispatchRepository {
  private readonly primary: DispatchPrismaClient;

  public constructor(client: DispatchPrismaClient) {
    this.primary = client;
  }

  public async getIncidentForDispatch(
    incidentId: IncidentId,
    jurisdictionId: JurisdictionId
  ): Promise<DispatchIncidentRecord | null> {
    const row = await this.primary.incident.findFirst({
      where: {
        id: incidentId,
        jurisdictionId,
      },
    });
    if (row === null) {
      return null;
    }
    return mapIncidentRecord(row);
  }

  public async findAttemptByIdempotencyKey(
    idempotencyKey: IdempotencyKey
  ): Promise<AttemptWithAssignmentRecord | null> {
    const row = await this.primary.dispatchAttempt.findUnique({
      where: { idempotencyKey },
      include: {
        assignment: {
          include: { responder: true, incident: true },
        },
      },
    });
    if (row === null) {
      return null;
    }
    return {
      attempt: mapAttemptRecord(row),
      assignment: mapAssignmentRecord(row.assignment),
    };
  }

  public async reserveUnitAndCreateAttemptAtomic(
    input: ReserveUnitAndCreateAttemptInput
  ): Promise<ReserveUnitAndCreateAttemptResult> {
    try {
      return await withOutboxTransaction<ReserveUnitAndCreateAttemptResult, DispatchPrismaTx>(
        this.primary,
        async (tx) => {
          const incidentRows = await tx.$queryRaw<LockedIncidentRow[]>(Prisma.sql`
            SELECT
              id,
              jurisdiction_id,
              status,
              version,
              caller_location,
              ai_recommended_dispatch,
              ai_summary,
              ai_severity
            FROM incidents
            WHERE id = ${input.incidentId}::uuid
            FOR UPDATE
          `);

          const incidentRow = incidentRows[0];
          if (incidentRow === undefined) {
            return { status: 'incident_not_found' };
          }

          if (incidentRow.jurisdiction_id !== input.jurisdictionId) {
            return { status: 'forbidden' };
          }

          const existingAttempt = await tx.dispatchAttempt.findUnique({
            where: { idempotencyKey: input.idempotencyKey },
            include: {
              assignment: {
                include: { responder: true, incident: true },
              },
            },
          });

          if (existingAttempt !== null) {
            if (existingAttempt.assignment.incidentId !== input.incidentId) {
              return { status: 'idempotency_conflict' };
            }
            return {
              status: 'idempotent_replay',
              assignment: mapAssignmentRecord(existingAttempt.assignment),
              attempt: mapAttemptRecord(existingAttempt),
            };
          }

          const currentStatus = parseIncidentStatusOrThrow(incidentRow.status, incidentRow.id);
          if (currentStatus !== 'approved' && currentStatus !== 'dispatched') {
            return { status: 'invalid_incident_status', currentStatus };
          }

          if (incidentRow.version !== input.expectedIncidentVersion) {
            return { status: 'version_conflict', currentVersion: incidentRow.version };
          }

          const responderRows = await tx.$queryRaw<LockedResponderRow[]>(Prisma.sql`
            SELECT
              id,
              jurisdiction_id,
              unit_id,
              service_type,
              phone_number,
              status
            FROM responders
            WHERE id = ${input.responderId}::uuid
            FOR UPDATE
          `);

          const responderRow = responderRows[0];
          if (
            responderRow === undefined ||
            responderRow.jurisdiction_id !== input.jurisdictionId ||
            responderRow.service_type !== input.serviceType
          ) {
            return { status: 'unit_conflict' };
          }

          const assignmentRow = await tx.dispatchAssignment.create({
            data: {
              incidentId: input.incidentId,
              responderId: input.responderId,
              serviceType: input.serviceType,
              status: 'reserved',
              releasedAt: null,
              createdAt: input.now,
            },
            include: {
              responder: true,
              incident: true,
            },
          });

          const attemptId = parseAttemptId(randomUUID());
          const attemptRow = await tx.dispatchAttempt.create({
            data: {
              id: attemptId,
              assignmentId: assignmentRow.id,
              provider: input.provider,
              targetPhone: input.targetPhone,
              idempotencyKey: input.idempotencyKey,
              status: 'pending',
              deadlineAt: input.deadlineAt,
              createdAt: input.now,
            },
          });

          await tx.responder.update({
            where: { id: input.responderId },
            data: { status: 'dispatched' },
          });

          if (currentStatus === 'approved') {
            await tx.incident.update({
              where: { id: input.incidentId },
              data: { status: 'dispatched' },
            });
          }

          const eventId = randomUUID();
          const outboxPayload = buildAttemptRequestedOutboxPayload({
            eventId,
            occurredAt: input.now,
            correlationId: parseCorrelationId(input.correlationId),
            jurisdictionId: input.jurisdictionId,
            incidentId: input.incidentId,
            assignmentId: parseAssignmentId(assignmentRow.id),
            attemptId,
            responderId: input.responderId,
            unitId: parseUnitId(assignmentRow.responder.unitId),
            serviceType: input.serviceType,
            targetPhone: input.targetPhone,
            idempotencyKey: input.idempotencyKey,
            deadlineAt: input.deadlineAt,
          });

          const outboxRow = await insertOutboxEvent(tx, {
            id: eventId,
            aggregateType: 'dispatch_assignment',
            aggregateId: assignmentRow.id,
            eventType: outboxPayload.eventType,
            payload: outboxPayload as Prisma.InputJsonValue,
          });

          return {
            status: 'reserved',
            assignment: mapAssignmentRecord(assignmentRow),
            attempt: mapAttemptRecord(attemptRow),
            outboxEvent: mapOutboxRecord(outboxRow),
          };
        }
      );
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        if (
          uniqueViolationTargetMatches(error, 'idempotency_key') ||
          uniqueViolationTargetMatches(error, 'idempotencyKey') ||
          uniqueViolationTargetMatches(error, 'dispatch_attempts_idempotency_key_key')
        ) {
          const existing = await this.findAttemptByIdempotencyKey(input.idempotencyKey);
          if (existing !== null) {
            if (existing.assignment.incidentId !== input.incidentId) {
              return { status: 'idempotency_conflict' };
            }
            return {
              status: 'idempotent_replay',
              assignment: existing.assignment,
              attempt: existing.attempt,
            };
          }
          return { status: 'idempotency_conflict' };
        }

        if (
          uniqueViolationTargetMatches(error, 'idx_active_assignment') ||
          uniqueViolationTargetMatches(error, 'responder_id') ||
          uniqueViolationTargetMatches(error, 'responderId')
        ) {
          return { status: 'unit_conflict' };
        }
      }
      throw error;
    }
  }

  public async acknowledgeAssignmentAtomic(
    input: AcknowledgeAssignmentInput
  ): Promise<AcknowledgeAssignmentResult> {
    return withOutboxTransaction<AcknowledgeAssignmentResult, DispatchPrismaTx>(
      this.primary,
      async (tx) => {
        const existing = await tx.dispatchAssignment.findUnique({
          where: { id: input.assignmentId },
          include: {
            responder: true,
            incident: true,
          },
        });

        if (existing === null) {
          return { status: 'not_found' };
        }

        if (
          existing.responderId !== input.responderId ||
          existing.responder.unitId !== input.unitId
        ) {
          return { status: 'forbidden' };
        }

        const currentStatus = parseAssignmentStatusOrThrow(existing.status, existing.id);
        assertAssignmentTransition(currentStatus, input.nextStatus);

        const shouldRelease = input.nextStatus === 'completed' || input.nextStatus === 'cancelled';

        const updated = await tx.dispatchAssignment.update({
          where: { id: existing.id },
          data: {
            status: input.nextStatus,
            ...(shouldRelease ? { releasedAt: input.acknowledgedAt } : {}),
          },
          include: {
            responder: true,
            incident: true,
          },
        });

        if (shouldRelease) {
          await tx.responder.update({
            where: { id: existing.responderId },
            data: { status: 'on-duty' },
          });
        }

        const latestAttempt = await tx.dispatchAttempt.findFirst({
          where: { assignmentId: existing.id },
          orderBy: { createdAt: 'desc' },
        });

        if (latestAttempt !== null) {
          const attemptStatus = parseAttemptStatusOrThrow(latestAttempt.status, latestAttempt.id);
          if (canTransitionDispatchAttempt(attemptStatus, 'succeeded')) {
            await tx.dispatchAttempt.update({
              where: { id: latestAttempt.id },
              data: { status: 'succeeded' },
            });
          }
        }

        const eventId = randomUUID();
        const outboxPayload = buildAcknowledgedOutboxPayload({
          eventId,
          occurredAt: input.acknowledgedAt,
          correlationId: parseCorrelationId(input.correlationId),
          jurisdictionId: parseJurisdictionId(existing.incident.jurisdictionId),
          incidentId: parseIncidentId(existing.incidentId),
          assignmentId: parseAssignmentId(existing.id),
          ...(latestAttempt !== null ? { attemptId: parseAttemptId(latestAttempt.id) } : {}),
          responderId: parseResponderId(existing.responderId),
          unitId: parseUnitId(existing.responder.unitId),
          acknowledgedAt: input.acknowledgedAt,
        });

        const outboxRow = await insertOutboxEvent(tx, {
          id: eventId,
          aggregateType: 'dispatch_assignment',
          aggregateId: existing.id,
          eventType: outboxPayload.eventType,
          payload: outboxPayload as Prisma.InputJsonValue,
        });

        return {
          status: 'acknowledged',
          assignment: mapAssignmentRecord(updated),
          outboxEvent: mapOutboxRecord(outboxRow),
        };
      }
    );
  }

  public async getActiveAssignment(
    query: GetActiveAssignmentQuery
  ): Promise<AssignmentRecord | null> {
    const where: Prisma.DispatchAssignmentWhereInput = {
      releasedAt: null,
      ...(query.responderId !== undefined ? { responderId: query.responderId } : {}),
      ...(query.unitId !== undefined ? { responder: { unitId: query.unitId } } : {}),
    };

    const row = await this.primary.dispatchAssignment.findFirst({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        responder: true,
        incident: true,
      },
    });

    return row !== null ? mapAssignmentRecord(row) : null;
  }
}

interface MutableIncident {
  readonly id: IncidentId;
  readonly jurisdictionId: JurisdictionId;
  status: IncidentStatus;
  version: number;
  callerLocation: CallerLocation | null;
  aiRecommendedDispatch: ServiceType[];
  aiSummary: string | null;
  aiSeverity: AiSeverity | null;
}

interface MutableResponder {
  readonly id: ResponderId;
  readonly jurisdictionId: JurisdictionId;
  readonly unitId: UnitId;
  readonly serviceType: ServiceType;
  phoneNumber: E164PhoneNumber | null;
  status: 'off-duty' | 'on-duty' | 'dispatched';
}

interface MutableAssignment {
  readonly id: AssignmentId;
  readonly incidentId: IncidentId;
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly serviceType: ServiceType;
  status: AssignmentStatus;
  readonly createdAt: Date;
  releasedAt: Date | null;
}

interface MutableAttempt {
  readonly id: AttemptId;
  readonly assignmentId: AssignmentId;
  readonly provider: string;
  readonly targetPhone: E164PhoneNumber;
  readonly idempotencyKey: IdempotencyKey;
  status: DispatchAttemptStatus;
  readonly deadlineAt: Date;
  readonly createdAt: Date;
}

/**
 * In-memory `DispatchRepository` enforcing atomic single-active-reservation semantics,
 * optimistic version checks, idempotency key uniqueness, and validated outbox recording
 * for unit and live in-process gRPC testing without PostgreSQL.
 */
export class InMemoryDispatchRepository implements DispatchRepository {
  private readonly incidents = new Map<IncidentId, MutableIncident>();
  private readonly responders = new Map<ResponderId, MutableResponder>();
  private readonly assignments = new Map<AssignmentId, MutableAssignment>();
  private readonly activeAssignmentByResponder = new Map<ResponderId, AssignmentId>();
  private readonly attemptsByIdempotencyKey = new Map<IdempotencyKey, MutableAttempt>();
  private readonly attemptsByAssignment = new Map<AssignmentId, MutableAttempt[]>();
  private readonly outboxEvents: DispatchOutboxEventRecord[] = [];

  public seedIncident(incident: DispatchIncidentRecord): void {
    this.incidents.set(incident.id, {
      id: incident.id,
      jurisdictionId: incident.jurisdictionId,
      status: incident.status,
      version: incident.version,
      callerLocation: incident.callerLocation ? { ...incident.callerLocation } : null,
      aiRecommendedDispatch: [...incident.aiRecommendedDispatch],
      aiSummary: incident.aiSummary,
      aiSeverity: incident.aiSeverity,
    });
  }

  public seedResponder(responder: DispatchResponderRecord): void {
    this.responders.set(responder.id, { ...responder });
  }

  public getOutboxEvents(): readonly DispatchOutboxEventRecord[] {
    return this.outboxEvents.map((event) => ({ ...event }));
  }

  public listAssignments(): readonly AssignmentRecord[] {
    return Array.from(this.assignments.values(), (assignment) =>
      this.toAssignmentRecord(assignment)
    );
  }

  public listAttempts(): readonly DispatchAttemptRecord[] {
    return Array.from(this.attemptsByIdempotencyKey.values(), (attempt) => ({ ...attempt }));
  }

  public async getIncidentForDispatch(
    incidentId: IncidentId,
    jurisdictionId: JurisdictionId
  ): Promise<DispatchIncidentRecord | null> {
    const incident = this.incidents.get(incidentId);
    if (incident === undefined || incident.jurisdictionId !== jurisdictionId) {
      return null;
    }
    return {
      ...incident,
      callerLocation: incident.callerLocation ? { ...incident.callerLocation } : null,
      aiRecommendedDispatch: [...incident.aiRecommendedDispatch],
    };
  }

  public async findAttemptByIdempotencyKey(
    idempotencyKey: IdempotencyKey
  ): Promise<AttemptWithAssignmentRecord | null> {
    const attempt = this.attemptsByIdempotencyKey.get(idempotencyKey);
    if (attempt === undefined) {
      return null;
    }
    const assignment = this.assignments.get(attempt.assignmentId);
    if (assignment === undefined) {
      return null;
    }
    return {
      attempt: { ...attempt },
      assignment: this.toAssignmentRecord(assignment),
    };
  }

  public async reserveUnitAndCreateAttemptAtomic(
    input: ReserveUnitAndCreateAttemptInput
  ): Promise<ReserveUnitAndCreateAttemptResult> {
    // Keep all checks and mutations synchronous with zero awaits inside this method
    // so concurrent Promise.all dispatches serialize atomically like Postgres FOR UPDATE + P2002.
    const incident = this.incidents.get(input.incidentId);
    if (incident === undefined) {
      return { status: 'incident_not_found' };
    }

    if (incident.jurisdictionId !== input.jurisdictionId) {
      return { status: 'forbidden' };
    }

    const existingAttempt = this.attemptsByIdempotencyKey.get(input.idempotencyKey);
    if (existingAttempt !== undefined) {
      const existingAssignment = this.assignments.get(existingAttempt.assignmentId);
      if (existingAssignment === undefined || existingAssignment.incidentId !== input.incidentId) {
        return { status: 'idempotency_conflict' };
      }
      return {
        status: 'idempotent_replay',
        assignment: this.toAssignmentRecord(existingAssignment),
        attempt: { ...existingAttempt },
      };
    }

    if (incident.status !== 'approved' && incident.status !== 'dispatched') {
      return { status: 'invalid_incident_status', currentStatus: incident.status };
    }

    if (incident.version !== input.expectedIncidentVersion) {
      return { status: 'version_conflict', currentVersion: incident.version };
    }

    const responder = this.responders.get(input.responderId);
    if (
      responder !== undefined &&
      (responder.jurisdictionId !== input.jurisdictionId ||
        responder.serviceType !== input.serviceType)
    ) {
      return { status: 'unit_conflict' };
    }

    if (this.activeAssignmentByResponder.has(input.responderId)) {
      return { status: 'unit_conflict' };
    }

    const assignmentId = parseAssignmentId(randomUUID());
    const assignment: MutableAssignment = {
      id: assignmentId,
      incidentId: input.incidentId,
      responderId: input.responderId,
      unitId: responder?.unitId ?? input.unitId,
      serviceType: input.serviceType,
      status: 'reserved',
      createdAt: input.now,
      releasedAt: null,
    };

    const attemptId = parseAttemptId(randomUUID());
    const attempt: MutableAttempt = {
      id: attemptId,
      assignmentId,
      provider: input.provider,
      targetPhone: input.targetPhone,
      idempotencyKey: input.idempotencyKey,
      status: 'pending',
      deadlineAt: input.deadlineAt,
      createdAt: input.now,
    };

    const eventId = randomUUID();
    const outboxPayload = buildAttemptRequestedOutboxPayload({
      eventId,
      occurredAt: input.now,
      correlationId: input.correlationId,
      jurisdictionId: input.jurisdictionId,
      incidentId: input.incidentId,
      assignmentId,
      attemptId,
      responderId: input.responderId,
      unitId: assignment.unitId,
      serviceType: input.serviceType,
      targetPhone: input.targetPhone,
      idempotencyKey: input.idempotencyKey,
      deadlineAt: input.deadlineAt,
    });

    const outboxEvent: DispatchOutboxEventRecord = {
      id: eventId,
      aggregateType: 'dispatch_assignment',
      aggregateId: assignmentId,
      eventType: outboxPayload.eventType,
      payload: outboxPayload,
      createdAt: input.now,
    };

    this.assignments.set(assignmentId, assignment);
    this.activeAssignmentByResponder.set(input.responderId, assignmentId);
    this.attemptsByIdempotencyKey.set(input.idempotencyKey, attempt);
    this.attemptsByAssignment.set(assignmentId, [attempt]);
    this.outboxEvents.push(outboxEvent);

    if (responder !== undefined) {
      responder.status = 'dispatched';
    }
    if (incident.status === 'approved') {
      incident.status = 'dispatched';
    }

    return {
      status: 'reserved',
      assignment: this.toAssignmentRecord(assignment),
      attempt: { ...attempt },
      outboxEvent: { ...outboxEvent },
    };
  }

  public async acknowledgeAssignmentAtomic(
    input: AcknowledgeAssignmentInput
  ): Promise<AcknowledgeAssignmentResult> {
    const assignment = this.assignments.get(input.assignmentId);
    if (assignment === undefined) {
      return { status: 'not_found' };
    }

    if (assignment.responderId !== input.responderId || assignment.unitId !== input.unitId) {
      return { status: 'forbidden' };
    }

    assertAssignmentTransition(assignment.status, input.nextStatus);

    const incident = this.incidents.get(assignment.incidentId);
    if (incident === undefined) {
      return { status: 'not_found' };
    }

    assignment.status = input.nextStatus;
    if (input.nextStatus === 'completed' || input.nextStatus === 'cancelled') {
      assignment.releasedAt = input.acknowledgedAt;
      if (this.activeAssignmentByResponder.get(assignment.responderId) === assignment.id) {
        this.activeAssignmentByResponder.delete(assignment.responderId);
      }
      const responder = this.responders.get(assignment.responderId);
      if (responder !== undefined) {
        responder.status = 'on-duty';
      }
    }

    const attempts = this.attemptsByAssignment.get(assignment.id) ?? [];
    const latestAttempt = attempts[attempts.length - 1];
    if (
      latestAttempt !== undefined &&
      canTransitionDispatchAttempt(latestAttempt.status, 'succeeded')
    ) {
      latestAttempt.status = 'succeeded';
    }

    const eventId = randomUUID();
    const outboxPayload = buildAcknowledgedOutboxPayload({
      eventId,
      occurredAt: input.acknowledgedAt,
      correlationId: input.correlationId,
      jurisdictionId: incident.jurisdictionId,
      incidentId: assignment.incidentId,
      assignmentId: assignment.id,
      ...(latestAttempt !== undefined ? { attemptId: latestAttempt.id } : {}),
      responderId: assignment.responderId,
      unitId: assignment.unitId,
      acknowledgedAt: input.acknowledgedAt,
    });

    const outboxEvent: DispatchOutboxEventRecord = {
      id: eventId,
      aggregateType: 'dispatch_assignment',
      aggregateId: assignment.id,
      eventType: outboxPayload.eventType,
      payload: outboxPayload,
      createdAt: input.acknowledgedAt,
    };

    this.outboxEvents.push(outboxEvent);

    return {
      status: 'acknowledged',
      assignment: this.toAssignmentRecord(assignment),
      outboxEvent: { ...outboxEvent },
    };
  }

  public async getActiveAssignment(
    query: GetActiveAssignmentQuery
  ): Promise<AssignmentRecord | null> {
    let matched: MutableAssignment | undefined;

    for (const assignment of this.assignments.values()) {
      if (assignment.releasedAt !== null) {
        continue;
      }
      if (query.responderId !== undefined && assignment.responderId !== query.responderId) {
        continue;
      }
      if (query.unitId !== undefined && assignment.unitId !== query.unitId) {
        continue;
      }
      if (matched === undefined || assignment.createdAt.getTime() > matched.createdAt.getTime()) {
        matched = assignment;
      }
    }

    return matched !== undefined ? this.toAssignmentRecord(matched) : null;
  }

  private toAssignmentRecord(assignment: MutableAssignment): AssignmentRecord {
    const incident = this.incidents.get(assignment.incidentId);
    return {
      id: assignment.id,
      incidentId: assignment.incidentId,
      responderId: assignment.responderId,
      unitId: assignment.unitId,
      serviceType: assignment.serviceType,
      status: assignment.status,
      createdAt: assignment.createdAt,
      releasedAt: assignment.releasedAt,
      incidentLat: incident?.callerLocation?.lat ?? 0,
      incidentLng: incident?.callerLocation?.lng ?? 0,
      incidentAddress: incident?.callerLocation?.address ?? '',
      incidentSummary: incident?.aiSummary ?? '',
      aiSeverity: incident?.aiSeverity ?? '',
    };
  }
}
