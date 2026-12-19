import { createPrismaClient, isReplicatedPrismaClient } from '@orbit/db';
import { createLogger, createServiceMetrics } from '@orbit/observability';
import { ServerCredentials } from '@orbit/proto';
import { createIntakeGrpcApp } from './app.js';
import { loadIntakeServiceConfig } from './config/index.js';
import { PrismaIntakeRepository } from './models/intake-repository.js';

async function main(): Promise<void> {
  const config = loadIntakeServiceConfig();
  const logger = createLogger({ service: 'intake-service' });
  const metrics = createServiceMetrics('intake-service', { collectDefaultMetrics: true });

  if (config.databaseUrl === undefined) {
    throw new Error('DATABASE_URL is required to start @orbit/intake-service');
  }
  if (config.trackingTokenSecret === undefined) {
    throw new Error('TRACKING_TOKEN_SECRET is required to start @orbit/intake-service');
  }

  const prisma = createPrismaClient({ databaseUrl: config.databaseUrl });
  if (isReplicatedPrismaClient(prisma)) {
    throw new Error('intake-service requires a direct primary Prisma client');
  }
  const repository = new PrismaIntakeRepository(prisma);

  const app = await createIntakeGrpcApp({
    config,
    repository,
    logger,
    metrics,
    checkHealth: async () => {
      try {
        await prisma.$queryRaw`SELECT 1`;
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

  logger.info({ host: config.grpcHost, port: boundPort }, 'IntakeService gRPC server listening');

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down IntakeService gRPC server');
    void app
      .shutdown()
      .then(() => prisma.$disconnect())
      .then(() => {
        logger.info('IntakeService shutdown complete');
        process.exit(0);
      })
      .catch((error: unknown) => {
        logger.error({ err: error }, 'IntakeService shutdown failed');
        process.exit(1);
      });
  };

  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleSignal);
}

main().catch((error: unknown) => {
  console.error('Fatal error starting @orbit/intake-service:', error);
  process.exit(1);
});
