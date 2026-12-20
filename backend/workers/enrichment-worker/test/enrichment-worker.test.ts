import { IncidentEnrichedEventV1Schema, type DomainEventV1 } from '@orbit/contracts';
import type { SqsConsumerClient } from '@orbit/messaging';
import { createLogger } from '@orbit/observability';
import { hashGeoQuery, geoCacheKey } from '@orbit/redis';
import { describe, expect, it, vi } from 'vitest';
import { createEnrichmentWorker } from '../src/app.js';
import { loadEnrichmentWorkerConfig } from '../src/config/index.js';
import {
  InMemoryEnrichmentRepository,
  PrismaEnrichmentRepository,
  type EnrichmentTransactionClient,
} from '../src/models/enrichment-repository.js';
import { AiClassifier, type FetchFn } from '../src/services/ai-classifier.js';
import { GeocoderService, type GeocodeCacheClient } from '../src/services/geocoder.js';
import { CircuitBreaker, CircuitBreakerOpenError } from '../src/utils/circuit-breaker.js';

const INCIDENT_ID = '11111111-1111-4111-8111-111111111111';
const JURISDICTION_ID = '22222222-2222-4222-8222-222222222222';
const EVENT_ID = '33333333-3333-4333-8333-333333333333';
const CORRELATION_ID = 'corr-enrich-001';
const QUEUE_URL = 'http://localhost:9324/000000000000/incident-created';

const silentLogger = createLogger({ service: 'enrichment-worker-test', level: 'silent' });

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeIncidentCreatedEvent(
  overrides: Partial<Extract<DomainEventV1, { eventType: 'incident.created' }>['payload']> = {}
): Extract<DomainEventV1, { eventType: 'incident.created' }> {
  return {
    eventId: EVENT_ID,
    schemaVersion: 1,
    occurredAt: '2026-12-20T00:00:00.000Z',
    correlationId: CORRELATION_ID,
    jurisdictionId: JURISDICTION_ID,
    eventType: 'incident.created',
    payload: {
      incidentId: INCIDENT_ID,
      callId: 'call-123',
      callerPhone: '+15551234567',
      callerLocation: { lat: 28.6139, lng: 77.209 },
      transcript: 'There is heavy smoke and flames coming from the second floor apartment.',
      ...overrides,
    },
  };
}

function createFakeRedisCache(): {
  cache: GeocodeCacheClient;
  store: Map<string, string>;
} {
  const store = new Map<string, string>();
  const cache: GeocodeCacheClient = {
    async get(key: string): Promise<string | null> {
      return store.get(key) ?? null;
    },
    async setex(key: string, _seconds: number, value: string): Promise<'OK'> {
      store.set(key, value);
      return 'OK';
    },
  };
  return { cache, store };
}

interface FakeSqsMessage {
  readonly MessageId: string;
  readonly ReceiptHandle: string;
  readonly Body: string;
  readonly Attributes?: Record<string, string>;
}

function createFakeSqsClient(messages: FakeSqsMessage[]): {
  client: SqsConsumerClient;
  deletedReceipts: string[];
  visibilityChanges: Array<{ receiptHandle: string; visibilityTimeout: number }>;
} {
  const deletedReceipts: string[] = [];
  const visibilityChanges: Array<{ receiptHandle: string; visibilityTimeout: number }> = [];

  const client: SqsConsumerClient = {
    async send(command: {
      constructor: { name: string };
      input: { ReceiptHandle?: string; VisibilityTimeout?: number };
    }): Promise<never> {
      const commandName = command.constructor.name;
      if (commandName === 'ReceiveMessageCommand') {
        return { Messages: messages } as never;
      }
      if (commandName === 'DeleteMessageCommand') {
        deletedReceipts.push(command.input.ReceiptHandle ?? '');
        return {} as never;
      }
      if (commandName === 'ChangeMessageVisibilityCommand') {
        visibilityChanges.push({
          receiptHandle: command.input.ReceiptHandle ?? '',
          visibilityTimeout: command.input.VisibilityTimeout ?? 0,
        });
        return {} as never;
      }
      throw new Error(`Unexpected SQS command: ${commandName}`);
    },
  };

  return { client, deletedReceipts, visibilityChanges };
}

