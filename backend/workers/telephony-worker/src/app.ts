import type {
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
import type { TelephonyWorkerConfig } from './config/index.js';
import { createDispatchConsumer } from './consumers/dispatch-consumer.js';
import type { TelephonyRepository } from './models/telephony-repository.js';
import { CallDispatcher, type FetchFn } from './services/call-dispatcher.js';
import { CircuitBreaker } from './utils/circuit-breaker.js';

export {
  loadTelephonyWorkerConfig,
  TelephonyWorkerEnvSchema,
  type TelephonyWorkerConfig,
} from './config/index.js';
export {
  InMemoryTelephonyRepository,
  PrismaTelephonyRepository,
  IDEMPOTENT_SKIP_STATUSES,
  shouldSkipDispatchAttempt,
  type ClaimAttemptResult,
  type DispatchAttemptRecord,
  type DispatchIncidentDetails,
  type StoredDispatchAttemptStatus,
  type TelephonyProvider,
  type TelephonyRepository,
  type UpdateDispatchAttemptInput,
} from './models/telephony-repository.js';
export {
  CallDispatcher,
  type CallDispatcherOptions,
  type DispatchAttemptRequestedEventV1,
  type DispatchCallResult,
  type FetchFn,
} from './services/call-dispatcher.js';
export { createDispatchConsumer } from './consumers/dispatch-consumer.js';
export { CircuitBreaker, CircuitOpenError } from './utils/circuit-breaker.js';
export { buildDispatchTwiml, escapeXml, type DispatchTwimlDetails } from './utils/xml.js';

export interface CreateTelephonyWorkerOptions {
  readonly config: TelephonyWorkerConfig;
  readonly repository: TelephonyRepository;
  readonly sqsClient?: SqsConsumerClient;
  readonly queueUrl?: string;
  readonly logger?: Logger;
  readonly metrics?: ServiceMetrics;
  readonly fetchFn?: FetchFn;
  readonly providerTimeoutMs?: number;
  readonly breakerFailureThreshold?: number;
  readonly breakerResetTimeoutMs?: number;
  readonly nowMs?: () => number;
  readonly waitTimeSeconds?: number;
  readonly maxNumberOfMessages?: number;
  readonly visibilityTimeoutSeconds?: number;
  readonly backoff?: VisibilityBackoffConfig;
}

export interface TelephonyWorker {
  readonly dispatcher: CallDispatcher;
  readonly vapiBreaker: CircuitBreaker;
  readonly twilioBreaker: CircuitBreaker;
  readonly consumer: SqsLongPollConsumer | undefined;
  readonly logger: Logger;
  readonly metrics: ServiceMetrics;
  start(): Promise<void>;
  shutdown(): Promise<void>;
}

/**
 * Constructs and wires the telephony worker with per-provider circuit breakers,
 * structured logging, Prometheus metrics, and an optional SQS long-poll consumer.
 */
export function createTelephonyWorker(options: CreateTelephonyWorkerOptions): TelephonyWorker {
  const logger = options.logger ?? createLogger({ service: 'telephony-worker' });
  const metrics =
    options.metrics ?? createServiceMetrics('telephony-worker', { collectDefaultMetrics: false });

  const reportBreakerState = (
    state: keyof typeof CIRCUIT_BREAKER_STATES,
    provider: string
  ): void => {
    metrics.circuitBreakerState.set({ provider }, CIRCUIT_BREAKER_STATES[state]);
  };

  const vapiBreaker = new CircuitBreaker({
    name: 'vapi',
    ...(options.breakerFailureThreshold !== undefined
      ? { failureThreshold: options.breakerFailureThreshold }
      : {}),
    ...(options.breakerResetTimeoutMs !== undefined
      ? { resetTimeoutMs: options.breakerResetTimeoutMs }
      : {}),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    onStateChange: reportBreakerState,
  });

  const twilioBreaker = new CircuitBreaker({
    name: 'twilio',
    ...(options.breakerFailureThreshold !== undefined
      ? { failureThreshold: options.breakerFailureThreshold }
      : {}),
    ...(options.breakerResetTimeoutMs !== undefined
      ? { resetTimeoutMs: options.breakerResetTimeoutMs }
      : {}),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    onStateChange: reportBreakerState,
  });

  reportBreakerState(vapiBreaker.getState(), 'vapi');
  reportBreakerState(twilioBreaker.getState(), 'twilio');

  const dispatcher = new CallDispatcher({
    config: options.config,
    repository: options.repository,
    logger,
    vapiBreaker,
    twilioBreaker,
    ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
    ...(options.providerTimeoutMs !== undefined
      ? { providerTimeoutMs: options.providerTimeoutMs }
      : {}),
  });

  const consumer =
    options.sqsClient !== undefined && options.queueUrl !== undefined
      ? createDispatchConsumer({
          client: options.sqsClient,
          queueUrl: options.queueUrl,
          dispatcher,
          logger,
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

  return {
    dispatcher,
    vapiBreaker,
    twilioBreaker,
    consumer,
    logger,
    metrics,
    start(): Promise<void> {
      if (consumer === undefined) {
        return Promise.resolve();
      }
      return consumer.start();
    },
    async shutdown(): Promise<void> {
      if (consumer !== undefined) {
        await consumer.stop();
      }
    },
  };
}
