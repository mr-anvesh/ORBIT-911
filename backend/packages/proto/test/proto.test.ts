import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GrpcStatus,
  Metadata,
  Server,
  ServerCredentials,
  authV1,
  createGrpcError,
  createOrbitMetadata,
  credentials,
  dispatchV1,
  extractOrbitCallerClaims,
  healthV1,
  incidentV1,
  intakeV1,
  locationV1,
  type OrbitCallerClaims,
  type ServiceError,
} from '../src/index.js';

function unaryCall<TReq, TRes>(
  fn: (
    request: TReq,
    metadata: Metadata,
    callback: (error: ServiceError | null, response: TRes) => void
  ) => void,
  request: TReq,
  metadata: Metadata = new Metadata()
): Promise<TRes> {
  return new Promise((resolve, reject) => {
    fn(request, metadata, (error, response) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(response);
    });
  });
}

describe('@orbit/proto gRPC contracts', () => {
  let server: Server;
  let healthClient: healthV1.HealthClient;
  let authClient: authV1.AuthServiceClient;
  let lastObservedClaims: OrbitCallerClaims | undefined;

  const sampleJwk: authV1.JsonWebKey = {
    kty: 'RSA',
    use: 'sig',
    kid: 'orbit-key-1',
    alg: 'RS256',
    n: 'sample-modulus',
    e: 'AQAB',
  };

  beforeAll(async () => {
    server = new Server();

    const healthImpl: healthV1.HealthServer = {
      check(call, callback) {
        const requested = call.request.service;
        const status =
          requested === '' || requested === 'orbit.auth.v1.AuthService'
            ? healthV1.HealthCheckResponse_ServingStatus.SERVING
            : healthV1.HealthCheckResponse_ServingStatus.SERVICE_UNKNOWN;
        callback(null, { status });
      },
      watch(call) {
        call.write({ status: healthV1.HealthCheckResponse_ServingStatus.SERVING });
        call.end();
      },
    };

    const authImpl: authV1.AuthServiceServer = {
      loginAdmin(_call, callback) {
        callback(createGrpcError(GrpcStatus.UNIMPLEMENTED, 'not implemented in test'));
      },
      refreshSession(_call, callback) {
        callback(createGrpcError(GrpcStatus.UNIMPLEMENTED, 'not implemented in test'));
      },
      logout(_call, callback) {
        callback(null, { success: true });
      },
      getJwks(call, callback) {
        lastObservedClaims = extractOrbitCallerClaims(call.metadata);
        callback(null, { keys: [sampleJwk] });
      },
      issueTrackingToken(call, callback) {
        if (!call.request.incidentId) {
          callback(createGrpcError(GrpcStatus.INVALID_ARGUMENT, 'incident_id is required'));
          return;
        }
        callback(null, {
          trackingToken: `trk_${call.request.incidentId}`,
          expiresAtUnixMs: 1_900_000_000_000,
        });
      },
      verifyTrackingToken(call, callback) {
        if (!call.request.trackingToken.startsWith('trk_')) {
          callback(createGrpcError(GrpcStatus.PERMISSION_DENIED, 'invalid tracking token'));
          return;
        }
        const incidentId = call.request.trackingToken.slice(4);
        if (
          call.request.expectedIncidentId.length > 0 &&
          call.request.expectedIncidentId !== incidentId
        ) {
          callback(createGrpcError(GrpcStatus.PERMISSION_DENIED, 'incident scope mismatch'));
          return;
        }
        callback(null, {
          valid: true,
          incidentId,
          jurisdictionId: 'jur-sf-1',
          expiresAtUnixMs: 1_900_000_000_000,
        });
      },
    };

    server.addService(healthV1.HealthService, healthImpl);
    server.addService(authV1.AuthServiceService, authImpl);

    const port = await new Promise<number>((resolve, reject) => {
      server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, boundPort) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolve(boundPort);
      });
    });

    const target = `127.0.0.1:${port}`;
    healthClient = new healthV1.HealthClient(target, credentials.createInsecure());
    authClient = new authV1.AuthServiceClient(target, credentials.createInsecure());
  });

  afterAll(async () => {
    healthClient.close();
    authClient.close();
    await new Promise<void>((resolve) => {
      server.tryShutdown((error) => {
        if (error !== undefined) {
          server.forceShutdown();
        }
        resolve();
      });
    });
  });

  it('responds to Health.Check for serving and unknown services', async () => {
    const serving = await unaryCall(healthClient.check.bind(healthClient), {
      service: 'orbit.auth.v1.AuthService',
    });
    expect(serving.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVING);

    const unknown = await unaryCall(healthClient.check.bind(healthClient), {
      service: 'orbit.unknown.v1.Missing',
    });
    expect(unknown.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVICE_UNKNOWN);
  });

  it('returns JWKS and propagates Orbit caller metadata over gRPC', async () => {
    const metadata = createOrbitMetadata({
      correlationId: 'corr-123',
      userId: 'admin-1',
      userRole: 'dispatcher',
      jurisdictionId: 'jur-sf-1',
    });

    const response = await unaryCall(authClient.getJwks.bind(authClient), {}, metadata);
    expect(response.keys).toEqual([sampleJwk]);
    expect(lastObservedClaims).toEqual({
      correlationId: 'corr-123',
      userId: 'admin-1',
      userRole: 'dispatcher',
      jurisdictionId: 'jur-sf-1',
    });
  });

  it('issues and verifies tracking tokens and surfaces typed gRPC status errors', async () => {
    const issued = await unaryCall(authClient.issueTrackingToken.bind(authClient), {
      incidentId: 'inc-42',
      jurisdictionId: 'jur-sf-1',
      ttlSeconds: 3600,
    });
    expect(issued.trackingToken).toBe('trk_inc-42');

    const verified = await unaryCall(authClient.verifyTrackingToken.bind(authClient), {
      trackingToken: issued.trackingToken,
      expectedIncidentId: 'inc-42',
    });
    expect(verified).toEqual({
      valid: true,
      incidentId: 'inc-42',
      jurisdictionId: 'jur-sf-1',
      expiresAtUnixMs: 1_900_000_000_000,
    });

    await expect(
      unaryCall(authClient.verifyTrackingToken.bind(authClient), {
        trackingToken: issued.trackingToken,
        expectedIncidentId: 'inc-other',
      })
    ).rejects.toMatchObject({
      code: GrpcStatus.PERMISSION_DENIED,
    });
  });

  it('exports all domain service definitions and round-trips wire messages', () => {
    expect(intakeV1.IntakeServiceService.createCallSession.path).toBe(
      '/orbit.intake.v1.IntakeService/CreateCallSession'
    );
    expect(incidentV1.IncidentServiceService.approveIncident.path).toBe(
      '/orbit.incident.v1.IncidentService/ApproveIncident'
    );
    expect(dispatchV1.DispatchServiceService.triggerDispatch.path).toBe(
      '/orbit.dispatch.v1.DispatchService/TriggerDispatch'
    );
    expect(locationV1.LocationServiceService.findNearestFreeCandidates.path).toBe(
      '/orbit.location.v1.LocationService/FindNearestFreeCandidates'
    );

    const encoded = dispatchV1.TriggerDispatchRequest.encode({
      incidentId: 'inc-99',
      services: ['police', 'ambulance'],
      expectedIncidentVersion: 3,
      idempotencyKey: 'idem-99',
      jurisdictionId: 'jur-sf-1',
    }).finish();

    const decoded = dispatchV1.TriggerDispatchRequest.decode(encoded);
    expect(decoded).toEqual({
      incidentId: 'inc-99',
      services: ['police', 'ambulance'],
      expectedIncidentVersion: 3,
      idempotencyKey: 'idem-99',
      jurisdictionId: 'jur-sf-1',
    });
  });
});
