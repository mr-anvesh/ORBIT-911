import {
  DomainError,
  parseIncidentId,
  parseJurisdictionId,
  parseUserId,
  type IncidentId,
  type JurisdictionId,
  type UnitId,
  type UserId,
  type UserRole,
} from '@orbit/contracts';
import type { AuthServiceConfig } from '../config/index.js';
import type { AuthRepository } from '../models/auth-repository.js';
import {
  assertPasswordByteLength,
  generateRefreshToken,
  hashPassword,
  hashRefreshToken,
  signAdminAccessJwt,
  signTrackingJwt,
  verifyPassword,
  verifyTrackingJwt,
  type AuthKeyPair,
  type PublicJwk,
} from '../utils/crypto.js';

export interface LoginAdminInput {
  readonly email: string;
  readonly password: string;
  readonly userAgent?: string;
  readonly ipAddress?: string;
}

export interface AuthenticatedAdminUser {
  readonly id: UserId;
  readonly email: string;
  readonly role: UserRole;
  readonly jurisdictionId: JurisdictionId;
}

export interface AuthTokenBundle {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresInSeconds: number;
  readonly refreshExpiresInSeconds: number;
  readonly user: AuthenticatedAdminUser;
}

export interface RefreshSessionInput {
  readonly refreshToken: string;
  readonly userAgent?: string;
  readonly ipAddress?: string;
}

export interface LogoutInput {
  readonly refreshToken?: string;
  readonly userId?: string;
}

export interface IssueTrackingTokenInput {
  readonly incidentId: string;
  readonly jurisdictionId: string;
  readonly ttlSeconds?: number;
}

export interface IssueTrackingTokenResult {
  readonly trackingToken: string;
  readonly expiresAtUnixMs: number;
}

export interface VerifyTrackingTokenInput {
  readonly trackingToken: string;
  readonly expectedIncidentId?: string;
}

export interface VerifyTrackingTokenResult {
  readonly valid: true;
  readonly incidentId: IncidentId;
  readonly jurisdictionId: JurisdictionId;
  readonly expiresAtUnixMs: number;
}

export interface AuthDomainServiceDeps {
  readonly config: AuthServiceConfig;
  readonly repository: AuthRepository;
  readonly keyPair: AuthKeyPair;
  readonly nowMs?: () => number;
}

/**
 * Pure domain service implementing ORBIT admin authentication, refresh session rotation
 * with revoked-token reuse detection, JWKS publication, and scoped caller tracking tokens.
 */
export class AuthDomainService {
  private readonly config: AuthServiceConfig;
  private readonly repository: AuthRepository;
  private readonly keyPair: AuthKeyPair;
  private readonly nowMs: () => number;
  private dummyHashPromise: Promise<string> | null = null;

  public constructor(deps: AuthDomainServiceDeps) {
    this.config = deps.config;
    this.repository = deps.repository;
    this.keyPair = deps.keyPair;
    this.nowMs = deps.nowMs ?? Date.now;
  }

  private getDummyPasswordHash(): Promise<string> {
    if (this.dummyHashPromise === null) {
      this.dummyHashPromise = hashPassword(
        'orbit-constant-time-dummy-password',
        this.config.bcryptRounds
      );
    }
    return this.dummyHashPromise;
  }

  private async resolveResponderUnitId(user: {
    readonly id: UserId;
    readonly role: UserRole;
  }): Promise<UnitId | undefined> {
    if (user.role !== 'responder' || this.repository.findResponderUnitId === undefined) {
      return undefined;
    }
    return this.repository.findResponderUnitId(user.id);
  }

