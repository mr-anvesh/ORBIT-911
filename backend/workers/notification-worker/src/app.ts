import type {
  PollOnceResult,
  SqsConsumerClient,
  SqsLongPollConsumer,
  VisibilityBackoffConfig,
} from '@orbit/messaging';
import {
  CIRCUIT_BREAKER_STATES,
  createLogger,
  createServiceMetrics,
  type Logger,
  type ServiceMetrics,
} from '@orbit/observability';
import type { PubSubPublisherClient } from '@orbit/redis';
import type { NotificationWorkerConfig } from './config/index.js';
import { createNotificationConsumer } from './consumers/notification-consumer.js';
import {
  HttpNotificationDispatcher,
  InMemoryNotificationDedupStore,
  NotificationRouter,
  type FetchFn,
  type NotificationDedupStore,
  type NotificationDispatcher,
} from './services/notification-router.js';
import type { CircuitBreaker } from './utils/circuit-breaker.js';

export const NOTIFICATION_WORKER_SERVICE_NAME = 'notification-worker';

export {
  DEFAULT_CIRCUIT_BREAKER_FAILURE_THRESHOLD,
  DEFAULT_CIRCUIT_BREAKER_RESET_TIMEOUT_MS,
  DEFAULT_DEDUP_MAX_ENTRIES,
  DEFAULT_DEDUP_TTL_SECONDS,
  DEFAULT_SQS_REGION,
  NotificationWorkerEnvSchema,
  loadNotificationWorkerConfig,
  type NotificationWorkerConfig,
} from './config/index.js';
export {
  createNotificationConsumer,
  type CreateNotificationConsumerOptions,
} from './consumers/notification-consumer.js';
export {
  HttpNotificationDispatcher,
  InMemoryNotificationDedupStore,
  NOTIFICATION_EVENT_TYPES,
  NotificationRouter,
  RedisNotificationDedupStore,
  isNotificationEvent,
  mapNotificationEvent,
  type DeliveryOutcome,
  type FetchFn,
  type HttpNotificationDispatcherOptions,
  type InMemoryNotificationDedupStoreOptions,
  type MappedNotificationPlan,
  type NotificationChannel,
  type NotificationDedupStore,
  type NotificationDispatchResult,
  type NotificationDispatcher,
  type NotificationEventType,
  type NotificationEventV1,
  type NotificationMessage,
  type NotificationRouteResult,
  type NotificationRouterOptions,
  type NotificationSeverity,
  type RealtimeDeltaTarget,
  type RedisDedupClient,
  type RedisNotificationDedupStoreOptions,
} from './services/notification-router.js';
export {
  CircuitBreaker,
  CircuitOpenError,
  DEFAULT_FAILURE_THRESHOLD,
  DEFAULT_HALF_OPEN_MAX_ATTEMPTS,
  DEFAULT_RESET_TIMEOUT_MS,
  type CircuitBreakerOptions,
} from './utils/circuit-breaker.js';

export interface CreateNotificationWorkerOptions {
  readonly config: NotificationWorkerConfig;
  readonly publisher: PubSubPublisherClient;
  readonly sqsClient: SqsConsumerClient;
  readonly queueUrl: string;
  readonly dispatcher?: NotificationDispatcher;
  readonly dedupStore?: NotificationDedupStore;
  readonly fetchFn?: FetchFn;
  readonly logger?: Logger;
  readonly metrics?: ServiceMetrics;
  readonly snsCircuitBreaker?: CircuitBreaker;
  readonly sesCircuitBreaker?: CircuitBreaker;
  readonly waitTimeSeconds?: number;
  readonly maxNumberOfMessages?: number;
  readonly visibilityTimeoutSeconds?: number;
  readonly backoff?: VisibilityBackoffConfig;
  readonly pollErrorBackoffMs?: number;
  readonly nextSeq?: () => number;
}

