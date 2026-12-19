import { hostname } from 'node:os';
import { LOCATION_INGEST_STREAM_KEY } from '@orbit/redis';
import { z } from 'zod';

const optionalNonEmptyString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional()
);

const LocationSinkEnvSchema = z.object({
  STREAM_NAME: z.string().trim().min(1).default(LOCATION_INGEST_STREAM_KEY),
  CONSUMER_GROUP: z.string().trim().min(1).default('location-sink'),
  CONSUMER_NAME: optionalNonEmptyString,
  BATCH_SIZE: z.coerce.number().int().min(1).max(10_000).default(100),
  POLL_BLOCK_MS: z.coerce.number().int().min(0).max(60_000).default(1000),
  REDIS_URL: optionalNonEmptyString,
  DATABASE_URL: optionalNonEmptyString,
});

export interface LocationSinkConfig {
  readonly streamName: string;
  readonly consumerGroup: string;
  readonly consumerName: string;
  readonly batchSize: number;
  readonly pollBlockMs: number;
  readonly redisUrl: string | undefined;
  readonly databaseUrl: string | undefined;
}

/**
 * Parses and validates location-sink-worker environment configuration once at startup.
 */
export function loadLocationSinkConfig(env: NodeJS.ProcessEnv = process.env): LocationSinkConfig {
  const parsed = LocationSinkEnvSchema.parse(env);
  return Object.freeze({
    streamName: parsed.STREAM_NAME,
    consumerGroup: parsed.CONSUMER_GROUP,
    consumerName: parsed.CONSUMER_NAME ?? `location-sink-${hostname()}-${process.pid}`,
    batchSize: parsed.BATCH_SIZE,
    pollBlockMs: parsed.POLL_BLOCK_MS,
    redisUrl: parsed.REDIS_URL,
    databaseUrl: parsed.DATABASE_URL,
  });
}
