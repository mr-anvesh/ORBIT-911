import { createHash } from 'node:crypto';
import type { JwksFetcher } from '@orbit/auth-middleware';
import {
  AdminSessionSchema,
  parseTrackingToken,
  type AdminJwtClaims,
  type AdminLoginRequest,
  type AdminSession,
  type ApproveIncidentRequest,
  type ComputeRouteEtaRequest,
  type IncidentId,
  type IngestLocationRequest,
  type ListIncidentsQuery,
  type NearbyPlacesRequest,
  type RejectIncidentRequest,
  type ResolveIncidentRequest,
  type SetResponderDutyRequest,
  type TrackingTokenResponse,
  type TriggerDispatchRequest,
  type UnitId,
  type VapiWebhookBody,
} from '@orbit/contracts';
import type { authV1, dispatchV1, incidentV1, intakeV1, locationV1 } from '@orbit/proto';
import { checkRedisHealth, type RedisCommandClient } from '@orbit/redis';
import { GatewayHttpError } from '../models/grpc-error-mapper.js';
import type { GatewayGrpcClients, GrpcCallContext, NearbyPlacesResponse } from './grpc-clients.js';

export interface CreateCallSessionInput {
  readonly jurisdictionId?: string;
  readonly callerPhone?: string;
  readonly callerLocation?: {
    readonly lat: number;
    readonly lng: number;
    readonly address?: string;
  };
  readonly clientIp: string;
}

export interface AuthTokenBundle {
  readonly user: AdminSession;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly accessMaxAgeMs: number;
  readonly refreshMaxAgeMs: number;
  readonly expiresAt: string;
}

export interface ReadinessStatus {
  readonly ok: boolean;
  readonly checks: {
    readonly authGrpc: 'ok' | 'unhealthy';
    readonly redis: 'ok' | 'unhealthy' | 'disabled';
  };
}

function requireServiceClient<T>(client: T | undefined, serviceName: string): T {
  if (client === undefined) {
    throw new GatewayHttpError({
      httpStatus: 501,
      code: 'NOT_IMPLEMENTED',
      message: `${serviceName} is not connected in this deployment phase`,
    });
  }
  return client;
}

function mapAuthSessionResult(
  response: authV1.LoginAdminResponse | authV1.RefreshSessionResponse
): AuthTokenBundle {
  if (response.user === undefined) {
    throw new GatewayHttpError({
      httpStatus: 502,
      code: 'INTERNAL_ERROR',
      message: 'AuthService returned an incomplete session payload',
    });
  }

  const parsedUser = AdminSessionSchema.safeParse({
    userId: response.user.id,
    email: response.user.email,
    role: response.user.role,
    jurisdictionId: response.user.jurisdictionId,
  });

  if (!parsedUser.success) {
    throw new GatewayHttpError({
      httpStatus: 502,
      code: 'INTERNAL_ERROR',
      message: 'AuthService returned invalid user session claims',
    });
  }

  const expiresInSeconds = response.expiresInSeconds > 0 ? response.expiresInSeconds : 900;
  const refreshExpiresInSeconds =
    response.refreshExpiresInSeconds > 0 ? response.refreshExpiresInSeconds : 7 * 24 * 60 * 60;
  const accessMaxAgeMs = expiresInSeconds * 1000;

  return {
    user: parsedUser.data,
    accessToken: response.accessToken,
    refreshToken: response.refreshToken,
    accessMaxAgeMs,
    refreshMaxAgeMs: refreshExpiresInSeconds * 1000,
    expiresAt: new Date(Date.now() + accessMaxAgeMs).toISOString(),
  };
}

