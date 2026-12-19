import { requireGrpcClaims } from '@orbit/auth-middleware';
import type { UserRole } from '@orbit/contracts';
import type { Logger, ServiceMetrics } from '@orbit/observability';
import { GrpcStatus, createGrpcError, healthV1, locationV1, type Server } from '@orbit/proto';
import type { LocationController } from '../controllers/location-controller.js';
import { wrapUnaryHandler } from '../middleware/grpc-error-mapper.js';

export const LOCATION_SERVICE_NAME = 'orbit.location.v1.LocationService';
export const HEALTH_SERVICE_NAME = 'grpc.health.v1.Health';

export const LOCATION_OPERATOR_ROLES: readonly UserRole[] = [
  'admin',
  'dispatcher',
  'supervisor',
] as const;

export const LOCATION_CALLER_ROLES: readonly UserRole[] = [
  'responder',
  'admin',
  'dispatcher',
  'supervisor',
] as const;

export interface RegisterLocationRoutesOptions {
  readonly server: Server;
  readonly controller: LocationController;
  readonly logger: Logger;
  readonly metrics?: ServiceMetrics;
  readonly checkHealth?: () => Promise<boolean>;
}

/**
 * Registers `orbit.location.v1.LocationService` and `grpc.health.v1.Health` RPC handlers on a gRPC server.
 */
export function registerLocationRoutes(options: RegisterLocationRoutesOptions): void {
  const { server, controller, logger, metrics, checkHealth } = options;

  const resolveServingStatus = async (
    requestedService: string
  ): Promise<healthV1.HealthCheckResponse_ServingStatus> => {
    if (requestedService !== '' && requestedService !== LOCATION_SERVICE_NAME) {
      return healthV1.HealthCheckResponse_ServingStatus.SERVICE_UNKNOWN;
    }
    if (checkHealth !== undefined) {
      const healthy = await checkHealth();
      if (!healthy) {
        return healthV1.HealthCheckResponse_ServingStatus.NOT_SERVING;
      }
    }
    return healthV1.HealthCheckResponse_ServingStatus.SERVING;
  };

  const locationHandlers: locationV1.LocationServiceServer = {
    ingestLocation: wrapUnaryHandler(
      { serviceName: LOCATION_SERVICE_NAME, methodName: 'IngestLocation', logger, metrics },
      async (call) => {
        const claims = requireGrpcClaims(call.metadata, LOCATION_CALLER_ROLES);
        if (claims.userRole === 'responder' && call.request.responderId.trim() !== claims.userId) {
          throw createGrpcError(
            GrpcStatus.PERMISSION_DENIED,
            'Responders may only ingest locations for their own responderId'
          );
        }
        return controller.ingestLocation(call.request);
      }
    ),
    findNearestFreeCandidates: wrapUnaryHandler(
      {
        serviceName: LOCATION_SERVICE_NAME,
        methodName: 'FindNearestFreeCandidates',
        logger,
        metrics,
      },
      async (call) => {
        requireGrpcClaims(call.metadata, LOCATION_OPERATOR_ROLES);
        return controller.findNearestFreeCandidates(call.request);
      }
    ),
    computeRouteEta: wrapUnaryHandler(
      { serviceName: LOCATION_SERVICE_NAME, methodName: 'ComputeRouteEta', logger, metrics },
      async (call) => {
        requireGrpcClaims(call.metadata, LOCATION_CALLER_ROLES);
        return controller.computeRouteEta(call.request);
      }
    ),
    setResponderDuty: wrapUnaryHandler(
      { serviceName: LOCATION_SERVICE_NAME, methodName: 'SetResponderDuty', logger, metrics },
      async (call) => {
        requireGrpcClaims(call.metadata, LOCATION_CALLER_ROLES);
        return controller.setResponderDuty(call.request);
      }
    ),
    nearbyPlaces: wrapUnaryHandler(
      { serviceName: LOCATION_SERVICE_NAME, methodName: 'NearbyPlaces', logger, metrics },
      async (call) => {
        requireGrpcClaims(call.metadata, LOCATION_CALLER_ROLES);
        return controller.nearbyPlaces(call.request);
      }
    ),
  };

  const healthHandlers: healthV1.HealthServer = {
    check: wrapUnaryHandler(
      { serviceName: HEALTH_SERVICE_NAME, methodName: 'Check', logger, metrics },
      async (call) => ({
        status: await resolveServingStatus(call.request.service),
      })
    ),
    watch(call) {
      void resolveServingStatus(call.request.service)
        .then((status) => {
          call.write({ status });
          call.end();
        })
        .catch(() => {
          call.write({ status: healthV1.HealthCheckResponse_ServingStatus.NOT_SERVING });
          call.end();
        });
    },
  };

  server.addService(locationV1.LocationServiceService, locationHandlers);
  server.addService(healthV1.HealthService, healthHandlers);
}
