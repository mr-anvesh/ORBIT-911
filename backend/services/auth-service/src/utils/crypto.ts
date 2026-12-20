import { createHash, randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import {
  DomainError,
  JurisdictionIdSchema,
  TrackingTokenClaimsSchema,
  isDomainError,
  type IncidentId,
  type JurisdictionId,
  type UnitId,
  type UserId,
  type UserRole,
} from '@orbit/contracts';
import {
  SignJWT,
  errors as joseErrors,
  exportJWK,
  generateKeyPair,
  importPKCS8,
  importSPKI,
  jwtVerify,
  type CryptoKey,
} from 'jose';

export const MAX_BCRYPT_PASSWORD_BYTES = 72;
export const MIN_BCRYPT_ROUNDS = 12;

export interface PublicJwk {
  readonly kty: string;
  readonly use: string;
  readonly kid: string;
  readonly alg: string;
  readonly n: string;
  readonly e: string;
}

export interface AuthKeyPair {
  readonly kid: string;
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
  readonly publicJwk: PublicJwk;
}

export interface LoadRsaKeyPairOptions {
  readonly privateKeyPem?: string;
  readonly publicKeyPem?: string;
  readonly kid?: string;
}

export interface SignAdminAccessJwtInput {
  readonly keyPair: AuthKeyPair;
  readonly issuer: string;
  readonly audience: string;
  readonly user: {
    readonly id: UserId;
    readonly email: string;
    readonly role: UserRole;
    readonly jurisdictionId: JurisdictionId;
    readonly unitId?: UnitId;
  };
  readonly ttlSeconds: number;
  readonly nowSec: number;
  readonly jti?: string;
}

export interface SignTrackingJwtInput {
  readonly keyPair: AuthKeyPair;
  readonly issuer: string;
  readonly audience: string;
  readonly incidentId: IncidentId;
  readonly jurisdictionId: JurisdictionId;
  readonly ttlSeconds: number;
  readonly nowSec: number;
}

export interface VerifyTrackingJwtInput {
  readonly token: string;
  readonly publicKey: CryptoKey;
  readonly issuer: string;
  readonly audience: string;
  readonly currentDate?: Date;
}

export interface VerifiedTrackingJwtResult {
  readonly incidentId: IncidentId;
  readonly jurisdictionId: JurisdictionId;
  readonly expiresAtUnixMs: number;
}

/**
 * Checks whether a password is non-empty and fits within bcrypt's 72-byte UTF-8 limit.
 */
export function isWithinBcryptByteLimit(password: string): boolean {
  return password.length > 0 && Buffer.byteLength(password, 'utf8') <= MAX_BCRYPT_PASSWORD_BYTES;
}

/**
 * Enforces non-empty passwords with at most 72 UTF-8 bytes to prevent silent bcrypt truncation.
 */
export function assertPasswordByteLength(password: string): void {
  if (password.length === 0) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'Password must not be empty',
    });
  }
  const byteLength = Buffer.byteLength(password, 'utf8');
  if (byteLength > MAX_BCRYPT_PASSWORD_BYTES) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: `Password must not exceed ${MAX_BCRYPT_PASSWORD_BYTES} UTF-8 bytes`,
      details: { byteLength, maxBytes: MAX_BCRYPT_PASSWORD_BYTES },
    });
  }
}

/**
 * Hashes a password with bcrypt after enforcing byte-length and minimum cost factor guards.
 */
export async function hashPassword(password: string, rounds: number): Promise<string> {
  assertPasswordByteLength(password);
  if (!Number.isInteger(rounds) || rounds < MIN_BCRYPT_ROUNDS) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: `Bcrypt cost factor must be an integer >= ${MIN_BCRYPT_ROUNDS}`,
    });
  }
  return bcrypt.hash(password, rounds);
}

/**
 * Compares a plaintext password against a stored bcrypt hash after enforcing the 72-byte UTF-8 guard.
 */
export async function verifyPassword(password: string, passwordHash: string): Promise<boolean> {
  assertPasswordByteLength(password);
  return bcrypt.compare(password, passwordHash);
}

/**
 * Generates a high-entropy opaque refresh token.
 */
export function generateRefreshToken(): string {
  return randomBytes(48).toString('base64url');
}

/**
 * Hashes an opaque refresh token using SHA-256 hex digest for storage lookup.
 */
export function hashRefreshToken(token: string): string {
  if (token.length === 0) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'Refresh token must not be empty',
    });
  }
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function normalizePem(pem: string): string {
  return pem.replace(/\\n/g, '\n').trim();
}

/**
 * Loads an RS256 keypair from PEM strings or generates an ephemeral RS256 keypair via `jose`.
 */
