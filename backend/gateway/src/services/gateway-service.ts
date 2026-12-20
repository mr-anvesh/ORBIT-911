import { createHash, randomUUID } from 'node:crypto';
import { errors as joseErrors, jwtVerify } from 'jose';
import type { JwksFetcher } from '@orbit/auth-middleware';
import {
  AdminSessionSchema,
  DEFAULT_JWT_AUDIENCE,
  DEFAULT_JWT_ISSUER,
  DomainError,
  IncidentIdSchema,
  JurisdictionIdSchema,
  parseTrackingToken,
  parseUnitId,
  parseUserId,
  type AdminJwtClaims,
  type AdminLoginRequest,
  type AdminSession,
  type ApproveIncidentRequest,
  type AssignmentId,
  type CallerLocation,
  type ComputeRouteEtaRequest,
  type CorrelationId,
  type E164PhoneNumber,
  type IncidentId,
  type IngestLocationRequest,
  type JurisdictionId,
  type ListIncidentsQuery,
  type NearbyPlacesRequest,
  type RejectIncidentRequest,
  type ResolveIncidentRequest,
  type SetResponderDutyRequest,
  type TrackingTokenResponse,
  type TriggerDispatchRequest,
  type UnitId,
  type UserId,
  type VapiWebhookBody,
} from '@orbit/contracts';
import type { authV1, dispatchV1, incidentV1, intakeV1, locationV1 } from '@orbit/proto';
import { checkRedisHealth, type RedisCommandClient } from '@orbit/redis';
import { GatewayHttpError } from '../models/grpc-error-mapper.js';
import type {
  GatewayGrpcClients,
  GrpcCallContext,
  GrpcCallerClaims,
  NearbyPlacesResponse,
} from './grpc-clients.js';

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

export interface SubmitManualIntakeInput {
  readonly transcript: string;
  readonly callerPhone?: E164PhoneNumber;
  readonly callerLocation?: CallerLocation;
  readonly correlationId?: CorrelationId;
  readonly jurisdictionId?: JurisdictionId;
}

export interface ManualIntakeResult {
  readonly incidentId: string;
  readonly status: string;
  readonly trackingToken?: string;
  readonly deduplicated: boolean;
}

export interface ResponderAssignmentView {
  readonly assignmentId: string;
  readonly incidentId: string;
  readonly unitId: string;
  readonly serviceType: string;
  readonly status: string;
  readonly callerLocation: {
    readonly lat: number;
    readonly lng: number;
    readonly address?: string;
  } | null;
  readonly incidentSummary: string | null;
  readonly aiSeverity: string | null;
  readonly createdAt: string;
}

export interface ActiveAssignmentResult {
  readonly assignment: ResponderAssignmentView | null;
}

export interface NormalizedCallerLocation {
  readonly lat: number;
  readonly lng: number;
  readonly address?: string;
}

export interface NormalizedIncidentAssignmentSummary {
  readonly id: string;
  readonly responderId: string;
  readonly unitId: string;
  readonly serviceType: string;
  readonly status: string;
  readonly createdAt: string;
  readonly releasedAt: string | null;
}

