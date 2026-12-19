import { requireGrpcClaims } from '@orbit/auth-middleware';
import type { UserRole } from '@orbit/contracts';
import type { Logger, ServiceMetrics } from '@orbit/observability';
import { healthV1, incidentV1, type Metadata, type Server } from '@orbit/proto';
import type { IncidentController } from '../controllers/incident-controller.js';
import { wrapUnaryHandler } from '../middleware/grpc-error-mapper.js';
import type { CallerIdentity } from '../services/incident-domain-service.js';

export const INCIDENT_SERVICE_NAME = 'orbit.incident.v1.IncidentService';
export const HEALTH_SERVICE_NAME = 'grpc.health.v1.Health';

export const INCIDENT_OPERATOR_ROLES: readonly UserRole[] = [
  'admin',
  'dispatcher',
  'supervisor',
] as const;

export interface RegisterIncidentRoutesOptions {
  readonly server: Server;
  readonly controller: IncidentController;
  readonly logger: Logger;
  readonly metrics?: ServiceMetrics;
  readonly checkHealth?: () => Promise<boolean>;
}

function authenticateOperator(metadata: Metadata): CallerIdentity {
  const claims = requireGrpcClaims(metadata, INCIDENT_OPERATOR_ROLES);
  return {
    userId: claims.userId,
    userRole: claims.userRole,
    jurisdictionId: claims.jurisdictionId,
    ...(claims.correlationId !== undefined ? { correlationId: claims.correlationId } : {}),
  };
}

/**
 * Registers `orbit.incident.v1.IncidentService` and `grpc.health.v1.Health` RPC handlers on a gRPC server.
 */
export function registerIncidentRoutes(options: RegisterIncidentRoutesOptions): void {
  const { server, controller, logger, metrics, checkHealth } = options;

  const resolveServingStatus = async (
    requestedService: string
  ): Promise<healthV1.HealthCheckResponse_ServingStatus> => {
    if (requestedService !== '' && requestedService !== INCIDENT_SERVICE_NAME) {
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

  const incidentHandlers: incidentV1.IncidentServiceServer = {
    listIncidents: wrapUnaryHandler(
      { serviceName: INCIDENT_SERVICE_NAME, methodName: 'ListIncidents', logger, metrics },
      async (call) => controller.listIncidents(call.request, authenticateOperator(call.metadata))
    ),
    getIncident: wrapUnaryHandler(
      { serviceName: INCIDENT_SERVICE_NAME, methodName: 'GetIncident', logger, metrics },
      async (call) => controller.getIncident(call.request, authenticateOperator(call.metadata))
    ),
    approveIncident: wrapUnaryHandler(
      { serviceName: INCIDENT_SERVICE_NAME, methodName: 'ApproveIncident', logger, metrics },
      async (call) => controller.approveIncident(call.request, authenticateOperator(call.metadata))
    ),
    rejectIncident: wrapUnaryHandler(
      { serviceName: INCIDENT_SERVICE_NAME, methodName: 'RejectIncident', logger, metrics },
      async (call) => controller.rejectIncident(call.request, authenticateOperator(call.metadata))
    ),
    resolveIncident: wrapUnaryHandler(
      { serviceName: INCIDENT_SERVICE_NAME, methodName: 'ResolveIncident', logger, metrics },
      async (call) => controller.resolveIncident(call.request, authenticateOperator(call.metadata))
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

  server.addService(incidentV1.IncidentServiceService, incidentHandlers);
  server.addService(healthV1.HealthService, healthHandlers);
}
