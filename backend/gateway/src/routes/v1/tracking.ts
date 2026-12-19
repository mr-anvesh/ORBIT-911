import { Router } from 'express';
import {
  TrackingQuerySchema,
  TrackingTicketParamSchema,
  type DomainController,
} from '../../controllers/domain-controller.js';
import { validateParams, validateQuery } from '../../middleware/validate.js';

/**
 * Mounts `/v1/tracking` HTTP endpoints.
 */
export function createTrackingRoutes(controller: DomainController): Router {
  const router = Router();

  router.get(
    '/:ticketId',
    validateParams(TrackingTicketParamSchema),
    validateQuery(TrackingQuerySchema),
    controller.getTrackingSnapshot
  );

  return router;
}
