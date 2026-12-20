import request from 'supertest';
import { SignJWT, exportJWK, generateKeyPair, type JSONWebKeySet } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractVerifiedGrpcClaims, requireGrpcClaims } from '@orbit/auth-middleware';
import {
  parseCorrelationId,
  parseIncidentId,
  parseJurisdictionId,
  parseUserId,
} from '@orbit/contracts';
import { createLogger } from '@orbit/observability';
import {
  GrpcStatus,
  Server,
  ServerCredentials,
  authV1,
  createGrpcError,
  credentials,
  healthV1,
  type ServiceError,
} from '@orbit/proto';
import { createGatewayApp, type GatewayRedisClient } from '../src/app.js';
import { loadGatewayConfig, type GatewayConfig } from '../src/config/index.js';
import {
  wrapAuthServiceClient,
  type DispatchGatewayClient,
  type GatewayGrpcClients,
  type GrpcCallContext,
  type IncidentGatewayClient,
  type LocationGatewayClient,
} from '../src/services/grpc-clients.js';

const USER_ID = parseUserId('11111111-1111-4111-8111-111111111111');
const JURISDICTION_ID = parseJurisdictionId('22222222-2222-4222-8222-222222222222');
const INCIDENT_ID = parseIncidentId('33333333-3333-4333-8333-333333333333');
const CORRELATION_ID = parseCorrelationId('corr-gateway-test-001');
const ALLOWED_ORIGIN = 'https://console.orbit.dev';
const ISSUER = 'https://auth.orbit.test';
const AUDIENCE = 'orbit-gateway';

interface SigningKey {
  readonly kid: string;
  readonly privateKey: CryptoKey;
  readonly publicJwk: JSONWebKeySet['keys'][number];
}

async function createRsaSigningKey(kid: string): Promise<SigningKey> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const publicJwk = await exportJWK(publicKey);
  return {
    kid,
    privateKey,
    publicJwk: {
      ...publicJwk,
      kid,
      use: 'sig',
      alg: 'RS256',
    },
  };
}

async function signAdminJwt(
  key: SigningKey,
  role: 'admin' | 'dispatcher' | 'supervisor' | 'responder' = 'dispatcher'
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  return new SignJWT({
    email: `${role}@orbit.dev`,
    role,
    jurisdictionId: JURISDICTION_ID,
    jti: `jti-${role}`,
  })
    .setProtectedHeader({ alg: 'RS256', kid: key.kid })
    .setSubject(USER_ID)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(nowSec)
    .setExpirationTime('15m')
    .sign(key.privateKey);
}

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

function createTestConfig(overrides: Partial<Record<string, string>> = {}): GatewayConfig {
  return loadGatewayConfig({
    NODE_ENV: 'test',
    CORS_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
    JWT_ISSUER: ISSUER,
    JWT_AUDIENCE: AUDIENCE,
    GRPC_DEFAULT_DEADLINE_MS: '1500',
    RATE_LIMIT_MAX_REQUESTS: '50',
    RATE_LIMIT_WINDOW_MS: '60000',
    ...overrides,
  });
}

function toServiceError(error: unknown): ServiceError {
  if (error instanceof Error && 'code' in error && typeof error.code === 'number') {
    return error as ServiceError;
  }
  return createGrpcError(
    GrpcStatus.INTERNAL,
    error instanceof Error ? error.message : 'Unexpected gRPC error'
  );
}