export interface NormalizedIncidentSummary {
  readonly id: string;
  readonly jurisdictionId: string;
  readonly callId: string | null;
  readonly callerPhone: string | null;
  readonly callerLocation: NormalizedCallerLocation | null;
  readonly aiClassification: string | null;
  readonly aiSeverity: string | null;
  readonly aiSummary: string | null;
  readonly aiRecommendedDispatch: readonly string[];
  readonly aiStatus: string;
  readonly status: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NormalizedIncidentDetail extends NormalizedIncidentSummary {
  readonly correlationId: string | null;
  readonly transcript: string | null;
  readonly aiNotes: string | null;
  readonly adminNotes: string | null;
  readonly dispatchLogJson: string;
  readonly assignments: readonly NormalizedIncidentAssignmentSummary[];
}

export interface NormalizedListIncidentsResult {
  readonly incidents: readonly NormalizedIncidentSummary[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

export interface NormalizedIncidentMutationResult {
  readonly incident: NormalizedIncidentDetail | null;
}

export interface NormalizedServiceCoverage {
  readonly serviceType: string;
  readonly status: string;
  readonly assignedUnitId: string | null;
}

export interface NormalizedTriggerDispatchResult {
  readonly dispatchOperationId: string;
  readonly incidentId: string;
  readonly coverage: readonly NormalizedServiceCoverage[];
}

export interface AcknowledgeAssignmentInput {
  readonly assignmentId: AssignmentId;
  readonly unitId: UnitId;
  readonly status: string;
  readonly acknowledgedAt: string;
}

export type TrackingAuthInput =
  | { readonly kind: 'trackingToken'; readonly token: string }
  | { readonly kind: 'caller'; readonly caller: AdminJwtClaims };

export interface TrackingSnapshotResult {
  readonly incidentId: string;
  readonly status: string;
  readonly callerLocation: {
    readonly lat: number;
    readonly lng: number;
    readonly address?: string;
  } | null;
  readonly aiClassification: string | null;
  readonly aiSeverity: string | null;
  readonly aiSummary: string | null;
  readonly etaSeconds: null;
  readonly unitLocation: null;
  readonly assignedUnitId: string | null;
  readonly polyline: null;
  readonly updatedAt: string;
}

const TRACKING_SERVICE_USER_ID = parseUserId('00000000-0000-4000-8000-000000000000');

function isHs256FallbackError(error: unknown): boolean {
  return (
    error instanceof joseErrors.JOSEAlgNotAllowed ||
    error instanceof joseErrors.JWSInvalid ||
    error instanceof joseErrors.JWSSignatureVerificationFailed
  );
}

function buildSyntheticTrackingCaller(jurisdictionId: JurisdictionId): AdminJwtClaims {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    sub: TRACKING_SERVICE_USER_ID,
    email: 'tracking@orbit.internal',
    role: 'dispatcher',
    jurisdictionId,
    jti: 'tracking-service',
    iat: nowSec,
    exp: nowSec + 60,
  };
}

function emptyToNull(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  return value.trim().length > 0 ? value : null;
}

function normalizeCallerLocation(
  location: incidentV1.CallerLocation | undefined
): NormalizedCallerLocation | null {
  if (location === undefined) {
    return null;
  }
  return {
    lat: location.lat,
    lng: location.lng,
    ...(location.address.trim().length > 0 ? { address: location.address } : {}),
  };
}

function normalizeIncidentSummary(summary: incidentV1.IncidentSummary): NormalizedIncidentSummary {
  return {
    id: summary.id,
    jurisdictionId: summary.jurisdictionId,
    callId: emptyToNull(summary.callId),
    callerPhone: emptyToNull(summary.callerPhone),
    callerLocation: normalizeCallerLocation(summary.callerLocation),
    aiClassification: emptyToNull(summary.aiClassification),
    aiSeverity: emptyToNull(summary.aiSeverity),
    aiSummary: emptyToNull(summary.aiSummary),
    aiRecommendedDispatch: [...summary.aiRecommendedDispatch],
    aiStatus: summary.aiStatus,
    status: summary.status,
    version: summary.version,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
  };
}

function normalizeIncidentDetail(detail: incidentV1.IncidentDetail): NormalizedIncidentDetail {
  const correlationId = emptyToNull(
    typeof detail === 'object' && detail !== null
      ? (Object.getOwnPropertyDescriptor(detail, 'correlationId')?.value as string | undefined)
      : undefined
  );
  return {
    id: detail.id,
    jurisdictionId: detail.jurisdictionId,
    callId: emptyToNull(detail.callId),
    correlationId,
    callerPhone: emptyToNull(detail.callerPhone),
    callerLocation: normalizeCallerLocation(detail.callerLocation),
    transcript: emptyToNull(detail.transcript),
    aiClassification: emptyToNull(detail.aiClassification),
    aiSeverity: emptyToNull(detail.aiSeverity),
    aiSummary: emptyToNull(detail.aiSummary),
    aiRecommendedDispatch: [...detail.aiRecommendedDispatch],
    aiNotes: emptyToNull(detail.aiNotes),
    aiStatus: detail.aiStatus,
    status: detail.status,
    adminNotes: emptyToNull(detail.adminNotes),
    dispatchLogJson: detail.dispatchLogJson,
    version: detail.version,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
    assignments: detail.assignments.map((assignment) => ({
      id: assignment.id,
      responderId: assignment.responderId,
      unitId: assignment.unitId,
      serviceType: assignment.serviceType,
      status: assignment.status,
      createdAt: assignment.createdAt,
      releasedAt: emptyToNull(assignment.releasedAt),
    })),
  };
}

function normalizeAssignmentDetail(
  assignment: dispatchV1.AssignmentDetail
): ResponderAssignmentView {
  const hasLocation =
    assignment.incidentLat !== 0 ||
    assignment.incidentLng !== 0 ||
    assignment.incidentAddress.trim().length > 0;

  return {
    assignmentId: assignment.assignmentId,
    incidentId: assignment.incidentId,
    unitId: assignment.unitId,
    serviceType: assignment.serviceType,
    status: assignment.status,
    callerLocation: hasLocation
      ? {
          lat: assignment.incidentLat,
          lng: assignment.incidentLng,
          ...(assignment.incidentAddress.trim().length > 0
            ? { address: assignment.incidentAddress }
            : {}),
        }
      : null,
    incidentSummary: emptyToNull(assignment.incidentSummary),
    aiSeverity: emptyToNull(assignment.aiSeverity),
    createdAt: assignment.createdAt,
  };
}

function redactIncidentToTrackingSnapshot(
  incident: incidentV1.IncidentDetail
): TrackingSnapshotResult {
  const activeAssignment = incident.assignments.find(
    (entry) => entry.releasedAt.trim().length === 0
  );

  return {
    incidentId: incident.id,
    status: incident.status,
    callerLocation: normalizeCallerLocation(incident.callerLocation),
    aiClassification: emptyToNull(incident.aiClassification),
    aiSeverity: emptyToNull(incident.aiSeverity),
    aiSummary: emptyToNull(incident.aiSummary),
    etaSeconds: null,
    unitLocation: null,
    assignedUnitId: activeAssignment?.unitId ?? null,
    polyline: null,
    updatedAt: incident.updatedAt,
  };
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

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractVapiFields(
  body: VapiWebhookBody,
  rawBody: string,
  fallbackCorrelationId: string,
  defaultJurisdictionId?: JurisdictionId
): intakeV1.IngestWebhookRequest {
  if ('message' in body) {
    const call = body.message.call;
    const metadataCorrelation =
      typeof call?.metadata?.['correlationId'] === 'string'
        ? call.metadata['correlationId']
        : undefined;
    const parsedMetadataJurisdiction = JurisdictionIdSchema.safeParse(
      call?.metadata?.['jurisdictionId']
    );
    const jurisdictionId = parsedMetadataJurisdiction.success
      ? parsedMetadataJurisdiction.data
      : (defaultJurisdictionId ?? '');
    const correlationId = body.correlationId ?? metadataCorrelation ?? fallbackCorrelationId;
    const callId = call?.id ?? '';
    const eventType = body.message.type;
    const providerEventId = createHash('sha256')
      .update(`${eventType}:${callId}:${rawBody}`)
      .digest('hex');
    const transcript =
      nonEmptyText(body.message.artifact?.transcript) ??
      nonEmptyText(body.message.transcript) ??
      nonEmptyText(body.message.summary) ??
      nonEmptyText(body.message.analysis?.summary) ??
      '';

    return {
      provider: 'vapi',
      providerEventId,
      providerCallId: callId,
      correlationId,
      eventType,
      jurisdictionId,
      callerPhone: call?.customer?.number ?? '',
      transcript,
      rawPayloadJson: rawBody,
      receivedAt: new Date().toISOString(),
    };
  }

  const callId = body.call?.id ?? body.callId ?? '';
  const metadataCorrelation =
    typeof body.call?.metadata?.['correlationId'] === 'string'
      ? body.call.metadata['correlationId']
      : undefined;
  const parsedMetadataJurisdiction = JurisdictionIdSchema.safeParse(
    body.call?.metadata?.['jurisdictionId']
  );
  const jurisdictionId = parsedMetadataJurisdiction.success
    ? parsedMetadataJurisdiction.data
    : (defaultJurisdictionId ?? '');
  const correlationId = body.correlationId ?? metadataCorrelation ?? fallbackCorrelationId;
  const providerEventId = createHash('sha256')
    .update(`${body.type}:${callId}:${rawBody}`)
    .digest('hex');
  const transcript =
    nonEmptyText(body.artifact?.transcript) ??
    nonEmptyText(body.transcript) ??
    nonEmptyText(body.summary) ??
    nonEmptyText(body.analysis?.summary) ??
    '';

  return {
    provider: 'vapi',
    providerEventId,
    providerCallId: callId,
    correlationId,
    eventType: body.type,
    jurisdictionId,
    callerPhone: body.call?.customer?.number ?? body.customer?.number ?? '',
    transcript,
    rawPayloadJson: rawBody,
    receivedAt: new Date().toISOString(),
  };
}

function deriveAnonymousResponderId(jurisdictionId: JurisdictionId, unitId: UnitId): UserId {
  const digest = createHash('sha256')
    .update(`orbit:anonymous-responder:${jurisdictionId}:${unitId}`)
    .digest();
  const bytes = Uint8Array.from(digest.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString('hex');
  return parseUserId(
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
  );
}

export interface GatewayServiceOptions {
  readonly clients: GatewayGrpcClients;
  readonly redis?: Pick<RedisCommandClient, 'ping'>;
  readonly trackingTokenSecret?: string;
  readonly defaultJurisdictionId?: JurisdictionId;
  readonly jwtIssuer?: string;
  readonly jwtAudience?: string;
}

/**
 * Pure gateway application service orchestrating gRPC microservice calls and health probes
 * with zero coupling to Express `req`/`res` or `process.env`.
 */
export class GatewayService {
  private readonly clients: GatewayGrpcClients;
  private readonly redis?: Pick<RedisCommandClient, 'ping'>;
  private readonly trackingSecretKey?: Uint8Array;
  private readonly defaultJurisdictionId?: JurisdictionId;
  private readonly jwtIssuer: string;
  private readonly jwtAudience: string;

  public constructor(options: GatewayServiceOptions) {
    this.clients = options.clients;
    this.redis = options.redis;
    this.trackingSecretKey =
      options.trackingTokenSecret !== undefined
        ? new TextEncoder().encode(options.trackingTokenSecret)
        : undefined;
    this.defaultJurisdictionId = options.defaultJurisdictionId;
    this.jwtIssuer = options.jwtIssuer ?? DEFAULT_JWT_ISSUER;
    this.jwtAudience = options.jwtAudience ?? DEFAULT_JWT_AUDIENCE;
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
    if (this.clients.incident !== undefined) {
      const incidentResponse = await this.clients.incident.getIncident(
        {
          incidentId: input.incidentId,
          jurisdictionId: input.caller.jurisdictionId,
        },
        { ...ctx, caller: input.caller }
      );
      if (incidentResponse.incident === undefined) {
        throw new DomainError({
          code: 'NOT_FOUND',
          message: 'Incident not found',
        });
      }
      if (incidentResponse.incident.jurisdictionId !== input.caller.jurisdictionId) {
        throw new DomainError({
          code: 'FORBIDDEN',
          message: 'Incident does not belong to caller jurisdiction',
        });
      }
    }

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
  ): Promise<
    intakeV1.IngestWebhookResponse | { readonly ignored: true; readonly eventType: string }
  > {
    const { type: eventType, call } = 'message' in body ? body.message : body;
    const dispatchMetadata = call?.metadata;
    if (
      eventType !== 'end-of-call-report' ||
      call?.type === 'outboundPhoneCall' ||
      (nonEmptyText(dispatchMetadata?.['attemptId']) !== undefined &&
        nonEmptyText(dispatchMetadata?.['assignmentId']) !== undefined)
    ) {
      return { ignored: true, eventType };
    }
    const intake = requireServiceClient(this.clients.intake, 'IntakeService');
    const rpcReq = extractVapiFields(body, rawBody, ctx.correlationId, this.defaultJurisdictionId);
    return intake.ingestWebhook(rpcReq, ctx);
  }

  public async submitManualIntake(
    input: SubmitManualIntakeInput,
    ctx: GrpcCallContext
  ): Promise<ManualIntakeResult> {
    const intake = requireServiceClient(this.clients.intake, 'IntakeService');
    const providerEventId =
      input.correlationId !== undefined
        ? createHash('sha256')
            .update(`manual:${input.correlationId}:${input.transcript}`)
            .digest('hex')
        : randomUUID();

    const response = await intake.ingestWebhook(
      {
        provider: 'manual',
        providerEventId,
        providerCallId: input.correlationId ?? '',
        correlationId: input.correlationId ?? '',
        eventType: 'manual.intake',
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
        transcript: input.transcript,
        rawPayloadJson: JSON.stringify(input),
        receivedAt: new Date().toISOString(),
      },
      ctx
    );

    return {
      incidentId: response.incidentId,
      status: response.status,
      ...(response.trackingToken ? { trackingToken: response.trackingToken } : {}),
      deduplicated: response.deduplicated,
    };
  }

  private resolveResponderCaller(
    caller: AdminJwtClaims | undefined,
    unitId: UnitId
  ): GrpcCallerClaims {
    if (caller !== undefined) {
      return caller;
    }
    if (this.defaultJurisdictionId === undefined) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message:
          'DEFAULT_JURISDICTION_ID must be configured for unauthenticated responder requests',
      });
    }
    return {
      sub: deriveAnonymousResponderId(this.defaultJurisdictionId, unitId),
      role: 'responder',
      jurisdictionId: this.defaultJurisdictionId,
      unitId,
    };
  }

