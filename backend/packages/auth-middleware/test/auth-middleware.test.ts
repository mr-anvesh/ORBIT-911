import express from 'express';
import request from 'supertest';
import { SignJWT, exportJWK, generateKeyPair, type JSONWebKeySet } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  isDomainError,
  parseCorrelationId,
  parseIncidentId,
  parseJurisdictionId,
  parseUnitId,
  parseUserId,
  type AdminJwtClaims,
} from '@orbit/contracts';
import {
  GrpcStatus,
  Metadata,
  ORBIT_METADATA_KEYS,
  Server,
  ServerCredentials,
  authV1,
  createGrpcError,
  credentials,
  type ServiceError,
} from '@orbit/proto';
import {
  createCookieJwtMiddleware,
  createCsrfOriginMiddleware,
  createGrpcClaimsMetadata,
  createJwksVerifier,
  extractVerifiedGrpcClaims,
  getRequestAuth,
  requireGrpcClaims,
  requireRole,
  type JwksVerifier,
} from '../src/index.js';

const USER_ID = parseUserId('11111111-1111-4111-8111-111111111111');
const JURISDICTION_ID = parseJurisdictionId('22222222-2222-4222-8222-222222222222');
const INCIDENT_ID = parseIncidentId('33333333-3333-4333-8333-333333333333');
const UNIT_ID = parseUnitId('POLICE-07');
const CORRELATION_ID = parseCorrelationId('corr-auth-test-001');
const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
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
  overrides: {
    readonly sub?: string;
    readonly email?: string;
    readonly role?: string;
    readonly jurisdictionId?: string;
    readonly jti?: string;
    readonly issuer?: string;
    readonly audience?: string;
    readonly expiresIn?: string;
  } = {}
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT({
    email: overrides.email ?? 'dispatcher@orbit.dev',
    role: overrides.role ?? 'dispatcher',
    jurisdictionId: overrides.jurisdictionId ?? JURISDICTION_ID,
    jti: overrides.jti ?? 'jti-001',
  })
    .setProtectedHeader({ alg: 'RS256', kid: key.kid })
    .setSubject(overrides.sub ?? USER_ID)
    .setIssuer(overrides.issuer ?? ISSUER)
    .setAudience(overrides.audience ?? AUDIENCE)
    .setIssuedAt(nowSec);

  return jwt.setExpirationTime(overrides.expiresIn ?? '15m').sign(key.privateKey);
}

async function signTrackingJwt(
  key: SigningKey,
  overrides: {
    readonly sub?: string;
    readonly incidentId?: string;
    readonly expiresIn?: string;
  } = {}
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  return new SignJWT({
    incidentId: overrides.incidentId ?? INCIDENT_ID,
    scope: 'tracking',
  })
    .setProtectedHeader({ alg: 'RS256', kid: key.kid })
    .setSubject(overrides.sub ?? 'caller-session-1')
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(nowSec)
    .setExpirationTime(overrides.expiresIn ?? '30m')
    .sign(key.privateKey);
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

function unaryCall<TReq, TRes>(
  fn: (
    request: TReq,
    metadata: Metadata,
    callback: (error: ServiceError | null, response: TRes) => void
  ) => void,
  payload: TReq,
  metadata: Metadata
): Promise<TRes> {
  return new Promise((resolve, reject) => {
    fn(payload, metadata, (error, response) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(response);
    });
  });
}