describe('@orbit/gateway integration', () => {
  let signingKey: SigningKey;
  let grpcServer: Server;
  let rawAuthClient: authV1.AuthServiceClient;
  let rawHealthClient: healthV1.HealthClient;
  let authGatewayClient: ReturnType<typeof wrapAuthServiceClient>;
  let lastAuthMetadataClaims: ReturnType<typeof extractVerifiedGrpcClaims> | undefined;
  let lastLogoutRefreshToken: string | undefined;
  let healthServing = true;

  const silentLogger = createLogger({ service: 'orbit-gateway-test', level: 'silent' });

  beforeAll(async () => {
    signingKey = await createRsaSigningKey('orbit-gateway-key-1');
    grpcServer = new Server();

    const healthImpl: healthV1.HealthServer = {
      check(_call, callback) {
        callback(null, {
          status: healthServing
            ? healthV1.HealthCheckResponse_ServingStatus.SERVING
            : healthV1.HealthCheckResponse_ServingStatus.NOT_SERVING,
        });
      },
      watch(call) {
        call.write({ status: healthV1.HealthCheckResponse_ServingStatus.SERVING });
        call.end();
      },
    };

    const authImpl: authV1.AuthServiceServer = {
      async loginAdmin(call, callback) {
        try {
          lastAuthMetadataClaims = extractVerifiedGrpcClaims(call.metadata);
          if (call.request.email === 'slow@orbit.dev') {
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
          if (call.request.password !== 'correct-horse-battery') {
            callback(createGrpcError(GrpcStatus.UNAUTHENTICATED, 'Invalid email or password'));
            return;
          }
          const accessToken = await signAdminJwt(signingKey, 'admin');
          callback(null, {
            accessToken,
            refreshToken: 'refresh-token-initial',
            expiresInSeconds: 900,
            refreshExpiresInSeconds: 7 * 24 * 60 * 60,
            user: {
              id: USER_ID,
              email: call.request.email,
              role: 'admin',
              jurisdictionId: JURISDICTION_ID,
            },
          });
        } catch (error) {
          callback(toServiceError(error));
        }
      },

      async refreshSession(call, callback) {
        try {
          if (call.request.refreshToken !== 'refresh-token-initial') {
            callback(createGrpcError(GrpcStatus.UNAUTHENTICATED, 'Invalid refresh token'));
            return;
          }
          const accessToken = await signAdminJwt(signingKey, 'admin');
          callback(null, {
            accessToken,
            refreshToken: 'refresh-token-rotated',
            expiresInSeconds: 900,
            refreshExpiresInSeconds: 7 * 24 * 60 * 60,
            user: {
              id: USER_ID,
              email: 'admin@orbit.dev',
              role: 'admin',
              jurisdictionId: JURISDICTION_ID,
            },
          });
        } catch (error) {
          callback(toServiceError(error));
        }
      },

      logout(call, callback) {
        lastLogoutRefreshToken = call.request.refreshToken;
        callback(null, { success: true });
      },

      getJwks(_call, callback) {
        const jwk = signingKey.publicJwk;
        callback(null, {
          keys: [
            {
              kty: jwk.kty ?? 'RSA',
              use: typeof jwk.use === 'string' ? jwk.use : 'sig',
              kid: typeof jwk.kid === 'string' ? jwk.kid : signingKey.kid,
              alg: typeof jwk.alg === 'string' ? jwk.alg : 'RS256',
              n: typeof jwk.n === 'string' ? jwk.n : '',
              e: typeof jwk.e === 'string' ? jwk.e : 'AQAB',
            },
          ],
        });
      },

      issueTrackingToken(call, callback) {
        try {
          lastAuthMetadataClaims = requireGrpcClaims(call.metadata, [
            'admin',
            'dispatcher',
            'supervisor',
          ]);
          callback(null, {
            trackingToken: `trk_${call.request.incidentId}_token`,
            expiresAtUnixMs: Date.now() + call.request.ttlSeconds * 1000,
          });
        } catch (error) {
          callback(toServiceError(error));
        }
      },

      verifyTrackingToken(_call, callback) {
        callback(createGrpcError(GrpcStatus.UNIMPLEMENTED, 'unused'));
      },
    };

    grpcServer.addService(healthV1.HealthService, healthImpl);
    grpcServer.addService(authV1.AuthServiceService, authImpl);

    const port = await new Promise<number>((resolve, reject) => {
      grpcServer.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (err, boundPort) => {
        if (err !== null) {
          reject(err);
          return;
        }
        resolve(boundPort);
      });
    });

    const target = `127.0.0.1:${port}`;
    rawAuthClient = new authV1.AuthServiceClient(target, credentials.createInsecure());
    rawHealthClient = new healthV1.HealthClient(target, credentials.createInsecure());
    authGatewayClient = wrapAuthServiceClient(rawAuthClient, 1500);
  });

  afterAll(async () => {
    rawAuthClient.close();
    rawHealthClient.close();
    await new Promise<void>((resolve) => {
      grpcServer.tryShutdown((err) => {
        if (err !== undefined) {
          grpcServer.forceShutdown();
        }
        resolve();
      });
    });
  });

  function buildClients(overrides: Partial<GatewayGrpcClients> = {}): GatewayGrpcClients {
    return {
      auth: authGatewayClient,
      checkHealth: () =>
        new Promise<boolean>((resolve) => {
          rawHealthClient.check({ service: 'orbit.auth.v1.AuthService' }, (err, res) => {
            resolve(
              err === null && res.status === healthV1.HealthCheckResponse_ServingStatus.SERVING
            );
          });
        }),
      ...overrides,
    };
  }

  it('serves /healthz, /readyz, and /metrics with security and correlation headers', async () => {
    const app = createGatewayApp({
      config: createTestConfig(),
      clients: buildClients(),
      logger: silentLogger,
    });

    const healthRes = await request(app).get('/healthz').set('X-Correlation-Id', CORRELATION_ID);
    expect(healthRes.status).toBe(200);
    expect(healthRes.body).toEqual({ status: 'ok', service: 'orbit-gateway' });
    expect(healthRes.headers['x-correlation-id']).toBe(CORRELATION_ID);
    expect(healthRes.headers['content-security-policy']).toContain('https://maps.googleapis.com');
    expect(healthRes.headers['content-security-policy']).toContain('wss://api.vapi.ai');

    const readyRes = await request(app).get('/readyz');
    expect(readyRes.status).toBe(200);
    expect(readyRes.body).toEqual({
      status: 'ready',
      checks: { authGrpc: 'ok', redis: 'disabled' },
    });

    healthServing = false;
    const unreadyRes = await request(app).get('/readyz');
    expect(unreadyRes.status).toBe(503);
    expect(unreadyRes.body).toEqual({
      status: 'not_ready',
      checks: { authGrpc: 'unhealthy', redis: 'disabled' },
    });
    healthServing = true;

    const metricsRes = await request(app).get('/metrics');
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.headers['content-type']).toContain('text/plain');
    expect(metricsRes.text).toContain('http_request_duration_seconds');
  });

  it('logs in via gRPC AuthService, sets HttpOnly cookies, verifies session via JWKS, refreshes, and logs out', async () => {
    const app = createGatewayApp({
      config: createTestConfig(),
      clients: buildClients(),
      logger: silentLogger,
    });

    const loginRes = await request(app)
      .post('/v1/auth/admin/login')
      .set('Origin', ALLOWED_ORIGIN)
      .set('X-Correlation-Id', CORRELATION_ID)
      .send({
        email: 'admin@orbit.dev',
        password: 'correct-horse-battery',
      });

    expect(loginRes.status).toBe(200);
    expect(loginRes.body.user).toEqual({
      userId: USER_ID,
      email: 'admin@orbit.dev',
      role: 'admin',
      jurisdictionId: JURISDICTION_ID,
    });
    expect(loginRes.body.accessToken).toBeUndefined();
    expect(loginRes.body.refreshToken).toBeUndefined();
    expect(lastAuthMetadataClaims?.correlationId).toBe(CORRELATION_ID);
    expect(lastAuthMetadataClaims?.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

    const setCookies = getSetCookies(loginRes);
    const jwtCookieHeader = setCookies.find((c) => c.startsWith('orbit_admin_jwt='));
    const refreshCookieHeader = setCookies.find((c) => c.startsWith('orbit_admin_refresh='));

    expect(jwtCookieHeader).toContain('HttpOnly');
    expect(jwtCookieHeader).toContain('SameSite=Lax');
    expect(jwtCookieHeader).toContain('Path=/');
    expect(jwtCookieHeader).toContain('Max-Age=900');

    expect(refreshCookieHeader).toContain('HttpOnly');
    expect(refreshCookieHeader).toContain('SameSite=Strict');
    expect(refreshCookieHeader).toMatch(/;\s*Path=\/v1\/auth\/admin(?:;|$)/);
    expect(refreshCookieHeader).toContain('Max-Age=604800');

    const jwtCookiePair = extractCookiePair(setCookies, 'orbit_admin_jwt');
    const refreshCookiePair = extractCookiePair(setCookies, 'orbit_admin_refresh');

    const sessionRes = await request(app)
      .get('/v1/auth/admin/session')
      .set('Cookie', jwtCookiePair);

    expect(sessionRes.status).toBe(200);
    expect(sessionRes.body).toEqual({
      user: {
        userId: USER_ID,
        email: 'admin@orbit.dev',
        role: 'admin',
        jurisdictionId: JURISDICTION_ID,
      },
    });

    const unauthSession = await request(app).get('/v1/auth/admin/session');
    expect(unauthSession.status).toBe(401);

    const trackingRes = await request(app)
      .post(`/v1/auth/tracking/${INCIDENT_ID}`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', jwtCookiePair)
      .send({ ttlSeconds: 1800 });

    expect(trackingRes.status).toBe(200);
    expect(trackingRes.body.trackingToken).toBe(`trk_${INCIDENT_ID}_token`);
    expect(trackingRes.body.incidentId).toBe(INCIDENT_ID);
    expect(lastAuthMetadataClaims?.userId).toBe(USER_ID);
    expect(lastAuthMetadataClaims?.userRole).toBe('admin');

    const refreshRes = await request(app)
      .post('/v1/auth/admin/refresh')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', refreshCookiePair);

    expect(refreshRes.status).toBe(200);
    const rotatedCookies = getSetCookies(refreshRes);
    expect(extractCookiePair(rotatedCookies, 'orbit_admin_refresh')).toBe(
      'orbit_admin_refresh=refresh-token-rotated'
    );

    const logoutRes = await request(app)
      .post('/v1/auth/admin/logout')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', `${jwtCookiePair}; ${refreshCookiePair}`);

    expect(logoutRes.status).toBe(200);
    expect(logoutRes.body).toEqual({ success: true });
    expect(lastLogoutRefreshToken).toBe('refresh-token-initial');
    const clearedCookies = getSetCookies(logoutRes);
    expect(clearedCookies.some((c) => c.startsWith('orbit_admin_jwt=;'))).toBe(true);
    expect(clearedCookies.some((c) => c.startsWith('orbit_admin_refresh=;'))).toBe(true);
  });

  it('enforces CSRF Origin checks on mutating routes and rejects untrusted origins with 403', async () => {
    const app = createGatewayApp({
      config: createTestConfig(),
      clients: buildClients(),
      logger: silentLogger,
    });

    const badOriginRes = await request(app)
      .post('/v1/auth/admin/login')
      .set('Origin', 'https://attacker.example')
      .send({ email: 'admin@orbit.dev', password: 'correct-horse-battery' });

    expect(badOriginRes.status).toBe(403);
    expect(badOriginRes.body.error.code).toBe('FORBIDDEN');

    const missingOriginRes = await request(app)
      .post('/v1/auth/admin/login')
      .send({ email: 'admin@orbit.dev', password: 'correct-horse-battery' });

    expect(missingOriginRes.status).toBe(403);
    expect(missingOriginRes.body.error.code).toBe('FORBIDDEN');

    // Webhook route skips CSRF origin check and returns 501 when IntakeService is not yet connected
    const webhookRes = await request(app).post('/v1/intake/webhooks/vapi').send({
      type: 'end-of-call-report',
      callId: 'call-123',
      transcript: 'Fire on 5th street',
    });
    expect(webhookRes.status).toBe(501);

    // Non-end-of-call-report Vapi lifecycle events are acknowledged and ignored cleanly
    const statusUpdateRes = await request(app)
      .post('/v1/intake/webhooks/vapi')
      .send({
        message: {
          type: 'status-update',
          call: { id: 'call-123' },
        },
      });
    expect(statusUpdateRes.status).toBe(200);
    expect(statusUpdateRes.body).toEqual({ ignored: true, eventType: 'status-update' });

    // Real Vapi web call payloads with null recordingUrl/customer.number and analysis.summary pass validation
    const webCallSummaryRes = await request(app)
      .post('/v1/intake/webhooks/vapi')
      .send({
        message: {
          type: 'end-of-call-report',
          artifact: { transcript: null, recordingUrl: null },
          analysis: { summary: 'Caller reported smoke in hallway' },
          call: { id: 'call-web-123', customer: { number: null } },
        },
      });
    expect(webCallSummaryRes.status).toBe(501);
    expect(webhookRes.body.error.code).toBe('NOT_IMPLEMENTED');
  });

  it.each([
    {
      message: {
        type: 'end-of-call-report',
        call: { id: 'dispatch-call', type: 'outboundPhoneCall' },
        transcript: 'Smoke reported at a warehouse',
      },
    },
    {
      type: 'end-of-call-report',
      call: {
        id: 'dispatch-call',
        metadata: { attemptId: 'dispatch-attempt', assignmentId: 'dispatch-assignment' },
      },
      transcript: 'Smoke reported at a warehouse',
    },
  ])('does not send outbound dispatch reports to intake', async (report) => {
    const app = createGatewayApp({
      config: createTestConfig(),
      clients: buildClients(),
      logger: silentLogger,
    });

    const response = await request(app).post('/v1/intake/webhooks/vapi').send(report);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ignored: true, eventType: 'end-of-call-report' });
  });

  it('returns 400 VALIDATION_ERROR on invalid Zod request bodies, queries, and params', async () => {
    const app = createGatewayApp({
      config: createTestConfig(),
      clients: buildClients(),
      logger: silentLogger,
    });

    const badLoginRes = await request(app)
      .post('/v1/auth/admin/login')
      .set('Origin', ALLOWED_ORIGIN)
      .set('X-Correlation-Id', CORRELATION_ID)
      .send({ email: 'not-an-email', password: '' });

    expect(badLoginRes.status).toBe(400);
    expect(badLoginRes.body.error.code).toBe('VALIDATION_ERROR');
    expect(badLoginRes.body.error.correlationId).toBe(CORRELATION_ID);

    const token = await signAdminJwt(signingKey, 'dispatcher');

    const badParamRes = await request(app)
      .get('/v1/incidents/not-a-uuid')
      .set('Cookie', `orbit_admin_jwt=${token}`);

    expect(badParamRes.status).toBe(400);
    expect(badParamRes.body.error.code).toBe('VALIDATION_ERROR');

    const badQueryRes = await request(app)
      .get('/v1/incidents?limit=999')
      .set('Cookie', `orbit_admin_jwt=${token}`);

    expect(badQueryRes.status).toBe(400);
    expect(badQueryRes.body.error.code).toBe('VALIDATION_ERROR');

    const badApproveRes = await request(app)
      .post(`/v1/incidents/${INCIDENT_ID}/approve`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', `orbit_admin_jwt=${token}`)
      .send({ expectedVersion: 0 });

    expect(badApproveRes.status).toBe(400);
    expect(badApproveRes.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('translates gRPC DEADLINE_EXCEEDED -> 504 and FAILED_PRECONDITION -> 409', async () => {
    const tightDeadlineClient = wrapAuthServiceClient(rawAuthClient, 40);

    const incidentStub: IncidentGatewayClient = {
      listIncidents: async () => ({ incidents: [], nextCursor: '', hasMore: false }),
      getIncident: async () => {
        throw createGrpcError(GrpcStatus.NOT_FOUND, 'Incident not found');
      },
      approveIncident: async () => {
        throw createGrpcError(
          GrpcStatus.FAILED_PRECONDITION,
          'Incident version mismatch (expected 1, actual 2)'
        );
      },
      rejectIncident: async () => {
        throw createGrpcError(GrpcStatus.ABORTED, 'Concurrent state transition aborted');
      },
      resolveIncident: async () => {
        throw createGrpcError(GrpcStatus.DEADLINE_EXCEEDED, 'Upstream deadline exceeded');
      },
    };

    const app = createGatewayApp({
      config: createTestConfig({ GRPC_DEFAULT_DEADLINE_MS: '40' }),
      clients: buildClients({
        auth: tightDeadlineClient,
        incident: incidentStub,
      }),
      logger: silentLogger,
    });

    // Real gRPC deadline expiration on slow LoginAdmin -> 504 TIMEOUT
    const deadlineRes = await request(app)
      .post('/v1/auth/admin/login')
      .set('Origin', ALLOWED_ORIGIN)
      .set('X-Correlation-Id', CORRELATION_ID)
      .send({ email: 'slow@orbit.dev', password: 'correct-horse-battery' });

    expect(deadlineRes.status).toBe(504);
    expect(deadlineRes.body.error).toMatchObject({
      code: 'TIMEOUT',
      correlationId: CORRELATION_ID,
    });

    const token = await signAdminJwt(signingKey, 'supervisor');

    // FAILED_PRECONDITION -> 409
    const conflictRes = await request(app)
      .post(`/v1/incidents/${INCIDENT_ID}/approve`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', `orbit_admin_jwt=${token}`)
      .send({ expectedVersion: 1 });

    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.error.code).toBe('PRECONDITION_FAILED');
    expect(conflictRes.body.error.message).toContain('version mismatch');

    // ABORTED -> 409
    const abortedRes = await request(app)
      .post(`/v1/incidents/${INCIDENT_ID}/reject`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', `orbit_admin_jwt=${token}`)
      .send({ expectedVersion: 1, reason: 'Duplicate report' });

    expect(abortedRes.status).toBe(409);
    expect(abortedRes.body.error.code).toBe('VERSION_CONFLICT');

    // NOT_FOUND -> 404
    const notFoundRes = await request(app)
      .get(`/v1/incidents/${INCIDENT_ID}`)
      .set('Cookie', `orbit_admin_jwt=${token}`);

    expect(notFoundRes.status).toBe(404);
    expect(notFoundRes.body.error.code).toBe('NOT_FOUND');

    // DEADLINE_EXCEEDED -> 504
    const resolveTimeoutRes = await request(app)
      .post(`/v1/incidents/${INCIDENT_ID}/resolve`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', `orbit_admin_jwt=${token}`)
      .send({ expectedVersion: 2 });

    expect(resolveTimeoutRes.status).toBe(504);
    expect(resolveTimeoutRes.body.error.code).toBe('TIMEOUT');

    // Verify metadata propagation on a successful Phase 2 call
    let observedCtx: GrpcCallContext | undefined;
    const recordingIncidentStub: IncidentGatewayClient = {
      ...incidentStub,
      listIncidents: async (_req, ctx) => {
        observedCtx = ctx;
        return { incidents: [], nextCursor: '', hasMore: false };
      },
    };
    const recordingApp = createGatewayApp({
      config: createTestConfig(),
      clients: buildClients({ incident: recordingIncidentStub }),
      logger: silentLogger,
    });
    const listRes = await request(recordingApp)
      .get('/v1/incidents')
      .set('Cookie', `orbit_admin_jwt=${token}`)
      .set('X-Correlation-Id', CORRELATION_ID);

    expect(listRes.status).toBe(200);
    expect(observedCtx?.correlationId).toBe(CORRELATION_ID);
    expect(observedCtx?.caller?.sub).toBe(USER_ID);
    expect(observedCtx?.caller?.role).toBe('supervisor');
  });

  it('enforces rate limits with 429 RATE_LIMITED in memory and via Redis checkRateLimit', async () => {
    const app = createGatewayApp({
      config: createTestConfig({
        RATE_LIMIT_MAX_REQUESTS: '2',
        RATE_LIMIT_WINDOW_MS: '60000',
      }),
      clients: buildClients(),
      logger: silentLogger,
    });

    const first = await request(app)
      .post('/v1/auth/admin/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'admin@orbit.dev', password: 'wrong' });
    expect(first.status).toBe(401);
    expect(first.headers['x-ratelimit-limit']).toBe('2');
    expect(first.headers['x-ratelimit-remaining']).toBe('1');

    const second = await request(app)
      .post('/v1/auth/admin/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'admin@orbit.dev', password: 'wrong' });
    expect(second.status).toBe(401);
    expect(second.headers['x-ratelimit-remaining']).toBe('0');

    const third = await request(app)
      .post('/v1/auth/admin/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'admin@orbit.dev', password: 'wrong' });
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('RATE_LIMITED');
    expect(third.headers['retry-after']).toBeDefined();

    // Also verify @orbit/redis checkRateLimit integration
    let evalCallCount = 0;
    const redisStub: GatewayRedisClient = {
      ping: async () => 'PONG',
      eval: async () => {
        evalCallCount += 1;
        return [0, 2, 0, Date.now() + 5000, 5000];
      },
    };

    const redisApp = createGatewayApp({
      config: createTestConfig({ RATE_LIMIT_MAX_REQUESTS: '2' }),
      clients: buildClients(),
      redis: redisStub,
      logger: silentLogger,
    });

    const redisBlocked = await request(redisApp)
      .post('/v1/auth/admin/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'admin@orbit.dev', password: 'wrong' });

    expect(evalCallCount).toBe(1);
    expect(redisBlocked.status).toBe(429);
    expect(redisBlocked.body.error.code).toBe('RATE_LIMITED');

    // Redis transient error fails open instead of breaking traffic
    const failingRedisStub: GatewayRedisClient = {
      ping: async () => 'PONG',
      eval: async () => {
        throw new Error('Redis connection refused');
      },
    };
    const failOpenApp = createGatewayApp({
      config: createTestConfig({ RATE_LIMIT_MAX_REQUESTS: '2' }),
      clients: buildClients(),
      redis: failingRedisStub,
      logger: silentLogger,
    });
    const failOpenRes = await request(failOpenApp)
      .post('/v1/auth/admin/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'admin@orbit.dev', password: 'wrong' });
    expect(failOpenRes.status).toBe(401);
  });

  it('routes dispatch, responder, and maps endpoints with RBAC, Idempotency-Key, and 501 fallback', async () => {
    const dispatchStub: DispatchGatewayClient = {
      triggerDispatch: async (req) => ({
        dispatchOperationId: '44444444-4444-4444-8444-444444444444',
        coverage: [
          {
            serviceType: req.services[0] ?? 'police',
            status: 'reserved',
            assignedUnitId: `UNIT-${req.idempotencyKey}`,
          },
        ],
      }),
      acknowledgeAssignment: async () => ({}),
      getActiveAssignment: async () => ({ hasActive: false }),
    };

    const locationStub: LocationGatewayClient = {
      ingestLocation: async (req) => ({
        accepted: true,
        rejectionReason: '',
        latestSeq: req.seq,
      }),
      findNearestFreeCandidates: async () => ({ candidates: [], fallbackUsed: false }),
      computeRouteEta: async () => ({
        durationSeconds: 180,
        distanceMeters: 1400,
        encodedPolyline: 'abc123',
        cached: true,
        approximate: false,
      }),
      setResponderDuty: async (req) => ({
        responderId: req.responderId,
        unitId: req.unitId,
        status: req.status,
        updatedAt: '2026-12-19T00:00:00.000Z',
      }),
    };

    const app = createGatewayApp({
      config: createTestConfig(),
      clients: buildClients({
        dispatch: dispatchStub,
        location: locationStub,
      }),
      logger: silentLogger,
    });

    const dispatcherToken = await signAdminJwt(signingKey, 'dispatcher');
    const responderToken = await signAdminJwt(signingKey, 'responder');

    // Dispatch accepts Idempotency-Key header when body omits idempotencyKey
    const dispatchRes = await request(app)
      .post(`/v1/incidents/${INCIDENT_ID}/dispatch`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', `orbit_admin_jwt=${dispatcherToken}`)
      .set('Idempotency-Key', 'idem-dispatch-001')
      .send({ expectedIncidentVersion: 2, services: ['police'] });

    expect(dispatchRes.status).toBe(200);
    expect(dispatchRes.body.coverage[0].assignedUnitId).toBe('UNIT-idem-dispatch-001');

    // Responder GPS ingestion & duty toggle
    const locRes = await request(app)
      .post('/v1/responders/me/location')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', `orbit_admin_jwt=${responderToken}`)
      .send({
        lat: 37.7749,
        lng: -122.4194,
        observedAt: '2026-12-19T00:00:00.000Z',
        seq: 42,
      });
    expect(locRes.status).toBe(202);
    expect(locRes.body).toEqual({ accepted: true, rejectionReason: '', latestSeq: 42 });

    const dutyRes = await request(app)
      .post('/v1/responders/me/duty')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', `orbit_admin_jwt=${responderToken}`)
      .send({
        unitId: 'POLICE-07',
        serviceType: 'police',
        status: 'on-duty',
        phoneNumber: '+14155551234',
      });
    expect(dutyRes.status).toBe(200);
    expect(dutyRes.body.unitId).toBe('POLICE-07');
    expect(dutyRes.body.standalone).toBe(false);

    // Maps ETA succeeds, nearby returns 501 when LocationService.nearbyPlaces is not connected
    const etaRes = await request(app)
      .post('/v1/maps/eta')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', `orbit_admin_jwt=${dispatcherToken}`)
      .send({
        origin: { lat: 37.7749, lng: -122.4194 },
        destination: { lat: 37.7849, lng: -122.4094 },
      });
    expect(etaRes.status).toBe(200);
    expect(etaRes.body.durationSeconds).toBe(180);

    const nearbyRes = await request(app)
      .post('/v1/maps/nearby')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', `orbit_admin_jwt=${dispatcherToken}`)
      .send({ lat: 37.7749, lng: -122.4194 });
    expect(nearbyRes.status).toBe(501);
    expect(nearbyRes.body.error.code).toBe('NOT_IMPLEMENTED');

    // Unmatched route returns 404 NOT_FOUND JSON
    const missingRoute = await request(app).get('/v1/does-not-exist');
    expect(missingRoute.status).toBe(404);
    expect(missingRoute.body.error.code).toBe('NOT_FOUND');
  });

  it('allows responder duty, location, assignment, and ack endpoints without a cookie when unitId is provided', async () => {
    const capturedResponderIds: string[] = [];

    const dispatchStub: DispatchGatewayClient = {
      triggerDispatch: async () => ({
        dispatchOperationId: '44444444-4444-4444-8444-444444444444',
        coverage: [],
      }),
      acknowledgeAssignment: async (req) => {
        capturedResponderIds.push(req.responderId);
        return {
          assignment: {
            assignmentId: req.assignmentId,
            incidentId: INCIDENT_ID,
            unitId: req.unitId,
            serviceType: 'police',
            status: req.status,
            incidentLat: 0,
            incidentLng: 0,
            incidentAddress: '',
            createdAt: '2026-12-20T00:00:00.000Z',
            incidentSummary: 'Test',
            aiSeverity: 'high',
          },
        };
      },
      getActiveAssignment: async (req) => {
        capturedResponderIds.push(req.responderId);
        return { hasActive: false };
      },
    };

    const locationStub: LocationGatewayClient = {
      ingestLocation: async (req) => {
        capturedResponderIds.push(req.responderId);
        return { accepted: true, rejectionReason: '', latestSeq: req.seq };
      },
      findNearestFreeCandidates: async () => ({ candidates: [], fallbackUsed: false }),
      computeRouteEta: async () => ({
        durationSeconds: 0,
        distanceMeters: 0,
        encodedPolyline: '',
        cached: false,
        approximate: false,
      }),
      setResponderDuty: async (req) => {
        if (req.responderId === USER_ID) {
          throw createGrpcError(
            GrpcStatus.ALREADY_EXISTS,
            'Responder is already registered to a different unit'
          );
        }
        capturedResponderIds.push(req.responderId);
        return {
          responderId: req.responderId,
          unitId: req.unitId,
          status: req.status,
          updatedAt: '2026-12-20T00:00:00.000Z',
        };
      },
    };

    const app = createGatewayApp({
      config: createTestConfig({ DEFAULT_JURISDICTION_ID: JURISDICTION_ID }),
      clients: buildClients({ dispatch: dispatchStub, location: locationStub }),
      logger: silentLogger,
    });

    const operatorToken = await signAdminJwt(signingKey, 'admin');
    const testDuty = {
      unitId: 'ALPHA-1',
      serviceType: 'police',
      status: 'on-duty',
      phoneNumber: '+12025550101',
    };
    const operatorDuty = await request(app)
      .post('/v1/responders/me/duty')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', `orbit_admin_jwt=${operatorToken}`)
      .send(testDuty);
    expect(operatorDuty.status).toBe(409);
    expect(operatorDuty.body.error.details).toEqual({ useStandaloneResponder: true });

    const responderToken = await signAdminJwt(signingKey, 'responder');
    const responderDuty = await request(app)
      .post('/v1/responders/me/duty')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', `orbit_admin_jwt=${responderToken}`)
      .send(testDuty);
    expect(responderDuty.status).toBe(409);
    expect(responderDuty.body.error.details).toBeUndefined();

    const onDutyRes = await request(app)
      .post('/v1/responders/me/duty')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
        unitId: 'ALPHA-1',
        serviceType: 'police',
        status: 'on-duty',
        phoneNumber: '+919457740019',
      });
    expect(onDutyRes.status).toBe(200);
    expect(onDutyRes.body.unitId).toBe('ALPHA-1');
    expect(onDutyRes.body.status).toBe('on-duty');
    expect(onDutyRes.body.standalone).toBe(true);

    const locRes = await request(app)
      .post('/v1/responders/me/location')
      .set('Origin', ALLOWED_ORIGIN)
      .set('X-Unit-Id', 'ALPHA-1')
      .send({
        lat: 28.6139,
        lng: 77.209,
        observedAt: '2026-12-20T00:00:00.000Z',
        seq: 1,
      });
    expect(locRes.status).toBe(202);
    expect(locRes.body).toEqual({ accepted: true, rejectionReason: '', latestSeq: 1 });

    const assignRes = await request(app)
      .get('/v1/responders/me/assignment')
      .set('Origin', ALLOWED_ORIGIN)
      .set('X-Unit-Id', 'ALPHA-1');
    expect(assignRes.status).toBe(200);
    expect(assignRes.body).toEqual({ assignment: null });

    const ackRes = await request(app)
      .post('/v1/dispatch/assignments/55555555-5555-4555-8555-555555555555/ack')
      .set('Origin', ALLOWED_ORIGIN)
      .set('X-Unit-Id', 'ALPHA-1')
      .send({ accepted: true });
    expect(ackRes.status).toBe(200);
    expect(ackRes.body.assignment.status).toBe('acknowledged');

    const offDutyRes = await request(app)
      .post('/v1/responders/me/duty')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', 'orbit_admin_jwt=stale-invalid-token')
      .send({
        unitId: 'ALPHA-1',
        serviceType: 'police',
        status: 'off-duty',
      });
    expect(offDutyRes.status).toBe(200);
    expect(offDutyRes.body.status).toBe('off-duty');

    expect(capturedResponderIds).toHaveLength(5);
    expect(capturedResponderIds[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(new Set(capturedResponderIds).size).toBe(1);

    // Location ingestion without cookie and without X-Unit-Id fails validation clearly
    const missingUnitLocRes = await request(app)
      .post('/v1/responders/me/location')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
        lat: 28.6139,
        lng: 77.209,
        observedAt: '2026-12-20T00:00:00.000Z',
        seq: 1,
      });
    expect(missingUnitLocRes.status).toBe(400);
  });
});
