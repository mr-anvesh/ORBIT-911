import {
  DomainError,
  SQS_QUEUE_NAMES,
  WsServerEventSchema,
  type DomainEventV1,
  type WsServerEvent,
} from '@orbit/contracts';
import type { SqsConsumerClient } from '@orbit/messaging';
import { createLogger } from '@orbit/observability';
import {
  realtimeIncidentChannel,
  realtimeJurisdictionChannel,
  realtimeUnitChannel,
  type PubSubPublisherClient,
} from '@orbit/redis';
import { describe, expect, it, vi } from 'vitest';
import {
  CircuitBreaker,
  CircuitOpenError,
  HttpNotificationDispatcher,
  InMemoryNotificationDedupStore,
  NotificationRouter,
  RedisNotificationDedupStore,
  createNotificationWorker,
  loadNotificationWorkerConfig,
  type NotificationDispatchResult,
  type NotificationDispatcher,
  type NotificationMessage,
  type RedisDedupClient,
} from '../src/app.js';

const JURISDICTION_A = '11111111-1111-4111-8111-111111111111';
const JURISDICTION_B = '22222222-2222-4222-8222-222222222222';
const INCIDENT_A = '33333333-3333-4333-8333-333333333333';
const INCIDENT_B = '44444444-4444-4444-8444-444444444444';
const USER_1 = '55555555-5555-4555-8555-555555555555';
const ASSIGNMENT_1 = '66666666-6666-4666-8666-666666666666';
const RESPONDER_1 = '77777777-7777-4777-8777-777777777777';
const OCCURRED_AT = '2026-12-20T00:00:00.000Z';
const QUEUE_URL = `http://localhost:9324/000000000000/${SQS_QUEUE_NAMES.NOTIFICATION_SEND}`;

function makeUuid(suffix: number): string {
  return `88888888-8888-4888-8888-${suffix.toString().padStart(12, '0')}`;
}

function makeAllFiveEvents(): DomainEventV1[] {
  return [
    {
      eventId: makeUuid(1),
      schemaVersion: 1,
      eventType: 'incident.enriched',
      occurredAt: OCCURRED_AT,
      correlationId: 'corr-enriched-1',
      jurisdictionId: JURISDICTION_A,
      payload: {
        incidentId: INCIDENT_A,
        aiStatus: 'completed',
        aiClassification: 'fire',
        aiSeverity: 'critical',
        aiSummary: 'Structure fire reported on Main St',
        aiRecommendedDispatch: ['fire', 'ambulance'],
        callerLocation: { lat: 12.9716, lng: 77.5946, address: '123 Main St' },
      },
    },
    {
      eventId: makeUuid(2),
      schemaVersion: 1,
      eventType: 'incident.approved',
      occurredAt: OCCURRED_AT,
      correlationId: 'corr-approved-2',
      jurisdictionId: JURISDICTION_A,
      payload: {
        incidentId: INCIDENT_A,
        approvedBy: USER_1,
        version: 2,
        dispatchServices: ['fire', 'ambulance'],
        notes: 'Dispatcher confirmed smoke',
      },
    },
    {
      eventId: makeUuid(3),
      schemaVersion: 1,
      eventType: 'incident.rejected',
      occurredAt: OCCURRED_AT,
      correlationId: 'corr-rejected-3',
      jurisdictionId: JURISDICTION_A,
      payload: {
        incidentId: INCIDENT_A,
        rejectedBy: USER_1,
        version: 3,
        reason: 'Duplicate prank call',
      },
    },
    {
      eventId: makeUuid(4),
      schemaVersion: 1,
      eventType: 'incident.resolved',
      occurredAt: OCCURRED_AT,
      correlationId: 'corr-resolved-4',
      jurisdictionId: JURISDICTION_A,
      payload: {
        incidentId: INCIDENT_A,
        resolvedBy: USER_1,
        version: 4,
        notes: 'All clear',
      },
    },
    {
      eventId: makeUuid(5),
      schemaVersion: 1,
      eventType: 'dispatch.acknowledged',
      occurredAt: OCCURRED_AT,
      correlationId: 'corr-ack-5',
      jurisdictionId: JURISDICTION_A,
      payload: {
        incidentId: INCIDENT_A,
        assignmentId: ASSIGNMENT_1,
        responderId: RESPONDER_1,
        unitId: 'FIRE-07',
        acknowledgedAt: OCCURRED_AT,
      },
    },
  ];
}

interface PublishedRecord {
  readonly channel: string;
  readonly raw: string;
  readonly event: WsServerEvent;
}

function createFakePublisher(): {
  readonly client: PubSubPublisherClient;
  readonly published: PublishedRecord[];
} {
  const published: PublishedRecord[] = [];
  const client: PubSubPublisherClient = {
    publish: (channel, message) => {
      const ch = typeof channel === 'string' ? channel : channel.toString('utf8');
      const raw = typeof message === 'string' ? message : message.toString('utf8');
      published.push({
        channel: ch,
        raw,
        event: WsServerEventSchema.parse(JSON.parse(raw)),
      });
      return Promise.resolve(1);
    },
  };
  return { client, published };
}

