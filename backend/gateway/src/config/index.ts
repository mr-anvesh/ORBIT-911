import { z } from 'zod';
import {
  DEFAULT_JWT_AUDIENCE,
  DEFAULT_JWT_ISSUER,
  JurisdictionIdSchema,
  type JurisdictionId,
} from '@orbit/contracts';

function normalizeHttpOrigin(rawOrigin: string): string | undefined {
  const trimmed = rawOrigin.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin === 'null' || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

const CorsAllowedOriginsSchema = z
  .string()
  .default('http://localhost:5173')
  .transform((raw, ctx): readonly [string, ...string[]] => {
    const origins = raw
      .split(',')
      .map((entry) => normalizeHttpOrigin(entry))
      .filter((entry): entry is string => entry !== undefined);

    if (origins.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'CORS_ALLOWED_ORIGINS must contain at least one valid http(s) origin',
      });
      return z.NEVER;
    }

    const [first, ...rest] = origins;
    if (first === undefined) {
      return z.NEVER;
    }
    return [first, ...rest];
  });

const OptionalNonEmptyStringSchema = z
  .string()
  .optional()
  .transform((val) => {
    const trimmed = val?.trim();
    return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
  });

const OptionalTrackingTokenSecretSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().min(32, 'TRACKING_TOKEN_SECRET must be at least 32 characters').optional()
);

const OptionalJurisdictionIdSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  JurisdictionIdSchema.optional()
);

const GatewayEnvSchema = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    CORS_ALLOWED_ORIGINS: CorsAllowedOriginsSchema,
    REDIS_URL: OptionalNonEmptyStringSchema,
    AUTH_SERVICE_ADDR: z.string().trim().min(1).default('127.0.0.1:50051'),
    INTAKE_SERVICE_ADDR: z.string().trim().min(1).default('127.0.0.1:50052'),
    INCIDENT_SERVICE_ADDR: z.string().trim().min(1).default('127.0.0.1:50053'),
    DISPATCH_SERVICE_ADDR: z.string().trim().min(1).default('127.0.0.1:50054'),
    LOCATION_SERVICE_ADDR: z.string().trim().min(1).default('127.0.0.1:50055'),
    JWT_ISSUER: z.string().trim().min(1).default(DEFAULT_JWT_ISSUER),
    JWT_AUDIENCE: z.string().trim().min(1).default(DEFAULT_JWT_AUDIENCE),
    TRACKING_TOKEN_SECRET: OptionalTrackingTokenSecretSchema,
    DEFAULT_JURISDICTION_ID: OptionalJurisdictionIdSchema,
    GRPC_DEFAULT_DEADLINE_MS: z.coerce.number().int().positive().default(1500),
    RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(100),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    VAPI_WEBHOOK_SECRET: OptionalNonEmptyStringSchema,
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && env.VAPI_WEBHOOK_SECRET === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['VAPI_WEBHOOK_SECRET'],
        message: 'VAPI_WEBHOOK_SECRET must be configured when NODE_ENV is production',
      });
    }
  });

export interface GatewayConfig {
  readonly port: number;
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly cookieSecure: boolean;
  readonly corsAllowedOrigins: readonly [string, ...string[]];
  readonly redisUrl?: string;
  readonly authServiceAddr: string;
  readonly intakeServiceAddr: string;
  readonly incidentServiceAddr: string;
  readonly dispatchServiceAddr: string;
  readonly locationServiceAddr: string;
  readonly jwtIssuer: string;
  readonly jwtAudience: string;
  readonly trackingTokenSecret?: string;
  readonly defaultJurisdictionId?: JurisdictionId;
  readonly grpcDefaultDeadlineMs: number;
  readonly rateLimitMaxRequests: number;
  readonly rateLimitWindowMs: number;
  readonly vapiWebhookSecret?: string;
}

/**
 * Parses and validates Gateway environment configuration once via Zod at startup.
 */
export function loadGatewayConfig(
  env: Readonly<Record<string, string | undefined>> = process.env
): GatewayConfig {
  const parsed = GatewayEnvSchema.parse(env);

  return Object.freeze({
    port: parsed.PORT,
    nodeEnv: parsed.NODE_ENV,
    cookieSecure: parsed.NODE_ENV === 'production',
    corsAllowedOrigins: parsed.CORS_ALLOWED_ORIGINS,
    ...(parsed.REDIS_URL !== undefined ? { redisUrl: parsed.REDIS_URL } : {}),
    authServiceAddr: parsed.AUTH_SERVICE_ADDR,
    intakeServiceAddr: parsed.INTAKE_SERVICE_ADDR,
    incidentServiceAddr: parsed.INCIDENT_SERVICE_ADDR,
    dispatchServiceAddr: parsed.DISPATCH_SERVICE_ADDR,
    locationServiceAddr: parsed.LOCATION_SERVICE_ADDR,
    jwtIssuer: parsed.JWT_ISSUER,
    jwtAudience: parsed.JWT_AUDIENCE,
    ...(parsed.TRACKING_TOKEN_SECRET !== undefined
      ? { trackingTokenSecret: parsed.TRACKING_TOKEN_SECRET }
      : {}),
    ...(parsed.DEFAULT_JURISDICTION_ID !== undefined
      ? { defaultJurisdictionId: parsed.DEFAULT_JURISDICTION_ID }
      : {}),
    grpcDefaultDeadlineMs: parsed.GRPC_DEFAULT_DEADLINE_MS,
    rateLimitMaxRequests: parsed.RATE_LIMIT_MAX_REQUESTS,
    rateLimitWindowMs: parsed.RATE_LIMIT_WINDOW_MS,
    ...(parsed.VAPI_WEBHOOK_SECRET !== undefined
      ? { vapiWebhookSecret: parsed.VAPI_WEBHOOK_SECRET }
      : {}),
  });
}
