import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { requireRole } from '@orbit/auth-middleware';
import { TriggerDispatchRequestSchema } from '@orbit/contracts';
import {
  AcknowledgeAssignmentBodySchema,
  AssignmentIdParamSchema,
  IncidentIdParamSchema,
  type DomainController,
} from '../../controllers/domain-controller.js';
import { validateBody, validateParams } from '../../middleware/validate.js';

export interface DispatchRoutesDeps {
  readonly controller: DomainController;
  readonly requireCookieAuth: RequestHandler;
}

function attachHeaderIdempotencyKey(req: Request, _res: Response, next: NextFunction): void {
  const headerKey = req.get('idempotency-key')?.trim();
  if (
    headerKey !== undefined &&
    headerKey.length > 0 &&
    typeof req.body === 'object' &&
    req.body !== null &&
    !Array.isArray(req.body) &&
    !('idempotencyKey' in req.body)
  ) {
    req.body = { ...req.body, idempotencyKey: headerKey };
  }
  next();
}

/**
 * Mounts `/v1/dispatch` HTTP endpoints (e.g. assignment acknowledgement).
 */
export function createDispatchAssignmentRoutes(deps: DispatchRoutesDeps): Router {
  const router = Router();

  router.post(
    '/assignments/:assignmentId/ack',
    deps.requireCookieAuth,
    requireRole('responder', 'admin', 'supervisor'),
    validateParams(AssignmentIdParamSchema),
    validateBody(AcknowledgeAssignmentBodySchema),
    deps.controller.acknowledgeAssignment
  );

  return router;
}

/**
 * Mounts `/v1/incidents/:id/dispatch` HTTP endpoints.
 */
export function createDispatchRoutes(deps: DispatchRoutesDeps): Router {
  const router = Router();

  router.post(
    '/:id/dispatch',
    deps.requireCookieAuth,
    requireRole('admin', 'dispatcher', 'supervisor'),
    validateParams(IncidentIdParamSchema),
    attachHeaderIdempotencyKey,
    validateBody(TriggerDispatchRequestSchema),
    deps.controller.triggerDispatch
  );

  return router;
}
