import { createJwksVerifier } from '@orbit/auth-middleware';
import { createLogger, createServiceMetrics } from '@orbit/observability';
import { closeRedisClient, createRedisClient, type OrbitRedisClient } from '@orbit/redis';
import type { JSONWebKeySet } from 'jose';
import {
  InMemoryPubSubBroker,
  createRealtimeGatewayApp,
  loadRealtimeGatewayConfig,
  type PubSubSubscriber,
} from './app.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

async function fetchJwks(url: string): Promise<JSONWebKeySet> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`JWKS fetch failed with HTTP ${response.status}`);
  }
  const body: unknown = await response.json();
  if (typeof body !== 'object' || body === null || !('keys' in body) || !Array.isArray(body.keys)) {
    throw new Error('JWKS endpoint returned an invalid key set payload');
  }
  return body as JSONWebKeySet;
}

async function startServer(): Promise<void> {
  const config = loadRealtimeGatewayConfig();
  const logger = createLogger({ service: 'realtime-gateway' });
  const metrics = createServiceMetrics('realtime-gateway', { collectDefaultMetrics: true });

  let redisSubscriber: OrbitRedisClient | undefined;
  let subscriber: PubSubSubscriber;

  if (config.redisUrl !== undefined) {
    redisSubscriber = createRedisClient({
      mode: 'single',
      url: config.redisUrl,
      lazyConnect: true,
    });
    await redisSubscriber.connect();
    subscriber = redisSubscriber;
  } else {
    logger.warn('REDIS_URL is not set; using in-memory Pub/Sub broker (single-instance mode)');
    subscriber = new InMemoryPubSubBroker().createSubscriber();
  }

  const jwksUrl = config.authJwksUrl;
  const jwksVerifier =
    jwksUrl !== undefined
      ? createJwksVerifier({
          getJwks: () => fetchJwks(jwksUrl),
          issuer: config.jwtIssuer,
          audience: config.jwtAudience,
        })
      : undefined;

  if (config.nodeEnv === 'production') {
    logger.warn(
      'No responder unit ownership resolver configured; /ws/responder upgrades without a verified unitId claim will be rejected with 403'
    );
  }

  const app = createRealtimeGatewayApp({
    config,
    subscriber,
    ...(jwksVerifier !== undefined ? { jwksVerifier } : {}),
    logger,
    metrics,
  });

  await new Promise<void>((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(config.port, config.host, () => {
      app.server.off('error', reject);
      resolve();
    });
  });

  logger.info(
    { host: config.host, port: config.port, nodeEnv: config.nodeEnv },
    'ORBIT Realtime Gateway started'
  );

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down ORBIT Realtime Gateway');

    const forceTimer = setTimeout(() => {
      logger.error('Forced realtime gateway shutdown after timeout');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceTimer.unref();

    try {
      await app.close();
      if (redisSubscriber !== undefined) {
        await closeRedisClient(redisSubscriber);
      }
      clearTimeout(forceTimer);
      logger.info('ORBIT Realtime Gateway stopped cleanly');
      process.exit(0);
    } catch (error) {
      clearTimeout(forceTimer);
      logger.error({ err: error }, 'Error during ORBIT Realtime Gateway shutdown');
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

startServer().catch((error: unknown) => {
  console.error('Fatal error starting @orbit/realtime-gateway:', error);
  process.exit(1);
});
