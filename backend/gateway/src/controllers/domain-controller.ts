import { timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import { requireRequestAuth } from '@orbit/auth-middleware';
import {
  ApproveIncidentRequestSchema,
  CallerLocationSchema,
  ComputeRouteEtaRequestSchema,
  DomainError,
  E164PhoneNumberSchema,
  IncidentIdSchema,
  IngestLocationRequestSchema,
  JurisdictionIdSchema,
  ListIncidentsQuerySchema,
  NearbyPlacesRequestSchema,
  RejectIncidentRequestSchema,
  ResolveIncidentRequestSchema,
  SetResponderDutyRequestSchema,
  TriggerDispatchRequestSchema,
  VapiWebhookBodySchema,
  parseIdempotencyKey,
  parseIncidentId,
  parseUnitId,
  type IdempotencyKey,
} from '@orbit/contracts';
import type { GatewayConfig } from '../config/index.js';
import { getValidatedBody, getValidatedParams, getValidatedQuery } from '../middleware/validate.js';
import type { GatewayService } from '../services/gateway-service.js';
import { buildGrpcContextFromRequest } from './context.js';

export const IncidentIdParamSchema = z.object({
  id: IncidentIdSchema,
});

export const CreateCallSessionBodySchema = z
  .object({
    jurisdictionId: JurisdictionIdSchema.optional(),
    callerPhone: E164PhoneNumberSchema.optional(),
    callerLocation: CallerLocationSchema.optional(),
  })
  .default({});

export interface DomainController {
  readonly createCallSession: RequestHandler;
  readonly ingestVapiWebhook: RequestHandler;
  readonly listIncidents: RequestHandler;
  readonly getIncident: RequestHandler;
  readonly approveIncident: RequestHandler;
  readonly rejectIncident: RequestHandler;
  readonly resolveIncident: RequestHandler;
  readonly triggerDispatch: RequestHandler;
  readonly ingestLocation: RequestHandler;
  readonly setResponderDuty: RequestHandler;
  readonly computeRouteEta: RequestHandler;
  readonly nearbyPlaces: RequestHandler;
}

function verifyWebhookSecret(req: Request, expectedSecret: string | undefined): void {
  if (expectedSecret === undefined) {
    return;
  }

  const provided = req.get('x-vapi-secret');
  if (provided === undefined || provided.length === 0) {
    throw new DomainError({
      code: 'UNAUTHORIZED',
      message: 'Missing webhook secret header',
    });
  }

  const expectedBuf = Buffer.from(expectedSecret, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
    throw new DomainError({
      code: 'UNAUTHORIZED',
      message: 'Invalid webhook secret',
    });
  }
}

function resolveDispatchIdempotencyKey(req: Request, bodyKey: IdempotencyKey): IdempotencyKey {
  const headerKey = req.get('idempotency-key')?.trim();
  if (headerKey === undefined || headerKey.length === 0) {
    return bodyKey;
  }
  const parsed = parseIdempotencyKey(headerKey);
  if (parsed !== bodyKey) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'Idempotency-Key header does not match request body idempotencyKey',
    });
  }
  return parsed;
}

/**
 * Creates thin HTTP handlers for intake, incidents, dispatch, responders, and maps v1 endpoints.
 */
