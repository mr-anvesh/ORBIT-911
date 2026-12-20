import { randomUUID } from 'node:crypto';
import {
  DomainError,
  WsServerEventSchema,
  type DomainEventV1,
  type IncidentSummary,
  type WsServerEvent,
} from '@orbit/contracts';
import type { Logger } from '@orbit/observability';
import {
  publishRealtimeEvent,
  realtimeIncidentChannel,
  realtimeJurisdictionChannel,
  realtimeUnitChannel,
  type PubSubPublisherClient,
} from '@orbit/redis';
import {
  DEFAULT_CIRCUIT_BREAKER_FAILURE_THRESHOLD,
  DEFAULT_CIRCUIT_BREAKER_RESET_TIMEOUT_MS,
  DEFAULT_DEDUP_MAX_ENTRIES,
  DEFAULT_DEDUP_TTL_SECONDS,
} from '../config/index.js';
import { CircuitBreaker, CircuitOpenError } from '../utils/circuit-breaker.js';
import {
  NOTIFICATION_EVENT_TYPES,
  type NotificationChannel,
  type NotificationDispatcher,
  type NotificationEventType,
  type NotificationMessage,
  type NotificationSeverity,
} from './notification-dispatcher.js';

export {
  HttpNotificationDispatcher,
  NOTIFICATION_EVENT_TYPES,
  type FetchFn,
  type HttpNotificationDispatcherOptions,
  type NotificationChannel,
  type NotificationDispatchResult,
  type NotificationDispatcher,
  type NotificationEventType,
  type NotificationMessage,
  type NotificationSeverity,
} from './notification-dispatcher.js';

const NOTIFICATION_EVENT_TYPE_SET: ReadonlySet<string> = new Set(NOTIFICATION_EVENT_TYPES);
const REDIS_DEDUP_KEY_PREFIX = 'orbit:notif:dedup:';

export type NotificationEventV1 = Extract<
  DomainEventV1,
  { readonly eventType: NotificationEventType }
>;

export function isNotificationEvent(event: DomainEventV1): event is NotificationEventV1 {
  return NOTIFICATION_EVENT_TYPE_SET.has(event.eventType);
}

const RELEASE_IF_OWNER_LUA =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

/**
 * Idempotency store preventing duplicate notification fan-out for the same `eventId`.
 */
export interface NotificationDedupStore {
  tryAcquire(eventId: string, token?: string): Promise<boolean>;
  release?(eventId: string, token?: string): Promise<void>;
}

export interface InMemoryNotificationDedupStoreOptions {
  readonly maxEntries?: number;
}

/**
 * Bounded FIFO in-memory deduplication store intended for tests and single-process runs.
 */
export class InMemoryNotificationDedupStore implements NotificationDedupStore {
  private readonly maxEntries: number;
  private readonly seen = new Map<string, string>();

  public constructor(options: InMemoryNotificationDedupStoreOptions = {}) {
    const maxEntries = options.maxEntries ?? DEFAULT_DEDUP_MAX_ENTRIES;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: 'maxEntries must be a positive integer',
      });
    }
    this.maxEntries = maxEntries;
  }

  public tryAcquire(eventId: string, token = '1'): Promise<boolean> {
    if (this.seen.has(eventId)) {
      return Promise.resolve(false);
    }

    if (this.seen.size >= this.maxEntries) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) {
        this.seen.delete(oldest);
      }
    }

    this.seen.set(eventId, token);
    return Promise.resolve(true);
  }

  public release(eventId: string, token?: string): Promise<void> {
    if (token === undefined || this.seen.get(eventId) === token) {
      this.seen.delete(eventId);
    }
    return Promise.resolve();
  }

  public size(): number {
    return this.seen.size;
  }
}

export interface RedisDedupClient {
  set(
    key: string,
    value: string,
    expiryMode: 'EX',
    ttlSeconds: number,
    setMode: 'NX'
  ): Promise<'OK' | null>;
  eval(script: string, numberOfKeys: number, ...args: string[]): Promise<unknown>;
  del?(key: string): Promise<number>;
}

