import {
  SQS_QUEUE_NAMES,
  parseAssignmentId,
  parseAttemptId,
  parseCorrelationId,
  parseE164Phone,
  parseIdempotencyKey,
  parseIncidentId,
  parseJurisdictionId,
  parseResponderId,
  parseSeqNumber,
  parseUnitId,
  parseUserId,
  type DomainEventV1,
  type SqsQueueName,
} from '@orbit/contracts';
import type { Prisma } from '@orbit/db';
import type { PublishBatchResult, PublishMessageInput } from '@orbit/messaging';
import { createLogger } from '@orbit/observability';
import { describe, expect, it, vi } from 'vitest';
import {
  InMemoryOutboxRelayRepository,
  PrismaOutboxRelayRepository,
  createOutboxRelayWorker,
  loadOutboxRelayConfig,
  type DeadLetterMessageInput,
  type DeadLetterPublisher,
  type OutboxBatchPublisher,
  type OutboxRelayConfig,
  type OutboxRelayPrismaClient,
} from '../src/app.js';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_4 = '44444444-4444-4444-8444-444444444444';
const UUID_5 = '55555555-5555-4555-8555-555555555555';
const BASE_TIME = new Date('2026-12-20T00:00:00.000Z');
const BASE_ISO = BASE_TIME.toISOString();

function makeConfig(overrides: Partial<OutboxRelayConfig> = {}): OutboxRelayConfig {
  return {
    workerId: 'test-worker-1',
    pollIntervalMs: 15,
    batchSize: 25,
    leaseSeconds: 30,
    maxAttempts: 3,
    sqsRegion: 'us-east-1',
    sqsEndpoint: 'http://localhost:9324',
    sqsBaseQueueUrl: 'http://localhost:9324/000000000000',
    databaseUrl: undefined,
    ...overrides,
  };
}

function makeIncidentCreatedEvent(eventId = UUID_1): DomainEventV1 {
  return {
    eventId,
    schemaVersion: 1,
    occurredAt: BASE_ISO,
    correlationId: parseCorrelationId('corr-incident-1'),
    jurisdictionId: parseJurisdictionId(UUID_2),
    eventType: 'incident.created',
    payload: {
      incidentId: parseIncidentId(UUID_1),
      callId: 'call-1',
      callerPhone: '+919876543210',
      callerLocation: { lat: 12.9716, lng: 77.5946, city: 'Bengaluru' },
      transcript: 'Medical emergency reported',
    },
  };
}

function makeDispatchAttemptEvent(eventId = UUID_2): DomainEventV1 {
  return {
    eventId,
    schemaVersion: 1,
    occurredAt: BASE_ISO,
    correlationId: parseCorrelationId('corr-dispatch-1'),
    jurisdictionId: parseJurisdictionId(UUID_2),
    eventType: 'dispatch.attempt_requested',
    payload: {
      incidentId: parseIncidentId(UUID_1),
      assignmentId: parseAssignmentId(UUID_3),
      attemptId: parseAttemptId(UUID_4),
      responderId: parseResponderId(UUID_5),
      unitId: parseUnitId('AMB-101'),
      serviceType: 'ambulance',
      targetPhone: parseE164Phone('+919876543210'),
      idempotencyKey: parseIdempotencyKey('idem-dispatch-1'),
      deadlineAt: BASE_ISO,
    },
  };
}

function makeLocationUpdatedEvent(eventId = UUID_3): DomainEventV1 {
  return {
    eventId,
    schemaVersion: 1,
    occurredAt: BASE_ISO,
    correlationId: parseCorrelationId('corr-loc-1'),
    jurisdictionId: parseJurisdictionId(UUID_2),
    eventType: 'responder.location_updated',
    payload: {
      responderId: parseResponderId(UUID_5),
      unitId: parseUnitId('POL-07'),
      serviceType: 'police',
      location: { lat: 12.97, lng: 77.59 },
      seq: parseSeqNumber(42),
      observedAt: BASE_ISO,
    },
  };
}

function makeIncidentApprovedEvent(eventId = UUID_4): DomainEventV1 {
  return {
    eventId,
    schemaVersion: 1,
    occurredAt: BASE_ISO,
    correlationId: parseCorrelationId('corr-approve-1'),
    jurisdictionId: parseJurisdictionId(UUID_2),
    eventType: 'incident.approved',
    payload: {
      incidentId: parseIncidentId(UUID_1),
      approvedBy: parseUserId(UUID_5),
      version: 2,
      dispatchServices: ['ambulance'],
      notes: 'Dispatched immediately',
    },
  };
}

