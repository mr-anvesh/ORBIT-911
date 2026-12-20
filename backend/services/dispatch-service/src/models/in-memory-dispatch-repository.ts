import { randomUUID } from 'node:crypto';
import {
  assertAssignmentTransition,
  canTransitionDispatchAttempt,
  parseAssignmentId,
  parseAttemptId,
  type AiSeverity,
  type AssignmentId,
  type AssignmentStatus,
  type AttemptId,
  type CallerLocation,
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
  buildAcknowledgedOutboxPayload,
  buildAttemptRequestedOutboxPayload,
  type AcknowledgeAssignmentInput,
  type AcknowledgeAssignmentResult,
  type AssignmentRecord,
  type AttemptWithAssignmentRecord,
  type DispatchAttemptRecord,
  type DispatchIncidentRecord,
  type DispatchOutboxEventRecord,
  type DispatchRepository,
  type DispatchResponderRecord,
  type GetActiveAssignmentQuery,
  type ReserveUnitAndCreateAttemptInput,
  type ReserveUnitAndCreateAttemptResult,
} from './dispatch-repository-types.js';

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

    for (const existing of this.assignments.values()) {
      if (
        existing.releasedAt === null &&
        existing.incidentId === input.incidentId &&
        existing.serviceType === input.serviceType
      ) {
        return { status: 'service_already_assigned' };
      }
    }

    const responder = this.responders.get(input.responderId);
    if (
      responder === undefined ||
      responder.jurisdictionId !== input.jurisdictionId ||
      responder.serviceType !== input.serviceType ||
      responder.status !== 'on-duty'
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

    if (
      assignment.responderId !== input.responderId ||
      (String(input.unitId) !== String(input.responderId) && assignment.unitId !== input.unitId)
    ) {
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
      status: input.nextStatus,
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
