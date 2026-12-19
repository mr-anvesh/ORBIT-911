import {
  createLogger,
  createServiceMetrics,
  type Logger,
  type ServiceMetrics,
} from '@orbit/observability';
import { Server } from '@orbit/proto';
import type { LocationServiceConfig } from './config/index.js';
import { LocationController } from './controllers/location-controller.js';
import type { LocationRepository } from './models/location-repository.js';
import { registerLocationRoutes } from './routes/location-routes.js';
import { GoogleMapsClient } from './services/google-maps-client.js';
import { LocationDomainService } from './services/location-domain-service.js';

export { loadLocationServiceConfig, type LocationServiceConfig } from './config/index.js';
export {
  CompositeLocationRepository,
  InMemoryLocationRepository,
  LOCATION_DUTY_STATUSES,
  LocationDutyStatusSchema,
  fromRedisDutyStatus,
  toRedisDutyStatus,
  type CachedEtaEntry,
  type CompositeLocationRepositoryOptions,
  type FindCandidatesQuery,
  type FindCandidatesResult,
  type IngestLocationInput,
  type IngestLocationStorageResult,
  type LocationCandidate,
  type LocationDutyStatus,
  type LocationPrismaClient,
  type LocationRedisClient,
  type LocationRepository,
  type ResponderRecord,
  type UpsertResponderDutyInput,
} from './models/location-repository.js';
export {
  GoogleMapsClient,
  nearbyPlaces,
  type ComputeRoutesParams,
  type ComputeRoutesResult,
  type GoogleMapsClientOptions,
  type NearbyPlace,
  type NearbyPlacesParams,
  type NearbyPlacesResult,
} from './services/google-maps-client.js';
export { LocationDomainService } from './services/location-domain-service.js';
export {
  CircuitBreaker,
  CircuitBreakerOpenError,
  type CircuitBreakerOptions,
  type CircuitBreakerState,
} from './utils/circuit-breaker.js';
export {
  estimateApproximateRoute,
  haversineDistanceMeters,
  type ApproximateEtaOptions,
  type ApproximateRouteEstimate,
} from './utils/geo.js';

export interface CreateLocationGrpcAppOptions {
  readonly config: LocationServiceConfig;
  readonly repository: LocationRepository;
  readonly googleMapsClient?: GoogleMapsClient;
  readonly logger?: Logger;
  readonly metrics?: ServiceMetrics;
  readonly nowMs?: () => number;
  readonly checkHealth?: () => Promise<boolean>;
}

export interface LocationGrpcApp {
  readonly server: Server;
  readonly googleMapsClient: GoogleMapsClient;
  readonly domainService: LocationDomainService;
  readonly controller: LocationController;
  readonly logger: Logger;
  readonly metrics: ServiceMetrics;
  shutdown(): Promise<void>;
}

/**
 * Constructs and wires the `LocationService` gRPC server without binding a network port,
 * enabling in-process testing on ephemeral ports or custom harnesses.
 */
export async function createLocationGrpcApp(
  options: CreateLocationGrpcAppOptions
): Promise<LocationGrpcApp> {
  const logger = options.logger ?? createLogger({ service: 'location-service' });
  const metrics =
    options.metrics ?? createServiceMetrics('location-service', { collectDefaultMetrics: false });

  const googleMapsClient =
    options.googleMapsClient ??
    new GoogleMapsClient({
      ...(options.config.googleMapsApiKey !== undefined
        ? { apiKey: options.config.googleMapsApiKey }
        : {}),
      timeoutMs: options.config.googleMapsTimeoutMs,
      failureThreshold: options.config.googleMapsBreakerFailureThreshold,
      cooldownMs: options.config.googleMapsBreakerCooldownMs,
      ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    });

  const domainService = new LocationDomainService({
    config: options.config,
    repository: options.repository,
    googleMapsClient,
    logger,
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });

  const controller = new LocationController(domainService);
  const server = new Server();

  registerLocationRoutes({
    server,
    controller,
    logger,
    metrics,
    ...(options.checkHealth !== undefined ? { checkHealth: options.checkHealth } : {}),
  });

  return {
    server,
    googleMapsClient,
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