function extractVapiFields(
  body: VapiWebhookBody,
  rawBody: string,
  fallbackCorrelationId: string
): intakeV1.IngestWebhookRequest {
  if ('message' in body) {
    const call = body.message.call;
    const metadataCorrelation =
      typeof call?.metadata?.['correlationId'] === 'string'
        ? call.metadata['correlationId']
        : undefined;
    const correlationId = body.correlationId ?? metadataCorrelation ?? fallbackCorrelationId;
    const callId = call?.id ?? '';
    const eventType = body.message.type;
    const providerEventId = createHash('sha256')
      .update(`${eventType}:${callId}:${rawBody}`)
      .digest('hex');

    return {
      provider: 'vapi',
      providerEventId,
      providerCallId: callId,
      correlationId,
      eventType,
      jurisdictionId: '',
      callerPhone: call?.customer?.number ?? '',
      transcript: body.message.artifact?.transcript ?? body.message.transcript ?? '',
      rawPayloadJson: rawBody,
      receivedAt: new Date().toISOString(),
    };
  }

  const callId = body.call?.id ?? body.callId ?? '';
  const metadataCorrelation =
    typeof body.call?.metadata?.['correlationId'] === 'string'
      ? body.call.metadata['correlationId']
      : undefined;
  const correlationId = body.correlationId ?? metadataCorrelation ?? fallbackCorrelationId;
  const providerEventId = createHash('sha256')
    .update(`${body.type}:${callId}:${rawBody}`)
    .digest('hex');

  return {
    provider: 'vapi',
    providerEventId,
    providerCallId: callId,
    correlationId,
    eventType: body.type,
    jurisdictionId: '',
    callerPhone: body.call?.customer?.number ?? body.customer?.number ?? '',
    transcript: body.artifact?.transcript ?? body.transcript ?? '',
    rawPayloadJson: rawBody,
    receivedAt: new Date().toISOString(),
  };
}

export interface GatewayServiceOptions {
  readonly clients: GatewayGrpcClients;
  readonly redis?: Pick<RedisCommandClient, 'ping'>;
}

/**
 * Pure gateway application service orchestrating gRPC microservice calls and health probes
 * with zero coupling to Express `req`/`res` or `process.env`.
 */
export class GatewayService {
  private readonly clients: GatewayGrpcClients;
  private readonly redis?: Pick<RedisCommandClient, 'ping'>;

  public constructor(options: GatewayServiceOptions) {
    this.clients = options.clients;
    this.redis = options.redis;
  }

  public async checkReadiness(ctx: GrpcCallContext): Promise<ReadinessStatus> {
    let authHealthy = true;
    if (this.clients.checkHealth !== undefined) {
      authHealthy = await this.clients.checkHealth(ctx);
    }

    let redisStatus: 'ok' | 'unhealthy' | 'disabled' = 'disabled';
    let redisHealthy = true;
    if (this.redis !== undefined) {
      const redisHealth = await checkRedisHealth(this.redis);
      redisHealthy = redisHealth.ok;
      redisStatus = redisHealth.ok ? 'ok' : 'unhealthy';
    }

    return {
      ok: authHealthy && redisHealthy,
      checks: {
        authGrpc: authHealthy ? 'ok' : 'unhealthy',
        redis: redisStatus,
      },
    };
  }

  public async getJwks(ctx: GrpcCallContext): Promise<Awaited<ReturnType<JwksFetcher>>> {
    const response = await this.clients.auth.getJwks({}, ctx);
    return {
      keys: response.keys.map((key) => ({
        kty: key.kty,
        use: key.use,
        kid: key.kid,
        alg: key.alg,
        n: key.n,
        e: key.e,
      })),
    };
  }

  public async loginAdmin(
    input: AdminLoginRequest & { readonly userAgent: string; readonly ipAddress: string },
    ctx: GrpcCallContext
  ): Promise<AuthTokenBundle> {
    const response = await this.clients.auth.loginAdmin(
      {
        email: input.email,
        password: input.password,
        userAgent: input.userAgent,
        ipAddress: input.ipAddress,
      },
      ctx
    );
    return mapAuthSessionResult(response);
  }

  public async refreshSession(
    input: {
      readonly refreshToken: string;
      readonly userAgent: string;
      readonly ipAddress: string;
    },
    ctx: GrpcCallContext
  ): Promise<AuthTokenBundle> {
    const response = await this.clients.auth.refreshSession(
      {
        refreshToken: input.refreshToken,
        userAgent: input.userAgent,
        ipAddress: input.ipAddress,
      },
      ctx
    );
    return mapAuthSessionResult(response);
  }