function makeSilentLogger() {
  return createLogger({ service: 'outbox-relay-test', level: 'silent' });
}

class RecordingPublisher implements OutboxBatchPublisher {
  public readonly batches: Array<{
    readonly queue: SqsQueueName | undefined;
    readonly messages: readonly PublishMessageInput[];
  }> = [];

  private readonly failIds: Set<string>;
  private readonly omitIds: Set<string>;

  public constructor(options?: {
    readonly failIds?: readonly string[];
    readonly omitIds?: readonly string[];
  }) {
    this.failIds = new Set(options?.failIds ?? []);
    this.omitIds = new Set(options?.omitIds ?? []);
  }

  public async publishBatch(messages: readonly PublishMessageInput[]): Promise<PublishBatchResult> {
    this.batches.push({
      queue: messages[0]?.targetQueue,
      messages,
    });

    const succeeded = messages
      .filter((msg) => !this.failIds.has(msg.id) && !this.omitIds.has(msg.id))
      .map((msg) => ({
        id: msg.id,
        queue: msg.targetQueue ?? SQS_QUEUE_NAMES.INCIDENT_CREATED,
        messageId: `sqs-${msg.id}`,
      }));

    const failed = messages
      .filter((msg) => this.failIds.has(msg.id))
      .map((msg) => ({
        id: msg.id,
        queue: msg.targetQueue ?? SQS_QUEUE_NAMES.INCIDENT_CREATED,
        code: 'InternalError',
        message: 'Simulated transient SQS failure',
        senderFault: false,
      }));

    return {
      succeeded,
      failed,
      succeededIds: succeeded.map((entry) => entry.id),
      failedIds: failed.map((entry) => entry.id),
    };
  }
}

class RecordingDeadLetterPublisher implements DeadLetterPublisher {
  public readonly received: DeadLetterMessageInput[] = [];
  private readonly failIds: Set<string>;

  public constructor(options?: { readonly failIds?: readonly string[] }) {
    this.failIds = new Set(options?.failIds ?? []);
  }

  public async publishDeadLetters(messages: readonly DeadLetterMessageInput[]) {
    this.received.push(...messages);
    const succeededIds = messages.filter((m) => !this.failIds.has(m.id)).map((m) => m.id);
    const failedIds = messages.filter((m) => this.failIds.has(m.id)).map((m) => m.id);
    return { succeededIds, failedIds };
  }
}

