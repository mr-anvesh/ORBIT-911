import { createPrismaClient, isReplicatedPrismaClient } from '@orbit/db';
import { createLogger, createServiceMetrics } from '@orbit/observability';
import { ServerCredentials } from '@orbit/proto';
import { checkRedisHealth, closeRedisClient, createRedisClient } from '@orbit/redis';
import { createLocationGrpcApp } from './app.js';
import { loadLocationServiceConfig } from './config/index.js';
import { CompositeLocationRepository } from './models/location-repository.js';

async function main(): Promise<void> {
  const config = loadLocationServiceConfig();
  const logger = createLogger({ service: 'location-service' });
  const metrics = createServiceMetrics('location-service', { collectDefaultMetrics: true });

  if (config.databaseUrl === undefined) {
    throw new Error('DATABASE_URL is required to start @orbit/location-service');
  }

  const prisma = createPrismaClient({ databaseUrl: config.databaseUrl });
  if (isReplicatedPrismaClient(prisma)) {
    throw new Error('location-service requires a direct primary Prisma client');
  }

  const redisClient =
    config.redisUrl !== undefined
      ? createRedisClient({ mode: 'single', url: config.redisUrl, lazyConnect: true })
      : null;

  if (redisClient !== null) {
    try {
      await redisClient.connect();
      logger.info('Connected to Redis hot location tier');
    } catch (error) {
      logger.warn(
        { err: error },
        'Initial Redis connection failed; continuing with PostGIS fallback until Redis recovers'
      );
    }
  } else {
    logger.warn('REDIS_URL not set; running location-service directly against PostGIS fallback');
  }

  const repository = new CompositeLocationRepository({
    redis: redisClient,
    prisma,
    logger,
    unitStateTtlSeconds: Math.max(config.maxLocationStalenessSeconds * 2, 60),
  });

  const app = await createLocationGrpcApp({
    config,
    repository,
    logger,
    metrics,
    checkHealth: async () => {
      try {
        await prisma.$queryRaw`SELECT 1`;
        if (redisClient !== null) {
          const redisHealth = await checkRedisHealth(redisClient);
          if (!redisHealth.ok) {
            logger.warn(
              { error: redisHealth.error, latencyMs: redisHealth.latencyMs },
              'Redis health degraded; serving with PostGIS fallback'
            );
          }
        }
        return true;
      } catch (error) {
        logger.error({ err: error }, 'Database health check failed');
        return false;
      }
    },
  });

  const bindAddress = `${config.grpcHost}:${config.grpcPort}`;
  const boundPort = await new Promise<number>((resolve, reject) => {
    app.server.bindAsync(bindAddress, ServerCredentials.createInsecure(), (error, port) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(port);
    });
  });

  logger.info({ host: config.grpcHost, port: boundPort }, 'LocationService gRPC server listening');

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down LocationService gRPC server');
    void app
      .shutdown()
      .then(async () => {
        if (redisClient !== null) {
          await closeRedisClient(redisClient);
        }
      })
      .then(() => prisma.$disconnect())
      .then(() => {
        logger.info('LocationService shutdown complete');
        process.exit(0);
      })
      .catch((error: unknown) => {
        logger.error({ err: error }, 'LocationService shutdown failed');
        process.exit(1);
      });
  };

  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleSignal);
}

main().catch((error: unknown) => {
  console.error('Fatal error starting @orbit/location-service:', error);
  process.exit(1);
});
