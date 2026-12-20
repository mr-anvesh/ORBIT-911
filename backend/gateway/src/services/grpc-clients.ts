import { attachInternalServiceToken, createGrpcClaimsMetadata } from '@orbit/auth-middleware';
import type { AdminJwtClaims, NearbyPlacesRequest, UnitId } from '@orbit/contracts';
import {
  authV1,
  createOrbitMetadata,
  credentials,
  dispatchV1,
  healthV1,
  incidentV1,
  intakeV1,
  locationV1,
  type CallOptions,
  type ChannelCredentials,
  type Metadata,
  type ServiceError,
} from '@orbit/proto';
import type { GatewayConfig } from '../config/index.js';

export type GrpcCallerClaims = Pick<AdminJwtClaims, 'sub' | 'role' | 'jurisdictionId'> & {
  readonly unitId?: UnitId;
};

export interface GrpcCallContext {
  readonly correlationId: string;
  readonly traceparent?: string;
  readonly caller?: GrpcCallerClaims;
  readonly unitId?: UnitId;
  readonly deadlineMs?: number;
}

export interface NearbyPlaceItem {
  readonly id: string;
  readonly name: string;
  readonly address?: string;
  readonly lat: number;
  readonly lng: number;
  readonly types: readonly string[];
}

export interface NearbyPlacesResponse {
  readonly places: readonly NearbyPlaceItem[];
}

export interface AuthGatewayClient {
  loginAdmin(
    request: authV1.LoginAdminRequest,
    ctx: GrpcCallContext
  ): Promise<authV1.LoginAdminResponse>;
  refreshSession(
    request: authV1.RefreshSessionRequest,
    ctx: GrpcCallContext
  ): Promise<authV1.RefreshSessionResponse>;
  logout(request: authV1.LogoutRequest, ctx: GrpcCallContext): Promise<authV1.LogoutResponse>;
  getJwks(request: authV1.GetJwksRequest, ctx: GrpcCallContext): Promise<authV1.GetJwksResponse>;
  issueTrackingToken(
    request: authV1.IssueTrackingTokenRequest,
    ctx: GrpcCallContext
  ): Promise<authV1.IssueTrackingTokenResponse>;
  verifyTrackingToken(
    request: authV1.VerifyTrackingTokenRequest,
    ctx: GrpcCallContext
  ): Promise<authV1.VerifyTrackingTokenResponse>;
  close?(): void;
}

export interface IntakeGatewayClient {
  createCallSession(
    request: intakeV1.CreateCallSessionRequest,
    ctx: GrpcCallContext
  ): Promise<intakeV1.CreateCallSessionResponse>;
  ingestWebhook(
    request: intakeV1.IngestWebhookRequest,
    ctx: GrpcCallContext
  ): Promise<intakeV1.IngestWebhookResponse>;
  close?(): void;
}

export interface IncidentGatewayClient {
  listIncidents(
    request: incidentV1.ListIncidentsRequest,
    ctx: GrpcCallContext
  ): Promise<incidentV1.ListIncidentsResponse>;
  getIncident(
    request: incidentV1.GetIncidentRequest,
    ctx: GrpcCallContext
  ): Promise<incidentV1.GetIncidentResponse>;
  approveIncident(
    request: incidentV1.ApproveIncidentRequest,
    ctx: GrpcCallContext
  ): Promise<incidentV1.ApproveIncidentResponse>;
  rejectIncident(
    request: incidentV1.RejectIncidentRequest,
    ctx: GrpcCallContext
  ): Promise<incidentV1.RejectIncidentResponse>;
  resolveIncident(
    request: incidentV1.ResolveIncidentRequest,
    ctx: GrpcCallContext
  ): Promise<incidentV1.ResolveIncidentResponse>;
  close?(): void;
}

export interface DispatchGatewayClient {
  triggerDispatch(
    request: dispatchV1.TriggerDispatchRequest,
    ctx: GrpcCallContext
  ): Promise<dispatchV1.TriggerDispatchResponse>;
  acknowledgeAssignment(
    request: dispatchV1.AckAssignmentRequest,
    ctx: GrpcCallContext
  ): Promise<dispatchV1.AckAssignmentResponse>;
  getActiveAssignment(
    request: dispatchV1.GetActiveAssignmentRequest,
    ctx: GrpcCallContext
  ): Promise<dispatchV1.GetActiveAssignmentResponse>;
  close?(): void;
}

export interface LocationGatewayClient {
  ingestLocation(
    request: locationV1.IngestLocationRequest,
    ctx: GrpcCallContext
  ): Promise<locationV1.IngestLocationResponse>;
  findNearestFreeCandidates(
    request: locationV1.FindCandidatesRequest,
    ctx: GrpcCallContext
  ): Promise<locationV1.FindCandidatesResponse>;
  computeRouteEta(
    request: locationV1.ComputeRouteEtaRequest,
    ctx: GrpcCallContext
  ): Promise<locationV1.ComputeRouteEtaResponse>;
  setResponderDuty(
    request: locationV1.SetResponderDutyRequest,
    ctx: GrpcCallContext
  ): Promise<locationV1.SetResponderDutyResponse>;
  nearbyPlaces?(request: NearbyPlacesRequest, ctx: GrpcCallContext): Promise<NearbyPlacesResponse>;
  close?(): void;
}

