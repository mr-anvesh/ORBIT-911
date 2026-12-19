import {
  createLogger,
  createServiceMetrics,
  type Logger,
  type ServiceMetrics,
} from '@orbit/observability';
import { Server } from '@orbit/proto';
import type { IncidentServiceConfig } from './config/index.js';
import { IncidentController } from './controllers/incident-controller.js';
import type { IncidentRepository } from './models/incident-repository.js';
import { registerIncidentRoutes } from './routes/incident-routes.js';
import { IncidentDomainService } from './services/incident-domain-service.js';

export { loadIncidentServiceConfig, type IncidentServiceConfig } from './config/index.js';
export {
  InMemoryIncidentRepository,
  PrismaIncidentRepository,
  type IncidentAssignmentRecord,
  type IncidentPrismaClient,
  type IncidentPrismaTx,
  type IncidentRecord,
  type IncidentRepository,
} from './models/incident-repository.js';
export { decodeIncidentCursor, encodeIncidentCursor, type IncidentCursor } from './utils/cursor.js';

export interface CreateIncidentGrpcAppOptions {
  readonly config: IncidentServiceConfig;
  readonly repository: IncidentRepository;
  readonly logger?: Logger;
  readonly metrics?: ServiceMetrics;
  readonly now?: () => Date;
  readonly checkHealth?: () => Promise<boolean>;
}

export interface IncidentGrpcApp {
  readonly server: Server;
  readonly domainService: IncidentDomainService;
  readonly controller: IncidentController;
  readonly logger: Logger;
  readonly metrics: ServiceMetrics;
  shutdown(): Promise<void>;
}

/**
 * Constructs and wires the `IncidentService` gRPC server without binding a network port,
 * enabling in-process testing on ephemeral ports or custom harnesses.
 */
export function createIncidentGrpcApp(options: CreateIncidentGrpcAppOptions): IncidentGrpcApp {
  const logger = options.logger ?? createLogger({ service: 'incident-service' });
  const metrics =
    options.metrics ?? createServiceMetrics('incident-service', { collectDefaultMetrics: false });

  const domainService = new IncidentDomainService({
    config: options.config,
    repository: options.repository,
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  const controller = new IncidentController(domainService);
  const server = new Server();

  registerIncidentRoutes({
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
