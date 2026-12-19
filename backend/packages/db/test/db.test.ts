import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DomainError } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';
import {
  Prisma,
  PrismaClient,
  claimOutboxBatch,
  createPrismaClient,
  findNearestEligibleResponders,
  insertOutboxEvent,
  isReplicatedPrismaClient,
  upsertIncidentPoint,
  upsertResponderLocation,
  withOutboxTransaction,
  type ClaimedOutboxEvent,
  type EligibleResponderCandidate,
  type OutboxEvent,
  type OutboxTransactionClient,
  type RawExecuteClient,
  type RawQueryClient,
  type TransactionOptions,
  type TransactionalClient,
} from '../src/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATH = resolve(
  __dirname,
  '../prisma/migrations/20261219000000_init_orbit_2_0/migration.sql'
);

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

interface StubTx extends OutboxTransactionClient {
  readonly committedIncidents: string[];
}

class PrismaTransactionStub implements TransactionalClient<StubTx> {
  readonly persistedEvents: OutboxEvent[] = [];
  readonly persistedIncidents: string[] = [];
  public lastTxOptions: TransactionOptions | undefined;

  async $transaction<TResult>(
    fn: (tx: StubTx) => Promise<TResult>,
    options?: TransactionOptions
  ): Promise<TResult> {
    this.lastTxOptions = options;
    const stagedEvents: OutboxEvent[] = [];
    const stagedIncidents: string[] = [];

    const tx: StubTx = {
      committedIncidents: stagedIncidents,
      outboxEvent: {
        create: async (args) => {
          const row: OutboxEvent = {
            id: args.data.id ?? UUID_3,
            aggregateType: args.data.aggregateType,
            aggregateId: args.data.aggregateId,
            eventType: args.data.eventType,
            payload: args.data.payload as Prisma.JsonValue,
            attempts: args.data.attempts ?? 0,
            leaseOwner: args.data.leaseOwner ?? null,
            leaseUntil: args.data.leaseUntil instanceof Date ? args.data.leaseUntil : null,
            publishedAt: args.data.publishedAt instanceof Date ? args.data.publishedAt : null,
            createdAt: args.data.createdAt instanceof Date ? args.data.createdAt : new Date(),
          };
          stagedEvents.push(row);
          return row;
        },
      },
    };

    const result = await fn(tx);
    this.persistedEvents.push(...stagedEvents);
    this.persistedIncidents.push(...stagedIncidents);
    return result;
  }
}

