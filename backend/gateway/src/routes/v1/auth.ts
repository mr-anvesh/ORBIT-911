import { Router, type RequestHandler } from 'express';
import { requireRole } from '@orbit/auth-middleware';
import { AdminLoginRequestSchema } from '@orbit/contracts';
import {
  IssueTrackingTokenBodySchema,
  TrackingIncidentParamSchema,
  type AuthController,
} from '../../controllers/auth-controller.js';
import { validateBody, validateParams } from '../../middleware/validate.js';

export interface AuthRoutesDeps {
  readonly controller: AuthController;
  readonly requireCookieAuth: RequestHandler;
}

/**
 * Mounts `/v1/auth` HTTP endpoints.
 */
export function createAuthRoutes(deps: AuthRoutesDeps): Router {
  const router = Router();

  router.get('/.well-known/jwks.json', deps.controller.getJwks);
  router.post('/admin/login', validateBody(AdminLoginRequestSchema), deps.controller.loginAdmin);
  router.post('/admin/refresh', deps.controller.refreshSession);
  router.post('/admin/logout', deps.controller.logout);
  router.get('/admin/session', deps.requireCookieAuth, deps.controller.getSession);
  router.post(
    '/tracking/:incidentId',
    deps.requireCookieAuth,
    requireRole('admin', 'dispatcher', 'supervisor'),
    validateParams(TrackingIncidentParamSchema),
    validateBody(IssueTrackingTokenBodySchema),
    deps.controller.issueTrackingToken
  );

  return router;
}