export interface NotificationWorker {
  readonly router: NotificationRouter;
  readonly consumer: SqsLongPollConsumer;
  readonly logger: Logger;
  readonly metrics: ServiceMetrics;
  readonly isRunning: boolean;
  pollOnce(abortSignal?: AbortSignal): Promise<PollOnceResult>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Constructs and wires the `@orbit/notification-worker` without opening network connections,
 * enabling in-process unit and lifecycle testing.
 */
export function createNotificationWorker(
  options: CreateNotificationWorkerOptions
): NotificationWorker {
  const logger = options.logger ?? createLogger({ service: NOTIFICATION_WORKER_SERVICE_NAME });
  const metrics =
    options.metrics ??
    createServiceMetrics(NOTIFICATION_WORKER_SERVICE_NAME, { collectDefaultMetrics: false });

  const dispatcher =
    options.dispatcher ??
    new HttpNotificationDispatcher({
      nodeEnv: options.config.nodeEnv,
      dryRun: options.config.notificationsDryRun,
      ...(options.config.snsTopicArn !== undefined
        ? { snsTopicArn: options.config.snsTopicArn }
        : {}),
      ...(options.config.snsEndpoint !== undefined
        ? { snsEndpoint: options.config.snsEndpoint }
        : {}),
      ...(options.config.sesFromEmail !== undefined
        ? { sesFromEmail: options.config.sesFromEmail }
        : {}),
      ...(options.config.sesToEmail !== undefined ? { sesToEmail: options.config.sesToEmail } : {}),
      ...(options.config.sesEndpoint !== undefined
        ? { sesEndpoint: options.config.sesEndpoint }
        : {}),
      awsRegion: options.config.awsRegion,
      ...(options.config.awsAccessKeyId !== undefined
        ? { awsAccessKeyId: options.config.awsAccessKeyId }
        : {}),
      ...(options.config.awsSecretAccessKey !== undefined
        ? { awsSecretAccessKey: options.config.awsSecretAccessKey }
        : {}),
      ...(options.config.awsSessionToken !== undefined
        ? { awsSessionToken: options.config.awsSessionToken }
        : {}),
      ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      logger,
    });

  const dedupStore = options.dedupStore ?? new InMemoryNotificationDedupStore();

  metrics.circuitBreakerState.set({ provider: 'sns' }, CIRCUIT_BREAKER_STATES.closed);
  metrics.circuitBreakerState.set({ provider: 'ses' }, CIRCUIT_BREAKER_STATES.closed);

  const router = new NotificationRouter({
    publisher: options.publisher,
    dispatcher,
    dedupStore,
    logger,
    nodeEnv: options.config.nodeEnv,
    dryRun: options.config.notificationsDryRun,
    failureThreshold: options.config.circuitBreakerFailureThreshold,
    resetTimeoutMs: options.config.circuitBreakerResetTimeoutMs,
    ...(options.snsCircuitBreaker !== undefined
      ? { snsCircuitBreaker: options.snsCircuitBreaker }
      : {}),
    ...(options.sesCircuitBreaker !== undefined
      ? { sesCircuitBreaker: options.sesCircuitBreaker }
      : {}),
    ...(options.nextSeq !== undefined ? { nextSeq: options.nextSeq } : {}),
    onBreakerStateChange: (channel, state) => {
      metrics.circuitBreakerState.set({ provider: channel }, CIRCUIT_BREAKER_STATES[state]);
    },
  });

  const consumer = createNotificationConsumer({
    client: options.sqsClient,
    queueUrl: options.queueUrl,
    router,
    logger,
    ...(options.waitTimeSeconds !== undefined ? { waitTimeSeconds: options.waitTimeSeconds } : {}),
    ...(options.maxNumberOfMessages !== undefined
      ? { maxNumberOfMessages: options.maxNumberOfMessages }
      : {}),
    ...(options.visibilityTimeoutSeconds !== undefined
      ? { visibilityTimeoutSeconds: options.visibilityTimeoutSeconds }
      : {}),
    ...(options.backoff !== undefined ? { backoff: options.backoff } : {}),
    ...(options.pollErrorBackoffMs !== undefined
      ? { pollErrorBackoffMs: options.pollErrorBackoffMs }
      : {}),
  });

  return {
    router,
    consumer,
    logger,
    metrics,
    get isRunning(): boolean {
      return consumer.isRunning;
    },
    pollOnce: (abortSignal) => consumer.pollOnce(abortSignal),
    start: () => consumer.start(),
    stop: () => consumer.stop(),
  };
}
