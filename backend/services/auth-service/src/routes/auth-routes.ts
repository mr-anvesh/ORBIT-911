import { requireGrpcClaims, verifyInternalServiceToken } from '@orbit/auth-middleware';
import type { Logger, ServiceMetrics } from '@orbit/observability';
import { GrpcStatus, authV1, createGrpcError, healthV1, type Server } from '@orbit/proto';
import type { AuthController } from '../controllers/auth-controller.js';
import { wrapUnaryHandler } from '../middleware/grpc-error-mapper.js';

export const AUTH_SERVICE_NAME = 'orbit.auth.v1.AuthService';
export const HEALTH_SERVICE_NAME = 'grpc.health.v1.Health';
const TRACKING_TOKEN_ISSUER_ROLES = ['admin', 'dispatcher', 'supervisor'] as const;

export interface RegisterAuthRoutesOptions {
  readonly server: Server;
  readonly controller: AuthController;
  readonly logger: Logger;
  readonly metrics?: ServiceMetrics;
  readonly checkHealth?: () => Promise<boolean>;
}

/**
 * Registers `orbit.auth.v1.AuthService` and `grpc.health.v1.Health` RPC handlers on a gRPC server.
 */
export function registerAuthRoutes(options: RegisterAuthRoutesOptions): void {
  const { server, controller, logger, metrics, checkHealth } = options;

  const resolveServingStatus = async (
    requestedService: string
  ): Promise<healthV1.HealthCheckResponse_ServingStatus> => {
    if (requestedService !== '' && requestedService !== AUTH_SERVICE_NAME) {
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

  const authHandlers: authV1.AuthServiceServer = {
    loginAdmin: wrapUnaryHandler(
      { serviceName: AUTH_SERVICE_NAME, methodName: 'LoginAdmin', logger, metrics },
      async (call) => {
        verifyInternalServiceToken(call.metadata);
        return controller.loginAdmin(call.request);
      }
    ),
    refreshSession: wrapUnaryHandler(
      { serviceName: AUTH_SERVICE_NAME, methodName: 'RefreshSession', logger, metrics },
      async (call) => {
        verifyInternalServiceToken(call.metadata);
        return controller.refreshSession(call.request);
      }
    ),
    logout: wrapUnaryHandler(
      { serviceName: AUTH_SERVICE_NAME, methodName: 'Logout', logger, metrics },
      async (call) => {
        verifyInternalServiceToken(call.metadata);
        return controller.logout(call.request);
      }
    ),
    getJwks: wrapUnaryHandler(
      { serviceName: AUTH_SERVICE_NAME, methodName: 'GetJwks', logger, metrics },
      () => controller.getJwks()
    ),
    issueTrackingToken: wrapUnaryHandler(
      { serviceName: AUTH_SERVICE_NAME, methodName: 'IssueTrackingToken', logger, metrics },
      async (call) => {
        const claims = requireGrpcClaims(call.metadata, TRACKING_TOKEN_ISSUER_ROLES);
        if (claims.jurisdictionId !== call.request.jurisdictionId) {
          throw createGrpcError(
            GrpcStatus.PERMISSION_DENIED,
            'Caller jurisdiction does not match tracking token jurisdiction'
          );
        }
        return controller.issueTrackingToken(call.request);
      }
    ),
    verifyTrackingToken: wrapUnaryHandler(
      { serviceName: AUTH_SERVICE_NAME, methodName: 'VerifyTrackingToken', logger, metrics },
      (call) => controller.verifyTrackingToken(call.request)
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

  server.addService(authV1.AuthServiceService, authHandlers);
  server.addService(healthV1.HealthService, healthHandlers);
}