describe('@orbit/outbox-relay', () => {
  it('loads default config and rejects invalid env values', () => {
    const config = loadOutboxRelayConfig({});
    expect(config.pollIntervalMs).toBe(500);
    expect(config.batchSize).toBe(25);
    expect(config.leaseSeconds).toBe(30);
    expect(config.maxAttempts).toBe(10);
    expect(config.sqsRegion).toBe('us-east-1');
    expect(config.sqsBaseQueueUrl).toBe('http://localhost:9324/000000000000');
    expect(config.workerId.startsWith('outbox-relay-')).toBe(true);

    expect(() => loadOutboxRelayConfig({ SQS_BASE_QUEUE_URL: 'ftp://invalid' })).toThrow();
    expect(() => loadOutboxRelayConfig({ BATCH_SIZE: '1001' })).toThrow();
    expect(() => loadOutboxRelayConfig({ MAX_ATTEMPTS: '0' })).toThrow();
  });

  it('groups valid outbox events by target SQS queue and marks all confirmed IDs published', async () => {
    const events = [
      {
        id: UUID_1,
        aggregateType: 'incident',
        aggregateId: UUID_1,
        eventType: 'incident.created',
        payload: makeIncidentCreatedEvent(UUID_1) as unknown as Prisma.JsonValue,
        createdAt: new Date(BASE_TIME.getTime() - 5000),
      },
      {
        id: UUID_2,
        aggregateType: 'dispatch',
        aggregateId: UUID_3,
        eventType: 'dispatch.attempt_requested',
        payload: makeDispatchAttemptEvent(UUID_2) as unknown as Prisma.JsonValue,
        createdAt: new Date(BASE_TIME.getTime() - 4000),
      },
      {
        id: UUID_3,
        aggregateType: 'responder',
        aggregateId: UUID_5,
        eventType: 'responder.location_updated',
        payload: makeLocationUpdatedEvent(UUID_3) as unknown as Prisma.JsonValue,
        createdAt: new Date(BASE_TIME.getTime() - 3000),
      },
      {
        id: UUID_4,
        aggregateType: 'incident',
        aggregateId: UUID_1,
        eventType: 'incident.approved',
        payload: makeIncidentApprovedEvent(UUID_4) as unknown as Prisma.JsonValue,
        createdAt: new Date(BASE_TIME.getTime() - 2000),
      },
      {
        id: UUID_5,
        aggregateType: 'incident',
        aggregateId: UUID_1,
        eventType: 'incident.created',
        payload: makeIncidentCreatedEvent(UUID_5) as unknown as Prisma.JsonValue,
        createdAt: new Date(BASE_TIME.getTime() - 1000),
      },
    ];

    const repository = new InMemoryOutboxRelayRepository(events, { now: () => BASE_TIME });
    const publisher = new RecordingPublisher();
    const worker = createOutboxRelayWorker({
      config: makeConfig(),
      repository,
      publisher,
      logger: makeSilentLogger(),
      now: () => BASE_TIME,
    });

    const result = await worker.runOnce();

    expect(result.claimedCount).toBe(5);
    expect(result.publishedIds).toEqual([UUID_1, UUID_2, UUID_3, UUID_4, UUID_5]);
    expect(result.releasedIds).toEqual([]);
    expect(result.deadLetteredIds).toEqual([]);

    expect(publisher.batches).toHaveLength(4);
    expect(
      publisher.batches.map((b) => ({ queue: b.queue, ids: b.messages.map((m) => m.id) }))
    ).toEqual([
      { queue: SQS_QUEUE_NAMES.INCIDENT_CREATED, ids: [UUID_1, UUID_5] },
      { queue: SQS_QUEUE_NAMES.EMERGENCY_DISPATCH, ids: [UUID_2] },
      { queue: SQS_QUEUE_NAMES.NOTIFICATION_SEND, ids: [UUID_2, UUID_4] },
      { queue: SQS_QUEUE_NAMES.LOCATION_GEOCODING, ids: [UUID_3] },
    ]);

    for (const seed of events) {
      const record = repository.getRecord(seed.id);
      expect(record?.publishedAt).toEqual(BASE_TIME);
      expect(record?.leaseOwner).toBeNull();
      expect(record?.leaseUntil).toBeNull();
    }

    const metricsText = await worker.metrics.renderMetrics();
    expect(metricsText).toContain('outbox_relay_events_claimed_total{service="outbox-relay"} 5');
    expect(metricsText).toContain(
      'outbox_relay_events_published_total{queue="incident-created",service="outbox-relay"} 2'
    );
    expect(metricsText).toContain('outbox_lag_seconds{service="outbox-relay"} 5');
  });

  it('fans out dispatch.attempt_requested to both queues and releases lease if one queue fails', async () => {
    const repository = new InMemoryOutboxRelayRepository(
      [
        {
          id: UUID_2,
          aggregateType: 'dispatch',
          aggregateId: UUID_3,
          eventType: 'dispatch.attempt_requested',
          payload: makeDispatchAttemptEvent(UUID_2) as unknown as Prisma.JsonValue,
          createdAt: BASE_TIME,
        },
      ],
      { now: () => BASE_TIME }
    );

    const attemptedQueues: Array<SqsQueueName | undefined> = [];
    const partialFailPublisher: OutboxBatchPublisher = {
      async publishBatch(messages) {
        const queue = messages[0]?.targetQueue;
        attemptedQueues.push(queue);

        if (queue === SQS_QUEUE_NAMES.NOTIFICATION_SEND) {
          return {
            succeeded: [],
            failed: messages.map((msg) => ({
              id: msg.id,
              queue,
              code: 'InternalError',
              message: 'notification-send temporarily unavailable',
              senderFault: false,
            })),
            succeededIds: [],
            failedIds: messages.map((msg) => msg.id),
          };
        }

        const succeeded = messages.map((msg) => ({
          id: msg.id,
          queue: queue ?? SQS_QUEUE_NAMES.EMERGENCY_DISPATCH,
          messageId: `sqs-${msg.id}`,
        }));
        return {
          succeeded,
          failed: [],
          succeededIds: succeeded.map((entry) => entry.id),
          failedIds: [],
        };
      },
    };

    const worker = createOutboxRelayWorker({
      config: makeConfig(),
      repository,
      publisher: partialFailPublisher,
      logger: makeSilentLogger(),
      now: () => BASE_TIME,
    });

    const partialResult = await worker.runOnce();
    expect(attemptedQueues).toEqual([
      SQS_QUEUE_NAMES.EMERGENCY_DISPATCH,
      SQS_QUEUE_NAMES.NOTIFICATION_SEND,
    ]);
    expect(partialResult.publishedIds).toEqual([]);
    expect(partialResult.releasedIds).toEqual([UUID_2]);
    expect(partialResult.deadLetteredIds).toEqual([]);
    expect(repository.getRecord(UUID_2)?.publishedAt).toBeNull();
    expect(repository.getRecord(UUID_2)?.leaseOwner).toBeNull();
    expect(repository.getRecord(UUID_2)?.leaseUntil).toBeNull();

    const retryPublisher = new RecordingPublisher();
    const retryWorker = createOutboxRelayWorker({
      config: makeConfig({ workerId: 'test-worker-retry' }),
      repository,
      publisher: retryPublisher,
      logger: makeSilentLogger(),
      now: () => BASE_TIME,
    });

    const retryResult = await retryWorker.runOnce();
    expect(retryResult.publishedIds).toEqual([UUID_2]);
    expect(retryResult.releasedIds).toEqual([]);
    expect(retryPublisher.batches.map((b) => b.queue)).toEqual([
      SQS_QUEUE_NAMES.EMERGENCY_DISPATCH,
      SQS_QUEUE_NAMES.NOTIFICATION_SEND,
    ]);
    expect(repository.getRecord(UUID_2)?.publishedAt).toEqual(BASE_TIME);
  });

  it('marks only succeeded IDs published and releases leases for failed or omitted IDs', async () => {
    const repository = new InMemoryOutboxRelayRepository(
      [
        {
          id: UUID_1,
          aggregateType: 'incident',
          aggregateId: UUID_1,
          eventType: 'incident.created',
          payload: makeIncidentCreatedEvent(UUID_1) as unknown as Prisma.JsonValue,
          createdAt: new Date(BASE_TIME.getTime() - 3000),
        },
        {
          id: UUID_2,
          aggregateType: 'incident',
          aggregateId: UUID_1,
          eventType: 'incident.created',
          payload: makeIncidentCreatedEvent(UUID_2) as unknown as Prisma.JsonValue,
          createdAt: new Date(BASE_TIME.getTime() - 2000),
        },
        {
          id: UUID_3,
          aggregateType: 'incident',
          aggregateId: UUID_1,
          eventType: 'incident.created',
          payload: makeIncidentCreatedEvent(UUID_3) as unknown as Prisma.JsonValue,
          createdAt: new Date(BASE_TIME.getTime() - 1000),
        },
      ],
      { now: () => BASE_TIME }
    );

    const publisher = new RecordingPublisher({ failIds: [UUID_2], omitIds: [UUID_3] });
    const worker = createOutboxRelayWorker({
      config: makeConfig(),
      repository,
      publisher,
      logger: makeSilentLogger(),
      now: () => BASE_TIME,
    });

    const firstCycle = await worker.runOnce();
    expect(firstCycle.publishedIds).toEqual([UUID_1]);
    expect(firstCycle.releasedIds).toEqual([UUID_2, UUID_3]);
    expect(firstCycle.deadLetteredIds).toEqual([]);

    expect(repository.getRecord(UUID_1)?.publishedAt).toEqual(BASE_TIME);
    expect(repository.getRecord(UUID_2)?.publishedAt).toBeNull();
    expect(repository.getRecord(UUID_2)?.leaseOwner).toBeNull();
    expect(repository.getRecord(UUID_2)?.leaseUntil).toBeNull();
    expect(repository.getRecord(UUID_3)?.publishedAt).toBeNull();
    expect(repository.getRecord(UUID_3)?.leaseOwner).toBeNull();
    expect(repository.getRecord(UUID_3)?.leaseUntil).toBeNull();

    // Retry with a healthy publisher re-claims only the released events.
    const healthyPublisher = new RecordingPublisher();
    const retryWorker = createOutboxRelayWorker({
      config: makeConfig({ workerId: 'test-worker-2' }),
      repository,
      publisher: healthyPublisher,
      logger: makeSilentLogger(),
      now: () => BASE_TIME,
    });

    const retryCycle = await retryWorker.runOnce();
    expect(retryCycle.claimedCount).toBe(2);
    expect(retryCycle.publishedIds).toEqual([UUID_2, UUID_3]);
    expect(repository.getRecord(UUID_2)?.publishedAt).toEqual(BASE_TIME);
    expect(repository.getRecord(UUID_3)?.publishedAt).toEqual(BASE_TIME);
  });

  it('routes invalid schema poison events to DLQ and releases lease if DLQ delivery fails', async () => {
    const poisonPayload = {
      eventType: 'incident.created',
      schemaVersion: 99,
      payload: { broken: true },
    } as unknown as Prisma.JsonValue;

    const repository = new InMemoryOutboxRelayRepository(
      [
        {
          id: UUID_1,
          aggregateType: 'incident',
          aggregateId: UUID_1,
          eventType: 'incident.created',
          payload: poisonPayload,
          createdAt: BASE_TIME,
        },
      ],
      { now: () => BASE_TIME }
    );

    const failingDlq = new RecordingDeadLetterPublisher({ failIds: [UUID_1] });
    const publisher = new RecordingPublisher();
    const workerWithFailingDlq = createOutboxRelayWorker({
      config: makeConfig(),
      repository,
      publisher,
      deadLetterPublisher: failingDlq,
      logger: makeSilentLogger(),
      now: () => BASE_TIME,
    });

    const failedResult = await workerWithFailingDlq.runOnce();
    expect(failedResult.deadLetteredIds).toEqual([]);
    expect(failedResult.releasedIds).toEqual([UUID_1]);
    expect(publisher.batches).toHaveLength(0);
    expect(repository.getRecord(UUID_1)?.publishedAt).toBeNull();
    expect(repository.getRecord(UUID_1)?.leaseOwner).toBeNull();

    const healthyDlq = new RecordingDeadLetterPublisher();
    const workerWithHealthyDlq = createOutboxRelayWorker({
      config: makeConfig({ workerId: 'test-worker-dlq' }),
      repository,
      publisher,
      deadLetterPublisher: healthyDlq,
      logger: makeSilentLogger(),
      now: () => BASE_TIME,
    });

    const dlqResult = await workerWithHealthyDlq.runOnce();
    expect(dlqResult.deadLetteredIds).toEqual([UUID_1]);
    expect(dlqResult.releasedIds).toEqual([]);
    expect(healthyDlq.received).toHaveLength(1);
    expect(healthyDlq.received[0]?.reason).toBe('invalid_schema');
    expect(repository.getDeadLetters()).toHaveLength(1);
    expect(repository.getRecord(UUID_1)?.publishedAt).toEqual(BASE_TIME);

    const metricsText = await workerWithHealthyDlq.metrics.renderMetrics();
    expect(metricsText).toContain(
      'outbox_relay_events_dead_lettered_total{reason="invalid_schema",service="outbox-relay"} 1'
    );
  });

  it('routes valid events past MAX_ATTEMPTS to the orbit-dead queue', async () => {
    const repository = new InMemoryOutboxRelayRepository(
      [
        {
          id: UUID_1,
          aggregateType: 'dispatch',
          aggregateId: UUID_3,
          eventType: 'dispatch.attempt_requested',
          payload: makeDispatchAttemptEvent(UUID_1) as unknown as Prisma.JsonValue,
          attempts: 3, // claimBatch increments to 4 > maxAttempts (3)
          createdAt: BASE_TIME,
        },
      ],
      { now: () => BASE_TIME }
    );

    const publisher = new RecordingPublisher();
    const worker = createOutboxRelayWorker({
      config: makeConfig({ maxAttempts: 3 }),
      repository,
      publisher,
      logger: makeSilentLogger(),
      now: () => BASE_TIME,
    });

    const result = await worker.runOnce();
    expect(result.publishedIds).toEqual([]);
    expect(result.deadLetteredIds).toEqual([UUID_1]);
    expect(publisher.batches).toHaveLength(1);
    expect(publisher.batches[0]?.queue).toBe(SQS_QUEUE_NAMES.DEAD_LETTER);
    expect(repository.getDeadLetters()).toEqual([
      { id: UUID_1, reason: 'max_attempts_exceeded', deadLetteredAt: BASE_TIME },
    ]);
  });

  it('performs a no-op on an empty poll', async () => {
    const repository = new InMemoryOutboxRelayRepository([], { now: () => BASE_TIME });
    const publisher = new RecordingPublisher();
    const worker = createOutboxRelayWorker({
      config: makeConfig(),
      repository,
      publisher,
      logger: makeSilentLogger(),
      now: () => BASE_TIME,
    });

    const result = await worker.runOnce();
    expect(result).toEqual({
      claimedCount: 0,
      publishedIds: [],
      releasedIds: [],
      deadLetteredIds: [],
    });
    expect(publisher.batches).toHaveLength(0);
    expect(await worker.metrics.renderMetrics()).toContain(
      'outbox_lag_seconds{service="outbox-relay"} 0'
    );
  });

  it('supports clean start and stop polling lifecycle', async () => {
    const repository = new InMemoryOutboxRelayRepository([], { now: () => BASE_TIME });
    const publisher = new RecordingPublisher();
    const worker = createOutboxRelayWorker({
      config: makeConfig({ pollIntervalMs: 10 }),
      repository,
      publisher,
      logger: makeSilentLogger(),
      now: () => BASE_TIME,
    });

    const loopPromise = worker.start();
    expect(worker.isRunning).toBe(true);
    // Calling start() twice returns the same active loop.
    expect(worker.start()).toBe(loopPromise);

    // Insert an event while running and verify the poller picks it up.
    repository.insert({
      id: UUID_1,
      aggregateType: 'incident',
      aggregateId: UUID_1,
      eventType: 'incident.created',
      payload: makeIncidentCreatedEvent(UUID_1) as unknown as Prisma.JsonValue,
      createdAt: BASE_TIME,
    });

    await vi.waitFor(
      () => {
        expect(repository.getRecord(UUID_1)?.publishedAt).toEqual(BASE_TIME);
      },
      { timeout: 1000 }
    );

    await worker.stop();
    await loopPromise;
    expect(worker.isRunning).toBe(false);
    // Stopping again is a safe no-op.
    await worker.stop();
  });

  it('delegates claim, markPublished, releaseLease, and moveToDeadLetter in PrismaOutboxRelayRepository', async () => {
    const updateManyCalls: Prisma.OutboxEventUpdateManyArgs[] = [];
    const prismaStub: OutboxRelayPrismaClient = {
      $queryRaw: vi.fn(async () => [
        {
          id: UUID_1,
          aggregateType: 'incident',
          aggregateId: UUID_1,
          eventType: 'incident.created',
          payload: makeIncidentCreatedEvent(UUID_1),
          attempts: 1,
          leaseOwner: 'worker-a',
          leaseUntil: BASE_TIME,
          publishedAt: null,
          createdAt: BASE_TIME,
        },
      ]) as unknown as OutboxRelayPrismaClient['$queryRaw'],
      outboxEvent: {
        updateMany: vi.fn(async (args) => {
          updateManyCalls.push(args);
          return { count: 1 };
        }),
      },
    };

    const repository = new PrismaOutboxRelayRepository(prismaStub);
    const claimed = await repository.claimBatch('worker-a', 10, 30);
    expect(claimed).toHaveLength(1);
    expect(prismaStub.$queryRaw).toHaveBeenCalledTimes(1);

    expect(await repository.markPublished([UUID_1], 'worker-a', BASE_TIME)).toBe(1);
    expect(await repository.releaseLease([UUID_1], 'worker-a')).toBe(1);
    expect(
      await repository.moveToDeadLetter([UUID_1], 'worker-a', 'invalid_schema', BASE_TIME)
    ).toBe(1);

    expect(updateManyCalls).toEqual([
      {
        where: { id: { in: [UUID_1] }, publishedAt: null, leaseOwner: 'worker-a' },
        data: { publishedAt: BASE_TIME, leaseOwner: null, leaseUntil: null },
      },
      {
        where: { id: { in: [UUID_1] }, publishedAt: null, leaseOwner: 'worker-a' },
        data: { leaseOwner: null, leaseUntil: null },
      },
      {
        where: { id: { in: [UUID_1] }, publishedAt: null, leaseOwner: 'worker-a' },
        data: { publishedAt: BASE_TIME, leaseOwner: null, leaseUntil: null },
      },
    ]);
  });
});
