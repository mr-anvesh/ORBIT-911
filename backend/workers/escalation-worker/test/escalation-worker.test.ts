import { Writable } from 'node:stream';
import type { DeleteMessageCommand, ReceiveMessageCommand } from '@aws-sdk/client-sqs';
import { describe, expect, it, vi } from 'vitest';
import { getTargetQueueForEvent, SQS_QUEUE_NAMES } from '@orbit/contracts';
import type { SqsBatchSender, SqsConsumerClient } from '@orbit/messaging';
import { createLogger } from '@orbit/observability';
import {
  createEscalationConsumer,
  DispatchEscalationRequestedEventV1Schema,
  ESCALATION_AUDIT_ACTION,
  ESCALATION_EVENT_TYPE,
  InMemoryEscalationRepository,
  PrismaEscalationRepository,
  SqsEscalationNotificationPublisher,
  SqsEscalationPublisher,
  createEscalationWorker,
  loadEscalationWorkerConfig,
  type DispatchEscalationRequestedEventV1,
  type EscalationNotificationPublisher,
  type EscalationPrismaAttemptRow,
  type EscalationPrismaClient,
  type EscalationPrismaTx,
  type EscalationPublisher,
} from '../src/app.js';

const NOW = new Date('2026-12-20T10:00:00.000Z');
const PAST_DEADLINE = new Date('2026-12-20T09:58:00.000Z'); // 120s ago
const RECENT_DEADLINE = new Date('2026-12-20T09:59:45.000Z'); // 15s ago (within 60s grace)
const FUTURE_DEADLINE = new Date('2026-12-20T10:05:00.000Z');

const INCIDENT_ID = '11111111-1111-4111-8111-111111111111';
const JURISDICTION_ID = '22222222-2222-4222-8222-222222222222';
const RESPONDER_ID = '33333333-3333-4333-8333-333333333333';
const ASSIGNMENT_ID = '44444444-4444-4444-8444-444444444444';
const ATTEMPT_1_ID = '55555555-5555-4555-8555-555555555555';
const ATTEMPT_2_ID = '66666666-6666-4666-8666-666666666666';
const ATTEMPT_3_ID = '77777777-7777-4777-8777-777777777777';

function createRecordingPublisher(): {
  readonly publisher: EscalationPublisher;
  readonly events: DispatchEscalationRequestedEventV1[];
} {
  const events: DispatchEscalationRequestedEventV1[] = [];
  return {
    events,
    publisher: {
      publishEscalation: async (event) => {
        events.push(event);
        return { messageId: `msg-${events.length}` };
      },
    },
  };
}

function seedActiveAssignment(
  repository: InMemoryEscalationRepository,
  overrides: {
    readonly id?: string;
    readonly status?: string;
    readonly releasedAt?: Date | null;
    readonly unitId?: string;
  } = {}
): void {
  repository.seedAssignment({
    id: overrides.id ?? ASSIGNMENT_ID,
    incidentId: INCIDENT_ID,
    responderId: RESPONDER_ID,
    unitId: overrides.unitId ?? 'AMB-101',
    jurisdictionId: JURISDICTION_ID,
    correlationId: 'corr-esc-001',
    serviceType: 'ambulance',
    status: overrides.status ?? 'calling',
    releasedAt: overrides.releasedAt ?? null,
    updatedAt: PAST_DEADLINE,
  });
}

function seedAttempt(
  repository: InMemoryEscalationRepository,
  overrides: {
    readonly id?: string;
    readonly assignmentId?: string;
    readonly status?: string;
    readonly deadlineAt?: Date;
    readonly providerCallId?: string | null;
  } = {}
): void {
  repository.seedAttempt({
    id: overrides.id ?? ATTEMPT_1_ID,
    assignmentId: overrides.assignmentId ?? ASSIGNMENT_ID,
    provider: 'twilio',
    providerCallId: overrides.providerCallId ?? 'CA-test-call-1',
    status: overrides.status ?? 'ringing',
    deadlineAt: overrides.deadlineAt ?? PAST_DEADLINE,
    errorMessage: null,
    createdAt: PAST_DEADLINE,
    updatedAt: PAST_DEADLINE,
  });
}

