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
    .url()
    .refine(
      (raw) => {
        const protocol = new URL(raw).protocol;
        return protocol === 'http:' || protocol === 'https:';
      },
      { message: 'Must use http or https protocol' }
    )
    .optional()
);

const EscalationWorkerEnvSchema = z.object({
  SCAN_INTERVAL_MS: z.coerce.number().int().positive().default(5000),
  BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(50),
  MAX_ASSIGNMENT_ATTEMPTS: z.coerce.number().int().positive().default(3),
  UNKNOWN_RECONCILE_GRACE_SECONDS: z.coerce.number().int().min(0).default(60),
  SQS_REGION: z.string().trim().min(1).default('us-east-1'),
  SQS_ENDPOINT: optionalHttpUrl,
  SQS_BASE_QUEUE_URL: optionalHttpUrl,
  NOTIFICATION_QUEUE_URL: optionalHttpUrl,
  DATABASE_URL: optionalNonEmptyString,
});

export interface EscalationWorkerConfig {
  readonly scanIntervalMs: number;
  readonly batchSize: number;
  readonly maxAssignmentAttempts: number;
  readonly unknownReconcileGraceSeconds: number;
  readonly sqsRegion: string;
  readonly sqsEndpoint: string | undefined;
  readonly sqsBaseQueueUrl: string | undefined;
  readonly notificationQueueUrl: string | undefined;
  readonly databaseUrl: string | undefined;
}

/**
 * Parses and validates escalation-worker environment configuration once at startup.
 */
export function loadEscalationWorkerConfig(
  env: NodeJS.ProcessEnv = process.env
): EscalationWorkerConfig {
  const parsed = EscalationWorkerEnvSchema.parse(env);
  return Object.freeze({
    scanIntervalMs: parsed.SCAN_INTERVAL_MS,
    batchSize: parsed.BATCH_SIZE,
    maxAssignmentAttempts: parsed.MAX_ASSIGNMENT_ATTEMPTS,
    unknownReconcileGraceSeconds: parsed.UNKNOWN_RECONCILE_GRACE_SECONDS,
    sqsRegion: parsed.SQS_REGION,
    sqsEndpoint: parsed.SQS_ENDPOINT,
    sqsBaseQueueUrl: parsed.SQS_BASE_QUEUE_URL,
    notificationQueueUrl: parsed.NOTIFICATION_QUEUE_URL,
    databaseUrl: parsed.DATABASE_URL,
  });
}
