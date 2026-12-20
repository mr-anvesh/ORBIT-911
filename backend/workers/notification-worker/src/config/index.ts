import { z } from 'zod';

export const DEFAULT_SQS_REGION = 'us-east-1';
export const DEFAULT_DEDUP_TTL_SECONDS = 86_400;
export const DEFAULT_DEDUP_MAX_ENTRIES = 10_000;
export const DEFAULT_CIRCUIT_BREAKER_FAILURE_THRESHOLD = 3;
export const DEFAULT_CIRCUIT_BREAKER_RESET_TIMEOUT_MS = 30_000;

const SNS_ARN_REGEX = /^arn:aws(?:-[a-z0-9-]+)?:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9._-]+$/;

const optionalNonEmptyString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional()
);

const optionalHttpUrl = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z
    .url()
    .refine((value) => {
      const protocol = new URL(value).protocol;
      return protocol === 'http:' || protocol === 'https:';
    }, 'Must be an HTTP or HTTPS URL')
    .optional()
);

const optionalRedisUrl = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z
    .url()
    .refine((value) => {
      const protocol = new URL(value).protocol;
      return protocol === 'redis:' || protocol === 'rediss:';
    }, 'Must be a redis:// or rediss:// URL')
    .optional()
);

const optionalSnsTopicArn = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().regex(SNS_ARN_REGEX, 'Must be a valid SNS topic ARN').optional()
);

const optionalEmail = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.email().optional()
);

const dryRunSchema = z.preprocess((value) => {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    return false;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') {
      return true;
    }
    if (normalized === 'false') {
      return false;
    }
  }
  return value;
}, z.boolean());

export const NotificationWorkerEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    SQS_REGION: z.string().trim().min(1).default(DEFAULT_SQS_REGION),
    AWS_REGION: z.string().trim().min(1).default(DEFAULT_SQS_REGION),
    AWS_ACCESS_KEY_ID: optionalNonEmptyString,
    AWS_SECRET_ACCESS_KEY: optionalNonEmptyString,
    AWS_SESSION_TOKEN: optionalNonEmptyString,
    SQS_ENDPOINT: optionalHttpUrl,
    SQS_BASE_QUEUE_URL: optionalHttpUrl,
    REDIS_URL: optionalRedisUrl,
    SNS_TOPIC_ARN: optionalSnsTopicArn,
    SES_FROM_EMAIL: optionalEmail,
    NOTIFICATIONS_DRY_RUN: dryRunSchema,
    SNS_ENDPOINT: optionalHttpUrl,
    SES_ENDPOINT: optionalHttpUrl,
    SES_TO_EMAIL: optionalEmail,
    WORKER_ID: optionalNonEmptyString,
    NOTIFICATION_DEDUP_TTL_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_DEDUP_TTL_SECONDS),
    CIRCUIT_BREAKER_FAILURE_THRESHOLD: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_CIRCUIT_BREAKER_FAILURE_THRESHOLD),
    CIRCUIT_BREAKER_RESET_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_CIRCUIT_BREAKER_RESET_TIMEOUT_MS),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && env.NOTIFICATIONS_DRY_RUN) {
      ctx.addIssue({
        code: 'custom',
        message: 'NOTIFICATIONS_DRY_RUN cannot be enabled when NODE_ENV is production',
        path: ['NOTIFICATIONS_DRY_RUN'],
      });
    }
  });

export interface NotificationWorkerConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly sqsRegion: string;
  readonly awsRegion: string;
  readonly awsAccessKeyId: string | undefined;
  readonly awsSecretAccessKey: string | undefined;
  readonly awsSessionToken: string | undefined;
  readonly sqsEndpoint: string | undefined;
  readonly sqsBaseQueueUrl: string | undefined;
  readonly redisUrl: string | undefined;
  readonly snsTopicArn: string | undefined;
  readonly sesFromEmail: string | undefined;
  readonly notificationsDryRun: boolean;
  readonly snsEndpoint: string | undefined;
  readonly sesEndpoint: string | undefined;
  readonly sesToEmail: string | undefined;
  readonly workerId: string | undefined;
  readonly dedupTtlSeconds: number;
  readonly circuitBreakerFailureThreshold: number;
  readonly circuitBreakerResetTimeoutMs: number;
}

/**
 * Parses and validates notification-worker environment configuration once at startup.
 */
export function loadNotificationWorkerConfig(
  env: NodeJS.ProcessEnv = process.env
): NotificationWorkerConfig {
  const parsed = NotificationWorkerEnvSchema.parse(env);

  return Object.freeze({
    nodeEnv: parsed.NODE_ENV,
    sqsRegion: parsed.SQS_REGION,
    awsRegion: parsed.AWS_REGION,
    awsAccessKeyId: parsed.AWS_ACCESS_KEY_ID,
    awsSecretAccessKey: parsed.AWS_SECRET_ACCESS_KEY,
    awsSessionToken: parsed.AWS_SESSION_TOKEN,
    sqsEndpoint: parsed.SQS_ENDPOINT,
    sqsBaseQueueUrl: parsed.SQS_BASE_QUEUE_URL,
    redisUrl: parsed.REDIS_URL,
    snsTopicArn: parsed.SNS_TOPIC_ARN,
    sesFromEmail: parsed.SES_FROM_EMAIL,
    notificationsDryRun: parsed.NOTIFICATIONS_DRY_RUN,
    snsEndpoint: parsed.SNS_ENDPOINT,
    sesEndpoint: parsed.SES_ENDPOINT,
    sesToEmail: parsed.SES_TO_EMAIL,
    workerId: parsed.WORKER_ID,
    dedupTtlSeconds: parsed.NOTIFICATION_DEDUP_TTL_SECONDS,
    circuitBreakerFailureThreshold: parsed.CIRCUIT_BREAKER_FAILURE_THRESHOLD,
    circuitBreakerResetTimeoutMs: parsed.CIRCUIT_BREAKER_RESET_TIMEOUT_MS,
  });
}
