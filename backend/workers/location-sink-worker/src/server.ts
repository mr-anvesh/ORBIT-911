import { createPrismaClient, isReplicatedPrismaClient } from '@orbit/db';
import { createLogger, createServiceMetrics } from '@orbit/observability';
import { closeRedisClient, createRedisClient } from '@orbit/redis';
import { createLocationSinkWorker } from './app.js';
import { loadLocationSinkConfig } from './config/index.js';
import {
  RedisLocationStreamConsumer,
  type LocationStreamRedisClient,
} from './consumers/stream-consumer.js';
import { PrismaLocationSinkRepository } from './models/location-sink-repository.js';

async function main(): Promise<void> {
  const config = loadLocationSinkConfig();
  const logger = createLogger({ service: 'location-sink-worker' });
  const metrics = createServiceMetrics('location-sink-worker', { collectDefaultMetrics: true });

  if (config.redisUrl === undefined) {
    throw new Error('REDIS_URL is required to start @orbit/location-sink-worker');
  }
  if (config.databaseUrl === undefined) {
    throw new Error('DATABASE_URL is required to start @orbit/location-sink-worker');
  }

  const prisma = createPrismaClient({ databaseUrl: config.databaseUrl });
  if (isReplicatedPrismaClient(prisma)) {
    throw new Error('location-sink-worker requires a direct primary Prisma client');
  }

  const redis = createRedisClient({ mode: 'single', url: config.redisUrl });
  const streamClient: LocationStreamRedisClient = {
    xgroup: (...args) => redis.call('XGROUP', ...args),
    xreadgroup: async (...args) => {
      const reply = await redis.call('XREADGROUP', ...args);
      return Array.isArray(reply) ? reply : null;
    },
    xack: async (key, group, ...ids) => Number(await redis.call('XACK', key, group, ...ids)),
  };
  const consumer = new RedisLocationStreamConsumer({
    client: streamClient,
    streamName: config.streamName,
    consumerGroup: config.consumerGroup,
    consumerName: config.consumerName,
  });
  const repository = new PrismaLocationSinkRepository(prisma);

  const worker = createLocationSinkWorker({
    config,
    consumer,
    repository,
    logger,
    metrics,
  });

  await worker.start();
  logger.info(
    {
      streamName: config.streamName,
      consumerGroup: config.consumerGroup,
      consumerName: config.consumerName,
      batchSize: config.batchSize,
      pollBlockMs: config.pollBlockMs,
    },
    'Location sink worker started'
  );

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down location sink worker');
    void worker
      .stop()
      .then(() => closeRedisClient(redis))
      .then(() => prisma.$disconnect())
      .then(() => {
        logger.info('Location sink worker shutdown complete');
        process.exit(0);
      })
      .catch((error: unknown) => {
        logger.error({ err: error }, 'Location sink worker shutdown failed');
        process.exit(1);
      });
  };

  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleSignal);
}

main().catch((error: unknown) => {
  console.error('Fatal error starting @orbit/location-sink-worker:', error);
  process.exit(1);
});
