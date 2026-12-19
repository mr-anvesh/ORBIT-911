import { SQSClient, type SQSClientConfig } from '@aws-sdk/client-sqs';
import { DomainError, SQS_QUEUE_NAMES, type SqsQueueName } from '@orbit/contracts';

export const DEFAULT_ELASTICMQ_ENDPOINT = 'http://localhost:9324';

export interface SqsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

export interface CreateSqsClientOptions {
  readonly region: string;
  readonly endpoint?: string;
  readonly credentials?: SqsCredentials;
  readonly maxAttempts?: number;
}

export type QueueUrlMap = Readonly<Record<SqsQueueName, string>>;

function assertNonEmptyString(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: `${fieldName} must be a non-empty string`,
    });
  }
  return trimmed;
}

export function assertHttpUrl(value: string, fieldName: string): string {
  const trimmed = assertNonEmptyString(value, fieldName);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (cause) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: `${fieldName} must be a valid HTTP or HTTPS URL`,
      cause,
    });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: `${fieldName} must use http or https protocol`,
    });
  }

  return trimmed;
}

/**
 * Creates an AWS SDK v3 SQSClient supporting both local ElasticMQ endpoints and AWS Pod Identity / Task Roles.
 * When credentials are omitted, the SDK's default credential provider chain is used.
 */
export function createSqsClient(options: CreateSqsClientOptions): SQSClient {
  const region = assertNonEmptyString(options.region, 'region');
  const config: SQSClientConfig = {
    region,
  };

  if (options.endpoint !== undefined) {
    config.endpoint = assertHttpUrl(options.endpoint, 'endpoint');
  }

  if (options.credentials !== undefined) {
    const accessKeyId = assertNonEmptyString(
      options.credentials.accessKeyId,
      'credentials.accessKeyId'
    );
    const secretAccessKey = assertNonEmptyString(
      options.credentials.secretAccessKey,
      'credentials.secretAccessKey'
    );
    config.credentials = {
      accessKeyId,
      secretAccessKey,
      ...(options.credentials.sessionToken !== undefined
        ? {
            sessionToken: assertNonEmptyString(
              options.credentials.sessionToken,
              'credentials.sessionToken'
            ),
          }
        : {}),
    };
  }

  if (options.maxAttempts !== undefined) {
    if (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 1) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: 'maxAttempts must be a positive integer',
      });
    }
    config.maxAttempts = options.maxAttempts;
  }

  return new SQSClient(config);
}

/**
 * Maps all ORBIT SQS queue names (6 priority queues + orbit-dead DLQ) onto a base queue URL.
 */
export function buildQueueUrlMap(baseQueueUrl: string): QueueUrlMap {
  const normalizedBase = assertHttpUrl(baseQueueUrl, 'baseQueueUrl').replace(/\/+$/, '');

  return {
    [SQS_QUEUE_NAMES.INCIDENT_CREATED]: `${normalizedBase}/${SQS_QUEUE_NAMES.INCIDENT_CREATED}`,
    [SQS_QUEUE_NAMES.AI_CLASSIFICATION]: `${normalizedBase}/${SQS_QUEUE_NAMES.AI_CLASSIFICATION}`,
    [SQS_QUEUE_NAMES.LOCATION_GEOCODING]: `${normalizedBase}/${SQS_QUEUE_NAMES.LOCATION_GEOCODING}`,
    [SQS_QUEUE_NAMES.EMERGENCY_DISPATCH]: `${normalizedBase}/${SQS_QUEUE_NAMES.EMERGENCY_DISPATCH}`,
    [SQS_QUEUE_NAMES.EMERGENCY_ESCALATION]: `${normalizedBase}/${SQS_QUEUE_NAMES.EMERGENCY_ESCALATION}`,
    [SQS_QUEUE_NAMES.NOTIFICATION_SEND]: `${normalizedBase}/${SQS_QUEUE_NAMES.NOTIFICATION_SEND}`,
    [SQS_QUEUE_NAMES.DEAD_LETTER]: `${normalizedBase}/${SQS_QUEUE_NAMES.DEAD_LETTER}`,
  };
}