function createFakeDispatcher(
  handler?: (message: NotificationMessage) => Promise<NotificationDispatchResult>
): {
  readonly dispatcher: NotificationDispatcher;
  readonly sent: NotificationMessage[];
} {
  const sent: NotificationMessage[] = [];
  const dispatcher: NotificationDispatcher = {
    send: async (message) => {
      sent.push(message);
      if (handler !== undefined) {
        return handler(message);
      }
      return {
        provider: message.channel,
        messageId: `${message.channel}:${message.eventId}`,
        dryRun: false,
      };
    },
  };
  return { dispatcher, sent };
}

interface FakeSqsMessage {
  readonly MessageId?: string;
  readonly ReceiptHandle?: string;
  readonly Body?: string;
  readonly Attributes?: Record<string, string>;
}

interface FakeSqsCommand {
  readonly constructor: { readonly name: string };
  readonly input: {
    readonly ReceiptHandle?: string;
    readonly VisibilityTimeout?: number;
  };
}

function createFakeSqsClient(messages: FakeSqsMessage[]): {
  readonly client: SqsConsumerClient;
  readonly deletedHandles: string[];
  readonly visibilityChanges: Array<{ readonly receiptHandle: string; readonly timeout: number }>;
} {
  const deletedHandles: string[] = [];
  const visibilityChanges: Array<{ readonly receiptHandle: string; readonly timeout: number }> = [];
  let served = false;

  const client = {
    send: (command: FakeSqsCommand) => {
      if (command.constructor.name === 'ReceiveMessageCommand') {
        if (served) {
          return Promise.resolve({ Messages: [] });
        }
        served = true;
        return Promise.resolve({ Messages: messages });
      }
      if (command.constructor.name === 'DeleteMessageCommand') {
        if (command.input.ReceiptHandle !== undefined) {
          deletedHandles.push(command.input.ReceiptHandle);
        }
        return Promise.resolve({});
      }
      if (command.constructor.name === 'ChangeMessageVisibilityCommand') {
        visibilityChanges.push({
          receiptHandle: command.input.ReceiptHandle ?? '',
          timeout: command.input.VisibilityTimeout ?? 0,
        });
        return Promise.resolve({});
      }
      return Promise.reject(new Error(`Unexpected SQS command: ${command.constructor.name}`));
    },
  } as unknown as SqsConsumerClient;

  return { client, deletedHandles, visibilityChanges };
}

/**
 * Mirrors realtime-gateway's PubSubBridge scope authorization invariant.
 */
function matchesRealtimeGatewayScope(channel: string, event: WsServerEvent): boolean {
  if (channel.startsWith('orbit:rt:jurisdiction:')) {
    const id = channel.slice('orbit:rt:jurisdiction:'.length);
    return (
      (event.type === 'incident.delta' || event.type === 'map.delta') && event.jurisdictionId === id
    );
  }
  if (channel.startsWith('orbit:rt:unit:')) {
    const id = channel.slice('orbit:rt:unit:'.length);
    return event.type === 'assignment.delta' && event.unitId === id;
  }
  if (channel.startsWith('orbit:rt:incident:')) {
    const id = channel.slice('orbit:rt:incident:'.length);
    return event.type === 'tracking.delta' && event.incidentId === id;
  }
  return false;
}

describe('@orbit/notification-worker config', () => {
  it('defaults NOTIFICATIONS_DRY_RUN to false and accepts valid non-prod dry run', () => {
    const defaultCfg = loadNotificationWorkerConfig({});
    expect(defaultCfg.nodeEnv).toBe('development');
    expect(defaultCfg.notificationsDryRun).toBe(false);
    expect(defaultCfg.sqsRegion).toBe('us-east-1');

    const dryRunCfg = loadNotificationWorkerConfig({
      NODE_ENV: 'development',
      NOTIFICATIONS_DRY_RUN: 'true',
      SNS_TOPIC_ARN: 'arn:aws:sns:us-east-1:000000000000:orbit-alerts',
      SES_FROM_EMAIL: 'alerts@orbit.local',
      REDIS_URL: 'redis://localhost:6379',
      SQS_BASE_QUEUE_URL: 'http://localhost:9324/000000000000',
    });
    expect(dryRunCfg.notificationsDryRun).toBe(true);
    expect(dryRunCfg.snsTopicArn).toBe('arn:aws:sns:us-east-1:000000000000:orbit-alerts');
    expect(dryRunCfg.sesFromEmail).toBe('alerts@orbit.local');
  });

  it('rejects NOTIFICATIONS_DRY_RUN=true when NODE_ENV=production', () => {
    expect(() =>
      loadNotificationWorkerConfig({
        NODE_ENV: 'production',
        NOTIFICATIONS_DRY_RUN: 'true',
      })
    ).toThrow(/NOTIFICATIONS_DRY_RUN cannot be enabled when NODE_ENV is production/);
  });

  it('rejects invalid SNS ARN, email, or Redis URL', () => {
    expect(() => loadNotificationWorkerConfig({ SNS_TOPIC_ARN: 'not-an-arn' })).toThrow();
    expect(() => loadNotificationWorkerConfig({ SES_FROM_EMAIL: 'not-an-email' })).toThrow();
    expect(() => loadNotificationWorkerConfig({ REDIS_URL: 'http://localhost:6379' })).toThrow();
  });
});