  public async getActiveAssignment(
    caller: AdminJwtClaims | undefined,
    unitId: string | undefined,
    ctx: GrpcCallContext
  ): Promise<ActiveAssignmentResult> {
    const dispatch = requireServiceClient(this.clients.dispatch, 'DispatchService');
    const resolvedUnitId =
      unitId !== undefined
        ? parseUnitId(unitId)
        : caller !== undefined
          ? (caller.unitId ?? parseUnitId(caller.sub))
          : (() => {
              throw new DomainError({
                code: 'VALIDATION_ERROR',
                message: 'x-unit-id header is required when unauthenticated',
              });
            })();
    const resolvedCaller = this.resolveResponderCaller(caller, resolvedUnitId);
    const response = await dispatch.getActiveAssignment(
      {
        responderId: resolvedCaller.sub,
        unitId: unitId ?? resolvedUnitId,
      },
      { ...ctx, caller: resolvedCaller, unitId: resolvedUnitId }
    );

    if (!response.hasActive || response.assignment === undefined) {
      return { assignment: null };
    }

    return {
      assignment: normalizeAssignmentDetail(response.assignment),
    };
  }

  public async acknowledgeAssignment(
    input: AcknowledgeAssignmentInput,
    caller: AdminJwtClaims | undefined,
    ctx: GrpcCallContext
  ): Promise<ActiveAssignmentResult> {
    const dispatch = requireServiceClient(this.clients.dispatch, 'DispatchService');
    const resolvedCaller = this.resolveResponderCaller(caller, input.unitId);
    const response = await dispatch.acknowledgeAssignment(
      {
        assignmentId: input.assignmentId,
        responderId: resolvedCaller.sub,
        unitId: input.unitId,
        status: input.status,
        acknowledgedAt: input.acknowledgedAt,
      },
      { ...ctx, caller: resolvedCaller, unitId: input.unitId }
    );

    return {
      assignment:
        response.assignment !== undefined ? normalizeAssignmentDetail(response.assignment) : null,
    };
  }

