import { randomUUID } from 'node:crypto';
import {
  insertOutboxEvent,
  withOutboxTransaction,
  type AuditLog,
  type OutboxEvent,
  type OutboxEventInput,
  type OutboxTransactionClient,
  type Prisma,
  type TransactionalClient,
} from '@orbit/db';
import type { EscalationReason, EscalationTargetAttemptStatus } from '../utils/escalation-event.js';

export const TIMED_OUT_ATTEMPT_STATUSES = ['pending', 'calling', 'ringing', 'unknown'] as const;
export const SCANNABLE_ATTEMPT_STATUSES = [...TIMED_OUT_ATTEMPT_STATUSES, 'failed'] as const;
export type ScannableAttemptStatus = (typeof SCANNABLE_ATTEMPT_STATUSES)[number];

export const INACTIVE_ASSIGNMENT_STATUSES = [
  'acknowledged',
  'en_route',
  'completed',
  'cancelled',
] as const;

export const ESCALATION_AUDIT_ACTION = 'dispatch.attempt_escalated' as const;
export const ESCALATION_ACTOR_ID = 'escalation-worker' as const;
export const ESCALATION_ACTOR_ROLE = 'system' as const;

const SCANNABLE_STATUS_SET: ReadonlySet<string> = new Set(SCANNABLE_ATTEMPT_STATUSES);
const INACTIVE_ASSIGNMENT_STATUS_SET: ReadonlySet<string> = new Set(INACTIVE_ASSIGNMENT_STATUSES);

function isScannableAttemptStatus(value: string): value is ScannableAttemptStatus {
  return SCANNABLE_STATUS_SET.has(value);
}

export interface ExpiredDispatchAttempt {
  readonly attemptId: string;
  readonly assignmentId: string;
  readonly incidentId: string;
  readonly responderId: string;
  readonly unitId: string;
  readonly jurisdictionId: string;
  readonly correlationId: string;
  readonly serviceType: string;
  readonly provider: string;
  readonly providerCallId: string | null;
  readonly status: ScannableAttemptStatus;
  readonly assignmentStatus: string;
  readonly deadlineAt: Date;
  readonly updatedAt: Date;
  readonly attemptCount: number;
}

export interface EscalateAttemptAtomicInput {
  readonly attemptId: string;
  readonly assignmentId: string;
  readonly nextAttemptStatus: EscalationTargetAttemptStatus;
  readonly releaseAssignment: boolean;
  readonly escalationReason: EscalationReason;
  readonly now?: Date;
  readonly errorMessage?: string;
  readonly metadata?: Record<string, unknown>;
  readonly outboxEvent?: OutboxEventInput;
}

export type EscalateAttemptSkipReason =
  'attempt_not_found' | 'already_transitioned' | 'assignment_inactive';

export type EscalateAttemptAtomicResult =
  | {
      readonly escalated: true;
      readonly auditLogId: string;
      readonly outboxEventId?: string;
    }
  | {
      readonly escalated: false;
      readonly reason: EscalateAttemptSkipReason;
    };

export interface EscalationRepository {
  findExpiredAttempts(now: Date, limit: number): Promise<readonly ExpiredDispatchAttempt[]>;
  escalateAttemptAtomic(input: EscalateAttemptAtomicInput): Promise<EscalateAttemptAtomicResult>;
}

export const EXPIRED_ATTEMPT_INCLUDE = {
  assignment: {
    include: {
      incident: {
        select: {
          id: true,
          jurisdictionId: true,
          correlationId: true,
        },
      },
      responder: {
        select: {
          unitId: true,
        },
      },
      _count: {
        select: {
          attempts: true,
        },
      },
    },
  },
} as const;

export const ATTEMPT_STATUS_SELECT = {
  status: true,
  assignment: {
    select: {
      status: true,
      releasedAt: true,
    },
  },
} as const;

export const ASSIGNMENT_RESPONDER_SELECT = {
  responderId: true,
} as const;

export type EscalationPrismaAttemptRow = Prisma.DispatchAttemptGetPayload<{
  include: typeof EXPIRED_ATTEMPT_INCLUDE;
}>;