describe('HttpNotificationDispatcher', () => {
  it('rejects dryRun=true in production and rejects unconfigured channels without faking success', async () => {
    expect(
      () =>
        new HttpNotificationDispatcher({
          nodeEnv: 'production',
          dryRun: true,
        })
    ).toThrow(DomainError);

    const unconfiguredProd = new HttpNotificationDispatcher({
      nodeEnv: 'production',
      dryRun: false,
    });

    const sampleMessage: NotificationMessage = {
      eventId: makeUuid(100),
      eventType: 'incident.approved',
      correlationId: 'corr-100',
      jurisdictionId: JURISDICTION_A,
      incidentId: INCIDENT_A,
      channel: 'sns',
      severity: 'high',
      subject: 'Test',
      body: 'Body',
      occurredAt: OCCURRED_AT,
    };

    await expect(unconfiguredProd.send(sampleMessage)).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
    await expect(unconfiguredProd.send({ ...sampleMessage, channel: 'ses' })).rejects.toMatchObject(
      {
        code: 'PROVIDER_UNAVAILABLE',
      }
    );
  });

  it('allows dry-run strictly outside production and posts real SNS/SES payloads via injectable fetch', async () => {
    const dryDispatcher = new HttpNotificationDispatcher({
      nodeEnv: 'test',
      dryRun: true,
    });
    const dryResult = await dryDispatcher.send({
      eventId: makeUuid(101),
      eventType: 'incident.resolved',
      correlationId: 'corr-101',
      jurisdictionId: JURISDICTION_A,
      incidentId: INCIDENT_A,
      channel: 'ses',
      severity: 'low',
      subject: 'Resolved',
      body: 'All clear',
      occurredAt: OCCURRED_AT,
    });
    expect(dryResult.dryRun).toBe(true);
    expect(dryResult.provider).toBe('ses');

    const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response('', { status: 200, headers: { 'x-amzn-requestid': 'req-123' } });
    });

    const liveDispatcher = new HttpNotificationDispatcher({
      nodeEnv: 'production',
      dryRun: false,
      snsTopicArn: 'arn:aws:sns:us-east-1:123456789012:orbit-alerts',
      snsEndpoint: 'https://sns.internal.example/publish',
      sesFromEmail: 'noreply@orbit.example',
      sesToEmail: 'ops@orbit.example',
      sesEndpoint: 'https://ses.internal.example/send',
      awsRegion: 'us-west-2',
      awsAccessKeyId: 'AKIAEXAMPLE123456789',
      awsSecretAccessKey: 'secret-example-key',
      awsSessionToken: 'session-token-example',
      now: () => new Date('2026-12-20T01:02:03.000Z'),
      fetchFn,
    });

    const snsRes = await liveDispatcher.send({
      eventId: makeUuid(102),
      eventType: 'incident.approved',
      correlationId: 'corr-102',
      jurisdictionId: JURISDICTION_A,
      incidentId: INCIDENT_A,
      channel: 'sns',
      severity: 'high',
      subject: 'Approved',
      body: 'Dispatching',
      occurredAt: OCCURRED_AT,
    });
    expect(snsRes).toEqual({ provider: 'sns', messageId: 'req-123', dryRun: false });

    const sesRes = await liveDispatcher.send({
      eventId: makeUuid(103),
      eventType: 'incident.approved',
      correlationId: 'corr-103',
      jurisdictionId: JURISDICTION_A,
      incidentId: INCIDENT_A,
      channel: 'ses',
      severity: 'high',
      subject: 'Approved',
      body: 'Dispatching',
      occurredAt: OCCURRED_AT,
    });
    expect(sesRes).toEqual({ provider: 'ses', messageId: 'req-123', dryRun: false });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe('https://sns.internal.example/publish');
    expect(String(calls[0]?.init.body)).toContain('Action=Publish');
    expect(calls[1]?.url).toBe('https://ses.internal.example/send');
    expect(String(calls[1]?.init.body)).toContain('ops@orbit.example');

    const snsHeaders = calls[0]?.init.headers as Record<string, string>;
    expect(snsHeaders['Authorization']).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE123456789\/20261220\/us-west-2\/sns\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/
    );
    expect(snsHeaders['x-amz-date']).toBe('20261220T010203Z');
    expect(snsHeaders['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/);
    expect(snsHeaders['x-amz-security-token']).toBe('session-token-example');

    const sesHeaders = calls[1]?.init.headers as Record<string, string>;
    expect(sesHeaders['Authorization']).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE123456789\/20261220\/us-west-2\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/
    );
    expect(sesHeaders['x-amz-date']).toBe('20261220T010203Z');
    expect(sesHeaders['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/);
    expect(sesHeaders['x-amz-security-token']).toBe('session-token-example');
  });

  it('throws PROVIDER_UNAVAILABLE in production when AWS credentials are missing', async () => {
    const fetchFn = vi.fn(async () => new Response('', { status: 200 }));
    const dispatcher = new HttpNotificationDispatcher({
      nodeEnv: 'production',
      dryRun: false,
      snsTopicArn: 'arn:aws:sns:us-east-1:123456789012:orbit-alerts',
      snsEndpoint: 'https://sns.internal.example/publish',
      sesFromEmail: 'noreply@orbit.example',
      sesEndpoint: 'https://ses.internal.example/send',
      fetchFn,
    });

    const baseMessage: Omit<NotificationMessage, 'channel'> = {
      eventId: makeUuid(105),
      eventType: 'incident.approved',
      correlationId: 'corr-105',
      jurisdictionId: JURISDICTION_A,
      incidentId: INCIDENT_A,
      severity: 'high',
      subject: 'Approved',
      body: 'Dispatching',
      occurredAt: OCCURRED_AT,
    };

    await expect(dispatcher.send({ ...baseMessage, channel: 'sns' })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
    await expect(dispatcher.send({ ...baseMessage, channel: 'ses' })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('throws PROVIDER_UNAVAILABLE on non-2xx HTTP response', async () => {
    const fetchFn = vi.fn(async () => new Response('boom', { status: 503 }));
    const dispatcher = new HttpNotificationDispatcher({
      nodeEnv: 'production',
      dryRun: false,
      snsTopicArn: 'arn:aws:sns:us-east-1:123456789012:orbit-alerts',
      snsEndpoint: 'https://sns.internal.example/publish',
      awsAccessKeyId: 'AKIAEXAMPLE123456789',
      awsSecretAccessKey: 'secret-example-key',
      fetchFn,
    });

    await expect(
      dispatcher.send({
        eventId: makeUuid(104),
        eventType: 'dispatch.acknowledged',
        correlationId: 'corr-104',
        jurisdictionId: JURISDICTION_A,
        incidentId: INCIDENT_A,
        channel: 'sns',
        severity: 'medium',
        subject: 'Ack',
        body: 'Unit acked',
        occurredAt: OCCURRED_AT,
      })
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });
});

describe('CircuitBreaker', () => {
  it('transitions closed -> open -> half_open -> closed', async () => {
    let now = 1_000;
    const states: string[] = [];
    const breaker = new CircuitBreaker({
      name: 'sns',
      failureThreshold: 2,
      resetTimeoutMs: 500,
      nowMs: () => now,
      onStateChange: (state) => states.push(state),
    });

    expect(breaker.getState()).toBe('closed');
    await expect(breaker.execute(() => Promise.reject(new Error('fail-1')))).rejects.toThrow(
      'fail-1'
    );
    expect(breaker.getState()).toBe('closed');

    await expect(breaker.execute(() => Promise.reject(new Error('fail-2')))).rejects.toThrow(
      'fail-2'
    );
    expect(breaker.getState()).toBe('open');

    await expect(breaker.execute(() => Promise.resolve('nope'))).rejects.toBeInstanceOf(
      CircuitOpenError
    );

    now = 1_600;
    expect(breaker.getState()).toBe('half_open');
    await expect(breaker.execute(() => Promise.resolve('recovered'))).resolves.toBe('recovered');
    expect(breaker.getState()).toBe('closed');
    expect(states).toEqual(['open', 'half_open', 'closed']);
  });
});

describe('NotificationRouter', () => {
  it('routes all 5 notification events to exact scoped realtime-gateway channels and SNS/SES messages', async () => {
    const { client: publisher, published } = createFakePublisher();
    const { dispatcher, sent } = createFakeDispatcher();
    const router = new NotificationRouter({
      publisher,
      dispatcher,
      dedupStore: new InMemoryNotificationDedupStore(),
    });

    const events = makeAllFiveEvents();
    for (const event of events) {
      const result = await router.route(event);
      expect(result.status).toBe('processed');
      expect(result.degraded).toBe(false);
    }

    // Every single published event must satisfy realtime-gateway's strict anti-leakage scope rule.
    for (const record of published) {
      expect(matchesRealtimeGatewayScope(record.channel, record.event)).toBe(true);
    }

    const expectedJurisdictionChannel = realtimeJurisdictionChannel(JURISDICTION_A);
    const expectedIncidentChannel = realtimeIncidentChannel(INCIDENT_A);
    const expectedUnitChannel = realtimeUnitChannel('FIRE-07');

    expect(
      published.filter((r) => r.channel === expectedJurisdictionChannel).map((r) => r.event.type)
    ).toEqual(['incident.delta', 'incident.delta', 'incident.delta', 'incident.delta']);

    expect(
      published
        .filter((r) => r.channel === expectedIncidentChannel)
        .map((r) => (r.event.type === 'tracking.delta' ? r.event.incidentStatus : 'wrong'))
    ).toEqual(['ai_analyzed', 'approved', 'rejected', 'resolved', 'dispatched']);

    expect(
      published.filter((r) => r.channel === expectedUnitChannel).map((r) => r.event.type)
    ).toEqual(['assignment.delta']);

    // Verify no leakage to Jurisdiction B, Incident B, or another unit.
    expect(published.some((r) => r.channel === realtimeJurisdictionChannel(JURISDICTION_B))).toBe(
      false
    );
    expect(published.some((r) => r.channel === realtimeIncidentChannel(INCIDENT_B))).toBe(false);
    expect(published.some((r) => r.channel === realtimeUnitChannel('POLICE-99'))).toBe(false);

    // 4 incident.* events produce both SNS and SES; dispatch.acknowledged produces SNS.
    expect(sent.filter((m) => m.channel === 'sns')).toHaveLength(5);
    expect(sent.filter((m) => m.channel === 'ses')).toHaveLength(4);
    expect(sent.map((m) => m.eventId)).toContain(makeUuid(1));
    expect(sent.map((m) => m.eventId)).toContain(makeUuid(5));
  });

  it('skips duplicate eventIds idempotently without republishing or redispatching', async () => {
    const { client: publisher, published } = createFakePublisher();
    const { dispatcher, sent } = createFakeDispatcher();
    const dedupStore = new InMemoryNotificationDedupStore();
    const router = new NotificationRouter({ publisher, dispatcher, dedupStore });

    const [enriched] = makeAllFiveEvents();
    expect(enriched).toBeDefined();
    if (enriched === undefined) {
      return;
    }

    const first = await router.route(enriched);
    const second = await router.route(enriched);

    expect(first.status).toBe('processed');
    expect(second.status).toBe('duplicate');
    expect(second.publishedChannels).toEqual([]);
    expect(second.deliveries).toEqual([]);
    expect(published).toHaveLength(2);
    expect(sent).toHaveLength(2);

    // Verify bounded eviction keeps store size capped.
    const boundedStore = new InMemoryNotificationDedupStore({ maxEntries: 2 });
    expect(await boundedStore.tryAcquire(makeUuid(201))).toBe(true);
    expect(await boundedStore.tryAcquire(makeUuid(202))).toBe(true);
    expect(await boundedStore.tryAcquire(makeUuid(203))).toBe(true);
    expect(boundedStore.size()).toBe(2);
  });

  it('supports Redis SET NX EX deduplication via RedisNotificationDedupStore', async () => {
    const keys = new Map<string, string>();
    const redisStub: RedisDedupClient = {
      set: (key, value, _expiryMode, _ttlSeconds, setMode) => {
        if (setMode === 'NX' && keys.has(key)) {
          return Promise.resolve(null);
        }
        keys.set(key, value);
        return Promise.resolve('OK');
      },
      eval: (_script, _numKeys, key, expectedToken) => {
        if (key !== undefined && keys.get(key) === expectedToken) {
          return Promise.resolve(keys.delete(key) ? 1 : 0);
        }
        return Promise.resolve(0);
      },
      del: (key) => Promise.resolve(keys.delete(key) ? 1 : 0),
    };

    const store = new RedisNotificationDedupStore({ client: redisStub, ttlSeconds: 60 });
    const eventId = makeUuid(301);
    expect(await store.tryAcquire(eventId, 'tok-a')).toBe(true);
    expect(await store.tryAcquire(eventId, 'tok-b')).toBe(false);
    // Wrong token must NOT delete the owner's key.
    await store.release(eventId, 'tok-b');
    expect(await store.tryAcquire(eventId, 'tok-c')).toBe(false);
    // Matching token safely releases the key.
    await store.release(eventId, 'tok-a');
    expect(await store.tryAcquire(eventId, 'tok-c')).toBe(true);
  });

  it('degrades gracefully when SNS circuit breaker opens without dropping realtime fan-out or SES', async () => {
    const { client: publisher, published } = createFakePublisher();
    let snsAttempts = 0;
    const { dispatcher, sent } = createFakeDispatcher(async (message) => {
      if (message.channel === 'sns') {
        snsAttempts += 1;
        throw new Error('SNS downstream timeout');
      }
      return {
        provider: 'ses',
        messageId: `ses:${message.eventId}`,
        dryRun: false,
      };
    });

    const router = new NotificationRouter({
      publisher,
      dispatcher,
      dedupStore: new InMemoryNotificationDedupStore(),
      failureThreshold: 2,
      resetTimeoutMs: 60_000,
    });

    const [ev1, ev2, ev3] = makeAllFiveEvents();
    expect(ev1).toBeDefined();
    expect(ev2).toBeDefined();
    expect(ev3).toBeDefined();
    if (ev1 === undefined || ev2 === undefined || ev3 === undefined) {
      return;
    }

    const first = await router.route(ev1);
    const second = await router.route(ev2);
    const third = await router.route(ev3);

    expect(first.degraded).toBe(true);
    expect(second.degraded).toBe(true);
    expect(router.getBreakerState('sns')).toBe('open');
    expect(router.getBreakerState('ses')).toBe('closed');

    // Third event must short-circuit SNS immediately while still publishing Redis deltas and sending SES.
    expect(snsAttempts).toBe(2);
    expect(third.status).toBe('processed');
    expect(third.degraded).toBe(true);
    expect(third.deliveries.find((d) => d.channel === 'sns')).toMatchObject({
      status: 'degraded',
      reason: 'circuit_open',
    });
    expect(third.deliveries.find((d) => d.channel === 'ses')).toMatchObject({
      status: 'sent',
    });
    expect(published).toHaveLength(6);
    expect(sent.filter((m) => m.channel === 'ses')).toHaveLength(3);
  });

  it('routes dispatch.attempt_requested to private unit assignment.delta with status reserved', async () => {
    const { client: publisher, published } = createFakePublisher();
    const { dispatcher, sent } = createFakeDispatcher();
    const router = new NotificationRouter({
      publisher,
      dispatcher,
      dedupStore: new InMemoryNotificationDedupStore(),
    });

    const attemptEvent: DomainEventV1 = {
      eventId: makeUuid(501),
      schemaVersion: 1,
      eventType: 'dispatch.attempt_requested',
      occurredAt: OCCURRED_AT,
      correlationId: 'corr-attempt-501',
      jurisdictionId: JURISDICTION_A,
      payload: {
        incidentId: INCIDENT_A,
        assignmentId: ASSIGNMENT_1,
        attemptId: makeUuid(502),
        responderId: RESPONDER_1,
        unitId: 'FIRE-07',
        serviceType: 'fire',
        targetPhone: '+15551234567',
        idempotencyKey: 'idem-attempt-501',
        deadlineAt: '2026-12-20T00:05:00.000Z',
      },
    };

    const result = await router.route(attemptEvent);
    expect(result.status).toBe('processed');
    expect(result.degraded).toBe(false);
    expect(result.publishedChannels).toEqual([realtimeUnitChannel('FIRE-07')]);

    expect(published).toHaveLength(1);
    const record = published[0];
    expect(record).toBeDefined();
    if (record !== undefined) {
      expect(matchesRealtimeGatewayScope(record.channel, record.event)).toBe(true);
      expect(record.event).toMatchObject({
        type: 'assignment.delta',
        unitId: 'FIRE-07',
        assignmentId: ASSIGNMENT_1,
        incidentId: INCIDENT_A,
        status: 'reserved',
        timestamp: OCCURRED_AT,
      });
    }

    expect(sent).toHaveLength(1);
    expect(sent[0]?.channel).toBe('sns');
  });

  it('throws on SNS/SES failure or open breaker in production, releases dedup lock, and keeps Redis delta published', async () => {
    const { client: publisher, published } = createFakePublisher();
    const { dispatcher } = createFakeDispatcher(async (message) => {
      if (message.channel === 'sns') {
        throw new Error('Transient SNS outage');
      }
      return {
        provider: 'ses',
        messageId: `ses:${message.eventId}`,
        dryRun: false,
      };
    });
    const dedupStore = new InMemoryNotificationDedupStore();
    const router = new NotificationRouter({
      publisher,
      dispatcher,
      dedupStore,
      nodeEnv: 'production',
      dryRun: false,
      failureThreshold: 1,
      resetTimeoutMs: 60_000,
    });

    const [event] = makeAllFiveEvents();
    expect(event).toBeDefined();
    if (event === undefined) {
      return;
    }

    await expect(router.route(event)).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
    expect(published).toHaveLength(2);
    // Main event dedup lock must be released so SQS retry runs, while per-target :rt:* and succeeded :channel:ses stay recorded.
    expect(dedupStore.size()).toBe(3);
    expect(await dedupStore.tryAcquire(`${event.eventId}:channel:ses`)).toBe(false);
    expect(router.getBreakerState('sns')).toBe('open');

    // Retry while breaker is open must still throw in production instead of draining, and MUST NOT republish realtime deltas.
    await expect(router.route(event)).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
    expect(published).toHaveLength(2);
    expect(dedupStore.size()).toBe(3);
  });

  it('skips already-succeeded sns channel when retrying after ses failure', async () => {
    const { client: publisher } = createFakePublisher();
    let sesAttempts = 0;
    const { dispatcher, sent } = createFakeDispatcher(async (message) => {
      if (message.channel === 'ses') {
        sesAttempts += 1;
        if (sesAttempts === 1) {
          throw new Error('Transient SES outage');
        }
      }
      return {
        provider: message.channel,
        messageId: `${message.channel}:${message.eventId}`,
        dryRun: false,
      };
    });

    const dedupStore = new InMemoryNotificationDedupStore();
    const router = new NotificationRouter({
      publisher,
      dispatcher,
      dedupStore,
      nodeEnv: 'production',
      dryRun: false,
      failureThreshold: 3,
      resetTimeoutMs: 60_000,
    });

    const [event] = makeAllFiveEvents();
    expect(event).toBeDefined();
    if (event === undefined) {
      return;
    }

    await expect(router.route(event)).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
    expect(sent.map((m) => m.channel)).toEqual(['sns', 'ses']);

    const retryResult = await router.route(event);
    expect(retryResult.status).toBe('processed');
    expect(retryResult.degraded).toBe(false);
    expect(retryResult.deliveries.map((d) => ({ channel: d.channel, status: d.status }))).toEqual([
      { channel: 'ses', status: 'sent' },
    ]);
    // SNS was skipped on retry; only SES was retried.
    expect(sent.map((m) => m.channel)).toEqual(['sns', 'ses', 'ses']);

    // Subsequent duplicate delivery is dropped completely.
    const dupResult = await router.route(event);
    expect(dupResult.status).toBe('duplicate');
    expect(sent).toHaveLength(3);
  });

  it('drains unconfigured delivery failures cleanly in development', async () => {
    const { client: publisher, published } = createFakePublisher();
    const router = new NotificationRouter({
      publisher,
      dispatcher: new HttpNotificationDispatcher({
        nodeEnv: 'development',
        dryRun: false,
      }),
      dedupStore: new InMemoryNotificationDedupStore(),
      nodeEnv: 'development',
      dryRun: false,
    });

    const [event] = makeAllFiveEvents();
    expect(event).toBeDefined();
    if (event === undefined) {
      return;
    }

    const result = await router.route(event);
    expect(result.status).toBe('processed');
    expect(result.degraded).toBe(true);
    expect(published).toHaveLength(2);
  });

  it('releases event and channel dedup keys when SET NX commits before a timeout so redelivery succeeds', async () => {
    const { client: publisher, published } = createFakePublisher();
    const { dispatcher, sent } = createFakeDispatcher();
    const baseStore = new InMemoryNotificationDedupStore();
    let failedOnce = false;
    const flakyStore = {
      async tryAcquire(key: string, token?: string): Promise<boolean> {
        if (!failedOnce && key.endsWith(':channel:sns')) {
          failedOnce = true;
          // Simulate Redis committing SET NX before the client timed out on the reply.
          await baseStore.tryAcquire(key, token);
          throw new Error('Redis timeout after SET NX');
        }
        return baseStore.tryAcquire(key, token);
      },
      async release(key: string, token?: string): Promise<void> {
        await baseStore.release(key, token);
      },
    };

    const router = new NotificationRouter({
      publisher,
      dispatcher,
      dedupStore: flakyStore,
      nodeEnv: 'production',
      dryRun: false,
    });

    const [event] = makeAllFiveEvents();
    expect(event).toBeDefined();
    if (event === undefined) {
      return;
    }

    await expect(router.route(event)).rejects.toThrow('Redis timeout after SET NX');
    const retry = await router.route(event);
    expect(retry.status).toBe('processed');
    expect(sent.map((m) => m.channel)).toEqual(['sns', 'ses']);
    expect(published).toHaveLength(2);
  });

  it('propagates terminal cancelled status on dispatch.acknowledged and omits dispatched tracking delta', async () => {
    const { client: publisher, published } = createFakePublisher();
    const { dispatcher } = createFakeDispatcher();
    const router = new NotificationRouter({
      publisher,
      dispatcher,
      dedupStore: new InMemoryNotificationDedupStore(),
      nodeEnv: 'production',
      dryRun: false,
    });

    const baseAck = makeAllFiveEvents()[4];
    expect(baseAck).toBeDefined();
    if (baseAck === undefined || baseAck.eventType !== 'dispatch.acknowledged') {
      return;
    }

    const cancelledEvent: DomainEventV1 = {
      ...baseAck,
      eventId: makeUuid(909),
      payload: {
        ...baseAck.payload,
        status: 'cancelled',
      },
    };

    const res = await router.route(cancelledEvent);
    expect(res.status).toBe('processed');
    expect(published).toHaveLength(1);
    expect(published[0]?.event).toMatchObject({
      type: 'assignment.delta',
      status: 'cancelled',
    });
  });

  it('does not delete an existing delivery marker on timeout and recovers initial event acquisition timeout', async () => {
    const { client: publisher, published } = createFakePublisher();
    let sesFailOnce = true;
    const { dispatcher, sent } = createFakeDispatcher(async (message) => {
      if (message.channel === 'ses' && sesFailOnce) {
        sesFailOnce = false;
        throw new Error('Transient SES failure');
      }
      return {
        provider: message.channel,
        messageId: `${message.channel}:${message.eventId}`,
        dryRun: false,
      };
    });

    const data = new Map<string, string>();
    let timeoutInitialOnce = true;
    let timeoutExistingSnsOnce = true;
    const redisStore = new RedisNotificationDedupStore({
      client: {
        async set(key, value) {
          const existed = data.has(key);
          if (!existed) {
            data.set(key, value);
          }
          if (timeoutInitialOnce && !key.includes(':rt:') && !key.includes(':channel:')) {
            timeoutInitialOnce = false;
            throw new Error('Initial event SET NX reply timeout');
          }
          if (timeoutExistingSnsOnce && key.endsWith(':channel:sns') && existed) {
            timeoutExistingSnsOnce = false;
            throw new Error('Existing SNS channel reply timeout');
          }
          return existed ? null : 'OK';
        },
        async del(key) {
          return data.delete(key) ? 1 : 0;
        },
        async eval(_script, _numKeys, key, expectedToken) {
          if (key !== undefined && data.get(key) === expectedToken) {
            data.delete(key);
            return 1;
          }
          return 0;
        },
      },
    });

    const router = new NotificationRouter({
      publisher,
      dispatcher,
      dedupStore: redisStore,
      nodeEnv: 'production',
      dryRun: false,
    });

    const [event] = makeAllFiveEvents();
    expect(event).toBeDefined();
    if (event === undefined) {
      return;
    }

    // 1. Initial event SET NX commits then times out -> owner-checked release allows retry.
    await expect(router.route(event)).rejects.toThrow('Initial event SET NX reply timeout');
    // 2. Retry publishes realtime + SNS (succeeds) + SES (fails transiently).
    await expect(router.route(event)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    // 3. Next retry hits timeout on ALREADY-EXISTING SNS marker -> MUST NOT delete it.
    await expect(router.route(event)).rejects.toThrow('Existing SNS channel reply timeout');
    // 4. Final retry skips SNS and completes SES with ZERO duplicate SNS sends or realtime replays.
    const finalResult = await router.route(event);
    expect(finalResult.status).toBe('processed');
    expect(sent.map((m) => m.channel)).toEqual(['sns', 'ses', 'ses']);
    expect(published).toHaveLength(2);
  });
});

describe('createNotificationWorker SQS consumer integration', () => {
  it('processes valid notification events, rejects malformed JSON, invalid schema, and wrong eventType', async () => {
    const [validApproved] = makeAllFiveEvents().slice(1, 2);
    const wrongQueueEvent: DomainEventV1 = {
      eventId: makeUuid(401),
      schemaVersion: 1,
      eventType: 'incident.created',
      occurredAt: OCCURRED_AT,
      correlationId: 'corr-wrong-queue',
      jurisdictionId: JURISDICTION_A,
      payload: {
        incidentId: INCIDENT_A,
        callId: 'call-1',
        callerPhone: '+15551234567',
        callerLocation: null,
        transcript: 'Help needed',
      },
    };

    const messages: FakeSqsMessage[] = [
      {
        MessageId: 'msg-valid',
        ReceiptHandle: 'rh-valid',
        Body: JSON.stringify(validApproved),
        Attributes: { ApproximateReceiveCount: '1' },
      },
      {
        MessageId: 'msg-bad-json',
        ReceiptHandle: 'rh-bad-json',
        Body: '{not-json',
        Attributes: { ApproximateReceiveCount: '1' },
      },
      {
        MessageId: 'msg-bad-schema',
        ReceiptHandle: 'rh-bad-schema',
        Body: JSON.stringify({ eventType: 'incident.approved', invalid: true }),
        Attributes: { ApproximateReceiveCount: '1' },
      },
      {
        MessageId: 'msg-wrong-type',
        ReceiptHandle: 'rh-wrong-type',
        Body: JSON.stringify(wrongQueueEvent),
        Attributes: { ApproximateReceiveCount: '1' },
      },
    ];

    const { client: sqsClient, deletedHandles, visibilityChanges } = createFakeSqsClient(messages);
    const { client: publisher, published } = createFakePublisher();
    const { dispatcher, sent } = createFakeDispatcher();

    const worker = createNotificationWorker({
      config: loadNotificationWorkerConfig({ NODE_ENV: 'test' }),
      publisher,
      sqsClient,
      queueUrl: QUEUE_URL,
      dispatcher,
      logger: createLogger({ service: 'notification-worker-test', level: 'silent' }),
      waitTimeSeconds: 0,
      backoff: { random: () => 0.5 },
    });

    const result = await worker.pollOnce();

    expect(result.receivedCount).toBe(4);
    expect(result.succeeded.map((s) => s.messageId)).toEqual(['msg-valid']);
    expect(result.failed.map((f) => ({ id: f.messageId, reason: f.reason }))).toEqual([
      { id: 'msg-bad-json', reason: 'invalid_payload' },
      { id: 'msg-bad-schema', reason: 'invalid_payload' },
      { id: 'msg-wrong-type', reason: 'handler_error' },
    ]);

    expect(deletedHandles).toEqual(['rh-valid']);
    expect(visibilityChanges.map((v) => v.receiptHandle)).toEqual([
      'rh-bad-json',
      'rh-bad-schema',
      'rh-wrong-type',
    ]);
    expect(published).toHaveLength(2);
    expect(sent).toHaveLength(2);
  });

  it('leaves SQS message undeleted and backs off visibility on production delivery failure', async () => {
    const [validApproved] = makeAllFiveEvents().slice(1, 2);
    const {
      client: sqsClient,
      deletedHandles,
      visibilityChanges,
    } = createFakeSqsClient([
      {
        MessageId: 'msg-prod-fail',
        ReceiptHandle: 'rh-prod-fail',
        Body: JSON.stringify(validApproved),
        Attributes: { ApproximateReceiveCount: '1' },
      },
    ]);
    const { client: publisher, published } = createFakePublisher();
    const worker = createNotificationWorker({
      config: loadNotificationWorkerConfig({ NODE_ENV: 'production' }),
      publisher,
      sqsClient,
      queueUrl: QUEUE_URL,
      logger: createLogger({ service: 'notification-worker-prod-test', level: 'silent' }),
      waitTimeSeconds: 0,
      backoff: { random: () => 0.5 },
    });

    const result = await worker.pollOnce();

    expect(result.succeeded).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]).toMatchObject({ messageId: 'msg-prod-fail', reason: 'handler_error' });
    expect(deletedHandles).toEqual([]);
    expect(visibilityChanges.map((v) => v.receiptHandle)).toEqual(['rh-prod-fail']);
    expect(published).toHaveLength(2);
  });
});
