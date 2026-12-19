import type { Request, RequestHandler, Response } from 'express';
import type { ServiceMetrics } from '@orbit/observability';
import type { GatewayService } from '../services/gateway-service.js';
import { buildGrpcContextFromRequest } from './context.js';

export interface HealthController {
  readonly healthz: RequestHandler;
  readonly readyz: RequestHandler;
  readonly metrics: RequestHandler;
}

/**
 * Creates thin HTTP handlers for `/healthz`, `/readyz`, and `/metrics`.
 */
export function createHealthController(
  gatewayService: GatewayService,
  serviceMetrics: ServiceMetrics
): HealthController {
  return {
    healthz(_req: Request, res: Response): void {
      res.status(200).json({
        status: 'ok',
        service: serviceMetrics.serviceName,
      });
    },

    async readyz(req: Request, res: Response): Promise<void> {
      const readiness = await gatewayService.checkReadiness(buildGrpcContextFromRequest(req));
      res.status(readiness.ok ? 200 : 503).json({
        status: readiness.ok ? 'ready' : 'not_ready',
        checks: readiness.checks,
      });
    },

    async metrics(_req: Request, res: Response): Promise<void> {
      const rendered = await serviceMetrics.renderMetrics();
      res.setHeader('Content-Type', serviceMetrics.contentType);
      res.status(200).send(rendered);
    },
  };
}
