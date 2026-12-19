import { z } from 'zod';

const optionalNonEmptyString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional()
);

const DispatchServiceEnvSchema = z.object({
  GRPC_HOST: z.string().trim().min(1).default('0.0.0.0'),
  GRPC_PORT: z.coerce.number().int().min(0).max(65535).default(50054),
  LOCATION_SERVICE_ADDR: z.string().trim().min(1).default('127.0.0.1:50055'),
  ATTEMPT_DEADLINE_SECONDS: z.coerce.number().int().positive().default(45),
  CANDIDATE_RADIUS_METERS: z.coerce.number().finite().positive().default(25000),
  CANDIDATE_MAX_STALENESS_SECONDS: z.coerce.number().int().positive().default(30),
  DATABASE_URL: optionalNonEmptyString,
});

export interface DispatchServiceConfig {
  readonly grpcHost: string;
  readonly grpcPort: number;
  readonly locationServiceAddr: string;
  readonly attemptDeadlineSeconds: number;
  readonly candidateRadiusMeters: number;
  readonly candidateMaxStalenessSeconds: number;
  readonly databaseUrl: string | undefined;
}

/**
 * Parses and validates dispatch-service environment configuration once at startup.
 */
export function loadDispatchServiceConfig(
  env: NodeJS.ProcessEnv = process.env
): DispatchServiceConfig {
  const parsed = DispatchServiceEnvSchema.parse(env);
  return Object.freeze({
    grpcHost: parsed.GRPC_HOST,
    grpcPort: parsed.GRPC_PORT,
    locationServiceAddr: parsed.LOCATION_SERVICE_ADDR,
    attemptDeadlineSeconds: parsed.ATTEMPT_DEADLINE_SECONDS,
    candidateRadiusMeters: parsed.CANDIDATE_RADIUS_METERS,
    candidateMaxStalenessSeconds: parsed.CANDIDATE_MAX_STALENESS_SECONDS,
    databaseUrl: parsed.DATABASE_URL,
  });
}
