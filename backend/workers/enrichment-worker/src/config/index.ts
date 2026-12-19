import { z } from 'zod';

const optionalNonEmptyString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional()
);

const optionalHttpUrl = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z
    .string()
    .trim()
    .refine(
      (raw) => {
        try {
          const parsed = new URL(raw);
          return parsed.protocol === 'http:' || parsed.protocol === 'https:';
        } catch {
          return false;
        }
      },
      { message: 'Expected a valid http or https URL' }
    )
    .optional()
);

const EnrichmentWorkerEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  GEMINI_API_KEY: optionalNonEmptyString,
  GEMINI_MODEL: z.string().trim().min(1).default('gemini-2.0-flash'),
  GROQ_API_KEY: optionalNonEmptyString,
  GROQ_MODEL: z.string().trim().min(1).default('llama-3.3-70b-versatile'),
  GOOGLE_MAPS_API_KEY: optionalNonEmptyString,
  SQS_REGION: z.string().trim().min(1).default('us-east-1'),
  SQS_ENDPOINT: optionalHttpUrl,
  SQS_BASE_QUEUE_URL: optionalHttpUrl,
  DATABASE_URL: optionalNonEmptyString,
  REDIS_URL: optionalNonEmptyString,
});

export interface EnrichmentWorkerConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly geminiApiKey: string | undefined;
  readonly geminiModel: string;
  readonly groqApiKey: string | undefined;
  readonly groqModel: string;
  readonly googleMapsApiKey: string | undefined;
  readonly sqsRegion: string;
  readonly sqsEndpoint: string | undefined;
  readonly sqsBaseQueueUrl: string | undefined;
  readonly databaseUrl: string | undefined;
  readonly redisUrl: string | undefined;
}

/**
 * Parses and validates enrichment-worker environment configuration at startup.
 */
export function loadEnrichmentWorkerConfig(
  env: NodeJS.ProcessEnv = process.env
): EnrichmentWorkerConfig {
  const parsed = EnrichmentWorkerEnvSchema.parse(env);
  return Object.freeze({
    nodeEnv: parsed.NODE_ENV,
    geminiApiKey: parsed.GEMINI_API_KEY,
    geminiModel: parsed.GEMINI_MODEL,
    groqApiKey: parsed.GROQ_API_KEY,
    groqModel: parsed.GROQ_MODEL,
    googleMapsApiKey: parsed.GOOGLE_MAPS_API_KEY,
    sqsRegion: parsed.SQS_REGION,
    sqsEndpoint: parsed.SQS_ENDPOINT,
    sqsBaseQueueUrl: parsed.SQS_BASE_QUEUE_URL,
    databaseUrl: parsed.DATABASE_URL,
    redisUrl: parsed.REDIS_URL,
  });
}
