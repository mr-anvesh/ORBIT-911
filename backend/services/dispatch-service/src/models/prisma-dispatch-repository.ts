import { randomUUID } from 'node:crypto';
import {
  assertAssignmentTransition,
  canTransitionDispatchAttempt,
  parseAssignmentId,
  parseAttemptId,
  parseCorrelationId,
  parseIncidentId,
  parseJurisdictionId,
  parseResponderId,
  parseUnitId,
  type IdempotencyKey,
  type IncidentId,
  type JurisdictionId,
} from '@orbit/contracts';
import { Prisma, insertOutboxEvent, withOutboxTransaction } from '@orbit/db';
import {
  buildAcknowledgedOutboxPayload,
  buildAttemptRequestedOutboxPayload,
  isPrismaUniqueViolation,
  mapAssignmentRecord,
  mapAttemptRecord,
  mapIncidentRecord,
  mapOutboxRecord,
  parseAssignmentStatusOrThrow,
  parseAttemptStatusOrThrow,
  parseIncidentStatusOrThrow,
  uniqueViolationTargetMatches,
  type AcknowledgeAssignmentInput,
  type AcknowledgeAssignmentResult,
  type AssignmentRecord,
  type AttemptWithAssignmentRecord,
  type DispatchIncidentRecord,
  type DispatchPrismaClient,
  type DispatchPrismaTx,
  type DispatchRepository,
  type GetActiveAssignmentQuery,
  type LockedIncidentRow,
  type LockedResponderRow,
  type ReserveUnitAndCreateAttemptInput,
  type ReserveUnitAndCreateAttemptResult,
} from './dispatch-repository-types.js';

/**
 * PostgreSQL-backed `DispatchRepository` using `@orbit/db` transactional outbox helpers,
 * row-level `FOR UPDATE` locking, and `P2002` handling for the partial unique indexes
 * `idx_active_assignment` on `dispatch_assignments(responder_id) WHERE released_at IS NULL`
 * and `idx_active_incident_service` on `dispatch_assignments(incident_id, service_type) WHERE released_at IS NULL`.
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

          const existingActiveServiceAssignment = await tx.dispatchAssignment.findFirst({
            where: {
              incidentId: input.incidentId,
              serviceType: input.serviceType,
              releasedAt: null,
            },
          });

          if (existingActiveServiceAssignment !== null) {
            return { status: 'service_already_assigned' };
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
            responderRow.service_type !== input.serviceType ||
            responderRow.status !== 'on-duty'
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
          uniqueViolationTargetMatches(error, 'idx_active_incident_service') ||
          (uniqueViolationTargetMatches(error, 'incident_id') &&
            uniqueViolationTargetMatches(error, 'service_type')) ||
          (uniqueViolationTargetMatches(error, 'incidentId') &&
            uniqueViolationTargetMatches(error, 'serviceType'))
        ) {
          return { status: 'service_already_assigned' };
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
          (String(input.unitId) !== String(input.responderId) &&
            existing.responder.unitId !== input.unitId)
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
          status: input.nextStatus,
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