export interface RedisNotificationDedupStoreOptions {
  readonly client: RedisDedupClient;
  readonly ttlSeconds?: number;
  readonly keyPrefix?: string;
}

/**
 * Redis `SET NX EX` deduplication adapter ready for multi-replica notification workers.
 */
export class RedisNotificationDedupStore implements NotificationDedupStore {
  private readonly client: RedisDedupClient;
  private readonly ttlSeconds: number;
  private readonly keyPrefix: string;

  public constructor(options: RedisNotificationDedupStoreOptions) {
    const ttlSeconds = options.ttlSeconds ?? DEFAULT_DEDUP_TTL_SECONDS;
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: 'ttlSeconds must be a positive integer',
      });
    }
    this.client = options.client;
    this.ttlSeconds = ttlSeconds;
    this.keyPrefix = options.keyPrefix ?? REDIS_DEDUP_KEY_PREFIX;
  }

  public async tryAcquire(eventId: string, token = '1'): Promise<boolean> {
    const result = await this.client.set(this.keyFor(eventId), token, 'EX', this.ttlSeconds, 'NX');
    return result === 'OK';
  }

  public async release(eventId: string, token?: string): Promise<void> {
    const key = this.keyFor(eventId);
    if (token !== undefined) {
      await this.client.eval(RELEASE_IF_OWNER_LUA, 1, key, token);
      return;
    }
    if (this.client.del !== undefined) {
      await this.client.del(key);
    }
  }

  private keyFor(eventId: string): string {
    if (eventId.trim().length === 0 || /[\s{}]/.test(eventId)) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: 'Invalid eventId for notification deduplication key',
      });
    }
    return `${this.keyPrefix}${eventId}`;
  }
}

export interface RealtimeDeltaTarget {
  readonly channel: string;
  readonly event: WsServerEvent;
}

export interface MappedNotificationPlan {
  readonly realtimeTargets: readonly RealtimeDeltaTarget[];
  readonly notifications: readonly NotificationMessage[];
}

export interface DeliveryOutcome {
  readonly eventId: string;
  readonly channel: NotificationChannel;
  readonly status: 'sent' | 'dry_run' | 'degraded' | 'failed';
  readonly messageId?: string;
  readonly reason?: 'circuit_open' | 'dispatch_error';
  readonly error?: unknown;
}

export interface NotificationRouteResult {
  readonly status: 'processed' | 'duplicate';
  readonly eventId: string;
  readonly eventType: NotificationEventType;
  readonly publishedChannels: readonly string[];
  readonly deliveries: readonly DeliveryOutcome[];
  readonly degraded: boolean;
}

export interface NotificationRouterOptions {
  readonly publisher: PubSubPublisherClient;
  readonly dispatcher: NotificationDispatcher;
  readonly dedupStore: NotificationDedupStore;
  readonly nodeEnv?: 'development' | 'test' | 'production';
  readonly dryRun?: boolean;
  readonly logger?: Logger;
  readonly snsCircuitBreaker?: CircuitBreaker;
  readonly sesCircuitBreaker?: CircuitBreaker;
  readonly failureThreshold?: number;
  readonly resetTimeoutMs?: number;
  readonly nextSeq?: () => number;
  readonly onBreakerStateChange?: (
    channel: NotificationChannel,
    state: 'closed' | 'open' | 'half_open'
  ) => void;
}

function buildIncidentSummary(input: {
  readonly event: Extract<
    NotificationEventV1,
    {
      readonly eventType:
        'incident.enriched' | 'incident.approved' | 'incident.rejected' | 'incident.resolved';
    }
  >;
  readonly status: IncidentSummary['status'];
  readonly version: number;
  readonly aiStatus: IncidentSummary['aiStatus'];
  readonly aiClassification: IncidentSummary['aiClassification'];
  readonly aiSeverity: IncidentSummary['aiSeverity'];
  readonly aiSummary: IncidentSummary['aiSummary'];
  readonly aiRecommendedDispatch: IncidentSummary['aiRecommendedDispatch'];
  readonly callerLocation: IncidentSummary['callerLocation'];
}): IncidentSummary {
  return {
    id: input.event.payload.incidentId,
    jurisdictionId: input.event.jurisdictionId,
    status: input.status,
    version: input.version,
    callerPhone: null,
    callerLocation: input.callerLocation,
    aiStatus: input.aiStatus,
    aiClassification: input.aiClassification,
    aiSeverity: input.aiSeverity,
    aiSummary: input.aiSummary,
    aiRecommendedDispatch: [...input.aiRecommendedDispatch],
    createdAt: input.event.occurredAt,
    updatedAt: input.event.occurredAt,
  };
}