export interface EscalationPrismaAttemptStatusRow {
  readonly status: string;
  readonly assignment: {
    readonly status: string;
    readonly releasedAt: Date | null;
  };
}

export interface EscalationPrismaAssignmentResponderRow {
  readonly responderId: string;
}

export interface EscalationPrismaTx extends OutboxTransactionClient {
  readonly dispatchAttempt: {
    updateMany(args: Prisma.DispatchAttemptUpdateManyArgs): Promise<Prisma.BatchPayload>;
    findUnique(args: {
      where: { id: string };
      select: typeof ATTEMPT_STATUS_SELECT;
    }): Promise<EscalationPrismaAttemptStatusRow | null>;
  };
  readonly dispatchAssignment: {
    findUnique(args: {
      where: { id: string };
      select: typeof ASSIGNMENT_RESPONDER_SELECT;
    }): Promise<EscalationPrismaAssignmentResponderRow | null>;
    updateMany(args: Prisma.DispatchAssignmentUpdateManyArgs): Promise<Prisma.BatchPayload>;
  };
  readonly responder: {
    updateMany(args: Prisma.ResponderUpdateManyArgs): Promise<Prisma.BatchPayload>;
  };
  readonly auditLog: {
    create(args: Prisma.AuditLogCreateArgs): Promise<AuditLog>;
  };
}

export interface EscalationPrismaClient extends TransactionalClient<EscalationPrismaTx> {
  readonly dispatchAttempt: {
    findMany(args: {
      where: Prisma.DispatchAttemptWhereInput;
      orderBy: Prisma.DispatchAttemptOrderByWithRelationInput;
      take: number;
      include: typeof EXPIRED_ATTEMPT_INCLUDE;
    }): Promise<EscalationPrismaAttemptRow[]>;
  };
}

class EscalationSkippedError extends Error {
  public readonly reason: EscalateAttemptSkipReason;

  public constructor(reason: EscalateAttemptSkipReason) {
    super(`Escalation skipped: ${reason}`);
    this.name = 'EscalationSkippedError';
    this.reason = reason;
  }
}

function classifySkipReason(
  existing: {
    readonly status: string;
    readonly assignment: { readonly status: string; readonly releasedAt: Date | null };
  } | null
): EscalateAttemptSkipReason {
  if (existing === null) {
    return 'attempt_not_found';
  }
  if (
    existing.assignment.releasedAt !== null ||
    INACTIVE_ASSIGNMENT_STATUS_SET.has(existing.assignment.status)
  ) {
    return 'assignment_inactive';
  }
  return 'already_transitioned';
}

/**
 * Prisma-backed escalation repository executing state transitions, assignment release,
 * audit logging, and optional outbox insertion inside a single ACID transaction.
 */
export class PrismaEscalationRepository implements EscalationRepository {
  private readonly prisma: EscalationPrismaClient;

  public constructor(prisma: EscalationPrismaClient) {
    this.prisma = prisma;
  }

  public async findExpiredAttempts(
    now: Date,
    limit: number
  ): Promise<readonly ExpiredDispatchAttempt[]> {
    const rows = await this.prisma.dispatchAttempt.findMany({
      where: {
        assignment: {
          releasedAt: null,
          status: { notIn: [...INACTIVE_ASSIGNMENT_STATUSES] },
        },
        OR: [
          {
            status: { in: [...TIMED_OUT_ATTEMPT_STATUSES] },
            deadlineAt: { lte: now },
          },
          {
            // Only escalate a 'failed' attempt when no other in-flight attempt remains
            // active on the same assignment so historical failures do not cancel retries.
            status: 'failed',
            assignment: {
              attempts: {
                none: {
                  status: { in: [...TIMED_OUT_ATTEMPT_STATUSES] },
                },
              },
            },
          },
        ],
      },
      orderBy: { deadlineAt: 'asc' },
      take: limit,
      include: EXPIRED_ATTEMPT_INCLUDE,
    });

    const result: ExpiredDispatchAttempt[] = [];
    for (const row of rows) {
      if (!isScannableAttemptStatus(row.status)) {
        continue;
      }
      result.push({
        attemptId: row.id,
        assignmentId: row.assignment.id,
        incidentId: row.assignment.incident.id,
        responderId: row.assignment.responderId,
        unitId: row.assignment.responder.unitId,
        jurisdictionId: row.assignment.incident.jurisdictionId,
        correlationId: row.assignment.incident.correlationId ?? row.assignment.incident.id,
        serviceType: row.assignment.serviceType,
        provider: row.provider,
        providerCallId: row.providerCallId,
        status: row.status,
        assignmentStatus: row.assignment.status,
        deadlineAt: row.deadlineAt,
        updatedAt: row.updatedAt,
        attemptCount: row.assignment._count.attempts,
      });
    }
    return result;
  }