  public async logout(
    input: { readonly refreshToken: string; readonly userId: string },
    ctx: GrpcCallContext
  ): Promise<authV1.LogoutResponse> {
    return this.clients.auth.logout(
      {
        refreshToken: input.refreshToken,
        userId: input.userId,
      },
      ctx
    );
  }

  public async issueTrackingToken(
    input: {
      readonly incidentId: IncidentId;
      readonly caller: AdminJwtClaims;
      readonly ttlSeconds: number;
    },
    ctx: GrpcCallContext
  ): Promise<TrackingTokenResponse> {
    const response = await this.clients.auth.issueTrackingToken(
      {
        incidentId: input.incidentId,
        jurisdictionId: input.caller.jurisdictionId,
        ttlSeconds: input.ttlSeconds,
      },
      { ...ctx, caller: input.caller }
    );

    return {
      trackingToken: parseTrackingToken(response.trackingToken),
      incidentId: input.incidentId,
      expiresAt: new Date(response.expiresAtUnixMs).toISOString(),
    };
  }

  public async createCallSession(
    input: CreateCallSessionInput,
    ctx: GrpcCallContext
  ): Promise<intakeV1.CreateCallSessionResponse> {
    const intake = requireServiceClient(this.clients.intake, 'IntakeService');
    return intake.createCallSession(
      {
        jurisdictionId: input.jurisdictionId ?? '',
        callerPhone: input.callerPhone ?? '',
        ...(input.callerLocation !== undefined
          ? {
              callerLocation: {
                lat: input.callerLocation.lat,
                lng: input.callerLocation.lng,
                address: input.callerLocation.address ?? '',
              },
            }
          : {}),
        clientIp: input.clientIp,
      },
      ctx
    );
  }

  public async ingestVapiWebhook(
    body: VapiWebhookBody,
    rawBody: string,
    ctx: GrpcCallContext
  ): Promise<intakeV1.IngestWebhookResponse> {
    const intake = requireServiceClient(this.clients.intake, 'IntakeService');
    const rpcReq = extractVapiFields(body, rawBody, ctx.correlationId);
    return intake.ingestWebhook(rpcReq, ctx);
  }

  public async listIncidents(
    query: ListIncidentsQuery,
    caller: AdminJwtClaims,
    ctx: GrpcCallContext
  ): Promise<incidentV1.ListIncidentsResponse> {
    const incident = requireServiceClient(this.clients.incident, 'IncidentService');
    return incident.listIncidents(
      {
        jurisdictionId: query.jurisdictionId ?? caller.jurisdictionId,
        statuses: query.status !== undefined ? [query.status] : [],
        limit: query.limit,
        cursor: query.cursor ?? '',
      },
      { ...ctx, caller }
    );
  }

  public async getIncident(
    incidentId: IncidentId,
    caller: AdminJwtClaims,
    ctx: GrpcCallContext
  ): Promise<incidentV1.GetIncidentResponse> {
    const incident = requireServiceClient(this.clients.incident, 'IncidentService');
    return incident.getIncident(
      {
        incidentId,
        jurisdictionId: caller.jurisdictionId,
      },
      { ...ctx, caller }
    );
  }

  public async approveIncident(
    incidentId: IncidentId,
    body: ApproveIncidentRequest,
    caller: AdminJwtClaims,
    ctx: GrpcCallContext
  ): Promise<incidentV1.ApproveIncidentResponse> {
    const incident = requireServiceClient(this.clients.incident, 'IncidentService');
    return incident.approveIncident(
      {
        incidentId,
        jurisdictionId: caller.jurisdictionId,
        expectedVersion: body.expectedVersion,
        notes: body.notes ?? '',
        dispatchServices: body.dispatchServices ?? [],
        actorId: caller.sub,
      },
      { ...ctx, caller }
    );
  }

  public async rejectIncident(
    incidentId: IncidentId,
    body: RejectIncidentRequest,
    caller: AdminJwtClaims,
    ctx: GrpcCallContext
  ): Promise<incidentV1.RejectIncidentResponse> {
    const incident = requireServiceClient(this.clients.incident, 'IncidentService');
    return incident.rejectIncident(
      {
        incidentId,
        jurisdictionId: caller.jurisdictionId,
        expectedVersion: body.expectedVersion,
        reason: body.reason,
        actorId: caller.sub,
      },
      { ...ctx, caller }
    );
  }

