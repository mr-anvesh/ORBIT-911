import {
  createLocalJWKSet,
  errors as joseErrors,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
  type JWTVerifyOptions,
  type LocalJWKSet,
} from 'jose';
import {
  AdminJwtClaimsSchema,
  DomainError,
  TrackingTokenClaimsSchema,
  isDomainError,
  type AdminJwtClaims,
  type TrackingTokenClaims,
} from '@orbit/contracts';

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const ALLOWED_ALGORITHM = 'RS256';

export type JwksFetcher = () => Promise<JSONWebKeySet>;

export interface CreateJwksVerifierOptions {
  readonly getJwks: JwksFetcher;
  readonly issuer?: string | string[];
  readonly audience?: string | string[];
  readonly cacheTtlMs?: number;
  readonly refreshCooldownMs?: number;
  readonly clockToleranceSeconds?: number;
  readonly now?: () => number;
}

export interface JwksVerifier {
  verifyAdminJwt(token: string): Promise<AdminJwtClaims>;
  verifyTrackingToken(token: string): Promise<TrackingTokenClaims>;
  clearCache(): void;
}

interface CachedJwksEntry {
  readonly resolver: LocalJWKSet;
  readonly fetchedAtMs: number;
}

function isValidJwksShape(value: unknown): value is JSONWebKeySet {
  return (
    typeof value === 'object' && value !== null && 'keys' in value && Array.isArray(value.keys)
  );
}

function mapJwtVerificationError(error: unknown): DomainError {
  if (isDomainError(error)) {
    return error;
  }
  if (error instanceof joseErrors.JWTExpired) {
    return new DomainError({
      code: 'UNAUTHORIZED',
      message: 'JWT has expired',
      cause: error,
    });
  }
  if (error instanceof joseErrors.JOSEError) {
    return new DomainError({
      code: 'UNAUTHORIZED',
      message: `JWT verification failed: ${error.message}`,
      cause: error,
    });
  }
  return new DomainError({
    code: 'UNAUTHORIZED',
    message: 'JWT verification failed',
    cause: error,
  });
}

/**
 * Creates a cached RS256 JWKS verifier that refreshes on TTL expiry or unknown `kid`.
 */
export function createJwksVerifier(options: CreateJwksVerifierOptions): JwksVerifier {
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const refreshCooldownMs = options.refreshCooldownMs ?? 0;
  const now = options.now ?? Date.now;

  if (!Number.isFinite(cacheTtlMs) || cacheTtlMs < 0) {
    throw new Error('cacheTtlMs must be a non-negative finite number');
  }
  if (!Number.isFinite(refreshCooldownMs) || refreshCooldownMs < 0) {
    throw new Error('refreshCooldownMs must be a non-negative finite number');
  }

  let cached: CachedJwksEntry | null = null;
  let inflightRefresh: Promise<CachedJwksEntry> | null = null;

  async function refreshKeySet(): Promise<CachedJwksEntry> {
    if (inflightRefresh !== null) {
      return inflightRefresh;
    }

    inflightRefresh = (async (): Promise<CachedJwksEntry> => {
      try {
        const jwks = await options.getJwks();
        if (!isValidJwksShape(jwks)) {
          throw new DomainError({
            code: 'PROVIDER_UNAVAILABLE',
            message: 'JWKS response did not contain a valid keys array',
          });
        }
        const entry: CachedJwksEntry = {
          resolver: createLocalJWKSet(jwks),
          fetchedAtMs: now(),
        };
        cached = entry;
        return entry;
      } catch (error) {
        if (isDomainError(error)) {
          throw error;
        }
        throw new DomainError({
          code: 'PROVIDER_UNAVAILABLE',
          message: 'Failed to fetch JWKS',
          cause: error,
        });
      } finally {
        inflightRefresh = null;
      }
    })();

    return inflightRefresh;
  }

  async function getKeySet(): Promise<CachedJwksEntry> {
    if (cached !== null && now() - cached.fetchedAtMs < cacheTtlMs) {
      return cached;
    }
    return refreshKeySet();
  }

  function buildVerifyOptions(): JWTVerifyOptions {
    const verifyOptions: JWTVerifyOptions = {
      algorithms: [ALLOWED_ALGORITHM],
    };
    if (options.issuer !== undefined) {
      verifyOptions.issuer = options.issuer;
    }
    if (options.audience !== undefined) {
      verifyOptions.audience = options.audience;
    }
    if (options.clockToleranceSeconds !== undefined) {
      verifyOptions.clockTolerance = options.clockToleranceSeconds;
    }
    return verifyOptions;
  }

  async function verifyJwtPayload(token: string): Promise<JWTPayload> {
    if (typeof token !== 'string' || token.trim().length === 0) {
      throw new DomainError({
        code: 'UNAUTHORIZED',
        message: 'Missing JWT token',
      });
    }

    const verifyOptions = buildVerifyOptions();
    const current = await getKeySet();

    try {
      const { payload } = await jwtVerify(token, current.resolver, verifyOptions);
      return payload;
    } catch (error) {
      if (error instanceof joseErrors.JWKSNoMatchingKey) {
        if (refreshCooldownMs > 0 && now() - current.fetchedAtMs < refreshCooldownMs) {
          throw mapJwtVerificationError(error);
        }
        const refreshed = await refreshKeySet();
        try {
          const { payload } = await jwtVerify(token, refreshed.resolver, verifyOptions);
          return payload;
        } catch (retryError) {
          throw mapJwtVerificationError(retryError);
        }
      }
      throw mapJwtVerificationError(error);
    }
  }

  return {
    async verifyAdminJwt(token: string): Promise<AdminJwtClaims> {
      const payload = await verifyJwtPayload(token);
      const parsed = AdminJwtClaimsSchema.safeParse(payload);
      if (!parsed.success) {
        throw new DomainError({
          code: 'UNAUTHORIZED',
          message: 'Invalid admin JWT claims',
          cause: parsed.error,
        });
      }
      return parsed.data;
    },

    async verifyTrackingToken(token: string): Promise<TrackingTokenClaims> {
      const payload = await verifyJwtPayload(token);
      const parsed = TrackingTokenClaimsSchema.safeParse(payload);
      if (!parsed.success) {
        throw new DomainError({
          code: 'UNAUTHORIZED',
          message: 'Invalid tracking token claims',
          cause: parsed.error,
        });
      }
      return parsed.data;
    },

    clearCache(): void {
      cached = null;
    },
  };
}
