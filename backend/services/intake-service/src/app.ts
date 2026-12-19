import { DomainError } from '@orbit/contracts';
import {
  createLogger,
  createServiceMetrics,
  type Logger,
  type ServiceMetrics,
} from '@orbit/observability';
import { Server } from '@orbit/proto';
import type { IntakeServiceConfig } from './config/index.js';
import { IntakeController } from './controllers/intake-controller.js';
import type { IntakeRepository } from './models/intake-repository.js';
import { registerIntakeRoutes } from './routes/intake-routes.js';
import { IntakeDomainService } from './services/intake-domain-service.js';
import {
  createHs256TrackingTokenSigner,
  type TrackingTokenSigner,
} from './utils/tracking-token.js';

export { loadIntakeServiceConfig, type IntakeServiceConfig } from './config/index.js';
export {
  InMemoryIntakeRepository,
  PrismaIntakeRepository,
  type IntakePrismaClient,
  type IntakePrismaTx,
  type IntakeRepository,
} from './models/intake-repository.js';
export {
  createHs256TrackingTokenSigner,
  type TrackingTokenSigner,
} from './utils/tracking-token.js';

export interface CreateIntakeGrpcAppOptions {
  readonly config: IntakeServiceConfig;
  readonly repository: IntakeRepository;
  readonly tokenSigner?: TrackingTokenSigner;
  readonly logger?: Logger;
  readonly metrics?: ServiceMetrics;
  readonly nowMs?: () => number;
  readonly generateId?: () => string;
  readonly checkHealth?: () => Promise<boolean>;
}

export interface IntakeGrpcApp {
  readonly server: Server;
  readonly domainService: IntakeDomainService;
  readonly controller: IntakeController;
  readonly logger: Logger;
  readonly metrics: ServiceMetrics;
  shutdown(): Promise<void>;
}

/**
 * Constructs and wires the `IntakeService` gRPC server without binding a network port,
 * enabling in-process testing on ephemeral ports or custom harnesses.
 */
export async function createIntakeGrpcApp(
  options: CreateIntakeGrpcAppOptions
): Promise<IntakeGrpcApp> {
  const logger = options.logger ?? createLogger({ service: 'intake-service' });
  const metrics =
    options.metrics ?? createServiceMetrics('intake-service', { collectDefaultMetrics: false });

  let tokenSigner = options.tokenSigner;
  if (tokenSigner === undefined) {
    if (options.config.trackingTokenSecret === undefined) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: 'TRACKING_TOKEN_SECRET is required when no custom tokenSigner is provided',
      });
    }
    tokenSigner = createHs256TrackingTokenSigner({
      secret: options.config.trackingTokenSecret,
      issuer: options.config.jwtIssuer,
      audience: options.config.jwtAudience,
    });
  }

  const domainService = new IntakeDomainService({
    config: options.config,
    repository: options.repository,
    tokenSigner,
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    ...(options.generateId !== undefined ? { generateId: options.generateId } : {}),
  });

  const controller = new IntakeController(domainService);
  const server = new Server();

  registerIntakeRoutes({
    server,
    controller,
    logger,
    metrics,
    ...(options.checkHealth !== undefined ? { checkHealth: options.checkHealth } : {}),
  });

  return {
    server,
    domainService,
    controller,
    logger,
    metrics,
    shutdown(): Promise<void> {
      return new Promise((resolve) => {
        server.tryShutdown((error) => {
          if (error !== undefined) {
            server.forceShutdown();
          }
          resolve();
        });
      });
    },
  };
}