  private async resolveTrackingCaller(
    incidentId: IncidentId,
    token: string,
    ctx: GrpcCallContext
  ): Promise<{ readonly caller: AdminJwtClaims; readonly jurisdictionId: JurisdictionId }> {
    if (this.trackingSecretKey !== undefined) {
      let hsPayload: Record<string, unknown> | undefined;
      try {
        const verified = await jwtVerify(token, this.trackingSecretKey, {
          algorithms: ['HS256'],
          issuer: this.jwtIssuer,
          audience: this.jwtAudience,
        });
        hsPayload = verified.payload;
      } catch (error) {
        if (error instanceof joseErrors.JWTExpired) {
          throw new DomainError({
            code: 'UNAUTHORIZED',
            message: 'Tracking token has expired',
            cause: error,
          });
        }
        if (!isHs256FallbackError(error)) {
          throw new DomainError({
            code: 'UNAUTHORIZED',
            message: 'Invalid tracking token',
            cause: error,
          });
        }
      }

      if (hsPayload !== undefined) {
        const parsedIncidentId = IncidentIdSchema.safeParse(hsPayload['incidentId']);
        if (hsPayload['scope'] !== 'tracking' || !parsedIncidentId.success) {
          throw new DomainError({
            code: 'UNAUTHORIZED',
            message: 'Invalid tracking token claims',
          });
        }
        if (parsedIncidentId.data !== incidentId) {
          throw new DomainError({
            code: 'FORBIDDEN',
            message: 'Tracking token is not valid for the requested incident',
          });
        }
        const parsedJurisdiction = JurisdictionIdSchema.safeParse(hsPayload['jurisdictionId']);
        const jurisdictionId = parsedJurisdiction.success
          ? parsedJurisdiction.data
          : this.defaultJurisdictionId;
        if (jurisdictionId === undefined) {
          throw new DomainError({
            code: 'UNAUTHORIZED',
            message: 'Tracking token is missing jurisdictionId',
          });
        }
        return { caller: buildSyntheticTrackingCaller(jurisdictionId), jurisdictionId };
      }
    }

    const verified = await this.clients.auth.verifyTrackingToken(
      {
        trackingToken: token,
        expectedIncidentId: incidentId,
      },
      ctx
    );

    if (!verified.valid) {
      throw new DomainError({
        code: 'UNAUTHORIZED',
        message: 'Invalid tracking token',
      });
    }
    if (verified.incidentId !== incidentId) {
      throw new DomainError({
        code: 'FORBIDDEN',
        message: 'Tracking token is not valid for the requested incident',
      });
    }

    const parsedJurisdiction = JurisdictionIdSchema.safeParse(verified.jurisdictionId);
    const jurisdictionId = parsedJurisdiction.success
      ? parsedJurisdiction.data
      : this.defaultJurisdictionId;
    if (jurisdictionId === undefined) {
      throw new DomainError({
        code: 'UNAUTHORIZED',
        message: 'Tracking token is missing jurisdictionId',
      });
    }
    return { caller: buildSyntheticTrackingCaller(jurisdictionId), jurisdictionId };
  }