  public async resolveIncident(
    incidentId: IncidentId,
    body: ResolveIncidentRequest,
    caller: AdminJwtClaims,
    ctx: GrpcCallContext
  ): Promise<incidentV1.ResolveIncidentResponse> {
    const incident = requireServiceClient(this.clients.incident, 'IncidentService');
    return incident.resolveIncident(
      {
        incidentId,
        jurisdictionId: caller.jurisdictionId,
        expectedVersion: body.expectedVersion,
        resolutionNotes: body.notes ?? '',
        actorId: caller.sub,
      },
      { ...ctx, caller }
    );
  }

  public async triggerDispatch(
    incidentId: IncidentId,
    body: TriggerDispatchRequest,
    caller: AdminJwtClaims,
    ctx: GrpcCallContext
  ): Promise<dispatchV1.TriggerDispatchResponse> {
    const dispatch = requireServiceClient(this.clients.dispatch, 'DispatchService');
    return dispatch.triggerDispatch(
      {
        incidentId,
        services: body.services ?? [],
        expectedIncidentVersion: body.expectedIncidentVersion,
        idempotencyKey: body.idempotencyKey,
        jurisdictionId: caller.jurisdictionId,
      },
      { ...ctx, caller }
    );
  }

  public async ingestLocation(
    body: IngestLocationRequest,
    caller: AdminJwtClaims,
    unitId: UnitId,
    ctx: GrpcCallContext
  ): Promise<locationV1.IngestLocationResponse> {
    const location = requireServiceClient(this.clients.location, 'LocationService');
    return location.ingestLocation(
      {
        responderId: caller.sub,
        unitId,
        jurisdictionId: caller.jurisdictionId,
        serviceType: '',
        lat: body.lat,
        lng: body.lng,
        accuracyMeters: body.accuracy ?? 0,
        headingDegrees: body.heading ?? 0,
        observedAt: body.observedAt,
        seq: body.seq,
      },
      { ...ctx, caller, unitId }
    );
  }

  public async setResponderDuty(
    body: SetResponderDutyRequest,
    caller: AdminJwtClaims,
    ctx: GrpcCallContext
  ): Promise<locationV1.SetResponderDutyResponse> {
    const location = requireServiceClient(this.clients.location, 'LocationService');
    return location.setResponderDuty(
      {
        responderId: caller.sub,
        unitId: body.unitId,
        jurisdictionId: caller.jurisdictionId,
        serviceType: body.serviceType,
        phoneNumber: body.phoneNumber ?? '',
        status: body.status,
      },
      { ...ctx, caller, unitId: body.unitId }
    );
  }

  public async computeRouteEta(
    body: ComputeRouteEtaRequest,
    caller: AdminJwtClaims,
    ctx: GrpcCallContext
  ): Promise<locationV1.ComputeRouteEtaResponse> {
    const location = requireServiceClient(this.clients.location, 'LocationService');
    return location.computeRouteEta(
      {
        incidentId: body.incidentId ?? '',
        unitId: body.unitId ?? '',
        originLat: body.origin.lat,
        originLng: body.origin.lng,
        destinationLat: body.destination.lat,
        destinationLng: body.destination.lng,
        includePolyline: true,
      },
      { ...ctx, caller }
    );
  }

  public async nearbyPlaces(
    body: NearbyPlacesRequest,
    caller: AdminJwtClaims,
    ctx: GrpcCallContext
  ): Promise<NearbyPlacesResponse> {
    const location = requireServiceClient(this.clients.location, 'LocationService');
    if (location.nearbyPlaces === undefined) {
      throw new GatewayHttpError({
        httpStatus: 501,
        code: 'NOT_IMPLEMENTED',
        message: 'LocationService.NearbyPlaces is not connected in this deployment phase',
      });
    }
    return location.nearbyPlaces(body, { ...ctx, caller });
  }
}
