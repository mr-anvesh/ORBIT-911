import { parseResponderId, parseSeqNumber } from '@orbit/contracts';
import type { Prisma } from '@orbit/db';
import { createLogger } from '@orbit/observability';
import { describe, expect, it, vi } from 'vitest';
import {
  InMemoryLocationSinkRepository,
  InMemoryLocationStream,
  PrismaLocationSinkRepository,
  RedisLocationStreamConsumer,
  createLocationSinkWorker,
  loadLocationSinkConfig,
  type LocationSinkConfig,
  type LocationSinkRepository,
  type LocationStreamRedisClient,
} from '../src/app.js';

const RESPONDER_A = parseResponderId('11111111-1111-4111-8111-111111111111');
const RESPONDER_B = parseResponderId('22222222-2222-4222-8222-222222222222');
const JURISDICTION_ID = '33333333-3333-4333-8333-333333333333';

function makeConfig(overrides: Partial<LocationSinkConfig> = {}): LocationSinkConfig {
  return {
    streamName: 'orbit:stream:location_ingest',
    consumerGroup: 'location-sink',
    consumerName: 'test-consumer-1',
    batchSize: 100,
    pollBlockMs: 1000,
    redisUrl: undefined,
    databaseUrl: undefined,
    ...overrides,
  };
}

function makeLocationFields(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    responderId: RESPONDER_A,
    unitId: 'AMB-01',
    jurisdictionId: JURISDICTION_ID,
    serviceType: 'ambulance',
    lat: '12.9716',
    lng: '77.5946',
    seq: '1',
    observedAt: '2026-12-20T00:00:00.000Z',
    accuracy: '5.5',
    heading: '180',
    status: 'on-duty',
    ...overrides,
  };
}

function makeSilentLogger() {
  return createLogger({ service: 'location-sink-worker-test', level: 'silent' });
}

describe('loadLocationSinkConfig', () => {
  it('applies documented defaults when env vars are omitted', () => {
    const config = loadLocationSinkConfig({});
    expect(config.streamName).toBe('orbit:stream:location_ingest');
    expect(config.consumerGroup).toBe('location-sink');
    expect(config.consumerName.length).toBeGreaterThan(0);
    expect(config.batchSize).toBe(100);
    expect(config.pollBlockMs).toBe(1000);
    expect(config.redisUrl).toBeUndefined();
    expect(config.databaseUrl).toBeUndefined();
  });
});