function createNotificationMessage(
  event: NotificationEventV1,
  input: {
    readonly channel: NotificationChannel;
    readonly severity: NotificationSeverity;
    readonly subject: string;
    readonly body: string;
  }
): NotificationMessage {
  return {
    eventId: event.eventId,
    eventType: event.eventType,
    correlationId: event.correlationId,
    jurisdictionId: event.jurisdictionId,
    incidentId: event.payload.incidentId,
    channel: input.channel,
    severity: input.severity,
    subject: input.subject,
    body: input.body,
    occurredAt: event.occurredAt,
  };
}

/**
 * Pure mapper converting a `NotificationEventV1` into scoped Redis Pub/Sub deltas
 * (matching `realtime-gateway` channels and `WsServerEventSchema`) plus SNS/SES messages.
 */
export function mapNotificationEvent(
  event: NotificationEventV1,
  seq: number
): MappedNotificationPlan {
  switch (event.eventType) {
    case 'incident.enriched': {
      const severity: NotificationSeverity = event.payload.aiSeverity ?? 'medium';
      const incident = buildIncidentSummary({
        event,
        status: 'ai_analyzed',
        version: 1,
        aiStatus: event.payload.aiStatus,
        aiClassification: event.payload.aiClassification,
        aiSeverity: event.payload.aiSeverity,
        aiSummary: event.payload.aiSummary,
        aiRecommendedDispatch: event.payload.aiRecommendedDispatch,
        callerLocation: event.payload.callerLocation,
      });

      const subject = `[ORBIT][${severity.toUpperCase()}] Incident ${event.payload.incidentId} analyzed`;
      const body = [
        `Incident ${event.payload.incidentId} completed AI analysis.`,
        `Classification: ${event.payload.aiClassification ?? 'unclassified'}`,
        `Severity: ${event.payload.aiSeverity ?? 'unspecified'}`,
        `Recommended dispatch: ${event.payload.aiRecommendedDispatch.join(', ') || 'none'}`,
        event.payload.aiSummary !== null ? `Summary: ${event.payload.aiSummary}` : undefined,
      ]
        .filter((line): line is string => line !== undefined)
        .join('\n');

      return {
        realtimeTargets: [
          {
            channel: realtimeJurisdictionChannel(event.jurisdictionId),
            event: WsServerEventSchema.parse({
              type: 'incident.delta',
              jurisdictionId: event.jurisdictionId,
              incidentId: event.payload.incidentId,
              version: 1,
              seq,
              timestamp: event.occurredAt,
              incident,
            }),
          },
          {
            channel: realtimeIncidentChannel(event.payload.incidentId),
            event: WsServerEventSchema.parse({
              type: 'tracking.delta',
              incidentId: event.payload.incidentId,
              incidentStatus: 'ai_analyzed',
              seq,
              timestamp: event.occurredAt,
            }),
          },
        ],
        notifications: [
          createNotificationMessage(event, { channel: 'sns', severity, subject, body }),
          createNotificationMessage(event, { channel: 'ses', severity, subject, body }),
        ],
      };
    }

    case 'incident.approved': {
      const severity: NotificationSeverity = 'high';
      const incident = buildIncidentSummary({
        event,
        status: 'approved',
        version: event.payload.version,
        aiStatus: 'completed',
        aiClassification: null,
        aiSeverity: null,
        aiSummary: event.payload.notes,
        aiRecommendedDispatch: event.payload.dispatchServices,
        callerLocation: null,
      });

      const subject = `[ORBIT][HIGH] Incident ${event.payload.incidentId} approved`;
      const body = [
        `Incident ${event.payload.incidentId} (v${event.payload.version}) was approved by ${event.payload.approvedBy}.`,
        `Dispatch services: ${event.payload.dispatchServices.join(', ')}`,
        event.payload.notes !== null ? `Notes: ${event.payload.notes}` : undefined,
      ]
        .filter((line): line is string => line !== undefined)
        .join('\n');

      return {
        realtimeTargets: [
          {
            channel: realtimeJurisdictionChannel(event.jurisdictionId),
            event: WsServerEventSchema.parse({
              type: 'incident.delta',
              jurisdictionId: event.jurisdictionId,
              incidentId: event.payload.incidentId,
              version: event.payload.version,
              seq,
              timestamp: event.occurredAt,
              incident,
            }),
          },
          {
            channel: realtimeIncidentChannel(event.payload.incidentId),
            event: WsServerEventSchema.parse({
              type: 'tracking.delta',
              incidentId: event.payload.incidentId,
              incidentStatus: 'approved',
              seq,
              timestamp: event.occurredAt,
            }),
          },
        ],
        notifications: [
          createNotificationMessage(event, { channel: 'sns', severity, subject, body }),
          createNotificationMessage(event, { channel: 'ses', severity, subject, body }),
        ],
      };
    }

    case 'incident.rejected': {
      const severity: NotificationSeverity = 'medium';
      const incident = buildIncidentSummary({
        event,
        status: 'rejected',
        version: event.payload.version,
        aiStatus: 'completed',
        aiClassification: null,
        aiSeverity: null,
        aiSummary: event.payload.reason,
        aiRecommendedDispatch: [],
        callerLocation: null,
      });

      const subject = `[ORBIT][MEDIUM] Incident ${event.payload.incidentId} rejected`;
      const body = [
        `Incident ${event.payload.incidentId} (v${event.payload.version}) was rejected by ${event.payload.rejectedBy}.`,
        `Reason: ${event.payload.reason}`,
      ].join('\n');

      return {
        realtimeTargets: [
          {
            channel: realtimeJurisdictionChannel(event.jurisdictionId),
            event: WsServerEventSchema.parse({
              type: 'incident.delta',
              jurisdictionId: event.jurisdictionId,
              incidentId: event.payload.incidentId,
              version: event.payload.version,
              seq,
              timestamp: event.occurredAt,
              incident,
            }),
          },
          {
            channel: realtimeIncidentChannel(event.payload.incidentId),
            event: WsServerEventSchema.parse({
              type: 'tracking.delta',
              incidentId: event.payload.incidentId,
              incidentStatus: 'rejected',
              seq,
              timestamp: event.occurredAt,
            }),
          },
        ],
        notifications: [
          createNotificationMessage(event, { channel: 'sns', severity, subject, body }),
          createNotificationMessage(event, { channel: 'ses', severity, subject, body }),
        ],
      };
    }

    case 'incident.resolved': {
      const severity: NotificationSeverity = 'low';
      const incident = buildIncidentSummary({
        event,
        status: 'resolved',
        version: event.payload.version,
        aiStatus: 'completed',
        aiClassification: null,
        aiSeverity: null,
        aiSummary: event.payload.notes,
        aiRecommendedDispatch: [],
        callerLocation: null,
      });

      const subject = `[ORBIT][LOW] Incident ${event.payload.incidentId} resolved`;
      const body = [
        `Incident ${event.payload.incidentId} (v${event.payload.version}) was resolved by ${event.payload.resolvedBy}.`,
        event.payload.notes !== null ? `Notes: ${event.payload.notes}` : undefined,
      ]
        .filter((line): line is string => line !== undefined)
        .join('\n');

      return {
        realtimeTargets: [
          {
            channel: realtimeJurisdictionChannel(event.jurisdictionId),
            event: WsServerEventSchema.parse({
              type: 'incident.delta',
              jurisdictionId: event.jurisdictionId,
              incidentId: event.payload.incidentId,
              version: event.payload.version,
              seq,
              timestamp: event.occurredAt,
              incident,
            }),
          },
          {
            channel: realtimeIncidentChannel(event.payload.incidentId),
            event: WsServerEventSchema.parse({
              type: 'tracking.delta',
              incidentId: event.payload.incidentId,
              incidentStatus: 'resolved',
              seq,
              timestamp: event.occurredAt,
            }),
          },
        ],
        notifications: [
          createNotificationMessage(event, { channel: 'sns', severity, subject, body }),
          createNotificationMessage(event, { channel: 'ses', severity, subject, body }),
        ],
      };
    }

    case 'dispatch.attempt_requested': {
      const severity: NotificationSeverity = 'high';
      const subject = `[ORBIT][HIGH] Dispatch requested for unit ${event.payload.unitId} (incident ${event.payload.incidentId})`;
      const body = [
        `Unit ${event.payload.unitId} (responder ${event.payload.responderId}) has a reserved assignment ${event.payload.assignmentId} for incident ${event.payload.incidentId}.`,
        `Service type: ${event.payload.serviceType}`,
        `Attempt ID: ${event.payload.attemptId}`,
        `Deadline: ${event.payload.deadlineAt}`,
      ].join('\n');

      return {
        realtimeTargets: [
          {
            channel: realtimeUnitChannel(event.payload.unitId),
            event: WsServerEventSchema.parse({
              type: 'assignment.delta',
              unitId: event.payload.unitId,
              assignmentId: event.payload.assignmentId,
              incidentId: event.payload.incidentId,
              status: 'reserved',
              seq,
              timestamp: event.occurredAt,
            }),
          },
        ],
        notifications: [
          createNotificationMessage(event, { channel: 'sns', severity, subject, body }),
        ],
      };
    }

    case 'dispatch.acknowledged': {
      const assignmentStatus = event.payload.status ?? 'acknowledged';
      const severity: NotificationSeverity = assignmentStatus === 'cancelled' ? 'high' : 'medium';
      const subject = `[ORBIT][${severity.toUpperCase()}] Unit ${event.payload.unitId} ${assignmentStatus} incident ${event.payload.incidentId}`;
      const body = [
        `Unit ${event.payload.unitId} (responder ${event.payload.responderId}) updated assignment ${event.payload.assignmentId} for incident ${event.payload.incidentId} to status '${assignmentStatus}'.`,
        `Updated at: ${event.payload.acknowledgedAt}`,
      ].join('\n');

      const realtimeTargets: RealtimeDeltaTarget[] = [
        {
          channel: realtimeUnitChannel(event.payload.unitId),
          event: WsServerEventSchema.parse({
            type: 'assignment.delta',
            unitId: event.payload.unitId,
            assignmentId: event.payload.assignmentId,
            incidentId: event.payload.incidentId,
            status: assignmentStatus,
            seq,
            timestamp: event.payload.acknowledgedAt,
          }),
        },
      ];
      if (assignmentStatus !== 'cancelled' && assignmentStatus !== 'completed') {
        realtimeTargets.push({
          channel: realtimeIncidentChannel(event.payload.incidentId),
          event: WsServerEventSchema.parse({
            type: 'tracking.delta',
            incidentId: event.payload.incidentId,
            incidentStatus: 'dispatched',
            seq,
            timestamp: event.payload.acknowledgedAt,
          }),
        });
      }

      return {
        realtimeTargets,
        notifications: [
          createNotificationMessage(event, { channel: 'sns', severity, subject, body }),
        ],
      };
    }

    case 'dispatch.escalation_requested': {
      const severity: NotificationSeverity = event.payload.supervisorAttentionRequired
        ? 'critical'
        : 'high';
      const subject = `[ORBIT][${severity.toUpperCase()}] Escalation for incident ${event.payload.incidentId} (${event.payload.serviceType})`;
      const body = [
        `Dispatch attempt ${event.payload.attemptId} on assignment ${event.payload.assignmentId} (unit ${event.payload.unitId}) requires escalation.`,
        `Reason: ${event.payload.reason}`,
        `Attempt count: ${event.payload.attemptCount}`,
        `Assignment released: ${event.payload.assignmentReleased ? 'yes' : 'no'}`,
        `Supervisor attention required: ${event.payload.supervisorAttentionRequired ? 'yes' : 'no'}`,
      ].join('\n');

      return {
        realtimeTargets: event.payload.assignmentReleased
          ? [
              {
                channel: realtimeUnitChannel(event.payload.unitId),
                event: WsServerEventSchema.parse({
                  type: 'assignment.delta',
                  unitId: event.payload.unitId,
                  assignmentId: event.payload.assignmentId,
                  incidentId: event.payload.incidentId,
                  status: 'cancelled',
                  seq,
                  timestamp: event.payload.escalatedAt,
                }),
              },
            ]
          : [],
        notifications: [
          createNotificationMessage(event, { channel: 'sns', severity, subject, body }),
          ...(event.payload.supervisorAttentionRequired
            ? [createNotificationMessage(event, { channel: 'ses', severity, subject, body })]
            : []),
        ],
      };
    }
  }
}