  public async escalateAttemptAtomic(
    input: EscalateAttemptAtomicInput
  ): Promise<EscalateAttemptAtomicResult> {
    const now = input.now ?? new Date();

    try {
      return await withOutboxTransaction<EscalateAttemptAtomicResult, EscalationPrismaTx>(
        this.prisma,
        async (tx) => {
          const attemptUpdate = await tx.dispatchAttempt.updateMany({
            where: {
              id: input.attemptId,
              assignmentId: input.assignmentId,
              status: { in: [...SCANNABLE_ATTEMPT_STATUSES] },
              assignment: {
                releasedAt: null,
                status: { notIn: [...INACTIVE_ASSIGNMENT_STATUSES] },
              },
            },
            data: {
              status: input.nextAttemptStatus,
              ...(input.errorMessage !== undefined ? { errorMessage: input.errorMessage } : {}),
              updatedAt: now,
            },
          });

          if (attemptUpdate.count === 0) {
            const existing = await tx.dispatchAttempt.findUnique({
              where: { id: input.attemptId },
              select: ATTEMPT_STATUS_SELECT,
            });
            throw new EscalationSkippedError(classifySkipReason(existing));
          }

          if (input.releaseAssignment) {
            const assignmentRecord = await tx.dispatchAssignment.findUnique({
              where: { id: input.assignmentId },
              select: ASSIGNMENT_RESPONDER_SELECT,
            });

            if (assignmentRecord === null) {
              throw new EscalationSkippedError('assignment_inactive');
            }

            const assignmentUpdate = await tx.dispatchAssignment.updateMany({
              where: {
                id: input.assignmentId,
                releasedAt: null,
                status: { notIn: [...INACTIVE_ASSIGNMENT_STATUSES] },
              },
              data: {
                status: 'cancelled',
                releasedAt: now,
                updatedAt: now,
              },
            });

            if (assignmentUpdate.count === 0) {
              throw new EscalationSkippedError('assignment_inactive');
            }

            // Atomically restore responder to 'on-duty' iff no other active assignment exists.
            await tx.responder.updateMany({
              where: {
                id: assignmentRecord.responderId,
                status: 'dispatched',
                assignments: {
                  none: {
                    releasedAt: null,
                  },
                },
              },
              data: {
                status: 'on-duty',
                updatedAt: now,
              },
            });
          }

          const metadata: Prisma.InputJsonObject = {
            assignmentId: input.assignmentId,
            nextAttemptStatus: input.nextAttemptStatus,
            releaseAssignment: input.releaseAssignment,
            escalationReason: input.escalationReason,
            ...(input.metadata as Prisma.InputJsonObject | undefined),
          };

          const auditLog = await tx.auditLog.create({
            data: {
              actorId: ESCALATION_ACTOR_ID,
              actorRole: ESCALATION_ACTOR_ROLE,
              action: ESCALATION_AUDIT_ACTION,
              entityType: 'dispatch_attempt',
              entityId: input.attemptId,
              metadata,
              createdAt: now,
            },
          });

          let outboxEventId: string | undefined;
          if (input.outboxEvent !== undefined) {
            const outboxEvent = await insertOutboxEvent(tx, input.outboxEvent);
            outboxEventId = outboxEvent.id;
          }

          return {
            escalated: true,
            auditLogId: auditLog.id,
            ...(outboxEventId !== undefined ? { outboxEventId } : {}),
          };
        }
      );
    } catch (error) {
      if (error instanceof EscalationSkippedError) {
        return { escalated: false, reason: error.reason };
      }
      throw error;
    }
  }
}

