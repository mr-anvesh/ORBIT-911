import cookieParser from 'cookie-parser';
import express, { type Express } from 'express';
import {
  createCookieJwtMiddleware,
  createJwksVerifier,
  type JwksVerifier,
} from '@orbit/auth-middleware';
import {
  createLogger,
  createServiceMetrics,
  type Logger,
  type ServiceMetrics,
} from '@orbit/observability';
import type { RedisCommandClient } from '@orbit/redis';
import type { GatewayConfig } from './config/index.js';
import { createAuthController } from './controllers/auth-controller.js';
import { createDomainController } from './controllers/domain-controller.js';
import { createHealthController } from './controllers/health-controller.js';
import { createCorrelationMiddleware } from './middleware/correlation.js';
import { createErrorHandler, notFoundHandler } from './middleware/error-handler.js';
import { createRateLimitMiddleware } from './middleware/rate-limit.js';
import {
  createCorsMiddleware,
  createGatewayCsrfMiddleware,
  createHelmetMiddleware,
} from './middleware/security.js';
import { createV1Router } from './routes/v1/index.js';
import { GatewayService } from './services/gateway-service.js';
import type { GatewayGrpcClients } from './services/grpc-clients.js';

export type GatewayRedisClient = Pick<RedisCommandClient, 'ping' | 'eval'>;

export interface CreateGatewayAppOptions {
  readonly config: GatewayConfig;
  readonly clients: GatewayGrpcClients;
  readonly redis?: GatewayRedisClient;
  readonly logger?: Logger;
  readonly metrics?: ServiceMetrics;
  readonly jwksVerifier?: JwksVerifier;
}

/**
 * Constructs and wires the Express API Gateway without binding a network port.
 */
export function createGatewayApp(options: CreateGatewayAppOptions): Express {
  const logger = options.logger ?? createLogger({ service: 'orbit-gateway' });
  const metrics =
    options.metrics ?? createServiceMetrics('orbit-gateway', { collectDefaultMetrics: false });

  const gatewayService = new GatewayService({
    clients: options.clients,
    ...(options.redis !== undefined ? { redis: options.redis } : {}),
    ...(options.config.trackingTokenSecret !== undefined
      ? { trackingTokenSecret: options.config.trackingTokenSecret }
      : {}),
    ...(options.config.defaultJurisdictionId !== undefined
      ? { defaultJurisdictionId: options.config.defaultJurisdictionId }
      : {}),
    jwtIssuer: options.config.jwtIssuer,
    jwtAudience: options.config.jwtAudience,
  });

  const verifier =
    options.jwksVerifier ??
    createJwksVerifier({
      getJwks: () => gatewayService.getJwks({ correlationId: 'jwks-refresh' }),
      issuer: options.config.jwtIssuer,
      audience: options.config.jwtAudience,
    });

  const requireCookieAuth = createCookieJwtMiddleware({ verifier });
  const healthController = createHealthController(gatewayService, metrics);
  const authController = createAuthController(gatewayService, options.config);
  const domainController = createDomainController(gatewayService, options.config, verifier);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(createCorrelationMiddleware({ logger, metrics }));
  app.use(createHelmetMiddleware());
  app.use(createCorsMiddleware(options.config.corsAllowedOrigins));
  app.use(cookieParser());
  app.use(express.json({ limit: '1mb' }));

  app.get('/healthz', healthController.healthz);
  app.get('/readyz', healthController.readyz);
  app.get('/metrics', healthController.metrics);

  app.use(
    '/v1',
    createRateLimitMiddleware({
      scope: 'gateway',
      limit: options.config.rateLimitMaxRequests,
      windowMs: options.config.rateLimitWindowMs,
      ...(options.redis !== undefined ? { redis: options.redis } : {}),
      logger,
    })
  );

  app.use(createGatewayCsrfMiddleware(options.config));

  app.use(
    '/v1',
    createV1Router({
      authController,
      domainController,
      requireCookieAuth,
    })
  );

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return app;
}
