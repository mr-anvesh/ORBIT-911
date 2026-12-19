import { createLogger, createServiceMetrics } from '@orbit/observability';
import { closeRedisClient, createRedisClient, type OrbitRedisClient } from '@orbit/redis';
import { createGatewayApp } from './app.js';
import { loadGatewayConfig } from './config/index.js';
import { createGatewayGrpcClients } from './services/grpc-clients.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

async function startServer(): Promise<void> {
  const config = loadGatewayConfig();
  const logger = createLogger({ service: 'orbit-gateway' });
  const metrics = createServiceMetrics('orbit-gateway', { collectDefaultMetrics: true });
  const clients = createGatewayGrpcClients(config, { connectPhase2Services: true });

  let redis: OrbitRedisClient | undefined;
  if (config.redisUrl !== undefined) {
    redis = createRedisClient({
      mode: 'single',
      url: config.redisUrl,
      lazyConnect: true,
    });
    await redis.connect();
  }

  const app = createGatewayApp({
    config,
    clients,
    ...(redis !== undefined ? { redis } : {}),
    logger,
    metrics,
  });

  const server = app.listen(config.port, () => {
    logger.info({ port: config.port, nodeEnv: config.nodeEnv }, 'ORBIT API Gateway started');
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down ORBIT API Gateway');

    const forceTimer = setTimeout(() => {
      logger.error('Forced gateway shutdown after timeout');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceTimer.unref();

    try {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err !== undefined) {
            reject(err);
            return;
          }
          resolve();
        });
      });

      clients.close?.();
      if (redis !== undefined) {
        await closeRedisClient(redis);
      }

      clearTimeout(forceTimer);
      logger.info('ORBIT API Gateway stopped cleanly');
      process.exit(0);
    } catch (error) {
      clearTimeout(forceTimer);
      logger.error({ err: error }, 'Error during ORBIT API Gateway shutdown');
      process.exit(1);
    }
  };

  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

void startServer();
