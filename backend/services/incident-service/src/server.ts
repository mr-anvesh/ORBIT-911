import { createPrismaClient, isReplicatedPrismaClient } from '@orbit/db';
import { createLogger, createServiceMetrics } from '@orbit/observability';
import { ServerCredentials } from '@orbit/proto';
import { createIncidentGrpcApp } from './app.js';
import { loadIncidentServiceConfig } from './config/index.js';
import { PrismaIncidentRepository } from './models/incident-repository.js';

async function main(): Promise<void> {
  const config = loadIncidentServiceConfig();
  const logger = createLogger({ service: 'incident-service' });
  const metrics = createServiceMetrics('incident-service', { collectDefaultMetrics: true });

  if (config.databaseUrl === undefined) {
    throw new Error('DATABASE_URL is required to start @orbit/incident-service');
  }

  const prisma = createPrismaClient({ databaseUrl: config.databaseUrl });
  if (isReplicatedPrismaClient(prisma)) {
    throw new Error('incident-service requires a direct primary Prisma client');
  }
  const repository = new PrismaIncidentRepository(prisma);

  const app = createIncidentGrpcApp({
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

  logger.info({ host: config.grpcHost, port: boundPort }, 'IncidentService gRPC server listening');

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down IncidentService gRPC server');
    void app
      .shutdown()
      .then(() => prisma.$disconnect())
      .then(() => {
        logger.info('IncidentService shutdown complete');
        process.exit(0);
      })
      .catch((error: unknown) => {
        logger.error({ err: error }, 'IncidentService shutdown failed');
        process.exit(1);
      });
  };

  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleSignal);
}

main().catch((error: unknown) => {
  console.error('Fatal error starting @orbit/incident-service:', error);
  process.exit(1);
});