describe('@orbit/escalation-worker', () => {
  const baseConfig = {
    scanIntervalMs: 5000,
    batchSize: 50,
    maxAssignmentAttempts: 3,
    unknownReconcileGraceSeconds: 60,
  };

  it('loads default env configuration and validates bounds and URLs', () => {
    const defaults = loadEscalationWorkerConfig({});
    expect(defaults).toEqual({
      scanIntervalMs: 5000,
      batchSize: 50,
      maxAssignmentAttempts: 3,
      unknownReconcileGraceSeconds: 60,
      sqsRegion: 'us-east-1',
      sqsEndpoint: undefined,
      sqsBaseQueueUrl: undefined,
      notificationQueueUrl: undefined,
      databaseUrl: undefined,
    });

    const custom = loadEscalationWorkerConfig({
      SCAN_INTERVAL_MS: '2500',
      BATCH_SIZE: '25',
      MAX_ASSIGNMENT_ATTEMPTS: '4',
      UNKNOWN_RECONCILE_GRACE_SECONDS: '90',
      SQS_REGION: 'ap-south-1',
      SQS_ENDPOINT: 'http://localhost:9324',
      SQS_BASE_QUEUE_URL: 'http://localhost:9324/000000000000',
      DATABASE_URL: 'postgresql://orbit:orbit@localhost:5432/orbit',
    });
    expect(custom.scanIntervalMs).toBe(2500);
    expect(custom.batchSize).toBe(25);
    expect(custom.maxAssignmentAttempts).toBe(4);
    expect(custom.unknownReconcileGraceSeconds).toBe(90);
    expect(custom.sqsRegion).toBe('ap-south-1');

    expect(() => loadEscalationWorkerConfig({ SCAN_INTERVAL_MS: '0' })).toThrow();
    expect(() => loadEscalationWorkerConfig({ SQS_BASE_QUEUE_URL: 'ftp://invalid' })).toThrow();
  });

  it('marks expired ringing attempt as no_response, releases assignment, logs audit, and publishes escalation', async () => {
    const repository = new InMemoryEscalationRepository();
    const { publisher, events } = createRecordingPublisher();
    seedActiveAssignment(repository);
    seedAttempt(repository, { status: 'ringing', deadlineAt: PAST_DEADLINE });

    const worker = createEscalationWorker({
      config: baseConfig,
      repository,
      publisher,
      logger: createLogger({ service: 'escalation-test', level: 'silent' }),
    });

    const result = await worker.runOnce(NOW);

    expect(result.scanned).toBe(1);
    expect(result.escalated).toBe(1);
    expect(result.supervisorEscalated).toBe(0);
    expect(result.failed).toBe(0);

    const updatedAttempt = repository.getAttempt(ATTEMPT_1_ID);
    expect(updatedAttempt?.status).toBe('no_response');

    const updatedAssignment = repository.getAssignment(ASSIGNMENT_ID);
    expect(updatedAssignment?.releasedAt?.toISOString()).toBe(NOW.toISOString());

    const auditLogs = repository.getAuditLogs();
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0]?.action).toBe(ESCALATION_AUDIT_ACTION);
    expect(auditLogs[0]?.entityId).toBe(ATTEMPT_1_ID);

    const outboxEvents = repository.getOutboxEvents();
    expect(outboxEvents).toHaveLength(1);
    expect(outboxEvents[0]?.eventType).toBe(ESCALATION_EVENT_TYPE);

    expect(events).toHaveLength(1);
    const parsed = DispatchEscalationRequestedEventV1Schema.safeParse(events[0]);
    expect(parsed.success).toBe(true);
    expect(events[0]).toMatchObject({
      schemaVersion: 1,
      eventType: ESCALATION_EVENT_TYPE,
      correlationId: 'corr-esc-001',
      jurisdictionId: JURISDICTION_ID,
      occurredAt: NOW.toISOString(),
      payload: {
        incidentId: INCIDENT_ID,
        assignmentId: ASSIGNMENT_ID,
        attemptId: ATTEMPT_1_ID,
        responderId: RESPONDER_ID,
        unitId: 'AMB-101',
        serviceType: 'ambulance',
        previousAttemptStatus: 'ringing',
        nextAttemptStatus: 'no_response',
        reason: 'no_response_timeout',
        attemptCount: 1,
        supervisorAttentionRequired: false,
        assignmentReleased: true,
        deadlineAt: PAST_DEADLINE.toISOString(),
        escalatedAt: NOW.toISOString(),
      },
    });
  });

  it('escalates expired pending attempt as no_response with pending_attempt_timeout reason', async () => {
    const repository = new InMemoryEscalationRepository();
    const { publisher, events } = createRecordingPublisher();
    seedActiveAssignment(repository, { status: 'reserved' });
    seedAttempt(repository, { status: 'pending', deadlineAt: PAST_DEADLINE });

    const worker = createEscalationWorker({
      config: baseConfig,
      repository,
      publisher,
      logger: createLogger({ service: 'escalation-test', level: 'silent' }),
    });

    const result = await worker.runOnce(NOW);

    expect(result.escalated).toBe(1);
    expect(repository.getAttempt(ATTEMPT_1_ID)?.status).toBe('no_response');
    expect(repository.getAssignment(ASSIGNMENT_ID)?.releasedAt).toEqual(NOW);
    expect(events[0]?.payload.reason).toBe('pending_attempt_timeout');
  });

  it('ignores expired attempts whose parent assignment is already acknowledged or released, or deadline is in future', async () => {
    const repository = new InMemoryEscalationRepository();
    const { publisher, events } = createRecordingPublisher();

    seedActiveAssignment(repository, {
      id: '44444444-4444-4444-8444-444444444401',
      status: 'acknowledged',
    });
    seedAttempt(repository, {
      id: '55555555-5555-4555-8555-555555555501',
      assignmentId: '44444444-4444-4444-8444-444444444401',
      status: 'ringing',
      deadlineAt: PAST_DEADLINE,
    });

    seedActiveAssignment(repository, {
      id: '44444444-4444-4444-8444-444444444402',
      status: 'calling',
      releasedAt: PAST_DEADLINE,
    });
    seedAttempt(repository, {
      id: '55555555-5555-4555-8555-555555555502',
      assignmentId: '44444444-4444-4444-8444-444444444402',
      status: 'ringing',
      deadlineAt: PAST_DEADLINE,
    });

    seedActiveAssignment(repository, {
      id: '44444444-4444-4444-8444-444444444403',
      status: 'calling',
    });
    seedAttempt(repository, {
      id: '55555555-5555-4555-8555-555555555503',
      assignmentId: '44444444-4444-4444-8444-444444444403',
      status: 'ringing',
      deadlineAt: FUTURE_DEADLINE,
    });

    const worker = createEscalationWorker({
      config: baseConfig,
      repository,
      publisher,
      logger: createLogger({ service: 'escalation-test', level: 'silent' }),
    });

    const result = await worker.runOnce(NOW);

    expect(result.scanned).toBe(0);
    expect(result.escalated).toBe(0);
    expect(events).toHaveLength(0);
    expect(repository.getAuditLogs()).toHaveLength(0);
    expect(repository.getAttempt('55555555-5555-4555-8555-555555555501')?.status).toBe('ringing');
  });

  it('keeps unknown attempt active when reconciler confirms answered', async () => {
    const repository = new InMemoryEscalationRepository();
    const { publisher, events } = createRecordingPublisher();
    seedActiveAssignment(repository, { status: 'calling' });
    seedAttempt(repository, { status: 'unknown', deadlineAt: PAST_DEADLINE });

    const reconciler = vi.fn(async () => ({
      status: 'answered' as const,
      providerStatus: 'in-progress',
    }));

    const worker = createEscalationWorker({
      config: baseConfig,
      repository,
      publisher,
      reconciler,
      logger: createLogger({ service: 'escalation-test', level: 'silent' }),
    });

    const result = await worker.runOnce(NOW);

    expect(reconciler).toHaveBeenCalledTimes(1);
    expect(result.scanned).toBe(1);
    expect(result.reconciledActive).toBe(1);
    expect(result.escalated).toBe(0);
    expect(repository.getAttempt(ATTEMPT_1_ID)?.status).toBe('unknown');
    expect(repository.getAssignment(ASSIGNMENT_ID)?.releasedAt).toBeNull();
    expect(events).toHaveLength(0);
    expect(repository.getAuditLogs()).toHaveLength(0);
  });

  it('transitions unresolved unknown and stale calling attempts to failed, releases assignment, and escalates', async () => {
    const repository = new InMemoryEscalationRepository();
    const { publisher, events } = createRecordingPublisher();

    seedActiveAssignment(repository, {
      id: '44444444-4444-4444-8444-444444444411',
      status: 'calling',
    });
    seedAttempt(repository, {
      id: '55555555-5555-4555-8555-555555555511',
      assignmentId: '44444444-4444-4444-8444-444444444411',
      status: 'unknown',
      deadlineAt: PAST_DEADLINE,
    });

    seedActiveAssignment(repository, {
      id: '44444444-4444-4444-8444-444444444412',
      status: 'calling',
    });
    seedAttempt(repository, {
      id: '55555555-5555-4555-8555-555555555512',
      assignmentId: '44444444-4444-4444-8444-444444444412',
      status: 'calling',
      deadlineAt: PAST_DEADLINE,
    });

    const reconciler = vi.fn(async () => ({
      status: 'unresolved' as const,
      providerStatus: 'no-answer',
      reason: 'provider_reported_failed',
    }));

    const worker = createEscalationWorker({
      config: baseConfig,
      repository,
      publisher,
      reconciler,
      logger: createLogger({ service: 'escalation-test', level: 'silent' }),
    });

    const result = await worker.runOnce(NOW);

    expect(reconciler).toHaveBeenCalledTimes(2);
    expect(result.escalated).toBe(2);
    expect(repository.getAttempt('55555555-5555-4555-8555-555555555511')?.status).toBe('failed');
    expect(repository.getAttempt('55555555-5555-4555-8555-555555555512')?.status).toBe('failed');
    expect(repository.getAssignment('44444444-4444-4444-8444-444444444411')?.releasedAt).toEqual(
      NOW
    );
    expect(repository.getAssignment('44444444-4444-4444-8444-444444444412')?.releasedAt).toEqual(
      NOW
    );
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.payload.reason).sort()).toEqual([
      'calling_attempt_timeout',
      'unknown_attempt_timeout',
    ]);
  });

  it('skips unknown attempts still within grace period and avoids escalating when reconciler throws', async () => {
    const repository = new InMemoryEscalationRepository();
    const { publisher, events } = createRecordingPublisher();

    seedActiveAssignment(repository, {
      id: '44444444-4444-4444-8444-444444444421',
      status: 'calling',
    });
    seedAttempt(repository, {
      id: '55555555-5555-4555-8555-555555555521',
      assignmentId: '44444444-4444-4444-8444-444444444421',
      status: 'unknown',
      deadlineAt: RECENT_DEADLINE,
    });

    const reconciler = vi.fn(async () => {
      throw new Error('provider_timeout');
    });

    const worker = createEscalationWorker({
      config: baseConfig,
      repository,
      publisher,
      reconciler,
      logger: createLogger({ service: 'escalation-test', level: 'silent' }),
    });

    const withinGraceResult = await worker.runOnce(NOW);
    expect(withinGraceResult.skippedWithinGrace).toBe(1);
    expect(withinGraceResult.escalated).toBe(0);
    expect(reconciler).not.toHaveBeenCalled();

    const afterGrace = new Date(NOW.getTime() + 60_000);
    const errorResult = await worker.runOnce(afterGrace);
    expect(reconciler).toHaveBeenCalledTimes(1);
    expect(errorResult.failed).toBe(1);
    expect(errorResult.errors[0]?.stage).toBe('reconcile');
    expect(errorResult.escalated).toBe(0);
    expect(repository.getAttempt('55555555-5555-4555-8555-555555555521')?.status).toBe('unknown');
    expect(events).toHaveLength(0);
  });

  it('sets supervisorAttentionRequired when attemptCount reaches MAX_ASSIGNMENT_ATTEMPTS', async () => {
    const repository = new InMemoryEscalationRepository();
    const { publisher, events } = createRecordingPublisher();
    seedActiveAssignment(repository);
    seedAttempt(repository, { id: ATTEMPT_1_ID, status: 'failed', deadlineAt: PAST_DEADLINE });
    seedAttempt(repository, { id: ATTEMPT_2_ID, status: 'no_response', deadlineAt: PAST_DEADLINE });
    seedAttempt(repository, { id: ATTEMPT_3_ID, status: 'ringing', deadlineAt: PAST_DEADLINE });

    const worker = createEscalationWorker({
      config: baseConfig,
      repository,
      publisher,
      logger: createLogger({ service: 'escalation-test', level: 'silent' }),
    });

    const result = await worker.runOnce(NOW);

    expect(result.scanned).toBe(1);
    expect(result.escalated).toBe(1);
    expect(result.supervisorEscalated).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]?.payload.attemptCount).toBe(3);
    expect(events[0]?.payload.supervisorAttentionRequired).toBe(true);
  });

  it('is idempotent when runOnce is called repeatedly on already escalated attempts', async () => {
    const repository = new InMemoryEscalationRepository();
    const { publisher, events } = createRecordingPublisher();
    seedActiveAssignment(repository);
    seedAttempt(repository, { status: 'ringing', deadlineAt: PAST_DEADLINE });

    const worker = createEscalationWorker({
      config: baseConfig,
      repository,
      publisher,
      logger: createLogger({ service: 'escalation-test', level: 'silent' }),
    });

    const first = await worker.runOnce(NOW);
    const second = await worker.runOnce(new Date(NOW.getTime() + 10_000));

    expect(first.escalated).toBe(1);
    expect(second.scanned).toBe(0);
    expect(second.escalated).toBe(0);
    expect(events).toHaveLength(1);
    expect(repository.getAuditLogs()).toHaveLength(1);
    expect(repository.getOutboxEvents()).toHaveLength(1);
  });

  it('SqsEscalationPublisher routes DispatchEscalationRequestedEventV1 via SqsBatchPublisher to emergency-escalation', async () => {
    const sentCommands: Parameters<SqsBatchSender['send']>[0][] = [];
    const client: SqsBatchSender = {
      send: async (command) => {
        sentCommands.push(command);
        const id = command.input.Entries?.[0]?.Id ?? '';
        return {
          Successful: [{ Id: id, MessageId: 'sqs-msg-1', MD5OfMessageBody: 'md5' }],
          Failed: [],
          $metadata: {},
        };
      },
    };

    const publisher = SqsEscalationPublisher.fromBaseQueueUrl(
      client,
      'http://localhost:9324/000000000000'
    );

    const event: DispatchEscalationRequestedEventV1 = {
      eventId: '88888888-8888-4888-8888-888888888888',
      eventType: ESCALATION_EVENT_TYPE,
      schemaVersion: 1,
      occurredAt: NOW.toISOString(),
      correlationId: 'corr-sqs-1',
      jurisdictionId: JURISDICTION_ID,
      payload: {
        incidentId: INCIDENT_ID,
        assignmentId: ASSIGNMENT_ID,
        attemptId: ATTEMPT_1_ID,
        responderId: RESPONDER_ID,
        unitId: 'FIRE-201',
        serviceType: 'fire',
        previousAttemptStatus: 'ringing',
        nextAttemptStatus: 'no_response',
        reason: 'no_response_timeout',
        attemptCount: 2,
        supervisorAttentionRequired: false,
        assignmentReleased: true,
        deadlineAt: PAST_DEADLINE.toISOString(),
        escalatedAt: NOW.toISOString(),
      },
    };

    expect(DispatchEscalationRequestedEventV1Schema.safeParse(event).success).toBe(true);
    expect(getTargetQueueForEvent(event)).toBe(SQS_QUEUE_NAMES.EMERGENCY_ESCALATION);

    const res = await publisher.publishEscalation(event);

    expect(res.messageId).toBe('sqs-msg-1');
    expect(sentCommands).toHaveLength(1);
    expect(sentCommands[0]?.input.QueueUrl).toBe(
      'http://localhost:9324/000000000000/emergency-escalation'
    );
    const entry = sentCommands[0]?.input.Entries?.[0];
    expect(entry?.Id).toBe(event.eventId);
    expect(entry?.MessageAttributes?.['x-correlation-id']?.StringValue).toBe('corr-sqs-1');
    expect(JSON.parse(entry?.MessageBody ?? '{}')).toEqual(event);
  });

  it('SqsEscalationPublisher surfaces batch publish failures as errors', async () => {
    const publisher = new SqsEscalationPublisher({
      publisher: {
        publishBatch: async () => ({
          succeeded: [],
          failed: [
            {
              id: '88888888-8888-4888-8888-888888888888',
              queue: SQS_QUEUE_NAMES.EMERGENCY_ESCALATION,
              code: 'SQS_DOWN',
              message: 'queue unavailable',
              senderFault: false,
            },
          ],
          succeededIds: [],
          failedIds: ['88888888-8888-4888-8888-888888888888'],
        }),
      },
    });

    const event: DispatchEscalationRequestedEventV1 = {
      eventId: '88888888-8888-4888-8888-888888888888',
      eventType: ESCALATION_EVENT_TYPE,
      schemaVersion: 1,
      occurredAt: NOW.toISOString(),
      correlationId: 'corr-sqs-err',
      jurisdictionId: JURISDICTION_ID,
      payload: {
        incidentId: INCIDENT_ID,
        assignmentId: ASSIGNMENT_ID,
        attemptId: ATTEMPT_1_ID,
        responderId: RESPONDER_ID,
        unitId: 'FIRE-201',
        serviceType: 'fire',
        previousAttemptStatus: 'ringing',
        nextAttemptStatus: 'no_response',
        reason: 'no_response_timeout',
        attemptCount: 1,
        supervisorAttentionRequired: false,
        assignmentReleased: true,
        deadlineAt: PAST_DEADLINE.toISOString(),
        escalatedAt: NOW.toISOString(),
      },
    };

    await expect(publisher.publishEscalation(event)).rejects.toThrow(/queue unavailable/);
  });

  it('PrismaEscalationRepository performs conditional atomic escalation with audit log and outbox event', async () => {
    let attemptStatus = 'ringing';
    let assignmentStatus = 'calling';
    let releasedAt: Date | null = null;
    let responderStatus = 'dispatched';
    let hasOtherActiveAssignment = false;
    const auditLogs: Array<{ id: string; action: string; entityId: string }> = [];
    const outboxEvents: Array<{ id: string; eventType: string }> = [];

    const row: EscalationPrismaAttemptRow = {
      id: ATTEMPT_1_ID,
      assignmentId: ASSIGNMENT_ID,
      provider: 'twilio',
      providerCallId: 'CA-1',
      targetPhone: '+15551234567',
      idempotencyKey: 'idem-esc-1',
      status: attemptStatus,
      deadlineAt: PAST_DEADLINE,
      errorMessage: null,
      createdAt: PAST_DEADLINE,
      updatedAt: PAST_DEADLINE,
      assignment: {
        id: ASSIGNMENT_ID,
        incidentId: INCIDENT_ID,
        responderId: RESPONDER_ID,
        serviceType: 'police',
        status: assignmentStatus,
        notes: null,
        releasedAt,
        createdAt: PAST_DEADLINE,
        updatedAt: PAST_DEADLINE,
        incident: {
          id: INCIDENT_ID,
          jurisdictionId: JURISDICTION_ID,
          correlationId: 'corr-prisma-1',
        },
        responder: {
          unitId: 'POL-301',
        },
        _count: {
          attempts: 3,
        },
      },
    };

    const prismaStub: EscalationPrismaClient = {
      dispatchAttempt: {
        findMany: async () => (attemptStatus === 'ringing' && releasedAt === null ? [row] : []),
      },
      $transaction: async (fn) => {
        const tx: EscalationPrismaTx = {
          dispatchAttempt: {
            updateMany: async (args) => {
              if (attemptStatus !== 'ringing' || releasedAt !== null) {
                return { count: 0 };
              }
              attemptStatus = String(args.data.status);
              return { count: 1 };
            },
            findUnique: async () => ({
              status: attemptStatus,
              assignment: { status: assignmentStatus, releasedAt },
            }),
          },
          dispatchAssignment: {
            findUnique: async () => ({ responderId: RESPONDER_ID }),
            updateMany: async (args) => {
              if (releasedAt !== null) {
                return { count: 0 };
              }
              if (typeof args.data.status === 'string') {
                assignmentStatus = args.data.status;
              }
              releasedAt = args.data.releasedAt instanceof Date ? args.data.releasedAt : NOW;
              return { count: 1 };
            },
          },
          responder: {
            updateMany: async (args) => {
              const where = args.where as {
                id?: string;
                status?: string;
                assignments?: { none?: { releasedAt?: null } };
              };
              if (
                where.id === RESPONDER_ID &&
                where.status === responderStatus &&
                !hasOtherActiveAssignment
              ) {
                responderStatus = String(args.data.status);
                return { count: 1 };
              }
              return { count: 0 };
            },
          },
          auditLog: {
            create: async (args) => {
              const record = {
                id: 'audit-1',
                actorId: args.data.actorId ?? null,
                actorRole: args.data.actorRole ?? null,
                action: args.data.action,
                entityType: args.data.entityType,
                entityId: args.data.entityId,
                metadata: args.data.metadata ?? null,
                createdAt: NOW,
              };
              auditLogs.push({ id: record.id, action: record.action, entityId: record.entityId });
              return record as ReturnType<EscalationPrismaTx['auditLog']['create']> extends Promise<
                infer R
              >
                ? R
                : never;
            },
          },
          outboxEvent: {
            create: async (args) => {
              const id = args.data.id ?? 'outbox-1';
              outboxEvents.push({ id, eventType: args.data.eventType });
              return {
                id,
                aggregateType: args.data.aggregateType,
                aggregateId: args.data.aggregateId,
                eventType: args.data.eventType,
                payload: args.data.payload,
                attempts: 0,
                leaseOwner: null,
                leaseUntil: null,
                publishedAt: null,
                createdAt: NOW,
              } as ReturnType<EscalationPrismaTx['outboxEvent']['create']> extends Promise<infer R>
                ? R
                : never;
            },
          },
        };
        return fn(tx);
      },
    };

    const repository = new PrismaEscalationRepository(prismaStub);
    const expired = await repository.findExpiredAttempts(NOW, 10);
    expect(expired).toHaveLength(1);
    expect(expired[0]?.attemptCount).toBe(3);
    expect(expired[0]?.unitId).toBe('POL-301');

    const first = await repository.escalateAttemptAtomic({
      attemptId: ATTEMPT_1_ID,
      assignmentId: ASSIGNMENT_ID,
      nextAttemptStatus: 'no_response',
      releaseAssignment: true,
      escalationReason: 'no_response_timeout',
      now: NOW,
      outboxEvent: {
        id: '99999999-9999-4999-8999-999999999999',
        aggregateType: 'dispatch_attempt',
        aggregateId: ATTEMPT_1_ID,
        eventType: ESCALATION_EVENT_TYPE,
        payload: { test: true },
      },
    });
    expect(first).toEqual({
      escalated: true,
      auditLogId: 'audit-1',
      outboxEventId: '99999999-9999-4999-8999-999999999999',
    });
    expect(assignmentStatus).toBe('cancelled');
    expect(responderStatus).toBe('on-duty');
    expect(auditLogs).toHaveLength(1);
    expect(outboxEvents).toHaveLength(1);

    const second = await repository.escalateAttemptAtomic({
      attemptId: ATTEMPT_1_ID,
      assignmentId: ASSIGNMENT_ID,
      nextAttemptStatus: 'no_response',
      releaseAssignment: true,
      escalationReason: 'no_response_timeout',
      now: NOW,
    });
    expect(second).toEqual({ escalated: false, reason: 'assignment_inactive' });
    expect(auditLogs).toHaveLength(1);
    expect(outboxEvents).toHaveLength(1);

    // When another active assignment exists, responder stays 'dispatched'
    attemptStatus = 'ringing';
    assignmentStatus = 'calling';
    releasedAt = null;
    responderStatus = 'dispatched';
    hasOtherActiveAssignment = true;
    await repository.escalateAttemptAtomic({
      attemptId: ATTEMPT_1_ID,
      assignmentId: ASSIGNMENT_ID,
      nextAttemptStatus: 'no_response',
      releaseAssignment: true,
      escalationReason: 'no_response_timeout',
      now: NOW,
    });
    expect(assignmentStatus).toBe('cancelled');
    expect(responderStatus).toBe('dispatched');
  });

  it('scans failed attempts immediately, cancels assignment, preserves errorMessage, and restores responder iff no other active assignment exists', async () => {
    const repository = new InMemoryEscalationRepository();
    const { publisher, events } = createRecordingPublisher();

    repository.seedResponder({ id: RESPONDER_ID, status: 'dispatched', updatedAt: PAST_DEADLINE });
    seedActiveAssignment(repository, { status: 'reserved' });
    repository.seedAttempt({
      id: ATTEMPT_1_ID,
      assignmentId: ASSIGNMENT_ID,
      provider: 'vapi',
      providerCallId: null,
      status: 'failed',
      deadlineAt: FUTURE_DEADLINE,
      errorMessage: 'Vapi HTTP 400; Twilio HTTP 400',
      createdAt: PAST_DEADLINE,
      updatedAt: PAST_DEADLINE,
    });

    const worker = createEscalationWorker({
      config: baseConfig,
      repository,
      publisher,
      logger: createLogger({ service: 'escalation-test', level: 'silent' }),
    });

    const result = await worker.runOnce(NOW);
    expect(result.scanned).toBe(1);
    expect(result.escalated).toBe(1);

    expect(repository.getAttempt(ATTEMPT_1_ID)?.status).toBe('failed');
    expect(repository.getAttempt(ATTEMPT_1_ID)?.errorMessage).toBe(
      'Vapi HTTP 400; Twilio HTTP 400'
    );
    expect(repository.getAssignment(ASSIGNMENT_ID)?.status).toBe('cancelled');
    expect(repository.getAssignment(ASSIGNMENT_ID)?.releasedAt).toEqual(NOW);
    expect(repository.getResponder(RESPONDER_ID)?.status).toBe('on-duty');
    expect(events[0]?.payload.reason).toBe('attempt_failed');
    expect(events[0]?.payload.nextAttemptStatus).toBe('failed');

    // Responder with another active assignment stays 'dispatched' on release
    const repo2 = new InMemoryEscalationRepository();
    repo2.seedResponder({ id: RESPONDER_ID, status: 'dispatched', updatedAt: PAST_DEADLINE });
    seedActiveAssignment(repo2, { id: '44444444-4444-4444-8444-444444444491', status: 'calling' });
    seedActiveAssignment(repo2, {
      id: '44444444-4444-4444-8444-444444444492',
      status: 'acknowledged',
    });
    seedAttempt(repo2, {
      id: '55555555-5555-4555-8555-555555555591',
      assignmentId: '44444444-4444-4444-8444-444444444491',
      status: 'failed',
      deadlineAt: FUTURE_DEADLINE,
    });

    const worker2 = createEscalationWorker({
      config: baseConfig,
      repository: repo2,
      logger: createLogger({ service: 'escalation-test', level: 'silent' }),
    });
    await worker2.runOnce(NOW);
    expect(repo2.getAssignment('44444444-4444-4444-8444-444444444491')?.status).toBe('cancelled');
    expect(repo2.getResponder(RESPONDER_ID)?.status).toBe('dispatched');

    // Off-duty responder is never clobbered back to on-duty
    const repo3 = new InMemoryEscalationRepository();
    repo3.seedResponder({ id: RESPONDER_ID, status: 'off-duty', updatedAt: PAST_DEADLINE });
    seedActiveAssignment(repo3, { status: 'calling' });
    seedAttempt(repo3, { status: 'failed', deadlineAt: FUTURE_DEADLINE });
    const worker3 = createEscalationWorker({
      config: baseConfig,
      repository: repo3,
      logger: createLogger({ service: 'escalation-test', level: 'silent' }),
    });
    await worker3.runOnce(NOW);
    expect(repo3.getResponder(RESPONDER_ID)?.status).toBe('off-duty');
  });

  it('createEscalationConsumer parses DispatchEscalationRequestedEventV1 and logs structured notifications', async () => {
    const logLines: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        logLines.push(chunk.toString());
        callback();
      },
    });
    const logger = createLogger({
      service: 'escalation-consumer-test',
      level: 'info',
      destination,
    });

    const event: DispatchEscalationRequestedEventV1 = {
      eventId: '88888888-8888-4888-8888-888888888889',
      eventType: ESCALATION_EVENT_TYPE,
      schemaVersion: 1,
      occurredAt: NOW.toISOString(),
      correlationId: 'corr-consumer-1',
      jurisdictionId: JURISDICTION_ID,
      payload: {
        incidentId: INCIDENT_ID,
        assignmentId: ASSIGNMENT_ID,
        attemptId: ATTEMPT_1_ID,
        responderId: RESPONDER_ID,
        unitId: 'AMB-101',
        serviceType: 'ambulance',
        previousAttemptStatus: 'failed',
        nextAttemptStatus: 'failed',
        reason: 'attempt_failed',
        attemptCount: 3,
        supervisorAttentionRequired: true,
        assignmentReleased: true,
        deadlineAt: PAST_DEADLINE.toISOString(),
        escalatedAt: NOW.toISOString(),
      },
    };

    const deletedHandles: string[] = [];
    const queue = [
      { MessageId: 'esc-m-1', ReceiptHandle: 'esc-rh-1', Body: JSON.stringify(event) },
    ];
    const fakeSqsClient = {
      async send(command: ReceiveMessageCommand | DeleteMessageCommand) {
        if (command.constructor.name === 'ReceiveMessageCommand') {
          return { Messages: queue.splice(0, queue.length) };
        }
        if (command.constructor.name === 'DeleteMessageCommand') {
          const handle = (command as DeleteMessageCommand).input.ReceiptHandle;
          if (handle !== undefined) {
            deletedHandles.push(handle);
          }
          return {};
        }
        return {};
      },
    } as unknown as SqsConsumerClient;

    const consumer = createEscalationConsumer({
      client: fakeSqsClient,
      queueUrl: 'http://localhost:9324/000000000000/emergency-escalation',
      logger,
      waitTimeSeconds: 0,
    });

    const result = await consumer.pollOnce();
    expect(result.succeeded).toHaveLength(1);
    expect(result.failed).toHaveLength(0);
    expect(deletedHandles).toEqual(['esc-rh-1']);

    const parsedLogs = logLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const notificationLog = parsedLogs.find(
      (entry) => entry['msg'] === 'Supervisor attention required for dispatch escalation'
    );
    expect(notificationLog).toMatchObject({
      incidentId: INCIDENT_ID,
      assignmentId: ASSIGNMENT_ID,
      attemptId: ATTEMPT_1_ID,
      reason: 'attempt_failed',
      supervisorAttentionRequired: true,
      notificationPublished: false,
    });
  });

  it('createEscalationConsumer publishes to notificationPublisher and propagates errors for SQS retry', async () => {
    const event: DispatchEscalationRequestedEventV1 = {
      eventId: '88888888-8888-4888-8888-888888888890',
      eventType: ESCALATION_EVENT_TYPE,
      schemaVersion: 1,
      occurredAt: NOW.toISOString(),
      correlationId: 'corr-consumer-notif-1',
      jurisdictionId: JURISDICTION_ID,
      payload: {
        incidentId: INCIDENT_ID,
        assignmentId: ASSIGNMENT_ID,
        attemptId: ATTEMPT_1_ID,
        responderId: RESPONDER_ID,
        unitId: 'AMB-101',
        serviceType: 'ambulance',
        previousAttemptStatus: 'failed',
        nextAttemptStatus: 'failed',
        reason: 'attempt_failed',
        attemptCount: 3,
        supervisorAttentionRequired: true,
        assignmentReleased: true,
        deadlineAt: PAST_DEADLINE.toISOString(),
        escalatedAt: NOW.toISOString(),
      },
    };

    const publishedNotifications: Array<{
      event: DispatchEscalationRequestedEventV1;
      correlationId?: string;
    }> = [];
    const hookCalls: string[] = [];

    const notificationPublisher: EscalationNotificationPublisher = {
      publishNotification: async (publishedEvent, options) => {
        publishedNotifications.push({
          event: publishedEvent,
          ...(options?.correlationId !== undefined ? { correlationId: options.correlationId } : {}),
        });
        return { messageId: 'notif-msg-1' };
      },
    };

    const makeFakeSqs = (messageId: string, receiptHandle: string) => {
      const deletedHandles: string[] = [];
      const queue = [
        { MessageId: messageId, ReceiptHandle: receiptHandle, Body: JSON.stringify(event) },
      ];
      const client = {
        async send(command: ReceiveMessageCommand | DeleteMessageCommand) {
          if (command.constructor.name === 'ReceiveMessageCommand') {
            return { Messages: queue.splice(0, queue.length) };
          }
          if (command.constructor.name === 'DeleteMessageCommand') {
            const handle = (command as DeleteMessageCommand).input.ReceiptHandle;
            if (handle !== undefined) {
              deletedHandles.push(handle);
            }
            return {};
          }
          return {};
        },
      } as unknown as SqsConsumerClient;
      return { client, deletedHandles };
    };

    const okSqs = makeFakeSqs('esc-notif-1', 'esc-notif-rh-1');
    const consumer = createEscalationConsumer({
      client: okSqs.client,
      queueUrl: 'http://localhost:9324/000000000000/emergency-escalation',
      notificationPublisher,
      onEscalation: (received) => {
        hookCalls.push(received.eventId);
      },
      logger: createLogger({ service: 'escalation-consumer-test', level: 'silent' }),
      waitTimeSeconds: 0,
    });

    const okResult = await consumer.pollOnce();
    expect(okResult.succeeded).toHaveLength(1);
    expect(okResult.failed).toHaveLength(0);
    expect(okSqs.deletedHandles).toEqual(['esc-notif-rh-1']);
    expect(publishedNotifications).toHaveLength(1);
    expect(publishedNotifications[0]?.event.eventId).toBe(event.eventId);
    expect(publishedNotifications[0]?.correlationId).toBe('corr-consumer-notif-1');
    expect(hookCalls).toEqual([event.eventId]);

    // Failure in notificationPublisher must propagate so SQS retries (message not deleted)
    const failingPublisher: EscalationNotificationPublisher = {
      publishNotification: async () => {
        throw new Error('notification queue unavailable');
      },
    };
    const failSqs = makeFakeSqs('esc-notif-2', 'esc-notif-rh-2');
    const failingConsumer = createEscalationConsumer({
      client: failSqs.client,
      queueUrl: 'http://localhost:9324/000000000000/emergency-escalation',
      notificationPublisher: failingPublisher,
      logger: createLogger({ service: 'escalation-consumer-test', level: 'silent' }),
      waitTimeSeconds: 0,
    });

    const failResult = await failingConsumer.pollOnce();
    expect(failResult.succeeded).toHaveLength(0);
    expect(failResult.failed).toHaveLength(1);
    expect(failSqs.deletedHandles).toEqual([]);

    // SqsEscalationNotificationPublisher routes to explicit notification queue URL
    const sentCommands: Parameters<SqsBatchSender['send']>[0][] = [];
    const batchClient: SqsBatchSender = {
      send: async (command) => {
        sentCommands.push(command);
        const id = command.input.Entries?.[0]?.Id ?? '';
        return {
          Successful: [{ Id: id, MessageId: 'sqs-notif-1', MD5OfMessageBody: 'md5' }],
          Failed: [],
          $metadata: {},
        };
      },
    };

    const sqsNotifPublisher = SqsEscalationNotificationPublisher.fromQueueUrl(
      batchClient,
      'http://localhost:9324/000000000000',
      'http://localhost:9324/000000000000/custom-notification-queue'
    );
    const notifResult = await sqsNotifPublisher.publishNotification(event, {
      correlationId: 'corr-notif-sqs-1',
    });
    expect(notifResult.messageId).toBe('sqs-notif-1');
    expect(sentCommands[0]?.input.QueueUrl).toBe(
      'http://localhost:9324/000000000000/custom-notification-queue'
    );
    expect(
      sentCommands[0]?.input.Entries?.[0]?.MessageAttributes?.['x-correlation-id']?.StringValue
    ).toBe('corr-notif-sqs-1');
  });

  it('start and stop manage the periodic worker lifecycle cleanly', async () => {
    const repository = new InMemoryEscalationRepository();
    seedActiveAssignment(repository);
    seedAttempt(repository, { status: 'ringing', deadlineAt: PAST_DEADLINE });

    const worker = createEscalationWorker({
      config: { ...baseConfig, scanIntervalMs: 60_000 },
      repository,
      now: () => NOW,
      logger: createLogger({ service: 'escalation-test', level: 'silent' }),
    });

    expect(worker.isRunning).toBe(false);
    worker.start();
    expect(worker.isRunning).toBe(true);
    await worker.stop();
    expect(worker.isRunning).toBe(false);

    expect(repository.getAttempt(ATTEMPT_1_ID)?.status).toBe('no_response');
  });
});
