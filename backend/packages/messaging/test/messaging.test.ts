import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageBatchCommand,
  type ChangeMessageVisibilityCommandOutput,
  type DeleteMessageCommandOutput,
  type Message,
  type ReceiveMessageCommandOutput,
  type SendMessageBatchCommandOutput,
} from '@aws-sdk/client-sqs';
import {
  DomainError,
  SQS_QUEUE_NAMES,
  parseCorrelationId,
  parseE164Phone,
  parseIdempotencyKey,
  parseIncidentId,
  parseJurisdictionId,
  parseResponderId,
  parseSeqNumber,
  parseUnitId,
  parseUserId,
  parseAssignmentId,
  parseAttemptId,
  type DomainEventV1,
} from '@orbit/contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ELASTICMQ_ENDPOINT,
  InvalidMessagePayloadError,
  SQS_CORRELATION_ID_ATTRIBUTE,
  SQS_MAX_VISIBILITY_TIMEOUT_SECONDS,
  SQS_TRACEPARENT_ATTRIBUTE,
  SqsBatchPublisher,
  SqsLongPollConsumer,
  buildQueueUrlMap,
  computeVisibilityBackoffSeconds,
  createSqsClient,
  type ConsumedMessageContext,
  type ConsumerErrorContext,
  type SqsBatchSender,
  type SqsConsumerClient,
} from '../src/index.js';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_4 = '44444444-4444-4444-8444-444444444444';
const UUID_5 = '55555555-5555-4555-8555-555555555555';
const NOW_ISO = '2026-12-19T01:00:00.000Z';

