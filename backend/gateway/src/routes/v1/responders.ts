import { Router, type RequestHandler } from 'express';
import { requireRole } from '@orbit/auth-middleware';
import { IngestLocationRequestSchema, SetResponderDutyRequestSchema } from '@orbit/contracts';
import type { DomainController } from '../../controllers/domain-controller.js';
import { validateBody } from '../../middleware/validate.js';

export interface ResponderRoutesDeps {
  readonly controller: DomainController;
  readonly requireCookieAuth: RequestHandler;
}

/**
 * Mounts `/v1/responders` HTTP endpoints.
 */
export function createResponderRoutes(deps: ResponderRoutesDeps): Router {
  const router = Router();
  const requireResponder = requireRole('responder', 'admin', 'supervisor');

  router.post(
    '/me/location',
    deps.requireCookieAuth,
    requireResponder,
    validateBody(IngestLocationRequestSchema),
    deps.controller.ingestLocation
  );

  router.post(
    '/me/duty',
    deps.requireCookieAuth,
    requireResponder,
    validateBody(SetResponderDutyRequestSchema),
    deps.controller.setResponderDuty
  );

  router.get(
    '/me/assignment',
    deps.requireCookieAuth,
    requireResponder,
    deps.controller.getActiveAssignment
  );

  return router;
}
