import request from 'supertest';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InMemoryAuthRepository,
  createAuthGrpcApp,
  hashPassword,
  loadAuthServiceConfig,
  type AuthGrpcApp,
} from '@orbit/auth-service';
import { parseIncidentId, parseJurisdictionId, parseUserId } from '@orbit/contracts';
import { createLogger } from '@orbit/observability';
import { ServerCredentials } from '@orbit/proto';
import { createGatewayApp } from '../src/app.js';
import { loadGatewayConfig } from '../src/config/index.js';
import { createGatewayGrpcClients, type GatewayGrpcClients } from '../src/services/grpc-clients.js';

const USER_ID = parseUserId('11111111-1111-4111-8111-111111111111');
const JURISDICTION_ID = parseJurisdictionId('22222222-2222-4222-8222-222222222222');
const INCIDENT_ID = parseIncidentId('33333333-3333-4333-8333-333333333333');
const ADMIN_EMAIL = 'e2e-admin@orbit.dev';
const ADMIN_PASSWORD = 'correct-horse-battery-staple!';
const ALLOWED_ORIGIN = 'https://console.orbit.dev';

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

function bindAuthServer(authApp: AuthGrpcApp): Promise<number> {
  return new Promise((resolve, reject) => {
    authApp.server.bindAsync(
      '127.0.0.1:0',
      ServerCredentials.createInsecure(),
      (error, boundPort) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolve(boundPort);
      }
    );
  });
}

describe('@orbit/gateway <-> @orbit/auth-service live gRPC E2E', () => {
  let authApp: AuthGrpcApp | undefined;
  let grpcClients: GatewayGrpcClients | undefined;
  let gatewayApp: ReturnType<typeof createGatewayApp>;

  beforeAll(async () => {
    const sink = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const authLogger = createLogger({ service: 'auth-service-e2e', destination: sink });
    const gatewayLogger = createLogger({ service: 'gateway-e2e', destination: sink });

    const repository = new InMemoryAuthRepository();
    const passwordHash = await hashPassword(ADMIN_PASSWORD, 12);
    repository.seedAdmin({
      id: USER_ID,
      email: ADMIN_EMAIL,
      passwordHash,
      role: 'admin',
      jurisdictionId: JURISDICTION_ID,
      isActive: true,
    });

    const authConfig = loadAuthServiceConfig({
      NODE_ENV: 'test',
      BCRYPT_ROUNDS: '12',
    });

    authApp = await createAuthGrpcApp({
      config: authConfig,
      repository,
      logger: authLogger,
    });

    const boundPort = await bindAuthServer(authApp);
    const gatewayConfig = loadGatewayConfig({
      NODE_ENV: 'test',
      CORS_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
      AUTH_SERVICE_ADDR: `127.0.0.1:${boundPort}`,
      GRPC_DEFAULT_DEADLINE_MS: '2500',
    });

    grpcClients = createGatewayGrpcClients(gatewayConfig);
    gatewayApp = createGatewayApp({
      config: gatewayConfig,
      clients: grpcClients,
      logger: gatewayLogger,
    });
  });

  afterAll(async () => {
    grpcClients?.close();
    if (authApp !== undefined) {
      await authApp.shutdown();
    }
  });

  it('authenticates end-to-end over gRPC: readyz -> login -> session -> tracking token -> refresh rotation & reuse detection -> logout', async () => {
    const readyRes = await request(gatewayApp).get('/readyz');
    expect(readyRes.status).toBe(200);
    expect(readyRes.body).toEqual({
      status: 'ready',
      checks: {
        authGrpc: 'ok',
        redis: 'disabled',
      },
    });

    const badLoginRes = await request(gatewayApp)
      .post('/v1/auth/admin/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: ADMIN_EMAIL, password: 'wrong-password' });
    expect(badLoginRes.status).toBe(401);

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

    const loginCookies = getSetCookies(loginRes);
    const jwtCookie = extractCookiePair(loginCookies, 'orbit_admin_jwt');
    const refreshCookie = extractCookiePair(loginCookies, 'orbit_admin_refresh');
    const refreshCookieHeader =
      loginCookies.find((entry) => entry.startsWith('orbit_admin_refresh=')) ?? '';
    expect(refreshCookieHeader).toMatch(/;\s*Path=\/v1\/auth\/admin(?:;|$)/);

    const sessionRes = await request(gatewayApp)
      .get('/v1/auth/admin/session')
      .set('Cookie', jwtCookie);
    expect(sessionRes.status).toBe(200);
    expect(sessionRes.body).toEqual({
      user: {
        userId: USER_ID,
        email: ADMIN_EMAIL,
        role: 'admin',
        jurisdictionId: JURISDICTION_ID,
      },
    });

    const trackingRes = await request(gatewayApp)
      .post(`/v1/auth/tracking/${INCIDENT_ID}`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', jwtCookie)
      .send({ ttlSeconds: 600 });
    expect(trackingRes.status).toBe(200);
    expect(trackingRes.body.incidentId).toBe(INCIDENT_ID);
    expect(typeof trackingRes.body.trackingToken).toBe('string');

    const refreshRes = await request(gatewayApp)
      .post('/v1/auth/admin/refresh')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', refreshCookie);
    expect(refreshRes.status).toBe(200);
    const rotatedCookies = getSetCookies(refreshRes);
    const nextJwtCookie = extractCookiePair(rotatedCookies, 'orbit_admin_jwt');
    const nextRefreshCookie = extractCookiePair(rotatedCookies, 'orbit_admin_refresh');
    expect(nextRefreshCookie).not.toBe(refreshCookie);

    const reuseRes = await request(gatewayApp)
      .post('/v1/auth/admin/refresh')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', refreshCookie);
    expect(reuseRes.status).toBe(401);

    const logoutRes = await request(gatewayApp)
      .post('/v1/auth/admin/logout')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', `${nextJwtCookie}; ${nextRefreshCookie}`);
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.body).toEqual({ success: true });

    const refreshAfterLogout = await request(gatewayApp)
      .post('/v1/auth/admin/refresh')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', nextRefreshCookie);
    expect(refreshAfterLogout.status).toBe(401);
  });
});
