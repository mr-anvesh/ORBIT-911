import { createLogger, type Logger, type ServiceMetrics } from '@orbit/observability';
import type { OutboxRelayConfig } from './config/index.js';
import { OutboxPoller } from './consumers/outbox-poller.js';
import type { OutboxRelayRepository } from './models/outbox-relay-repository.js';
import {
  OutboxRelayService,
  type DeadLetterPublisher,
  type OutboxBatchPublisher,
  type OutboxRelayCycleResult,
} from './services/outbox-relay-service.js';
import {
  OUTBOX_RELAY_SERVICE_NAME,
  createOutboxRelayMetrics,
  type OutboxRelayMetrics,
} from './utils/metrics.js';

export { loadOutboxRelayConfig, type OutboxRelayConfig } from './config/index.js';
export {
  InMemoryOutboxRelayRepository,
  PrismaOutboxRelayRepository,
  type DeadLetterRecord,
  type InMemoryOutboxEventSeed,
  type OutboxRelayPrismaClient,
  type OutboxRelayRepository,
} from './models/outbox-relay-repository.js';
export {
  OutboxRelayService,
  type DeadLetterMessageInput,
  type DeadLetterPublishResult,
  type DeadLetterPublisher,
  type DeadLetterReason,
  type OutboxBatchPublisher,
  type OutboxRelayCycleResult,
  type OutboxRelayServiceOptions,
} from './services/outbox-relay-service.js';
export {
  OUTBOX_RELAY_SERVICE_NAME,
  createOutboxRelayMetrics,
  type OutboxRelayMetrics,
} from './utils/metrics.js';

export interface CreateOutboxRelayWorkerOptions {
  readonly config: OutboxRelayConfig;
  readonly repository: OutboxRelayRepository;
  readonly publisher: OutboxBatchPublisher;
  readonly deadLetterPublisher?: DeadLetterPublisher;
  readonly logger?: Logger;
  readonly serviceMetrics?: ServiceMetrics;
  readonly metrics?: OutboxRelayMetrics;
  readonly now?: () => Date;
}

export interface OutboxRelayWorker {
  readonly service: OutboxRelayService;
  readonly logger: Logger;
  readonly metrics: OutboxRelayMetrics;
  readonly isRunning: boolean;
  runOnce(abortSignal?: AbortSignal): Promise<OutboxRelayCycleResult>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Constructs and wires the `@orbit/outbox-relay` worker without starting network connections,
 * enabling in-process unit and lifecycle testing.
 */
export function createOutboxRelayWorker(
  options: CreateOutboxRelayWorkerOptions
): OutboxRelayWorker {
  const logger = options.logger ?? createLogger({ service: OUTBOX_RELAY_SERVICE_NAME });
  const metrics = options.metrics ?? createOutboxRelayMetrics(options.serviceMetrics);

  const service = new OutboxRelayService({
    config: options.config,
    repository: options.repository,
    publisher: options.publisher,
    ...(options.deadLetterPublisher !== undefined
      ? { deadLetterPublisher: options.deadLetterPublisher }
      : {}),
    logger,
    metrics,
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  const poller = new OutboxPoller({
    pollIntervalMs: options.config.pollIntervalMs,
    runOnce: (abortSignal) => service.runOnce(abortSignal),
    logger,
    metrics,
  });

  return {
    service,
    logger,
    metrics,
    get isRunning(): boolean {
      return poller.isRunning;
    },
    runOnce: (abortSignal) => service.runOnce(abortSignal),
    start: () => poller.start(),
    stop: () => poller.stop(),
  };
}
