import type {
  SqsConsumerClient,
  SqsLongPollConsumer,
  VisibilityBackoffConfig,
} from '@orbit/messaging';
import { createLogger, type Logger } from '@orbit/observability';
import type { EscalationWorkerConfig } from './config/index.js';
import {
  createEscalationConsumer,
  type EscalationConsumerHook,
} from './consumers/escalation-consumer.js';
import type {
  EscalationNotificationPublisher,
  EscalationPublisher,
} from './consumers/escalation-publisher.js';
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
  readonly notificationPublisher?: EscalationNotificationPublisher;
  readonly onEscalation?: EscalationConsumerHook;
  readonly reconciler?: AttemptReconciler;
  readonly sqsClient?: SqsConsumerClient;
  readonly escalationQueueUrl?: string;
  readonly waitTimeSeconds?: number;
  readonly maxNumberOfMessages?: number;
  readonly visibilityTimeoutSeconds?: number;
  readonly backoff?: VisibilityBackoffConfig;
  readonly logger?: Logger;
  readonly now?: () => Date;
}

export interface EscalationWorker {
  readonly consumer: SqsLongPollConsumer | undefined;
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

  const consumer =
    options.sqsClient !== undefined && options.escalationQueueUrl !== undefined
      ? createEscalationConsumer({
          client: options.sqsClient,
          queueUrl: options.escalationQueueUrl,
          logger: options.logger ?? createLogger({ service: 'escalation-worker' }),
          ...(options.notificationPublisher !== undefined
            ? { notificationPublisher: options.notificationPublisher }
            : {}),
          ...(options.onEscalation !== undefined ? { onEscalation: options.onEscalation } : {}),
          ...(options.waitTimeSeconds !== undefined
            ? { waitTimeSeconds: options.waitTimeSeconds }
            : {}),
          ...(options.maxNumberOfMessages !== undefined
            ? { maxNumberOfMessages: options.maxNumberOfMessages }
            : {}),
          ...(options.visibilityTimeoutSeconds !== undefined
            ? { visibilityTimeoutSeconds: options.visibilityTimeoutSeconds }
            : {}),
          ...(options.backoff !== undefined ? { backoff: options.backoff } : {}),
        })
      : undefined;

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
        consumingEscalationQueue: consumer !== undefined,
      },
      'Escalation worker started'
    );
    void executeTick();
    if (consumer !== undefined) {
      void consumer.start();
    }
  };

  const stop = async (): Promise<void> => {
    running = false;
    if (timer !== undefined) {
      globalThis.clearTimeout(timer);
      timer = undefined;
    }
    await Promise.all([
      ...(inFlight !== undefined ? [inFlight] : []),
      ...(consumer !== undefined ? [consumer.stop()] : []),
    ]);
    options.logger?.info('Escalation worker stopped');
  };

  return {
    consumer,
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
  createEscalationConsumer,
  type CreateEscalationConsumerOptions,
  type EscalationConsumerHook,
} from './consumers/escalation-consumer.js';
export {
  SqsEscalationNotificationPublisher,
  SqsEscalationPublisher,
  type BatchEventPublisher,
  type EscalationNotificationPublisher,
  type EscalationPublisher,
  type PublishEscalationResult,
  type PublishNotificationOptions,
  type SqsEscalationPublisherOptions,
} from './consumers/escalation-publisher.js';
export type {
  AttemptReconciler,
  ReconcileContext,
  ReconcileResult,
} from './consumers/escalation-reconciler.js';
export {
  ASSIGNMENT_RESPONDER_SELECT,
  ATTEMPT_STATUS_SELECT,
  ESCALATION_ACTOR_ID,
  ESCALATION_ACTOR_ROLE,
  ESCALATION_AUDIT_ACTION,
  EXPIRED_ATTEMPT_INCLUDE,
  INACTIVE_ASSIGNMENT_STATUSES,
  InMemoryEscalationRepository,
  PrismaEscalationRepository,
  SCANNABLE_ATTEMPT_STATUSES,
  TIMED_OUT_ATTEMPT_STATUSES,
  type EscalateAttemptAtomicInput,
  type EscalateAttemptAtomicResult,
  type EscalateAttemptSkipReason,
  type EscalationPrismaAssignmentResponderRow,
  type EscalationPrismaAttemptRow,
  type EscalationPrismaAttemptStatusRow,
  type EscalationPrismaClient,
  type EscalationPrismaTx,
  type EscalationRepository,
  type ExpiredDispatchAttempt,
  type InMemoryAssignmentRecord,
  type InMemoryAttemptRecord,
  type InMemoryAuditLogRecord,
  type InMemoryResponderRecord,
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
