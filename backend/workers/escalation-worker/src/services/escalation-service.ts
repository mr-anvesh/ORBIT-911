import type { Logger } from '@orbit/observability';
import type { EscalationPublisher } from '../consumers/escalation-publisher.js';
import type { AttemptReconciler } from '../consumers/escalation-reconciler.js';
import type {
  EscalationRepository,
  ExpiredDispatchAttempt,
} from '../models/escalation-repository.js';
import {
  ESCALATION_EVENT_TYPE,
  buildEscalationEvent,
  isGracePeriodElapsed,
  type DispatchEscalationRequestedEventV1,
  type EscalationReason,
  type EscalationTargetAttemptStatus,
} from '../utils/escalation-event.js';

export interface EscalationScanError {
  readonly attemptId: string;
  readonly stage: 'reconcile' | 'escalate' | 'publish';
  readonly message: string;
}

export interface EscalationScanResult {
  readonly scanned: number;
  readonly escalated: number;
  readonly supervisorEscalated: number;
  readonly reconciledActive: number;
  readonly skippedWithinGrace: number;
  readonly skippedAlreadyHandled: number;
  readonly failed: number;
  readonly publishedEvents: readonly DispatchEscalationRequestedEventV1[];
  readonly errors: readonly EscalationScanError[];
}

export interface EscalationConfigSlice {
  readonly batchSize: number;
  readonly maxAssignmentAttempts: number;
  readonly unknownReconcileGraceSeconds: number;
}

export interface EscalationServiceOptions {
  readonly config: EscalationConfigSlice;
  readonly repository: EscalationRepository;
  readonly publisher?: EscalationPublisher;
  readonly reconciler?: AttemptReconciler;
  readonly logger?: Logger;
}

type AttemptDisposition =
  | { readonly kind: 'skip_grace' }
  | {
      readonly kind: 'reconcile_then_fail';
      readonly escalationReason: EscalationReason;
    }
  | {
      readonly kind: 'escalate';
      readonly nextAttemptStatus: EscalationTargetAttemptStatus;
      readonly escalationReason: EscalationReason;
    };

