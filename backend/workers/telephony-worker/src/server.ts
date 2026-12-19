import { SQS_QUEUE_NAMES } from '@orbit/contracts';
import { createPrismaClient, isReplicatedPrismaClient } from '@orbit/db';
import { buildQueueUrlMap, createSqsClient } from '@orbit/messaging';
import { createLogger, createServiceMetrics } from '@orbit/observability';
import { createTelephonyWorker } from './app.js';
import { loadTelephonyWorkerConfig } from './config/index.js';
import { PrismaTelephonyRepository } from './models/telephony-repository.js';

async function main(): Promise<void> {
  const config = loadTelephonyWorkerConfig();
  const logger = createLogger({ service: 'telephony-worker' });
  const metrics = createServiceMetrics('telephony-worker', { collectDefaultMetrics: true });

  if (config.databaseUrl === undefined) {
    throw new Error('DATABASE_URL is required to start @orbit/telephony-worker');
  }
  if (config.sqsBaseQueueUrl === undefined) {
    throw new Error('SQS_BASE_QUEUE_URL is required to start @orbit/telephony-worker');
  }

  const prisma = createPrismaClient({ databaseUrl: config.databaseUrl });
  if (isReplicatedPrismaClient(prisma)) {
    throw new Error('telephony-worker requires a direct primary Prisma client');
  }

  const repository = new PrismaTelephonyRepository(prisma);
  const sqsClient = createSqsClient({
    region: config.sqsRegion,
    ...(config.sqsEndpoint !== undefined ? { endpoint: config.sqsEndpoint } : {}),
  });
  const queueUrls = buildQueueUrlMap(config.sqsBaseQueueUrl);
  const dispatchQueueUrl = queueUrls[SQS_QUEUE_NAMES.EMERGENCY_DISPATCH];

  const worker = createTelephonyWorker({
    config,
    repository,
    sqsClient,
    queueUrl: dispatchQueueUrl,
    logger,
    metrics,
  });

  logger.info(
    {
      queueUrl: dispatchQueueUrl,
      demoMode: config.demoMode,
      vapiConfigured: worker.dispatcher.isVapiConfigured(),
      twilioConfigured: worker.dispatcher.isTwilioConfigured(),
    },
    'Telephony worker starting'
  );

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down telephony worker');
    void worker
      .shutdown()
      .then(() => {
        sqsClient.destroy();
        return prisma.$disconnect();
      })
      .then(() => {
        logger.info('Telephony worker shutdown complete');
        process.exit(0);
      })
      .catch((error: unknown) => {
        logger.error({ err: error }, 'Telephony worker shutdown failed');
        process.exit(1);
      });
  };

  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleSignal);

  await worker.start();
}

main().catch((error: unknown) => {
  console.error('Fatal error starting @orbit/telephony-worker:', error);
  process.exit(1);
});
