import { Router, type RequestHandler } from 'express';
import { ComputeRouteEtaRequestSchema, NearbyPlacesRequestSchema } from '@orbit/contracts';
import type { DomainController } from '../../controllers/domain-controller.js';
import { validateBody } from '../../middleware/validate.js';

export interface MapsRoutesDeps {
  readonly controller: DomainController;
  readonly requireCookieAuth: RequestHandler;
}

/**
 * Mounts `/v1/maps` HTTP endpoints.
 */
export function createMapsRoutes(deps: MapsRoutesDeps): Router {
  const router = Router();

  router.post(
    '/eta',
    deps.requireCookieAuth,
    validateBody(ComputeRouteEtaRequestSchema),
    deps.controller.computeRouteEta
  );

  router.post(
    '/nearby',
    deps.requireCookieAuth,
    validateBody(NearbyPlacesRequestSchema),
    deps.controller.nearbyPlaces
  );

  return router;
}
