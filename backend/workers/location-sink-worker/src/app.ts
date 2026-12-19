import {
  createLogger,
  createServiceMetrics,
  type Logger,
  type ServiceMetrics,
} from '@orbit/observability';
import type { LocationSinkConfig } from './config/index.js';
import type { LocationStreamConsumer } from './consumers/stream-consumer.js';
import type { LocationSinkRepository } from './models/location-sink-repository.js';
import {
  LocationSinkService,
  type LocationSinkBatchResult,
} from './services/location-sink-service.js';

export { loadLocationSinkConfig, type LocationSinkConfig } from './config/index.js';
export {
  InMemoryLocationStream,
  RedisLocationStreamConsumer,
  type LocationStreamConsumer,
  type LocationStreamRedisClient,
  type RedisLocationStreamConsumerOptions,
} from './consumers/stream-consumer.js';
export {
  InMemoryLocationSinkRepository,
  PrismaLocationSinkRepository,
  type LocationSinkPrismaClient,
  type LocationSinkRepository,
  type PersistLocationBatchResult,
} from './models/location-sink-repository.js';
export {
  LocationSinkService,
  type LocationSinkBatchResult,
  type LocationSinkServiceOptions,
} from './services/location-sink-service.js';
export {
  collapseLatestFixesByResponder,
  parseLocationStreamEntry,
  type ParseLocationEntryResult,
  type ParsedLocationFix,
  type RawLocationStreamEntry,
} from './utils/parse-location-entry.js';

const DEFAULT_ERROR_BACKOFF_MS = 250;

export interface CreateLocationSinkWorkerOptions {
  readonly config: LocationSinkConfig;
  readonly consumer: LocationStreamConsumer;
  readonly repository: LocationSinkRepository;
  readonly logger?: Logger;
  readonly metrics?: ServiceMetrics;
  readonly errorBackoffMs?: number;
}

export interface LocationSinkWorker {
  readonly service: LocationSinkService;
  readonly logger: Logger;
  readonly metrics: ServiceMetrics;
  runOnce(): Promise<LocationSinkBatchResult>;
  start(): Promise<void>;
  stop(): Promise<void>;
  isRunning(): boolean;
}

/**
 * Constructs a lifecycle-managed location sink worker with explicit `runOnce`, `start`, and `stop` controls.
 */
export function createLocationSinkWorker(
  options: CreateLocationSinkWorkerOptions
): LocationSinkWorker {
  const logger = options.logger ?? createLogger({ service: 'location-sink-worker' });
  const metrics =
    options.metrics ??
    createServiceMetrics('location-sink-worker', { collectDefaultMetrics: false });
  const errorBackoffMs = options.errorBackoffMs ?? DEFAULT_ERROR_BACKOFF_MS;

  const service = new LocationSinkService({
    consumer: options.consumer,
    repository: options.repository,
    logger,
    batchSize: options.config.batchSize,
    pollBlockMs: options.config.pollBlockMs,
  });

  let running = false;
  let loopPromise: Promise<void> | undefined;
  let sleepTimer: ReturnType<typeof setTimeout> | undefined;
  let sleepResolve: (() => void) | undefined;

  function interruptSleep(): void {
    if (sleepTimer !== undefined) {
      clearTimeout(sleepTimer);
      sleepTimer = undefined;
    }
    if (sleepResolve !== undefined) {
      const resolve = sleepResolve;
      sleepResolve = undefined;
      resolve();
    }
  }

  function waitBackoff(ms: number): Promise<void> {
    return new Promise((resolve) => {
      sleepResolve = resolve;
      sleepTimer = setTimeout(() => {
        sleepTimer = undefined;
        sleepResolve = undefined;
        resolve();
      }, ms);
    });
  }

  async function runLoop(): Promise<void> {
    while (running) {
      try {
        await service.runOnce();
      } catch (err) {
        logger.error({ err }, 'Location sink batch failed; entries left unacknowledged for retry');
        if (running && errorBackoffMs > 0) {
          await waitBackoff(errorBackoffMs);
        }
      }
    }
  }

  return {
    service,
    logger,
    metrics,
    runOnce(): Promise<LocationSinkBatchResult> {
      return service.runOnce();
    },
    async start(): Promise<void> {
      if (running) {
        return;
      }
      await options.consumer.ensureConsumerGroup();
      running = true;
      loopPromise = runLoop();
    },
    async stop(): Promise<void> {
      running = false;
      interruptSleep();
      if (loopPromise !== undefined) {
        await loopPromise;
        loopPromise = undefined;
      }
    },
    isRunning(): boolean {
      return running;
    },
  };
}
