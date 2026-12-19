import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createGrpcClaimsMetadata } from '@orbit/auth-middleware';
import {
  IncidentApprovedEventV1Schema,
  IncidentRejectedEventV1Schema,
  IncidentResolvedEventV1Schema,
  parseAssignmentId,
  parseCorrelationId,
  parseIncidentId,
  parseJurisdictionId,
  parseResponderId,
  parseUnitId,
  parseUserId,
  type IncidentStatus,
  type JurisdictionId,
  type ServiceType,
  type UserId,
  type UserRole,
} from '@orbit/contracts';
import { createLogger } from '@orbit/observability';
import {
  GrpcStatus,
  Metadata,
  ServerCredentials,
  credentials,
  healthV1,
  incidentV1,
  type ServiceError,
} from '@orbit/proto';
import {
  InMemoryIncidentRepository,
  PrismaIncidentRepository,
  createIncidentGrpcApp,
  decodeIncidentCursor,
  encodeIncidentCursor,
  loadIncidentServiceConfig,
  type IncidentGrpcApp,
  type IncidentPrismaClient,
  type IncidentPrismaTx,
  type IncidentRecord,
  type IncidentServiceConfig,
} from '../src/app.js';

const JUR_A = parseJurisdictionId('11111111-1111-4111-8111-111111111111');
const JUR_B = parseJurisdictionId('22222222-2222-4222-8222-222222222222');
const DISPATCHER_ID = parseUserId('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
const RESPONDER_USER_ID = parseUserId('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
const RESPONDER_ID = parseResponderId('cccccccc-cccc-4ccc-8ccc-cccccccccccc');
const ASSIGNMENT_ID = parseAssignmentId('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
const UNIT_ID = parseUnitId('AMB-01');

const INC_1 = parseIncidentId('00000001-0000-4000-8000-000000000001');
const INC_2 = parseIncidentId('00000002-0000-4000-8000-000000000002');
const INC_3 = parseIncidentId('00000003-0000-4000-8000-000000000003');
const INC_4 = parseIncidentId('00000004-0000-4000-8000-000000000004');
const INC_5 = parseIncidentId('00000005-0000-4000-8000-000000000005');
const INC_6_OTHER_JUR = parseIncidentId('00000006-0000-4000-8000-000000000006');
const INC_NO_DISPATCH = parseIncidentId('00000007-0000-4000-8000-000000000007');
const INC_MISSING = parseIncidentId('99999999-9999-4999-8999-999999999999');

const FIXED_NOW = new Date('2026-12-20T10:00:00.000Z');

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

function makeAuthMetadata(options?: {
  readonly userId?: UserId;
  readonly role?: UserRole;
  readonly jurisdictionId?: JurisdictionId;
  readonly correlationId?: string;
}): Metadata {
  return createGrpcClaimsMetadata(
    {
      userId: options?.userId ?? DISPATCHER_ID,
      userRole: options?.role ?? 'dispatcher',
      jurisdictionId: options?.jurisdictionId ?? JUR_A,
    },
    options?.correlationId ?? 'corr-incident-test-001'
  );
}

function makeIncidentRecord(
  overrides: Partial<IncidentRecord> & { readonly id: IncidentRecord['id'] }
): IncidentRecord {
  const createdAt = overrides.createdAt ?? new Date('2026-12-20T09:00:00.000Z');
  return {
    jurisdictionId: JUR_A,
    callId: `call-${overrides.id.slice(0, 8)}`,
    correlationId: parseCorrelationId(`corr-${overrides.id.slice(0, 8)}`),
    callerPhone: '+14155550100',
    callerLocation: { lat: 12.9716, lng: 77.5946, address: 'MG Road, Bengaluru' },
    transcript: 'Emergency caller reports medical distress.',
    aiClassification: 'ambulance',
    aiSeverity: 'high',
    aiSummary: 'Medical emergency requiring ambulance.',
    aiRecommendedDispatch: ['ambulance'],
    aiNotes: 'Caller conscious.',
    aiStatus: 'completed',
    status: 'ai_analyzed',
    adminNotes: null,
    version: 1,
    createdAt,
    updatedAt: createdAt,
    assignments: [],
    ...overrides,
  };
}

function seedBaseIncidents(repo: InMemoryIncidentRepository): void {
  // Tie on createdAt between INC_2 and INC_3 to test deterministic DESC (createdAt, id) tie-breaking.
  repo.seedIncident(
    makeIncidentRecord({
      id: INC_1,
      status: 'new',
      aiStatus: 'pending',
      createdAt: new Date('2026-12-20T08:00:00.000Z'),
    })
  );
  repo.seedIncident(
    makeIncidentRecord({
      id: INC_2,
      status: 'ai_analyzed',
      createdAt: new Date('2026-12-20T08:30:00.000Z'),
    })
  );
  repo.seedIncident(
    makeIncidentRecord({
      id: INC_3,
      status: 'ai_analyzed',
      createdAt: new Date('2026-12-20T08:30:00.000Z'),
    })
  );
  repo.seedIncident(
    makeIncidentRecord({
      id: INC_4,
      status: 'dispatched',
      createdAt: new Date('2026-12-20T09:00:00.000Z'),
      assignments: [
        {
          id: ASSIGNMENT_ID,
          responderId: RESPONDER_ID,
          unitId: UNIT_ID,
          serviceType: 'ambulance',
          status: 'dispatched',
          createdAt: new Date('2026-12-20T09:05:00.000Z'),
          releasedAt: null,
        },
      ],
    })
  );
  repo.seedIncident(
    makeIncidentRecord({
      id: INC_5,
      status: 'resolved',
      createdAt: new Date('2026-12-20T09:30:00.000Z'),
    })
  );
  repo.seedIncident(
    makeIncidentRecord({
      id: INC_6_OTHER_JUR,
      jurisdictionId: JUR_B,
      status: 'ai_analyzed',
      createdAt: new Date('2026-12-20T09:45:00.000Z'),
    })
  );
}

describe('@orbit/incident-service gRPC microservice', () => {
  let config: IncidentServiceConfig;
  let repository: InMemoryIncidentRepository;
  let app: IncidentGrpcApp;
  let incidentClient: incidentV1.IncidentServiceClient;
  let healthClient: healthV1.HealthClient;
  let logLines: string[];

  beforeAll(async () => {
    logLines = [];
    const logDestination = new Writable({
      write(chunk, _encoding, callback) {
        logLines.push(chunk.toString());
        callback();
      },
    });

    config = loadIncidentServiceConfig({
      GRPC_HOST: '127.0.0.1',
      GRPC_PORT: '0',
      DEFAULT_PAGE_LIMIT: '25',
      MAX_PAGE_LIMIT: '100',
    });

    repository = new InMemoryIncidentRepository();
    seedBaseIncidents(repository);

    app = createIncidentGrpcApp({
      config,
      repository,
      logger: createLogger({
        service: 'incident-service-test',
        level: 'info',
        destination: logDestination,
      }),
      now: () => FIXED_NOW,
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
    incidentClient = new incidentV1.IncidentServiceClient(target, credentials.createInsecure());
    healthClient = new healthV1.HealthClient(target, credentials.createInsecure());
  });

  beforeEach(() => {
    logLines = [];
  });

  afterAll(async () => {
    incidentClient.close();
    healthClient.close();
    await app.shutdown();
  });

  it('validates config defaults and constraints', () => {
    const defaults = loadIncidentServiceConfig({});
    expect(defaults).toEqual({
      grpcHost: '0.0.0.0',
      grpcPort: 50053,
      databaseUrl: undefined,
      defaultPageLimit: 25,
      maxPageLimit: 100,
    });

    expect(() =>
      loadIncidentServiceConfig({ DEFAULT_PAGE_LIMIT: '50', MAX_PAGE_LIMIT: '20' })
    ).toThrow();
    expect(() => loadIncidentServiceConfig({ GRPC_PORT: '70000' })).toThrow();
    expect(() => loadIncidentServiceConfig({ MAX_PAGE_LIMIT: '101' })).toThrow();
  });

  it('encodes and decodes opaque cursors and rejects malformed values', () => {
    const encoded = encodeIncidentCursor({
      createdAtIso: '2026-12-20T08:30:00.000Z',
      id: INC_3,
    });
    expect(decodeIncidentCursor(encoded)).toEqual({
      createdAtIso: '2026-12-20T08:30:00.000Z',
      id: INC_3,
    });

    const invalidInputs = [
      '',
      'not!base64',
      Buffer.from('not-json', 'utf8').toString('base64url'),
      Buffer.from(JSON.stringify({ createdAtIso: 'bad-date', id: INC_3 })).toString('base64url'),
      Buffer.from(
        JSON.stringify({ createdAtIso: '2026-12-20T08:30:00.000Z', id: 'nope' })
      ).toString('base64url'),
      Buffer.from(
        JSON.stringify({
          createdAtIso: '2026-12-20T08:30:00.000Z',
          id: INC_3,
          extra: true,
        })
      ).toString('base64url'),
    ];

    for (const bad of invalidInputs) {
      expect(() => decodeIncidentCursor(bad)).toThrowError(/cursor/i);
    }
  });

  it('Health.Check reports SERVING, SERVICE_UNKNOWN, and NOT_SERVING', async () => {
    const defaultHealth = await unaryCall(healthClient.check.bind(healthClient), {
      service: '',
    });
    expect(defaultHealth.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVING);

    const svcHealth = await unaryCall(healthClient.check.bind(healthClient), {
      service: 'orbit.incident.v1.IncidentService',
    });
    expect(svcHealth.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVING);

    const unknownHealth = await unaryCall(healthClient.check.bind(healthClient), {
      service: 'orbit.other.v1.Unknown',
    });
    expect(unknownHealth.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVICE_UNKNOWN);

    const unhealthyApp = createIncidentGrpcApp({
      config,
      repository: new InMemoryIncidentRepository(),
      logger: createLogger({ service: 'incident-unhealthy', level: 'silent' }),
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
        service: 'orbit.incident.v1.IncidentService',
      });
      expect(res.status).toBe(healthV1.HealthCheckResponse_ServingStatus.NOT_SERVING);
    } finally {
      unhealthyHealthClient.close();
      await unhealthyApp.shutdown();
    }
  });

  it('enforces authentication, RBAC role allowlist, and actor identity checks', async () => {
    await expect(
      unaryCall(incidentClient.listIncidents.bind(incidentClient), {
        jurisdictionId: JUR_A,
        statuses: [],
        limit: 10,
        cursor: '',
      })
    ).rejects.toMatchObject({ code: GrpcStatus.UNAUTHENTICATED });

    const responderMeta = makeAuthMetadata({ userId: RESPONDER_USER_ID, role: 'responder' });
    await expect(
      unaryCall(
        incidentClient.listIncidents.bind(incidentClient),
        { jurisdictionId: JUR_A, statuses: [], limit: 10, cursor: '' },
        responderMeta
      )
    ).rejects.toMatchObject({ code: GrpcStatus.PERMISSION_DENIED });

    await expect(
      unaryCall(
        incidentClient.approveIncident.bind(incidentClient),
        {
          incidentId: INC_2,
          jurisdictionId: JUR_A,
          expectedVersion: 1,
          notes: 'nope',
          dispatchServices: ['ambulance'],
          actorId: RESPONDER_USER_ID,
        },
        responderMeta
      )
    ).rejects.toMatchObject({ code: GrpcStatus.PERMISSION_DENIED });

    await expect(
      unaryCall(
        incidentClient.approveIncident.bind(incidentClient),
        {
          incidentId: INC_2,
          jurisdictionId: JUR_A,
          expectedVersion: 1,
          notes: 'spoofed actor',
          dispatchServices: ['ambulance'],
          actorId: RESPONDER_USER_ID,
        },
        makeAuthMetadata({ userId: DISPATCHER_ID, role: 'dispatcher' })
      )
    ).rejects.toMatchObject({ code: GrpcStatus.PERMISSION_DENIED });
  });

  it('paginates with keyset cursors across multiple pages with deterministic tie-breaking and no duplicates', async () => {
    const authMeta = makeAuthMetadata({ correlationId: 'corr-page-001' });

    const page1 = await unaryCall(
      incidentClient.listIncidents.bind(incidentClient),
      { jurisdictionId: JUR_A, statuses: [], limit: 2, cursor: '' },
      authMeta
    );
    expect(page1.incidents.map((item) => item.id)).toEqual([INC_5, INC_4]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor.length).toBeGreaterThan(0);

    const page2 = await unaryCall(
      incidentClient.listIncidents.bind(incidentClient),
      { jurisdictionId: JUR_A, statuses: [], limit: 2, cursor: page1.nextCursor },
      authMeta
    );
    // INC_3 and INC_2 share createdAt -> sorted by id DESC
    expect(page2.incidents.map((item) => item.id)).toEqual([INC_3, INC_2]);
    expect(page2.hasMore).toBe(true);
    expect(page2.nextCursor.length).toBeGreaterThan(0);

    const page3 = await unaryCall(
      incidentClient.listIncidents.bind(incidentClient),
      { jurisdictionId: JUR_A, statuses: [], limit: 2, cursor: page2.nextCursor },
      authMeta
    );
    expect(page3.incidents.map((item) => item.id)).toEqual([INC_1]);
    expect(page3.hasMore).toBe(false);
    expect(page3.nextCursor).toBe('');

    const allIds = [...page1.incidents, ...page2.incidents, ...page3.incidents].map((i) => i.id);
    expect(new Set(allIds).size).toBe(allIds.length);
    expect(allIds).not.toContain(INC_6_OTHER_JUR);
    expect(logLines.join('')).toContain('corr-page-001');

    await expect(
      unaryCall(
        incidentClient.listIncidents.bind(incidentClient),
        { jurisdictionId: JUR_A, statuses: [], limit: 2, cursor: '%%%bad-cursor%%%' },
        authMeta
      )
    ).rejects.toMatchObject({ code: GrpcStatus.INVALID_ARGUMENT });
  });

  it('filters incidents by status and enforces cross-jurisdiction isolation', async () => {
    const authMeta = makeAuthMetadata();

    const filtered = await unaryCall(
      incidentClient.listIncidents.bind(incidentClient),
      { jurisdictionId: JUR_A, statuses: ['ai_analyzed'], limit: 10, cursor: '' },
      authMeta
    );
    expect(filtered.incidents.map((i) => i.id)).toEqual([INC_3, INC_2]);
    expect(filtered.hasMore).toBe(false);

    // Requesting another jurisdiction explicitly -> PERMISSION_DENIED
    await expect(
      unaryCall(
        incidentClient.listIncidents.bind(incidentClient),
        { jurisdictionId: JUR_B, statuses: [], limit: 10, cursor: '' },
        authMeta
      )
    ).rejects.toMatchObject({ code: GrpcStatus.PERMISSION_DENIED });

    // Fetching an incident owned by another jurisdiction -> NOT_FOUND
    await expect(
      unaryCall(
        incidentClient.getIncident.bind(incidentClient),
        { incidentId: INC_6_OTHER_JUR, jurisdictionId: JUR_A },
        authMeta
      )
    ).rejects.toMatchObject({ code: GrpcStatus.NOT_FOUND });

    // Valid GetIncident returns detail with assignments
    const detail = await unaryCall(
      incidentClient.getIncident.bind(incidentClient),
      { incidentId: INC_4, jurisdictionId: JUR_A },
      authMeta
    );
    expect(detail.incident?.id).toBe(INC_4);
    expect(detail.incident?.assignments).toEqual([
      {
        id: ASSIGNMENT_ID,
        responderId: RESPONDER_ID,
        unitId: UNIT_ID,
        serviceType: 'ambulance',
        status: 'dispatched',
        createdAt: '2026-12-20T09:05:00.000Z',
        releasedAt: '',
      },
    ]);
  });

  it('approves, rejects, and resolves incidents atomically with schema-validated outbox events and audit logs', async () => {
    const localRepo = new InMemoryIncidentRepository();
    seedBaseIncidents(localRepo);
    localRepo.seedIncident(
      makeIncidentRecord({
        id: INC_NO_DISPATCH,
        status: 'ai_analyzed',
        aiRecommendedDispatch: [],
      })
    );

    const localApp = createIncidentGrpcApp({
      config,
      repository: localRepo,
      logger: createLogger({ service: 'incident-mutations-test', level: 'silent' }),
      now: () => FIXED_NOW,
    });

    const port = await new Promise<number>((resolve, reject) => {
      localApp.server.bindAsync(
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

    const client = new incidentV1.IncidentServiceClient(
      `127.0.0.1:${port}`,
      credentials.createInsecure()
    );
    const meta = makeAuthMetadata({ correlationId: 'corr-mutations-001' });

    try {
      // Approve with explicit dispatchServices
      const approved = await unaryCall(
        client.approveIncident.bind(client),
        {
          incidentId: INC_2,
          jurisdictionId: JUR_A,
          expectedVersion: 1,
          notes: 'Dispatch fire and ambulance',
          dispatchServices: ['fire', 'ambulance'],
          actorId: DISPATCHER_ID,
        },
        meta
      );
      expect(approved.incident?.status).toBe('approved');
      expect(approved.incident?.version).toBe(2);
      expect(approved.incident?.aiRecommendedDispatch).toEqual(['fire', 'ambulance']);
      expect(approved.incident?.adminNotes).toBe('Dispatch fire and ambulance');

      // Approve with empty dispatchServices falls back to aiRecommendedDispatch
      const approvedDefault = await unaryCall(
        client.approveIncident.bind(client),
        {
          incidentId: INC_3,
          jurisdictionId: JUR_A,
          expectedVersion: 1,
          notes: '',
          dispatchServices: [],
          actorId: DISPATCHER_ID,
        },
        meta
      );
      expect(approvedDefault.incident?.status).toBe('approved');
      expect(approvedDefault.incident?.aiRecommendedDispatch).toEqual(['ambulance']);

      // Approve with neither requested nor AI recommended dispatch -> INVALID_ARGUMENT
      await expect(
        unaryCall(
          client.approveIncident.bind(client),
          {
            incidentId: INC_NO_DISPATCH,
            jurisdictionId: JUR_A,
            expectedVersion: 1,
            notes: 'Missing services',
            dispatchServices: [],
            actorId: DISPATCHER_ID,
          },
          meta
        )
      ).rejects.toMatchObject({ code: GrpcStatus.INVALID_ARGUMENT });

      // OCC conflict -> ABORTED
      await expect(
        unaryCall(
          client.approveIncident.bind(client),
          {
            incidentId: INC_2,
            jurisdictionId: JUR_A,
            expectedVersion: 1,
            notes: 'stale write',
            dispatchServices: ['police'],
            actorId: DISPATCHER_ID,
          },
          meta
        )
      ).rejects.toMatchObject({ code: GrpcStatus.ABORTED });

      // Reject requires non-empty reason -> INVALID_ARGUMENT
      await expect(
        unaryCall(
          client.rejectIncident.bind(client),
          {
            incidentId: INC_1,
            jurisdictionId: JUR_A,
            expectedVersion: 1,
            reason: '   ',
            actorId: DISPATCHER_ID,
          },
          meta
        )
      ).rejects.toMatchObject({ code: GrpcStatus.INVALID_ARGUMENT });

      // Invalid state transition -> FAILED_PRECONDITION (new -> approved is disallowed)
      await expect(
        unaryCall(
          client.approveIncident.bind(client),
          {
            incidentId: INC_1,
            jurisdictionId: JUR_A,
            expectedVersion: 1,
            notes: 'skip ai',
            dispatchServices: ['police'],
            actorId: DISPATCHER_ID,
          },
          meta
        )
      ).rejects.toMatchObject({ code: GrpcStatus.FAILED_PRECONDITION });

      // Reject valid incident (new -> rejected)
      const rejected = await unaryCall(
        client.rejectIncident.bind(client),
        {
          incidentId: INC_1,
          jurisdictionId: JUR_A,
          expectedVersion: 1,
          reason: 'Confirmed duplicate prank call',
          actorId: DISPATCHER_ID,
        },
        meta
      );
      expect(rejected.incident?.status).toBe('rejected');
      expect(rejected.incident?.version).toBe(2);
      expect(rejected.incident?.adminNotes).toBe('Confirmed duplicate prank call');

      // Invalid transition (resolved -> rejected) -> FAILED_PRECONDITION
      await expect(
        unaryCall(
          client.rejectIncident.bind(client),
          {
            incidentId: INC_5,
            jurisdictionId: JUR_A,
            expectedVersion: 1,
            reason: 'cannot reject resolved',
            actorId: DISPATCHER_ID,
          },
          meta
        )
      ).rejects.toMatchObject({ code: GrpcStatus.FAILED_PRECONDITION });

      // Resolve valid incident (dispatched -> resolved)
      const resolved = await unaryCall(
        client.resolveIncident.bind(client),
        {
          incidentId: INC_4,
          jurisdictionId: JUR_A,
          expectedVersion: 1,
          resolutionNotes: 'Patient transported safely',
          actorId: DISPATCHER_ID,
        },
        meta
      );
      expect(resolved.incident?.status).toBe('resolved');
      expect(resolved.incident?.version).toBe(2);
      expect(resolved.incident?.adminNotes).toBe('Patient transported safely');

      // Missing / cross-jurisdiction mutation -> NOT_FOUND
      await expect(
        unaryCall(
          client.resolveIncident.bind(client),
          {
            incidentId: INC_MISSING,
            jurisdictionId: JUR_A,
            expectedVersion: 1,
            resolutionNotes: 'missing',
            actorId: DISPATCHER_ID,
          },
          meta
        )
      ).rejects.toMatchObject({ code: GrpcStatus.NOT_FOUND });

      await expect(
        unaryCall(
          client.rejectIncident.bind(client),
          {
            incidentId: INC_6_OTHER_JUR,
            jurisdictionId: JUR_A,
            expectedVersion: 1,
            reason: 'cross jur attempt',
            actorId: DISPATCHER_ID,
          },
          meta
        )
      ).rejects.toMatchObject({ code: GrpcStatus.NOT_FOUND });

      // Verify exact audit log & outbox event entries (4 successful transitions only)
      const auditLogs = localRepo.getAuditLogs();
      expect(auditLogs.map((a) => a.action)).toEqual([
        'incident.approved',
        'incident.approved',
        'incident.rejected',
        'incident.resolved',
      ]);

      const outboxEvents = localRepo.getOutboxEvents();
      expect(outboxEvents).toHaveLength(4);
      expect(IncidentApprovedEventV1Schema.parse(outboxEvents[0]?.payload)).toMatchObject({
        eventType: 'incident.approved',
        correlationId: 'corr-mutations-001',
        jurisdictionId: JUR_A,
        payload: {
          incidentId: INC_2,
          approvedBy: DISPATCHER_ID,
          version: 2,
          dispatchServices: ['fire', 'ambulance'],
          notes: 'Dispatch fire and ambulance',
        },
      });
      expect(IncidentApprovedEventV1Schema.parse(outboxEvents[1]?.payload)).toMatchObject({
        eventType: 'incident.approved',
        payload: {
          incidentId: INC_3,
          version: 2,
          dispatchServices: ['ambulance'],
          notes: null,
        },
      });
      expect(IncidentRejectedEventV1Schema.parse(outboxEvents[2]?.payload)).toMatchObject({
        eventType: 'incident.rejected',
        payload: {
          incidentId: INC_1,
          rejectedBy: DISPATCHER_ID,
          version: 2,
          reason: 'Confirmed duplicate prank call',
        },
      });
      expect(IncidentResolvedEventV1Schema.parse(outboxEvents[3]?.payload)).toMatchObject({
        eventType: 'incident.resolved',
        payload: {
          incidentId: INC_4,
          resolvedBy: DISPATCHER_ID,
          version: 2,
          notes: 'Patient transported safely',
        },
      });
    } finally {
      client.close();
      await localApp.shutdown();
    }
  });

  it('PrismaIncidentRepository performs conditional OCC update, audit log, and outbox insert in one transaction', async () => {
    const rowState = {
      id: INC_2,
      jurisdictionId: JUR_A,
      callId: 'call-prisma-1',
      correlationId: 'corr-prisma-1',
      callerPhone: '+14155550199',
      callerLocation: { lat: 12.97, lng: 77.59, address: 'Brigade Road' },
      transcript: 'Fire reported.',
      aiClassification: 'fire',
      aiSeverity: 'critical',
      aiSummary: 'Building fire.',
      aiRecommendedDispatch: ['fire'] as ServiceType[],
      aiNotes: 'Evacuating',
      aiStatus: 'completed',
      adminNotes: null as string | null,
      status: 'ai_analyzed' as IncidentStatus,
      version: 1,
      createdAt: new Date('2026-12-20T08:00:00.000Z'),
      updatedAt: new Date('2026-12-20T08:00:00.000Z'),
      assignments: [],
    };

    const recordedAudit: unknown[] = [];
    const recordedOutbox: unknown[] = [];
    const capturedUpdateWhere: unknown[] = [];
    const capturedFindManyArgs: unknown[] = [];
    let simulateConcurrentRace = false;

    const prismaStub: IncidentPrismaClient = {
      incident: {
        findMany: async (args) => {
          capturedFindManyArgs.push(args);
          return [rowState];
        },
        findFirst: async (args) => {
          if (args.where?.id === rowState.id && args.where?.jurisdictionId === JUR_A) {
            return { ...rowState };
          }
          return null;
        },
      },
      $transaction: async (fn) => {
        const tx: IncidentPrismaTx = {
          incident: {
            findFirst: async (args) => {
              if (args.where?.id === rowState.id && args.where?.jurisdictionId === JUR_A) {
                return { ...rowState };
              }
              return null;
            },
            updateMany: async (args) => {
              capturedUpdateWhere.push(args.where);
              if (simulateConcurrentRace) {
                rowState.version += 1;
                return { count: 0 };
              }
              if (
                args.where?.id === rowState.id &&
                args.where?.jurisdictionId === rowState.jurisdictionId &&
                args.where?.version === rowState.version
              ) {
                if (typeof args.data.status === 'string') {
                  rowState.status = args.data.status as IncidentStatus;
                }
                if (typeof args.data.adminNotes === 'string' || args.data.adminNotes === null) {
                  rowState.adminNotes = args.data.adminNotes;
                }
                rowState.version += 1;
                rowState.updatedAt =
                  args.data.updatedAt instanceof Date ? args.data.updatedAt : FIXED_NOW;
                return { count: 1 };
              }
              return { count: 0 };
            },
          },
          auditLog: {
            create: async (args) => {
              recordedAudit.push(args.data);
              return {
                id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
                actorId: args.data.actorId ?? null,
                actorRole: args.data.actorRole ?? null,
                action: args.data.action,
                entityType: args.data.entityType,
                entityId: args.data.entityId,
                metadata: args.data.metadata ?? null,
                createdAt: FIXED_NOW,
              };
            },
          },
          outboxEvent: {
            create: async (args) => {
              recordedOutbox.push(args.data);
              return {
                id: args.data.id ?? 'ffffffff-ffff-4fff-8fff-ffffffffffff',
                aggregateType: args.data.aggregateType,
                aggregateId: args.data.aggregateId,
                eventType: args.data.eventType,
                payload: args.data.payload,
                attempts: 0,
                leaseOwner: null,
                leaseUntil: null,
                publishedAt: null,
                createdAt: FIXED_NOW,
              };
            },
          },
        };
        return fn(tx);
      },
    };

    const prismaRepo = new PrismaIncidentRepository(prismaStub);

    const listResult = await prismaRepo.listIncidents({
      jurisdictionId: JUR_A,
      statuses: ['ai_analyzed'],
      limit: 1,
      cursor: { createdAtIso: '2026-12-20T09:00:00.000Z', id: INC_4 },
    });
    expect(listResult.incidents).toHaveLength(1);
    expect(listResult.hasMore).toBe(false);
    expect(capturedFindManyArgs[0]).toMatchObject({
      take: 2,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });

    const updated = await prismaRepo.transitionIncidentAtomic({
      incidentId: INC_2,
      jurisdictionId: JUR_A,
      expectedVersion: 1,
      now: FIXED_NOW,
      prepare: (current) => ({
        nextStatus: 'approved',
        adminNotes: 'Approved via prisma test',
        aiRecommendedDispatch: ['fire'],
        auditLog: {
          actorId: DISPATCHER_ID,
          actorRole: 'dispatcher',
          action: 'incident.approved',
          entityType: 'incident',
          entityId: current.id,
          metadata: { from: current.status, to: 'approved' },
          createdAt: FIXED_NOW,
        },
        outboxEvent: {
          id: '12345678-1234-4234-8234-123456789012',
          aggregateType: 'incident',
          aggregateId: current.id,
          eventType: 'incident.approved',
          payload: { ok: true },
        },
      }),
    });

    expect(updated.status).toBe('updated');
    expect(capturedUpdateWhere[0]).toEqual({
      id: INC_2,
      jurisdictionId: JUR_A,
      version: 1,
      status: 'ai_analyzed',
    });
    expect(recordedAudit).toHaveLength(1);
    expect(recordedOutbox).toHaveLength(1);

    // Simulate concurrent winner bumping version before updateMany executes
    simulateConcurrentRace = true;
    const conflict = await prismaRepo.transitionIncidentAtomic({
      incidentId: INC_2,
      jurisdictionId: JUR_A,
      expectedVersion: 2,
      now: FIXED_NOW,
      prepare: (current) => ({
        nextStatus: 'rejected',
        adminNotes: 'Should not persist',
        auditLog: {
          actorId: DISPATCHER_ID,
          actorRole: 'dispatcher',
          action: 'incident.rejected',
          entityType: 'incident',
          entityId: current.id,
          metadata: {},
          createdAt: FIXED_NOW,
        },
        outboxEvent: {
          id: '22345678-1234-4234-8234-123456789012',
          aggregateType: 'incident',
          aggregateId: current.id,
          eventType: 'incident.rejected',
          payload: { ok: false },
        },
      }),
    });

    expect(conflict).toEqual({ status: 'version_conflict', currentVersion: 3 });
    expect(recordedAudit).toHaveLength(1);
    expect(recordedOutbox).toHaveLength(1);
  });
});