export interface GatewayGrpcClients {
  readonly auth: AuthGatewayClient;
  readonly intake?: IntakeGatewayClient;
  readonly incident?: IncidentGatewayClient;
  readonly dispatch?: DispatchGatewayClient;
  readonly location?: LocationGatewayClient;
  readonly checkHealth?: (ctx: GrpcCallContext) => Promise<boolean>;
  close?(): void;
}

type UnaryRpcFn<TReq, TRes> = (
  request: TReq,
  metadata: Metadata,
  options: Partial<CallOptions>,
  callback: (error: ServiceError | null, response: TRes) => void
) => void;

/**
 * Builds gRPC Metadata propagating `x-correlation-id`, W3C `traceparent`, and verified caller claims when authenticated.
 */
export function buildGrpcCallMetadata(ctx: GrpcCallContext): Metadata {
  if (ctx.caller !== undefined) {
    return createGrpcClaimsMetadata(
      {
        ...ctx.caller,
        ...(ctx.unitId !== undefined ? { unitId: ctx.unitId } : {}),
      },
      ctx.correlationId,
      ctx.traceparent
    );
  }

  return attachInternalServiceToken(
    createOrbitMetadata({
      correlationId: ctx.correlationId,
      ...(ctx.traceparent !== undefined ? { traceparent: ctx.traceparent } : {}),
    })
  );
}

function invokeUnaryRpc<TReq, TRes>(
  rpc: UnaryRpcFn<TReq, TRes>,
  request: TReq,
  ctx: GrpcCallContext,
  defaultDeadlineMs: number
): Promise<TRes> {
  const budgetMs = ctx.deadlineMs ?? defaultDeadlineMs;
  const metadata = buildGrpcCallMetadata(ctx);
  const callOptions: Partial<CallOptions> = {
    deadline: new Date(Date.now() + budgetMs),
  };

  return new Promise<TRes>((resolve, reject) => {
    rpc(request, metadata, callOptions, (error, response) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(response);
    });
  });
}

/**
 * Wraps a `@orbit/proto` `AuthServiceClient` with deadline and metadata propagation.
 */
export function wrapAuthServiceClient(
  client: authV1.AuthServiceClient,
  defaultDeadlineMs: number
): AuthGatewayClient {
  return {
    loginAdmin: (req, ctx) =>
      invokeUnaryRpc(client.loginAdmin.bind(client), req, ctx, defaultDeadlineMs),
    refreshSession: (req, ctx) =>
      invokeUnaryRpc(client.refreshSession.bind(client), req, ctx, defaultDeadlineMs),
    logout: (req, ctx) => invokeUnaryRpc(client.logout.bind(client), req, ctx, defaultDeadlineMs),
    getJwks: (req, ctx) => invokeUnaryRpc(client.getJwks.bind(client), req, ctx, defaultDeadlineMs),
    issueTrackingToken: (req, ctx) =>
      invokeUnaryRpc(client.issueTrackingToken.bind(client), req, ctx, defaultDeadlineMs),
    verifyTrackingToken: (req, ctx) =>
      invokeUnaryRpc(client.verifyTrackingToken.bind(client), req, ctx, defaultDeadlineMs),
    close: () => client.close(),
  };
}

/**
 * Wraps a `@orbit/proto` `IntakeServiceClient` with deadline and metadata propagation.
 */
export function wrapIntakeServiceClient(
  client: intakeV1.IntakeServiceClient,
  defaultDeadlineMs: number
): IntakeGatewayClient {
  return {
    createCallSession: (req, ctx) =>
      invokeUnaryRpc(client.createCallSession.bind(client), req, ctx, defaultDeadlineMs),
    ingestWebhook: (req, ctx) =>
      invokeUnaryRpc(client.ingestWebhook.bind(client), req, ctx, defaultDeadlineMs),
    close: () => client.close(),
  };
}

/**
 * Wraps a `@orbit/proto` `IncidentServiceClient` with deadline and metadata propagation.
 */
export function wrapIncidentServiceClient(
  client: incidentV1.IncidentServiceClient,
  defaultDeadlineMs: number
): IncidentGatewayClient {
  return {
    listIncidents: (req, ctx) =>
      invokeUnaryRpc(client.listIncidents.bind(client), req, ctx, defaultDeadlineMs),
    getIncident: (req, ctx) =>
      invokeUnaryRpc(client.getIncident.bind(client), req, ctx, defaultDeadlineMs),
    approveIncident: (req, ctx) =>
      invokeUnaryRpc(client.approveIncident.bind(client), req, ctx, defaultDeadlineMs),
    rejectIncident: (req, ctx) =>
      invokeUnaryRpc(client.rejectIncident.bind(client), req, ctx, defaultDeadlineMs),
    resolveIncident: (req, ctx) =>
      invokeUnaryRpc(client.resolveIncident.bind(client), req, ctx, defaultDeadlineMs),
    close: () => client.close(),
  };
}