describe('LocationSinkWorker', () => {
  it('drains a batch, enforces monotonic seq for latest fixes, appends all history, and ACKs', async () => {
    const stream = new InMemoryLocationStream();
    const repository = new InMemoryLocationSinkRepository();
    const worker = createLocationSinkWorker({
      config: makeConfig({ batchSize: 10 }),
      consumer: stream,
      repository,
      logger: makeSilentLogger(),
    });

    const id1 = stream.append(
      makeLocationFields({ responderId: RESPONDER_A, seq: '10', lat: '12.9700', lng: '77.5900' })
    );
    const id2 = stream.append(
      makeLocationFields({ responderId: RESPONDER_A, seq: '15', lat: '12.9750', lng: '77.5950' })
    );
    // Out-of-order older ping in the same batch must still enter history, not overwrite latest
    const id3 = stream.append(
      makeLocationFields({ responderId: RESPONDER_A, seq: '12', lat: '12.9720', lng: '77.5920' })
    );
    const id4 = stream.append(
      makeLocationFields({ responderId: RESPONDER_B, seq: '3', lat: '13.0000', lng: '77.6000' })
    );

    const firstBatch = await worker.runOnce();
    expect(firstBatch).toEqual({
      readCount: 4,
      validCount: 4,
      malformedCount: 0,
      latestUpdatedCount: 2,
      historyInsertedCount: 4,
      ackedCount: 4,
    });
    expect(stream.getPendingIds()).toEqual([]);
    expect(stream.getAckedIds()).toEqual([id1, id2, id3, id4]);

    // Second batch with strictly older seq for RESPONDER_A must not overwrite seq 15
    const id5 = stream.append(
      makeLocationFields({ responderId: RESPONDER_A, seq: '14', lat: '12.9740', lng: '77.5940' })
    );
    const secondBatch = await worker.runOnce();
    expect(secondBatch).toEqual({
      readCount: 1,
      validCount: 1,
      malformedCount: 0,
      latestUpdatedCount: 0,
      historyInsertedCount: 1,
      ackedCount: 1,
    });
    expect(stream.getAckedIds()).toContain(id5);

    const latestA = repository.getLatestLocation(RESPONDER_A);
    expect(latestA?.seq).toBe(15);
    expect(latestA?.lat).toBe(12.975);
    expect(latestA?.lng).toBe(77.595);

    const latestB = repository.getLatestLocation(RESPONDER_B);
    expect(latestB?.seq).toBe(3);

    expect(repository.getHistory()).toHaveLength(5);
    expect(repository.getHistory().map((row) => row.seq)).toEqual([10, 15, 12, 3, 14]);
  });

  it('skips and ACKs malformed poison entries without blocking valid entries', async () => {
    const stream = new InMemoryLocationStream();
    const repository = new InMemoryLocationSinkRepository();
    const warn = vi.fn();
    const logger = { ...makeSilentLogger(), warn } as unknown as ReturnType<
      typeof makeSilentLogger
    >;

    const worker = createLocationSinkWorker({
      config: makeConfig(),
      consumer: stream,
      repository,
      logger,
    });

    const validId1 = stream.append(makeLocationFields({ seq: '1', lat: '12.91', lng: '77.51' }));
    const poisonBadCoords = stream.append(
      makeLocationFields({ seq: '2', lat: '999', lng: '77.52' })
    );
    const poisonBadUuid = stream.append(
      makeLocationFields({ responderId: 'not-a-uuid', seq: '3' })
    );
    const poisonEmptySeq = stream.append(makeLocationFields({ seq: '' }));
    const poisonBadTime = stream.append(makeLocationFields({ observedAt: 'invalid-date' }));
    const validId2 = stream.append(makeLocationFields({ seq: '4', lat: '12.94', lng: '77.54' }));

    const result = await worker.runOnce();
    expect(result).toEqual({
      readCount: 6,
      validCount: 2,
      malformedCount: 4,
      latestUpdatedCount: 1,
      historyInsertedCount: 2,
      ackedCount: 6,
    });
    expect(warn).toHaveBeenCalledTimes(4);
    expect(stream.getPendingIds()).toEqual([]);
    expect(new Set(stream.getAckedIds())).toEqual(
      new Set([validId1, poisonBadCoords, poisonBadUuid, poisonEmptySeq, poisonBadTime, validId2])
    );
    expect(repository.getLatestLocation(RESPONDER_A)?.seq).toBe(4);
    expect(repository.getHistory()).toHaveLength(2);
  });

  it('ACKs an all-malformed batch without invoking repository persistBatch', async () => {
    const stream = new InMemoryLocationStream();
    const persistBatch = vi.fn();
    const repository: LocationSinkRepository = { persistBatch };

    const worker = createLocationSinkWorker({
      config: makeConfig(),
      consumer: stream,
      repository,
      logger: makeSilentLogger(),
    });

    const poisonId = stream.append({ bad: 'payload' });
    const result = await worker.runOnce();

    expect(result).toEqual({
      readCount: 1,
      validCount: 0,
      malformedCount: 1,
      latestUpdatedCount: 0,
      historyInsertedCount: 0,
      ackedCount: 1,
    });
    expect(persistBatch).not.toHaveBeenCalled();
    expect(stream.getAckedIds()).toEqual([poisonId]);
    expect(stream.getPendingIds()).toEqual([]);
  });

  it('leaves stream entries unACKed when repository commit fails', async () => {
    const stream = new InMemoryLocationStream();
    const failingRepository: LocationSinkRepository = {
      async persistBatch() {
        throw new Error('postgres unavailable');
      },
    };

    const worker = createLocationSinkWorker({
      config: makeConfig(),
      consumer: stream,
      repository: failingRepository,
      logger: makeSilentLogger(),
    });

    const id1 = stream.append(makeLocationFields({ seq: '1' }));
    const id2 = stream.append(makeLocationFields({ seq: '2' }));
    const poisonId = stream.append({ responderId: 'bad' });

    await expect(worker.runOnce()).rejects.toThrow('postgres unavailable');
    expect(stream.getAckedIds()).toEqual([]);
    expect(stream.getPendingIds()).toEqual([id1, id2, poisonId]);
  });

  it('is a no-op when the stream poll returns no entries', async () => {
    const stream = new InMemoryLocationStream();
    const persistBatch = vi.fn();
    const ackSpy = vi.spyOn(stream, 'acknowledgeStreamEntries');

    const worker = createLocationSinkWorker({
      config: makeConfig(),
      consumer: stream,
      repository: { persistBatch },
      logger: makeSilentLogger(),
    });

    const result = await worker.runOnce();
    expect(result).toEqual({
      readCount: 0,
      validCount: 0,
      malformedCount: 0,
      latestUpdatedCount: 0,
      historyInsertedCount: 0,
      ackedCount: 0,
    });
    expect(persistBatch).not.toHaveBeenCalled();
    expect(ackSpy).not.toHaveBeenCalled();
  });

  it('manages start/stop lifecycle idempotently', async () => {
    const stream = new InMemoryLocationStream();
    const ensureSpy = vi.spyOn(stream, 'ensureConsumerGroup');
    const repository = new InMemoryLocationSinkRepository();

    const worker = createLocationSinkWorker({
      config: makeConfig({ pollBlockMs: 1 }),
      consumer: stream,
      repository,
      logger: makeSilentLogger(),
      errorBackoffMs: 1,
    });

    expect(worker.isRunning()).toBe(false);
    await worker.start();
    await worker.start();
    expect(worker.isRunning()).toBe(true);
    expect(ensureSpy).toHaveBeenCalledTimes(1);

    await worker.stop();
    expect(worker.isRunning()).toBe(false);
  });
});

