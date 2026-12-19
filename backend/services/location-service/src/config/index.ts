import { z } from 'zod';

const optionalNonEmptyString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional()
);

const LocationServiceEnvSchema = z.object({
  GRPC_HOST: z.string().trim().min(1).default('0.0.0.0'),
  GRPC_PORT: z.coerce.number().int().min(0).max(65535).default(50055),
  REDIS_URL: optionalNonEmptyString,
  DATABASE_URL: optionalNonEmptyString,
  GOOGLE_MAPS_API_KEY: optionalNonEmptyString,
  ETA_CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(60),
  DEFAULT_CANDIDATE_RADIUS_METERS: z.coerce.number().finite().positive().default(25_000),
  MAX_LOCATION_STALENESS_SECONDS: z.coerce.number().int().positive().default(30),
  GOOGLE_MAPS_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  GOOGLE_MAPS_BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().positive().default(3),
  GOOGLE_MAPS_BREAKER_COOLDOWN_MS: z.coerce.number().int().nonnegative().default(30_000),
});

export interface LocationServiceConfig {
  readonly grpcHost: string;
  readonly grpcPort: number;
  readonly redisUrl: string | undefined;
  readonly databaseUrl: string | undefined;
  readonly googleMapsApiKey: string | undefined;
  readonly etaCacheTtlSeconds: number;
  readonly defaultCandidateRadiusMeters: number;
  readonly maxLocationStalenessSeconds: number;
  readonly googleMapsTimeoutMs: number;
  readonly googleMapsBreakerFailureThreshold: number;
  readonly googleMapsBreakerCooldownMs: number;
}

/**
 * Parses and validates location-service environment configuration once at startup.
 */
export function loadLocationServiceConfig(
  env: NodeJS.ProcessEnv = process.env
): LocationServiceConfig {
  const parsed = LocationServiceEnvSchema.parse(env);
  return Object.freeze({
    grpcHost: parsed.GRPC_HOST,
    grpcPort: parsed.GRPC_PORT,
    redisUrl: parsed.REDIS_URL,
    databaseUrl: parsed.DATABASE_URL,
    googleMapsApiKey: parsed.GOOGLE_MAPS_API_KEY,
    etaCacheTtlSeconds: parsed.ETA_CACHE_TTL_SECONDS,
    defaultCandidateRadiusMeters: parsed.DEFAULT_CANDIDATE_RADIUS_METERS,
    maxLocationStalenessSeconds: parsed.MAX_LOCATION_STALENESS_SECONDS,
    googleMapsTimeoutMs: parsed.GOOGLE_MAPS_TIMEOUT_MS,
    googleMapsBreakerFailureThreshold: parsed.GOOGLE_MAPS_BREAKER_FAILURE_THRESHOLD,
    googleMapsBreakerCooldownMs: parsed.GOOGLE_MAPS_BREAKER_COOLDOWN_MS,
  });
}
