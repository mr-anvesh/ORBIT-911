import { Router } from 'express';
import { IngestLocationRequestSchema, SetResponderDutyRequestSchema } from '@orbit/contracts';
import {
  AcknowledgeAssignmentBodySchema,
  AssignmentIdParamSchema,
  type DomainController,
} from '../../controllers/domain-controller.js';
import { validateBody, validateParams } from '../../middleware/validate.js';

export interface ResponderRoutesDeps {
  readonly controller: DomainController;
}

/**
 * Mounts `/v1/responders` HTTP endpoints without requiring an auth cookie.
 */
export function createResponderRoutes(deps: ResponderRoutesDeps): Router {
  const router = Router();

  router.post(
    '/me/location',
    validateBody(IngestLocationRequestSchema),
    deps.controller.ingestLocation
  );

  router.post(
    '/me/duty',
    validateBody(SetResponderDutyRequestSchema),
    deps.controller.setResponderDuty
  );

  router.get('/me/assignment', deps.controller.getActiveAssignment);

  router.post(
    '/me/assignments/:assignmentId/ack',
    validateParams(AssignmentIdParamSchema),
    validateBody(AcknowledgeAssignmentBodySchema),
    deps.controller.acknowledgeAssignment
  );

  return router;
}