describe('@orbit/db', () => {
  it('generates a typed PrismaClient containing all ORBIT 2.0 models', () => {
    expect(typeof PrismaClient).toBe('function');

    const modelNames = Prisma.dmmf.datamodel.models.map((model) => model.name);
    expect(modelNames).toEqual(
      expect.arrayContaining([
        'Jurisdiction',
        'AdminUser',
        'RefreshSession',
        'Incident',
        'Responder',
        'ResponderLocation',
        'LocationHistory',
        'DispatchAssignment',
        'DispatchAttempt',
        'WebhookEvent',
        'AuditLog',
        'OutboxEvent',
      ])
    );

    const incidentModel = Prisma.dmmf.datamodel.models.find((model) => model.name === 'Incident');
    expect(incidentModel?.fields.some((f) => f.name === 'version')).toBe(true);
    expect(incidentModel?.fields.some((f) => f.name === 'aiStatus')).toBe(true);

    const locationModel = Prisma.dmmf.datamodel.models.find(
      (model) => model.name === 'ResponderLocation'
    );
    expect(locationModel?.fields.some((f) => f.name === 'seq')).toBe(true);
  });

  it('configures createPrismaClient with optional read replicas and validates databaseUrl', async () => {
    expect(() => createPrismaClient({ databaseUrl: '   ' })).toThrow(DomainError);

    const primaryOnly = createPrismaClient({
      databaseUrl: 'postgresql://orbit:orbit@localhost:6432/orbit?pgbouncer=true',
      readReplicaUrls: ['   '],
    });
    expect(isReplicatedPrismaClient(primaryOnly)).toBe(false);
    await primaryOnly.$disconnect();

    const replicated = createPrismaClient({
      databaseUrl: 'postgresql://orbit:orbit@localhost:6432/orbit?pgbouncer=true',
      readReplicaUrls: ['postgresql://orbit:orbit@replica-1:5432/orbit'],
    });
    expect(isReplicatedPrismaClient(replicated)).toBe(true);
    await replicated.$disconnect();
  });

  it('includes PostGIS extension, spatial GIST, partial active assignment, webhook dedup, and outbox indexes in migration SQL', () => {
    const sql = readFileSync(MIGRATION_PATH, 'utf8');

    expect(sql).toContain('CREATE EXTENSION IF NOT EXISTS postgis;');
    expect(sql).toMatch(
      /CREATE INDEX "idx_responder_location_gist" ON "responder_locations" USING GIST \("position"\);/
    );
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX "idx_active_assignment" ON "dispatch_assignments" \("responder_id"\) WHERE "released_at" IS NULL;/
    );
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX "idx_webhook_dedup" ON "webhook_events" \("provider", "provider_event_id"\);/
    );
    expect(sql).toContain('idx_incidents_queue');
    expect(sql).toContain('idx_outbox_pending');
    expect(sql).toContain('PARTITION BY RANGE ("created_at")');
  });

  it('commits domain work and outbox events atomically via withOutboxTransaction and rolls back on error', async () => {
    const dbStub = new PrismaTransactionStub();

    const created = await withOutboxTransaction(
      dbStub,
      async (tx) => {
        tx.committedIncidents.push(UUID_1);
        return insertOutboxEvent(tx, {
          aggregateType: 'incident',
          aggregateId: UUID_1,
          eventType: 'incident.created',
          payload: { incidentId: UUID_1 },
        });
      },
      { timeout: 5000 }
    );

    expect(created.aggregateId).toBe(UUID_1);
    expect(dbStub.lastTxOptions).toEqual({ timeout: 5000 });
    expect(dbStub.persistedIncidents).toEqual([UUID_1]);
    expect(dbStub.persistedEvents).toHaveLength(1);

    await expect(
      withOutboxTransaction(dbStub, async (tx) => {
        tx.committedIncidents.push(UUID_2);
        await insertOutboxEvent(tx, {
          aggregateType: 'incident',
          aggregateId: UUID_2,
          eventType: 'incident.created',
          payload: { incidentId: UUID_2 },
        });
        throw new Error('simulated failure');
      })
    ).rejects.toThrow('simulated failure');

    expect(dbStub.persistedIncidents).toEqual([UUID_1]);
    expect(dbStub.persistedEvents).toHaveLength(1);

    await expect(
      withOutboxTransaction(dbStub, async (tx) =>
        insertOutboxEvent(tx, {
          aggregateType: '   ',
          aggregateId: UUID_2,
          eventType: 'incident.created',
          payload: {},
        })
      )
    ).rejects.toThrow(DomainError);
  });

  it('claims pending outbox events with FOR UPDATE SKIP LOCKED and orders by createdAt ascending', async () => {
    const capturedQueries: Prisma.Sql[] = [];
    const earlier = new Date('2026-12-19T00:00:01.000Z');
    const later = new Date('2026-12-19T00:00:05.000Z');

    const rawStub: RawQueryClient = {
      async $queryRaw<TResult>(query: Prisma.Sql): Promise<TResult> {
        capturedQueries.push(query);
        const rows: ClaimedOutboxEvent[] = [
          {
            id: UUID_2,
            aggregateType: 'incident',
            aggregateId: UUID_2,
            eventType: 'incident.created',
            payload: { incidentId: UUID_2 },
            attempts: 1,
            leaseOwner: 'relay-1',
            leaseUntil: new Date('2026-12-19T00:01:00.000Z'),
            publishedAt: null,
            createdAt: later,
          },
          {
            id: UUID_1,
            aggregateType: 'incident',
            aggregateId: UUID_1,
            eventType: 'incident.created',
            payload: { incidentId: UUID_1 },
            attempts: 1,
            leaseOwner: 'relay-1',
            leaseUntil: new Date('2026-12-19T00:01:00.000Z'),
            publishedAt: null,
            createdAt: earlier,
          },
        ];
        return rows as TResult;
      },
    };

    const claimed = await claimOutboxBatch(rawStub, 'relay-1', 25, 30);
    expect(claimed.map((row) => row.id)).toEqual([UUID_1, UUID_2]);

    const sqlText = capturedQueries[0]?.strings.join('?') ?? '';
    expect(sqlText).toContain('FOR UPDATE SKIP LOCKED');
    expect(sqlText).toContain('published_at IS NULL');
    expect(capturedQueries[0]?.values).toEqual([25, 'relay-1', 30]);

    await expect(claimOutboxBatch(rawStub, '', 10, 30)).rejects.toThrow(DomainError);
    await expect(claimOutboxBatch(rawStub, 'relay-1', 0, 30)).rejects.toThrow(DomainError);
    await expect(claimOutboxBatch(rawStub, 'relay-1', 10, 0)).rejects.toThrow(DomainError);
  });

  it('constructs parameterized PostGIS queries for responder lookup, location upsert, and incident point', async () => {
    const queries: Prisma.Sql[] = [];
    const executions: Prisma.Sql[] = [];

    const spatialStub: RawQueryClient & RawExecuteClient = {
      async $queryRaw<TResult>(query: Prisma.Sql): Promise<TResult> {
        queries.push(query);
        const candidates: EligibleResponderCandidate[] = [
          {
            id: UUID_3,
            unitId: 'POLICE-01',
            phoneNumber: '+15551234567',
            lat: 37.7749,
            lng: -122.4194,
            distanceMeters: 420,
            observedAt: new Date('2026-12-19T00:00:00.000Z'),
          },
        ];
        return candidates as TResult;
      },
      async $executeRaw(query: Prisma.Sql): Promise<number> {
        executions.push(query);
        return 1;
      },
    };

    const candidates = await findNearestEligibleResponders(spatialStub, {
      jurisdictionId: UUID_1,
      serviceType: 'police',
      lat: 37.775,
      lng: -122.418,
    });
    expect(candidates).toHaveLength(1);
    const searchSql = queries[0]?.strings.join('?') ?? '';
    expect(searchSql).toContain('ST_DWithin');
    expect(searchSql).toContain('a.released_at IS NULL');
    expect(queries[0]?.values).toEqual([
      -122.418,
      37.775,
      UUID_1,
      'police',
      30,
      -122.418,
      37.775,
      25_000,
      -122.418,
      37.775,
      5,
    ]);

    const updatedLoc = await upsertResponderLocation(spatialStub, {
      responderId: UUID_3,
      lat: 37.7749,
      lng: -122.4194,
      seq: 42,
      observedAt: '2026-12-19T00:00:00.000Z',
      accuracy: 5,
      heading: 90,
    });
    expect(updatedLoc).toBe(true);
    expect(executions[0]?.strings.join('?')).toContain('responder_locations.seq < EXCLUDED.seq');
    expect(executions[0]?.values[3]).toBe(42n);

    const updatedIncident = await upsertIncidentPoint(spatialStub, {
      incidentId: UUID_2,
      lat: 37.78,
      lng: -122.41,
    });
    expect(updatedIncident).toBe(true);
    expect(executions[1]?.strings.join('?')).toContain('UPDATE incidents');
    expect(executions[1]?.values).toEqual([-122.41, 37.78, UUID_2]);

    await expect(
      upsertIncidentPoint(spatialStub, {
        incidentId: 'not-a-uuid',
        lat: 37.78,
        lng: -122.41,
      })
    ).rejects.toThrow(DomainError);
  });
});
