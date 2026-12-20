import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createGrpcClaimsMetadata } from '@orbit/auth-middleware';
import {
  DispatchAcknowledgedEventV1Schema,
  DispatchAttemptRequestedEventV1Schema,
  parseAssignmentId,
  parseCorrelationId,
  parseE164Phone,
  parseIdempotencyKey,
  parseIncidentId,
  parseJurisdictionId,
  parseResponderId,
  parseUnitId,
  parseUserId,
  type JurisdictionId,
  type UserId,
  type UserRole,
} from '@orbit/contracts';
import { createLogger } from '@orbit/observability';
import {
  GrpcStatus,
  Metadata,
  Server,
  ServerCredentials,
  credentials,
  dispatchV1,
  healthV1,
  locationV1,
  type ServiceError,
} from '@orbit/proto';
import { createDispatchGrpcApp, type DispatchGrpcApp } from '../src/app.js';
import { loadDispatchServiceConfig, type DispatchServiceConfig } from '../src/config/index.js';
import {
  InMemoryDispatchRepository,
  PrismaDispatchRepository,
  type DispatchPrismaClient,
  type DispatchPrismaTx,
} from '../src/models/dispatch-repository.js';
import {
  GrpcLocationCandidateFinder,
  type CandidateFinder,
  type CandidateQuery,
  type CandidateUnit,
} from '../src/services/candidate-finder.js';