function makeIncidentCreatedEvent(index = 1): DomainEventV1 {
  return {
    eventId: `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
    schemaVersion: 1,
    occurredAt: NOW_ISO,
    correlationId: parseCorrelationId(`corr-incident-${index}`),
    jurisdictionId: parseJurisdictionId(UUID_2),
    eventType: 'incident.created',
    payload: {
      incidentId: parseIncidentId(UUID_1),
      callId: `call-${index}`,
      callerPhone: '+919876543210',
      callerLocation: { lat: 12.9716, lng: 77.5946, city: 'Bengaluru' },
      transcript: `Emergency report ${index}`,
    },
  };
}

function makeDispatchAttemptEvent(): DomainEventV1 {
  return {
    eventId: UUID_3,
    schemaVersion: 1,
    occurredAt: NOW_ISO,
    correlationId: parseCorrelationId('corr-dispatch-1'),
    jurisdictionId: parseJurisdictionId(UUID_2),
    eventType: 'dispatch.attempt_requested',
    payload: {
      incidentId: parseIncidentId(UUID_1),
      assignmentId: parseAssignmentId(UUID_4),
      attemptId: parseAttemptId(UUID_5),
      responderId: parseResponderId(UUID_4),
      unitId: parseUnitId('AMB-101'),
      serviceType: 'ambulance',
      targetPhone: parseE164Phone('+919876543210'),
      idempotencyKey: parseIdempotencyKey('idem-dispatch-1'),
      deadlineAt: NOW_ISO,
    },
  };
}

function makeLocationUpdatedEvent(): DomainEventV1 {
  return {
    eventId: UUID_4,
    schemaVersion: 1,
    occurredAt: NOW_ISO,
    correlationId: parseCorrelationId('corr-loc-1'),
    jurisdictionId: parseJurisdictionId(UUID_2),
    eventType: 'responder.location_updated',
    payload: {
      responderId: parseResponderId(UUID_4),
      unitId: parseUnitId('POL-07'),
      serviceType: 'police',
      location: { lat: 12.97, lng: 77.59 },
      seq: parseSeqNumber(42),
      observedAt: NOW_ISO,
    },
  };
}

function makeIncidentApprovedEvent(): DomainEventV1 {
  return {
    eventId: UUID_5,
    schemaVersion: 1,
    occurredAt: NOW_ISO,
    correlationId: parseCorrelationId('corr-approve-1'),
    jurisdictionId: parseJurisdictionId(UUID_2),
    eventType: 'incident.approved',
    payload: {
      incidentId: parseIncidentId(UUID_1),
      approvedBy: parseUserId(UUID_3),
      version: 2,
      dispatchServices: ['police', 'ambulance'],
      notes: 'Verified caller',
    },
  };
}

class StubSqsClient implements SqsBatchSender, SqsConsumerClient {
  public readonly sendBatchCalls: SendMessageBatchCommand[] = [];
  public readonly receiveCalls: ReceiveMessageCommand[] = [];
  public readonly deleteCalls: DeleteMessageCommand[] = [];
  public readonly visibilityCalls: ChangeMessageVisibilityCommand[] = [];

  public onSendBatch?: (command: SendMessageBatchCommand) => Promise<SendMessageBatchCommandOutput>;
  public onReceive?: (command: ReceiveMessageCommand) => Promise<ReceiveMessageCommandOutput>;
  public onDelete?: (command: DeleteMessageCommand) => Promise<DeleteMessageCommandOutput>;
  public onChangeVisibility?: (
    command: ChangeMessageVisibilityCommand
  ) => Promise<ChangeMessageVisibilityCommandOutput>;

  public send(
    command: SendMessageBatchCommand,
    options?: { abortSignal?: AbortSignal }
  ): Promise<SendMessageBatchCommandOutput>;
  public send(
    command: ReceiveMessageCommand,
    options?: { abortSignal?: AbortSignal }
  ): Promise<ReceiveMessageCommandOutput>;
  public send(
    command: DeleteMessageCommand,
    options?: { abortSignal?: AbortSignal }
  ): Promise<DeleteMessageCommandOutput>;
  public send(
    command: ChangeMessageVisibilityCommand,
    options?: { abortSignal?: AbortSignal }
  ): Promise<ChangeMessageVisibilityCommandOutput>;
  public async send(
    command:
      | SendMessageBatchCommand
      | ReceiveMessageCommand
      | DeleteMessageCommand
      | ChangeMessageVisibilityCommand
  ): Promise<
    | SendMessageBatchCommandOutput
    | ReceiveMessageCommandOutput
    | DeleteMessageCommandOutput
    | ChangeMessageVisibilityCommandOutput
  > {
    if (command instanceof SendMessageBatchCommand) {
      this.sendBatchCalls.push(command);
      if (this.onSendBatch !== undefined) {
        return this.onSendBatch(command);
      }
      return {
        $metadata: {},
        Successful: (command.input.Entries ?? []).map((entry, idx) => ({
          Id: entry.Id,
          MessageId: `msg-${this.sendBatchCalls.length}-${idx}`,
          MD5OfMessageBody: 'md5',
        })),
        Failed: [],
      };
    }

    if (command instanceof ReceiveMessageCommand) {
      this.receiveCalls.push(command);
      if (this.onReceive !== undefined) {
        return this.onReceive(command);
      }
      return { $metadata: {}, Messages: [] };
    }

    if (command instanceof DeleteMessageCommand) {
      this.deleteCalls.push(command);
      if (this.onDelete !== undefined) {
        return this.onDelete(command);
      }
      return { $metadata: {} };
    }

    if (command instanceof ChangeMessageVisibilityCommand) {
      this.visibilityCalls.push(command);
      if (this.onChangeVisibility !== undefined) {
        return this.onChangeVisibility(command);
      }
      return { $metadata: {} };
    }

    const _exhaustive: never = command;
    throw new Error(`Unexpected SQS command: ${String(_exhaustive)}`);
  }
}

describe('client and queue URL mapping', () => {
  it('builds queue URLs for all 6 work queues plus orbit-dead', () => {
    const map = buildQueueUrlMap('http://localhost:9324/000000000000/');

    expect(Object.keys(map)).toHaveLength(7);
    expect(map[SQS_QUEUE_NAMES.INCIDENT_CREATED]).toBe(
      'http://localhost:9324/000000000000/incident-created'
    );
    expect(map[SQS_QUEUE_NAMES.AI_CLASSIFICATION]).toBe(
      'http://localhost:9324/000000000000/ai-classification'
    );
    expect(map[SQS_QUEUE_NAMES.LOCATION_GEOCODING]).toBe(
      'http://localhost:9324/000000000000/location-geocoding'
    );
    expect(map[SQS_QUEUE_NAMES.EMERGENCY_DISPATCH]).toBe(
      'http://localhost:9324/000000000000/emergency-dispatch'
    );
    expect(map[SQS_QUEUE_NAMES.EMERGENCY_ESCALATION]).toBe(
      'http://localhost:9324/000000000000/emergency-escalation'
    );
    expect(map[SQS_QUEUE_NAMES.NOTIFICATION_SEND]).toBe(
      'http://localhost:9324/000000000000/notification-send'
    );
    expect(map[SQS_QUEUE_NAMES.DEAD_LETTER]).toBe('http://localhost:9324/000000000000/orbit-dead');
  });

  it('rejects invalid baseQueueUrl values', () => {
    expect(() => buildQueueUrlMap('')).toThrow(DomainError);
    expect(() => buildQueueUrlMap('ftp://localhost:9324/000000000000')).toThrow(DomainError);
  });

  it('creates SQSClient for ElasticMQ and for AWS Pod Identity / Task Roles', async () => {
    const localClient = createSqsClient({
      region: 'us-east-1',
      endpoint: DEFAULT_ELASTICMQ_ENDPOINT,
      credentials: {
        accessKeyId: 'local-key',
        secretAccessKey: 'local-secret',
      },
    });
    const resolvedRegion = await localClient.config.region();
    const resolvedEndpoint = await localClient.config.endpoint?.();
    const resolvedCreds = await localClient.config.credentials();
    expect(resolvedRegion).toBe('us-east-1');
    expect(resolvedEndpoint?.hostname).toBe('localhost');
    expect(resolvedEndpoint?.port).toBe(9324);
    expect(resolvedCreds.accessKeyId).toBe('local-key');

    const awsClient = createSqsClient({
      region: 'ap-south-1',
    });
    expect(await awsClient.config.region()).toBe('ap-south-1');
    expect(awsClient.config.endpoint).toBeUndefined();

    // Ensure real SQSClient satisfies publisher and consumer client contracts.
    const publisherCheck: SqsBatchSender = awsClient;
    const consumerCheck: SqsConsumerClient = awsClient;
    expect(publisherCheck).toBe(awsClient);
    expect(consumerCheck).toBe(awsClient);

    localClient.destroy();
    awsClient.destroy();
  });
});

describe('SqsBatchPublisher', () => {
  const queueUrls = buildQueueUrlMap('http://localhost:9324/000000000000');

  it('chunks more than 10 messages into batches of at most 10', async () => {
    const stub = new StubSqsClient();
    const publisher = new SqsBatchPublisher({ client: stub, queueUrls });

    const messages = Array.from({ length: 23 }, (_, idx) => ({
      id: `outbox-${idx + 1}`,
      event: makeIncidentCreatedEvent(idx + 1),
    }));

    const result = await publisher.publishBatch(messages);

    expect(stub.sendBatchCalls).toHaveLength(3);
    expect(stub.sendBatchCalls[0]?.input.Entries).toHaveLength(10);
    expect(stub.sendBatchCalls[1]?.input.Entries).toHaveLength(10);
    expect(stub.sendBatchCalls[2]?.input.Entries).toHaveLength(3);
    expect(stub.sendBatchCalls[0]?.input.QueueUrl).toBe(
      queueUrls[SQS_QUEUE_NAMES.INCIDENT_CREATED]
    );

    expect(result.succeeded).toHaveLength(23);
    expect(result.failed).toHaveLength(0);
    expect(result.succeededIds).toHaveLength(23);
    expect(result.failedIds).toEqual([]);
  });

  it('routes DomainEventV1 via getTargetQueueForEvent and propagates correlation and traceparent attributes', async () => {
    const stub = new StubSqsClient();
    const publisher = new SqsBatchPublisher({ client: stub, queueUrls });

    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const result = await publisher.publishBatch([
      {
        id: 'row-incident',
        event: makeIncidentCreatedEvent(1),
        traceparent,
      },
      {
        id: 'row-dispatch',
        event: makeDispatchAttemptEvent(),
        correlationId: 'override-corr-999',
        traceparent,
      },
      {
        id: 'row-location',
        event: makeLocationUpdatedEvent(),
      },
      {
        id: 'row-approved',
        event: makeIncidentApprovedEvent(),
      },
    ]);

    expect(result.succeededIds).toEqual([
      'row-incident',
      'row-dispatch',
      'row-location',
      'row-approved',
    ]);
    expect(stub.sendBatchCalls).toHaveLength(4);

    const byQueue = new Map(
      stub.sendBatchCalls.map((call) => [call.input.QueueUrl, call.input.Entries ?? []])
    );

    const incidentEntries = byQueue.get(queueUrls[SQS_QUEUE_NAMES.INCIDENT_CREATED]);
    expect(incidentEntries?.[0]?.MessageAttributes).toEqual({
      [SQS_CORRELATION_ID_ATTRIBUTE]: {
        DataType: 'String',
        StringValue: 'corr-incident-1',
      },
      [SQS_TRACEPARENT_ATTRIBUTE]: {
        DataType: 'String',
        StringValue: traceparent,
      },
    });

    const dispatchEntries = byQueue.get(queueUrls[SQS_QUEUE_NAMES.EMERGENCY_DISPATCH]);
    expect(dispatchEntries?.[0]?.MessageAttributes).toEqual({
      [SQS_CORRELATION_ID_ATTRIBUTE]: {
        DataType: 'String',
        StringValue: 'override-corr-999',
      },
      [SQS_TRACEPARENT_ATTRIBUTE]: {
        DataType: 'String',
        StringValue: traceparent,
      },
    });

    const locationEntries = byQueue.get(queueUrls[SQS_QUEUE_NAMES.LOCATION_GEOCODING]);
    expect(locationEntries?.[0]?.MessageAttributes).toEqual({
      [SQS_CORRELATION_ID_ATTRIBUTE]: {
        DataType: 'String',
        StringValue: 'corr-loc-1',
      },
    });

    const notificationEntries = byQueue.get(queueUrls[SQS_QUEUE_NAMES.NOTIFICATION_SEND]);
    expect(notificationEntries).toHaveLength(1);
  });

  it('returns per-entry succeeded and failed IDs across partial SQS failures and chunk errors', async () => {
    const stub = new StubSqsClient();
    let callIndex = 0;
    stub.onSendBatch = async (command) => {
      callIndex += 1;
      const entries = command.input.Entries ?? [];
      if (callIndex === 1) {
        const successful = entries
          .filter((_, idx) => idx % 2 === 0)
          .map((entry, idx) => ({
            Id: entry.Id,
            MessageId: `ok-${idx}`,
            MD5OfMessageBody: 'md5',
          }));
        const failed = entries
          .filter((_, idx) => idx % 2 === 1)
          .map((entry) => ({
            Id: entry.Id,
            Code: 'InternalError',
            Message: 'Transient SQS error',
            SenderFault: false,
          }));
        return { $metadata: {}, Successful: successful, Failed: failed };
      }

      throw new Error('Network timeout');
    };

    const publisher = new SqsBatchPublisher({ client: stub, queueUrls });
    const messages = Array.from({ length: 12 }, (_, idx) => ({
      id: `row-${idx + 1}`,
      event: makeIncidentCreatedEvent(idx + 1),
    }));

    const result = await publisher.publishBatch(messages);

    expect(result.succeededIds).toEqual(['row-1', 'row-3', 'row-5', 'row-7', 'row-9']);
    expect(result.failedIds).toEqual([
      'row-2',
      'row-4',
      'row-6',
      'row-8',
      'row-10',
      'row-11',
      'row-12',
    ]);
    expect(result.failed[5]?.message).toBe('Network timeout');
  });

  it('records schema-invalid events as failed entries and rejects duplicate entry IDs', async () => {
    const stub = new StubSqsClient();
    const publisher = new SqsBatchPublisher({ client: stub, queueUrls });

    const invalidEvent = {
      ...makeIncidentCreatedEvent(1),
      eventId: 'not-a-uuid',
    };

    const result = await publisher.publishBatch([
      { id: 'bad-row', event: invalidEvent },
      { id: 'good-row', event: makeIncidentCreatedEvent(2) },
    ]);

    expect(result.succeededIds).toEqual(['good-row']);
    expect(result.failedIds).toEqual(['bad-row']);
    expect(result.failed[0]?.code).toBe('INVALID_DOMAIN_EVENT');
    expect(result.failed[0]?.senderFault).toBe(true);

    await expect(
      publisher.publishBatch([
        { id: 'dup-id', event: makeIncidentCreatedEvent(1) },
        { id: 'dup-id', event: makeIncidentCreatedEvent(2) },
      ])
    ).rejects.toThrow(DomainError);
  });
});

describe('computeVisibilityBackoffSeconds', () => {
  it('applies exponential growth and stays within SQS visibility timeout bounds', () => {
    const min1 = computeVisibilityBackoffSeconds({
      receiveCount: 1,
      baseDelaySeconds: 5,
      maxDelaySeconds: 900,
      jitterRatio: 0.5,
      random: () => 0,
    });
    const max1 = computeVisibilityBackoffSeconds({
      receiveCount: 1,
      baseDelaySeconds: 5,
      maxDelaySeconds: 900,
      jitterRatio: 0.5,
      random: () => 1,
    });
    expect(min1).toBe(3);
    expect(max1).toBe(5);

    const max2 = computeVisibilityBackoffSeconds({
      receiveCount: 2,
      baseDelaySeconds: 5,
      maxDelaySeconds: 900,
      jitterRatio: 0.5,
      random: () => 1,
    });
    const max3 = computeVisibilityBackoffSeconds({
      receiveCount: 3,
      baseDelaySeconds: 5,
      maxDelaySeconds: 900,
      jitterRatio: 0.5,
      random: () => 1,
    });
    expect(max2).toBe(10);
    expect(max3).toBe(20);

    const cappedAtConfiguredMax = computeVisibilityBackoffSeconds({
      receiveCount: 20,
      baseDelaySeconds: 5,
      maxDelaySeconds: 300,
      jitterRatio: 0.5,
      random: () => 1,
    });
    expect(cappedAtConfiguredMax).toBe(300);

    const cappedAtSqsLimit = computeVisibilityBackoffSeconds({
      receiveCount: 50,
      baseDelaySeconds: 10,
      maxDelaySeconds: 100_000,
      jitterRatio: 0.5,
      random: () => 1,
    });
    expect(cappedAtSqsLimit).toBe(SQS_MAX_VISIBILITY_TIMEOUT_SECONDS);
  });
});

describe('SqsLongPollConsumer', () => {
  const queueUrl = 'http://localhost:9324/000000000000/incident-created';

  it('long-polls with WaitTimeSeconds=20 and bounded MaxNumberOfMessages <= 10, deleting on success', async () => {
    const stub = new StubSqsClient();
    const event = makeIncidentCreatedEvent(1);
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

    stub.onReceive = async () => ({
      $metadata: {},
      Messages: [
        {
          MessageId: 'sqs-msg-1',
          ReceiptHandle: 'receipt-1',
          Body: JSON.stringify(event),
          Attributes: { ApproximateReceiveCount: '1' },
          MessageAttributes: {
            [SQS_CORRELATION_ID_ATTRIBUTE]: { DataType: 'String', StringValue: 'corr-from-attr' },
            [SQS_TRACEPARENT_ATTRIBUTE]: { DataType: 'String', StringValue: traceparent },
          },
        },
      ],
    });

    const receivedContexts: ConsumedMessageContext[] = [];
    const consumer = new SqsLongPollConsumer({
      client: stub,
      queueUrl,
      maxNumberOfMessages: 25,
      handler: (ctx) => {
        receivedContexts.push(ctx);
      },
    });

    const result = await consumer.pollOnce();

    expect(stub.receiveCalls).toHaveLength(1);
    expect(stub.receiveCalls[0]?.input.WaitTimeSeconds).toBe(20);
    expect(stub.receiveCalls[0]?.input.MaxNumberOfMessages).toBe(10);
    expect(stub.receiveCalls[0]?.input.MessageAttributeNames).toEqual(['All']);
    expect(stub.receiveCalls[0]?.input.MessageSystemAttributeNames).toEqual([
      'ApproximateReceiveCount',
    ]);

    expect(receivedContexts).toHaveLength(1);
    expect(receivedContexts[0]?.event).toEqual(event);
    expect(receivedContexts[0]?.correlationId).toBe('corr-from-attr');
    expect(receivedContexts[0]?.traceparent).toBe(traceparent);

    expect(stub.deleteCalls).toHaveLength(1);
    expect(stub.deleteCalls[0]?.input).toEqual({
      QueueUrl: queueUrl,
      ReceiptHandle: 'receipt-1',
    });
    expect(stub.visibilityCalls).toHaveLength(0);
    expect(result.succeeded).toHaveLength(1);
    expect(result.failed).toHaveLength(0);
  });

  it('applies exponential visibility backoff on handler failure and does not delete the message', async () => {
    const stub = new StubSqsClient();
    const event = makeIncidentCreatedEvent(2);
    const errors: Array<{ error: unknown; ctx: ConsumerErrorContext }> = [];

    stub.onReceive = async () => ({
      $metadata: {},
      Messages: [
        {
          MessageId: 'sqs-msg-fail',
          ReceiptHandle: 'receipt-fail',
          Body: JSON.stringify(event),
          Attributes: { ApproximateReceiveCount: '3' },
        },
      ],
    });

    const consumer = new SqsLongPollConsumer({
      client: stub,
      queueUrl,
      backoff: {
        baseDelaySeconds: 5,
        maxDelaySeconds: 900,
        jitterRatio: 0.5,
        random: () => 0.5,
      },
      handler: () => {
        throw new Error('Downstream database unavailable');
      },
      onError: (error, ctx) => {
        errors.push({ error, ctx });
      },
    });

    const result = await consumer.pollOnce();

    expect(stub.deleteCalls).toHaveLength(0);
    expect(stub.visibilityCalls).toHaveLength(1);
    // receiveCount=3 => base 5 * 2^(3-1) = 20; factor = 0.5 + 0.5*0.5 = 0.75 => 15s
    expect(stub.visibilityCalls[0]?.input).toEqual({
      QueueUrl: queueUrl,
      ReceiptHandle: 'receipt-fail',
      VisibilityTimeout: 15,
    });

    expect(result.succeeded).toHaveLength(0);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.reason).toBe('handler_error');
    expect(result.failed[0]?.visibilityTimeoutSeconds).toBe(15);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.ctx.reason).toBe('handler_error');
  });

  it('surfaces invalid JSON and DomainEventV1 schema failures without swallowing or deleting them', async () => {
    const stub = new StubSqsClient();
    const validEvent = makeIncidentCreatedEvent(3);
    const capturedErrors: Array<{ error: unknown; ctx: ConsumerErrorContext }> = [];
    const handledEvents: DomainEventV1[] = [];

    const messages: Message[] = [
      {
        MessageId: 'bad-json',
        ReceiptHandle: 'rh-bad-json',
        Body: '{not-valid-json',
        Attributes: { ApproximateReceiveCount: '1' },
      },
      {
        MessageId: 'bad-schema',
        ReceiptHandle: 'rh-bad-schema',
        Body: JSON.stringify({ eventType: 'incident.created', schemaVersion: 99 }),
        Attributes: { ApproximateReceiveCount: '2' },
      },
      {
        MessageId: 'good-msg',
        ReceiptHandle: 'rh-good',
        Body: JSON.stringify(validEvent),
        Attributes: { ApproximateReceiveCount: '1' },
      },
    ];

    stub.onReceive = async () => ({
      $metadata: {},
      Messages: messages,
    });

    const consumer = new SqsLongPollConsumer({
      client: stub,
      queueUrl,
      backoff: {
        baseDelaySeconds: 10,
        maxDelaySeconds: 120,
        jitterRatio: 0,
      },
      handler: (ctx) => {
        handledEvents.push(ctx.event);
      },
      onError: (error, ctx) => {
        capturedErrors.push({ error, ctx });
      },
    });

    const result = await consumer.pollOnce();

    expect(handledEvents).toEqual([validEvent]);
    expect(stub.deleteCalls).toHaveLength(1);
    expect(stub.deleteCalls[0]?.input.ReceiptHandle).toBe('rh-good');

    expect(stub.visibilityCalls).toHaveLength(2);
    expect(stub.visibilityCalls[0]?.input).toEqual({
      QueueUrl: queueUrl,
      ReceiptHandle: 'rh-bad-json',
      VisibilityTimeout: 10,
    });
    expect(stub.visibilityCalls[1]?.input).toEqual({
      QueueUrl: queueUrl,
      ReceiptHandle: 'rh-bad-schema',
      VisibilityTimeout: 20,
    });

    expect(result.receivedCount).toBe(3);
    expect(result.succeeded).toHaveLength(1);
    expect(result.failed).toHaveLength(2);
    expect(result.failed[0]?.reason).toBe('invalid_payload');
    expect(result.failed[0]?.error).toBeInstanceOf(InvalidMessagePayloadError);
    expect(result.failed[1]?.reason).toBe('invalid_payload');
    expect(result.failed[1]?.error).toBeInstanceOf(InvalidMessagePayloadError);

    expect(capturedErrors).toHaveLength(2);
    expect(capturedErrors.every((entry) => entry.error instanceof InvalidMessagePayloadError)).toBe(
      true
    );
  });

  it('starts idempotently and stops cleanly when stop() is called', async () => {
    const stub = new StubSqsClient();
    const handler = vi.fn();

    let pollCount = 0;
    const consumer = new SqsLongPollConsumer({
      client: stub,
      queueUrl,
      waitTimeSeconds: 0,
      handler,
    });

    stub.onReceive = async () => {
      pollCount += 1;
      if (pollCount >= 2) {
        void consumer.stop();
      }
      return { $metadata: {}, Messages: [] };
    };

    const p1 = consumer.start();
    const p2 = consumer.start();
    expect(p1).toBe(p2);
    expect(consumer.isRunning).toBe(true);

    await p1;

    expect(consumer.isRunning).toBe(false);
    expect(pollCount).toBeGreaterThanOrEqual(2);
  });
});
