import { SQS_QUEUE_NAMES } from '@orbit/contracts';
import { createPrismaClient, isReplicatedPrismaClient } from '@orbit/db';
import { buildQueueUrlMap, createSqsClient } from '@orbit/messaging';
import { createLogger, createServiceMetrics } from '@orbit/observability';
import { createEscalationWorker } from './app.js';
import { loadEscalationWorkerConfig } from './config/index.js';
import {
  SqsEscalationNotificationPublisher,
  SqsEscalationPublisher,
} from './consumers/escalation-publisher.js';
import { PrismaEscalationRepository } from './models/escalation-repository.js';

async function main(): Promise<void> {
  const config = loadEscalationWorkerConfig();
  const logger = createLogger({ service: 'escalation-worker' });
  createServiceMetrics('escalation-worker', { collectDefaultMetrics: true });

  if (config.databaseUrl === undefined) {
    throw new Error('DATABASE_URL is required to start @orbit/escalation-worker');
  }

  if (config.sqsBaseQueueUrl === undefined) {
    throw new Error('SQS_BASE_QUEUE_URL is required to start @orbit/escalation-worker');
  }

  const prisma = createPrismaClient({ databaseUrl: config.databaseUrl });
  if (isReplicatedPrismaClient(prisma)) {
    throw new Error('escalation-worker requires a direct primary Prisma client');
  }

  const sqsClient = createSqsClient({
    region: config.sqsRegion,
    ...(config.sqsEndpoint !== undefined ? { endpoint: config.sqsEndpoint } : {}),
  });

  const repository = new PrismaEscalationRepository(prisma);
  const queueUrls = buildQueueUrlMap(config.sqsBaseQueueUrl);
  const publisher = SqsEscalationPublisher.fromBaseQueueUrl(sqsClient, config.sqsBaseQueueUrl);
  const notificationPublisher =
    config.notificationQueueUrl !== undefined
      ? SqsEscalationNotificationPublisher.fromQueueUrl(
          sqsClient,
          config.sqsBaseQueueUrl,
          config.notificationQueueUrl
        )
      : undefined;

  if (notificationPublisher === undefined) {
    logger.warn(
      'NOTIFICATION_QUEUE_URL is not configured; escalation consumer will log escalations without forwarding to notification-send'
    );
  }

  const worker = createEscalationWorker({
    config,
    repository,
    publisher,
    ...(notificationPublisher !== undefined ? { notificationPublisher } : {}),
    sqsClient,
    escalationQueueUrl: queueUrls[SQS_QUEUE_NAMES.EMERGENCY_ESCALATION],
    logger,
  });

  worker.start();

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down escalation worker');
    void worker
      .stop()
      .then(() => {
        sqsClient.destroy();
        return prisma.$disconnect();
      })
      .then(() => {
        logger.info('Escalation worker shutdown complete');
        process.exit(0);
      })
      .catch((error: unknown) => {
        logger.error({ err: error }, 'Escalation worker shutdown failed');
        process.exit(1);
      });
  };

  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleSignal);
}

main().catch((error: unknown) => {
  console.error('Fatal error starting @orbit/escalation-worker:', error);
  process.exit(1);
});
