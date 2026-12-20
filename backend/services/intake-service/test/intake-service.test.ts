import { Writable } from 'node:stream';
import { jwtVerify } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { INTERNAL_SERVICE_TOKEN_HEADER } from '@orbit/auth-middleware';
import {
  IncidentCreatedEventV1Schema,
  TrackingTokenClaimsSchema,
  parseCorrelationId,
  parseJurisdictionId,
} from '@orbit/contracts';
import type {
  Incident as PrismaIncident,
  OutboxEvent as PrismaOutboxEvent,
  WebhookEvent as PrismaWebhookEvent,
} from '@orbit/db';
import { createLogger } from '@orbit/observability';
import {
  GrpcStatus,
  Metadata,
  ORBIT_METADATA_KEYS,
  ServerCredentials,
  credentials,
  healthV1,
  intakeV1,
  type ServiceError,
} from '@orbit/proto';
import { createIntakeGrpcApp, type IntakeGrpcApp } from '../src/app.js';
import { loadIntakeServiceConfig, type IntakeServiceConfig } from '../src/config/index.js';
import {
  InMemoryIntakeRepository,
  PrismaIntakeRepository,
  type IntakePrismaClient,
  type IntakePrismaTx,
} from '../src/models/intake-repository.js';

const DEFAULT_JURISDICTION_ID = parseJurisdictionId('11111111-1111-4111-8111-111111111111');
const ALT_JURISDICTION_ID = parseJurisdictionId('22222222-2222-4222-8222-222222222222');
const TEST_SECRET = 'intake-test-hmac-secret-key-with-at-least-32-chars';
const TEST_SECRET_KEY = new TextEncoder().encode(TEST_SECRET);

function unaryCall<TReq, TRes>(
  fn: (
    request: TReq,
    metadata: Metadata,
    callback: (error: ServiceError | null, response: TRes) => void
  ) => void,
  request: TReq,
  metadata: Metadata = new Metadata()
): Promise<TRes> {
  return new Promise((resolve, reject) => {
    fn(request, metadata, (error, response) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(response);
    });
  });
}