/**
 * Wraps a `@orbit/proto` `DispatchServiceClient` with deadline and metadata propagation.
 */
export function wrapDispatchServiceClient(
  client: dispatchV1.DispatchServiceClient,
  defaultDeadlineMs: number
): DispatchGatewayClient {
  return {
    triggerDispatch: (req, ctx) =>
      invokeUnaryRpc(client.triggerDispatch.bind(client), req, ctx, defaultDeadlineMs),
    acknowledgeAssignment: (req, ctx) =>
      invokeUnaryRpc(client.acknowledgeAssignment.bind(client), req, ctx, defaultDeadlineMs),
    getActiveAssignment: (req, ctx) =>
      invokeUnaryRpc(client.getActiveAssignment.bind(client), req, ctx, defaultDeadlineMs),
    close: () => client.close(),
  };
}

/**
 * Wraps a `@orbit/proto` `LocationServiceClient` with deadline and metadata propagation.
 */
export function wrapLocationServiceClient(
  client: locationV1.LocationServiceClient,
  defaultDeadlineMs: number
): LocationGatewayClient {
  return {
    ingestLocation: (req, ctx) =>
      invokeUnaryRpc(client.ingestLocation.bind(client), req, ctx, defaultDeadlineMs),
    findNearestFreeCandidates: (req, ctx) =>
      invokeUnaryRpc(client.findNearestFreeCandidates.bind(client), req, ctx, defaultDeadlineMs),
    computeRouteEta: (req, ctx) =>
      invokeUnaryRpc(client.computeRouteEta.bind(client), req, ctx, defaultDeadlineMs),
    setResponderDuty: (req, ctx) =>
      invokeUnaryRpc(client.setResponderDuty.bind(client), req, ctx, defaultDeadlineMs),
    nearbyPlaces: async (req, ctx) => {
      const response = await invokeUnaryRpc(
        client.nearbyPlaces.bind(client),
        {
          lat: req.lat,
          lng: req.lng,
          radiusMeters: req.radiusMeters,
          includedTypes: req.includedTypes ?? [],
          maxResultCount: req.maxResultCount,
        },
        ctx,
        defaultDeadlineMs
      );
      return { places: response.places };
    },
    close: () => client.close(),
  };
}

export interface CreateGatewayGrpcClientsOptions {
  readonly channelCredentials?: ChannelCredentials;
  readonly connectPhase2Services?: boolean;
}

/**
 * Instantiates gRPC clients for the Gateway process from validated `GatewayConfig`.
 */
export function createGatewayGrpcClients(
  config: GatewayConfig,
  options: CreateGatewayGrpcClientsOptions = {}
): GatewayGrpcClients {
  const creds = options.channelCredentials ?? credentials.createInsecure();
  const deadlineMs = config.grpcDefaultDeadlineMs;

  const rawAuthClient = new authV1.AuthServiceClient(config.authServiceAddr, creds);
  const rawHealthClient = new healthV1.HealthClient(config.authServiceAddr, creds);
  const auth = wrapAuthServiceClient(rawAuthClient, deadlineMs);

  const intake =
    options.connectPhase2Services === true
      ? wrapIntakeServiceClient(
          new intakeV1.IntakeServiceClient(config.intakeServiceAddr, creds),
          deadlineMs
        )
      : undefined;

  const incident =
    options.connectPhase2Services === true
      ? wrapIncidentServiceClient(
          new incidentV1.IncidentServiceClient(config.incidentServiceAddr, creds),
          deadlineMs
        )
      : undefined;

  const dispatch =
    options.connectPhase2Services === true
      ? wrapDispatchServiceClient(
          new dispatchV1.DispatchServiceClient(config.dispatchServiceAddr, creds),
          deadlineMs
        )
      : undefined;

  const location =
    options.connectPhase2Services === true
      ? wrapLocationServiceClient(
          new locationV1.LocationServiceClient(config.locationServiceAddr, creds),
          deadlineMs
        )
      : undefined;

  return {
    auth,
    ...(intake !== undefined ? { intake } : {}),
    ...(incident !== undefined ? { incident } : {}),
    ...(dispatch !== undefined ? { dispatch } : {}),
    ...(location !== undefined ? { location } : {}),
    async checkHealth(ctx: GrpcCallContext): Promise<boolean> {
      try {
        const response = await invokeUnaryRpc(
          rawHealthClient.check.bind(rawHealthClient),
          { service: 'orbit.auth.v1.AuthService' },
          ctx,
          deadlineMs
        );
        return response.status === healthV1.HealthCheckResponse_ServingStatus.SERVING;
      } catch {
        return false;
      }
    },
    close(): void {
      auth.close?.();
      rawHealthClient.close();
      intake?.close?.();
      incident?.close?.();
      dispatch?.close?.();
      location?.close?.();
    },
  };
}
