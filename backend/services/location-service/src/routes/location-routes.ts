import type { Logger, ServiceMetrics } from '@orbit/observability';
import { healthV1, locationV1, type Server } from '@orbit/proto';
import type { LocationController } from '../controllers/location-controller.js';
import { wrapUnaryHandler } from '../middleware/grpc-error-mapper.js';

export const LOCATION_SERVICE_NAME = 'orbit.location.v1.LocationService';
export const HEALTH_SERVICE_NAME = 'grpc.health.v1.Health';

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
      (call) => controller.ingestLocation(call.request)
    ),
    findNearestFreeCandidates: wrapUnaryHandler(
      {
        serviceName: LOCATION_SERVICE_NAME,
        methodName: 'FindNearestFreeCandidates',
        logger,
        metrics,
      },
      (call) => controller.findNearestFreeCandidates(call.request)
    ),
    computeRouteEta: wrapUnaryHandler(
      { serviceName: LOCATION_SERVICE_NAME, methodName: 'ComputeRouteEta', logger, metrics },
      (call) => controller.computeRouteEta(call.request)
    ),
    setResponderDuty: wrapUnaryHandler(
      { serviceName: LOCATION_SERVICE_NAME, methodName: 'SetResponderDuty', logger, metrics },
      (call) => controller.setResponderDuty(call.request)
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
