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

export const SCANNABLE_ATTEMPT_STATUSES = ['pending', 'calling', 'ringing', 'unknown'] as const;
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

export interface EscalationPrismaAttemptRow {
  readonly id: string;
  readonly assignmentId: string;
  readonly provider: string;
  readonly providerCallId: string | null;
  readonly status: string;
  readonly deadlineAt: Date;
  readonly updatedAt: Date;
  readonly assignment: {
    readonly id: string;
    readonly incidentId: string;
    readonly responderId: string;
    readonly serviceType: string;
    readonly status: string;
    readonly releasedAt: Date | null;
    readonly incident: {
      readonly id: string;
      readonly jurisdictionId: string;
      readonly correlationId: string | null;
    };
    readonly _count: {
      readonly attempts: number;
    };
  };
}

export interface EscalationPrismaTx extends OutboxTransactionClient {
  readonly dispatchAttempt: {
    updateMany(args: Prisma.DispatchAttemptUpdateManyArgs): Promise<Prisma.BatchPayload>;
    findUnique(args: {
      where: { id: string };
      select: {
        status: true;
        assignment: { select: { status: true; releasedAt: true } };
      };
    }): Promise<{
      status: string;
      assignment: { status: string; releasedAt: Date | null };
    } | null>;
  };
  readonly dispatchAssignment: {
    updateMany(args: Prisma.DispatchAssignmentUpdateManyArgs): Promise<Prisma.BatchPayload>;
  };
  readonly auditLog: {
    create(args: Prisma.AuditLogCreateArgs): Promise<AuditLog>;
  };
}

export interface EscalationPrismaClient extends TransactionalClient<EscalationPrismaTx> {
  readonly dispatchAttempt: {
    findMany(args: Prisma.DispatchAttemptFindManyArgs): Promise<EscalationPrismaAttemptRow[]>;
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
        status: { in: [...SCANNABLE_ATTEMPT_STATUSES] },
        deadlineAt: { lte: now },
        assignment: {
          releasedAt: null,
          status: { notIn: [...INACTIVE_ASSIGNMENT_STATUSES] },
        },
      },
      orderBy: { deadlineAt: 'asc' },
      take: limit,
      include: {
        assignment: {
          include: {
            incident: {
              select: {
                id: true,
                jurisdictionId: true,
                correlationId: true,
              },
            },
            _count: {
              select: {
                attempts: true,
              },
            },
          },
        },
      },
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
              errorMessage: input.errorMessage ?? input.escalationReason,
              updatedAt: now,
            },
          });

          if (attemptUpdate.count === 0) {
            const existing = await tx.dispatchAttempt.findUnique({
              where: { id: input.attemptId },
              select: {
                status: true,
                assignment: {
                  select: {
                    status: true,
                    releasedAt: true,
                  },
                },
              },
            });
            throw new EscalationSkippedError(classifySkipReason(existing));
          }

          if (input.releaseAssignment) {
            const assignmentUpdate = await tx.dispatchAssignment.updateMany({
              where: {
                id: input.assignmentId,
                releasedAt: null,
                status: { notIn: [...INACTIVE_ASSIGNMENT_STATUSES] },
              },
              data: {
                releasedAt: now,
                updatedAt: now,
              },
            });

            if (assignmentUpdate.count === 0) {
              throw new EscalationSkippedError('assignment_inactive');
            }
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

/**
 * Deterministic in-memory escalation repository for unit and worker-loop tests.
 */
export class InMemoryEscalationRepository implements EscalationRepository {
  private readonly assignments = new Map<string, InMemoryAssignmentRecord>();
  private readonly attempts = new Map<string, InMemoryAttemptRecord>();
  private readonly auditLogs: InMemoryAuditLogRecord[] = [];
  private readonly outboxEvents: OutboxEvent[] = [];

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
    for (const attempt of this.attempts.values()) {
      attemptCounts.set(attempt.assignmentId, (attemptCounts.get(attempt.assignmentId) ?? 0) + 1);
    }

    const candidates: ExpiredDispatchAttempt[] = [];
    for (const attempt of this.attempts.values()) {
      if (!isScannableAttemptStatus(attempt.status)) {
        continue;
      }
      if (attempt.deadlineAt.getTime() > now.getTime()) {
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
    attempt.errorMessage = input.errorMessage ?? input.escalationReason;
    attempt.updatedAt = now;

    if (input.releaseAssignment) {
      assignment.releasedAt = now;
      assignment.updatedAt = now;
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