describe('@orbit/intake-service gRPC microservice', () => {
  let config: IntakeServiceConfig;
  let repository: InMemoryIntakeRepository;
  let app: IntakeGrpcApp;
  let intakeClient: intakeV1.IntakeServiceClient;
  let healthClient: healthV1.HealthClient;
  let currentNowMs: number;
  let logLines: string[];

  beforeAll(async () => {
    currentNowMs = Date.parse('2026-12-20T00:00:00.000Z');
    logLines = [];
    const logDestination = new Writable({
      write(chunk, _encoding, callback) {
        logLines.push(chunk.toString());
        callback();
      },
    });

    config = loadIntakeServiceConfig({
      GRPC_HOST: '127.0.0.1',
      GRPC_PORT: '0',
      DEFAULT_JURISDICTION_ID,
      TRACKING_TOKEN_SECRET: TEST_SECRET,
      TRACKING_TOKEN_TTL_SECONDS: '3600',
      JWT_ISSUER: 'orbit-intake-test',
      JWT_AUDIENCE: 'orbit-api-test',
    });

    repository = new InMemoryIntakeRepository();
    app = await createIntakeGrpcApp({
      config,
      repository,
      logger: createLogger({
        service: 'intake-service-test',
        level: 'info',
        destination: logDestination,
      }),
      nowMs: () => currentNowMs,
    });

    const boundPort = await new Promise<number>((resolve, reject) => {
      app.server.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, port) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolve(port);
      });
    });

    const target = `127.0.0.1:${boundPort}`;
    intakeClient = new intakeV1.IntakeServiceClient(target, credentials.createInsecure());
    healthClient = new healthV1.HealthClient(target, credentials.createInsecure());
  });

  beforeEach(() => {
    currentNowMs = Date.parse('2026-12-20T00:00:00.000Z');
    logLines = [];
  });

  afterAll(async () => {
    intakeClient.close();
    healthClient.close();
    await app.shutdown();
  });

  it('Health.Check returns SERVING for IntakeService and SERVICE_UNKNOWN for unknown service', async () => {
    const defaultHealth = await unaryCall(healthClient.check.bind(healthClient), {
      service: '',
    });
    expect(defaultHealth.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVING);

    const intakeHealth = await unaryCall(healthClient.check.bind(healthClient), {
      service: 'orbit.intake.v1.IntakeService',
    });
    expect(intakeHealth.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVING);

    const unknownHealth = await unaryCall(healthClient.check.bind(healthClient), {
      service: 'orbit.other.v1.Unknown',
    });
    expect(unknownHealth.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVICE_UNKNOWN);
  });

  it('CreateCallSession returns a UUID correlationId and verifiable HS256 trackingToken', async () => {
    const response = await unaryCall(intakeClient.createCallSession.bind(intakeClient), {
      jurisdictionId: '',
      callerPhone: '+15551234567',
      callerLocation: { lat: 28.6139, lng: 77.209, address: 'Connaught Place, New Delhi' },
      clientIp: '127.0.0.1',
    });

    expect(response.correlationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
    expect(response.expiresAtUnixMs).toBe(currentNowMs + 3600 * 1000);

    const { payload, protectedHeader } = await jwtVerify(response.trackingToken, TEST_SECRET_KEY, {
      algorithms: ['HS256'],
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
      currentDate: new Date(currentNowMs),
    });

    expect(protectedHeader.alg).toBe('HS256');
    expect(payload['scope']).toBe('tracking');
    expect(payload['correlationId']).toBe(response.correlationId);
    expect(payload['jurisdictionId']).toBe(DEFAULT_JURISDICTION_ID);
    expect(payload.sub).toBe(`call-session:${response.correlationId}`);
  });

  it('IngestWebhook creates incident (new/pending) and valid incident.created outbox event atomically', async () => {
    const metadata = new Metadata();
    metadata.set(ORBIT_METADATA_KEYS.correlationId, 'corr-ingest-001');

    const res = await unaryCall(
      intakeClient.ingestWebhook.bind(intakeClient),
      {
        provider: 'vapi',
        providerEventId: 'evt-happy-001',
        providerCallId: 'call-happy-001',
        correlationId: 'corr-happy-001',
        eventType: 'end-of-call-report',
        jurisdictionId: ALT_JURISDICTION_ID,
        callerPhone: '+15559876543',
        callerLocation: { lat: 12.9716, lng: 77.5946, address: 'MG Road, Bengaluru' },
        transcript: 'There is a structure fire on MG Road, please send fire trucks.',
        rawPayloadJson: JSON.stringify({ type: 'end-of-call-report', nested: true }),
        receivedAt: '2026-12-20T00:00:00.000Z',
      },
      metadata
    );

    expect(res.deduplicated).toBe(false);
    expect(res.status).toBe('new');

    const persistedIncident = await repository.getIncidentByCorrelationId(
      parseCorrelationId('corr-happy-001')
    );
    expect(persistedIncident).not.toBeNull();
    expect(persistedIncident?.id).toBe(res.incidentId);
    expect(persistedIncident?.jurisdictionId).toBe(ALT_JURISDICTION_ID);
    expect(persistedIncident?.status).toBe('new');
    expect(persistedIncident?.aiStatus).toBe('pending');
    expect(persistedIncident?.callId).toBe('call-happy-001');
    expect(persistedIncident?.callerPhone).toBe('+15559876543');
    expect(persistedIncident?.callerLocation).toEqual({
      lat: 12.9716,
      lng: 77.5946,
      address: 'MG Road, Bengaluru',
    });

    const outboxEvent = repository
      .getOutboxEvents()
      .find((event) => event.aggregateId === res.incidentId);
    expect(outboxEvent).toBeDefined();
    expect(outboxEvent?.aggregateType).toBe('incident');
    expect(outboxEvent?.eventType).toBe('incident.created');

    const parsedOutbox = IncidentCreatedEventV1Schema.parse(outboxEvent?.payload);
    expect(parsedOutbox.correlationId).toBe('corr-happy-001');
    expect(parsedOutbox.jurisdictionId).toBe(ALT_JURISDICTION_ID);
    expect(parsedOutbox.payload).toEqual({
      incidentId: res.incidentId,
      callId: 'call-happy-001',
      callerPhone: '+15559876543',
      callerLocation: {
        lat: 12.9716,
        lng: 77.5946,
        address: 'MG Road, Bengaluru',
      },
      transcript: 'There is a structure fire on MG Road, please send fire trucks.',
    });

    const { payload } = await jwtVerify(res.trackingToken, TEST_SECRET_KEY, {
      algorithms: ['HS256'],
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
      currentDate: new Date(currentNowMs),
    });
    const parsedClaims = TrackingTokenClaimsSchema.parse(payload);
    expect(parsedClaims.incidentId).toBe(res.incidentId);
    expect(payload['jurisdictionId']).toBe(ALT_JURISDICTION_ID);

    expect(logLines.join('')).toContain('corr-ingest-001');
  });

  it('IngestWebhook preserves valid zero coordinates (0, 0)', async () => {
    const res = await unaryCall(intakeClient.ingestWebhook.bind(intakeClient), {
      provider: 'vapi',
      providerEventId: 'evt-zero-coords-001',
      providerCallId: 'call-zero-001',
      correlationId: 'corr-zero-coords-001',
      eventType: 'end-of-call-report',
      jurisdictionId: '',
      callerPhone: '',
      callerLocation: { lat: 0, lng: 0, address: '' },
      transcript: 'Emergency near the equator prime meridian.',
      rawPayloadJson: '',
      receivedAt: '',
    });

    const persisted = await repository.getIncidentByCorrelationId(
      parseCorrelationId('corr-zero-coords-001')
    );
    expect(persisted?.id).toBe(res.incidentId);
    expect(persisted?.callerLocation).toEqual({ lat: 0, lng: 0 });
    expect(persisted?.callerPhone).toBeNull();
  });

  it('deduplicates 10x replayed webhook events into a single incident and outbox event', async () => {
    const initialCount = repository.getIncidents().length;
    const initialOutboxCount = repository.getOutboxEvents().length;

    const req: intakeV1.IngestWebhookRequest = {
      provider: 'vapi',
      providerEventId: 'evt-replay-10x',
      providerCallId: 'call-replay-10x',
      correlationId: 'corr-replay-10x',
      eventType: 'end-of-call-report',
      jurisdictionId: '',
      callerPhone: '+15550001111',
      transcript: 'Medical emergency, someone collapsed.',
      rawPayloadJson: '',
      receivedAt: '',
    };

    const responses: intakeV1.IngestWebhookResponse[] = [];
    for (let i = 0; i < 10; i += 1) {
      responses.push(await unaryCall(intakeClient.ingestWebhook.bind(intakeClient), req));
    }

    const first = responses[0];
    expect(first).toBeDefined();
    expect(first?.deduplicated).toBe(false);
    expect(first?.status).toBe('new');
    expect(first?.trackingToken.split('.')).toHaveLength(3);

    for (const replay of responses.slice(1)) {
      expect(replay.deduplicated).toBe(true);
      expect(replay.incidentId).toBe(first?.incidentId);
      expect(replay.status).toBe('new');
      expect(replay.trackingToken).toBe('');
    }

    expect(repository.getIncidents().length - initialCount).toBe(1);
    expect(repository.getOutboxEvents().length - initialOutboxCount).toBe(1);
  });

  it('converges distinct webhook events sharing the same correlationId to one incident', async () => {
    const initialIncidents = repository.getIncidents().length;
    const initialOutbox = repository.getOutboxEvents().length;

    const first = await unaryCall(intakeClient.ingestWebhook.bind(intakeClient), {
      provider: 'vapi',
      providerEventId: 'evt-corr-a',
      providerCallId: 'call-corr-shared',
      correlationId: 'corr-shared-idempotency',
      eventType: 'status-update',
      jurisdictionId: '',
      callerPhone: '+15552223333',
      transcript: 'Initial report of vehicle collision.',
      rawPayloadJson: '',
      receivedAt: '',
    });

    const second = await unaryCall(intakeClient.ingestWebhook.bind(intakeClient), {
      provider: 'vapi',
      providerEventId: 'evt-corr-b',
      providerCallId: 'call-corr-shared',
      correlationId: 'corr-shared-idempotency',
      eventType: 'end-of-call-report',
      jurisdictionId: '',
      callerPhone: '+15552223333',
      transcript: 'Updated final transcript of vehicle collision.',
      rawPayloadJson: '',
      receivedAt: '',
    });

    expect(first.deduplicated).toBe(false);
    expect(first.trackingToken.split('.')).toHaveLength(3);
    expect(second.deduplicated).toBe(true);
    expect(second.incidentId).toBe(first.incidentId);
    expect(second.trackingToken).toBe('');
    expect(repository.getIncidents().length - initialIncidents).toBe(1);
    expect(repository.getOutboxEvents().length - initialOutbox).toBe(1);
    expect(await repository.findWebhookEvent('vapi', 'evt-corr-a')).not.toBeNull();
    expect(await repository.findWebhookEvent('vapi', 'evt-corr-b')).not.toBeNull();
  });

  it('rejects invalid coordinates and malformed payloads with INVALID_ARGUMENT', async () => {
    const baseReq: intakeV1.IngestWebhookRequest = {
      provider: 'vapi',
      providerEventId: 'evt-invalid',
      providerCallId: '',
      correlationId: '',
      eventType: 'end-of-call-report',
      jurisdictionId: '',
      callerPhone: '',
      transcript: 'Valid transcript text.',
      rawPayloadJson: '',
      receivedAt: '',
    };

    const invalidCases: intakeV1.IngestWebhookRequest[] = [
      { ...baseReq, callerLocation: { lat: 95, lng: 0, address: '' } },
      { ...baseReq, callerLocation: { lat: 0, lng: -181, address: '' } },
      { ...baseReq, provider: '   ' },
      { ...baseReq, providerEventId: '' },
      { ...baseReq, eventType: '' },
      { ...baseReq, transcript: '   ' },
      { ...baseReq, jurisdictionId: 'not-a-uuid' },
      { ...baseReq, rawPayloadJson: '{broken-json' },
      { ...baseReq, rawPayloadJson: '["array-not-object"]' },
      { ...baseReq, receivedAt: 'not-a-date' },
    ];

    for (const invalidReq of invalidCases) {
      await expect(
        unaryCall(intakeClient.ingestWebhook.bind(intakeClient), invalidReq)
      ).rejects.toMatchObject({
        code: GrpcStatus.INVALID_ARGUMENT,
      });
    }

    await expect(
      unaryCall(intakeClient.createCallSession.bind(intakeClient), {
        jurisdictionId: 'invalid-uuid',
        callerPhone: '',
        clientIp: '',
      })
    ).rejects.toMatchObject({
      code: GrpcStatus.INVALID_ARGUMENT,
    });
  });

  it('validates config constraints and reports NOT_SERVING when health probe fails', async () => {
    expect(loadIntakeServiceConfig({}).grpcPort).toBe(50052);
    expect(() => loadIntakeServiceConfig({ GRPC_PORT: '70000' })).toThrow();
    expect(() => loadIntakeServiceConfig({ DEFAULT_JURISDICTION_ID: 'bad-id' })).toThrow();
    expect(() => loadIntakeServiceConfig({ TRACKING_TOKEN_SECRET: 'too-short' })).toThrow();

    const noSecretConfig = loadIntakeServiceConfig({ GRPC_PORT: '0' });
    await expect(
      createIntakeGrpcApp({
        config: noSecretConfig,
        repository: new InMemoryIntakeRepository(),
      })
    ).rejects.toThrow();

    const unhealthyApp = await createIntakeGrpcApp({
      config,
      repository: new InMemoryIntakeRepository(),
      logger: createLogger({ service: 'intake-unhealthy', level: 'silent' }),
      checkHealth: async () => false,
    });

    const port = await new Promise<number>((resolve, reject) => {
      unhealthyApp.server.bindAsync(
        '127.0.0.1:0',
        ServerCredentials.createInsecure(),
        (error, boundPort) => {
          if (error !== null) {
            reject(error);
            return;
          }
          resolve(boundPort);
        }
      );
    });

    const unhealthyHealthClient = new healthV1.HealthClient(
      `127.0.0.1:${port}`,
      credentials.createInsecure()
    );
    try {
      const res = await unaryCall(unhealthyHealthClient.check.bind(unhealthyHealthClient), {
        service: 'orbit.intake.v1.IntakeService',
      });
      expect(res.status).toBe(healthV1.HealthCheckResponse_ServingStatus.NOT_SERVING);
    } finally {
      unhealthyHealthClient.close();
      await unhealthyApp.shutdown();
    }
  });

  it('requires jurisdictionId when DEFAULT_JURISDICTION_ID is not configured', async () => {
    const noDefaultJurisdictionApp = await createIntakeGrpcApp({
      config: loadIntakeServiceConfig({
        GRPC_PORT: '0',
        TRACKING_TOKEN_SECRET: TEST_SECRET,
      }),
      repository: new InMemoryIntakeRepository(),
      logger: createLogger({ service: 'intake-no-default-jur', level: 'silent' }),
    });

    await expect(
      noDefaultJurisdictionApp.domainService.createCallSession({})
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });

    await noDefaultJurisdictionApp.shutdown();
  });

  it('PrismaIntakeRepository writes webhook, incident, PostGIS point, and outbox event atomically and handles P2002 races', async () => {
    const webhooks = new Map<string, PrismaWebhookEvent>();
    const incidents: PrismaIncident[] = [];
    const outboxRows: PrismaOutboxEvent[] = [];
    let executeRawCalls = 0;
    let simulateRaceOnNextCreate = false;

    const findWebhook = (provider: string, providerEventId: string): PrismaWebhookEvent | null =>
      webhooks.get(`${provider}\0${providerEventId}`) ?? null;

    const prismaStub: IntakePrismaClient = {
      webhookEvent: {
        findUnique: async (args) => {
          const key = args.where.provider_providerEventId;
          return key ? findWebhook(key.provider, key.providerEventId) : null;
        },
      },
      incident: {
        findUnique: async (args) =>
          incidents.find((inc) => inc.correlationId === args.where.correlationId) ?? null,
        findFirst: async (args) =>
          incidents.find((inc) => inc.callId === args.where?.callId) ?? null,
      },
      $transaction: async (fn) => {
        const tx: IntakePrismaTx = {
          webhookEvent: {
            findUnique: async (args) => {
              const key = args.where.provider_providerEventId;
              return key ? findWebhook(key.provider, key.providerEventId) : null;
            },
            create: async (args) => {
              if (simulateRaceOnNextCreate) {
                simulateRaceOnNextCreate = false;
                throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
              }
              const row: PrismaWebhookEvent = {
                id: args.data.id ?? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                provider: args.data.provider,
                providerEventId: args.data.providerEventId,
                providerCallId: args.data.providerCallId ?? null,
                eventType: args.data.eventType,
                payload: args.data.payload as PrismaWebhookEvent['payload'],
                receivedAt:
                  args.data.receivedAt instanceof Date ? args.data.receivedAt : new Date(),
              };
              webhooks.set(`${row.provider}\0${row.providerEventId}`, row);
              return row;
            },
          },
          incident: {
            findUnique: async (args) =>
              incidents.find((inc) => inc.correlationId === args.where.correlationId) ?? null,
            findFirst: async (args) =>
              incidents.find((inc) => inc.callId === args.where?.callId) ?? null,
            create: async (args) => {
              const now = new Date('2026-12-20T00:00:00.000Z');
              const row: PrismaIncident = {
                id: args.data.id ?? 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                jurisdictionId: args.data.jurisdictionId ?? DEFAULT_JURISDICTION_ID,
                callId: args.data.callId ?? null,
                correlationId: args.data.correlationId ?? null,
                callerPhone: args.data.callerPhone ?? null,
                callerLocation: (args.data.callerLocation ??
                  null) as PrismaIncident['callerLocation'],
                transcript: args.data.transcript ?? null,
                aiClassification: null,
                aiSeverity: null,
                aiSummary: null,
                aiRecommendedDispatch: null,
                aiStatus: args.data.aiStatus ?? 'pending',
                aiNotes: null,
                adminNotes: null,
                status: args.data.status ?? 'new',
                version: 1,
                createdAt: now,
                updatedAt: now,
              };
              incidents.push(row);
              return row;
            },
          },
          outboxEvent: {
            create: async (args) => {
              const row: PrismaOutboxEvent = {
                id: args.data.id ?? 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
                aggregateType: args.data.aggregateType,
                aggregateId: args.data.aggregateId,
                eventType: args.data.eventType,
                payload: args.data.payload as PrismaOutboxEvent['payload'],
                attempts: 0,
                leaseOwner: null,
                leaseUntil: null,
                publishedAt: null,
                createdAt: new Date('2026-12-20T00:00:00.000Z'),
              };
              outboxRows.push(row);
              return row;
            },
          },
          $executeRaw: async () => {
            executeRawCalls += 1;
            return 1;
          },
        };
        return fn(tx);
      },
    };

    const prismaRepo = new PrismaIntakeRepository(prismaStub);
    const serviceApp = await createIntakeGrpcApp({
      config,
      repository: prismaRepo,
      logger: createLogger({ service: 'intake-prisma-test', level: 'silent' }),
      nowMs: () => Date.parse('2026-12-20T00:00:00.000Z'),
    });

    const created = await serviceApp.domainService.ingestWebhook({
      provider: 'vapi',
      providerEventId: 'evt-prisma-1',
      providerCallId: 'call-prisma-1',
      correlationId: 'corr-prisma-1',
      eventType: 'end-of-call-report',
      callerLocation: { lat: 28.5, lng: 77.2, address: 'New Delhi' },
      transcript: 'Fire reported near metro station.',
    });

    expect(created.deduplicated).toBe(false);
    expect(created.trackingToken.split('.')).toHaveLength(3);
    expect(executeRawCalls).toBe(1);
    expect(incidents).toHaveLength(1);
    expect(outboxRows).toHaveLength(1);
    IncidentCreatedEventV1Schema.parse(outboxRows[0]?.payload);

    // Duplicate replay
    const replayed = await serviceApp.domainService.ingestWebhook({
      provider: 'vapi',
      providerEventId: 'evt-prisma-1',
      providerCallId: 'call-prisma-1',
      correlationId: 'corr-prisma-1',
      eventType: 'end-of-call-report',
      transcript: 'Fire reported near metro station.',
    });
    expect(replayed.deduplicated).toBe(true);
    expect(replayed.incidentId).toBe(created.incidentId);
    expect(replayed.trackingToken).toBe('');
    expect(incidents).toHaveLength(1);
    expect(outboxRows).toHaveLength(1);

    // Concurrent P2002 race on a new webhook event for the same correlationId
    simulateRaceOnNextCreate = true;
    const raced = await serviceApp.domainService.ingestWebhook({
      provider: 'vapi',
      providerEventId: 'evt-prisma-race',
      providerCallId: 'call-prisma-1',
      correlationId: 'corr-prisma-1',
      eventType: 'end-of-call-report',
      transcript: 'Fire reported near metro station.',
    });
    expect(raced.deduplicated).toBe(true);
    expect(raced.incidentId).toBe(created.incidentId);
    expect(raced.trackingToken).toBe('');
    expect(incidents).toHaveLength(1);
    expect(outboxRows).toHaveLength(1);

    await serviceApp.shutdown();
  });

  it('rejects createCallSession and ingestWebhook RPCs when INTERNAL_SERVICE_SECRET is set and token is missing or invalid', async () => {
    const previousSecret = process.env['INTERNAL_SERVICE_SECRET'];
    const secret = 'intake-internal-service-secret-test';
    process.env['INTERNAL_SERVICE_SECRET'] = secret;
    try {
      const invalidMetadata = new Metadata();
      invalidMetadata.set(INTERNAL_SERVICE_TOKEN_HEADER, 'wrong-secret');

      const validMetadata = new Metadata();
      validMetadata.set(INTERNAL_SERVICE_TOKEN_HEADER, secret);

      const sessionReq = {
        jurisdictionId: DEFAULT_JURISDICTION_ID,
        callerPhone: '+15551234567',
        clientIp: '127.0.0.1',
      };
      const webhookReq = {
        provider: 'manual',
        providerEventId: 'evt-internal-auth-001',
        providerCallId: 'call-internal-auth-001',
        correlationId: 'corr-internal-auth-001',
        eventType: 'manual.intake',
        jurisdictionId: DEFAULT_JURISDICTION_ID,
        callerPhone: '+15551234567',
        transcript: 'Internal auth test incident.',
        rawPayloadJson: JSON.stringify({ test: true }),
        receivedAt: '2026-12-20T00:00:00.000Z',
      };

      await expect(
        unaryCall(intakeClient.createCallSession.bind(intakeClient), sessionReq)
      ).rejects.toMatchObject({ code: GrpcStatus.UNAUTHENTICATED });
      await expect(
        unaryCall(intakeClient.createCallSession.bind(intakeClient), sessionReq, invalidMetadata)
      ).rejects.toMatchObject({ code: GrpcStatus.UNAUTHENTICATED });

      await expect(
        unaryCall(intakeClient.ingestWebhook.bind(intakeClient), webhookReq)
      ).rejects.toMatchObject({ code: GrpcStatus.UNAUTHENTICATED });
      await expect(
        unaryCall(intakeClient.ingestWebhook.bind(intakeClient), webhookReq, invalidMetadata)
      ).rejects.toMatchObject({ code: GrpcStatus.UNAUTHENTICATED });

      const sessionOk = await unaryCall(
        intakeClient.createCallSession.bind(intakeClient),
        sessionReq,
        validMetadata
      );
      expect(sessionOk.correlationId).toBeTruthy();

      const webhookOk = await unaryCall(
        intakeClient.ingestWebhook.bind(intakeClient),
        webhookReq,
        validMetadata
      );
      expect(webhookOk.incidentId).toBeTruthy();
    } finally {
      if (previousSecret === undefined) {
        delete process.env['INTERNAL_SERVICE_SECRET'];
      } else {
        process.env['INTERNAL_SERVICE_SECRET'] = previousSecret;
      }
    }
  });
});
