import { SQS_QUEUE_NAMES } from '@orbit/contracts';
import { createPrismaClient, isReplicatedPrismaClient } from '@orbit/db';
import { buildQueueUrlMap, createSqsClient } from '@orbit/messaging';
import { createLogger, createServiceMetrics } from '@orbit/observability';
import { closeRedisClient, createRedisClient, type OrbitRedisClient } from '@orbit/redis';
import { createEnrichmentWorker } from './app.js';
import { loadEnrichmentWorkerConfig } from './config/index.js';
import { PrismaEnrichmentRepository } from './models/enrichment-repository.js';

async function main(): Promise<void> {
  const config = loadEnrichmentWorkerConfig();
  const logger = createLogger({ service: 'enrichment-worker' });
  const metrics = createServiceMetrics('enrichment-worker', { collectDefaultMetrics: true });

  if (config.databaseUrl === undefined) {
    throw new Error('DATABASE_URL is required to start @orbit/enrichment-worker');
  }
  if (config.sqsBaseQueueUrl === undefined) {
    throw new Error('SQS_BASE_QUEUE_URL is required to start @orbit/enrichment-worker');
  }

  const prisma = createPrismaClient({ databaseUrl: config.databaseUrl });
  if (isReplicatedPrismaClient(prisma)) {
    throw new Error('enrichment-worker requires a direct primary Prisma client');
  }

  let redisClient: OrbitRedisClient | undefined;
  if (config.redisUrl !== undefined) {
    redisClient = createRedisClient({ mode: 'single', url: config.redisUrl });
  }

  const sqsClient = createSqsClient({
    region: config.sqsRegion,
    ...(config.sqsEndpoint !== undefined ? { endpoint: config.sqsEndpoint } : {}),
  });
  const queues = buildQueueUrlMap(config.sqsBaseQueueUrl);
  const repository = new PrismaEnrichmentRepository(prisma);

  const worker = createEnrichmentWorker({
    config,
    repository,
    sqsClient,
    queueUrl: queues[SQS_QUEUE_NAMES.INCIDENT_CREATED],
    ...(redisClient !== undefined ? { geocodeCache: redisClient } : {}),
    logger,
    metrics,
  });

  await worker.start();

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down enrichment worker');
    void worker
      .stop()
      .then(() => (redisClient !== undefined ? closeRedisClient(redisClient) : undefined))
      .then(() => prisma.$disconnect())
      .then(() => {
        logger.info('Enrichment worker shutdown complete');
        process.exit(0);
      })
      .catch((error: unknown) => {
        logger.error({ err: error }, 'Enrichment worker shutdown failed');
        process.exit(1);
      });
  };

  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleSignal);
}

main().catch((error: unknown) => {
  console.error('Fatal error starting @orbit/enrichment-worker:', error);
  process.exit(1);
});