export interface InMemoryAssignmentRecord {
  readonly id: string;
  readonly incidentId: string;
  readonly responderId: string;
  readonly unitId: string;
  readonly jurisdictionId: string;
  readonly correlationId: string;
  readonly serviceType: string;
  status: string;
  releasedAt: Date | null;
  updatedAt: Date;
}

export interface InMemoryAttemptRecord {
  readonly id: string;
  readonly assignmentId: string;
  readonly provider: string;
  readonly providerCallId: string | null;
  status: string;
  readonly deadlineAt: Date;
  errorMessage: string | null;
  readonly createdAt: Date;
  updatedAt: Date;
}

export interface InMemoryAuditLogRecord {
  readonly id: string;
  readonly actorId: string;
  readonly actorRole: string;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly metadata: Record<string, unknown>;
  readonly createdAt: Date;
}

export interface InMemoryResponderRecord {
  readonly id: string;
  status: string;
  updatedAt: Date;
}

/**
 * Deterministic in-memory escalation repository for unit and worker-loop tests.
 */
export class InMemoryEscalationRepository implements EscalationRepository {
  private readonly responders = new Map<string, InMemoryResponderRecord>();
  private readonly assignments = new Map<string, InMemoryAssignmentRecord>();
  private readonly attempts = new Map<string, InMemoryAttemptRecord>();
  private readonly auditLogs: InMemoryAuditLogRecord[] = [];
  private readonly outboxEvents: OutboxEvent[] = [];

  public seedResponder(responder: InMemoryResponderRecord): void {
    this.responders.set(responder.id, { ...responder });
  }

  public getResponder(responderId: string): InMemoryResponderRecord | undefined {
    return this.responders.get(responderId);
  }

  public seedAssignment(assignment: InMemoryAssignmentRecord): void {
    this.assignments.set(assignment.id, { ...assignment });
  }

  public seedAttempt(attempt: InMemoryAttemptRecord): void {
    this.attempts.set(attempt.id, { ...attempt });
  }

  public getAssignment(assignmentId: string): InMemoryAssignmentRecord | undefined {
    return this.assignments.get(assignmentId);
  }

  public getAttempt(attemptId: string): InMemoryAttemptRecord | undefined {
    return this.attempts.get(attemptId);
  }

  public getAuditLogs(): readonly InMemoryAuditLogRecord[] {
    return [...this.auditLogs];
  }

  public getOutboxEvents(): readonly OutboxEvent[] {
    return [...this.outboxEvents];
  }

  public async findExpiredAttempts(
    now: Date,
    limit: number
  ): Promise<readonly ExpiredDispatchAttempt[]> {
    const attemptCounts = new Map<string, number>();
    const assignmentsWithActiveAttempt = new Set<string>();
    const timedOutStatusSet: ReadonlySet<string> = new Set(TIMED_OUT_ATTEMPT_STATUSES);

    for (const attempt of this.attempts.values()) {
      attemptCounts.set(attempt.assignmentId, (attemptCounts.get(attempt.assignmentId) ?? 0) + 1);
      if (timedOutStatusSet.has(attempt.status)) {
        assignmentsWithActiveAttempt.add(attempt.assignmentId);
      }
    }

    const candidates: ExpiredDispatchAttempt[] = [];
    for (const attempt of this.attempts.values()) {
      if (!isScannableAttemptStatus(attempt.status)) {
        continue;
      }
      if (attempt.status === 'failed') {
        if (assignmentsWithActiveAttempt.has(attempt.assignmentId)) {
          continue;
        }
      } else if (attempt.deadlineAt.getTime() > now.getTime()) {
        continue;
      }
      const assignment = this.assignments.get(attempt.assignmentId);
      if (assignment === undefined) {
        continue;
      }
      if (assignment.releasedAt !== null || INACTIVE_ASSIGNMENT_STATUS_SET.has(assignment.status)) {
        continue;
      }

      candidates.push({
        attemptId: attempt.id,
        assignmentId: assignment.id,
        incidentId: assignment.incidentId,
        responderId: assignment.responderId,
        unitId: assignment.unitId,
        jurisdictionId: assignment.jurisdictionId,
        correlationId: assignment.correlationId,
        serviceType: assignment.serviceType,
        provider: attempt.provider,
        providerCallId: attempt.providerCallId,
        status: attempt.status,
        assignmentStatus: assignment.status,
        deadlineAt: attempt.deadlineAt,
        updatedAt: attempt.updatedAt,
        attemptCount: attemptCounts.get(assignment.id) ?? 1,
      });
    }

    candidates.sort((a, b) => a.deadlineAt.getTime() - b.deadlineAt.getTime());
    return candidates.slice(0, limit);
  }