describe('RedisLocationStreamConsumer', () => {
  it('passes configured stream/group names and preserves poison entry IDs with corrupt fields', async () => {
    const xgroup = vi.fn(async () => 'OK');
    const xack = vi.fn(async () => 2);
    const xreadgroup = vi.fn(async () => [
      [
        'orbit:stream:location_ingest',
        [
          [
            '100-0',
            [
              'responderId',
              RESPONDER_A,
              'lat',
              '12.9',
              'lng',
              '77.5',
              'seq',
              '5',
              'observedAt',
              '2026-12-20T00:00:00.000Z',
            ],
          ],
          ['101-0', ['dangling-key-without-value']],
        ],
      ],
    ]);

    const redisClient: LocationStreamRedisClient = { xgroup, xreadgroup, xack };
    const consumer = new RedisLocationStreamConsumer({
      client: redisClient,
      streamName: 'orbit:stream:location_ingest',
      consumerGroup: 'location-sink',
      consumerName: 'worker-a',
    });

    const groupResult = await consumer.ensureConsumerGroup();
    expect(groupResult).toEqual({ created: true });
    expect(xgroup).toHaveBeenCalledWith(
      'CREATE',
      'orbit:stream:location_ingest',
      'location-sink',
      '0',
      'MKSTREAM'
    );

    const batch = await consumer.readStreamBatch(10, 500);
    expect(batch).toHaveLength(2);
    expect(batch[0]?.id).toBe('100-0');
    expect(batch[0]?.fields['responderId']).toBe(RESPONDER_A);
    expect(batch[1]).toEqual({
      id: '101-0',
      fields: { __malformedStreamFields: true },
    });

    const acked = await consumer.acknowledgeStreamEntries(['100-0', '101-0']);
    expect(acked).toBe(2);
    expect(xack).toHaveBeenCalledWith(
      'orbit:stream:location_ingest',
      'location-sink',
      '100-0',
      '101-0'
    );
  });
});

describe('PrismaLocationSinkRepository', () => {
  it('upserts collapsed latest fixes and batch-inserts all history rows in one transaction', async () => {
    const executedQueries: Prisma.Sql[] = [];
    const mockPrisma = {
      async $transaction<T>(
        fn: (tx: { $executeRaw(q: Prisma.Sql): Promise<number> }) => Promise<T>
      ) {
        return fn({
          async $executeRaw(query: Prisma.Sql) {
            executedQueries.push(query);
            return executedQueries.length === 1 ? 1 : 2;
          },
        });
      },
    };

    const repository = new PrismaLocationSinkRepository(mockPrisma);
    const result = await repository.persistBatch([
      {
        streamId: '1-0',
        responderId: RESPONDER_A,
        lat: 12.97,
        lng: 77.59,
        seq: parseSeqNumber(10),
        observedAt: new Date('2026-12-20T00:00:00.000Z'),
        accuracy: 4,
        heading: 90,
      },
      {
        streamId: '2-0',
        responderId: RESPONDER_A,
        lat: 12.98,
        lng: 77.6,
        seq: parseSeqNumber(11),
        observedAt: new Date('2026-12-20T00:00:05.000Z'),
        accuracy: 3,
        heading: 95,
      },
    ]);

    expect(result).toEqual({
      latestUpdatedCount: 1,
      historyInsertedCount: 2,
    });
    expect(executedQueries).toHaveLength(2);
    expect(executedQueries[0]?.sql).toContain('INSERT INTO responder_locations');
    expect(executedQueries[0]?.sql).toContain('WHERE responder_locations.seq < EXCLUDED.seq');
    expect(executedQueries[0]?.values).toContain(11n);
    expect(executedQueries[0]?.values).not.toContain(10n);
    expect(executedQueries[1]?.sql).toContain('INSERT INTO location_history');
    expect(executedQueries[1]?.sql).toContain('ST_MakePoint');
    expect(executedQueries[1]?.values).toEqual(
      expect.arrayContaining([77.59, 12.97, 10n, 77.6, 12.98, 11n])
    );
    const lngIdx = executedQueries[1]?.values.indexOf(77.59) ?? -1;
    const latIdx = executedQueries[1]?.values.indexOf(12.97) ?? -1;
    expect(lngIdx).toBeGreaterThanOrEqual(0);
    expect(latIdx).toBe(lngIdx + 1);
  });
});
