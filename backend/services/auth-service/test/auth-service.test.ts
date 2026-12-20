import { generateKeyPairSync } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  INTERNAL_SERVICE_TOKEN_HEADER,
  createGrpcClaimsMetadata,
  createJwksVerifier,
} from '@orbit/auth-middleware';
import { parseIncidentId, parseJurisdictionId, parseUnitId, parseUserId } from '@orbit/contracts';
import { createLogger } from '@orbit/observability';
import {
  GrpcStatus,
  Metadata,
  ORBIT_METADATA_KEYS,
  ServerCredentials,
  authV1,
  credentials,
  healthV1,
  type ServiceError,
} from '@orbit/proto';
import { createAuthGrpcApp, type AuthGrpcApp } from '../src/app.js';
import { loadAuthServiceConfig, type AuthServiceConfig } from '../src/config/index.js';
import {
  InMemoryAuthRepository,
  PrismaAuthRepository,
  type AuthPrismaClient,
  type AuthPrismaTx,
} from '../src/models/auth-repository.js';
import { hashPassword, loadOrGenerateRsaKeyPair } from '../src/utils/crypto.js';

const USER_ID = parseUserId('11111111-1111-4111-8111-111111111111');
const JURISDICTION_ID = parseJurisdictionId('22222222-2222-4222-8222-222222222222');
const INCIDENT_ID = parseIncidentId('33333333-3333-4333-8333-333333333333');
const OTHER_INCIDENT_ID = parseIncidentId('44444444-4444-4444-8444-444444444444');
const ADMIN_EMAIL = 'dispatcher@orbit.dev';
const VALID_PASSWORD = 'correct-horse-battery-staple!';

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

