import {
  createLogger,
  createServiceMetrics,
  type Logger,
  type ServiceMetrics,
} from '@orbit/observability';
import { Server } from '@orbit/proto';
import type { AuthServiceConfig } from './config/index.js';
import { AuthController } from './controllers/auth-controller.js';
import type { AuthRepository } from './models/auth-repository.js';
import { registerAuthRoutes } from './routes/auth-routes.js';
import { AuthDomainService } from './services/auth-domain-service.js';
import { loadOrGenerateRsaKeyPair, type AuthKeyPair, type PublicJwk } from './utils/crypto.js';

export { loadAuthServiceConfig, type AuthServiceConfig } from './config/index.js';
export { InMemoryAuthRepository, type AuthRepository } from './models/auth-repository.js';
export { hashPassword } from './utils/crypto.js';

export interface CreateAuthGrpcAppOptions {
  readonly config: AuthServiceConfig;
  readonly repository: AuthRepository;
  readonly keyPair?: AuthKeyPair;
  readonly logger?: Logger;
  readonly metrics?: ServiceMetrics;
  readonly nowMs?: () => number;
  readonly checkHealth?: () => Promise<boolean>;
}

export interface AuthGrpcApp {
  readonly server: Server;
  readonly jwks: { readonly keys: readonly PublicJwk[] };
  readonly keyPair: AuthKeyPair;
  readonly domainService: AuthDomainService;
  readonly controller: AuthController;
  readonly logger: Logger;
  readonly metrics: ServiceMetrics;
  shutdown(): Promise<void>;
}

/**
 * Constructs and wires the `AuthService` gRPC server without binding a network port,
 * enabling in-process testing on ephemeral ports or custom harnesses.
 */
export async function createAuthGrpcApp(options: CreateAuthGrpcAppOptions): Promise<AuthGrpcApp> {
  const logger = options.logger ?? createLogger({ service: 'auth-service' });
  const metrics =
    options.metrics ?? createServiceMetrics('auth-service', { collectDefaultMetrics: false });

  const keyPair =
    options.keyPair ??
    (await loadOrGenerateRsaKeyPair({
      ...(options.config.rsaPrivateKeyPem !== undefined
        ? { privateKeyPem: options.config.rsaPrivateKeyPem }
        : {}),
      ...(options.config.rsaPublicKeyPem !== undefined
        ? { publicKeyPem: options.config.rsaPublicKeyPem }
        : {}),
      kid: options.config.rsaKeyId,
    }));

  const domainService = new AuthDomainService({
    config: options.config,
    repository: options.repository,
    keyPair,
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });

  const controller = new AuthController(domainService);
  const server = new Server();

  registerAuthRoutes({
    server,
    controller,
    logger,
    metrics,
    ...(options.checkHealth !== undefined ? { checkHealth: options.checkHealth } : {}),
  });

  return {
    server,
    jwks: domainService.getJwks(),
    keyPair,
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
