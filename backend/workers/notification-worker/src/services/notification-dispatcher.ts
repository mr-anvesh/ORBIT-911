import { createHash, createHmac } from 'node:crypto';
import {
  DomainError,
  type CorrelationId,
  type IncidentId,
  type JurisdictionId,
} from '@orbit/contracts';
import type { Logger } from '@orbit/observability';

const DEFAULT_AWS_REGION = 'us-east-1';

interface AwsSigV4Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly region: string;
}

function nonEmptyString(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hmacSha256(key: string | Buffer, value: string): Buffer {
  return createHmac('sha256', key).update(value, 'utf8').digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function canonicalizePath(pathname: string): string {
  if (pathname === '' || pathname === '/') {
    return '/';
  }
  return pathname
    .split('/')
    .map((segment) => {
      try {
        return encodeRfc3986(decodeURIComponent(segment));
      } catch {
        return segment;
      }
    })
    .join('/');
}

function canonicalizeQuery(searchParams: URLSearchParams): string {
  return [...searchParams.entries()]
    .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(value)] as const)
    .sort(([aKey, aVal], [bKey, bVal]) =>
      aKey === bKey ? aVal.localeCompare(bVal) : aKey.localeCompare(bKey)
    )
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
}

function formatAmzDate(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function signAwsSigV4(input: {
  readonly method: string;
  readonly url: string;
  readonly service: 'sns' | 'ses';
  readonly body: string;
  readonly contentType: string;
  readonly credentials: AwsSigV4Credentials;
  readonly now: Date;
}): Record<string, string> {
  const parsedUrl = new URL(input.url);
  const amzDate = formatAmzDate(input.now);
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(input.body);

  const canonicalHeaderEntries: Array<readonly [string, string]> = [
    ['content-type', input.contentType.trim()],
    ['host', parsedUrl.host],
    ['x-amz-content-sha256', payloadHash],
    ['x-amz-date', amzDate],
  ];
  if (input.credentials.sessionToken !== undefined) {
    canonicalHeaderEntries.push(['x-amz-security-token', input.credentials.sessionToken]);
  }
  canonicalHeaderEntries.sort(([a], [b]) => a.localeCompare(b));

  const canonicalHeaders = canonicalHeaderEntries
    .map(([key, value]) => `${key}:${value}\n`)
    .join('');
  const signedHeaders = canonicalHeaderEntries.map(([key]) => key).join(';');

  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalizePath(parsedUrl.pathname),
    canonicalizeQuery(parsedUrl.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${input.credentials.region}/${input.service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${input.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, input.credentials.region);
  const kService = hmacSha256(kRegion, input.service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authHeaders: Record<string, string> = {
    Authorization: `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
  };
  if (input.credentials.sessionToken !== undefined) {
    authHeaders['x-amz-security-token'] = input.credentials.sessionToken;
  }

  return authHeaders;
}

export const NOTIFICATION_EVENT_TYPES = [
  'incident.enriched',
  'incident.approved',
  'incident.rejected',
  'incident.resolved',
  'dispatch.attempt_requested',
  'dispatch.acknowledged',
  'dispatch.escalation_requested',
] as const;

export type NotificationEventType = (typeof NOTIFICATION_EVENT_TYPES)[number];
export type NotificationChannel = 'sns' | 'ses';
export type NotificationSeverity = 'critical' | 'high' | 'medium' | 'low';

export type FetchFn = typeof globalThis.fetch;

const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;

export interface NotificationMessage {
  readonly eventId: string;
  readonly eventType: NotificationEventType;
  readonly correlationId: CorrelationId;
  readonly jurisdictionId: JurisdictionId;
  readonly incidentId: IncidentId;
  readonly channel: NotificationChannel;
  readonly severity: NotificationSeverity;
  readonly subject: string;
  readonly body: string;
  readonly occurredAt: string;
}

export interface NotificationDispatchResult {
  readonly provider: NotificationChannel;
  readonly messageId: string;
  readonly dryRun: boolean;
}

/**
 * Injectable adapter interface for delivering SNS and SES notifications.
 */
export interface NotificationDispatcher {
  send(message: NotificationMessage): Promise<NotificationDispatchResult>;
}

export interface HttpNotificationDispatcherOptions {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly dryRun: boolean;
  readonly snsTopicArn?: string;
  readonly snsEndpoint?: string;
  readonly sesFromEmail?: string;
  readonly sesToEmail?: string;
  readonly sesEndpoint?: string;
  readonly awsRegion?: string;
  readonly awsAccessKeyId?: string;
  readonly awsSecretAccessKey?: string;
  readonly awsSessionToken?: string;
  readonly fetchFn?: FetchFn;
  readonly timeoutMs?: number;
  readonly logger?: Logger;
  readonly now?: () => Date;
}

/**
 * HTTP-based SNS/SES notification dispatcher using injectable native `fetch`.
 *
 * - Rejects `dryRun: true` when `nodeEnv === 'production'`.
 * - Rejects unconfigured SNS/SES channels with `PROVIDER_UNAVAILABLE` rather than faking delivery.
 * - Allows dry-run delivery strictly outside production.
 */
export class HttpNotificationDispatcher implements NotificationDispatcher {
  private readonly nodeEnv: 'development' | 'test' | 'production';
  private readonly dryRun: boolean;
  private readonly snsTopicArn: string | undefined;
  private readonly snsEndpoint: string | undefined;
  private readonly sesFromEmail: string | undefined;
  private readonly sesToEmail: string | undefined;
  private readonly sesEndpoint: string | undefined;
  private readonly awsRegion: string;
  private readonly awsAccessKeyId: string | undefined;
  private readonly awsSecretAccessKey: string | undefined;
  private readonly awsSessionToken: string | undefined;
  private readonly fetchFn: FetchFn;
  private readonly timeoutMs: number;
  private readonly logger: Logger | undefined;
  private readonly now: () => Date;

  public constructor(options: HttpNotificationDispatcherOptions) {
    if (options.nodeEnv === 'production' && options.dryRun) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: 'NOTIFICATIONS_DRY_RUN cannot be enabled when NODE_ENV is production',
      });
    }

    this.nodeEnv = options.nodeEnv;
    this.dryRun = options.dryRun;
    this.snsTopicArn = options.snsTopicArn;
    this.snsEndpoint = options.snsEndpoint;
    this.sesFromEmail = options.sesFromEmail;
    this.sesToEmail = options.sesToEmail;
    this.sesEndpoint = options.sesEndpoint;
    this.awsRegion =
      nonEmptyString(options.awsRegion) ??
      nonEmptyString(process.env.AWS_REGION) ??
      DEFAULT_AWS_REGION;
    this.awsAccessKeyId =
      nonEmptyString(options.awsAccessKeyId) ?? nonEmptyString(process.env.AWS_ACCESS_KEY_ID);
    this.awsSecretAccessKey =
      nonEmptyString(options.awsSecretAccessKey) ??
      nonEmptyString(process.env.AWS_SECRET_ACCESS_KEY);
    this.awsSessionToken =
      nonEmptyString(options.awsSessionToken) ?? nonEmptyString(process.env.AWS_SESSION_TOKEN);
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.logger = options.logger;
    this.now = options.now ?? (() => new Date());
  }

  public isSnsConfigured(): boolean {
    return this.snsTopicArn !== undefined && this.snsEndpoint !== undefined;
  }

  public isSesConfigured(): boolean {
    return this.sesFromEmail !== undefined && this.sesEndpoint !== undefined;
  }

  public async send(message: NotificationMessage): Promise<NotificationDispatchResult> {
    if (this.dryRun) {
      if (this.nodeEnv === 'production') {
        throw new DomainError({
          code: 'VALIDATION_ERROR',
          message: 'NOTIFICATIONS_DRY_RUN cannot be enabled when NODE_ENV is production',
        });
      }

      const dryRunMessageId = `dry-run:${message.channel}:${message.eventId}`;
      this.logger?.info(
        {
          eventId: message.eventId,
          eventType: message.eventType,
          channel: message.channel,
          severity: message.severity,
          dryRunMessageId,
        },
        'Dry-run notification recorded'
      );
      return {
        provider: message.channel,
        messageId: dryRunMessageId,
        dryRun: true,
      };
    }

    if (message.channel === 'sns') {
      return this.sendSns(message);
    }

    return this.sendSes(message);
  }

  private async sendSns(message: NotificationMessage): Promise<NotificationDispatchResult> {
    if (this.snsTopicArn === undefined || this.snsEndpoint === undefined) {
      throw new DomainError({
        code: 'PROVIDER_UNAVAILABLE',
        message:
          'SNS notification provider is not configured (SNS_TOPIC_ARN and SNS_ENDPOINT required)',
        details: { channel: 'sns', nodeEnv: this.nodeEnv },
      });
    }

    const params = new URLSearchParams({
      Action: 'Publish',
      TopicArn: this.snsTopicArn,
      Subject: message.subject.slice(0, 100),
      Message: message.body,
      'MessageAttributes.entry.1.Name': 'eventId',
      'MessageAttributes.entry.1.Value.DataType': 'String',
      'MessageAttributes.entry.1.Value.StringValue': message.eventId,
      'MessageAttributes.entry.2.Name': 'eventType',
      'MessageAttributes.entry.2.Value.DataType': 'String',
      'MessageAttributes.entry.2.Value.StringValue': message.eventType,
      'MessageAttributes.entry.3.Name': 'severity',
      'MessageAttributes.entry.3.Value.DataType': 'String',
      'MessageAttributes.entry.3.Value.StringValue': message.severity,
    });

    const contentType = 'application/x-www-form-urlencoded; charset=utf-8';
    const body = params.toString();
    const headers = this.buildSignedHeaders({
      service: 'sns',
      url: this.snsEndpoint,
      body,
      contentType,
      eventId: message.eventId,
      correlationId: message.correlationId,
    });

    const response = await this.fetchWithTimeout(this.snsEndpoint, {
      method: 'POST',
      headers,
      body,
    });

    if (!response.ok) {
      throw new DomainError({
        code: 'PROVIDER_UNAVAILABLE',
        message: `SNS publish failed with HTTP ${response.status}`,
        details: { channel: 'sns', status: response.status, eventId: message.eventId },
      });
    }

    const providerId = response.headers.get('x-amzn-requestid') ?? `sns:${message.eventId}`;
    return {
      provider: 'sns',
      messageId: providerId,
      dryRun: false,
    };
  }

  private async sendSes(message: NotificationMessage): Promise<NotificationDispatchResult> {
    if (this.sesFromEmail === undefined || this.sesEndpoint === undefined) {
      throw new DomainError({
        code: 'PROVIDER_UNAVAILABLE',
        message:
          'SES notification provider is not configured (SES_FROM_EMAIL and SES_ENDPOINT required)',
        details: { channel: 'ses', nodeEnv: this.nodeEnv },
      });
    }

    const recipient = this.sesToEmail ?? this.sesFromEmail;
    const contentType = 'application/json';
    const body = JSON.stringify({
      FromEmailAddress: this.sesFromEmail,
      Destination: { ToAddresses: [recipient] },
      Content: {
        Simple: {
          Subject: { Data: message.subject, Charset: 'UTF-8' },
          Body: {
            Text: { Data: message.body, Charset: 'UTF-8' },
          },
        },
      },
      EmailTags: [
        { Name: 'eventId', Value: message.eventId.replace(/[^A-Za-z0-9_-]/g, '_') },
        { Name: 'eventType', Value: message.eventType.replace(/[^A-Za-z0-9_-]/g, '_') },
        { Name: 'severity', Value: message.severity.replace(/[^A-Za-z0-9_-]/g, '_') },
      ],
    });
    const headers = this.buildSignedHeaders({
      service: 'ses',
      url: this.sesEndpoint,
      body,
      contentType,
      eventId: message.eventId,
      correlationId: message.correlationId,
    });

    const response = await this.fetchWithTimeout(this.sesEndpoint, {
      method: 'POST',
      headers,
      body,
    });

    if (!response.ok) {
      throw new DomainError({
        code: 'PROVIDER_UNAVAILABLE',
        message: `SES send failed with HTTP ${response.status}`,
        details: { channel: 'ses', status: response.status, eventId: message.eventId },
      });
    }

    const providerId = response.headers.get('x-amzn-requestid') ?? `ses:${message.eventId}`;
    return {
      provider: 'ses',
      messageId: providerId,
      dryRun: false,
    };
  }

  private buildSignedHeaders(input: {
    readonly service: 'sns' | 'ses';
    readonly url: string;
    readonly body: string;
    readonly contentType: string;
    readonly eventId: string;
    readonly correlationId: string;
  }): Record<string, string> {
    const baseHeaders: Record<string, string> = {
      'content-type': input.contentType,
      'x-orbit-idempotency-key': input.eventId,
      'x-orbit-correlation-id': input.correlationId,
    };

    if (this.awsAccessKeyId !== undefined && this.awsSecretAccessKey !== undefined) {
      const sigV4Headers = signAwsSigV4({
        method: 'POST',
        url: input.url,
        service: input.service,
        body: input.body,
        contentType: input.contentType,
        credentials: {
          accessKeyId: this.awsAccessKeyId,
          secretAccessKey: this.awsSecretAccessKey,
          region: this.awsRegion,
          ...(this.awsSessionToken !== undefined ? { sessionToken: this.awsSessionToken } : {}),
        },
        now: this.now(),
      });
      return { ...baseHeaders, ...sigV4Headers };
    }

    if (this.nodeEnv === 'production') {
      throw new DomainError({
        code: 'PROVIDER_UNAVAILABLE',
        message:
          'AWS credentials (AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY) are required for signed SNS/SES requests in production',
        details: { channel: input.service, nodeEnv: this.nodeEnv },
      });
    }

    return baseHeaders;
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchFn(url, {
        ...init,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (cause) {
      throw new DomainError({
        code: 'PROVIDER_UNAVAILABLE',
        message: `Notification HTTP request to ${url} failed`,
        cause,
      });
    }
  }
}