describe('@orbit/auth-service gRPC microservice', () => {
  let config: AuthServiceConfig;
  let repository: InMemoryAuthRepository;
  let app: AuthGrpcApp;
  let authClient: authV1.AuthServiceClient;
  let healthClient: healthV1.HealthClient;
  let currentNowMs: number;
  let logLines: string[];

  beforeAll(async () => {
    currentNowMs = Date.now();
    logLines = [];
    const logDestination = new Writable({
      write(chunk, _encoding, callback) {
        logLines.push(chunk.toString());
        callback();
      },
    });

    config = loadAuthServiceConfig({
      GRPC_HOST: '127.0.0.1',
      GRPC_PORT: '0',
      BCRYPT_ROUNDS: '12',
      JWT_ISSUER: 'orbit-auth-test',
      JWT_AUDIENCE: 'orbit-api-test',
      ACCESS_TOKEN_TTL_SECONDS: '900',
      REFRESH_TOKEN_TTL_SECONDS: '604800',
      TRACKING_TOKEN_TTL_SECONDS: '3600',
      RSA_KEY_ID: 'orbit-test-key-1',
    });

    repository = new InMemoryAuthRepository();
    const passwordHash = await hashPassword(VALID_PASSWORD, config.bcryptRounds);
    repository.seedAdmin({
      id: USER_ID,
      jurisdictionId: JURISDICTION_ID,
      email: ADMIN_EMAIL,
      passwordHash,
      role: 'supervisor',
      isActive: true,
    });

    app = await createAuthGrpcApp({
      config,
      repository,
      logger: createLogger({
        service: 'auth-service-test',
        level: 'info',
        destination: logDestination,
      }),
      nowMs: () => currentNowMs,
    });

    const boundPort = await new Promise<number>((resolve, reject) => {
      app.server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, port) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolve(port);
      });
    });

    const target = `127.0.0.1:${boundPort}`;
    authClient = new authV1.AuthServiceClient(target, credentials.createInsecure());
    healthClient = new healthV1.HealthClient(target, credentials.createInsecure());
  });

  beforeEach(() => {
    currentNowMs = Date.now();
    logLines = [];
  });

  afterAll(async () => {
    authClient.close();
    healthClient.close();
    await app.shutdown();
  });

  it('Health.Check returns SERVING for AuthService and SERVICE_UNKNOWN for unknown service', async () => {
    const defaultHealth = await unaryCall(healthClient.check.bind(healthClient), {
      service: '',
    });
    expect(defaultHealth.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVING);

    const authHealth = await unaryCall(healthClient.check.bind(healthClient), {
      service: 'orbit.auth.v1.AuthService',
    });
    expect(authHealth.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVING);

    const unknownHealth = await unaryCall(healthClient.check.bind(healthClient), {
      service: 'orbit.other.v1.Unknown',
    });
    expect(unknownHealth.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVICE_UNKNOWN);
  });

  it('LoginAdmin issues RS256 JWT verifiable via GetJwks and createJwksVerifier', async () => {
    const metadata = new Metadata();
    metadata.set(ORBIT_METADATA_KEYS.correlationId, 'corr-login-001');

    const loginRes = await unaryCall(
      authClient.loginAdmin.bind(authClient),
      {
        email: '  DISPATCHER@ORBIT.DEV ',
        password: VALID_PASSWORD,
        userAgent: 'vitest',
        ipAddress: '127.0.0.1',
      },
      metadata
    );

    expect(loginRes.accessToken.split('.')).toHaveLength(3);
    expect(loginRes.refreshToken.length).toBeGreaterThan(20);
    expect(loginRes.expiresInSeconds).toBe(900);
    expect(loginRes.refreshExpiresInSeconds).toBe(604800);
    expect(loginRes.user).toEqual({
      id: USER_ID,
      email: ADMIN_EMAIL,
      role: 'supervisor',
      jurisdictionId: JURISDICTION_ID,
    });

    const verifier = createJwksVerifier({
      getJwks: async () => unaryCall(authClient.getJwks.bind(authClient), {}),
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
    });

    const claims = await verifier.verifyAdminJwt(loginRes.accessToken);
    expect(claims.sub).toBe(USER_ID);
    expect(claims.email).toBe(ADMIN_EMAIL);
    expect(claims.role).toBe('supervisor');
    expect(claims.jurisdictionId).toBe(JURISDICTION_ID);

    const joinedLogs = logLines.join('');
    expect(joinedLogs).toContain('corr-login-001');
    expect(joinedLogs).not.toContain(VALID_PASSWORD);
    expect(joinedLogs).not.toContain(loginRes.accessToken);
  });

  it('LoginAdmin rejects bad passwords with UNAUTHENTICATED and >72 UTF-8 byte passwords with INVALID_ARGUMENT', async () => {
    await expect(
      unaryCall(authClient.loginAdmin.bind(authClient), {
        email: ADMIN_EMAIL,
        password: 'wrong-password-123',
        userAgent: 'vitest',
        ipAddress: '127.0.0.1',
      })
    ).rejects.toMatchObject({
      code: GrpcStatus.UNAUTHENTICATED,
    });

    await expect(
      unaryCall(authClient.loginAdmin.bind(authClient), {
        email: 'missing@orbit.dev',
        password: VALID_PASSWORD,
        userAgent: 'vitest',
        ipAddress: '127.0.0.1',
      })
    ).rejects.toMatchObject({
      code: GrpcStatus.UNAUTHENTICATED,
    });

    // 73 ASCII bytes -> INVALID_ARGUMENT
    await expect(
      unaryCall(authClient.loginAdmin.bind(authClient), {
        email: ADMIN_EMAIL,
        password: 'a'.repeat(73),
        userAgent: 'vitest',
        ipAddress: '127.0.0.1',
      })
    ).rejects.toMatchObject({
      code: GrpcStatus.INVALID_ARGUMENT,
    });

    // 19 4-byte emoji = 19 UTF-16 chars, 76 UTF-8 bytes -> INVALID_ARGUMENT
    await expect(
      unaryCall(authClient.loginAdmin.bind(authClient), {
        email: ADMIN_EMAIL,
        password: '🔐'.repeat(19),
        userAgent: 'vitest',
        ipAddress: '127.0.0.1',
      })
    ).rejects.toMatchObject({
      code: GrpcStatus.INVALID_ARGUMENT,
    });
  });

  it('RefreshSession rotates refresh tokens and revokes all user sessions on old token reuse', async () => {
    const loginRes = await unaryCall(authClient.loginAdmin.bind(authClient), {
      email: ADMIN_EMAIL,
      password: VALID_PASSWORD,
      userAgent: 'vitest',
      ipAddress: '127.0.0.1',
    });

    const rotatedRes = await unaryCall(authClient.refreshSession.bind(authClient), {
      refreshToken: loginRes.refreshToken,
      userAgent: 'vitest',
      ipAddress: '127.0.0.1',
    });

    expect(rotatedRes.refreshToken).not.toBe(loginRes.refreshToken);
    expect(rotatedRes.accessToken.split('.')).toHaveLength(3);
    expect(rotatedRes.user?.id).toBe(USER_ID);

    // Reusing the already-rotated old refresh token triggers reuse detection -> UNAUTHENTICATED
    await expect(
      unaryCall(authClient.refreshSession.bind(authClient), {
        refreshToken: loginRes.refreshToken,
        userAgent: 'attacker',
        ipAddress: '10.0.0.99',
      })
    ).rejects.toMatchObject({
      code: GrpcStatus.UNAUTHENTICATED,
    });

    // Reuse detection also revoked the active successor session for safety
    await expect(
      unaryCall(authClient.refreshSession.bind(authClient), {
        refreshToken: rotatedRes.refreshToken,
        userAgent: 'vitest',
        ipAddress: '127.0.0.1',
      })
    ).rejects.toMatchObject({
      code: GrpcStatus.UNAUTHENTICATED,
    });
  });

  it('Logout revokes the refresh session so subsequent refresh fails with UNAUTHENTICATED', async () => {
    const loginRes = await unaryCall(authClient.loginAdmin.bind(authClient), {
      email: ADMIN_EMAIL,
      password: VALID_PASSWORD,
      userAgent: 'vitest',
      ipAddress: '127.0.0.1',
    });

    const logoutRes = await unaryCall(authClient.logout.bind(authClient), {
      refreshToken: loginRes.refreshToken,
      userId: USER_ID,
    });
    expect(logoutRes.success).toBe(true);

    await expect(
      unaryCall(authClient.refreshSession.bind(authClient), {
        refreshToken: loginRes.refreshToken,
        userAgent: 'vitest',
        ipAddress: '127.0.0.1',
      })
    ).rejects.toMatchObject({
      code: GrpcStatus.UNAUTHENTICATED,
    });
  });

  it('IssueTrackingToken and VerifyTrackingToken enforce auth claims, jurisdiction match, and incidentId scope', async () => {
    const validIssuerMetadata = createGrpcClaimsMetadata(
      {
        userId: USER_ID,
        userRole: 'dispatcher',
        jurisdictionId: JURISDICTION_ID,
      },
      'corr-issue-tracking-001'
    );

    // Unauthenticated caller -> UNAUTHENTICATED
    await expect(
      unaryCall(authClient.issueTrackingToken.bind(authClient), {
        incidentId: INCIDENT_ID,
        jurisdictionId: JURISDICTION_ID,
        ttlSeconds: 1800,
      })
    ).rejects.toMatchObject({
      code: GrpcStatus.UNAUTHENTICATED,
    });

    // Responder role -> PERMISSION_DENIED
    await expect(
      unaryCall(
        authClient.issueTrackingToken.bind(authClient),
        {
          incidentId: INCIDENT_ID,
          jurisdictionId: JURISDICTION_ID,
          ttlSeconds: 1800,
        },
        createGrpcClaimsMetadata(
          {
            userId: USER_ID,
            userRole: 'responder',
            jurisdictionId: JURISDICTION_ID,
          },
          'corr-issue-tracking-responder'
        )
      )
    ).rejects.toMatchObject({
      code: GrpcStatus.PERMISSION_DENIED,
    });

    // Jurisdiction mismatch -> PERMISSION_DENIED
    await expect(
      unaryCall(
        authClient.issueTrackingToken.bind(authClient),
        {
          incidentId: INCIDENT_ID,
          jurisdictionId: parseJurisdictionId('99999999-9999-4999-8999-999999999999'),
          ttlSeconds: 1800,
        },
        validIssuerMetadata
      )
    ).rejects.toMatchObject({
      code: GrpcStatus.PERMISSION_DENIED,
    });

    const issued = await unaryCall(
      authClient.issueTrackingToken.bind(authClient),
      {
        incidentId: INCIDENT_ID,
        jurisdictionId: JURISDICTION_ID,
        ttlSeconds: 1800,
      },
      validIssuerMetadata
    );

    expect(issued.trackingToken.split('.')).toHaveLength(3);
    expect(issued.expiresAtUnixMs).toBeGreaterThan(currentNowMs);

    const verified = await unaryCall(authClient.verifyTrackingToken.bind(authClient), {
      trackingToken: issued.trackingToken,
      expectedIncidentId: INCIDENT_ID,
    });

    expect(verified).toEqual({
      valid: true,
      incidentId: INCIDENT_ID,
      jurisdictionId: JURISDICTION_ID,
      expiresAtUnixMs: issued.expiresAtUnixMs,
    });

    // Also verify compatibility with @orbit/auth-middleware's JWKS verifier
    const verifier = createJwksVerifier({
      getJwks: async () => unaryCall(authClient.getJwks.bind(authClient), {}),
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
    });
    const jwksVerified = await verifier.verifyTrackingToken(issued.trackingToken);
    expect(jwksVerified.incidentId).toBe(INCIDENT_ID);
    expect(jwksVerified.scope).toBe('tracking');

    await expect(
      unaryCall(authClient.verifyTrackingToken.bind(authClient), {
        trackingToken: issued.trackingToken,
        expectedIncidentId: OTHER_INCIDENT_ID,
      })
    ).rejects.toMatchObject({
      code: GrpcStatus.PERMISSION_DENIED,
    });

    // Advance time past tracking token expiration -> UNAUTHENTICATED
    currentNowMs += 1801 * 1000;
    await expect(
      unaryCall(authClient.verifyTrackingToken.bind(authClient), {
        trackingToken: issued.trackingToken,
        expectedIncidentId: INCIDENT_ID,
      })
    ).rejects.toMatchObject({
      code: GrpcStatus.UNAUTHENTICATED,
    });
  });

  it('rejects expired refresh tokens with UNAUTHENTICATED', async () => {
    const loginRes = await unaryCall(authClient.loginAdmin.bind(authClient), {
      email: ADMIN_EMAIL,
      password: VALID_PASSWORD,
      userAgent: 'vitest',
      ipAddress: '127.0.0.1',
    });

    currentNowMs += (config.refreshTokenTtlSeconds + 1) * 1000;

    await expect(
      unaryCall(authClient.refreshSession.bind(authClient), {
        refreshToken: loginRes.refreshToken,
        userAgent: 'vitest',
        ipAddress: '127.0.0.1',
      })
    ).rejects.toMatchObject({
      code: GrpcStatus.UNAUTHENTICATED,
    });
  });

  it('validates config constraints, loads PEM keypairs, and reports NOT_SERVING when health probe fails', async () => {
    expect(() => loadAuthServiceConfig({ BCRYPT_ROUNDS: '10' })).toThrow();
    expect(() => loadAuthServiceConfig({ RSA_PRIVATE_KEY_PEM: 'only-private-key' })).toThrow();

    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const loadedKeyPair = await loadOrGenerateRsaKeyPair({
      privateKeyPem: privateKey,
      publicKeyPem: publicKey,
      kid: 'pem-key-1',
    });
    expect(loadedKeyPair.publicJwk.kid).toBe('pem-key-1');
    expect(loadedKeyPair.publicJwk.alg).toBe('RS256');

    const unhealthyApp = await createAuthGrpcApp({
      config,
      repository: new InMemoryAuthRepository(),
      keyPair: loadedKeyPair,
      logger: createLogger({ service: 'auth-unhealthy', level: 'silent' }),
      checkHealth: async () => false,
    });

    const port = await new Promise<number>((resolve, reject) => {
      unhealthyApp.server.bindAsync(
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

    const unhealthyHealthClient = new healthV1.HealthClient(
      `127.0.0.1:${port}`,
      credentials.createInsecure()
    );
    try {
      const res = await unaryCall(unhealthyHealthClient.check.bind(unhealthyHealthClient), {
        service: 'orbit.auth.v1.AuthService',
      });
      expect(res.status).toBe(healthV1.HealthCheckResponse_ServingStatus.NOT_SERVING);
    } finally {
      unhealthyHealthClient.close();
      await unhealthyApp.shutdown();
    }
  });

  it('PrismaAuthRepository rotates sessions atomically and revokes all user sessions on reuse', async () => {
    const now = new Date('2026-12-19T00:00:00.000Z');
    const expiresAt = new Date('2026-12-26T00:00:00.000Z');
    const adminRow = {
      id: USER_ID,
      jurisdictionId: JURISDICTION_ID,
      email: ADMIN_EMAIL,
      passwordHash: '$2b$12$example',
      role: 'admin',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };

    const sessions = [
      {
        id: '55555555-5555-4555-8555-555555555555',
        userId: USER_ID,
        tokenHash: 'hash-1',
        expiresAt,
        revokedAt: null as Date | null,
        createdAt: now,
      },
    ];

    const prismaStub: AuthPrismaClient = {
      adminUser: {
        findFirst: async () => adminRow,
        findUnique: async () => adminRow,
      },
      refreshSession: {
        create: async (args) => {
          const created = {
            id: '66666666-6666-4666-8666-666666666666',
            userId: args.data.userId ?? USER_ID,
            tokenHash: args.data.tokenHash,
            expiresAt: args.data.expiresAt instanceof Date ? args.data.expiresAt : expiresAt,
            revokedAt: null,
            createdAt: now,
          };
          sessions.push(created);
          return created;
        },
        updateMany: async () => ({ count: 0 }),
      },
      $transaction: async (fn) => {
        const tx: AuthPrismaTx = {
          refreshSession: {
            findUnique: async (args) => {
              const found = sessions.find((s) => s.tokenHash === args.where.tokenHash);
              return found ? { ...found, user: adminRow } : null;
            },
            updateMany: async (args) => {
              let count = 0;
              for (const s of sessions) {
                const matchesId = args.where?.id === undefined || s.id === args.where.id;
                const matchesUser =
                  args.where?.userId === undefined || s.userId === args.where.userId;
                const matchesUnrevoked =
                  args.where?.revokedAt === null ? s.revokedAt === null : true;
                if (matchesId && matchesUser && matchesUnrevoked) {
                  s.revokedAt = args.data.revokedAt instanceof Date ? args.data.revokedAt : now;
                  count += 1;
                }
              }
              return { count };
            },
            create: async (args) => {
              const created = {
                id: '77777777-7777-4777-8777-777777777777',
                userId: args.data.userId ?? USER_ID,
                tokenHash: args.data.tokenHash,
                expiresAt: args.data.expiresAt instanceof Date ? args.data.expiresAt : expiresAt,
                revokedAt: null,
                createdAt: now,
              };
              sessions.push(created);
              return created;
            },
          },
        };
        return fn(tx);
      },
    };

    const prismaRepo = new PrismaAuthRepository(prismaStub);
    const foundUser = await prismaRepo.findAdminByEmail(ADMIN_EMAIL);
    expect(foundUser?.role).toBe('admin');

    const rotated = await prismaRepo.rotateRefreshSession({
      tokenHash: 'hash-1',
      newTokenHash: 'hash-2',
      newExpiresAt: expiresAt,
      now,
    });
    expect(rotated.status).toBe('rotated');

    const reused = await prismaRepo.rotateRefreshSession({
      tokenHash: 'hash-1',
      newTokenHash: 'hash-3',
      newExpiresAt: expiresAt,
      now,
    });
    expect(reused).toEqual({ status: 'revoked_reuse', userId: USER_ID });
    expect(sessions.every((s) => s.revokedAt !== null)).toBe(true);
  });

  it('embeds unitId claim in RS256 JWT when responder record exists on login and refresh', async () => {
    const responderId = parseUserId('99999999-9999-4999-8999-999999999999');
    const responderEmail = 'unit1@orbit.dev';
    const unitId = parseUnitId('UNIT-RESPONDER-01');
    const passwordHash = await hashPassword(VALID_PASSWORD, config.bcryptRounds);

    repository.seedAdmin({
      id: responderId,
      jurisdictionId: JURISDICTION_ID,
      email: responderEmail,
      passwordHash,
      role: 'responder',
      isActive: true,
    });
    repository.seedResponderUnitId(responderId, unitId);

    const loginRes = await unaryCall(authClient.loginAdmin.bind(authClient), {
      email: responderEmail,
      password: VALID_PASSWORD,
      userAgent: 'vitest',
      ipAddress: '127.0.0.1',
    });

    const verifier = createJwksVerifier({
      getJwks: async () => unaryCall(authClient.getJwks.bind(authClient), {}),
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
    });

    const loginClaims = await verifier.verifyAdminJwt(loginRes.accessToken);
    expect(loginClaims.role).toBe('responder');
    expect(loginClaims.unitId).toBe(unitId);

    const refreshRes = await unaryCall(authClient.refreshSession.bind(authClient), {
      refreshToken: loginRes.refreshToken,
      userAgent: 'vitest',
      ipAddress: '127.0.0.1',
    });
    const refreshClaims = await verifier.verifyAdminJwt(refreshRes.accessToken);
    expect(refreshClaims.role).toBe('responder');
    expect(refreshClaims.unitId).toBe(unitId);

    const prismaRepo = new PrismaAuthRepository({
      adminUser: {
        findFirst: async () => null,
        findUnique: async () => null,
      },
      responder: {
        findUnique: async (args) => {
          expect(args).toEqual({ where: { id: responderId }, select: { unitId: true } });
          return { unitId };
        },
      },
      refreshSession: {
        create: async () => {
          throw new Error('unexpected');
        },
        updateMany: async () => ({ count: 0 }),
      },
      $transaction: async () => {
        throw new Error('unexpected');
      },
    });
    expect(await prismaRepo.findResponderUnitId(responderId)).toBe(unitId);
  });

  it('rejects unauthenticated loginAdmin, refreshSession, and logout RPCs when INTERNAL_SERVICE_SECRET is set', async () => {
    const previousSecret = process.env['INTERNAL_SERVICE_SECRET'];
    const secret = 'auth-internal-service-secret-test';
    process.env['INTERNAL_SERVICE_SECRET'] = secret;
    try {
      const invalidMetadata = new Metadata();
      invalidMetadata.set(INTERNAL_SERVICE_TOKEN_HEADER, 'wrong-secret');

      const validMetadata = new Metadata();
      validMetadata.set(INTERNAL_SERVICE_TOKEN_HEADER, secret);

      await expect(
        unaryCall(authClient.loginAdmin.bind(authClient), {
          email: ADMIN_EMAIL,
          password: VALID_PASSWORD,
          userAgent: 'vitest',
          ipAddress: '127.0.0.1',
        })
      ).rejects.toMatchObject({ code: GrpcStatus.UNAUTHENTICATED });

      await expect(
        unaryCall(
          authClient.loginAdmin.bind(authClient),
          {
            email: ADMIN_EMAIL,
            password: VALID_PASSWORD,
            userAgent: 'vitest',
            ipAddress: '127.0.0.1',
          },
          invalidMetadata
        )
      ).rejects.toMatchObject({ code: GrpcStatus.UNAUTHENTICATED });

      await expect(
        unaryCall(authClient.refreshSession.bind(authClient), {
          refreshToken: 'some-refresh-token',
          userAgent: 'vitest',
          ipAddress: '127.0.0.1',
        })
      ).rejects.toMatchObject({ code: GrpcStatus.UNAUTHENTICATED });

      await expect(
        unaryCall(
          authClient.refreshSession.bind(authClient),
          {
            refreshToken: 'some-refresh-token',
            userAgent: 'vitest',
            ipAddress: '127.0.0.1',
          },
          invalidMetadata
        )
      ).rejects.toMatchObject({ code: GrpcStatus.UNAUTHENTICATED });

      await expect(
        unaryCall(authClient.logout.bind(authClient), {
          refreshToken: 'some-refresh-token',
          userId: '',
        })
      ).rejects.toMatchObject({ code: GrpcStatus.UNAUTHENTICATED });

      await expect(
        unaryCall(
          authClient.logout.bind(authClient),
          {
            refreshToken: 'some-refresh-token',
            userId: '',
          },
          invalidMetadata
        )
      ).rejects.toMatchObject({ code: GrpcStatus.UNAUTHENTICATED });

      const loginOk = await unaryCall(
        authClient.loginAdmin.bind(authClient),
        {
          email: ADMIN_EMAIL,
          password: VALID_PASSWORD,
          userAgent: 'vitest',
          ipAddress: '127.0.0.1',
        },
        validMetadata
      );
      expect(loginOk.accessToken.split('.')).toHaveLength(3);

      const refreshOk = await unaryCall(
        authClient.refreshSession.bind(authClient),
        {
          refreshToken: loginOk.refreshToken,
          userAgent: 'vitest',
          ipAddress: '127.0.0.1',
        },
        validMetadata
      );
      expect(refreshOk.accessToken.split('.')).toHaveLength(3);

      const logoutOk = await unaryCall(
        authClient.logout.bind(authClient),
        {
          refreshToken: refreshOk.refreshToken,
          userId: '',
        },
        validMetadata
      );
      expect(logoutOk.success).toBe(true);
    } finally {
      if (previousSecret === undefined) {
        delete process.env['INTERNAL_SERVICE_SECRET'];
      } else {
        process.env['INTERNAL_SERVICE_SECRET'] = previousSecret;
      }
    }
  });
});