  public async getTrackingSnapshot(
    incidentId: IncidentId,
    auth: TrackingAuthInput,
    ctx: GrpcCallContext
  ): Promise<TrackingSnapshotResult> {
    let effectiveCaller: AdminJwtClaims;
    let jurisdictionId: JurisdictionId;

    if (auth.kind === 'trackingToken') {
      const resolved = await this.resolveTrackingCaller(incidentId, auth.token, ctx);
      effectiveCaller = resolved.caller;
      jurisdictionId = resolved.jurisdictionId;
    } else {
      if (auth.caller.role === 'responder') {
        throw new DomainError({
          code: 'FORBIDDEN',
          message: 'Insufficient role permissions',
        });
      }
      effectiveCaller = auth.caller;
      jurisdictionId = auth.caller.jurisdictionId;
    }

    const incidentClient = requireServiceClient(this.clients.incident, 'IncidentService');
    const response = await incidentClient.getIncident(
      {
        incidentId,
        jurisdictionId,
      },
      { ...ctx, caller: effectiveCaller }
    );

    if (response.incident === undefined) {
      throw new DomainError({
        code: 'NOT_FOUND',
        message: 'Incident not found',
      });
    }

    return redactIncidentToTrackingSnapshot(response.incident);
  }

  public async listIncidents(
    query: ListIncidentsQuery,
    caller: AdminJwtClaims,
    ctx: GrpcCallContext
  ): Promise<NormalizedListIncidentsResult> {
    const incident = requireServiceClient(this.clients.incident, 'IncidentService');
    const response = await incident.listIncidents(
      {
        jurisdictionId: query.jurisdictionId ?? caller.jurisdictionId,
        statuses: query.status !== undefined ? [query.status] : [],
        limit: query.limit,
        cursor: query.cursor ?? '',
      },
      { ...ctx, caller }
    );

    return {
      incidents: response.incidents.map(normalizeIncidentSummary),
      nextCursor: emptyToNull(response.nextCursor),
      hasMore: response.hasMore,
    };
  }

