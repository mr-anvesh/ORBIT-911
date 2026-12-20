import { Router, type RequestHandler } from 'express';
import type { AuthController } from '../../controllers/auth-controller.js';
import type { DomainController } from '../../controllers/domain-controller.js';
import { createAuthRoutes } from './auth.js';
import { createDispatchAssignmentRoutes, createDispatchRoutes } from './dispatch.js';
import { createIncidentRoutes } from './incidents.js';
import { createIntakeRoutes } from './intake.js';
import { createMapsRoutes } from './maps.js';
import { createResponderRoutes } from './responders.js';
import { createTrackingRoutes } from './tracking.js';

export interface V1RoutesDeps {
  readonly authController: AuthController;
  readonly domainController: DomainController;
  readonly requireCookieAuth: RequestHandler;
}

/**
 * Composes all versioned `/v1` Gateway routers.
 */
export function createV1Router(deps: V1RoutesDeps): Router {
  const router = Router();

  router.use(
    '/auth',
    createAuthRoutes({
      controller: deps.authController,
      requireCookieAuth: deps.requireCookieAuth,
    })
  );
  router.use('/intake', createIntakeRoutes(deps.domainController));
  router.use(
    '/incidents',
    createIncidentRoutes({
      controller: deps.domainController,
      requireCookieAuth: deps.requireCookieAuth,
    })
  );
  router.use(
    '/incidents',
    createDispatchRoutes({
      controller: deps.domainController,
      requireCookieAuth: deps.requireCookieAuth,
    })
  );
  router.use(
    '/dispatch',
    createDispatchAssignmentRoutes({
      controller: deps.domainController,
      requireCookieAuth: deps.requireCookieAuth,
    })
  );
  router.use(
    '/responders',
    createResponderRoutes({
      controller: deps.domainController,
      requireCookieAuth: deps.requireCookieAuth,
    })
  );
  router.use(
    '/maps',
    createMapsRoutes({
      controller: deps.domainController,
      requireCookieAuth: deps.requireCookieAuth,
    })
  );
  router.use('/tracking', createTrackingRoutes(deps.domainController));

  return router;
}