export async function loadOrGenerateRsaKeyPair(
  options: LoadRsaKeyPairOptions = {}
): Promise<AuthKeyPair> {
  const baseKid = options.kid ?? 'orbit-auth-rsa-1';
  const hasPrivate = options.privateKeyPem !== undefined;
  const hasPublic = options.publicKeyPem !== undefined;

  if (hasPrivate !== hasPublic) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'Both privateKeyPem and publicKeyPem must be provided together',
    });
  }

  let privateKey: CryptoKey;
  let publicKey: CryptoKey;
  let kid = baseKid;

  if (options.privateKeyPem !== undefined && options.publicKeyPem !== undefined) {
    privateKey = await importPKCS8(normalizePem(options.privateKeyPem), 'RS256');
    publicKey = await importSPKI(normalizePem(options.publicKeyPem), 'RS256');
  } else {
    const generated = await generateKeyPair('RS256', { modulusLength: 2048 });
    privateKey = generated.privateKey;
    publicKey = generated.publicKey;
    kid = `${baseKid}-${randomBytes(4).toString('hex')}`;
  }

  const exported = await exportJWK(publicKey);
  if (exported.kty !== 'RSA' || typeof exported.n !== 'string' || typeof exported.e !== 'string') {
    throw new DomainError({
      code: 'INTERNAL_ERROR',
      message: 'Exported public key is not a valid RSA JWK',
    });
  }

  return {
    kid,
    privateKey,
    publicKey,
    publicJwk: {
      kty: exported.kty,
      use: 'sig',
      kid,
      alg: 'RS256',
      n: exported.n,
      e: exported.e,
    },
  };
}

/**
 * Signs an RS256 admin access JWT matching `@orbit/contracts` `AdminJwtClaimsSchema`.
 */
export async function signAdminAccessJwt(input: SignAdminAccessJwtInput): Promise<string> {
  const jti = input.jti ?? randomUUID();
  return new SignJWT({
    email: input.user.email,
    role: input.user.role,
    jurisdictionId: input.user.jurisdictionId,
    ...(input.user.unitId !== undefined ? { unitId: input.user.unitId } : {}),
    jti,
  })
    .setProtectedHeader({ alg: 'RS256', kid: input.keyPair.kid })
    .setSubject(input.user.id)
    .setIssuer(input.issuer)
    .setAudience(input.audience)
    .setIssuedAt(input.nowSec)
    .setExpirationTime(input.nowSec + input.ttlSeconds)
    .sign(input.keyPair.privateKey);
}

/**
 * Signs an RS256 scoped caller tracking capability JWT.
 */
export async function signTrackingJwt(input: SignTrackingJwtInput): Promise<string> {
  return new SignJWT({
    incidentId: input.incidentId,
    jurisdictionId: input.jurisdictionId,
    scope: 'tracking',
  })
    .setProtectedHeader({ alg: 'RS256', kid: input.keyPair.kid })
    .setSubject(`tracking:${input.incidentId}`)
    .setIssuer(input.issuer)
    .setAudience(input.audience)
    .setIssuedAt(input.nowSec)
    .setExpirationTime(input.nowSec + input.ttlSeconds)
    .sign(input.keyPair.privateKey);
}

/**
 * Verifies an RS256 caller tracking capability JWT and extracts validated claims.
 */
export async function verifyTrackingJwt(
  input: VerifyTrackingJwtInput
): Promise<VerifiedTrackingJwtResult> {
  try {
    const { payload } = await jwtVerify(input.token, input.publicKey, {
      algorithms: ['RS256'],
      issuer: input.issuer,
      audience: input.audience,
      ...(input.currentDate !== undefined ? { currentDate: input.currentDate } : {}),
    });

    const parsedClaims = TrackingTokenClaimsSchema.safeParse(payload);
    const parsedJurisdiction = JurisdictionIdSchema.safeParse(payload['jurisdictionId']);

    if (!parsedClaims.success || !parsedJurisdiction.success) {
      throw new DomainError({
        code: 'UNAUTHORIZED',
        message: 'Invalid tracking token claims',
      });
    }

    return {
      incidentId: parsedClaims.data.incidentId,
      jurisdictionId: parsedJurisdiction.data,
      expiresAtUnixMs: parsedClaims.data.exp * 1000,
    };
  } catch (error) {
    if (isDomainError(error)) {
      throw error;
    }
    if (error instanceof joseErrors.JWTExpired) {
      throw new DomainError({
        code: 'UNAUTHORIZED',
        message: 'Tracking token has expired',
        cause: error,
      });
    }
    if (error instanceof joseErrors.JOSEError) {
      throw new DomainError({
        code: 'UNAUTHORIZED',
        message: 'Invalid tracking token',
        cause: error,
      });
    }
    throw new DomainError({
      code: 'UNAUTHORIZED',
      message: 'Tracking token verification failed',
      cause: error,
    });
  }
}