/**
 * Fans out notification domain events to scoped Redis Pub/Sub channels and SNS/SES adapters
 * behind independent per-channel circuit breakers with idempotent `eventId` deduplication.
 */
export class NotificationRouter {
  private readonly publisher: PubSubPublisherClient;
  private readonly dispatcher: NotificationDispatcher;
  private readonly dedupStore: NotificationDedupStore;
  private readonly nodeEnv: 'development' | 'test' | 'production';
  private readonly dryRun: boolean;
  private readonly logger: Logger | undefined;
  private readonly breakers: Readonly<Record<NotificationChannel, CircuitBreaker>>;
  private readonly nextSeq: () => number;
  private seqCounter = 0;

  public constructor(options: NotificationRouterOptions) {
    const failureThreshold = options.failureThreshold ?? DEFAULT_CIRCUIT_BREAKER_FAILURE_THRESHOLD;
    const resetTimeoutMs = options.resetTimeoutMs ?? DEFAULT_CIRCUIT_BREAKER_RESET_TIMEOUT_MS;

    this.publisher = options.publisher;
    this.dispatcher = options.dispatcher;
    this.dedupStore = options.dedupStore;
    this.nodeEnv = options.nodeEnv ?? 'development';
    this.dryRun = options.dryRun ?? false;
    this.logger = options.logger;
    this.nextSeq = options.nextSeq ?? (() => ++this.seqCounter);

    this.breakers = {
      sns:
        options.snsCircuitBreaker ??
        new CircuitBreaker({
          name: 'sns',
          failureThreshold,
          resetTimeoutMs,
          onStateChange: (state) => {
            options.onBreakerStateChange?.('sns', state);
            this.logger?.warn({ channel: 'sns', state }, 'Notification circuit breaker transition');
          },
        }),
      ses:
        options.sesCircuitBreaker ??
        new CircuitBreaker({
          name: 'ses',
          failureThreshold,
          resetTimeoutMs,
          onStateChange: (state) => {
            options.onBreakerStateChange?.('ses', state);
            this.logger?.warn({ channel: 'ses', state }, 'Notification circuit breaker transition');
          },
        }),
    };
  }

