import { createPrismaClient, isReplicatedPrismaClient } from '@orbit/db';
import { createLogger, createServiceMetrics } from '@orbit/observability';
import { ServerCredentials } from '@orbit/proto';
import { createDispatchGrpcApp } from './app.js';
import { loadDispatchServiceConfig } from './config/index.js';
import { PrismaDispatchRepository } from './models/dispatch-repository.js';
import { GrpcLocationCandidateFinder } from './services/candidate-finder.js';

async function main(): Promise<void> {
  const config = loadDispatchServiceConfig();
  const logger = createLogger({ service: 'dispatch-service' });
  const metrics = createServiceMetrics('dispatch-service', { collectDefaultMetrics: true });

  if (config.databaseUrl === undefined) {
    throw new Error('DATABASE_URL is required to start @orbit/dispatch-service');
  }

  const prisma = createPrismaClient({ databaseUrl: config.databaseUrl });
  if (isReplicatedPrismaClient(prisma)) {
    throw new Error('dispatch-service requires a direct primary Prisma client');
  }

  const repository = new PrismaDispatchRepository(prisma);
  const candidateFinder = new GrpcLocationCandidateFinder({
    address: config.locationServiceAddr,
  });

  const app = createDispatchGrpcApp({
    config,
    repository,
    candidateFinder,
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

  logger.info(
    {
      host: config.grpcHost,
      port: boundPort,
      locationServiceAddr: config.locationServiceAddr,
    },
    'DispatchService gRPC server listening'
  );

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down DispatchService gRPC server');
    void app
      .shutdown()
      .then(() => {
        candidateFinder.close();
        return prisma.$disconnect();
      })
      .then(() => {
        logger.info('DispatchService shutdown complete');
        process.exit(0);
      })
      .catch((error: unknown) => {
        logger.error({ err: error }, 'DispatchService shutdown failed');
        process.exit(1);
      });
  };

  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleSignal);
}

main().catch((error: unknown) => {
  console.error('Fatal error starting @orbit/dispatch-service:', error);
  process.exit(1);
});
