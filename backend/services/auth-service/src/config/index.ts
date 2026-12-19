import { z } from 'zod';
import { DEFAULT_JWT_AUDIENCE, DEFAULT_JWT_ISSUER } from '@orbit/contracts';

const optionalNonEmptyString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional()
);

const AuthServiceEnvSchema = z
  .object({
    GRPC_HOST: z.string().trim().min(1).default('0.0.0.0'),
    GRPC_PORT: z.coerce.number().int().min(0).max(65535).default(50051),
    DATABASE_URL: optionalNonEmptyString,
    BCRYPT_ROUNDS: z.coerce.number().int().min(12).max(31).default(12),
    JWT_ISSUER: z.string().trim().min(1).default(DEFAULT_JWT_ISSUER),
    JWT_AUDIENCE: z.string().trim().min(1).default(DEFAULT_JWT_AUDIENCE),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(900),
    REFRESH_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(604800),
    TRACKING_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(86400),
    RSA_PRIVATE_KEY_PEM: optionalNonEmptyString,
    RSA_PUBLIC_KEY_PEM: optionalNonEmptyString,
    RSA_KEY_ID: z.string().trim().min(1).default('orbit-auth-rsa-1'),
  })
  .superRefine((env, ctx) => {
    const hasPrivate = env.RSA_PRIVATE_KEY_PEM !== undefined;
    const hasPublic = env.RSA_PUBLIC_KEY_PEM !== undefined;
    if (hasPrivate !== hasPublic) {
      ctx.addIssue({
        code: 'custom',
        message: 'RSA_PRIVATE_KEY_PEM and RSA_PUBLIC_KEY_PEM must both be provided together',
        path: hasPrivate ? ['RSA_PUBLIC_KEY_PEM'] : ['RSA_PRIVATE_KEY_PEM'],
      });
    }
  });

export interface AuthServiceConfig {
  readonly grpcHost: string;
  readonly grpcPort: number;
  readonly databaseUrl: string | undefined;
  readonly bcryptRounds: number;
  readonly jwtIssuer: string;
  readonly jwtAudience: string;
  readonly accessTokenTtlSeconds: number;
  readonly refreshTokenTtlSeconds: number;
  readonly trackingTokenTtlSeconds: number;
  readonly rsaPrivateKeyPem: string | undefined;
  readonly rsaPublicKeyPem: string | undefined;
  readonly rsaKeyId: string;
}

/**
 * Parses and validates auth-service environment configuration once at startup.
 */
export function loadAuthServiceConfig(env: NodeJS.ProcessEnv = process.env): AuthServiceConfig {
  const parsed = AuthServiceEnvSchema.parse(env);
  return Object.freeze({
    grpcHost: parsed.GRPC_HOST,
    grpcPort: parsed.GRPC_PORT,
    databaseUrl: parsed.DATABASE_URL,
    bcryptRounds: parsed.BCRYPT_ROUNDS,
    jwtIssuer: parsed.JWT_ISSUER,
    jwtAudience: parsed.JWT_AUDIENCE,
    accessTokenTtlSeconds: parsed.ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTtlSeconds: parsed.REFRESH_TOKEN_TTL_SECONDS,
    trackingTokenTtlSeconds: parsed.TRACKING_TOKEN_TTL_SECONDS,
    rsaPrivateKeyPem: parsed.RSA_PRIVATE_KEY_PEM,
    rsaPublicKeyPem: parsed.RSA_PUBLIC_KEY_PEM,
    rsaKeyId: parsed.RSA_KEY_ID,
  });
}
