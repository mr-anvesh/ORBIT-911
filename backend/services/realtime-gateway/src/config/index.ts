import { z } from 'zod';
import { DEFAULT_ADMIN_JWT_COOKIE_NAME } from '@orbit/auth-middleware';
import { DEFAULT_JWT_AUDIENCE, DEFAULT_JWT_ISSUER } from '@orbit/contracts';

const DEFAULT_ALLOWED_ORIGINS = ['http://localhost:3000', 'http://127.0.0.1:3000'] as const;

const optionalNonEmptyString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional()
);

function normalizeHttpOrigin(rawValue: string): string | null {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin === 'null') {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

const allowedOriginsSchema = z.preprocess(
  (value) => {
    if (value === undefined || (typeof value === 'string' && value.trim() === '')) {
      return [...DEFAULT_ALLOWED_ORIGINS];
    }
    if (typeof value === 'string') {
      return value
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
    }
    return value;
  },
  z
    .array(z.string().trim().min(1))
    .min(1, 'ALLOWED_ORIGINS must contain at least one valid origin')
    .transform((entries, ctx) => {
      const normalized: string[] = [];
      for (const entry of entries) {
        const origin = normalizeHttpOrigin(entry);
        if (origin === null) {
          ctx.addIssue({
            code: 'custom',
            message: `Invalid ALLOWED_ORIGINS entry: ${entry}`,
          });
          return z.NEVER;
        }
        if (!normalized.includes(origin)) {
          normalized.push(origin);
        }
      }
      return normalized;
    })
);

const RealtimeGatewayEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().trim().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(0).max(65535).default(4010),
  REDIS_URL: optionalNonEmptyString,
  ALLOWED_ORIGINS: allowedOriginsSchema,
  HEARTBEAT_INTERVAL_MS: z.coerce.number().int().positive().default(25_000),
  JWT_ISSUER: z.string().trim().min(1).default(DEFAULT_JWT_ISSUER),
  JWT_AUDIENCE: z.string().trim().min(1).default(DEFAULT_JWT_AUDIENCE),
  AUTH_JWKS_URL: optionalNonEmptyString,
  ADMIN_JWT_COOKIE_NAME: z.string().trim().min(1).default(DEFAULT_ADMIN_JWT_COOKIE_NAME),
  TRACKING_TOKEN_SECRET: optionalNonEmptyString,
  MAX_CONNECTIONS_PER_ROOM: z.coerce.number().int().positive().default(5_000),
  WS_MAX_PAYLOAD_BYTES: z.coerce.number().int().positive().default(65_536),
});

export interface RealtimeGatewayConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly host: string;
  readonly port: number;
  readonly redisUrl: string | undefined;
  readonly allowedOrigins: readonly string[];
  readonly heartbeatIntervalMs: number;
  readonly jwtIssuer: string;
  readonly jwtAudience: string;
  readonly authJwksUrl: string | undefined;
  readonly adminJwtCookieName: string;
  readonly trackingTokenSecret: string | undefined;
  readonly maxConnectionsPerRoom: number;
  readonly wsMaxPayloadBytes: number;
}

/**
 * Parses and validates realtime-gateway environment configuration once at startup.
 */
export function loadRealtimeGatewayConfig(
  env: NodeJS.ProcessEnv = process.env
): RealtimeGatewayConfig {
  const parsed = RealtimeGatewayEnvSchema.parse(env);
  return Object.freeze({
    nodeEnv: parsed.NODE_ENV,
    host: parsed.HOST,
    port: parsed.PORT,
    redisUrl: parsed.REDIS_URL,
    allowedOrigins: Object.freeze(parsed.ALLOWED_ORIGINS),
    heartbeatIntervalMs: parsed.HEARTBEAT_INTERVAL_MS,
    jwtIssuer: parsed.JWT_ISSUER,
    jwtAudience: parsed.JWT_AUDIENCE,
    authJwksUrl: parsed.AUTH_JWKS_URL,
    adminJwtCookieName: parsed.ADMIN_JWT_COOKIE_NAME,
    trackingTokenSecret: parsed.TRACKING_TOKEN_SECRET,
    maxConnectionsPerRoom: parsed.MAX_CONNECTIONS_PER_ROOM,
    wsMaxPayloadBytes: parsed.WS_MAX_PAYLOAD_BYTES,
  });
}

export { normalizeHttpOrigin };