const JURISDICTION_ID = parseJurisdictionId('11111111-1111-4111-8111-111111111111');
const OTHER_JURISDICTION_ID = parseJurisdictionId('99999999-9999-4999-8999-999999999999');
const INCIDENT_A_ID = parseIncidentId('22222222-2222-4222-8222-222222222222');
const INCIDENT_B_ID = parseIncidentId('33333333-3333-4333-8333-333333333333');
const RESPONDER_1_ID = parseResponderId('44444444-4444-4444-8444-444444444444');
const RESPONDER_2_ID = parseResponderId('55555555-5555-4555-8555-555555555555');
const UNIT_1_ID = parseUnitId('POLICE-01');
const UNIT_2_ID = parseUnitId('POLICE-02');
const PHONE_1 = parseE164Phone('+14155550101');
const PHONE_2 = parseE164Phone('+14155550102');
const DISPATCHER_USER_ID = parseUserId('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
const RESPONDER_USER_ID = parseUserId('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

function makeAuthMetadata(options?: {
  readonly userId?: UserId;
  readonly role?: UserRole;
  readonly jurisdictionId?: JurisdictionId;
  readonly correlationId?: string;
}): Metadata {
  return createGrpcClaimsMetadata(
    {
      userId: options?.userId ?? DISPATCHER_USER_ID,
      userRole: options?.role ?? 'dispatcher',
      jurisdictionId: options?.jurisdictionId ?? JURISDICTION_ID,
    },
    options?.correlationId ?? 'corr-dispatch-test-001'
  );
}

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

class StubCandidateFinder implements CandidateFinder {
  private candidates: CandidateUnit[] = [];
  public calls: CandidateQuery[] = [];

  public setCandidates(next: CandidateUnit[]): void {
    this.candidates = next;
  }

  public async findNearestFreeCandidates(query: CandidateQuery): Promise<CandidateUnit[]> {
    this.calls.push(query);
    return this.candidates.filter((c) => c.serviceType === query.serviceType);
  }
}

function makeCandidate(
  responderId: ReturnType<typeof parseResponderId>,
  unitId: ReturnType<typeof parseUnitId>,
  phoneNumber: ReturnType<typeof parseE164Phone>,
  serviceType: 'police' | 'ambulance' | 'fire' = 'police',
  distanceMeters = 500
): CandidateUnit {
  return {
    responderId,
    unitId,
    phoneNumber,
    serviceType,
    lat: 37.7749,
    lng: -122.4194,
    distanceMeters,
    observedAt: '2026-12-20T00:00:00.000Z',
  };
}

describe('@orbit/dispatch-service gRPC microservice', () => {
  let config: DispatchServiceConfig;
  let repository: InMemoryDispatchRepository;
  let candidateFinder: StubCandidateFinder;
  let app: DispatchGrpcApp;
  let dispatchClient: dispatchV1.DispatchServiceClient;
  let healthClient: healthV1.HealthClient;
  let logLines: string[];
  const fixedNow = new Date('2026-12-20T00:00:00.000Z');

  beforeAll(async () => {
    logLines = [];
    const logDestination = new Writable({
      write(chunk, _encoding, callback) {
        logLines.push(chunk.toString());
        callback();
      },
    });

    config = loadDispatchServiceConfig({
      GRPC_HOST: '127.0.0.1',
      GRPC_PORT: '0',
      LOCATION_SERVICE_ADDR: '127.0.0.1:50055',
      ATTEMPT_DEADLINE_SECONDS: '45',
      CANDIDATE_RADIUS_METERS: '25000',
      CANDIDATE_MAX_STALENESS_SECONDS: '30',
    });

    repository = new InMemoryDispatchRepository();
    candidateFinder = new StubCandidateFinder();

    app = createDispatchGrpcApp({
      config,
      repository,
      candidateFinder,
      logger: createLogger({
        service: 'dispatch-service-test',
        level: 'info',
        destination: logDestination,
      }),
      now: () => fixedNow,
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
    dispatchClient = new dispatchV1.DispatchServiceClient(target, credentials.createInsecure());
    healthClient = new healthV1.HealthClient(target, credentials.createInsecure());
  });

  beforeEach(() => {
    logLines = [];
    repository = new InMemoryDispatchRepository();
    candidateFinder.calls = [];
    candidateFinder.setCandidates([]);

    // Re-seed fresh repository state inside a fresh app only when needed;
    // for shared live server tests, swap data by creating per-test unique IDs or resetting below.
  });

  afterAll(async () => {
    dispatchClient.close();
    healthClient.close();
    await app.shutdown();
  });

  async function withIsolatedApp(opts: { checkHealth?: () => Promise<boolean> } = {}): Promise<{
    repo: InMemoryDispatchRepository;
    finder: StubCandidateFinder;
    client: dispatchV1.DispatchServiceClient;
    health: healthV1.HealthClient;
    close: () => Promise<void>;
  }> {
    const repo = new InMemoryDispatchRepository();
    const finder = new StubCandidateFinder();
    const isolatedApp = createDispatchGrpcApp({
      config,
      repository: repo,
      candidateFinder: finder,
      logger: createLogger({ service: 'dispatch-isolated', level: 'silent' }),
      now: () => fixedNow,
      ...(opts.checkHealth !== undefined ? { checkHealth: opts.checkHealth } : {}),
    });

    const port = await new Promise<number>((resolve, reject) => {
      isolatedApp.server.bindAsync(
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

    const client = new dispatchV1.DispatchServiceClient(
      `127.0.0.1:${port}`,
      credentials.createInsecure()
    );
    const health = new healthV1.HealthClient(`127.0.0.1:${port}`, credentials.createInsecure());

    return {
      repo,
      finder,
      client,
      health,
      close: async () => {
        client.close();
        health.close();
        await isolatedApp.shutdown();
      },
    };
  }

  function seedStandardScenario(repo: InMemoryDispatchRepository): void {
    repo.seedIncident({
      id: INCIDENT_A_ID,
      jurisdictionId: JURISDICTION_ID,
      status: 'approved',
      version: 1,
      callerLocation: {
        lat: 37.7749,
        lng: -122.4194,
        address: '100 Market St, San Francisco, CA',
      },
      aiRecommendedDispatch: ['police'],
      aiSummary: 'Reported armed robbery in progress',
      aiSeverity: 'critical',
    });

    repo.seedIncident({
      id: INCIDENT_B_ID,
      jurisdictionId: JURISDICTION_ID,
      status: 'approved',
      version: 1,
      callerLocation: {
        lat: 37.7755,
        lng: -122.418,
        address: '200 Mission St, San Francisco, CA',
      },
      aiRecommendedDispatch: ['police'],
      aiSummary: 'Traffic collision blocking lane',
      aiSeverity: 'high',
    });

    repo.seedResponder({
      id: RESPONDER_1_ID,
      jurisdictionId: JURISDICTION_ID,
      unitId: UNIT_1_ID,
      serviceType: 'police',
      phoneNumber: PHONE_1,
      status: 'on-duty',
    });

    repo.seedResponder({
      id: RESPONDER_2_ID,
      jurisdictionId: JURISDICTION_ID,
      unitId: UNIT_2_ID,
      serviceType: 'police',
      phoneNumber: PHONE_2,
      status: 'on-duty',
    });
  }

  it('validates config defaults and rejects invalid values', () => {
    const defaults = loadDispatchServiceConfig({});
    expect(defaults).toEqual({
      grpcHost: '0.0.0.0',
      grpcPort: 50054,
      locationServiceAddr: '127.0.0.1:50055',
      attemptDeadlineSeconds: 45,
      candidateRadiusMeters: 25000,
      candidateMaxStalenessSeconds: 30,
      databaseUrl: undefined,
    });

    expect(() => loadDispatchServiceConfig({ GRPC_PORT: '99999' })).toThrow();
    expect(() => loadDispatchServiceConfig({ ATTEMPT_DEADLINE_SECONDS: '0' })).toThrow();
    expect(() => loadDispatchServiceConfig({ CANDIDATE_RADIUS_METERS: '-10' })).toThrow();
  });

  it('Health.Check returns SERVING, SERVICE_UNKNOWN, and NOT_SERVING appropriately', async () => {
    const defaultHealth = await unaryCall(healthClient.check.bind(healthClient), {
      service: '',
    });
    expect(defaultHealth.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVING);

    const dispatchHealth = await unaryCall(healthClient.check.bind(healthClient), {
      service: 'orbit.dispatch.v1.DispatchService',
    });
    expect(dispatchHealth.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVING);

    const unknownHealth = await unaryCall(healthClient.check.bind(healthClient), {
      service: 'orbit.other.v1.Unknown',
    });
    expect(unknownHealth.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVICE_UNKNOWN);

    const unhealthy = await withIsolatedApp({ checkHealth: async () => false });
    try {
      const res = await unaryCall(unhealthy.health.check.bind(unhealthy.health), {
        service: 'orbit.dispatch.v1.DispatchService',
      });
      expect(res.status).toBe(healthV1.HealthCheckResponse_ServingStatus.NOT_SERVING);
    } finally {
      await unhealthy.close();
    }
  });

  it('prevents double-booking when two dispatchers race concurrently for a single free unit', async () => {
    const ctx = await withIsolatedApp();
    try {
      seedStandardScenario(ctx.repo);
      ctx.finder.setCandidates([makeCandidate(RESPONDER_1_ID, UNIT_1_ID, PHONE_1)]);

      const operatorMetadata = makeAuthMetadata();
      const [resA, resB] = await Promise.all([
        unaryCall(
          ctx.client.triggerDispatch.bind(ctx.client),
          {
            incidentId: INCIDENT_A_ID,
            services: ['police'],
            expectedIncidentVersion: 1,
            idempotencyKey: 'race-dispatch-a-001',
            jurisdictionId: JURISDICTION_ID,
          },
          operatorMetadata
        ),
        unaryCall(
          ctx.client.triggerDispatch.bind(ctx.client),
          {
            incidentId: INCIDENT_B_ID,
            services: ['police'],
            expectedIncidentVersion: 1,
            idempotencyKey: 'race-dispatch-b-001',
            jurisdictionId: JURISDICTION_ID,
          },
          operatorMetadata
        ),
      ]);

      const statuses = [resA.coverage[0]?.status, resB.coverage[0]?.status].sort();
      expect(statuses).toEqual(['no_unit_available', 'reserved']);

      const assignments = ctx.repo.listAssignments();
      expect(assignments).toHaveLength(1);
      expect(assignments[0]?.unitId).toBe(UNIT_1_ID);

      const attempts = ctx.repo.listAttempts();
      expect(attempts).toHaveLength(1);

      const outboxEvents = ctx.repo.getOutboxEvents();
      expect(outboxEvents).toHaveLength(1);
      const parsedOutbox = DispatchAttemptRequestedEventV1Schema.safeParse(
        outboxEvents[0]?.payload
      );
      expect(parsedOutbox.success).toBe(true);
    } finally {
      await ctx.close();
    }
  });

  it('replays idempotently on duplicate idempotencyKey without creating duplicate attempts', async () => {
    const ctx = await withIsolatedApp();
    try {
      seedStandardScenario(ctx.repo);
      ctx.finder.setCandidates([makeCandidate(RESPONDER_1_ID, UNIT_1_ID, PHONE_1)]);

      const metadata = makeAuthMetadata({ correlationId: 'corr-dispatch-idem-1' });

      const req: dispatchV1.TriggerDispatchRequest = {
        incidentId: INCIDENT_A_ID,
        services: ['police'],
        expectedIncidentVersion: 1,
        idempotencyKey: 'idem-dispatch-key-001',
        jurisdictionId: JURISDICTION_ID,
      };

      const first = await unaryCall(ctx.client.triggerDispatch.bind(ctx.client), req, metadata);
      const second = await unaryCall(ctx.client.triggerDispatch.bind(ctx.client), req, metadata);

      expect(second.dispatchOperationId).toBe(first.dispatchOperationId);
      expect(second.coverage).toEqual(first.coverage);
      expect(ctx.repo.listAssignments()).toHaveLength(1);
      expect(ctx.repo.listAttempts()).toHaveLength(1);
      expect(ctx.repo.getOutboxEvents()).toHaveLength(1);
      expect(ctx.finder.calls).toHaveLength(1);

      // Reusing same idempotencyKey on a different incident fails with ALREADY_EXISTS
      await expect(
        unaryCall(
          ctx.client.triggerDispatch.bind(ctx.client),
          {
            ...req,
            incidentId: INCIDENT_B_ID,
          },
          metadata
        )
      ).rejects.toMatchObject({
        code: GrpcStatus.ALREADY_EXISTS,
      });
    } finally {
      await ctx.close();
    }
  });

  it('falls back to the next candidate when the first candidate is already reserved', async () => {
    const ctx = await withIsolatedApp();
    try {
      seedStandardScenario(ctx.repo);

      const operatorMetadata = makeAuthMetadata();

      // First reserve UNIT_1 for INCIDENT_A
      ctx.finder.setCandidates([makeCandidate(RESPONDER_1_ID, UNIT_1_ID, PHONE_1)]);
      const first = await unaryCall(
        ctx.client.triggerDispatch.bind(ctx.client),
        {
          incidentId: INCIDENT_A_ID,
          services: ['police'],
          expectedIncidentVersion: 1,
          idempotencyKey: 'fallback-dispatch-a-001',
          jurisdictionId: JURISDICTION_ID,
        },
        operatorMetadata
      );
      expect(first.coverage).toEqual([
        { serviceType: 'police', status: 'reserved', assignedUnitId: UNIT_1_ID },
      ]);

      // CandidateFinder still returns UNIT_1 first (stale read), then UNIT_2
      ctx.finder.setCandidates([
        makeCandidate(RESPONDER_1_ID, UNIT_1_ID, PHONE_1, 'police', 200),
        makeCandidate(RESPONDER_2_ID, UNIT_2_ID, PHONE_2, 'police', 800),
      ]);

      const second = await unaryCall(
        ctx.client.triggerDispatch.bind(ctx.client),
        {
          incidentId: INCIDENT_B_ID,
          services: ['police'],
          expectedIncidentVersion: 1,
          idempotencyKey: 'fallback-dispatch-b-001',
          jurisdictionId: JURISDICTION_ID,
        },
        operatorMetadata
      );
      expect(second.coverage).toEqual([
        { serviceType: 'police', status: 'reserved', assignedUnitId: UNIT_2_ID },
      ]);
      expect(ctx.repo.listAssignments()).toHaveLength(2);
    } finally {
      await ctx.close();
    }
  });

  it('reserves an available police unit for an incident without caller coordinates', async () => {
    const ctx = await withIsolatedApp();
    try {
      seedStandardScenario(ctx.repo);
      ctx.repo.seedIncident({
        id: INCIDENT_A_ID,
        jurisdictionId: JURISDICTION_ID,
        status: 'approved',
        version: 1,
        callerLocation: null,
        aiRecommendedDispatch: ['police'],
        aiSummary: null,
        aiSeverity: null,
      });
      ctx.finder.setCandidates([makeCandidate(RESPONDER_1_ID, UNIT_1_ID, PHONE_1)]);

      const response = await unaryCall(
        ctx.client.triggerDispatch.bind(ctx.client),
        {
          incidentId: INCIDENT_A_ID,
          services: ['police'],
          expectedIncidentVersion: 1,
          idempotencyKey: 'dispatch-without-caller-location',
          jurisdictionId: JURISDICTION_ID,
        },
        makeAuthMetadata()
      );

      expect(ctx.finder.calls[0]?.jurisdictionWide).toBe(true);
      expect(response.coverage).toEqual([
        { serviceType: 'police', status: 'reserved', assignedUnitId: UNIT_1_ID },
      ]);
    } finally {
      await ctx.close();
    }
  });

  it('reports no_unit_available when no candidates exist and falls back to aiRecommendedDispatch', async () => {
    const ctx = await withIsolatedApp();
    try {
      seedStandardScenario(ctx.repo);
      ctx.finder.setCandidates([]);

      const response = await unaryCall(
        ctx.client.triggerDispatch.bind(ctx.client),
        {
          incidentId: INCIDENT_A_ID,
          services: [],
          expectedIncidentVersion: 1,
          idempotencyKey: 'empty-candidates-key-1',
          jurisdictionId: JURISDICTION_ID,
        },
        makeAuthMetadata()
      );

      expect(ctx.finder.calls).toHaveLength(1);
      expect(ctx.finder.calls[0]?.serviceType).toBe('police');
      expect(response.coverage).toEqual([
        { serviceType: 'police', status: 'no_unit_available', assignedUnitId: '' },
      ]);
      expect(ctx.repo.listAssignments()).toHaveLength(0);
    } finally {
      await ctx.close();
    }
  });

  it('enforces AcknowledgeAssignment ownership, emits validated outbox event, and serves GetActiveAssignment', async () => {
    const ctx = await withIsolatedApp();
    try {
      seedStandardScenario(ctx.repo);
      ctx.finder.setCandidates([makeCandidate(RESPONDER_1_ID, UNIT_1_ID, PHONE_1)]);

      const operatorMetadata = makeAuthMetadata();
      const responderMetadata = makeAuthMetadata({
        userId: RESPONDER_USER_ID,
        role: 'responder',
      });

      const beforeDispatch = await unaryCall(
        ctx.client.getActiveAssignment.bind(ctx.client),
        {
          responderId: RESPONDER_1_ID,
          unitId: UNIT_1_ID,
        },
        responderMetadata
      );
      expect(beforeDispatch.hasActive).toBe(false);

      await unaryCall(
        ctx.client.triggerDispatch.bind(ctx.client),
        {
          incidentId: INCIDENT_A_ID,
          services: ['police'],
          expectedIncidentVersion: 1,
          idempotencyKey: 'ack-flow-dispatch-001',
          jurisdictionId: JURISDICTION_ID,
        },
        operatorMetadata
      );

      const active = await unaryCall(
        ctx.client.getActiveAssignment.bind(ctx.client),
        {
          responderId: RESPONDER_1_ID,
          unitId: UNIT_1_ID,
        },
        responderMetadata
      );
      expect(active.hasActive).toBe(true);
      expect(active.assignment?.incidentId).toBe(INCIDENT_A_ID);
      expect(active.assignment?.incidentLat).toBe(37.7749);
      expect(active.assignment?.incidentLng).toBe(-122.4194);
      expect(active.assignment?.incidentAddress).toBe('100 Market St, San Francisco, CA');
      expect(active.assignment?.incidentSummary).toBe('Reported armed robbery in progress');
      expect(active.assignment?.aiSeverity).toBe('critical');

      const assignmentId = active.assignment?.assignmentId ?? '';

      // Wrong responderId -> PERMISSION_DENIED
      await expect(
        unaryCall(
          ctx.client.acknowledgeAssignment.bind(ctx.client),
          {
            assignmentId,
            responderId: RESPONDER_2_ID,
            unitId: UNIT_1_ID,
            status: 'acknowledged',
            acknowledgedAt: '2026-12-20T00:00:10.000Z',
          },
          responderMetadata
        )
      ).rejects.toMatchObject({
        code: GrpcStatus.PERMISSION_DENIED,
      });

      // Wrong unitId -> PERMISSION_DENIED
      await expect(
        unaryCall(
          ctx.client.acknowledgeAssignment.bind(ctx.client),
          {
            assignmentId,
            responderId: RESPONDER_1_ID,
            unitId: UNIT_2_ID,
            status: 'acknowledged',
            acknowledgedAt: '2026-12-20T00:00:10.000Z',
          },
          responderMetadata
        )
      ).rejects.toMatchObject({
        code: GrpcStatus.PERMISSION_DENIED,
      });

      // Valid acknowledgement
      const ackRes = await unaryCall(
        ctx.client.acknowledgeAssignment.bind(ctx.client),
        {
          assignmentId,
          responderId: RESPONDER_1_ID,
          unitId: UNIT_1_ID,
          status: 'acknowledged',
          acknowledgedAt: '2026-12-20T00:00:10.000Z',
        },
        responderMetadata
      );
      expect(ackRes.assignment?.status).toBe('acknowledged');

      const outboxEvents = ctx.repo.getOutboxEvents();
      expect(outboxEvents).toHaveLength(2);
      const ackEvent = outboxEvents[1];
      expect(ackEvent?.eventType).toBe('dispatch.acknowledged');
      const parsedAck = DispatchAcknowledgedEventV1Schema.safeParse(ackEvent?.payload);
      expect(parsedAck.success).toBe(true);

      // Re-acknowledging (acknowledged -> acknowledged) is invalid transition -> ALREADY_EXISTS
      await expect(
        unaryCall(
          ctx.client.acknowledgeAssignment.bind(ctx.client),
          {
            assignmentId,
            responderId: RESPONDER_1_ID,
            unitId: UNIT_1_ID,
            status: 'acknowledged',
            acknowledgedAt: '2026-12-20T00:00:15.000Z',
          },
          responderMetadata
        )
      ).rejects.toMatchObject({
        code: GrpcStatus.ALREADY_EXISTS,
      });

      // Complete releases assignment so unit has no active assignment
      await unaryCall(
        ctx.client.acknowledgeAssignment.bind(ctx.client),
        {
          assignmentId,
          responderId: RESPONDER_1_ID,
          unitId: UNIT_1_ID,
          status: 'completed',
          acknowledgedAt: '2026-12-20T00:10:00.000Z',
        },
        responderMetadata
      );

      const afterComplete = await unaryCall(
        ctx.client.getActiveAssignment.bind(ctx.client),
        {
          responderId: RESPONDER_1_ID,
          unitId: UNIT_1_ID,
        },
        responderMetadata
      );
      expect(afterComplete.hasActive).toBe(false);
    } finally {
      await ctx.close();
    }
  });

  it('rejects stale incident version with ABORTED, unapproved incident with FAILED_PRECONDITION, and wrong jurisdiction with NOT_FOUND', async () => {
    const ctx = await withIsolatedApp();
    try {
      seedStandardScenario(ctx.repo);

      const operatorMetadata = makeAuthMetadata();

      await expect(
        unaryCall(
          ctx.client.triggerDispatch.bind(ctx.client),
          {
            incidentId: INCIDENT_A_ID,
            services: ['police'],
            expectedIncidentVersion: 99,
            idempotencyKey: 'version-conflict-key-1',
            jurisdictionId: JURISDICTION_ID,
          },
          operatorMetadata
        )
      ).rejects.toMatchObject({
        code: GrpcStatus.ABORTED,
      });

      await expect(
        unaryCall(
          ctx.client.triggerDispatch.bind(ctx.client),
          {
            incidentId: INCIDENT_A_ID,
            services: ['police'],
            expectedIncidentVersion: 1,
            idempotencyKey: 'wrong-jurisdiction-key-1',
            jurisdictionId: OTHER_JURISDICTION_ID,
          },
          makeAuthMetadata({ jurisdictionId: OTHER_JURISDICTION_ID })
        )
      ).rejects.toMatchObject({
        code: GrpcStatus.NOT_FOUND,
      });

      ctx.repo.seedIncident({
        id: INCIDENT_B_ID,
        jurisdictionId: JURISDICTION_ID,
        status: 'ai_analyzed',
        version: 1,
        callerLocation: { lat: 37.77, lng: -122.41 },
        aiRecommendedDispatch: ['police'],
        aiSummary: 'Unapproved incident',
        aiSeverity: 'medium',
      });

      await expect(
        unaryCall(
          ctx.client.triggerDispatch.bind(ctx.client),
          {
            incidentId: INCIDENT_B_ID,
            services: ['police'],
            expectedIncidentVersion: 1,
            idempotencyKey: 'unapproved-dispatch-key-1',
            jurisdictionId: JURISDICTION_ID,
          },
          operatorMetadata
        )
      ).rejects.toMatchObject({
        code: GrpcStatus.FAILED_PRECONDITION,
      });
    } finally {
      await ctx.close();
    }
  });

  it('enforces gRPC caller claims, RBAC roles, and jurisdiction match on TriggerDispatch while keeping Health unauthenticated', async () => {
    const ctx = await withIsolatedApp();
    try {
      seedStandardScenario(ctx.repo);
      ctx.finder.setCandidates([makeCandidate(RESPONDER_1_ID, UNIT_1_ID, PHONE_1)]);

      const healthRes = await unaryCall(ctx.health.check.bind(ctx.health), {
        service: 'orbit.dispatch.v1.DispatchService',
      });
      expect(healthRes.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVING);

      // Missing auth metadata -> UNAUTHENTICATED on all DispatchService RPCs
      await expect(
        unaryCall(ctx.client.triggerDispatch.bind(ctx.client), {
          incidentId: INCIDENT_A_ID,
          services: ['police'],
          expectedIncidentVersion: 1,
          idempotencyKey: 'unauth-trigger-001',
          jurisdictionId: JURISDICTION_ID,
        })
      ).rejects.toMatchObject({
        code: GrpcStatus.UNAUTHENTICATED,
      });

      await expect(
        unaryCall(ctx.client.acknowledgeAssignment.bind(ctx.client), {
          assignmentId: parseAssignmentId('66666666-6666-4666-8666-666666666666'),
          responderId: RESPONDER_1_ID,
          unitId: UNIT_1_ID,
          status: 'acknowledged',
          acknowledgedAt: '2026-12-20T00:00:10.000Z',
        })
      ).rejects.toMatchObject({
        code: GrpcStatus.UNAUTHENTICATED,
      });

      await expect(
        unaryCall(ctx.client.getActiveAssignment.bind(ctx.client), {
          responderId: RESPONDER_1_ID,
          unitId: UNIT_1_ID,
        })
      ).rejects.toMatchObject({
        code: GrpcStatus.UNAUTHENTICATED,
      });

      // Responder cannot call TriggerDispatch -> PERMISSION_DENIED
      await expect(
        unaryCall(
          ctx.client.triggerDispatch.bind(ctx.client),
          {
            incidentId: INCIDENT_A_ID,
            services: ['police'],
            expectedIncidentVersion: 1,
            idempotencyKey: 'responder-trigger-denied-001',
            jurisdictionId: JURISDICTION_ID,
          },
          makeAuthMetadata({ userId: RESPONDER_USER_ID, role: 'responder' })
        )
      ).rejects.toMatchObject({
        code: GrpcStatus.PERMISSION_DENIED,
      });

      // Cross-jurisdiction TriggerDispatch -> PERMISSION_DENIED
      await expect(
        unaryCall(
          ctx.client.triggerDispatch.bind(ctx.client),
          {
            incidentId: INCIDENT_A_ID,
            services: ['police'],
            expectedIncidentVersion: 1,
            idempotencyKey: 'cross-jur-trigger-denied-001',
            jurisdictionId: OTHER_JURISDICTION_ID,
          },
          makeAuthMetadata({ role: 'dispatcher', jurisdictionId: JURISDICTION_ID })
        )
      ).rejects.toMatchObject({
        code: GrpcStatus.PERMISSION_DENIED,
      });

      // Supervisor in matching jurisdiction succeeds on TriggerDispatch
      const supervisorDispatch = await unaryCall(
        ctx.client.triggerDispatch.bind(ctx.client),
        {
          incidentId: INCIDENT_A_ID,
          services: ['police'],
          expectedIncidentVersion: 1,
          idempotencyKey: 'supervisor-trigger-ok-001',
          jurisdictionId: JURISDICTION_ID,
        },
        makeAuthMetadata({ role: 'supervisor', jurisdictionId: JURISDICTION_ID })
      );
      expect(supervisorDispatch.coverage).toEqual([
        { serviceType: 'police', status: 'reserved', assignedUnitId: UNIT_1_ID },
      ]);

      // Admin can also call GetActiveAssignment
      const adminActive = await unaryCall(
        ctx.client.getActiveAssignment.bind(ctx.client),
        {
          responderId: RESPONDER_1_ID,
          unitId: UNIT_1_ID,
        },
        makeAuthMetadata({ role: 'admin', jurisdictionId: JURISDICTION_ID })
      );
      expect(adminActive.hasActive).toBe(true);
    } finally {
      await ctx.close();
    }
  });

  it('GrpcLocationCandidateFinder calls LocationService.FindNearestFreeCandidates over gRPC', async () => {
    const locationServer = new Server();
    locationServer.addService(locationV1.LocationServiceService, {
      ingestLocation(_call, callback) {
        callback(null, { accepted: true, rejectionReason: '', latestSeq: 1 });
      },
      findNearestFreeCandidates(call, callback) {
        expect(call.request.jurisdictionId).toBe(JURISDICTION_ID);
        expect(call.request.serviceType).toBe('police');
        expect(call.request.radiusMeters).toBe(25000);
        callback(null, {
          fallbackUsed: false,
          candidates: [
            {
              responderId: RESPONDER_1_ID,
              unitId: UNIT_1_ID,
              phoneNumber: PHONE_1,
              serviceType: 'police',
              lat: 37.7749,
              lng: -122.4194,
              distanceMeters: 420,
              observedAt: '2026-12-20T00:00:00.000Z',
            },
          ],
        });
      },
      computeRouteEta(_call, callback) {
        callback(null, {
          durationSeconds: 120,
          distanceMeters: 420,
          encodedPolyline: '',
          cached: false,
          approximate: false,
        });
      },
      setResponderDuty(_call, callback) {
        callback(null, {
          responderId: RESPONDER_1_ID,
          unitId: UNIT_1_ID,
          status: 'on-duty',
          updatedAt: '2026-12-20T00:00:00.000Z',
        });
      },
    });

    const port = await new Promise<number>((resolve, reject) => {
      locationServer.bindAsync(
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

    const finder = new GrpcLocationCandidateFinder({ address: `127.0.0.1:${port}` });
    try {
      const results = await finder.findNearestFreeCandidates({
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'police',
        targetLat: 37.7749,
        targetLng: -122.4194,
        radiusMeters: 25000,
        limit: 10,
        maxStalenessSeconds: 30,
        correlationId: 'corr-loc-lookup-1',
      });
      expect(results).toHaveLength(1);
      expect(results[0]?.unitId).toBe(UNIT_1_ID);
      expect(results[0]?.phoneNumber).toBe(PHONE_1);
    } finally {
      finder.close();
      await new Promise<void>((resolve) => {
        locationServer.tryShutdown(() => resolve());
      });
    }
  });

  it('PrismaDispatchRepository translates partial unique index P2002 to unit_conflict and writes outbox atomically', async () => {
    const outboxRows: unknown[] = [];
    let simulateActiveIndexConflict = false;
    let simulateServiceIndexConflict = false;
    let simulateExistingActiveService = false;
    let responderStatus: 'on-duty' | 'dispatched' | 'off-duty' = 'on-duty';
    const assignmentId = parseAssignmentId('66666666-6666-4666-8666-666666666666');

    const prismaStub: DispatchPrismaClient = {
      incident: {
        findFirst: async () => null,
      },
      dispatchAssignment: {
        findFirst: async () => null,
      },
      dispatchAttempt: {
        findUnique: async () => null,
      },
      $transaction: async (fn) => {
        const tx: DispatchPrismaTx = {
          $queryRaw: async (query) => {
            const sql = query.strings.join(' ');
            if (sql.includes('FROM incidents')) {
              return [
                {
                  id: INCIDENT_A_ID,
                  jurisdiction_id: JURISDICTION_ID,
                  status: 'approved',
                  version: 1,
                  caller_location: { lat: 37.77, lng: -122.41, address: '1 Main St' },
                  ai_recommended_dispatch: ['police'],
                  ai_summary: 'Test incident',
                  ai_severity: 'high',
                },
              ] as never;
            }
            return [
              {
                id: RESPONDER_1_ID,
                jurisdiction_id: JURISDICTION_ID,
                unit_id: UNIT_1_ID,
                service_type: 'police',
                phone_number: PHONE_1,
                status: responderStatus,
              },
            ] as never;
          },
          incident: {
            update: async () => ({}) as never,
          },
          responder: {
            update: async () => ({}) as never,
          },
          dispatchAssignment: {
            create: async () => {
              if (simulateServiceIndexConflict) {
                throw Object.assign(
                  new Error('Unique constraint failed on idx_active_incident_service'),
                  {
                    code: 'P2002',
                    meta: { target: ['incident_id', 'service_type'] },
                  }
                );
              }
              if (simulateActiveIndexConflict) {
                throw Object.assign(
                  new Error('Unique constraint failed on idx_active_assignment'),
                  {
                    code: 'P2002',
                    meta: { target: ['responder_id'] },
                  }
                );
              }
              return {
                id: assignmentId,
                incidentId: INCIDENT_A_ID,
                responderId: RESPONDER_1_ID,
                serviceType: 'police',
                status: 'reserved',
                notes: null,
                releasedAt: null,
                createdAt: fixedNow,
                updatedAt: fixedNow,
                responder: {
                  id: RESPONDER_1_ID,
                  jurisdictionId: JURISDICTION_ID,
                  unitId: UNIT_1_ID,
                  serviceType: 'police',
                  phoneNumber: PHONE_1,
                  status: 'on-duty',
                  createdAt: fixedNow,
                  updatedAt: fixedNow,
                },
                incident: {
                  id: INCIDENT_A_ID,
                  jurisdictionId: JURISDICTION_ID,
                  callId: null,
                  correlationId: null,
                  callerPhone: null,
                  callerLocation: { lat: 37.77, lng: -122.41, address: '1 Main St' },
                  transcript: null,
                  aiClassification: 'police',
                  aiSeverity: 'high',
                  aiSummary: 'Test incident',
                  aiRecommendedDispatch: ['police'],
                  aiStatus: 'completed',
                  aiNotes: null,
                  adminNotes: null,
                  status: 'approved',
                  version: 1,
                  createdAt: fixedNow,
                  updatedAt: fixedNow,
                },
              };
            },
            findFirst: async () =>
              simulateExistingActiveService
                ? ({
                    id: assignmentId,
                    incidentId: INCIDENT_A_ID,
                    responderId: RESPONDER_2_ID,
                    serviceType: 'police',
                    status: 'reserved',
                    notes: null,
                    releasedAt: null,
                    createdAt: fixedNow,
                    updatedAt: fixedNow,
                  } as never)
                : null,
            findUnique: async () => null,
            update: async () => ({}) as never,
          },
          dispatchAttempt: {
            findUnique: async () => null,
            findFirst: async () => null,
            create: async (args) => ({
              id: args.data.id ?? '77777777-7777-4777-8777-777777777777',
              assignmentId,
              provider: args.data.provider,
              providerCallId: null,
              targetPhone: args.data.targetPhone,
              idempotencyKey: args.data.idempotencyKey,
              status: 'pending',
              deadlineAt: fixedNow,
              errorMessage: null,
              createdAt: fixedNow,
              updatedAt: fixedNow,
            }),
            update: async () => ({}) as never,
          },
          outboxEvent: {
            create: async (args) => {
              const row = {
                id: args.data.id ?? '88888888-8888-4888-8888-888888888888',
                aggregateType: args.data.aggregateType,
                aggregateId: args.data.aggregateId,
                eventType: args.data.eventType,
                payload: args.data.payload as never,
                attempts: 0,
                leaseOwner: null,
                leaseUntil: null,
                publishedAt: null,
                createdAt: fixedNow,
              };
              outboxRows.push(row);
              return row;
            },
          },
        };
        return fn(tx);
      },
    };

    const prismaRepo = new PrismaDispatchRepository(prismaStub);
    const input = {
      incidentId: INCIDENT_A_ID,
      jurisdictionId: JURISDICTION_ID,
      expectedIncidentVersion: 1,
      responderId: RESPONDER_1_ID,
      unitId: UNIT_1_ID,
      serviceType: 'police' as const,
      targetPhone: PHONE_1,
      provider: 'vapi',
      idempotencyKey: parseIdempotencyKey('prisma-atomic-key-001'),
      deadlineAt: new Date(fixedNow.getTime() + 45_000),
      correlationId: parseCorrelationId('corr-prisma-dispatch-1'),
      now: fixedNow,
    };

    const reserved = await prismaRepo.reserveUnitAndCreateAttemptAtomic(input);
    expect(reserved.status).toBe('reserved');
    expect(outboxRows).toHaveLength(1);

    // Non-on-duty responder under FOR UPDATE lock is rejected as unit_conflict
    responderStatus = 'dispatched';
    expect(await prismaRepo.reserveUnitAndCreateAttemptAtomic(input)).toEqual({
      status: 'unit_conflict',
    });
    responderStatus = 'off-duty';
    expect(await prismaRepo.reserveUnitAndCreateAttemptAtomic(input)).toEqual({
      status: 'unit_conflict',
    });
    responderStatus = 'on-duty';

    // Existing active assignment for (incident_id, service_type) returns service_already_assigned
    simulateExistingActiveService = true;
    expect(await prismaRepo.reserveUnitAndCreateAttemptAtomic(input)).toEqual({
      status: 'service_already_assigned',
    });
    simulateExistingActiveService = false;

    // P2002 on idx_active_incident_service returns service_already_assigned
    simulateServiceIndexConflict = true;
    expect(await prismaRepo.reserveUnitAndCreateAttemptAtomic(input)).toEqual({
      status: 'service_already_assigned',
    });
    simulateServiceIndexConflict = false;

    // P2002 on idx_active_assignment returns unit_conflict
    simulateActiveIndexConflict = true;
    const conflicted = await prismaRepo.reserveUnitAndCreateAttemptAtomic(input);
    expect(conflicted).toEqual({ status: 'unit_conflict' });
  });

  it('prevents double-dispatching multiple units on concurrent requests for the same incident and service', async () => {
    const ctx = await withIsolatedApp();
    try {
      seedStandardScenario(ctx.repo);
      ctx.finder.setCandidates([
        makeCandidate(RESPONDER_1_ID, UNIT_1_ID, PHONE_1, 'police', 200),
        makeCandidate(RESPONDER_2_ID, UNIT_2_ID, PHONE_2, 'police', 400),
      ]);

      const operatorMetadata = makeAuthMetadata();
      const settled = await Promise.allSettled([
        unaryCall(
          ctx.client.triggerDispatch.bind(ctx.client),
          {
            incidentId: INCIDENT_A_ID,
            services: ['police'],
            expectedIncidentVersion: 1,
            idempotencyKey: 'same-incident-race-a-001',
            jurisdictionId: JURISDICTION_ID,
          },
          operatorMetadata
        ),
        unaryCall(
          ctx.client.triggerDispatch.bind(ctx.client),
          {
            incidentId: INCIDENT_A_ID,
            services: ['police'],
            expectedIncidentVersion: 1,
            idempotencyKey: 'same-incident-race-b-001',
            jurisdictionId: JURISDICTION_ID,
          },
          operatorMetadata
        ),
      ]);

      const fulfilled = settled.filter((r) => r.status === 'fulfilled');
      const rejected = settled.filter((r) => r.status === 'rejected');

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(fulfilled[0]?.value.coverage).toEqual([
        { serviceType: 'police', status: 'reserved', assignedUnitId: UNIT_1_ID },
      ]);
      expect(rejected[0]?.reason).toMatchObject({
        code: GrpcStatus.ALREADY_EXISTS,
      });

      const assignments = ctx.repo.listAssignments();
      expect(assignments).toHaveLength(1);
      expect(assignments[0]?.unitId).toBe(UNIT_1_ID);

      // UNIT_2 must not have been reserved or given an active assignment
      const unit2Active = await ctx.repo.getActiveAssignment({ unitId: UNIT_2_ID });
      expect(unit2Active).toBeNull();
    } finally {
      await ctx.close();
    }
  });

  it('rejects non-on-duty responder in InMemoryDispatchRepository as unit_conflict and falls back to next candidate', async () => {
    const ctx = await withIsolatedApp();
    try {
      seedStandardScenario(ctx.repo);
      ctx.repo.seedResponder({
        id: RESPONDER_1_ID,
        jurisdictionId: JURISDICTION_ID,
        unitId: UNIT_1_ID,
        serviceType: 'police',
        phoneNumber: PHONE_1,
        status: 'off-duty',
      });
      ctx.finder.setCandidates([
        makeCandidate(RESPONDER_1_ID, UNIT_1_ID, PHONE_1, 'police', 100),
        makeCandidate(RESPONDER_2_ID, UNIT_2_ID, PHONE_2, 'police', 500),
      ]);

      const response = await unaryCall(
        ctx.client.triggerDispatch.bind(ctx.client),
        {
          incidentId: INCIDENT_A_ID,
          services: ['police'],
          expectedIncidentVersion: 1,
          idempotencyKey: 'skip-off-duty-unit-001',
          jurisdictionId: JURISDICTION_ID,
        },
        makeAuthMetadata()
      );

      expect(response.coverage).toEqual([
        { serviceType: 'police', status: 'reserved', assignedUnitId: UNIT_2_ID },
      ]);
      expect(ctx.repo.listAssignments()).toHaveLength(1);
      expect(ctx.repo.listAssignments()[0]?.unitId).toBe(UNIT_2_ID);
    } finally {
      await ctx.close();
    }
  });

  it('allows owning responder to acknowledge with gateway fallback unitId === responderId while rejecting mismatched explicit unitId or different responderId', async () => {
    const ctx = await withIsolatedApp();
    try {
      seedStandardScenario(ctx.repo);
      ctx.finder.setCandidates([makeCandidate(RESPONDER_1_ID, UNIT_1_ID, PHONE_1)]);

      await unaryCall(
        ctx.client.triggerDispatch.bind(ctx.client),
        {
          incidentId: INCIDENT_A_ID,
          services: ['police'],
          expectedIncidentVersion: 1,
          idempotencyKey: 'ack-fallback-unit-001',
          jurisdictionId: JURISDICTION_ID,
        },
        makeAuthMetadata()
      );

      const responderMetadata = makeAuthMetadata({
        userId: RESPONDER_USER_ID,
        role: 'responder',
      });
      const active = await unaryCall(
        ctx.client.getActiveAssignment.bind(ctx.client),
        { responderId: RESPONDER_1_ID, unitId: UNIT_1_ID },
        responderMetadata
      );
      const assignmentId = parseAssignmentId(active.assignment?.assignmentId ?? '');

      // Different responder passing unitId === their own responderId -> PERMISSION_DENIED
      await expect(
        unaryCall(
          ctx.client.acknowledgeAssignment.bind(ctx.client),
          {
            assignmentId,
            responderId: RESPONDER_2_ID,
            unitId: RESPONDER_2_ID,
            status: 'acknowledged',
            acknowledgedAt: '2026-12-20T00:00:10.000Z',
          },
          responderMetadata
        )
      ).rejects.toMatchObject({ code: GrpcStatus.PERMISSION_DENIED });

      // Owning responder passing mismatched explicit unitId -> PERMISSION_DENIED
      await expect(
        unaryCall(
          ctx.client.acknowledgeAssignment.bind(ctx.client),
          {
            assignmentId,
            responderId: RESPONDER_1_ID,
            unitId: UNIT_2_ID,
            status: 'acknowledged',
            acknowledgedAt: '2026-12-20T00:00:10.000Z',
          },
          responderMetadata
        )
      ).rejects.toMatchObject({ code: GrpcStatus.PERMISSION_DENIED });

      // Owning responder with fallback unitId === responderId succeeds
      const ackRes = await unaryCall(
        ctx.client.acknowledgeAssignment.bind(ctx.client),
        {
          assignmentId,
          responderId: RESPONDER_1_ID,
          unitId: RESPONDER_1_ID,
          status: 'acknowledged',
          acknowledgedAt: '2026-12-20T00:00:10.000Z',
        },
        responderMetadata
      );
      expect(ackRes.assignment?.status).toBe('acknowledged');
      expect(ackRes.assignment?.unitId).toBe(UNIT_1_ID);

      // Verify identical ownership rules in PrismaDispatchRepository
      let persistedStatus = 'reserved';
      const assignmentRow = {
        id: assignmentId,
        incidentId: INCIDENT_A_ID,
        responderId: RESPONDER_1_ID,
        serviceType: 'police',
        status: persistedStatus,
        notes: null,
        releasedAt: null,
        createdAt: fixedNow,
        updatedAt: fixedNow,
        responder: {
          id: RESPONDER_1_ID,
          jurisdictionId: JURISDICTION_ID,
          unitId: UNIT_1_ID,
          serviceType: 'police',
          phoneNumber: PHONE_1,
          status: 'dispatched',
          createdAt: fixedNow,
          updatedAt: fixedNow,
        },
        incident: {
          id: INCIDENT_A_ID,
          jurisdictionId: JURISDICTION_ID,
          callId: null,
          correlationId: null,
          callerPhone: null,
          callerLocation: { lat: 37.77, lng: -122.41, address: '1 Main St' },
          transcript: null,
          aiClassification: 'police',
          aiSeverity: 'high',
          aiSummary: 'Test incident',
          aiRecommendedDispatch: ['police'],
          aiStatus: 'completed',
          aiNotes: null,
          adminNotes: null,
          status: 'dispatched',
          version: 1,
          createdAt: fixedNow,
          updatedAt: fixedNow,
        },
      };

      const prismaStub: DispatchPrismaClient = {
        incident: { findFirst: async () => null },
        dispatchAssignment: { findFirst: async () => null },
        dispatchAttempt: { findUnique: async () => null },
        $transaction: async (fn) => {
          const tx: DispatchPrismaTx = {
            $queryRaw: async () => [] as never,
            incident: { update: async () => ({}) as never },
            responder: { update: async () => ({}) as never },
            dispatchAssignment: {
              create: async () => ({}) as never,
              findFirst: async () => null,
              findUnique: async () => ({ ...assignmentRow, status: persistedStatus }),
              update: async (args) => {
                persistedStatus = String(args.data.status);
                return { ...assignmentRow, status: persistedStatus };
              },
            },
            dispatchAttempt: {
              findUnique: async () => null,
              findFirst: async () => null,
              create: async () => ({}) as never,
              update: async () => ({}) as never,
            },
            outboxEvent: {
              create: async (args) => ({
                id: args.data.id ?? '88888888-8888-4888-8888-888888888888',
                aggregateType: args.data.aggregateType,
                aggregateId: args.data.aggregateId,
                eventType: args.data.eventType,
                payload: args.data.payload as never,
                attempts: 0,
                leaseOwner: null,
                leaseUntil: null,
                publishedAt: null,
                createdAt: fixedNow,
              }),
            },
          };
          return fn(tx);
        },
      };

      const prismaRepo = new PrismaDispatchRepository(prismaStub);
      const baseAck = {
        assignmentId,
        nextStatus: 'acknowledged' as const,
        acknowledgedAt: fixedNow,
        correlationId: parseCorrelationId('corr-prisma-ack-fallback'),
      };

      expect(
        await prismaRepo.acknowledgeAssignmentAtomic({
          ...baseAck,
          responderId: RESPONDER_2_ID,
          unitId: parseUnitId(RESPONDER_2_ID),
        })
      ).toEqual({ status: 'forbidden' });

      expect(
        await prismaRepo.acknowledgeAssignmentAtomic({
          ...baseAck,
          responderId: RESPONDER_1_ID,
          unitId: UNIT_2_ID,
        })
      ).toEqual({ status: 'forbidden' });

      const prismaOk = await prismaRepo.acknowledgeAssignmentAtomic({
        ...baseAck,
        responderId: RESPONDER_1_ID,
        unitId: parseUnitId(RESPONDER_1_ID),
      });
      expect(prismaOk.status).toBe('acknowledged');
    } finally {
      await ctx.close();
    }
  });
});
