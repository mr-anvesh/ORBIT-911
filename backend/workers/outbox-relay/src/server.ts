import { createPrismaClient, isReplicatedPrismaClient } from '@orbit/db';
import { SqsBatchPublisher, buildQueueUrlMap, createSqsClient } from '@orbit/messaging';
import { createLogger, createServiceMetrics } from '@orbit/observability';
import { createOutboxRelayWorker } from './app.js';
import { loadOutboxRelayConfig } from './config/index.js';
import { PrismaOutboxRelayRepository } from './models/outbox-relay-repository.js';
import { OUTBOX_RELAY_SERVICE_NAME, createOutboxRelayMetrics } from './utils/metrics.js';

async function main(): Promise<void> {
  const config = loadOutboxRelayConfig();
  const logger = createLogger({ service: OUTBOX_RELAY_SERVICE_NAME });
  const serviceMetrics = createServiceMetrics(OUTBOX_RELAY_SERVICE_NAME, {
    collectDefaultMetrics: true,
  });
  const metrics = createOutboxRelayMetrics(serviceMetrics);

  if (config.databaseUrl === undefined) {
    throw new Error('DATABASE_URL is required to start @orbit/outbox-relay');
  }

  const prisma = createPrismaClient({ databaseUrl: config.databaseUrl });
  if (isReplicatedPrismaClient(prisma)) {
    throw new Error('outbox-relay requires a direct primary Prisma client');
  }

  const sqsClient = createSqsClient({
    region: config.sqsRegion,
    ...(config.sqsEndpoint !== undefined ? { endpoint: config.sqsEndpoint } : {}),
  });
  const queueUrls = buildQueueUrlMap(config.sqsBaseQueueUrl);
  const publisher = new SqsBatchPublisher({ client: sqsClient, queueUrls });
  const repository = new PrismaOutboxRelayRepository(prisma);

  const worker = createOutboxRelayWorker({
    config,
    repository,
    publisher,
    logger,
    metrics,
  });

  logger.info(
    {
      workerId: config.workerId,
      pollIntervalMs: config.pollIntervalMs,
      batchSize: config.batchSize,
      leaseSeconds: config.leaseSeconds,
      maxAttempts: config.maxAttempts,
      sqsRegion: config.sqsRegion,
      sqsBaseQueueUrl: config.sqsBaseQueueUrl,
    },
    'Starting @orbit/outbox-relay worker'
  );

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down @orbit/outbox-relay worker');
    void worker
      .stop()
      .then(() => {
        sqsClient.destroy();
        return prisma.$disconnect();
      })
      .then(() => {
        logger.info('Outbox relay shutdown complete');
        process.exit(0);
      })
      .catch((error: unknown) => {
        logger.error({ err: error }, 'Outbox relay shutdown failed');
        process.exit(1);
      });
  };

  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleSignal);

  await worker.start();
}

main().catch((error: unknown) => {
  console.error('Fatal error starting @orbit/outbox-relay:', error);
  process.exit(1);
});
