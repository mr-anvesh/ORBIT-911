import {
  createLogger,
  createServiceMetrics,
  type Logger,
  type ServiceMetrics,
} from '@orbit/observability';
import { Server } from '@orbit/proto';
import type { DispatchServiceConfig } from './config/index.js';
import { DispatchController } from './controllers/dispatch-controller.js';
import type { DispatchRepository } from './models/dispatch-repository.js';
import { registerDispatchRoutes } from './routes/dispatch-routes.js';
import type { CandidateFinder } from './services/candidate-finder.js';
import { DispatchDomainService } from './services/dispatch-domain-service.js';

export { loadDispatchServiceConfig, type DispatchServiceConfig } from './config/index.js';
export {
  InMemoryDispatchRepository,
  PrismaDispatchRepository,
  type DispatchRepository,
} from './models/dispatch-repository.js';
export {
  GrpcLocationCandidateFinder,
  type CandidateFinder,
  type CandidateQuery,
  type CandidateUnit,
} from './services/candidate-finder.js';

export interface CreateDispatchGrpcAppOptions {
  readonly config: DispatchServiceConfig;
  readonly repository: DispatchRepository;
  readonly candidateFinder: CandidateFinder;
  readonly logger?: Logger;
  readonly metrics?: ServiceMetrics;
  readonly now?: () => Date;
  readonly candidateLimit?: number;
  readonly provider?: string;
  readonly checkHealth?: () => Promise<boolean>;
}

export interface DispatchGrpcApp {
  readonly server: Server;
  readonly domainService: DispatchDomainService;
  readonly controller: DispatchController;
  readonly logger: Logger;
  readonly metrics: ServiceMetrics;
  shutdown(): Promise<void>;
}

/**
 * Constructs and wires the `DispatchService` gRPC server without binding a network port,
 * enabling in-process testing on ephemeral ports or custom harnesses.
 */
export function createDispatchGrpcApp(options: CreateDispatchGrpcAppOptions): DispatchGrpcApp {
  const logger = options.logger ?? createLogger({ service: 'dispatch-service' });
  const metrics =
    options.metrics ?? createServiceMetrics('dispatch-service', { collectDefaultMetrics: false });

  const domainService = new DispatchDomainService({
    config: options.config,
    repository: options.repository,
    candidateFinder: options.candidateFinder,
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.candidateLimit !== undefined ? { candidateLimit: options.candidateLimit } : {}),
    ...(options.provider !== undefined ? { provider: options.provider } : {}),
  });

  const controller = new DispatchController(domainService);
  const server = new Server();

  registerDispatchRoutes({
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
