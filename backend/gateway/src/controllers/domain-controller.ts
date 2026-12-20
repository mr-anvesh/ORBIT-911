import { timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import { requireRequestAuth, type JwksVerifier } from '@orbit/auth-middleware';
import {
  ApproveIncidentRequestSchema,
  AssignmentIdSchema,
  CallerLocationSchema,
  ComputeRouteEtaRequestSchema,
  CorrelationIdSchema,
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
  UnitIdSchema,
  VapiWebhookBodySchema,
  parseAssignmentId,
  parseIdempotencyKey,
  parseIncidentId,
  parseUnitId,
  type AdminJwtClaims,
  type IdempotencyKey,
} from '@orbit/contracts';
import { GrpcStatus } from '@orbit/proto';
import { isGrpcServiceError } from '../models/grpc-error-mapper.js';
import type { GatewayConfig } from '../config/index.js';
import { getValidatedBody, getValidatedParams, getValidatedQuery } from '../middleware/validate.js';
import type { GatewayService } from '../services/gateway-service.js';
import { ADMIN_JWT_COOKIE_NAME } from '../utils/cookies.js';
import { buildGrpcContextFromRequest } from './context.js';

export const IncidentIdParamSchema = z.object({
  id: IncidentIdSchema,
});

export const AssignmentIdParamSchema = z.object({
  assignmentId: AssignmentIdSchema,
});

export const AcknowledgeAssignmentBodySchema = z
  .object({
    unitId: UnitIdSchema.optional(),
    status: z.enum(['acknowledged', 'en_route', 'completed', 'cancelled']).optional(),
    accepted: z.boolean().optional(),
    acknowledgedAt: z.iso.datetime().optional(),
    notes: z.string().max(1000).optional(),
  })
  .default({});

export const TrackingTicketParamSchema = z.object({
  ticketId: IncidentIdSchema,
});

export const TrackingQuerySchema = z.object({
  token: z.string().trim().min(1).optional(),
});

export const CreateCallSessionBodySchema = z
  .object({
    jurisdictionId: JurisdictionIdSchema.optional(),
    callerPhone: E164PhoneNumberSchema.optional(),
    callerLocation: CallerLocationSchema.optional(),
  })
  .default({});

export const SubmitManualIntakeBodySchema = z.object({
  transcript: z.string().trim().min(1),
  callerPhone: E164PhoneNumberSchema.optional(),
  callerLocation: CallerLocationSchema.optional(),
  correlationId: CorrelationIdSchema.optional(),
  jurisdictionId: JurisdictionIdSchema.optional(),
});

export interface DomainController {
  readonly createCallSession: RequestHandler;
  readonly submitManualIntake: RequestHandler;
  readonly ingestVapiWebhook: RequestHandler;
  readonly listIncidents: RequestHandler;
  readonly getIncident: RequestHandler;
  readonly approveIncident: RequestHandler;
  readonly rejectIncident: RequestHandler;
  readonly resolveIncident: RequestHandler;
  readonly triggerDispatch: RequestHandler;
  readonly acknowledgeAssignment: RequestHandler;
  readonly ingestLocation: RequestHandler;
  readonly setResponderDuty: RequestHandler;
  readonly getActiveAssignment: RequestHandler;
  readonly getTrackingSnapshot: RequestHandler;
  readonly computeRouteEta: RequestHandler;
  readonly nearbyPlaces: RequestHandler;
}

function extractTrackingToken(req: Request, queryToken: string | undefined): string | undefined {
  if (queryToken !== undefined && queryToken.length > 0) {
    return queryToken;
  }
  const headerToken = req.get('x-tracking-token')?.trim();
  if (headerToken !== undefined && headerToken.length > 0) {
    return headerToken;
  }
  const authHeader = req.get('authorization');
  if (authHeader !== undefined) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    const bearer = match?.[1]?.trim();
    if (bearer !== undefined && bearer.length > 0) {
      return bearer;
    }
  }
  return undefined;
}

function extractAdminCookieToken(req: Request): string | undefined {
  const parsedCookies: unknown = req.cookies;
  if (typeof parsedCookies === 'object' && parsedCookies !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(parsedCookies, ADMIN_JWT_COOKIE_NAME);
    if (typeof descriptor?.value === 'string' && descriptor.value.trim().length > 0) {
      return descriptor.value.trim();
    }
  }
  return undefined;
}

async function resolveOptionalResponderCaller(
  req: Request,
  jwksVerifier: Pick<JwksVerifier, 'verifyAdminJwt'>
): Promise<AdminJwtClaims | undefined> {
  const cookieToken = extractAdminCookieToken(req);
  if (cookieToken === undefined) {
    return undefined;
  }
  try {
    const verified = await jwksVerifier.verifyAdminJwt(cookieToken);
    if (
      verified.role === 'responder' ||
      verified.role === 'admin' ||
      verified.role === 'supervisor'
    ) {
      return verified;
    }
  } catch {
    // Responder endpoints do not require a cookie; ignore expired/invalid cookies.
  }
  return undefined;
}

