import { verifyInternalServiceToken } from '@orbit/auth-middleware';
import type { Logger, ServiceMetrics } from '@orbit/observability';
import { healthV1, intakeV1, type Server } from '@orbit/proto';
import type { IntakeController } from '../controllers/intake-controller.js';
import { wrapUnaryHandler } from '../middleware/grpc-error-mapper.js';

export const INTAKE_SERVICE_NAME = 'orbit.intake.v1.IntakeService';
export const HEALTH_SERVICE_NAME = 'grpc.health.v1.Health';

export interface RegisterIntakeRoutesOptions {
  readonly server: Server;
  readonly controller: IntakeController;
  readonly logger: Logger;
  readonly metrics?: ServiceMetrics;
  readonly checkHealth?: () => Promise<boolean>;
}

/**
 * Registers `orbit.intake.v1.IntakeService` and `grpc.health.v1.Health` RPC handlers on a gRPC server.
 */
export function registerIntakeRoutes(options: RegisterIntakeRoutesOptions): void {
  const { server, controller, logger, metrics, checkHealth } = options;

  const resolveServingStatus = async (
    requestedService: string
  ): Promise<healthV1.HealthCheckResponse_ServingStatus> => {
    if (requestedService !== '' && requestedService !== INTAKE_SERVICE_NAME) {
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

  const intakeHandlers: intakeV1.IntakeServiceServer = {
    createCallSession: wrapUnaryHandler(
      { serviceName: INTAKE_SERVICE_NAME, methodName: 'CreateCallSession', logger, metrics },
      async (call) => {
        verifyInternalServiceToken(call.metadata);
        return controller.createCallSession(call.request);
      }
    ),
    ingestWebhook: wrapUnaryHandler(
      { serviceName: INTAKE_SERVICE_NAME, methodName: 'IngestWebhook', logger, metrics },
      async (call) => {
        verifyInternalServiceToken(call.metadata);
        return controller.ingestWebhook(call.request);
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

  server.addService(intakeV1.IntakeServiceService, intakeHandlers);
  server.addService(healthV1.HealthService, healthHandlers);
}
