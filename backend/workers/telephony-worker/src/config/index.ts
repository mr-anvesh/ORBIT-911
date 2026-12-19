import { z } from 'zod';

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

const demoModeSchema = z.preprocess((value) => {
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

export const TelephonyWorkerEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    DEMO_MODE: demoModeSchema,
    VAPI_API_KEY: optionalNonEmptyString,
    VAPI_PHONE_NUMBER_ID: optionalNonEmptyString,
    VAPI_ASSISTANT_ID: optionalNonEmptyString,
    TWILIO_ACCOUNT_SID: optionalNonEmptyString,
    TWILIO_AUTH_TOKEN: optionalNonEmptyString,
    TWILIO_PHONE_NUMBER: optionalNonEmptyString,
    SQS_REGION: z.string().trim().min(1).default('us-east-1'),
    SQS_ENDPOINT: optionalHttpUrl,
    SQS_BASE_QUEUE_URL: optionalHttpUrl,
    DATABASE_URL: optionalNonEmptyString,
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && env.DEMO_MODE) {
      ctx.addIssue({
        code: 'custom',
        message: 'DEMO_MODE cannot be enabled when NODE_ENV is production',
        path: ['DEMO_MODE'],
      });
    }
  });

export interface TelephonyWorkerConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly demoMode: boolean;
  readonly vapiApiKey: string | undefined;
  readonly vapiPhoneNumberId: string | undefined;
  readonly vapiAssistantId: string | undefined;
  readonly twilioAccountSid: string | undefined;
  readonly twilioAuthToken: string | undefined;
  readonly twilioPhoneNumber: string | undefined;
  readonly sqsRegion: string;
  readonly sqsEndpoint: string | undefined;
  readonly sqsBaseQueueUrl: string | undefined;
  readonly databaseUrl: string | undefined;
}

/**
 * Parses and validates telephony-worker environment configuration once at startup.
 */
export function loadTelephonyWorkerConfig(
  env: NodeJS.ProcessEnv = process.env
): TelephonyWorkerConfig {
  const parsed = TelephonyWorkerEnvSchema.parse(env);

  return Object.freeze({
    nodeEnv: parsed.NODE_ENV,
    demoMode: parsed.DEMO_MODE,
    vapiApiKey: parsed.VAPI_API_KEY,
    vapiPhoneNumberId: parsed.VAPI_PHONE_NUMBER_ID,
    vapiAssistantId: parsed.VAPI_ASSISTANT_ID,
    twilioAccountSid: parsed.TWILIO_ACCOUNT_SID,
    twilioAuthToken: parsed.TWILIO_AUTH_TOKEN,
    twilioPhoneNumber: parsed.TWILIO_PHONE_NUMBER,
    sqsRegion: parsed.SQS_REGION,
    sqsEndpoint: parsed.SQS_ENDPOINT,
    sqsBaseQueueUrl: parsed.SQS_BASE_QUEUE_URL,
    databaseUrl: parsed.DATABASE_URL,
  });
}
