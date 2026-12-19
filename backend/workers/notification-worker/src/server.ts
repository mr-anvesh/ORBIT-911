import { SQS_QUEUE_NAMES } from '@orbit/contracts';
import { buildQueueUrlMap, createSqsClient } from '@orbit/messaging';
import { createLogger, createServiceMetrics } from '@orbit/observability';
import { closeRedisClient, createRedisClient } from '@orbit/redis';
import {
  NOTIFICATION_WORKER_SERVICE_NAME,
  RedisNotificationDedupStore,
  createNotificationWorker,
  loadNotificationWorkerConfig,
} from './app.js';

async function main(): Promise<void> {
  const config = loadNotificationWorkerConfig();
  const logger = createLogger({ service: NOTIFICATION_WORKER_SERVICE_NAME });
  const metrics = createServiceMetrics(NOTIFICATION_WORKER_SERVICE_NAME, {
    collectDefaultMetrics: true,
  });

  if (config.sqsBaseQueueUrl === undefined) {
    throw new Error('SQS_BASE_QUEUE_URL is required to start @orbit/notification-worker');
  }
  if (config.redisUrl === undefined) {
    throw new Error('REDIS_URL is required to start @orbit/notification-worker');
  }

  const redisClient = createRedisClient({ mode: 'single', url: config.redisUrl });
  const sqsClient = createSqsClient({
    region: config.sqsRegion,
    ...(config.sqsEndpoint !== undefined ? { endpoint: config.sqsEndpoint } : {}),
  });

  const queueUrls = buildQueueUrlMap(config.sqsBaseQueueUrl);
  const notificationQueueUrl = queueUrls[SQS_QUEUE_NAMES.NOTIFICATION_SEND];
  const dedupStore = new RedisNotificationDedupStore({
    client: redisClient,
    ttlSeconds: config.dedupTtlSeconds,
  });

  const worker = createNotificationWorker({
    config,
    publisher: redisClient,
    sqsClient,
    queueUrl: notificationQueueUrl,
    dedupStore,
    logger,
    metrics,
  });

  logger.info(
    {
      queueUrl: notificationQueueUrl,
      nodeEnv: config.nodeEnv,
      dryRun: config.notificationsDryRun,
      snsConfigured: config.snsTopicArn !== undefined && config.snsEndpoint !== undefined,
      sesConfigured: config.sesFromEmail !== undefined && config.sesEndpoint !== undefined,
    },
    'Starting @orbit/notification-worker'
  );

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down @orbit/notification-worker');
    void worker
      .stop()
      .then(() => {
        sqsClient.destroy();
        return closeRedisClient(redisClient);
      })
      .then(() => {
        logger.info('Notification worker shutdown complete');
        process.exit(0);
      })
      .catch((error: unknown) => {
        logger.error({ err: error }, 'Notification worker shutdown failed');
        process.exit(1);
      });
  };

  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleSignal);

  await worker.start();
}

main().catch((error: unknown) => {
  console.error('Fatal error starting @orbit/notification-worker:', error);
  process.exit(1);
});