function classifyAttempt(
  attempt: ExpiredDispatchAttempt,
  now: Date,
  graceSeconds: number
): AttemptDisposition {
  switch (attempt.status) {
    case 'unknown':
      if (!isGracePeriodElapsed(attempt.deadlineAt, now, graceSeconds)) {
        return { kind: 'skip_grace' };
      }
      return {
        kind: 'reconcile_then_fail',
        escalationReason: 'unknown_attempt_timeout',
      };
    case 'calling':
      if (!isGracePeriodElapsed(attempt.deadlineAt, now, graceSeconds)) {
        return { kind: 'skip_grace' };
      }
      return {
        kind: 'reconcile_then_fail',
        escalationReason: 'calling_attempt_timeout',
      };
    case 'ringing':
      return {
        kind: 'escalate',
        nextAttemptStatus: 'no_response',
        escalationReason: 'no_response_timeout',
      };
    case 'pending':
      return {
        kind: 'escalate',
        nextAttemptStatus: 'no_response',
        escalationReason: 'pending_attempt_timeout',
      };
    case 'failed':
      return {
        kind: 'escalate',
        nextAttemptStatus: 'failed',
        escalationReason: 'attempt_failed',
      };
  }
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Scans expired unacknowledged dispatch attempts, reconciles unknown/stale calling attempts,
 * transitions timed-out attempts atomically, releases assignments, and publishes escalations.
 */
export class EscalationService {
  private readonly config: EscalationConfigSlice;
  private readonly repository: EscalationRepository;
  private readonly publisher: EscalationPublisher | undefined;
  private readonly reconciler: AttemptReconciler | undefined;
  private readonly logger: Logger | undefined;

  public constructor(options: EscalationServiceOptions) {
    this.config = options.config;
    this.repository = options.repository;
    this.publisher = options.publisher;
    this.reconciler = options.reconciler;
    this.logger = options.logger;
  }

  public async runOnce(now: Date = new Date()): Promise<EscalationScanResult> {
    const expiredAttempts = await this.repository.findExpiredAttempts(now, this.config.batchSize);

    let escalated = 0;
    let supervisorEscalated = 0;
    let reconciledActive = 0;
    let skippedWithinGrace = 0;
    let skippedAlreadyHandled = 0;
    let failed = 0;
    const publishedEvents: DispatchEscalationRequestedEventV1[] = [];
    const errors: EscalationScanError[] = [];

    for (const attempt of expiredAttempts) {
      const disposition = classifyAttempt(attempt, now, this.config.unknownReconcileGraceSeconds);

      if (disposition.kind === 'skip_grace') {
        skippedWithinGrace += 1;
        continue;
      }

      let nextAttemptStatus: EscalationTargetAttemptStatus;
      let providerStatus: string | undefined;
      let detailReason: string | undefined;

      if (disposition.kind === 'reconcile_then_fail') {
        if (this.reconciler !== undefined) {
          try {
            const reconciled = await this.reconciler(attempt, { now });
            if (reconciled.status === 'answered') {
              reconciledActive += 1;
              this.logger?.info(
                {
                  attemptId: attempt.attemptId,
                  assignmentId: attempt.assignmentId,
                  incidentId: attempt.incidentId,
                  providerStatus: reconciled.providerStatus,
                },
                'Reconciled expired attempt as answered; keeping assignment active'
              );
              continue;
            }
            providerStatus = reconciled.providerStatus;
            detailReason = reconciled.reason;
          } catch (error) {
            failed += 1;
            const message = errorMessageOf(error);
            errors.push({ attemptId: attempt.attemptId, stage: 'reconcile', message });
            this.logger?.error(
              { err: error, attemptId: attempt.attemptId, assignmentId: attempt.assignmentId },
              'Failed to reconcile unknown/calling dispatch attempt'
            );
            continue;
          }
        }
        nextAttemptStatus = 'failed';
      } else {
        nextAttemptStatus = disposition.nextAttemptStatus;
      }

      const event = buildEscalationEvent({
        occurredAt: now,
        deadlineAt: attempt.deadlineAt,
        correlationId: attempt.correlationId,
        jurisdictionId: attempt.jurisdictionId,
        incidentId: attempt.incidentId,
        assignmentId: attempt.assignmentId,
        attemptId: attempt.attemptId,
        responderId: attempt.responderId,
        unitId: attempt.unitId,
        serviceType: attempt.serviceType,
        attemptStatus: attempt.status,
        nextAttemptStatus,
        escalationReason: disposition.escalationReason,
        attemptCount: attempt.attemptCount,
        maxAssignmentAttempts: this.config.maxAssignmentAttempts,
        releaseAssignment: true,
      });

      const atomicErrorMessage =
        detailReason ?? (attempt.status === 'failed' ? undefined : disposition.escalationReason);

      let atomicResult;
      try {
        atomicResult = await this.repository.escalateAttemptAtomic({
          attemptId: attempt.attemptId,
          assignmentId: attempt.assignmentId,
          nextAttemptStatus,
          releaseAssignment: true,
          escalationReason: disposition.escalationReason,
          now,
          ...(atomicErrorMessage !== undefined ? { errorMessage: atomicErrorMessage } : {}),
          metadata: {
            incidentId: attempt.incidentId,
            previousStatus: attempt.status,
            attemptCount: attempt.attemptCount,
            supervisorAttentionRequired: event.payload.supervisorAttentionRequired,
            ...(providerStatus !== undefined ? { providerStatus } : {}),
            ...(detailReason !== undefined ? { reconcileReason: detailReason } : {}),
          },
          outboxEvent: {
            id: event.eventId,
            aggregateType: 'dispatch_attempt',
            aggregateId: attempt.attemptId,
            eventType: ESCALATION_EVENT_TYPE,
            payload: event,
          },
        });
      } catch (error) {
        failed += 1;
        const message = errorMessageOf(error);
        errors.push({ attemptId: attempt.attemptId, stage: 'escalate', message });
        this.logger?.error(
          { err: error, attemptId: attempt.attemptId, assignmentId: attempt.assignmentId },
          'Failed to atomically escalate expired dispatch attempt'
        );
        continue;
      }

      if (!atomicResult.escalated) {
        skippedAlreadyHandled += 1;
        continue;
      }

      escalated += 1;
      if (event.payload.supervisorAttentionRequired) {
        supervisorEscalated += 1;
      }

      if (this.publisher !== undefined) {
        try {
          await this.publisher.publishEscalation(event);
          publishedEvents.push(event);
        } catch (error) {
          failed += 1;
          const message = errorMessageOf(error);
          errors.push({ attemptId: attempt.attemptId, stage: 'publish', message });
          this.logger?.error(
            {
              err: error,
              attemptId: attempt.attemptId,
              assignmentId: attempt.assignmentId,
              eventId: event.eventId,
            },
            'Escalation committed with outbox event but SQS publish failed'
          );
          continue;
        }
      }

      this.logger?.info(
        {
          attemptId: attempt.attemptId,
          assignmentId: attempt.assignmentId,
          incidentId: attempt.incidentId,
          nextAttemptStatus,
          escalationReason: disposition.escalationReason,
          supervisorAttentionRequired: event.payload.supervisorAttentionRequired,
        },
        'Escalated expired dispatch attempt'
      );
    }

    return {
      scanned: expiredAttempts.length,
      escalated,
      supervisorEscalated,
      reconciledActive,
      skippedWithinGrace,
      skippedAlreadyHandled,
      failed,
      publishedEvents,
      errors,
    };
  }
}
