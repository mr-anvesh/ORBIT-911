import {
  DomainError,
  type CorrelationId,
  type IncidentId,
  type JurisdictionId,
} from '@orbit/contracts';
import type { Logger } from '@orbit/observability';

export const NOTIFICATION_EVENT_TYPES = [
  'incident.enriched',
  'incident.approved',
  'incident.rejected',
  'incident.resolved',
  'dispatch.attempt_requested',
  'dispatch.acknowledged',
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
  readonly fetchFn?: FetchFn;
  readonly timeoutMs?: number;
  readonly logger?: Logger;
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
  private readonly fetchFn: FetchFn;
  private readonly timeoutMs: number;
  private readonly logger: Logger | undefined;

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
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.logger = options.logger;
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

    const response = await this.fetchWithTimeout(this.snsEndpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
        'x-orbit-idempotency-key': message.eventId,
        'x-orbit-correlation-id': message.correlationId,
      },
      body: params.toString(),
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
    const response = await this.fetchWithTimeout(this.sesEndpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-orbit-idempotency-key': message.eventId,
        'x-orbit-correlation-id': message.correlationId,
      },
      body: JSON.stringify({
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
          { Name: 'eventId', Value: message.eventId },
          { Name: 'eventType', Value: message.eventType },
          { Name: 'severity', Value: message.severity },
        ],
      }),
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
