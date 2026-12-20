import { SignJWT } from 'jose';
import request from 'supertest';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { INTERNAL_SERVICE_TOKEN_HEADER, requireGrpcClaims } from '@orbit/auth-middleware';
import {
  InMemoryAuthRepository,
  createAuthGrpcApp,
  hashPassword,
  loadAuthServiceConfig,
  type AuthGrpcApp,
} from '@orbit/auth-service';
import {
  DomainError,
  parseAssignmentId,
  parseCorrelationId,
  parseIncidentId,
  parseJurisdictionId,
  parseResponderId,
  parseUnitId,
  parseUserId,
} from '@orbit/contracts';
import { createLogger } from '@orbit/observability';
import {
  GrpcStatus,
  Server,
  ServerCredentials,
  createGrpcError,
  dispatchV1,
  locationV1,
} from '@orbit/proto';
import {
  InMemoryIncidentRepository,
  createIncidentGrpcApp,
  loadIncidentServiceConfig,
  type IncidentGrpcApp,
  type IncidentRecord,
} from '../../services/incident-service/src/app.js';
import {
  InMemoryIntakeRepository,
  createIntakeGrpcApp,
  loadIntakeServiceConfig,
  type IntakeGrpcApp,
} from '../../services/intake-service/src/app.js';
import { createGatewayApp } from '../src/app.js';
import { loadGatewayConfig } from '../src/config/index.js';
import {
  buildGrpcCallMetadata,
  createGatewayGrpcClients,
  type GatewayGrpcClients,
} from '../src/services/grpc-clients.js';

const USER_ID = parseUserId('11111111-1111-4111-8111-111111111111');
const RESPONDER_ID = parseResponderId('77777777-7777-4777-8777-777777777777');
const ASSIGNMENT_RELEASED_ID = parseAssignmentId('88888888-8888-4888-8888-888888888888');
const ASSIGNMENT_ACTIVE_ID = parseAssignmentId('99999999-9999-4999-8999-999999999999');
const JURISDICTION_ID = parseJurisdictionId('22222222-2222-4222-8222-222222222222');
const OTHER_JURISDICTION_ID = parseJurisdictionId('22222222-2222-4222-8222-999999999999');
const APPROVED_INCIDENT_ID = parseIncidentId('33333333-3333-4333-8333-333333333333');
const REJECT_INCIDENT_ID = parseIncidentId('44444444-4444-4444-8444-444444444444');
const DISPATCHED_INCIDENT_ID = parseIncidentId('55555555-5555-4555-8555-555555555555');
const OTHER_JURISDICTION_INCIDENT_ID = parseIncidentId('66666666-6666-4666-8666-999999999999');
const ADMIN_EMAIL = 'domain-e2e-admin@orbit.dev';
const ADMIN_PASSWORD = 'correct-horse-battery-staple!';
const ALLOWED_ORIGIN = 'https://console.orbit.dev';
const VAPI_SECRET = 'e2e-vapi-webhook-secret';
const TRACKING_SECRET = 'e2e-tracking-token-secret-at-least-32-chars!';

function getSetCookies(res: request.Response): string[] {
  const raw = res.headers['set-cookie'];
  if (Array.isArray(raw)) {
    return raw;
  }
  return typeof raw === 'string' ? [raw] : [];
}

function extractCookiePair(setCookies: readonly string[], name: string): string {
  const match = setCookies.find((entry) => entry.startsWith(`${name}=`));
  if (match === undefined) {
    throw new Error(`Missing Set-Cookie header for ${name}`);
  }
  return match.split(';')[0] ?? '';
}

function bindGrpcServer(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, boundPort) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(boundPort);
    });
  });
}

function shutdownGrpcServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.tryShutdown((error) => {
      if (error !== undefined) {
        server.forceShutdown();
      }
      resolve();
    });
  });
}

function toGrpcError(error: unknown) {
  if (error instanceof DomainError) {
    switch (error.code) {
      case 'UNAUTHORIZED':
        return createGrpcError(GrpcStatus.UNAUTHENTICATED, error.message);
      case 'FORBIDDEN':
        return createGrpcError(GrpcStatus.PERMISSION_DENIED, error.message);
      case 'NOT_FOUND':
        return createGrpcError(GrpcStatus.NOT_FOUND, error.message);
      case 'CONFLICT':
      case 'VERSION_CONFLICT':
        return createGrpcError(GrpcStatus.ABORTED, error.message);
      case 'VALIDATION_ERROR':
        return createGrpcError(GrpcStatus.INVALID_ARGUMENT, error.message);
      default:
        return createGrpcError(GrpcStatus.FAILED_PRECONDITION, error.message);
    }
  }
  return createGrpcError(
    GrpcStatus.INTERNAL,
    error instanceof Error ? error.message : 'Unexpected gRPC server error'
  );
}

function makeIncidentRecord(
  overrides: Partial<IncidentRecord> & Pick<IncidentRecord, 'id' | 'status'>
): IncidentRecord {
  const baseTime = new Date('2026-12-20T00:00:00.000Z');
  return {
    jurisdictionId: JURISDICTION_ID,
    callId: `call-${overrides.id}`,
    correlationId: parseCorrelationId(`corr-${overrides.id}`),
    callerPhone: '+14155550100',
    callerLocation: { lat: 37.7749, lng: -122.4194, address: '1 Market St, San Francisco, CA' },
    transcript: 'Smoke reported on the second floor.',
    aiClassification: 'fire',
    aiSeverity: 'high',
    aiSummary: 'Active structure fire',
    aiRecommendedDispatch: ['fire'],
    aiNotes: 'Dispatch closest engine company.',
    aiStatus: 'completed',
    adminNotes: null,
    version: 1,
    createdAt: baseTime,
    updatedAt: baseTime,
    assignments: [],
    ...overrides,
  };
}