  public async getIncident(
    incidentId: IncidentId,
    caller: AdminJwtClaims,
    ctx: GrpcCallContext
  ): Promise<NormalizedIncidentMutationResult> {
    const incident = requireServiceClient(this.clients.incident, 'IncidentService');
    const response = await incident.getIncident(
      {
        incidentId,
        jurisdictionId: caller.jurisdictionId,
      },
      { ...ctx, caller }
    );

    return {
      incident: response.incident !== undefined ? normalizeIncidentDetail(response.incident) : null,
    };
  }

  public async approveIncident(
    incidentId: IncidentId,
    body: ApproveIncidentRequest,
    caller: AdminJwtClaims,
    ctx: GrpcCallContext
  ): Promise<NormalizedIncidentMutationResult> {
    const incident = requireServiceClient(this.clients.incident, 'IncidentService');
    const response = await incident.approveIncident(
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

    return {
      incident: response.incident !== undefined ? normalizeIncidentDetail(response.incident) : null,
    };
  }

  public async rejectIncident(
    incidentId: IncidentId,
    body: RejectIncidentRequest,
    caller: AdminJwtClaims,
    ctx: GrpcCallContext
  ): Promise<NormalizedIncidentMutationResult> {
    const incident = requireServiceClient(this.clients.incident, 'IncidentService');
    const response = await incident.rejectIncident(
      {
        incidentId,
        jurisdictionId: caller.jurisdictionId,
        expectedVersion: body.expectedVersion,
        reason: body.reason,
        actorId: caller.sub,
      },
      { ...ctx, caller }
    );

    return {
      incident: response.incident !== undefined ? normalizeIncidentDetail(response.incident) : null,
    };
  }

  public async resolveIncident(
    incidentId: IncidentId,
    body: ResolveIncidentRequest,
    caller: AdminJwtClaims,
    ctx: GrpcCallContext
  ): Promise<NormalizedIncidentMutationResult> {
    const incident = requireServiceClient(this.clients.incident, 'IncidentService');
    const response = await incident.resolveIncident(
      {
        incidentId,
        jurisdictionId: caller.jurisdictionId,
        expectedVersion: body.expectedVersion,
        resolutionNotes: body.notes ?? '',
        actorId: caller.sub,
      },
      { ...ctx, caller }
    );

    return {
      incident: response.incident !== undefined ? normalizeIncidentDetail(response.incident) : null,
    };
  }

  public async triggerDispatch(
    incidentId: IncidentId,
    body: TriggerDispatchRequest,
    caller: AdminJwtClaims,
    ctx: GrpcCallContext
  ): Promise<NormalizedTriggerDispatchResult> {
    const dispatch = requireServiceClient(this.clients.dispatch, 'DispatchService');
    const response = await dispatch.triggerDispatch(
      {
        incidentId,
        services: body.services ?? [],
        expectedIncidentVersion: body.expectedIncidentVersion,
        idempotencyKey: body.idempotencyKey,
        jurisdictionId: caller.jurisdictionId,
      },
      { ...ctx, caller }
    );

    return {
      dispatchOperationId: response.dispatchOperationId,
      incidentId,
      coverage: response.coverage.map((entry) => ({
        serviceType: entry.serviceType,
        status: entry.status,
        assignedUnitId: emptyToNull(entry.assignedUnitId),
      })),
    };
  }

  public async ingestLocation(
    body: IngestLocationRequest,
    caller: AdminJwtClaims | undefined,
    unitId: UnitId,
    ctx: GrpcCallContext
  ): Promise<locationV1.IngestLocationResponse> {
    const location = requireServiceClient(this.clients.location, 'LocationService');
    const resolvedCaller = this.resolveResponderCaller(caller, unitId);
    return location.ingestLocation(
      {
        responderId: resolvedCaller.sub,
        unitId,
        jurisdictionId: resolvedCaller.jurisdictionId,
        serviceType: '',
        lat: body.lat,
        lng: body.lng,
        accuracyMeters: body.accuracy ?? 0,
        headingDegrees: body.heading ?? 0,
        observedAt: body.observedAt,
        seq: body.seq,
      },
      { ...ctx, caller: resolvedCaller, unitId }
    );
  }

  public async setResponderDuty(
    body: SetResponderDutyRequest,
    caller: AdminJwtClaims | undefined,
    ctx: GrpcCallContext
  ): Promise<locationV1.SetResponderDutyResponse> {
    const location = requireServiceClient(this.clients.location, 'LocationService');
    const resolvedCaller = this.resolveResponderCaller(caller, body.unitId);

    return location.setResponderDuty(
      {
        responderId: resolvedCaller.sub,
        unitId: body.unitId,
        jurisdictionId: resolvedCaller.jurisdictionId,
        serviceType: body.serviceType,
        phoneNumber: body.phoneNumber ?? '',
        status: body.status,
      },
      { ...ctx, caller: resolvedCaller, unitId: body.unitId }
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
