import type { Logger } from '@orbit/observability';
import type { EscalationWorkerConfig } from './config/index.js';
import type { EscalationPublisher } from './consumers/escalation-publisher.js';
import type { AttemptReconciler } from './consumers/escalation-reconciler.js';
import type { EscalationRepository } from './models/escalation-repository.js';
import { EscalationService, type EscalationScanResult } from './services/escalation-service.js';

export interface EscalationWorkerOptions {
  readonly config: Pick<
    EscalationWorkerConfig,
    'scanIntervalMs' | 'batchSize' | 'maxAssignmentAttempts' | 'unknownReconcileGraceSeconds'
  >;
  readonly repository: EscalationRepository;
  readonly publisher?: EscalationPublisher;
  readonly reconciler?: AttemptReconciler;
  readonly logger?: Logger;
  readonly now?: () => Date;
}

export interface EscalationWorker {
  runOnce(now?: Date): Promise<EscalationScanResult>;
  start(): void;
  stop(): Promise<void>;
  readonly isRunning: boolean;
}

/**
 * Creates a non-overlapping scheduled escalation worker exposing runOnce, start, and stop.
 */
export function createEscalationWorker(options: EscalationWorkerOptions): EscalationWorker {
  const service = new EscalationService({
    config: {
      batchSize: options.config.batchSize,
      maxAssignmentAttempts: options.config.maxAssignmentAttempts,
      unknownReconcileGraceSeconds: options.config.unknownReconcileGraceSeconds,
    },
    repository: options.repository,
    publisher: options.publisher,
    reconciler: options.reconciler,
    logger: options.logger,
  });

  const clock = options.now ?? (() => new Date());
  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<EscalationScanResult> | undefined;

  const scheduleNext = (): void => {
    if (!running) {
      return;
    }
    timer = globalThis.setTimeout(() => {
      timer = undefined;
      void executeTick();
    }, options.config.scanIntervalMs);
    timer.unref?.();
  };

  const executeTick = async (): Promise<void> => {
    if (!running || inFlight !== undefined) {
      return;
    }
    try {
      await runOnce(clock());
    } catch (error) {
      options.logger?.error({ err: error }, 'Escalation scan tick failed');
    } finally {
      scheduleNext();
    }
  };

  const runOnce = async (now: Date = clock()): Promise<EscalationScanResult> => {
    const promise = service.runOnce(now);
    inFlight = promise;
    try {
      return await promise;
    } finally {
      if (inFlight === promise) {
        inFlight = undefined;
      }
    }
  };

  const start = (): void => {
    if (running) {
      return;
    }
    running = true;
    options.logger?.info(
      {
        scanIntervalMs: options.config.scanIntervalMs,
        batchSize: options.config.batchSize,
        maxAssignmentAttempts: options.config.maxAssignmentAttempts,
        unknownReconcileGraceSeconds: options.config.unknownReconcileGraceSeconds,
      },
      'Escalation worker started'
    );
    void executeTick();
  };

  const stop = async (): Promise<void> => {
    running = false;
    if (timer !== undefined) {
      globalThis.clearTimeout(timer);
      timer = undefined;
    }
    if (inFlight !== undefined) {
      await inFlight;
    }
    options.logger?.info('Escalation worker stopped');
  };

  return {
    runOnce,
    start,
    stop,
    get isRunning(): boolean {
      return running;
    },
  };
}

export { loadEscalationWorkerConfig, type EscalationWorkerConfig } from './config/index.js';
export {
  SqsEscalationPublisher,
  type BatchEventPublisher,
  type EscalationPublisher,
  type PublishEscalationResult,
  type SqsEscalationPublisherOptions,
} from './consumers/escalation-publisher.js';
export type {
  AttemptReconciler,
  ReconcileContext,
  ReconcileResult,
} from './consumers/escalation-reconciler.js';
export {
  ATTEMPT_STATUS_SELECT,
  ESCALATION_ACTOR_ID,
  ESCALATION_ACTOR_ROLE,
  ESCALATION_AUDIT_ACTION,
  EXPIRED_ATTEMPT_INCLUDE,
  INACTIVE_ASSIGNMENT_STATUSES,
  InMemoryEscalationRepository,
  PrismaEscalationRepository,
  SCANNABLE_ATTEMPT_STATUSES,
  type EscalateAttemptAtomicInput,
  type EscalateAttemptAtomicResult,
  type EscalateAttemptSkipReason,
  type EscalationPrismaAttemptRow,
  type EscalationPrismaAttemptStatusRow,
  type EscalationPrismaClient,
  type EscalationPrismaTx,
  type EscalationRepository,
  type ExpiredDispatchAttempt,
  type InMemoryAssignmentRecord,
  type InMemoryAttemptRecord,
  type InMemoryAuditLogRecord,
  type ScannableAttemptStatus,
} from './models/escalation-repository.js';
export {
  EscalationService,
  type EscalationScanError,
  type EscalationScanResult,
  type EscalationServiceOptions,
} from './services/escalation-service.js';
export {
  DispatchEscalationRequestedEventV1Schema,
  ESCALATION_EVENT_TYPE,
  ESCALATION_REASONS,
  ESCALATION_TARGET_ATTEMPT_STATUSES,
  buildEscalationEvent,
  buildEscalationEventId,
  isGracePeriodElapsed,
  type BuildEscalationEventInput,
  type DispatchEscalationRequestedEventV1,
  type EscalationReason,
  type EscalationTargetAttemptStatus,
} from './utils/escalation-event.js';
