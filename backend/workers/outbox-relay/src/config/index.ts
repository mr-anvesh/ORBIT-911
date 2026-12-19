import { hostname } from 'node:os';
import { z } from 'zod';

export const DEFAULT_WORKER_ID_PREFIX = 'outbox-relay';
export const DEFAULT_POLL_INTERVAL_MS = 500;
export const DEFAULT_BATCH_SIZE = 25;
export const DEFAULT_LEASE_SECONDS = 30;
export const DEFAULT_MAX_ATTEMPTS = 10;
export const DEFAULT_SQS_REGION = 'us-east-1';
export const DEFAULT_SQS_BASE_QUEUE_URL = 'http://localhost:9324/000000000000';

const optionalNonEmptyString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional()
);

const httpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'Expected a valid http or https URL' }
  );

const optionalHttpUrlSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  httpUrlSchema.optional()
);

const OutboxRelayEnvSchema = z.object({
  WORKER_ID: optionalNonEmptyString,
  POLL_INTERVAL_MS: z.coerce.number().int().positive().default(DEFAULT_POLL_INTERVAL_MS),
  BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(DEFAULT_BATCH_SIZE),
  LEASE_SECONDS: z.coerce.number().finite().positive().default(DEFAULT_LEASE_SECONDS),
  MAX_ATTEMPTS: z.coerce.number().int().min(1).default(DEFAULT_MAX_ATTEMPTS),
  SQS_REGION: z.string().trim().min(1).default(DEFAULT_SQS_REGION),
  SQS_ENDPOINT: optionalHttpUrlSchema,
  SQS_BASE_QUEUE_URL: httpUrlSchema.default(DEFAULT_SQS_BASE_QUEUE_URL),
  DATABASE_URL: optionalNonEmptyString,
});

export interface OutboxRelayConfig {
  readonly workerId: string;
  readonly pollIntervalMs: number;
  readonly batchSize: number;
  readonly leaseSeconds: number;
  readonly maxAttempts: number;
  readonly sqsRegion: string;
  readonly sqsEndpoint: string | undefined;
  readonly sqsBaseQueueUrl: string;
  readonly databaseUrl: string | undefined;
}

function buildDefaultWorkerId(): string {
  return `${DEFAULT_WORKER_ID_PREFIX}-${hostname()}-${process.pid}`;
}

/**
 * Parses and validates outbox-relay environment configuration once at startup.
 */
export function loadOutboxRelayConfig(env: NodeJS.ProcessEnv = process.env): OutboxRelayConfig {
  const parsed = OutboxRelayEnvSchema.parse(env);

  return Object.freeze({
    workerId: parsed.WORKER_ID ?? buildDefaultWorkerId(),
    pollIntervalMs: parsed.POLL_INTERVAL_MS,
    batchSize: parsed.BATCH_SIZE,
    leaseSeconds: parsed.LEASE_SECONDS,
    maxAttempts: parsed.MAX_ATTEMPTS,
    sqsRegion: parsed.SQS_REGION,
    sqsEndpoint: parsed.SQS_ENDPOINT,
    sqsBaseQueueUrl: parsed.SQS_BASE_QUEUE_URL,
    databaseUrl: parsed.DATABASE_URL,
  });
}