describe('loadEnrichmentWorkerConfig', () => {
  it('applies documented defaults and normalizes empty strings to undefined', () => {
    const config = loadEnrichmentWorkerConfig({
      GEMINI_API_KEY: '   ',
      GROQ_API_KEY: '',
      GOOGLE_MAPS_API_KEY: 'maps-key',
    });

    expect(config.geminiApiKey).toBeUndefined();
    expect(config.geminiModel).toBe('gemini-2.0-flash');
    expect(config.groqApiKey).toBeUndefined();
    expect(config.groqModel).toBe('llama-3.3-70b-versatile');
    expect(config.googleMapsApiKey).toBe('maps-key');
    expect(config.sqsRegion).toBe('us-east-1');
    expect(config.nodeEnv).toBe('development');
  });

  it('rejects non-HTTP SQS endpoints', () => {
    expect(() =>
      loadEnrichmentWorkerConfig({
        SQS_ENDPOINT: 'ftp://invalid.local',
      })
    ).toThrow();
  });
});

describe('CircuitBreaker', () => {
  it('transitions closed -> open -> half_open -> closed and reopens on failed probe', async () => {
    let nowMs = 1_000;
    const states: string[] = [];
    const breaker = new CircuitBreaker({
      name: 'gemini',
      failureThreshold: 2,
      resetTimeoutMs: 5_000,
      now: () => nowMs,
      onStateChange: (state) => states.push(state),
    });

    await expect(breaker.execute(() => Promise.reject(new Error('fail-1')))).rejects.toThrow(
      'fail-1'
    );
    expect(breaker.getState()).toBe('closed');

    await expect(breaker.execute(() => Promise.reject(new Error('fail-2')))).rejects.toThrow(
      'fail-2'
    );
    expect(breaker.getState()).toBe('open');

    await expect(breaker.execute(() => Promise.resolve('nope'))).rejects.toBeInstanceOf(
      CircuitBreakerOpenError
    );

    nowMs += 5_000;
    expect(breaker.getState()).toBe('half_open');

    await expect(breaker.execute(() => Promise.reject(new Error('probe-fail')))).rejects.toThrow(
      'probe-fail'
    );
    expect(breaker.getState()).toBe('open');

    nowMs += 5_000;
    await expect(breaker.execute(() => Promise.resolve('recovered'))).resolves.toBe('recovered');
    expect(breaker.getState()).toBe('closed');
    expect(states).toEqual(['closed', 'open', 'half_open', 'open', 'half_open', 'closed']);
  });
});