describe('@orbit/gateway live multi-service HTTP <-> gRPC domain E2E', () => {
  let authApp: AuthGrpcApp | undefined;
  let intakeApp: IntakeGrpcApp | undefined;
  let incidentApp: IncidentGrpcApp | undefined;
  let dispatchServer: Server | undefined;
  let locationServer: Server | undefined;
  let grpcClients: GatewayGrpcClients | undefined;
  let gatewayApp: ReturnType<typeof createGatewayApp>;

  const dispatchOperations = new Map<string, dispatchV1.TriggerDispatchResponse>();
  const dispatchCalls: Array<{
    incidentId: string;
    idempotencyKey: string;
    userId: string;
    jurisdictionId: string;
  }> = [];
  let activeAssignmentResponse: dispatchV1.GetActiveAssignmentResponse = { hasActive: false };
  const activeAssignmentCalls: Array<{ responderId: string; unitId: string }> = [];
  const ackAssignmentCalls: Array<{
    assignmentId: string;
    responderId: string;
    unitId: string;
    status: string;
  }> = [];

  const responderDuty = new Map<string, { status: string; serviceType: string }>();
  const responderSeq = new Map<string, number>();
  const ingestLocationCalls: Array<{ unitId: string; seq: number }> = [];
  const nearbyCalls: Array<{
    request: locationV1.NearbyPlacesRequest;
    userId: string;
    jurisdictionId: string;
  }> = [];

  let adminCookie = '';

  beforeAll(async () => {
    const sink = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const silentLogger = (service: string) => createLogger({ service, destination: sink });

    // 1. Real auth-service
    const authRepo = new InMemoryAuthRepository();
    const passwordHash = await hashPassword(ADMIN_PASSWORD, 12);
    authRepo.seedAdmin({
      id: USER_ID,
      email: ADMIN_EMAIL,
      passwordHash,
      role: 'admin',
      jurisdictionId: JURISDICTION_ID,
      isActive: true,
    });
    authRepo.seedAdmin({
      id: parseUserId(RESPONDER_ID),
      email: 'responder-e2e@orbit.dev',
      passwordHash,
      role: 'responder',
      jurisdictionId: JURISDICTION_ID,
      isActive: true,
    });
    authRepo.seedResponderUnitId(parseUserId(RESPONDER_ID), parseUnitId('FIRE-CLAIM-01'));
    authApp = await createAuthGrpcApp({
      config: loadAuthServiceConfig({ NODE_ENV: 'test', BCRYPT_ROUNDS: '12' }),
      repository: authRepo,
      logger: silentLogger('auth-e2e'),
    });
    const authPort = await bindGrpcServer(authApp.server);

    // 2. Real intake-service
    intakeApp = await createIntakeGrpcApp({
      config: loadIntakeServiceConfig({
        DEFAULT_JURISDICTION_ID: JURISDICTION_ID,
        TRACKING_TOKEN_SECRET: TRACKING_SECRET,
      }),
      repository: new InMemoryIntakeRepository(),
      logger: silentLogger('intake-e2e'),
    });
    const intakePort = await bindGrpcServer(intakeApp.server);

    // 3. Real incident-service
    const incidentRepo = new InMemoryIncidentRepository([
      makeIncidentRecord({
        id: APPROVED_INCIDENT_ID,
        status: 'ai_analyzed',
        createdAt: new Date('2026-12-20T00:03:00.000Z'),
        updatedAt: new Date('2026-12-20T00:03:00.000Z'),
      }),
      makeIncidentRecord({
        id: REJECT_INCIDENT_ID,
        status: 'new',
        aiStatus: 'pending',
        aiClassification: null,
        aiSeverity: null,
        aiSummary: null,
        aiRecommendedDispatch: [],
        callerLocation: null,
        createdAt: new Date('2026-12-20T00:02:00.000Z'),
        updatedAt: new Date('2026-12-20T00:02:00.000Z'),
      }),
      makeIncidentRecord({
        id: OTHER_JURISDICTION_INCIDENT_ID,
        jurisdictionId: OTHER_JURISDICTION_ID,
        status: 'new',
        aiStatus: 'pending',
        aiClassification: null,
        aiSeverity: null,
        aiSummary: null,
        aiRecommendedDispatch: [],
        createdAt: new Date('2026-12-20T00:00:30.000Z'),
        updatedAt: new Date('2026-12-20T00:00:30.000Z'),
      }),
      makeIncidentRecord({
        id: DISPATCHED_INCIDENT_ID,
        status: 'dispatched',
        version: 3,
        adminNotes: 'Internal sensitive dispatch note',
        createdAt: new Date('2026-12-20T00:01:00.000Z'),
        updatedAt: new Date('2026-12-20T00:01:00.000Z'),
        assignments: [
          {
            id: ASSIGNMENT_RELEASED_ID,
            responderId: RESPONDER_ID,
            unitId: 'FIRE-RELEASED',
            serviceType: 'fire',
            status: 'cancelled',
            createdAt: new Date('2026-12-20T00:01:10.000Z'),
            releasedAt: new Date('2026-12-20T00:01:20.000Z'),
          },
          {
            id: ASSIGNMENT_ACTIVE_ID,
            responderId: RESPONDER_ID,
            unitId: 'FIRE-ACTIVE-02',
            serviceType: 'fire',
            status: 'en_route',
            createdAt: new Date('2026-12-20T00:01:30.000Z'),
            releasedAt: null,
          },
        ],
      }),
    ]);
    incidentApp = createIncidentGrpcApp({
      config: loadIncidentServiceConfig({}),
      repository: incidentRepo,
      logger: silentLogger('incident-e2e'),
    });
    const incidentPort = await bindGrpcServer(incidentApp.server);

    // 4. Wire-level DispatchService gRPC server enforcing caller claims & idempotency
    dispatchServer = new Server();
    const dispatchHandlers: dispatchV1.DispatchServiceServer = {
      triggerDispatch(call, callback) {
        try {
          const claims = requireGrpcClaims(call.metadata);
          const { incidentId, idempotencyKey, services } = call.request;
          dispatchCalls.push({
            incidentId,
            idempotencyKey,
            userId: claims.userId,
            jurisdictionId: claims.jurisdictionId,
          });
          const key = `${claims.jurisdictionId}:${incidentId}:${idempotencyKey}`;
          const existing = dispatchOperations.get(key);
          if (existing !== undefined) {
            callback(null, existing);
            return;
          }
          const created: dispatchV1.TriggerDispatchResponse = {
            dispatchOperationId: '66666666-6666-4666-8666-666666666666',
            coverage: (services.length > 0 ? services : ['fire']).map((serviceType, idx) => ({
              serviceType,
              status: serviceType === 'ambulance' ? 'uncovered' : 'assigned',
              assignedUnitId:
                serviceType === 'ambulance' ? '' : `${serviceType.toUpperCase()}-0${idx + 1}`,
            })),
          };
          dispatchOperations.set(key, created);
          callback(null, created);
        } catch (error) {
          callback(toGrpcError(error), null);
        }
      },
      acknowledgeAssignment(call, callback) {
        try {
          const claims = requireGrpcClaims(call.metadata);
          ackAssignmentCalls.push({
            assignmentId: call.request.assignmentId,
            responderId: call.request.responderId,
            unitId: call.request.unitId,
            status: call.request.status,
          });
          callback(null, {
            assignment: {
              assignmentId: call.request.assignmentId,
              incidentId: DISPATCHED_INCIDENT_ID,
              responderId: claims.userId,
              unitId: call.request.unitId,
              serviceType: 'fire',
              status: call.request.status || 'acknowledged',
              createdAt: '2026-12-20T00:01:30.000Z',
              releasedAt: '',
              incidentLat: 37.7749,
              incidentLng: -122.4194,
              incidentAddress: '1 Market St, San Francisco, CA',
              incidentSummary: 'Active structure fire',
              aiSeverity: 'high',
            },
          });
        } catch (error) {
          callback(toGrpcError(error), null);
        }
      },
      getActiveAssignment(call, callback) {
        try {
          requireGrpcClaims(call.metadata);
          activeAssignmentCalls.push({
            responderId: call.request.responderId,
            unitId: call.request.unitId,
          });
          callback(null, activeAssignmentResponse);
        } catch (error) {
          callback(toGrpcError(error), null);
        }
      },
    };
    dispatchServer.addService(dispatchV1.DispatchServiceService, dispatchHandlers);
    const dispatchPort = await bindGrpcServer(dispatchServer);

    // 5. Wire-level LocationService gRPC server including NearbyPlaces RPC
    locationServer = new Server();
    const locationHandlers: locationV1.LocationServiceServer = {
      setResponderDuty(call, callback) {
        try {
          requireGrpcClaims(call.metadata);
          const { responderId, unitId, serviceType, status } = call.request;
          responderDuty.set(unitId, { status, serviceType });
          callback(null, {
            responderId,
            unitId,
            status,
            updatedAt: '2026-12-20T00:05:00.000Z',
          });
        } catch (error) {
          callback(toGrpcError(error), null);
        }
      },
      ingestLocation(call, callback) {
        try {
          requireGrpcClaims(call.metadata);
          const { unitId, seq } = call.request;
          ingestLocationCalls.push({ unitId, seq });
          const latest = responderSeq.get(unitId) ?? 0;
          if (seq <= latest) {
            callback(null, {
              accepted: false,
              rejectionReason: 'stale_sequence',
              latestSeq: latest,
            });
            return;
          }
          responderSeq.set(unitId, seq);
          callback(null, {
            accepted: true,
            rejectionReason: '',
            latestSeq: seq,
          });
        } catch (error) {
          callback(toGrpcError(error), null);
        }
      },
      findNearestFreeCandidates(call, callback) {
        try {
          requireGrpcClaims(call.metadata);
          callback(null, { candidates: [], fallbackUsed: false });
        } catch (error) {
          callback(toGrpcError(error), null);
        }
      },
      computeRouteEta(call, callback) {
        try {
          requireGrpcClaims(call.metadata);
          callback(null, {
            durationSeconds: 312,
            distanceMeters: 2450,
            encodedPolyline: 'encoded_route_e2e',
            cached: false,
            approximate: false,
          });
        } catch (error) {
          callback(toGrpcError(error), null);
        }
      },
      nearbyPlaces(call, callback) {
        try {
          const claims = requireGrpcClaims(call.metadata);
          nearbyCalls.push({
            request: call.request,
            userId: claims.userId,
            jurisdictionId: claims.jurisdictionId,
          });
          callback(null, {
            places: [
              {
                id: 'place-hospital-1',
                name: 'SF General Hospital',
                address: '1001 Potrero Ave, San Francisco, CA',
                lat: 37.7555,
                lng: -122.4045,
                types:
                  call.request.includedTypes.length > 0 ? call.request.includedTypes : ['hospital'],
              },
            ],
          });
        } catch (error) {
          callback(toGrpcError(error), null);
        }
      },
    };
    locationServer.addService(locationV1.LocationServiceService, locationHandlers);
    const locationPort = await bindGrpcServer(locationServer);

    const gatewayConfig = loadGatewayConfig({
      NODE_ENV: 'test',
      CORS_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
      AUTH_SERVICE_ADDR: `127.0.0.1:${authPort}`,
      INTAKE_SERVICE_ADDR: `127.0.0.1:${intakePort}`,
      INCIDENT_SERVICE_ADDR: `127.0.0.1:${incidentPort}`,
      DISPATCH_SERVICE_ADDR: `127.0.0.1:${dispatchPort}`,
      LOCATION_SERVICE_ADDR: `127.0.0.1:${locationPort}`,
      GRPC_DEFAULT_DEADLINE_MS: '2500',
      VAPI_WEBHOOK_SECRET: VAPI_SECRET,
      TRACKING_TOKEN_SECRET: TRACKING_SECRET,
      DEFAULT_JURISDICTION_ID: JURISDICTION_ID,
    });

    grpcClients = createGatewayGrpcClients(gatewayConfig, { connectPhase2Services: true });
    gatewayApp = createGatewayApp({
      config: gatewayConfig,
      clients: grpcClients,
      logger: silentLogger('gateway-e2e'),
    });
  });

  afterAll(async () => {
    grpcClients?.close();
    await Promise.all([
      authApp?.shutdown(),
      intakeApp?.shutdown(),
      incidentApp?.shutdown(),
      dispatchServer !== undefined ? shutdownGrpcServer(dispatchServer) : undefined,
      locationServer !== undefined ? shutdownGrpcServer(locationServer) : undefined,
    ]);
  });

  it('enforces unauthenticated 401 and CSRF origin mismatch 403', async () => {
    const unauthIncidents = await request(gatewayApp).get('/v1/incidents');
    expect(unauthIncidents.status).toBe(401);

    const unauthNearby = await request(gatewayApp)
      .post('/v1/maps/nearby')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ lat: 37.7749, lng: -122.4194 });
    expect(unauthNearby.status).toBe(401);

    const badOrigin = await request(gatewayApp)
      .post('/v1/auth/admin/login')
      .set('Origin', 'https://evil.example.com')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
    expect(badOrigin.status).toBe(403);
  });

  it('logs in admin via auth-service, sets HttpOnly cookies, and verifies session via JWKS', async () => {
    const loginRes = await request(gatewayApp)
      .post('/v1/auth/admin/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });

    expect(loginRes.status).toBe(200);
    expect(loginRes.body.user).toEqual({
      userId: USER_ID,
      email: ADMIN_EMAIL,
      role: 'admin',
      jurisdictionId: JURISDICTION_ID,
    });

    const setCookies = getSetCookies(loginRes);
    const jwtHeader = setCookies.find((entry) => entry.startsWith('orbit_admin_jwt=')) ?? '';
    const refreshHeader =
      setCookies.find((entry) => entry.startsWith('orbit_admin_refresh=')) ?? '';
    expect(jwtHeader).toContain('HttpOnly');
    expect(refreshHeader).toContain('HttpOnly');

    adminCookie = extractCookiePair(setCookies, 'orbit_admin_jwt');

    const sessionRes = await request(gatewayApp)
      .get('/v1/auth/admin/session')
      .set('Cookie', adminCookie);
    expect(sessionRes.status).toBe(200);
    expect(sessionRes.body.user.userId).toBe(USER_ID);
  });

  it('creates caller session and ingests Vapi webhook with idempotent deduplication replay', async () => {
    const sessionRes = await request(gatewayApp)
      .post('/v1/intake/sessions')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
        jurisdictionId: JURISDICTION_ID,
        callerPhone: '+14155550199',
        callerLocation: { lat: 37.7749, lng: -122.4194, address: '100 Main St' },
      });

    expect(sessionRes.status).toBe(201);
    expect(typeof sessionRes.body.correlationId).toBe('string');
    expect(typeof sessionRes.body.trackingToken).toBe('string');

    const payload = {
      message: {
        type: 'end-of-call-report',
        call: {
          id: 'vapi-call-domain-e2e-001',
          customer: { number: '+14155550199' },
          metadata: { correlationId: sessionRes.body.correlationId },
        },
        artifact: {
          transcript: 'There is a kitchen fire at 100 Main St.',
        },
      },
    };

    const firstWebhook = await request(gatewayApp)
      .post('/v1/intake/webhooks/vapi')
      .set('x-vapi-secret', VAPI_SECRET)
      .send(payload);
    expect(firstWebhook.status).toBe(202);
    expect(firstWebhook.body.deduplicated).toBe(false);
    expect(typeof firstWebhook.body.incidentId).toBe('string');

    const replayWebhook = await request(gatewayApp)
      .post('/v1/intake/webhooks/vapi')
      .set('x-vapi-secret', VAPI_SECRET)
      .send(payload);
    expect(replayWebhook.status).toBe(202);
    expect(replayWebhook.body.deduplicated).toBe(true);
    expect(replayWebhook.body.incidentId).toBe(firstWebhook.body.incidentId);
  });

  it('lists, fetches, approves (with OCC 409 on stale version), rejects, and resolves incidents', async () => {
    const listRes = await request(gatewayApp).get('/v1/incidents').set('Cookie', adminCookie);
    expect(listRes.status).toBe(200);
    expect(listRes.body.incidents).toHaveLength(3);
    expect(listRes.body.nextCursor).toBeNull();
    const pendingListIncident = listRes.body.incidents.find(
      (entry: { id: string }) => entry.id === REJECT_INCIDENT_ID
    );
    expect(pendingListIncident).toMatchObject({
      id: REJECT_INCIDENT_ID,
      aiClassification: null,
      aiSeverity: null,
      aiSummary: null,
      callerLocation: null,
    });

    const getRes = await request(gatewayApp)
      .get(`/v1/incidents/${APPROVED_INCIDENT_ID}`)
      .set('Cookie', adminCookie);
    expect(getRes.status).toBe(200);
    expect(getRes.body.incident.id).toBe(APPROVED_INCIDENT_ID);
    expect(getRes.body.incident.version).toBe(1);
    expect(getRes.body.incident.correlationId).toBeNull();
    expect(getRes.body.incident.adminNotes).toBeNull();

    const pendingDetailRes = await request(gatewayApp)
      .get(`/v1/incidents/${REJECT_INCIDENT_ID}`)
      .set('Cookie', adminCookie);
    expect(pendingDetailRes.status).toBe(200);
    expect(pendingDetailRes.body.incident).toMatchObject({
      id: REJECT_INCIDENT_ID,
      aiClassification: null,
      aiSeverity: null,
      aiSummary: null,
      correlationId: null,
      callerLocation: null,
    });

    const dispatchedDetailRes = await request(gatewayApp)
      .get(`/v1/incidents/${DISPATCHED_INCIDENT_ID}`)
      .set('Cookie', adminCookie);
    expect(dispatchedDetailRes.status).toBe(200);
    const activeAssignmentSummary = dispatchedDetailRes.body.incident.assignments.find(
      (entry: { id: string }) => entry.id === ASSIGNMENT_ACTIVE_ID
    );
    expect(activeAssignmentSummary.releasedAt).toBeNull();

    const approveRes = await request(gatewayApp)
      .post(`/v1/incidents/${APPROVED_INCIDENT_ID}/approve`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminCookie)
      .send({ expectedVersion: 1, dispatchServices: ['fire'], notes: 'Send Engine 1' });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.incident.status).toBe('approved');
    expect(approveRes.body.incident.version).toBe(2);

    const staleApproveRes = await request(gatewayApp)
      .post(`/v1/incidents/${APPROVED_INCIDENT_ID}/approve`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminCookie)
      .send({ expectedVersion: 1, dispatchServices: ['fire'] });
    expect(staleApproveRes.status).toBe(409);

    const rejectRes = await request(gatewayApp)
      .post(`/v1/incidents/${REJECT_INCIDENT_ID}/reject`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminCookie)
      .send({ expectedVersion: 1, reason: 'Duplicate report' });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.incident.status).toBe('rejected');
    expect(rejectRes.body.incident.version).toBe(2);

    const resolveRes = await request(gatewayApp)
      .post(`/v1/incidents/${DISPATCHED_INCIDENT_ID}/resolve`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminCookie)
      .send({ expectedVersion: 3, notes: 'Cleared on scene' });
    expect(resolveRes.status).toBe(200);
    expect(resolveRes.body.incident.status).toBe('resolved');
    expect(resolveRes.body.incident.version).toBe(4);
  });

  it('triggers dispatch with Idempotency-Key header and replays idempotently over gRPC', async () => {
    const idempotencyKey = 'dispatch-e2e-key-001';

    const firstRes = await request(gatewayApp)
      .post(`/v1/incidents/${APPROVED_INCIDENT_ID}/dispatch`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminCookie)
      .set('Idempotency-Key', idempotencyKey)
      .send({ expectedIncidentVersion: 2, services: ['fire', 'ambulance'] });
    expect(firstRes.status).toBe(200);
    expect(firstRes.body.dispatchOperationId).toBe('66666666-6666-4666-8666-666666666666');
    expect(firstRes.body.incidentId).toBe(APPROVED_INCIDENT_ID);
    expect(firstRes.body.coverage).toEqual([
      { serviceType: 'fire', status: 'assigned', assignedUnitId: 'FIRE-01' },
      { serviceType: 'ambulance', status: 'uncovered', assignedUnitId: null },
    ]);

    const replayRes = await request(gatewayApp)
      .post(`/v1/incidents/${APPROVED_INCIDENT_ID}/dispatch`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminCookie)
      .set('Idempotency-Key', idempotencyKey)
      .send({ expectedIncidentVersion: 2, services: ['fire'] });
    expect(replayRes.status).toBe(200);
    expect(replayRes.body).toEqual(firstRes.body);

    expect(dispatchCalls).toHaveLength(2);
    expect(dispatchCalls[0]).toEqual({
      incidentId: APPROVED_INCIDENT_ID,
      idempotencyKey,
      userId: USER_ID,
      jurisdictionId: JURISDICTION_ID,
    });
  });

  it('handles responder duty, location ingest, route ETA, and POST /v1/maps/nearby over live LocationService gRPC', async () => {
    const dutyRes = await request(gatewayApp)
      .post('/v1/responders/me/duty')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminCookie)
      .send({
        unitId: 'FIRE-01',
        serviceType: 'fire',
        status: 'on-duty',
        phoneNumber: '+14155551234',
      });
    expect(dutyRes.status).toBe(200);
    expect(dutyRes.body.unitId).toBe('FIRE-01');
    expect(dutyRes.body.status).toBe('on-duty');
    expect(responderDuty.get('FIRE-01')).toEqual({ status: 'on-duty', serviceType: 'fire' });

    const loc1 = await request(gatewayApp)
      .post('/v1/responders/me/location')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminCookie)
      .set('x-unit-id', 'FIRE-01')
      .send({
        lat: 37.7749,
        lng: -122.4194,
        accuracy: 5,
        heading: 90,
        observedAt: '2026-12-20T00:05:00.000Z',
        seq: 1,
      });
    expect(loc1.status).toBe(202);
    expect(loc1.body).toEqual({ accepted: true, rejectionReason: '', latestSeq: 1 });

    const staleLoc = await request(gatewayApp)
      .post('/v1/responders/me/location')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminCookie)
      .set('x-unit-id', 'FIRE-01')
      .send({
        lat: 37.775,
        lng: -122.419,
        observedAt: '2026-12-20T00:04:55.000Z',
        seq: 1,
      });
    expect(staleLoc.status).toBe(202);
    expect(staleLoc.body).toEqual({
      accepted: false,
      rejectionReason: 'stale_sequence',
      latestSeq: 1,
    });

    const etaRes = await request(gatewayApp)
      .post('/v1/maps/eta')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminCookie)
      .send({
        origin: { lat: 37.7749, lng: -122.4194 },
        destination: { lat: 37.7555, lng: -122.4045 },
        incidentId: APPROVED_INCIDENT_ID,
        unitId: 'FIRE-01',
      });
    expect(etaRes.status).toBe(200);
    expect(etaRes.body).toEqual({
      durationSeconds: 312,
      distanceMeters: 2450,
      encodedPolyline: 'encoded_route_e2e',
      cached: false,
      approximate: false,
    });

    const nearbyRes = await request(gatewayApp)
      .post('/v1/maps/nearby')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminCookie)
      .send({
        lat: 37.7749,
        lng: -122.4194,
        radiusMeters: 3500,
        includedTypes: ['hospital'],
        maxResultCount: 5,
      });
    expect(nearbyRes.status).toBe(200);
    expect(nearbyRes.body).toEqual({
      places: [
        {
          id: 'place-hospital-1',
          name: 'SF General Hospital',
          address: '1001 Potrero Ave, San Francisco, CA',
          lat: 37.7555,
          lng: -122.4045,
          types: ['hospital'],
        },
      ],
    });
    expect(nearbyCalls).toHaveLength(1);
    expect(nearbyCalls[0]).toEqual({
      userId: USER_ID,
      jurisdictionId: JURISDICTION_ID,
      request: {
        lat: 37.7749,
        lng: -122.4194,
        radiusMeters: 3500,
        includedTypes: ['hospital'],
        maxResultCount: 5,
      },
    });
  });

  it('submits manual intake with CSRF protection and deduplicates retries on correlationId + transcript', async () => {
    const badOrigin = await request(gatewayApp)
      .post('/v1/intake/manual')
      .set('Origin', 'https://evil.example.com')
      .send({ transcript: 'Smoke in stairwell' });
    expect(badOrigin.status).toBe(403);

    const emptyTranscript = await request(gatewayApp)
      .post('/v1/intake/manual')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ transcript: '   ' });
    expect(emptyTranscript.status).toBe(400);

    const manualPayload = {
      transcript: 'Manual report: smoke detected on floor 4.',
      callerPhone: '+14155550177',
      callerLocation: { lat: 37.775, lng: -122.418, address: '400 Market St' },
      correlationId: 'manual-corr-e2e-001',
      jurisdictionId: JURISDICTION_ID,
    };

    const firstRes = await request(gatewayApp)
      .post('/v1/intake/manual')
      .set('Origin', ALLOWED_ORIGIN)
      .send(manualPayload);
    expect(firstRes.status).toBe(202);
    expect(firstRes.body.deduplicated).toBe(false);
    expect(firstRes.body.status).toBe('new');
    expect(typeof firstRes.body.incidentId).toBe('string');
    expect(typeof firstRes.body.trackingToken).toBe('string');

    const retryRes = await request(gatewayApp)
      .post('/v1/intake/manual')
      .set('Origin', ALLOWED_ORIGIN)
      .send(manualPayload);
    expect(retryRes.status).toBe(202);
    expect(retryRes.body.deduplicated).toBe(true);
    expect(retryRes.body.incidentId).toBe(firstRes.body.incidentId);
    expect(retryRes.body).not.toHaveProperty('trackingToken');
  });

  it('returns active responder assignment snapshot or null and requires x-unit-id when unauthenticated', async () => {
    const unauthRes = await request(gatewayApp).get('/v1/responders/me/assignment');
    expect(unauthRes.status).toBe(400);

    activeAssignmentResponse = { hasActive: false };
    const emptyRes = await request(gatewayApp)
      .get('/v1/responders/me/assignment')
      .set('Cookie', adminCookie);
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body).toEqual({ assignment: null });

    activeAssignmentResponse = {
      hasActive: true,
      assignment: {
        assignmentId: ASSIGNMENT_ACTIVE_ID,
        incidentId: DISPATCHED_INCIDENT_ID,
        responderId: USER_ID,
        unitId: 'FIRE-ACTIVE-02',
        serviceType: 'fire',
        status: 'en_route',
        createdAt: '2026-12-20T00:01:30.000Z',
        releasedAt: '',
        incidentLat: 37.7749,
        incidentLng: -122.4194,
        incidentAddress: '1 Market St, San Francisco, CA',
        incidentSummary: 'Active structure fire',
        aiSeverity: 'high',
      },
    };

    const activeRes = await request(gatewayApp)
      .get('/v1/responders/me/assignment')
      .set('Cookie', adminCookie)
      .set('x-unit-id', 'FIRE-ACTIVE-02');
    expect(activeRes.status).toBe(200);
    expect(activeRes.body).toEqual({
      assignment: {
        assignmentId: ASSIGNMENT_ACTIVE_ID,
        incidentId: DISPATCHED_INCIDENT_ID,
        unitId: 'FIRE-ACTIVE-02',
        serviceType: 'fire',
        status: 'en_route',
        callerLocation: {
          lat: 37.7749,
          lng: -122.4194,
          address: '1 Market St, San Francisco, CA',
        },
        incidentSummary: 'Active structure fire',
        aiSeverity: 'high',
        createdAt: '2026-12-20T00:01:30.000Z',
      },
    });
    expect(activeAssignmentCalls.at(-1)).toEqual({
      responderId: USER_ID,
      unitId: 'FIRE-ACTIVE-02',
    });

    activeAssignmentResponse = {
      hasActive: true,
      assignment: {
        assignmentId: ASSIGNMENT_ACTIVE_ID,
        incidentId: DISPATCHED_INCIDENT_ID,
        responderId: USER_ID,
        unitId: 'FIRE-ACTIVE-02',
        serviceType: 'fire',
        status: 'reserved',
        createdAt: '2026-12-20T00:01:30.000Z',
        releasedAt: '',
        incidentLat: 0,
        incidentLng: 0,
        incidentAddress: '',
        incidentSummary: '',
        aiSeverity: '',
      },
    };

    const noLocationRes = await request(gatewayApp)
      .get('/v1/responders/me/assignment')
      .set('Cookie', adminCookie);
    expect(noLocationRes.status).toBe(200);
    expect(noLocationRes.body.assignment.callerLocation).toBeNull();
    expect(noLocationRes.body.assignment.incidentSummary).toBeNull();
    expect(noLocationRes.body.assignment.aiSeverity).toBeNull();
  });

  it('serves redacted tracking snapshots via HS256 token, RS256 token, and admin cookie with strict auth checks', async () => {
    const hsSecretKey = new TextEncoder().encode(TRACKING_SECRET);
    const nowSec = Math.floor(Date.now() / 1000);

    const hsToken = await new SignJWT({
      incidentId: DISPATCHED_INCIDENT_ID,
      jurisdictionId: JURISDICTION_ID,
      scope: 'tracking',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(`tracking:${DISPATCHED_INCIDENT_ID}`)
      .setIssuer('orbit-auth')
      .setAudience('orbit-api')
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + 600)
      .sign(hsSecretKey);

    const wrongIncidentHsToken = await new SignJWT({
      incidentId: REJECT_INCIDENT_ID,
      jurisdictionId: JURISDICTION_ID,
      scope: 'tracking',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(`tracking:${REJECT_INCIDENT_ID}`)
      .setIssuer('orbit-auth')
      .setAudience('orbit-api')
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + 600)
      .sign(hsSecretKey);

    const expiredHsToken = await new SignJWT({
      incidentId: DISPATCHED_INCIDENT_ID,
      jurisdictionId: JURISDICTION_ID,
      scope: 'tracking',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(`tracking:${DISPATCHED_INCIDENT_ID}`)
      .setIssuer('orbit-auth')
      .setAudience('orbit-api')
      .setIssuedAt(nowSec - 120)
      .setExpirationTime(nowSec - 60)
      .sign(hsSecretKey);

    const assertRedactedSnapshot = (body: Record<string, unknown>) => {
      expect(body).toEqual({
        incidentId: DISPATCHED_INCIDENT_ID,
        status: 'resolved',
        callerLocation: {
          lat: 37.7749,
          lng: -122.4194,
          address: '1 Market St, San Francisco, CA',
        },
        aiClassification: 'fire',
        aiSeverity: 'high',
        aiSummary: 'Active structure fire',
        etaSeconds: null,
        unitLocation: null,
        assignedUnitId: 'FIRE-ACTIVE-02',
        polyline: null,
        updatedAt: expect.any(String),
      });
      expect(body).not.toHaveProperty('transcript');
      expect(body).not.toHaveProperty('callerPhone');
      expect(body).not.toHaveProperty('adminNotes');
    };

    // HS256 token via query param, x-tracking-token header, and Authorization Bearer
    const hsQueryRes = await request(gatewayApp).get(
      `/v1/tracking/${DISPATCHED_INCIDENT_ID}?token=${encodeURIComponent(hsToken)}`
    );
    expect(hsQueryRes.status).toBe(200);
    assertRedactedSnapshot(hsQueryRes.body);

    const hsHeaderRes = await request(gatewayApp)
      .get(`/v1/tracking/${DISPATCHED_INCIDENT_ID}`)
      .set('x-tracking-token', hsToken);
    expect(hsHeaderRes.status).toBe(200);
    assertRedactedSnapshot(hsHeaderRes.body);

    const hsBearerRes = await request(gatewayApp)
      .get(`/v1/tracking/${DISPATCHED_INCIDENT_ID}`)
      .set('Authorization', `Bearer ${hsToken}`);
    expect(hsBearerRes.status).toBe(200);
    assertRedactedSnapshot(hsBearerRes.body);

    // RS256 token issued by auth-service
    const issueRes = await request(gatewayApp)
      .post(`/v1/auth/tracking/${DISPATCHED_INCIDENT_ID}`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminCookie)
      .send({ ttlSeconds: 600 });
    expect(issueRes.status).toBe(200);
    const rsToken: string = issueRes.body.trackingToken;

    const rsRes = await request(gatewayApp).get(
      `/v1/tracking/${DISPATCHED_INCIDENT_ID}?token=${encodeURIComponent(rsToken)}`
    );
    expect(rsRes.status).toBe(200);
    assertRedactedSnapshot(rsRes.body);

    // Wrong incidentId -> 403 for both HS256 and RS256
    const wrongHsRes = await request(gatewayApp).get(
      `/v1/tracking/${DISPATCHED_INCIDENT_ID}?token=${encodeURIComponent(wrongIncidentHsToken)}`
    );
    expect(wrongHsRes.status).toBe(403);
    expect(wrongHsRes.body.error.code).toBe('FORBIDDEN');

    const wrongRsRes = await request(gatewayApp).get(
      `/v1/tracking/${REJECT_INCIDENT_ID}?token=${encodeURIComponent(rsToken)}`
    );
    expect(wrongRsRes.status).toBe(403);
    expect(wrongRsRes.body.error.code).toBe('FORBIDDEN');

    // Missing / bad / expired tokens -> 401
    const missingAuthRes = await request(gatewayApp).get(`/v1/tracking/${DISPATCHED_INCIDENT_ID}`);
    expect(missingAuthRes.status).toBe(401);
    expect(missingAuthRes.body.error.code).toBe('UNAUTHORIZED');

    const badTokenRes = await request(gatewayApp).get(
      `/v1/tracking/${DISPATCHED_INCIDENT_ID}?token=not-a-valid-jwt`
    );
    expect(badTokenRes.status).toBe(401);
    expect(badTokenRes.body.error.code).toBe('UNAUTHORIZED');

    const expiredRes = await request(gatewayApp).get(
      `/v1/tracking/${DISPATCHED_INCIDENT_ID}?token=${encodeURIComponent(expiredHsToken)}`
    );
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.error.code).toBe('UNAUTHORIZED');

    // Admin cookie fallback -> 200
    const cookieRes = await request(gatewayApp)
      .get(`/v1/tracking/${DISPATCHED_INCIDENT_ID}`)
      .set('Cookie', adminCookie);
    expect(cookieRes.status).toBe(200);
    assertRedactedSnapshot(cookieRes.body);
  });

  it('serves GET /v1/auth/.well-known/jwks.json publicly and forwards Vapi metadata jurisdictionId', async () => {
    const jwksRes = await request(gatewayApp).get('/v1/auth/.well-known/jwks.json');
    expect(jwksRes.status).toBe(200);
    expect(Array.isArray(jwksRes.body.keys)).toBe(true);
    expect(jwksRes.body.keys.length).toBeGreaterThan(0);

    const vapiRes = await request(gatewayApp)
      .post('/v1/intake/webhooks/vapi')
      .set('x-vapi-secret', VAPI_SECRET)
      .send({
        correlationId: 'corr-vapi-meta-jurisdiction-1',
        message: {
          type: 'end-of-call-report',
          call: {
            id: 'call-meta-jurisdiction-1',
            customer: { number: '+15550199123' },
            metadata: { jurisdictionId: JURISDICTION_ID },
          },
          artifact: { transcript: 'Caller reports fire near main plaza.' },
        },
      });
    expect(vapiRes.status).toBe(202);
  });

  it('acknowledges assignments via /v1/dispatch/assignments/:id/ack and /v1/responders/me/assignments/:id/ack', async () => {
    const dispatchAckRes = await request(gatewayApp)
      .post(`/v1/dispatch/assignments/${ASSIGNMENT_ACTIVE_ID}/ack`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminCookie)
      .set('x-unit-id', 'FIRE-ACTIVE-02')
      .send({ status: 'acknowledged' });
    expect(dispatchAckRes.status).toBe(200);
    expect(dispatchAckRes.body.assignment).toMatchObject({
      assignmentId: ASSIGNMENT_ACTIVE_ID,
      incidentId: DISPATCHED_INCIDENT_ID,
      unitId: 'FIRE-ACTIVE-02',
      status: 'acknowledged',
    });

    const responderAckRes = await request(gatewayApp)
      .post(`/v1/responders/me/assignments/${ASSIGNMENT_ACTIVE_ID}/ack`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminCookie)
      .send({ unitId: 'FIRE-ACTIVE-02', status: 'en_route' });
    expect(responderAckRes.status).toBe(200);
    expect(responderAckRes.body.assignment).toMatchObject({
      assignmentId: ASSIGNMENT_ACTIVE_ID,
      unitId: 'FIRE-ACTIVE-02',
      status: 'en_route',
    });

    expect(ackAssignmentCalls).toHaveLength(2);
    expect(ackAssignmentCalls[0]).toEqual({
      assignmentId: ASSIGNMENT_ACTIVE_ID,
      responderId: USER_ID,
      unitId: 'FIRE-ACTIVE-02',
      status: 'acknowledged',
    });
    expect(ackAssignmentCalls[1]).toEqual({
      assignmentId: ASSIGNMENT_ACTIVE_ID,
      responderId: USER_ID,
      unitId: 'FIRE-ACTIVE-02',
      status: 'en_route',
    });

    const responderLoginRes = await request(gatewayApp)
      .post('/v1/auth/admin/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'responder-e2e@orbit.dev', password: ADMIN_PASSWORD });
    expect(responderLoginRes.status).toBe(200);
    const responderCookie = extractCookiePair(getSetCookies(responderLoginRes), 'orbit_admin_jwt');

    const claimAckRes = await request(gatewayApp)
      .post(`/v1/dispatch/assignments/${ASSIGNMENT_ACTIVE_ID}/ack`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', responderCookie)
      .send({ status: 'acknowledged' });
    expect(claimAckRes.status).toBe(200);
    expect(ackAssignmentCalls.at(-1)).toEqual({
      assignmentId: ASSIGNMENT_ACTIVE_ID,
      responderId: RESPONDER_ID,
      unitId: 'FIRE-CLAIM-01',
      status: 'acknowledged',
    });

    const claimLocationRes = await request(gatewayApp)
      .post('/v1/responders/me/location')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', responderCookie)
      .send({
        lat: 37.7749,
        lng: -122.4194,
        observedAt: '2026-12-20T00:05:00.000Z',
        seq: 1,
      });
    expect(claimLocationRes.status).toBe(202);
    expect(ingestLocationCalls.at(-1)).toEqual({
      unitId: 'FIRE-CLAIM-01',
      seq: 1,
    });

    const headerOverrideLocationRes = await request(gatewayApp)
      .post('/v1/responders/me/location')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', responderCookie)
      .set('x-unit-id', 'FIRE-OVERRIDE-09')
      .send({
        lat: 37.7749,
        lng: -122.4194,
        observedAt: '2026-12-20T00:05:01.000Z',
        seq: 2,
      });
    expect(headerOverrideLocationRes.status).toBe(202);
    expect(ingestLocationCalls.at(-1)).toEqual({
      unitId: 'FIRE-OVERRIDE-09',
      seq: 2,
    });
  });

  it('rejects cross-jurisdiction and missing tracking token issuance, attaches internal token on unauthenticated RPCs, and fails closed without VAPI_WEBHOOK_SECRET in production', async () => {
    // Finding #8: cross-jurisdiction & missing incident tracking token issuance
    const crossJurisdictionRes = await request(gatewayApp)
      .post(`/v1/auth/tracking/${OTHER_JURISDICTION_INCIDENT_ID}`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminCookie)
      .send({ ttlSeconds: 600 });
    expect([403, 404]).toContain(crossJurisdictionRes.status);

    const missingIncidentRes = await request(gatewayApp)
      .post('/v1/auth/tracking/aaaaaaaa-aaaa-4aaa-8aaa-000000000000')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminCookie)
      .send({ ttlSeconds: 600 });
    expect(missingIncidentRes.status).toBe(404);

    // Finding #1: buildGrpcCallMetadata attaches internal service token for unauthenticated RPCs
    const previousSecret = process.env['INTERNAL_SERVICE_SECRET'];
    process.env['INTERNAL_SERVICE_SECRET'] = 'test-internal-service-secret';
    try {
      const metadata = buildGrpcCallMetadata({ correlationId: 'corr-unauth-rpc-1' });
      expect(metadata.get(INTERNAL_SERVICE_TOKEN_HEADER)).toEqual(['test-internal-service-secret']);
    } finally {
      if (previousSecret === undefined) {
        delete process.env['INTERNAL_SERVICE_SECRET'];
      } else {
        process.env['INTERNAL_SERVICE_SECRET'] = previousSecret;
      }
    }

    // Finding #16: production config rejects missing VAPI_WEBHOOK_SECRET
    expect(() =>
      loadGatewayConfig({
        NODE_ENV: 'production',
        CORS_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
      })
    ).toThrow(/VAPI_WEBHOOK_SECRET/);

    // Finding #16: defense-in-depth runtime check fails closed if secret is unset in production
    const prodConfigWithoutSecret = {
      ...loadGatewayConfig({
        NODE_ENV: 'test',
        CORS_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
      }),
      nodeEnv: 'production' as const,
      vapiWebhookSecret: undefined,
    };
    if (grpcClients === undefined) {
      throw new Error('Expected grpcClients to be initialized');
    }
    const failClosedApp = createGatewayApp({
      config: prodConfigWithoutSecret,
      clients: grpcClients,
      logger: createLogger({ service: 'gateway-vapi-fail-closed', level: 'silent' }),
    });
    const webhookRes = await request(failClosedApp).post('/v1/intake/webhooks/vapi').send({
      type: 'end-of-call-report',
      callId: 'call-prod-no-secret',
      transcript: 'Fire on 5th street',
    });
    expect(webhookRes.status).toBe(401);
    expect(webhookRes.body.error.code).toBe('UNAUTHORIZED');
  });
});