describe('@orbit/auth-middleware', () => {
  let primaryKey: SigningKey;
  let rotatedKey: SigningKey;

  beforeAll(async () => {
    primaryKey = await createRsaSigningKey('orbit-rsa-1');
    rotatedKey = await createRsaSigningKey('orbit-rsa-2');
  });

  describe('createJwksVerifier', () => {
    it('verifies RS256 admin JWTs and tracking tokens and caches JWKS within TTL', async () => {
      let fetchCount = 0;
      let currentTimeMs = 1_000_000;

      const verifier = createJwksVerifier({
        getJwks: async () => {
          fetchCount += 1;
          return { keys: [primaryKey.publicJwk] };
        },
        issuer: ISSUER,
        audience: AUDIENCE,
        cacheTtlMs: 60_000,
        now: () => currentTimeMs,
      });

      const adminToken = await signAdminJwt(primaryKey, { role: 'supervisor' });
      const adminClaims = await verifier.verifyAdminJwt(adminToken);

      expect(adminClaims.sub).toBe(USER_ID);
      expect(adminClaims.role).toBe('supervisor');
      expect(adminClaims.jurisdictionId).toBe(JURISDICTION_ID);
      expect(fetchCount).toBe(1);

      const trackingToken = await signTrackingJwt(primaryKey);
      const trackingClaims = await verifier.verifyTrackingToken(trackingToken);

      expect(trackingClaims.incidentId).toBe(INCIDENT_ID);
      expect(trackingClaims.scope).toBe('tracking');
      expect(fetchCount).toBe(1);

      currentTimeMs += 60_001;
      await verifier.verifyAdminJwt(adminToken);
      expect(fetchCount).toBe(2);
    });

    it('refreshes JWKS on unknown kid during key rotation', async () => {
      let activeKeys = [primaryKey.publicJwk];
      let fetchCount = 0;

      const verifier = createJwksVerifier({
        getJwks: async () => {
          fetchCount += 1;
          return { keys: activeKeys };
        },
        issuer: ISSUER,
        audience: AUDIENCE,
      });

      const firstToken = await signAdminJwt(primaryKey);
      await expect(verifier.verifyAdminJwt(firstToken)).resolves.toMatchObject({ sub: USER_ID });
      expect(fetchCount).toBe(1);

      activeKeys = [primaryKey.publicJwk, rotatedKey.publicJwk];
      const rotatedToken = await signAdminJwt(rotatedKey, { role: 'admin' });

      const rotatedClaims = await verifier.verifyAdminJwt(rotatedToken);
      expect(rotatedClaims.role).toBe('admin');
      expect(fetchCount).toBe(2);
    });

    it('rejects expired, tampered, non-RS256, and schema-invalid JWTs with UNAUTHORIZED', async () => {
      let fetchCount = 0;
      const verifier = createJwksVerifier({
        getJwks: async () => {
          fetchCount += 1;
          return { keys: [primaryKey.publicJwk] };
        },
        issuer: ISSUER,
        audience: AUDIENCE,
      });

      const expiredToken = await signAdminJwt(primaryKey, { expiresIn: '-10s' });
      await expect(verifier.verifyAdminJwt(expiredToken)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        httpStatus: 401,
      });

      const validToken = await signAdminJwt(primaryKey);
      const [header, payload, signature] = validToken.split('.');
      const tamperedToken = `${header}.${payload}.${signature?.slice(0, -4)}AAAA`;

      await expect(verifier.verifyAdminJwt(tamperedToken)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        httpStatus: 401,
      });
      // Known kid with invalid signature must not trigger a JWKS refresh.
      expect(fetchCount).toBe(1);

      const hs256Token = await new SignJWT({
        email: 'admin@orbit.dev',
        role: 'admin',
        jurisdictionId: JURISDICTION_ID,
        jti: 'jti-hs',
      })
        .setProtectedHeader({ alg: 'HS256', kid: primaryKey.kid })
        .setSubject(USER_ID)
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setIssuedAt()
        .setExpirationTime('15m')
        .sign(new TextEncoder().encode('shared-secret-must-fail-rs256'));

      await expect(verifier.verifyAdminJwt(hs256Token)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });

      const badClaimsToken = await signAdminJwt(primaryKey, { sub: 'not-a-uuid' });
      try {
        await verifier.verifyAdminJwt(badClaimsToken);
        expect.fail('Expected schema-invalid token to be rejected');
      } catch (error) {
        expect(isDomainError(error)).toBe(true);
        if (isDomainError(error)) {
          expect(error.code).toBe('UNAUTHORIZED');
        }
      }
    });
  });

  describe('Express cookie-JWT, CSRF Origin, and RBAC middleware', () => {
    let verifier: JwksVerifier;
    let app: express.Express;

    beforeAll(() => {
      verifier = createJwksVerifier({
        getJwks: async () => ({ keys: [primaryKey.publicJwk] }),
        issuer: ISSUER,
        audience: AUDIENCE,
      });

      app = express();
      app.use(express.json());
      app.use(
        createCsrfOriginMiddleware({
          allowedOrigins: ['https://console.orbit.dev', 'http://localhost:5173/'],
          skipPaths: ['/v1/webhooks/vapi'],
        })
      );

      app.post('/v1/webhooks/vapi', (_req, res) => {
        res.status(202).json({ accepted: true });
      });

      app.post('/v1/webhooks/vapi-admin', (_req, res) => {
        res.status(200).json({ ok: true });
      });

      const requireCookieAuth = createCookieJwtMiddleware({ verifier });

      app.get('/v1/incidents', requireCookieAuth, (req, res) => {
        const auth = getRequestAuth(req);
        res.status(200).json({
          userId: req.orbitAuth?.sub,
          role: auth?.role,
          jurisdictionId: auth?.jurisdictionId,
        });
      });

      app.post(
        '/v1/incidents/:id/approve',
        requireCookieAuth,
        requireRole('admin', 'supervisor'),
        (req, res) => {
          res.status(200).json({
            approvedBy: getRequestAuth(req)?.sub,
            incidentId: req.params.id,
          });
        }
      );

      // Route verifying req.cookies fallback precedence without Cookie header
      app.get(
        '/v1/custom-cookie-check',
        (req, _res, next) => {
          const headerVal = req.get('x-injected-cookie');
          if (headerVal !== undefined) {
            req.cookies = { custom_jwt: headerVal };
          }
          next();
        },
        createCookieJwtMiddleware({ cookieName: 'custom_jwt', verifier }),
        (req, res) => {
          res.status(200).json({ sub: req.orbitAuth?.sub });
        }
      );

      // Route testing requireRole without prior auth middleware
      app.get('/v1/unauthenticated-role-check', requireRole('admin'), (_req, res) => {
        res.status(200).json({ ok: true });
      });
    });

    it('accepts a valid RS256 orbit_admin_jwt cookie and attaches req.orbitAuth', async () => {
      const token = await signAdminJwt(primaryKey, { role: 'dispatcher' });

      const response = await request(app)
        .get('/v1/incidents')
        .set('Cookie', `other=1; orbit_admin_jwt=${encodeURIComponent(token)}; theme=dark`);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        userId: USER_ID,
        role: 'dispatcher',
        jurisdictionId: JURISDICTION_ID,
      });
    });

    it('supports pre-parsed req.cookies and custom cookieName', async () => {
      const token = await signAdminJwt(primaryKey, { role: 'admin' });

      const response = await request(app)
        .get('/v1/custom-cookie-check')
        .set('x-injected-cookie', token);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ sub: USER_ID });
    });

    it('returns 401 UNAUTHORIZED when cookie is missing, expired, or tampered', async () => {
      const missingRes = await request(app).get('/v1/incidents');
      expect(missingRes.status).toBe(401);
      expect(missingRes.body.error.code).toBe('UNAUTHORIZED');

      const expiredToken = await signAdminJwt(primaryKey, { expiresIn: '-5s' });
      const expiredRes = await request(app)
        .get('/v1/incidents')
        .set('Cookie', `orbit_admin_jwt=${expiredToken}`);
      expect(expiredRes.status).toBe(401);
      expect(expiredRes.body.error.code).toBe('UNAUTHORIZED');

      const validToken = await signAdminJwt(primaryKey);
      const tamperedRes = await request(app)
        .get('/v1/incidents')
        .set('Cookie', `orbit_admin_jwt=${validToken}tampered`);
      expect(tamperedRes.status).toBe(401);
      expect(tamperedRes.body.error.code).toBe('UNAUTHORIZED');
    });

    it('enforces role-based authorization with 403 FORBIDDEN', async () => {
      const dispatcherToken = await signAdminJwt(primaryKey, { role: 'dispatcher' });
      const forbiddenRes = await request(app)
        .post(`/v1/incidents/${INCIDENT_ID}/approve`)
        .set('Origin', 'https://console.orbit.dev')
        .set('Cookie', `orbit_admin_jwt=${dispatcherToken}`);

      expect(forbiddenRes.status).toBe(403);
      expect(forbiddenRes.body.error.code).toBe('FORBIDDEN');

      const supervisorToken = await signAdminJwt(primaryKey, { role: 'supervisor' });
      const allowedRes = await request(app)
        .post(`/v1/incidents/${INCIDENT_ID}/approve`)
        .set('Origin', 'http://localhost:5173')
        .set('Cookie', `orbit_admin_jwt=${supervisorToken}`);

      expect(allowedRes.status).toBe(200);
      expect(allowedRes.body).toEqual({
        approvedBy: USER_ID,
        incidentId: INCIDENT_ID,
      });

      const unauthRoleRes = await request(app).get('/v1/unauthenticated-role-check');
      expect(unauthRoleRes.status).toBe(401);
      expect(unauthRoleRes.body.error.code).toBe('UNAUTHORIZED');
    });

    it('enforces CSRF Origin/Referer checks on mutating methods and skips safe/webhook routes', async () => {
      const adminToken = await signAdminJwt(primaryKey, { role: 'admin' });

      // Missing Origin and Referer on POST -> 403 FORBIDDEN
      const missingOriginRes = await request(app)
        .post(`/v1/incidents/${INCIDENT_ID}/approve`)
        .set('Cookie', `orbit_admin_jwt=${adminToken}`);
      expect(missingOriginRes.status).toBe(403);
      expect(missingOriginRes.body.error.code).toBe('FORBIDDEN');

      // Disallowed Origin -> 403 FORBIDDEN
      const badOriginRes = await request(app)
        .post(`/v1/incidents/${INCIDENT_ID}/approve`)
        .set('Origin', 'https://evil.example')
        .set('Cookie', `orbit_admin_jwt=${adminToken}`);
      expect(badOriginRes.status).toBe(403);
      expect(badOriginRes.body.error.code).toBe('FORBIDDEN');

      // Null Origin -> 403 FORBIDDEN
      const nullOriginRes = await request(app)
        .post(`/v1/incidents/${INCIDENT_ID}/approve`)
        .set('Origin', 'null')
        .set('Cookie', `orbit_admin_jwt=${adminToken}`);
      expect(nullOriginRes.status).toBe(403);
      expect(nullOriginRes.body.error.code).toBe('FORBIDDEN');

      // Disallowed Origin even with allowed Referer -> 403 FORBIDDEN
      const conflictingHeadersRes = await request(app)
        .post(`/v1/incidents/${INCIDENT_ID}/approve`)
        .set('Origin', 'https://evil.example')
        .set('Referer', 'https://console.orbit.dev/dashboard')
        .set('Cookie', `orbit_admin_jwt=${adminToken}`);
      expect(conflictingHeadersRes.status).toBe(403);

      // Missing Origin with allowed Referer -> allowed
      const validRefererRes = await request(app)
        .post(`/v1/incidents/${INCIDENT_ID}/approve`)
        .set('Referer', 'https://console.orbit.dev/incidents/123')
        .set('Cookie', `orbit_admin_jwt=${adminToken}`);
      expect(validRefererRes.status).toBe(200);

      // Webhook route skips CSRF Origin check
      const webhookRes = await request(app).post('/v1/webhooks/vapi').send({ event: 'call' });
      expect(webhookRes.status).toBe(202);
      expect(webhookRes.body).toEqual({ accepted: true });

      // Similar non-skipped prefix still requires Origin
      const nonWebhookRes = await request(app).post('/v1/webhooks/vapi-admin');
      expect(nonWebhookRes.status).toBe(403);
    });
  });

  describe('gRPC metadata claims extraction and RBAC', () => {
    let server: Server;
    let authClient: authV1.AuthServiceClient;

    beforeAll(async () => {
      server = new Server();

      const authImpl: authV1.AuthServiceServer = {
        loginAdmin(_call, callback) {
          callback(createGrpcError(GrpcStatus.UNIMPLEMENTED, 'unused'));
        },
        refreshSession(_call, callback) {
          callback(createGrpcError(GrpcStatus.UNIMPLEMENTED, 'unused'));
        },
        logout(call, callback) {
          try {
            requireGrpcClaims(call.metadata, ['admin', 'supervisor']);
            callback(null, { success: true });
          } catch (error) {
            callback(toServiceError(error));
          }
        },
        getJwks(_call, callback) {
          callback(createGrpcError(GrpcStatus.UNIMPLEMENTED, 'unused'));
        },
        issueTrackingToken(call, callback) {
          try {
            const claims = requireGrpcClaims(call.metadata);
            callback(null, {
              trackingToken: `trk_${claims.jurisdictionId}`,
              expiresAtUnixMs: 1_900_000_000_000,
            });
          } catch (error) {
            callback(toServiceError(error));
          }
        },
        verifyTrackingToken(_call, callback) {
          callback(createGrpcError(GrpcStatus.UNIMPLEMENTED, 'unused'));
        },
      };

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

      authClient = new authV1.AuthServiceClient(`127.0.0.1:${port}`, credentials.createInsecure());
    });

    afterAll(async () => {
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

    it('creates, extracts, and validates gRPC caller metadata using @orbit/contracts and @orbit/proto', () => {
      const adminClaims: AdminJwtClaims = {
        sub: USER_ID,
        email: 'supervisor@orbit.dev',
        role: 'supervisor',
        jurisdictionId: JURISDICTION_ID,
        jti: 'jti-grpc-1',
        iat: 1_700_000_000,
        exp: 1_700_000_900,
      };

      const metadata = createGrpcClaimsMetadata(adminClaims, CORRELATION_ID, TRACEPARENT);
      expect(metadata.get(ORBIT_METADATA_KEYS.userId)).toEqual([USER_ID]);
      expect(metadata.get(ORBIT_METADATA_KEYS.userRole)).toEqual(['supervisor']);
      expect(metadata.get(ORBIT_METADATA_KEYS.jurisdictionId)).toEqual([JURISDICTION_ID]);
      expect(metadata.get(ORBIT_METADATA_KEYS.correlationId)).toEqual([CORRELATION_ID]);
      expect(metadata.get(ORBIT_METADATA_KEYS.traceparent)).toEqual([TRACEPARENT]);

      const extracted = extractVerifiedGrpcClaims(metadata);
      expect(extracted).toEqual({
        userId: USER_ID,
        userRole: 'supervisor',
        jurisdictionId: JURISDICTION_ID,
        correlationId: CORRELATION_ID,
        traceparent: TRACEPARENT,
      });

      const unitMeta = createGrpcClaimsMetadata(
        {
          userId: USER_ID,
          userRole: 'responder',
          jurisdictionId: JURISDICTION_ID,
          unitId: UNIT_ID,
        },
        CORRELATION_ID
      );
      expect(requireGrpcClaims(unitMeta, ['responder'])).toEqual({
        userId: USER_ID,
        userRole: 'responder',
        jurisdictionId: JURISDICTION_ID,
        unitId: UNIT_ID,
        correlationId: CORRELATION_ID,
      });
    });

    it('throws UNAUTHENTICATED on missing or malformed metadata claims and PERMISSION_DENIED on role mismatch', () => {
      expect(() => requireGrpcClaims(new Metadata())).toThrowError(
        expect.objectContaining({ code: GrpcStatus.UNAUTHENTICATED })
      );

      const badUserId = new Metadata();
      badUserId.set(ORBIT_METADATA_KEYS.userId, 'not-a-uuid');
      badUserId.set(ORBIT_METADATA_KEYS.userRole, 'admin');
      badUserId.set(ORBIT_METADATA_KEYS.jurisdictionId, JURISDICTION_ID);

      expect(() => extractVerifiedGrpcClaims(badUserId)).toThrowError(
        expect.objectContaining({ code: GrpcStatus.UNAUTHENTICATED })
      );

      const badRole = new Metadata();
      badRole.set(ORBIT_METADATA_KEYS.userId, USER_ID);
      badRole.set(ORBIT_METADATA_KEYS.userRole, 'superadmin');
      badRole.set(ORBIT_METADATA_KEYS.jurisdictionId, JURISDICTION_ID);

      expect(() => extractVerifiedGrpcClaims(badRole)).toThrowError(
        expect.objectContaining({ code: GrpcStatus.UNAUTHENTICATED })
      );

      const dispatcherMeta = createGrpcClaimsMetadata(
        {
          userId: USER_ID,
          userRole: 'dispatcher',
          jurisdictionId: JURISDICTION_ID,
        },
        CORRELATION_ID
      );

      expect(() => requireGrpcClaims(dispatcherMeta, ['admin', 'supervisor'])).toThrowError(
        expect.objectContaining({ code: GrpcStatus.PERMISSION_DENIED })
      );
    });

    it('enforces metadata auth and RBAC across a live gRPC server call', async () => {
      await expect(
        unaryCall(
          authClient.issueTrackingToken.bind(authClient),
          { incidentId: INCIDENT_ID, jurisdictionId: JURISDICTION_ID, ttlSeconds: 600 },
          new Metadata()
        )
      ).rejects.toMatchObject({ code: GrpcStatus.UNAUTHENTICATED });

      const dispatcherMetadata = createGrpcClaimsMetadata(
        {
          userId: USER_ID,
          userRole: 'dispatcher',
          jurisdictionId: JURISDICTION_ID,
        },
        CORRELATION_ID
      );

      const issued = await unaryCall(
        authClient.issueTrackingToken.bind(authClient),
        { incidentId: INCIDENT_ID, jurisdictionId: JURISDICTION_ID, ttlSeconds: 600 },
        dispatcherMetadata
      );
      expect(issued.trackingToken).toBe(`trk_${JURISDICTION_ID}`);

      await expect(
        unaryCall(
          authClient.logout.bind(authClient),
          { refreshToken: 'r', userId: USER_ID },
          dispatcherMetadata
        )
      ).rejects.toMatchObject({ code: GrpcStatus.PERMISSION_DENIED });

      const adminMetadata = createGrpcClaimsMetadata(
        {
          userId: USER_ID,
          userRole: 'admin',
          jurisdictionId: JURISDICTION_ID,
        },
        CORRELATION_ID
      );

      const logoutRes = await unaryCall(
        authClient.logout.bind(authClient),
        { refreshToken: 'r', userId: USER_ID },
        adminMetadata
      );
      expect(logoutRes.success).toBe(true);
    });
  });
});