  public getBreakerState(channel: NotificationChannel): 'closed' | 'open' | 'half_open' {
    return this.breakers[channel].getState();
  }

  public async route(event: DomainEventV1): Promise<NotificationRouteResult> {
    if (!isNotificationEvent(event)) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: `Unsupported eventType "${event.eventType}" for notification-send queue`,
      });
    }

    const safeRelease = async (key: string, token: string): Promise<void> => {
      try {
        await this.dedupStore.release?.(key, token);
      } catch (releaseError) {
        this.logger?.warn(
          { err: releaseError, key, eventId: event.eventId },
          'Failed to release notification dedup key after error'
        );
      }
    };

    const eventToken = randomUUID();
    let acquired: boolean;
    try {
      acquired = await this.dedupStore.tryAcquire(event.eventId, eventToken);
    } catch (acquireError) {
      // Ownership-checked release frees the key only if our SET NX committed before timeout.
      await safeRelease(event.eventId, eventToken);
      throw acquireError;
    }

    if (!acquired) {
      this.logger?.info(
        { eventId: event.eventId, eventType: event.eventType },
        'Skipped duplicate notification event'
      );
      return {
        status: 'duplicate',
        eventId: event.eventId,
        eventType: event.eventType,
        publishedChannels: [],
        deliveries: [],
        degraded: false,
      };
    }

    const plan = mapNotificationEvent(event, this.nextSeq());
    const publishedChannels: string[] = [];
    const dedupKey = event.eventId;
    const deliveries: DeliveryOutcome[] = [];
    let degraded = false;

    try {
      for (const target of plan.realtimeTargets) {
        const targetKey = `${dedupKey}:rt:${target.channel}`;
        const targetToken = randomUUID();
        let targetAcquired: boolean;
        try {
          targetAcquired = await this.dedupStore.tryAcquire(targetKey, targetToken);
        } catch (acquireError) {
          await safeRelease(targetKey, targetToken);
          throw acquireError;
        }
        if (!targetAcquired) {
          continue;
        }
        try {
          await publishRealtimeEvent(this.publisher, target.channel, target.event);
          publishedChannels.push(target.channel);
        } catch (publishError) {
          await safeRelease(targetKey, targetToken);
          throw publishError;
        }
      }

      for (const message of plan.notifications) {
        const channelKey = `${dedupKey}:channel:${message.channel}`;
        const channelToken = randomUUID();
        let channelAcquired: boolean;
        try {
          channelAcquired = await this.dedupStore.tryAcquire(channelKey, channelToken);
        } catch (acquireError) {
          await safeRelease(channelKey, channelToken);
          throw acquireError;
        }
        if (!channelAcquired) {
          this.logger?.info(
            { eventId: event.eventId, eventType: event.eventType, channel: message.channel },
            'Skipped already-delivered notification channel'
          );
          continue;
        }

        const outcome = await this.dispatchWithBreaker(message);
        if (outcome.status === 'degraded' || outcome.status === 'failed') {
          await safeRelease(channelKey, channelToken);
          degraded = true;
        }
        deliveries.push(outcome);
      }
    } catch (error) {
      await safeRelease(event.eventId, eventToken);
      throw error;
    }

    if (degraded && this.nodeEnv === 'production' && !this.dryRun) {
      const failedDeliveries = deliveries.filter(
        (d) => d.status === 'failed' || d.status === 'degraded'
      );
      await safeRelease(event.eventId, eventToken);
      const summary = failedDeliveries
        .map((d) => `${d.channel}:${d.reason ?? d.status}`)
        .join(', ');
      throw new DomainError({
        code: 'PROVIDER_UNAVAILABLE',
        message: `Notification delivery failed in production for event ${event.eventId} (${summary})`,
        details: {
          eventId: event.eventId,
          eventType: event.eventType,
          failedChannels: failedDeliveries.map((d) => d.channel),
        },
        ...(failedDeliveries[0]?.error !== undefined ? { cause: failedDeliveries[0].error } : {}),
      });
    }

    return {
      status: 'processed',
      eventId: event.eventId,
      eventType: event.eventType,
      publishedChannels,
      deliveries,
      degraded,
    };
  }

  private async dispatchWithBreaker(message: NotificationMessage): Promise<DeliveryOutcome> {
    const breaker = this.breakers[message.channel];

    try {
      const result = await breaker.execute(() => this.dispatcher.send(message));
      return {
        eventId: message.eventId,
        channel: message.channel,
        status: result.dryRun ? 'dry_run' : 'sent',
        messageId: result.messageId,
      };
    } catch (error) {
      if (error instanceof CircuitOpenError) {
        this.logger?.warn(
          { eventId: message.eventId, eventType: message.eventType, channel: message.channel },
          'Notification channel degraded because circuit breaker is open'
        );
        return {
          eventId: message.eventId,
          channel: message.channel,
          status: 'degraded',
          reason: 'circuit_open',
        };
      }

      this.logger?.error(
        {
          err: error,
          eventId: message.eventId,
          eventType: message.eventType,
          channel: message.channel,
        },
        'Notification delivery failed'
      );
      return {
        eventId: message.eventId,
        channel: message.channel,
        status: 'failed',
        reason: 'dispatch_error',
        error,
      };
    }
  }
}
