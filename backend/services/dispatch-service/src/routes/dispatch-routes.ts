import { requireGrpcClaims } from '@orbit/auth-middleware';
import type { UserRole } from '@orbit/contracts';
import type { Logger, ServiceMetrics } from '@orbit/observability';
import { GrpcStatus, createGrpcError, dispatchV1, healthV1, type Server } from '@orbit/proto';
import type { DispatchController } from '../controllers/dispatch-controller.js';
import { wrapUnaryHandler } from '../middleware/grpc-error-mapper.js';

export const DISPATCH_SERVICE_NAME = 'orbit.dispatch.v1.DispatchService';
export const HEALTH_SERVICE_NAME = 'grpc.health.v1.Health';

export const DISPATCH_OPERATOR_ROLES: readonly UserRole[] = [
  'admin',
  'dispatcher',
  'supervisor',
] as const;

export const DISPATCH_ACCESS_ROLES: readonly UserRole[] = [
  'responder',
  'admin',
  'dispatcher',
  'supervisor',
] as const;

export interface RegisterDispatchRoutesOptions {
  readonly server: Server;
  readonly controller: DispatchController;
  readonly logger: Logger;
  readonly metrics?: ServiceMetrics;
  readonly checkHealth?: () => Promise<boolean>;
}

/**
 * Registers `orbit.dispatch.v1.DispatchService` and `grpc.health.v1.Health` RPC handlers on a gRPC server.
 */
export function registerDispatchRoutes(options: RegisterDispatchRoutesOptions): void {
  const { server, controller, logger, metrics, checkHealth } = options;

  const resolveServingStatus = async (
    requestedService: string
  ): Promise<healthV1.HealthCheckResponse_ServingStatus> => {
    if (requestedService !== '' && requestedService !== DISPATCH_SERVICE_NAME) {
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

  const dispatchHandlers: dispatchV1.DispatchServiceServer = {
    triggerDispatch: wrapUnaryHandler(
      { serviceName: DISPATCH_SERVICE_NAME, methodName: 'TriggerDispatch', logger, metrics },
      async (call, ctx) => {
        const claims = requireGrpcClaims(call.metadata, DISPATCH_OPERATOR_ROLES);
        const requestedJurisdictionId = call.request.jurisdictionId.trim();
        if (
          requestedJurisdictionId.length > 0 &&
          requestedJurisdictionId !== claims.jurisdictionId
        ) {
          throw createGrpcError(
            GrpcStatus.PERMISSION_DENIED,
            `Caller jurisdiction '${claims.jurisdictionId}' does not match request jurisdiction '${requestedJurisdictionId}'`
          );
        }
        return controller.triggerDispatch(call.request, ctx.correlationId, call.metadata);
      }
    ),
    acknowledgeAssignment: wrapUnaryHandler(
      { serviceName: DISPATCH_SERVICE_NAME, methodName: 'AcknowledgeAssignment', logger, metrics },
      async (call, ctx) => {
        requireGrpcClaims(call.metadata, DISPATCH_ACCESS_ROLES);
        return controller.acknowledgeAssignment(call.request, ctx.correlationId);
      }
    ),
    getActiveAssignment: wrapUnaryHandler(
      { serviceName: DISPATCH_SERVICE_NAME, methodName: 'GetActiveAssignment', logger, metrics },
      async (call) => {
        requireGrpcClaims(call.metadata, DISPATCH_ACCESS_ROLES);
        return controller.getActiveAssignment(call.request);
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

  server.addService(dispatchV1.DispatchServiceService, dispatchHandlers);
  server.addService(healthV1.HealthService, healthHandlers);
}