  public async escalateAttemptAtomic(
    input: EscalateAttemptAtomicInput
  ): Promise<EscalateAttemptAtomicResult> {
    const attempt = this.attempts.get(input.attemptId);
    if (attempt === undefined || attempt.assignmentId !== input.assignmentId) {
      return { escalated: false, reason: 'attempt_not_found' };
    }

    const assignment = this.assignments.get(input.assignmentId);
    if (
      assignment === undefined ||
      assignment.releasedAt !== null ||
      INACTIVE_ASSIGNMENT_STATUS_SET.has(assignment.status)
    ) {
      return { escalated: false, reason: 'assignment_inactive' };
    }

    if (!isScannableAttemptStatus(attempt.status)) {
      return { escalated: false, reason: 'already_transitioned' };
    }

    const now = input.now ?? new Date();
    attempt.status = input.nextAttemptStatus;
    if (input.errorMessage !== undefined) {
      attempt.errorMessage = input.errorMessage;
    }
    attempt.updatedAt = now;

    if (input.releaseAssignment) {
      assignment.status = 'cancelled';
      assignment.releasedAt = now;
      assignment.updatedAt = now;

      let hasOtherActiveAssignment = false;
      for (const other of this.assignments.values()) {
        if (other.responderId === assignment.responderId && other.releasedAt === null) {
          hasOtherActiveAssignment = true;
          break;
        }
      }

      if (!hasOtherActiveAssignment) {
        const responder = this.responders.get(assignment.responderId);
        if (responder !== undefined && responder.status === 'dispatched') {
          responder.status = 'on-duty';
          responder.updatedAt = now;
        }
      }
    }

    const auditLogId = randomUUID();
    this.auditLogs.push({
      id: auditLogId,
      actorId: ESCALATION_ACTOR_ID,
      actorRole: ESCALATION_ACTOR_ROLE,
      action: ESCALATION_AUDIT_ACTION,
      entityType: 'dispatch_attempt',
      entityId: input.attemptId,
      metadata: {
        assignmentId: input.assignmentId,
        nextAttemptStatus: input.nextAttemptStatus,
        releaseAssignment: input.releaseAssignment,
        escalationReason: input.escalationReason,
        ...input.metadata,
      },
      createdAt: now,
    });

    let outboxEventId: string | undefined;
    if (input.outboxEvent !== undefined) {
      outboxEventId = input.outboxEvent.id ?? randomUUID();
      this.outboxEvents.push({
        id: outboxEventId,
        aggregateType: input.outboxEvent.aggregateType,
        aggregateId: input.outboxEvent.aggregateId,
        eventType: input.outboxEvent.eventType,
        payload: input.outboxEvent.payload as Prisma.JsonValue,
        attempts: 0,
        leaseOwner: null,
        leaseUntil: null,
        publishedAt: null,
        createdAt: now,
      });
    }

    return {
      escalated: true,
      auditLogId,
      ...(outboxEventId !== undefined ? { outboxEventId } : {}),
    };
  }
}