function verifyWebhookSecret(
  req: Request,
  expectedSecret: string | undefined,
  nodeEnv: GatewayConfig['nodeEnv']
): void {
  if (expectedSecret === undefined) {
    if (nodeEnv === 'production') {
      throw new DomainError({
        code: 'UNAUTHORIZED',
        message: 'Webhook secret is not configured in production',
      });
    }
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
  config: GatewayConfig,
  jwksVerifier: Pick<JwksVerifier, 'verifyAdminJwt'>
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

    async submitManualIntake(req: Request, res: Response): Promise<void> {
      const body = getValidatedBody(req, SubmitManualIntakeBodySchema);
      const response = await gatewayService.submitManualIntake(
        body,
        buildGrpcContextFromRequest(req)
      );
      res.status(202).json(response);
    },

    async ingestVapiWebhook(req: Request, res: Response): Promise<void> {
      verifyWebhookSecret(req, config.vapiWebhookSecret, config.nodeEnv);
      const body = getValidatedBody(req, VapiWebhookBodySchema);
      const rawBody = JSON.stringify(req.body);
      const response = await gatewayService.ingestVapiWebhook(
        body,
        rawBody,
        buildGrpcContextFromRequest(req)
      );
      if ('ignored' in response && response.ignored) {
        res.status(200).json(response);
        return;
      }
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

    async acknowledgeAssignment(req: Request, res: Response): Promise<void> {
      const caller = await resolveOptionalResponderCaller(req, jwksVerifier);
      const params = getValidatedParams(req, AssignmentIdParamSchema);
      const body = getValidatedBody(req, AcknowledgeAssignmentBodySchema);
      const headerUnitId = req.get('x-unit-id')?.trim();
      const unitId =
        body.unitId ??
        (headerUnitId !== undefined && headerUnitId.length > 0
          ? parseUnitId(headerUnitId)
          : caller !== undefined
            ? (caller.unitId ?? parseUnitId(caller.sub))
            : (() => {
                throw new DomainError({
                  code: 'VALIDATION_ERROR',
                  message: 'unitId or x-unit-id header is required when unauthenticated',
                });
              })());
      const status = body.status ?? (body.accepted === false ? 'cancelled' : 'acknowledged');
      const acknowledgedAt = body.acknowledgedAt ?? new Date().toISOString();

      const response = await gatewayService.acknowledgeAssignment(
        {
          assignmentId: parseAssignmentId(params.assignmentId),
          unitId,
          status,
          acknowledgedAt,
        },
        caller,
        buildGrpcContextFromRequest(req)
      );
      res.status(200).json(response);
    },

    async ingestLocation(req: Request, res: Response): Promise<void> {
      const caller = await resolveOptionalResponderCaller(req, jwksVerifier);
      const body = getValidatedBody(req, IngestLocationRequestSchema);
      const headerUnitId = req.get('x-unit-id')?.trim();
      const unitId =
        headerUnitId !== undefined && headerUnitId.length > 0
          ? parseUnitId(headerUnitId)
          : caller !== undefined
            ? (caller.unitId ?? parseUnitId(caller.sub))
            : (() => {
                throw new DomainError({
                  code: 'VALIDATION_ERROR',
                  message: 'x-unit-id header is required when unauthenticated',
                });
              })();

      const response = await gatewayService.ingestLocation(
        body,
        caller,
        unitId,
        buildGrpcContextFromRequest(req)
      );
      res.status(202).json(response);
    },

    async setResponderDuty(req: Request, res: Response): Promise<void> {
      const body = getValidatedBody(req, SetResponderDutyRequestSchema);
      const caller = await resolveOptionalResponderCaller(req, jwksVerifier);
      try {
        const response = await gatewayService.setResponderDuty(
          body,
          caller,
          buildGrpcContextFromRequest(req)
        );
        res.status(200).json({ ...response, standalone: caller === undefined });
      } catch (error) {
        if (
          config.nodeEnv !== 'production' &&
          body.status === 'on-duty' &&
          (caller?.role === 'admin' || caller?.role === 'supervisor') &&
          caller.jurisdictionId === config.defaultJurisdictionId &&
          isGrpcServiceError(error) &&
          (error.code === GrpcStatus.ALREADY_EXISTS ||
            error.code === GrpcStatus.PERMISSION_DENIED)
        ) {
          throw new DomainError({
            code: error.code === GrpcStatus.ALREADY_EXISTS ? 'CONFLICT' : 'FORBIDDEN',
            message: error.details,
            details: { useStandaloneResponder: true },
          });
        }
        throw error;
      }
    },

    async getActiveAssignment(req: Request, res: Response): Promise<void> {
      const caller = await resolveOptionalResponderCaller(req, jwksVerifier);
      const rawUnitId = req.get('x-unit-id')?.trim();
      const headerUnitId = rawUnitId !== undefined && rawUnitId.length > 0 ? rawUnitId : undefined;
      const response = await gatewayService.getActiveAssignment(
        caller,
        headerUnitId,
        buildGrpcContextFromRequest(req)
      );
      res.status(200).json(response);
    },

    async getTrackingSnapshot(req: Request, res: Response): Promise<void> {
      const params = getValidatedParams(req, TrackingTicketParamSchema);
      const query = getValidatedQuery(req, TrackingQuerySchema);
      const incidentId = parseIncidentId(params.ticketId);
      const trackingToken = extractTrackingToken(req, query.token);
      const ctx = buildGrpcContextFromRequest(req);

      if (trackingToken !== undefined) {
        const snapshot = await gatewayService.getTrackingSnapshot(
          incidentId,
          { kind: 'trackingToken', token: trackingToken },
          ctx
        );
        res.status(200).json(snapshot);
        return;
      }

      const cookieToken = extractAdminCookieToken(req);
      if (cookieToken === undefined) {
        throw new DomainError({
          code: 'UNAUTHORIZED',
          message: 'Missing tracking token or authentication cookie',
        });
      }

      const caller = await jwksVerifier.verifyAdminJwt(cookieToken);
      const snapshot = await gatewayService.getTrackingSnapshot(
        incidentId,
        { kind: 'caller', caller },
        ctx
      );
      res.status(200).json(snapshot);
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