export function createDomainController(
  gatewayService: GatewayService,
  config: GatewayConfig
): DomainController {
  return {
    async createCallSession(req: Request, res: Response): Promise<void> {
      const body = getValidatedBody(req, CreateCallSessionBodySchema);
      const response = await gatewayService.createCallSession(
        {
          ...(body.jurisdictionId !== undefined ? { jurisdictionId: body.jurisdictionId } : {}),
          ...(body.callerPhone !== undefined ? { callerPhone: body.callerPhone } : {}),
          ...(body.callerLocation !== undefined ? { callerLocation: body.callerLocation } : {}),
          clientIp: req.ip ?? req.socket.remoteAddress ?? '',
        },
        buildGrpcContextFromRequest(req)
      );

      res.status(201).json({
        correlationId: response.correlationId,
        trackingToken: response.trackingToken,
        expiresAt: new Date(response.expiresAtUnixMs).toISOString(),
      });
    },

    async ingestVapiWebhook(req: Request, res: Response): Promise<void> {
      verifyWebhookSecret(req, config.vapiWebhookSecret);
      const body = getValidatedBody(req, VapiWebhookBodySchema);
      const rawBody = JSON.stringify(req.body);
      const response = await gatewayService.ingestVapiWebhook(
        body,
        rawBody,
        buildGrpcContextFromRequest(req)
      );
      res.status(202).json(response);
    },

    async listIncidents(req: Request, res: Response): Promise<void> {
      const caller = requireRequestAuth(req);
      const query = getValidatedQuery(req, ListIncidentsQuerySchema);
      const response = await gatewayService.listIncidents(
        query,
        caller,
        buildGrpcContextFromRequest(req)
      );
      res.status(200).json(response);
    },

    async getIncident(req: Request, res: Response): Promise<void> {
      const caller = requireRequestAuth(req);
      const params = getValidatedParams(req, IncidentIdParamSchema);
      const incidentId = parseIncidentId(params.id);
      const response = await gatewayService.getIncident(
        incidentId,
        caller,
        buildGrpcContextFromRequest(req)
      );
      res.status(200).json(response);
    },

    async approveIncident(req: Request, res: Response): Promise<void> {
      const caller = requireRequestAuth(req);
      const params = getValidatedParams(req, IncidentIdParamSchema);
      const body = getValidatedBody(req, ApproveIncidentRequestSchema);
      const incidentId = parseIncidentId(params.id);
      const response = await gatewayService.approveIncident(
        incidentId,
        body,
        caller,
        buildGrpcContextFromRequest(req)
      );
      res.status(200).json(response);
    },

    async rejectIncident(req: Request, res: Response): Promise<void> {
      const caller = requireRequestAuth(req);
      const params = getValidatedParams(req, IncidentIdParamSchema);
      const body = getValidatedBody(req, RejectIncidentRequestSchema);
      const incidentId = parseIncidentId(params.id);
      const response = await gatewayService.rejectIncident(
        incidentId,
        body,
        caller,
        buildGrpcContextFromRequest(req)
      );
      res.status(200).json(response);
    },

    async resolveIncident(req: Request, res: Response): Promise<void> {
      const caller = requireRequestAuth(req);
      const params = getValidatedParams(req, IncidentIdParamSchema);
      const body = getValidatedBody(req, ResolveIncidentRequestSchema);
      const incidentId = parseIncidentId(params.id);
      const response = await gatewayService.resolveIncident(
        incidentId,
        body,
        caller,
        buildGrpcContextFromRequest(req)
      );
      res.status(200).json(response);
    },

    async triggerDispatch(req: Request, res: Response): Promise<void> {
      const caller = requireRequestAuth(req);
      const params = getValidatedParams(req, IncidentIdParamSchema);
      const body = getValidatedBody(req, TriggerDispatchRequestSchema);
      const idempotencyKey = resolveDispatchIdempotencyKey(req, body.idempotencyKey);
      const incidentId = parseIncidentId(params.id);
      const response = await gatewayService.triggerDispatch(
        incidentId,
        {
          ...body,
          idempotencyKey,
        },
        caller,
        buildGrpcContextFromRequest(req)
      );
      res.status(200).json(response);
    },

    async ingestLocation(req: Request, res: Response): Promise<void> {
      const caller = requireRequestAuth(req);
      const body = getValidatedBody(req, IngestLocationRequestSchema);
      const headerUnitId = req.get('x-unit-id')?.trim();
      const unitId =
        headerUnitId !== undefined && headerUnitId.length > 0
          ? parseUnitId(headerUnitId)
          : parseUnitId(caller.sub);

      const response = await gatewayService.ingestLocation(
        body,
        caller,
        unitId,
        buildGrpcContextFromRequest(req)
      );
      res.status(202).json(response);
    },

    async setResponderDuty(req: Request, res: Response): Promise<void> {
      const caller = requireRequestAuth(req);
      const body = getValidatedBody(req, SetResponderDutyRequestSchema);
      const response = await gatewayService.setResponderDuty(
        body,
        caller,
        buildGrpcContextFromRequest(req)
      );
      res.status(200).json(response);
    },

    async computeRouteEta(req: Request, res: Response): Promise<void> {
      const caller = requireRequestAuth(req);
      const body = getValidatedBody(req, ComputeRouteEtaRequestSchema);
      const response = await gatewayService.computeRouteEta(
        body,
        caller,
        buildGrpcContextFromRequest(req)
      );
      res.status(200).json(response);
    },

    async nearbyPlaces(req: Request, res: Response): Promise<void> {
      const caller = requireRequestAuth(req);
      const body = getValidatedBody(req, NearbyPlacesRequestSchema);
      const response = await gatewayService.nearbyPlaces(
        body,
        caller,
        buildGrpcContextFromRequest(req)
      );
      res.status(200).json(response);
    },
  };
}
