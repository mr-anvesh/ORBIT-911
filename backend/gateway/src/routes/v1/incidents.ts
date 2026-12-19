import { Router, type RequestHandler } from 'express';
import { requireRole } from '@orbit/auth-middleware';
import {
  ApproveIncidentRequestSchema,
  ListIncidentsQuerySchema,
  RejectIncidentRequestSchema,
  ResolveIncidentRequestSchema,
} from '@orbit/contracts';
import {
  IncidentIdParamSchema,
  type DomainController,
} from '../../controllers/domain-controller.js';
import { validateBody, validateParams, validateQuery } from '../../middleware/validate.js';

export interface IncidentRoutesDeps {
  readonly controller: DomainController;
  readonly requireCookieAuth: RequestHandler;
}

/**
 * Mounts `/v1/incidents` HTTP endpoints.
 */
export function createIncidentRoutes(deps: IncidentRoutesDeps): Router {
  const router = Router();
  const requireDispatcher = requireRole('admin', 'dispatcher', 'supervisor');

  router.get(
    '/',
    deps.requireCookieAuth,
    requireDispatcher,
    validateQuery(ListIncidentsQuerySchema),
    deps.controller.listIncidents
  );

  router.get(
    '/:id',
    deps.requireCookieAuth,
    requireDispatcher,
    validateParams(IncidentIdParamSchema),
    deps.controller.getIncident
  );

  router.post(
    '/:id/approve',
    deps.requireCookieAuth,
    requireDispatcher,
    validateParams(IncidentIdParamSchema),
    validateBody(ApproveIncidentRequestSchema),
    deps.controller.approveIncident
  );

  router.post(
    '/:id/reject',
    deps.requireCookieAuth,
    requireDispatcher,
    validateParams(IncidentIdParamSchema),
    validateBody(RejectIncidentRequestSchema),
    deps.controller.rejectIncident
  );

  router.post(
    '/:id/resolve',
    deps.requireCookieAuth,
    requireDispatcher,
    validateParams(IncidentIdParamSchema),
    validateBody(ResolveIncidentRequestSchema),
    deps.controller.resolveIncident
  );

  return router;
}
