import { z } from 'zod';
import {
  DEFAULT_JWT_AUDIENCE,
  DEFAULT_JWT_ISSUER,
  JurisdictionIdSchema,
  type JurisdictionId,
} from '@orbit/contracts';

const optionalNonEmptyString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional()
);

const optionalJurisdictionId = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  JurisdictionIdSchema.optional()
);

const optionalTrackingTokenSecret = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().min(32, 'TRACKING_TOKEN_SECRET must be at least 32 characters').optional()
);

const IntakeServiceEnvSchema = z.object({
  GRPC_HOST: z.string().trim().min(1).default('0.0.0.0'),
  GRPC_PORT: z.coerce.number().int().min(0).max(65535).default(50052),
  DATABASE_URL: optionalNonEmptyString,
  DEFAULT_JURISDICTION_ID: optionalJurisdictionId,
  TRACKING_TOKEN_SECRET: optionalTrackingTokenSecret,
  TRACKING_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(86400),
  JWT_ISSUER: z.string().trim().min(1).default(DEFAULT_JWT_ISSUER),
  JWT_AUDIENCE: z.string().trim().min(1).default(DEFAULT_JWT_AUDIENCE),
});

export interface IntakeServiceConfig {
  readonly grpcHost: string;
  readonly grpcPort: number;
  readonly databaseUrl: string | undefined;
  readonly defaultJurisdictionId: JurisdictionId | undefined;
  readonly trackingTokenSecret: string | undefined;
  readonly trackingTokenTtlSeconds: number;
  readonly jwtIssuer: string;
  readonly jwtAudience: string;
}

/**
 * Parses and validates intake-service environment configuration once at startup.
 */
export function loadIntakeServiceConfig(env: NodeJS.ProcessEnv = process.env): IntakeServiceConfig {
  const parsed = IntakeServiceEnvSchema.parse(env);
  return Object.freeze({
    grpcHost: parsed.GRPC_HOST,
    grpcPort: parsed.GRPC_PORT,
    databaseUrl: parsed.DATABASE_URL,
    defaultJurisdictionId: parsed.DEFAULT_JURISDICTION_ID,
    trackingTokenSecret: parsed.TRACKING_TOKEN_SECRET,
    trackingTokenTtlSeconds: parsed.TRACKING_TOKEN_TTL_SECONDS,
    jwtIssuer: parsed.JWT_ISSUER,
    jwtAudience: parsed.JWT_AUDIENCE,
  });
}
