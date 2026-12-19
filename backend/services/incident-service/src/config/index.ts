import { z } from 'zod';

const optionalNonEmptyString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional()
);

const IncidentServiceEnvSchema = z
  .object({
    GRPC_HOST: z.string().trim().min(1).default('0.0.0.0'),
    GRPC_PORT: z.coerce.number().int().min(0).max(65535).default(50053),
    DATABASE_URL: optionalNonEmptyString,
    DEFAULT_PAGE_LIMIT: z.coerce.number().int().min(1).max(100).default(25),
    MAX_PAGE_LIMIT: z.coerce.number().int().min(1).max(100).default(100),
  })
  .superRefine((env, ctx) => {
    if (env.DEFAULT_PAGE_LIMIT > env.MAX_PAGE_LIMIT) {
      ctx.addIssue({
        code: 'custom',
        message: 'DEFAULT_PAGE_LIMIT must not exceed MAX_PAGE_LIMIT',
        path: ['DEFAULT_PAGE_LIMIT'],
      });
    }
  });

export interface IncidentServiceConfig {
  readonly grpcHost: string;
  readonly grpcPort: number;
  readonly databaseUrl: string | undefined;
  readonly defaultPageLimit: number;
  readonly maxPageLimit: number;
}

/**
 * Parses and validates incident-service environment configuration once at startup.
 */
export function loadIncidentServiceConfig(
  env: NodeJS.ProcessEnv = process.env
): IncidentServiceConfig {
  const parsed = IncidentServiceEnvSchema.parse(env);
  return Object.freeze({
    grpcHost: parsed.GRPC_HOST,
    grpcPort: parsed.GRPC_PORT,
    databaseUrl: parsed.DATABASE_URL,
    defaultPageLimit: parsed.DEFAULT_PAGE_LIMIT,
    maxPageLimit: parsed.MAX_PAGE_LIMIT,
  });
}