describe('AiClassifier', () => {
  it('parses markdown-fenced JSON from Gemini and normalizes dispatch recommendations', async () => {
    const fetchMock = vi.fn<FetchFn>().mockResolvedValueOnce(
      jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: [
                    '```json',
                    JSON.stringify({
                      classification: 'FIRE',
                      severity: 'Critical',
                      summary: 'Apartment structure fire with heavy smoke.',
                      recommendedDispatch: ['fire', 'invalid_service', 'FIRE'],
                      estimatedResponseNeeded: 'immediate',
                      notes: 'Evacuate floor 2',
                    }),
                    '```',
                  ].join('\n'),
                },
              ],
            },
          },
        ],
      })
    );

    const classifier = new AiClassifier({
      geminiApiKey: 'gemini-key',
      geminiModel: 'gemini-2.0-flash',
      groqApiKey: 'groq-key',
      fetchFn: fetchMock,
      logger: silentLogger,
    });

    const result = await classifier.classify({
      transcript: 'Heavy smoke on second floor',
      location: { lat: 28.6139, lng: 77.209, address: 'Connaught Place, New Delhi' },
    });

    expect(result).toEqual({
      aiStatus: 'completed',
      provider: 'gemini',
      aiClassification: 'fire',
      aiSeverity: 'critical',
      aiSummary: 'Apartment structure fire with heavy smoke.',
      aiRecommendedDispatch: ['fire'],
      estimatedResponseNeeded: 'immediate',
      aiNotes: 'Evacuate floor 2',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      '/models/gemini-2.0-flash:generateContent'
    );
  });

  it('falls back to Groq when Gemini fails', async () => {
    const fetchMock = vi
      .fn<FetchFn>()
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  classification: 'ambulance',
                  severity: 'high',
                  summary: 'Caller reports chest pain and shortness of breath.',
                  recommendedDispatch: ['ambulance'],
                  estimatedResponseNeeded: 'immediate',
                }),
              },
            },
          ],
        })
      );

    const classifier = new AiClassifier({
      geminiApiKey: 'gemini-key',
      groqApiKey: 'groq-key',
      groqModel: 'llama-3.3-70b-versatile',
      fetchFn: fetchMock,
      logger: silentLogger,
    });

    const result = await classifier.classify({
      transcript: 'My father has severe chest pain and cannot breathe.',
      location: null,
    });

    expect(result).toEqual({
      aiStatus: 'completed',
      provider: 'groq',
      aiClassification: 'ambulance',
      aiSeverity: 'high',
      aiSummary: 'Caller reports chest pain and shortness of breath.',
      aiRecommendedDispatch: ['ambulance'],
      estimatedResponseNeeded: 'immediate',
      aiNotes: '',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      'https://api.groq.com/openai/v1/chat/completions'
    );
  });

  it('returns manual_review_required when both providers fail and skips open breakers', async () => {
    const geminiBreaker = new CircuitBreaker({ name: 'gemini', failureThreshold: 1 });
    const groqBreaker = new CircuitBreaker({ name: 'groq', failureThreshold: 1 });

    const fetchMock = vi
      .fn<FetchFn>()
      .mockResolvedValueOnce(new Response('gemini down', { status: 503 }))
      .mockResolvedValueOnce(new Response('groq down', { status: 502 }));

    const classifier = new AiClassifier({
      geminiApiKey: 'gemini-key',
      groqApiKey: 'groq-key',
      geminiBreaker,
      groqBreaker,
      fetchFn: fetchMock,
      logger: silentLogger,
    });

    const first = await classifier.classify({
      transcript: 'Two-car crash with injuries.',
      location: null,
    });

    expect(first.aiStatus).toBe('manual_review_required');
    expect(first.aiClassification).toBeNull();
    expect(first.aiRecommendedDispatch).toEqual([]);
    if (first.aiStatus === 'manual_review_required') {
      expect(first.failureReason).toContain('gemini:');
      expect(first.failureReason).toContain('groq:');
    }
    expect(geminiBreaker.getState()).toBe('open');
    expect(groqBreaker.getState()).toBe('open');

    const second = await classifier.classify({
      transcript: 'Two-car crash with injuries.',
      location: null,
    });

    expect(second.aiStatus).toBe('manual_review_required');
    if (second.aiStatus === 'manual_review_required') {
      expect(second.failureReason).toContain('circuit breaker open');
    }
    // Both breakers are open so no additional HTTP calls are issued.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns manual_review_required when no provider API keys are configured', async () => {
    const fetchMock = vi.fn<FetchFn>();
    const classifier = new AiClassifier({
      fetchFn: fetchMock,
      logger: silentLogger,
    });

    const result = await classifier.classify({
      transcript: 'Break-in in progress.',
      location: null,
    });

    expect(result.aiStatus).toBe('manual_review_required');
    expect(result.aiClassification).toBeNull();
    expect(result.aiRecommendedDispatch).toEqual([]);
    if (result.aiStatus === 'manual_review_required') {
      expect(result.failureReason).toBe('gemini: not configured; groq: not configured');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns manual_review_required without calling providers when transcript is empty', async () => {
    const fetchMock = vi.fn<FetchFn>();
    const classifier = new AiClassifier({
      geminiApiKey: 'gemini-key',
      fetchFn: fetchMock,
      logger: silentLogger,
    });

    const result = await classifier.classify({ transcript: '   ', location: null });

    expect(result.aiStatus).toBe('manual_review_required');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('GeocoderService', () => {
  it('caches Google Maps geocoding responses under orbit:cache:geo:{hash}', async () => {
    const { cache, store } = createFakeRedisCache();
    const fetchMock = vi.fn<FetchFn>().mockResolvedValueOnce(
      jsonResponse({
        status: 'OK',
        results: [
          {
            formatted_address: 'Connaught Place, New Delhi, Delhi 110001, India',
            geometry: { location: { lat: 28.6315, lng: 77.2167 } },
          },
        ],
      })
    );

    const geocoder = new GeocoderService({
      apiKey: 'maps-key',
      cache,
      fetchFn: fetchMock,
      logger: silentLogger,
    });

    const first = await geocoder.geocodeAddress('Connaught Place, New Delhi');
    const second = await geocoder.geocodeAddress('  connaught   place, new delhi ');

    expect(first).toEqual({
      lat: 28.6315,
      lng: 77.2167,
      address: 'Connaught Place, New Delhi, Delhi 110001, India',
    });
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const expectedKey = geoCacheKey(hashGeoQuery('addr:Connaught Place, New Delhi'));
    expect(expectedKey.startsWith('orbit:cache:geo:')).toBe(true);
    expect(store.has(expectedKey)).toBe(true);
  });

  it('returns null on ZERO_RESULTS without tripping the circuit breaker', async () => {
    const breaker = new CircuitBreaker({ name: 'google_maps_geocoding', failureThreshold: 1 });
    const fetchMock = vi.fn<FetchFn>().mockResolvedValueOnce(
      jsonResponse({
        status: 'ZERO_RESULTS',
        results: [],
      })
    );

    const geocoder = new GeocoderService({
      apiKey: 'maps-key',
      breaker,
      fetchFn: fetchMock,
      logger: silentLogger,
    });

    await expect(geocoder.geocodeAddress('Nonexistent Nowhere 99999')).resolves.toBeNull();
    expect(breaker.getState()).toBe('closed');
  });

  it('trips the circuit breaker on provider failure and returns null gracefully', async () => {
    const breaker = new CircuitBreaker({ name: 'google_maps_geocoding', failureThreshold: 1 });
    const fetchMock = vi
      .fn<FetchFn>()
      .mockResolvedValueOnce(jsonResponse({ status: 'OVER_QUERY_LIMIT' }));

    const geocoder = new GeocoderService({
      apiKey: 'maps-key',
      breaker,
      fetchFn: fetchMock,
      logger: silentLogger,
    });

    await expect(geocoder.reverseGeocode(28.6139, 77.209)).resolves.toBeNull();
    expect(breaker.getState()).toBe('open');
    await expect(geocoder.reverseGeocode(28.6139, 77.209)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('PrismaEnrichmentRepository', () => {
  it('updates incident, writes PostGIS caller_point, and inserts validated outbox event atomically', async () => {
    const executedSql: string[] = [];
    const createdOutbox: Array<{
      id?: string;
      aggregateType: string;
      aggregateId: string;
      eventType: string;
      payload: unknown;
    }> = [];
    const updatedArgs: unknown[] = [];

    const tx: EnrichmentTransactionClient = {
      incident: {
        async findUnique() {
          return {
            id: INCIDENT_ID,
            jurisdictionId: JURISDICTION_ID,
            status: 'new',
            aiStatus: 'pending',
            version: 1,
          };
        },
        async updateMany(args) {
          updatedArgs.push(args);
          return { count: 1 };
        },
      },
      outboxEvent: {
        async create(args) {
          createdOutbox.push({
            ...(args.data.id !== undefined ? { id: args.data.id } : {}),
            aggregateType: args.data.aggregateType,
            aggregateId: args.data.aggregateId,
            eventType: args.data.eventType,
            payload: args.data.payload,
          });
          return {
            id: args.data.id ?? EVENT_ID,
            aggregateType: args.data.aggregateType,
            aggregateId: args.data.aggregateId,
            eventType: args.data.eventType,
            payload: args.data.payload,
            attempts: 0,
            leaseOwner: null,
            leaseUntil: null,
            publishedAt: null,
            createdAt: new Date('2026-12-20T00:00:00.000Z'),
          } as never;
        },
      },
      async $executeRaw(query) {
        executedSql.push(query.sql);
        return 1;
      },
    };

    const repository = new PrismaEnrichmentRepository({
      async $transaction(fn) {
        return fn(tx);
      },
    });

    const result = await repository.updateIncidentEnrichmentAtomic({
      incidentId: INCIDENT_ID,
      jurisdictionId: JURISDICTION_ID,
      correlationId: CORRELATION_ID,
      aiStatus: 'completed',
      aiClassification: 'fire',
      aiSeverity: 'critical',
      aiSummary: 'Second floor apartment fire.',
      aiRecommendedDispatch: ['fire'],
      aiNotes: 'Dispatch ladder truck',
      callerLocation: { lat: 28.6139, lng: 77.209, address: 'India Gate, New Delhi' },
    });

    expect(result.updated).toBe(true);
    expect(result.incidentStatus).toBe('ai_analyzed');
    expect(updatedArgs).toHaveLength(1);
    expect(updatedArgs[0]).toMatchObject({
      where: {
        id: INCIDENT_ID,
        status: { in: ['new', 'ai_analyzed'] },
        version: 1,
      },
      data: {
        status: 'ai_analyzed',
        version: { increment: 1 },
      },
    });
    expect(executedSql).toHaveLength(1);
    expect(executedSql[0]).toContain('caller_point');
    expect(executedSql[0]).toContain('ST_MakePoint');
    expect(createdOutbox).toHaveLength(1);
    expect(createdOutbox[0]?.eventType).toBe('incident.enriched');
    expect(() => IncidentEnrichedEventV1Schema.parse(createdOutbox[0]?.payload)).not.toThrow();
  });

  it('skips cleanly without overwriting or emitting outbox event on concurrent status/version change', async () => {
    let executedRawCalls = 0;
    let outboxCalls = 0;
    const liveRow = {
      id: INCIDENT_ID,
      jurisdictionId: JURISDICTION_ID,
      status: 'new',
      aiStatus: 'pending',
      version: 1,
    };

    const tx: EnrichmentTransactionClient = {
      incident: {
        async findUnique() {
          // Snapshot returned to worker before concurrent dispatcher update.
          return { ...liveRow };
        },
        async updateMany(args) {
          // Simulate dispatcher approving incident concurrently (status='approved', version=2).
          liveRow.status = 'approved';
          liveRow.version = 2;

          const where = args.where;
          const allowedStatuses =
            where?.status && typeof where.status === 'object' && 'in' in where.status
              ? (where.status.in ?? [])
              : [];
          const matches =
            where?.id === liveRow.id &&
            where?.version === liveRow.version &&
            allowedStatuses.includes(liveRow.status);
          return { count: matches ? 1 : 0 };
        },
      },
      outboxEvent: {
        async create() {
          outboxCalls += 1;
          throw new Error('Should not insert outbox event when updateMany matches 0 rows');
        },
      },
      async $executeRaw() {
        executedRawCalls += 1;
        return 1;
      },
    };

    const repository = new PrismaEnrichmentRepository({
      async $transaction(fn) {
        return fn(tx);
      },
    });

    const result = await repository.updateIncidentEnrichmentAtomic({
      incidentId: INCIDENT_ID,
      jurisdictionId: JURISDICTION_ID,
      correlationId: CORRELATION_ID,
      aiStatus: 'completed',
      aiClassification: 'fire',
      aiSeverity: 'critical',
      aiSummary: 'Stale enrichment result.',
      aiRecommendedDispatch: ['fire'],
      aiNotes: 'Should not overwrite dispatcher decision',
      callerLocation: { lat: 28.6139, lng: 77.209, address: 'India Gate, New Delhi' },
    });

    expect(result).toEqual({
      updated: false,
      incidentStatus: 'new',
      outboxEventId: null,
      event: null,
    });
    expect(liveRow.status).toBe('approved');
    expect(liveRow.version).toBe(2);
    expect(executedRawCalls).toBe(0);
    expect(outboxCalls).toBe(0);

    // Also verify already-approved incidents are skipped before mutating in-memory state.
    const inMemory = new InMemoryEnrichmentRepository();
    inMemory.seedIncident({
      id: INCIDENT_ID,
      jurisdictionId: JURISDICTION_ID,
      status: 'approved',
      aiStatus: 'pending',
      version: 2,
    });
    const skipped = await inMemory.updateIncidentEnrichmentAtomic({
      incidentId: INCIDENT_ID,
      jurisdictionId: JURISDICTION_ID,
      correlationId: CORRELATION_ID,
      aiStatus: 'completed',
      aiClassification: 'fire',
      aiSeverity: 'high',
      aiSummary: 'Late AI result',
      aiRecommendedDispatch: ['fire'],
      aiNotes: null,
      callerLocation: null,
    });
    expect(skipped.updated).toBe(false);
    expect(skipped.incidentStatus).toBe('approved');
    expect(inMemory.getIncident(INCIDENT_ID)?.version).toBe(2);
    expect(inMemory.getOutboxEvents()).toEqual([]);
  });
});

describe('createEnrichmentWorker end-to-end SQS consumer', () => {
  it('enriches incident.created with reverse geocoding + Gemini, emits outbox event, and deletes message', async () => {
    const repository = new InMemoryEnrichmentRepository();
    repository.seedIncident({ id: INCIDENT_ID, jurisdictionId: JURISDICTION_ID });

    const { cache } = createFakeRedisCache();
    const fetchMock = vi.fn<FetchFn>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('maps.googleapis.com')) {
        return jsonResponse({
          status: 'OK',
          results: [
            {
              formatted_address: 'Kartavya Path, New Delhi, India',
              geometry: { location: { lat: 28.6139, lng: 77.209 } },
            },
          ],
        });
      }
      return jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    classification: 'fire',
                    severity: 'critical',
                    summary: 'Active apartment fire reported.',
                    recommendedDispatch: ['fire', 'ambulance'],
                    estimatedResponseNeeded: 'immediate',
                    notes: 'Smoke visible from street',
                  }),
                },
              ],
            },
          },
        ],
      });
    });

    const event = makeIncidentCreatedEvent();
    const {
      client: sqsClient,
      deletedReceipts,
      visibilityChanges,
    } = createFakeSqsClient([
      {
        MessageId: 'sqs-msg-1',
        ReceiptHandle: 'receipt-1',
        Body: JSON.stringify(event),
        Attributes: { ApproximateReceiveCount: '1' },
      },
    ]);

    const worker = createEnrichmentWorker({
      config: loadEnrichmentWorkerConfig({
        GEMINI_API_KEY: 'gemini-key',
        GOOGLE_MAPS_API_KEY: 'maps-key',
      }),
      repository,
      sqsClient,
      queueUrl: QUEUE_URL,
      geocodeCache: cache,
      fetchFn: fetchMock,
      logger: silentLogger,
      waitTimeSeconds: 0,
    });

    const poll = await worker.consumer?.pollOnce();
    expect(poll?.succeeded).toHaveLength(1);
    expect(poll?.failed).toHaveLength(0);
    expect(deletedReceipts).toEqual(['receipt-1']);
    expect(visibilityChanges).toEqual([]);

    const stored = repository.getIncident(INCIDENT_ID);
    expect(stored?.status).toBe('ai_analyzed');
    expect(stored?.aiStatus).toBe('completed');
    expect(stored?.aiClassification).toBe('fire');
    expect(stored?.callerPoint).toEqual({ lat: 28.6139, lng: 77.209 });
    expect(stored?.callerLocation?.address).toBe('Kartavya Path, New Delhi, India');

    const outbox = repository.getOutboxEvents();
    expect(outbox).toHaveLength(1);
    const validated = IncidentEnrichedEventV1Schema.parse(outbox[0]?.payload);
    expect(validated.payload.incidentId).toBe(INCIDENT_ID);
    expect(validated.payload.aiRecommendedDispatch).toEqual(['fire', 'ambulance']);
    expect(validated.payload.callerLocation?.address).toBe('Kartavya Path, New Delhi, India');

    // Replaying the same message is idempotent and does not emit a duplicate outbox event.
    await worker.consumer?.pollOnce();
    expect(repository.getOutboxEvents()).toHaveLength(1);
  });

  it('rejects malformed payloads and wrong event types without deleting SQS messages', async () => {
    const repository = new InMemoryEnrichmentRepository();
    repository.seedIncident({ id: INCIDENT_ID, jurisdictionId: JURISDICTION_ID });

    const wrongEvent: DomainEventV1 = {
      eventId: EVENT_ID,
      schemaVersion: 1,
      occurredAt: '2026-12-20T00:00:00.000Z',
      correlationId: CORRELATION_ID,
      jurisdictionId: JURISDICTION_ID,
      eventType: 'incident.resolved',
      payload: {
        incidentId: INCIDENT_ID,
        resolvedBy: '44444444-4444-4444-8444-444444444444',
        version: 2,
        notes: null,
      },
    };

    const {
      client: sqsClient,
      deletedReceipts,
      visibilityChanges,
    } = createFakeSqsClient([
      {
        MessageId: 'bad-json',
        ReceiptHandle: 'receipt-bad-json',
        Body: '{not-valid-json',
        Attributes: { ApproximateReceiveCount: '1' },
      },
      {
        MessageId: 'wrong-event',
        ReceiptHandle: 'receipt-wrong-event',
        Body: JSON.stringify(wrongEvent),
        Attributes: { ApproximateReceiveCount: '2' },
      },
    ]);

    const worker = createEnrichmentWorker({
      config: loadEnrichmentWorkerConfig({}),
      repository,
      sqsClient,
      queueUrl: QUEUE_URL,
      logger: silentLogger,
      waitTimeSeconds: 0,
      backoff: { baseDelaySeconds: 5, maxDelaySeconds: 60, jitterRatio: 0 },
    });

    const poll = await worker.consumer?.pollOnce();
    expect(poll?.succeeded).toEqual([]);
    expect(poll?.failed).toHaveLength(2);
    expect(poll?.failed[0]?.reason).toBe('invalid_payload');
    expect(poll?.failed[1]?.reason).toBe('handler_error');
    expect(deletedReceipts).toEqual([]);
    expect(visibilityChanges).toHaveLength(2);
    expect(repository.getOutboxEvents()).toEqual([]);
  });
});
