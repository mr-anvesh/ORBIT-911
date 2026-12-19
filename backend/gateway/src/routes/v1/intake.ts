import { Router } from 'express';
import { VapiWebhookBodySchema } from '@orbit/contracts';
import {
  CreateCallSessionBodySchema,
  SubmitManualIntakeBodySchema,
  type DomainController,
} from '../../controllers/domain-controller.js';
import { validateBody } from '../../middleware/validate.js';

/**
 * Mounts `/v1/intake` HTTP endpoints.
 */
export function createIntakeRoutes(controller: DomainController): Router {
  const router = Router();

  router.post('/sessions', validateBody(CreateCallSessionBodySchema), controller.createCallSession);
  router.post('/manual', validateBody(SubmitManualIntakeBodySchema), controller.submitManualIntake);
  router.post('/webhooks/vapi', validateBody(VapiWebhookBodySchema), controller.ingestVapiWebhook);

  return router;
}