  private async issueSessionTokens(user: AuthenticatedAdminUser): Promise<AuthTokenBundle> {
    const currentMs = this.nowMs();
    const nowSec = Math.floor(currentMs / 1000);
    const unitId = await this.resolveResponderUnitId(user);
    const accessToken = await signAdminAccessJwt({
      keyPair: this.keyPair,
      issuer: this.config.jwtIssuer,
      audience: this.config.jwtAudience,
      user: {
        ...user,
        ...(unitId !== undefined ? { unitId } : {}),
      },
      ttlSeconds: this.config.accessTokenTtlSeconds,
      nowSec,
    });

    const refreshToken = generateRefreshToken();
    const tokenHash = hashRefreshToken(refreshToken);
    const nowDate = new Date(currentMs);
    const expiresAt = new Date(currentMs + this.config.refreshTokenTtlSeconds * 1000);

    await this.repository.createRefreshSession({
      userId: user.id,
      tokenHash,
      expiresAt,
      now: nowDate,
    });

    return {
      accessToken,
      refreshToken,
      expiresInSeconds: this.config.accessTokenTtlSeconds,
      refreshExpiresInSeconds: this.config.refreshTokenTtlSeconds,
      user,
    };
  }

  public async loginAdmin(input: LoginAdminInput): Promise<AuthTokenBundle> {
    const email = input.email.trim().toLowerCase();
    if (email.length === 0) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: 'Email is required',
      });
    }
    assertPasswordByteLength(input.password);

    const user = await this.repository.findAdminByEmail(email);
    if (user === null || !user.isActive) {
      // Perform constant-cost bcrypt work so unknown emails match valid-user latency.
      const dummyHash = await this.getDummyPasswordHash();
      await verifyPassword(input.password, dummyHash);
      throw new DomainError({
        code: 'UNAUTHORIZED',
        message: 'Invalid email or password',
      });
    }

    const passwordMatches = await verifyPassword(input.password, user.passwordHash);
    if (!passwordMatches) {
      throw new DomainError({
        code: 'UNAUTHORIZED',
        message: 'Invalid email or password',
      });
    }

    return this.issueSessionTokens({
      id: user.id,
      email: user.email,
      role: user.role,
      jurisdictionId: user.jurisdictionId,
    });
  }

  public async refreshSession(input: RefreshSessionInput): Promise<AuthTokenBundle> {
    const refreshToken = input.refreshToken.trim();
    if (refreshToken.length === 0) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: 'Refresh token is required',
      });
    }

    const currentMs = this.nowMs();
    const nowDate = new Date(currentMs);
    const nextRefreshToken = generateRefreshToken();
    const rotation = await this.repository.rotateRefreshSession({
      tokenHash: hashRefreshToken(refreshToken),
      newTokenHash: hashRefreshToken(nextRefreshToken),
      newExpiresAt: new Date(currentMs + this.config.refreshTokenTtlSeconds * 1000),
      now: nowDate,
    });

    switch (rotation.status) {
      case 'not_found':
        throw new DomainError({
          code: 'UNAUTHORIZED',
          message: 'Invalid refresh token',
        });
      case 'revoked_reuse':
        throw new DomainError({
          code: 'UNAUTHORIZED',
          message: 'Refresh token reuse detected; active sessions revoked',
          details: { userId: rotation.userId },
        });
      case 'expired':
        throw new DomainError({
          code: 'UNAUTHORIZED',
          message: 'Refresh token has expired',
        });
      case 'rotated': {
        if (!rotation.user.isActive) {
          await this.repository.revokeAllUserSessions(rotation.user.id, nowDate);
          throw new DomainError({
            code: 'UNAUTHORIZED',
            message: 'Admin account is inactive',
          });
        }

        const nowSec = Math.floor(currentMs / 1000);
        const unitId = await this.resolveResponderUnitId(rotation.user);
        const accessToken = await signAdminAccessJwt({
          keyPair: this.keyPair,
          issuer: this.config.jwtIssuer,
          audience: this.config.jwtAudience,
          user: {
            id: rotation.user.id,
            email: rotation.user.email,
            role: rotation.user.role,
            jurisdictionId: rotation.user.jurisdictionId,
            ...(unitId !== undefined ? { unitId } : {}),
          },
          ttlSeconds: this.config.accessTokenTtlSeconds,
          nowSec,
        });

        return {
          accessToken,
          refreshToken: nextRefreshToken,
          expiresInSeconds: this.config.accessTokenTtlSeconds,
          refreshExpiresInSeconds: this.config.refreshTokenTtlSeconds,
          user: {
            id: rotation.user.id,
            email: rotation.user.email,
            role: rotation.user.role,
            jurisdictionId: rotation.user.jurisdictionId,
          },
        };
      }
      default: {
        const _exhaustive: never = rotation;
        return _exhaustive;
      }
    }
  }

  public async logout(input: LogoutInput): Promise<{ readonly success: true }> {
    const refreshToken = input.refreshToken?.trim();
    const rawUserId = input.userId?.trim();
    const hasRefreshToken = refreshToken !== undefined && refreshToken.length > 0;
    const hasUserId = rawUserId !== undefined && rawUserId.length > 0;

    if (!hasRefreshToken && !hasUserId) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: 'Either refreshToken or userId is required for logout',
      });
    }

    const parsedUserId = hasUserId ? parseUserId(rawUserId) : undefined;
    const tokenHash = hasRefreshToken ? hashRefreshToken(refreshToken) : undefined;

    await this.repository.revokeRefreshSession({
      ...(tokenHash !== undefined ? { tokenHash } : {}),
      ...(parsedUserId !== undefined ? { userId: parsedUserId } : {}),
      now: new Date(this.nowMs()),
    });

    return { success: true };
  }

  public getJwks(): { readonly keys: readonly PublicJwk[] } {
    return {
      keys: [this.keyPair.publicJwk],
    };
  }

  public async issueTrackingToken(
    input: IssueTrackingTokenInput
  ): Promise<IssueTrackingTokenResult> {
    const incidentId = parseIncidentId(input.incidentId);
    const jurisdictionId = parseJurisdictionId(input.jurisdictionId);

    const requestedTtl = input.ttlSeconds;
    if (requestedTtl !== undefined && (!Number.isSafeInteger(requestedTtl) || requestedTtl < 0)) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: 'ttlSeconds must be a non-negative integer',
      });
    }

    const ttlSeconds =
      requestedTtl !== undefined && requestedTtl > 0
        ? requestedTtl
        : this.config.trackingTokenTtlSeconds;

    const nowSec = Math.floor(this.nowMs() / 1000);
    const trackingToken = await signTrackingJwt({
      keyPair: this.keyPair,
      issuer: this.config.jwtIssuer,
      audience: this.config.jwtAudience,
      incidentId,
      jurisdictionId,
      ttlSeconds,
      nowSec,
    });

    return {
      trackingToken,
      expiresAtUnixMs: (nowSec + ttlSeconds) * 1000,
    };
  }

  public async verifyTrackingToken(
    input: VerifyTrackingTokenInput
  ): Promise<VerifyTrackingTokenResult> {
    const token = input.trackingToken.trim();
    if (token.length === 0) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: 'trackingToken is required',
      });
    }

    const rawExpected = input.expectedIncidentId?.trim();
    const expectedIncidentId =
      rawExpected !== undefined && rawExpected.length > 0
        ? parseIncidentId(rawExpected)
        : undefined;

    const verified = await verifyTrackingJwt({
      token,
      publicKey: this.keyPair.publicKey,
      issuer: this.config.jwtIssuer,
      audience: this.config.jwtAudience,
      currentDate: new Date(this.nowMs()),
    });

    if (expectedIncidentId !== undefined && verified.incidentId !== expectedIncidentId) {
      throw new DomainError({
        code: 'FORBIDDEN',
        message: 'Tracking token is not valid for the requested incident',
      });
    }

    return {
      valid: true,
      incidentId: verified.incidentId,
      jurisdictionId: verified.jurisdictionId,
      expiresAtUnixMs: verified.expiresAtUnixMs,
    };
  }
}
