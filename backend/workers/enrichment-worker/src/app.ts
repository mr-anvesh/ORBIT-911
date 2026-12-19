import {
  SqsLongPollConsumer,
  type ConsumeMessageHandler,
  type SqsConsumerClient,
  type VisibilityBackoffConfig,
} from '@orbit/messaging';
import {
  CIRCUIT_BREAKER_STATES,
  createLogger,
  createServiceMetrics,
  type Logger,
  type ServiceMetrics,
} from '@orbit/observability';
import type { EnrichmentWorkerConfig } from './config/index.js';
import {
  createIncidentCreatedHandler,
  type IncidentAiClassifier,
  type IncidentGeocoder,
} from './consumers/incident-created-consumer.js';
import type { EnrichmentRepository } from './models/enrichment-repository.js';
import { AiClassifier, type FetchFn } from './services/ai-classifier.js';
import { GeocoderService, type GeocodeCacheClient } from './services/geocoder.js';
import { CircuitBreaker, type CircuitBreakerState } from './utils/circuit-breaker.js';

export interface CreateEnrichmentWorkerOptions {
  readonly config: EnrichmentWorkerConfig;
  readonly repository: EnrichmentRepository;
  readonly sqsClient?: SqsConsumerClient;
  readonly queueUrl?: string;
  readonly geocodeCache?: GeocodeCacheClient;
  readonly fetchFn?: FetchFn;
  readonly aiClassifier?: IncidentAiClassifier;
  readonly geocoder?: IncidentGeocoder;
  readonly logger?: Logger;
  readonly metrics?: ServiceMetrics;
  readonly waitTimeSeconds?: number;
  readonly maxNumberOfMessages?: number;
  readonly visibilityTimeoutSeconds?: number;
  readonly backoff?: VisibilityBackoffConfig;
  readonly pollErrorBackoffMs?: number;
  readonly circuitBreakerFailureThreshold?: number;
  readonly circuitBreakerResetTimeoutMs?: number;
}

export interface EnrichmentWorkerApp {
  readonly logger: Logger;
  readonly metrics: ServiceMetrics;
  readonly aiClassifier: IncidentAiClassifier;
  readonly geocoder: IncidentGeocoder;
  readonly handler: ConsumeMessageHandler;
  readonly consumer: SqsLongPollConsumer | undefined;
  readonly circuitBreakers: {
    readonly gemini: CircuitBreaker;
    readonly groq: CircuitBreaker;
    readonly googleMapsGeocoding: CircuitBreaker;
  };
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Wires the enrichment worker's circuit breakers, AI classifier, geocoder,
 * repository, message handler, and optional SQS long-poll consumer.
 */
export function createEnrichmentWorker(
  options: CreateEnrichmentWorkerOptions
): EnrichmentWorkerApp {
  const logger = options.logger ?? createLogger({ service: 'enrichment-worker' });
  const metrics =
    options.metrics ?? createServiceMetrics('enrichment-worker', { collectDefaultMetrics: false });

  const recordBreakerState = (state: CircuitBreakerState, name: string): void => {
    metrics.circuitBreakerState.set({ provider: name }, CIRCUIT_BREAKER_STATES[state]);
  };

  const breakerConfig = {
    ...(options.circuitBreakerFailureThreshold !== undefined
      ? { failureThreshold: options.circuitBreakerFailureThreshold }
      : {}),
    ...(options.circuitBreakerResetTimeoutMs !== undefined
      ? { resetTimeoutMs: options.circuitBreakerResetTimeoutMs }
      : {}),
    onStateChange: recordBreakerState,
  };

  const geminiBreaker = new CircuitBreaker({ name: 'gemini', ...breakerConfig });
  const groqBreaker = new CircuitBreaker({ name: 'groq', ...breakerConfig });
  const googleMapsBreaker = new CircuitBreaker({ name: 'google_maps_geocoding', ...breakerConfig });

  const aiClassifier =
    options.aiClassifier ??
    new AiClassifier({
      ...(options.config.geminiApiKey !== undefined
        ? { geminiApiKey: options.config.geminiApiKey }
        : {}),
      geminiModel: options.config.geminiModel,
      ...(options.config.groqApiKey !== undefined ? { groqApiKey: options.config.groqApiKey } : {}),
      groqModel: options.config.groqModel,
      geminiBreaker,
      groqBreaker,
      ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      logger,
    });

  const geocoder =
    options.geocoder ??
    new GeocoderService({
      ...(options.config.googleMapsApiKey !== undefined
        ? { apiKey: options.config.googleMapsApiKey }
        : {}),
      ...(options.geocodeCache !== undefined ? { cache: options.geocodeCache } : {}),
      breaker: googleMapsBreaker,
      ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      logger,
    });

  const handler = createIncidentCreatedHandler({
    aiClassifier,
    geocoder,
    repository: options.repository,
    logger,
  });

  const consumer =
    options.sqsClient !== undefined && options.queueUrl !== undefined
      ? new SqsLongPollConsumer({
          client: options.sqsClient,
          queueUrl: options.queueUrl,
          handler,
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
          ...(options.pollErrorBackoffMs !== undefined
            ? { pollErrorBackoffMs: options.pollErrorBackoffMs }
            : {}),
          onError: (error, context) => {
            logger.error(
              {
                err: error,
                queueUrl: context.queueUrl,
                messageId: context.messageId,
                receiveCount: context.receiveCount,
                reason: context.reason,
              },
              'SQS consumer error'
            );
          },
        })
      : undefined;

  return {
    logger,
    metrics,
    aiClassifier,
    geocoder,
    handler,
    consumer,
    circuitBreakers: {
      gemini: geminiBreaker,
      groq: groqBreaker,
      googleMapsGeocoding: googleMapsBreaker,
    },
    async start(): Promise<void> {
      if (consumer === undefined) {
        throw new Error('SQS client and queueUrl are required to start the enrichment worker');
      }
      logger.info({ queueUrl: options.queueUrl }, 'Starting enrichment worker consumer');
      void consumer.start();
    },
    async stop(): Promise<void> {
      if (consumer !== undefined) {
        await consumer.stop();
      }
    },
  };
}
