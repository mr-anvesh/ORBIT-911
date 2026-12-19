import { EventEmitter } from 'node:events';
import { Cluster, Redis, type RedisKey, type RedisValue } from 'ioredis';
import { describe, expect, it } from 'vitest';
import {
  DomainError,
  parseIdempotencyKey,
  parseIncidentId,
  parseJurisdictionId,
  parseResponderId,
  parseSeqNumber,
  parseUnitId,
  type WsServerEvent,
} from '@orbit/contracts';
import {
  CLAIM_IDEMPOTENCY_LUA,
  LOCATION_INGEST_STREAM_KEY,
  SLIDING_WINDOW_RATE_LIMIT_LUA,
  UPDATE_UNIT_STATE_IF_NEWER_LUA,
  ackLocationStreamEvents,
  appendLocationStreamEvent,
  checkRateLimit,
  checkRedisHealth,
  claimIdempotencyKey,
  completeIdempotencyKey,
  createRedisClient,
  ensureLocationStreamGroup,
  etaCacheKey,
  geoCacheKey,
  geoIndexKey,
  getCachedEta,
  getCachedGeocode,
  getUnitState,
  hashGeoQuery,
  idempotencyKey,
  invalidateCachedEta,
  invalidateCachedGeocode,
  isClusterClient,
  locationIngestStreamKey,
  publishIncidentEvent,
  publishJurisdictionEvent,
  publishUnitEvent,
  rateLimitClusterKeys,
  rateLimitKey,
  readLocationStreamBatch,
  realtimeIncidentChannel,
  realtimeJurisdictionChannel,
  realtimeUnitChannel,
  releaseIdempotencyKey,
  removeResponderGeo,
  searchNearestResponders,
  setCachedEta,
  setCachedGeocode,
  subscribeRealtimeEvents,
  unitStateKey,
  updateUnitStateIfNewer,
  upsertResponderGeo,
  type OrbitRedisClient,
  type RedisCommandClient,
  type RedisSubscriberClient,
} from '../src/index.js';

const JURISDICTION_ID = parseJurisdictionId('11111111-1111-4111-8111-111111111111');
const INCIDENT_ID = parseIncidentId('22222222-2222-4222-8222-222222222222');
const RESPONDER_ID = parseResponderId('33333333-3333-4333-8333-333333333333');
const UNIT_ID_1 = parseUnitId('AMB-101');
const UNIT_ID_2 = parseUnitId('AMB-102');
const IDEM_KEY = parseIdempotencyKey('dispatch-req-001');

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number): number => (deg * Math.PI) / 180;
  const earthRadiusMeters = 6_371_000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * earthRadiusMeters * Math.asin(Math.sqrt(a));
}

function keyToString(key: RedisKey): string {
  return typeof key === 'string' ? key : key.toString('utf8');
}

function valToString(val: RedisValue): string {
  return typeof val === 'string' ? val : Buffer.isBuffer(val) ? val.toString('utf8') : String(val);
}

interface RecordedEvalCall {
  readonly script: string;
  readonly keys: readonly string[];
  readonly args: readonly string[];
}

class InMemoryRedisStub extends EventEmitter implements RedisCommandClient, RedisSubscriberClient {
  public readonly strings = new Map<string, { value: string; ttlSeconds?: number }>();
  public readonly hashes = new Map<
    string,
    { fields: Record<string, string>; ttlSeconds?: number }
  >();
  public readonly geos = new Map<string, Map<string, { lat: number; lng: number }>>();
  public readonly rateLimitZsets = new Map<string, Array<{ score: number; member: string }>>();
  public readonly rateLimitSeqs = new Map<string, number>();
  public readonly streams = new Map<string, Array<{ id: string; fields: string[] }>>();
  public readonly streamGroups = new Map<string, Map<string, number>>();
  public readonly streamAcks = new Map<string, Set<string>>();
  public readonly subscribedChannels = new Set<string>();
  public readonly evalCalls: RecordedEvalCall[] = [];
  public pingReply = 'PONG';
  public failPingWith: Error | null = null;

  public async ping(): Promise<string> {
    if (this.failPingWith !== null) {
      throw this.failPingWith;
    }
    return this.pingReply;
  }

  public async get(key: RedisKey): Promise<string | null> {
    const entry = this.strings.get(keyToString(key));
    return entry !== undefined ? entry.value : null;
  }

  public async set(
    key: RedisKey,
    value: string | Buffer | number,
    ...args: RedisValue[]
  ): Promise<string> {
    const k = keyToString(key);
    let ttlSeconds: number | undefined;
    if (args.length >= 2 && valToString(args[0] ?? '') === 'EX') {
      ttlSeconds = Number(valToString(args[1] ?? '0'));
    }
    this.strings.set(k, { value: valToString(value), ttlSeconds });
    return 'OK';
  }

  public async setex(
    key: RedisKey,
    seconds: number | string,
    value: string | Buffer | number
  ): Promise<string> {
    this.strings.set(keyToString(key), {
      value: valToString(value),
      ttlSeconds: Number(seconds),
    });
    return 'OK';
  }

  public async del(...keys: RedisKey[]): Promise<number> {
    let deleted = 0;
    for (const rawKey of keys) {
      const k = keyToString(rawKey);
      if (this.strings.delete(k) || this.hashes.delete(k) || this.geos.delete(k)) {
        deleted += 1;
      }
    }
    return deleted;
  }

  public async hgetall(key: RedisKey): Promise<Record<string, string>> {
    const entry = this.hashes.get(keyToString(key));
    return entry !== undefined ? { ...entry.fields } : {};
  }

  public async geoadd(key: RedisKey, ...args: RedisValue[]): Promise<number> {
    const k = keyToString(key);
    let geoMap = this.geos.get(k);
    if (geoMap === undefined) {
      geoMap = new Map();
      this.geos.set(k, geoMap);
    }

    let added = 0;
    for (let i = 0; i + 2 < args.length; i += 3) {
      const lng = Number(valToString(args[i] ?? 'NaN'));
      const lat = Number(valToString(args[i + 1] ?? 'NaN'));
      const member = valToString(args[i + 2] ?? '');
      if (!geoMap.has(member)) {
        added += 1;
      }
      geoMap.set(member, { lat, lng });
    }
    return added;
  }

  public async zrem(key: RedisKey, ...members: (string | Buffer | number)[]): Promise<number> {
    const geoMap = this.geos.get(keyToString(key));
    if (geoMap === undefined) {
      return 0;
    }
    let removed = 0;
    for (const member of members) {
      if (geoMap.delete(valToString(member))) {
        removed += 1;
      }
    }
    return removed;
  }

  public async geosearch(key: RedisKey, ...args: RedisValue[]): Promise<unknown[]> {
    const geoMap = this.geos.get(keyToString(key));
    if (geoMap === undefined) {
      return [];
    }

    const tokens = args.map(valToString);
    const fromIdx = tokens.indexOf('FROMLONLAT');
    const radiusIdx = tokens.indexOf('BYRADIUS');
    const countIdx = tokens.indexOf('COUNT');
    if (fromIdx < 0 || radiusIdx < 0) {
      throw new Error('Stub geosearch requires FROMLONLAT and BYRADIUS');
    }

    const originLng = Number(tokens[fromIdx + 1]);
    const originLat = Number(tokens[fromIdx + 2]);
    const radiusValue = Number(tokens[radiusIdx + 1]);
    const unit = tokens[radiusIdx + 2];
    const radiusMeters = unit === 'km' ? radiusValue * 1000 : radiusValue;
    const desc = tokens.includes('DESC');
    const limit = countIdx >= 0 ? Number(tokens[countIdx + 1]) : geoMap.size;

    const matches = Array.from(geoMap.entries())
      .map(([member, coords]) => ({
        member,
        coords,
        distanceMeters: haversineMeters(originLat, originLng, coords.lat, coords.lng),
      }))
      .filter((entry) => entry.distanceMeters <= radiusMeters)
      .sort((a, b) =>
        desc ? b.distanceMeters - a.distanceMeters : a.distanceMeters - b.distanceMeters
      )
      .slice(0, limit);

    return matches.map((entry) => [
      entry.member,
      entry.distanceMeters.toFixed(4),
      [String(entry.coords.lng), String(entry.coords.lat)],
    ]);
  }

  public async xadd(key: RedisKey, ...args: RedisValue[]): Promise<string | null> {
    const k = keyToString(key);
    const tokens = args.map(valToString);
    const starIdx = tokens.indexOf('*');
    if (starIdx < 0) {
      throw new Error('Stub xadd requires * entry ID token');
    }
    const fields = tokens.slice(starIdx + 1);
    let entries = this.streams.get(k);
    if (entries === undefined) {
      entries = [];
      this.streams.set(k, entries);
    }
    const id = `${1700000000000 + entries.length}-0`;
    entries.push({ id, fields });
    return id;
  }

  public async xgroup(...args: RedisValue[]): Promise<unknown> {
    const tokens = args.map(valToString);
    if (tokens[0] !== 'CREATE') {
      throw new Error(`Unsupported XGROUP subcommand: ${tokens[0]}`);
    }
    const streamKey = tokens[1] ?? '';
    const groupName = tokens[2] ?? '';
    let groups = this.streamGroups.get(streamKey);
    if (groups === undefined) {
      groups = new Map();
      this.streamGroups.set(streamKey, groups);
    }
    if (groups.has(groupName)) {
      throw new Error('BUSYGROUP Consumer Group name already exists');
    }
    groups.set(groupName, 0);
    if (!this.streams.has(streamKey)) {
      this.streams.set(streamKey, []);
    }
    return 'OK';
  }

  public async xreadgroup(...args: RedisValue[]): Promise<unknown[] | null> {
    const tokens = args.map(valToString);
    const groupName = tokens[1] ?? '';
    const countIdx = tokens.indexOf('COUNT');
    const streamsIdx = tokens.indexOf('STREAMS');
    const count = countIdx >= 0 ? Number(tokens[countIdx + 1]) : 100;
    const streamKey = tokens[streamsIdx + 1] ?? '';

    const groups = this.streamGroups.get(streamKey);
    const cursor = groups?.get(groupName);
    if (groups === undefined || cursor === undefined) {
      throw new Error(`NOGROUP No such consumer group ${groupName}`);
    }

    const entries = this.streams.get(streamKey) ?? [];
    const slice = entries.slice(cursor, cursor + count);
    if (slice.length === 0) {
      return null;
    }
    groups.set(groupName, cursor + slice.length);
    return [[streamKey, slice.map((entry) => [entry.id, entry.fields])]];
  }

  public async xack(
    key: RedisKey,
    group: string | Buffer,
    ...ids: (string | Buffer | number)[]
  ): Promise<number> {
    const ackKey = `${keyToString(key)}::${valToString(group)}`;
    let acked = this.streamAcks.get(ackKey);
    if (acked === undefined) {
      acked = new Set();
      this.streamAcks.set(ackKey, acked);
    }
    let count = 0;
    for (const id of ids) {
      const idStr = valToString(id);
      if (!acked.has(idStr)) {
        acked.add(idStr);
        count += 1;
      }
    }
    return count;
  }

  public async publish(channel: string | Buffer, message: string | Buffer): Promise<number> {
    const ch = valToString(channel);
    const payload = valToString(message);
    if (!this.subscribedChannels.has(ch)) {
      return 0;
    }
    this.emit('message', ch, payload);
    return 1;
  }

  public async subscribe(...channels: (string | Buffer)[]): Promise<number> {
    for (const ch of channels) {
      this.subscribedChannels.add(valToString(ch));
    }
    return this.subscribedChannels.size;
  }

  public async unsubscribe(...channels: (string | Buffer)[]): Promise<number> {
    for (const ch of channels) {
      this.subscribedChannels.delete(valToString(ch));
    }
    return this.subscribedChannels.size;
  }

  public async eval(
    script: string | Buffer,
    numkeys: number | string,
    ...args: (string | Buffer | number)[]
  ): Promise<unknown> {
    const scriptStr = valToString(script);
    const keyCount = Number(numkeys);
    const allTokens = args.map(valToString);
    const keys = allTokens.slice(0, keyCount);
    const argv = allTokens.slice(keyCount);
    this.evalCalls.push({ script: scriptStr, keys, args: argv });

    if (scriptStr === UPDATE_UNIT_STATE_IF_NEWER_LUA) {
      return this.evalUnitState(keys[0] ?? '', argv);
    }
    if (scriptStr === SLIDING_WINDOW_RATE_LIMIT_LUA) {
      return this.evalRateLimit(keys[0] ?? '', keys[1] ?? '', argv);
    }
    if (scriptStr === CLAIM_IDEMPOTENCY_LUA) {
      return this.evalClaimIdempotency(keys[0] ?? '', argv);
    }

    throw new Error('Unexpected Lua script in stub');
  }

  private evalUnitState(key: string, argv: readonly string[]): [number, string] {
    const incomingSeq = Number(argv[2]);
    const existing = this.hashes.get(key);
    const existingSeqRaw = existing?.fields['seq'];
    if (existingSeqRaw !== undefined) {
      const existingSeq = Number(existingSeqRaw);
      if (Number.isFinite(existingSeq) && incomingSeq <= existingSeq) {
        return [0, existingSeqRaw];
      }
    }

    this.hashes.set(key, {
      fields: {
        lat: argv[0] ?? '',
        lng: argv[1] ?? '',
        seq: argv[2] ?? '',
        observedAt: argv[3] ?? '',
        status: argv[4] ?? '',
      },
      ttlSeconds: Number(argv[5]),
    });
    return [1, argv[2] ?? '0'];
  }

  private evalRateLimit(
    windowKey: string,
    seqKey: string,
    argv: readonly string[]
  ): [number, number, number, number, number] {
    const nowMs = Number(argv[0]);
    const windowMs = Number(argv[1]);
    const limit = Number(argv[2]);
    const windowStart = nowMs - windowMs;

    const currentEntries = (this.rateLimitZsets.get(windowKey) ?? []).filter(
      (entry) => entry.score > windowStart
    );
    this.rateLimitZsets.set(windowKey, currentEntries);

    if (currentEntries.length >= limit) {
      const oldestScore = currentEntries[0]?.score ?? nowMs;
      const resetAtMs = oldestScore + windowMs;
      const retryAfterMs = Math.max(0, resetAtMs - nowMs);
      return [0, currentEntries.length, 0, resetAtMs, retryAfterMs];
    }

    const nextSeq = (this.rateLimitSeqs.get(seqKey) ?? 0) + 1;
    this.rateLimitSeqs.set(seqKey, nextSeq);
    currentEntries.push({ score: nowMs, member: `${nowMs}:${nextSeq}` });
    currentEntries.sort((a, b) => a.score - b.score);

    const newCount = currentEntries.length;
    const remaining = Math.max(0, limit - newCount);
    const oldestScore = currentEntries[0]?.score ?? nowMs;
    const resetAtMs = oldestScore + windowMs;
    return [1, newCount, remaining, resetAtMs, 0];
  }

  private evalClaimIdempotency(key: string, argv: readonly string[]): [number, string] {
    const existing = this.strings.get(key);
    if (existing !== undefined) {
      return [0, existing.value];
    }
    const payload = argv[0] ?? '';
    const ttlSeconds = Number(argv[1]);
    this.strings.set(key, { value: payload, ttlSeconds });
    return [1, payload];
  }
}

describe('@orbit/redis', () => {
  describe('keyspace builders and Cluster hash tags', () => {
    it('builds canonical ORBIT Redis keys matching Migration.md section 5.2', () => {
      expect(geoIndexKey(JURISDICTION_ID, 'ambulance')).toBe(
        `orbit:geo:${JURISDICTION_ID}:ambulance`
      );
      expect(unitStateKey(UNIT_ID_1)).toBe(`orbit:unit:state:${UNIT_ID_1}`);
      expect(locationIngestStreamKey()).toBe(LOCATION_INGEST_STREAM_KEY);
      expect(LOCATION_INGEST_STREAM_KEY).toBe('orbit:stream:location_ingest');
      expect(etaCacheKey(INCIDENT_ID, UNIT_ID_1)).toBe(
        `orbit:cache:eta:${INCIDENT_ID}:${UNIT_ID_1}`
      );

      const queryHash = hashGeoQuery('  MG Road, Bengaluru  ');
      expect(queryHash).toBe(hashGeoQuery('mg road, bengaluru'));
      expect(geoCacheKey(queryHash)).toBe(`orbit:cache:geo:${queryHash}`);

      expect(idempotencyKey('dispatch.create', IDEM_KEY)).toBe(
        `orbit:idem:dispatch.create:${IDEM_KEY}`
      );
      expect(realtimeJurisdictionChannel(JURISDICTION_ID)).toBe(
        `orbit:rt:jurisdiction:${JURISDICTION_ID}`
      );
      expect(realtimeUnitChannel(UNIT_ID_1)).toBe(`orbit:rt:unit:${UNIT_ID_1}`);
      expect(realtimeIncidentChannel(INCIDENT_ID)).toBe(`orbit:rt:incident:${INCIDENT_ID}`);
    });

    it('attaches identical Cluster {...} hash tags across multi-key rate-limit keys', () => {
      expect(rateLimitKey('location', 'AMB-101')).toBe('orbit:rl:{location:AMB-101}');

      const clusterKeys = rateLimitClusterKeys('maps', '203.0.113.10');
      expect(clusterKeys.hashTag).toBe('{maps:203.0.113.10}');
      expect(clusterKeys.baseKey).toBe('orbit:rl:{maps:203.0.113.10}');
      expect(clusterKeys.windowKey).toBe('orbit:rl:{maps:203.0.113.10}:window');
      expect(clusterKeys.seqKey).toBe('orbit:rl:{maps:203.0.113.10}:seq');

      const tagMatchWindow = clusterKeys.windowKey.match(/\{[^}]+\}/)?.[0];
      const tagMatchSeq = clusterKeys.seqKey.match(/\{[^}]+\}/)?.[0];
      expect(tagMatchWindow).toBe('{maps:203.0.113.10}');
      expect(tagMatchSeq).toBe(tagMatchWindow);
    });

    it('rejects braces or whitespace that would corrupt Redis Cluster hash tags', () => {
      expect(() => rateLimitClusterKeys('maps{bad}', 'user-1')).toThrow(DomainError);
      expect(() => rateLimitKey('maps', 'user 1')).toThrow(DomainError);
    });
  });

  describe('createRedisClient and health checks', () => {
    it('supports ioredis Redis and Cluster structural compatibility and config modes', () => {
      const acceptCommandClient = (client: RedisCommandClient): RedisCommandClient => client;
      const acceptSubscriberClient = (client: RedisSubscriberClient): RedisSubscriberClient =>
        client;

      const single = createRedisClient({
        mode: 'single',
        url: 'rediss://127.0.0.1:6379',
        lazyConnect: true,
        tls: { enabled: true, rejectUnauthorized: false },
      });
      expect(single).toBeInstanceOf(Redis);
      expect(isClusterClient(single)).toBe(false);
      expect(acceptCommandClient(single)).toBe(single);
      expect(acceptSubscriberClient(single)).toBe(single);
      single.disconnect();

      const cluster = createRedisClient({
        mode: 'cluster',
        nodes: ['redis://127.0.0.1:7000', { host: '127.0.0.1', port: 7001 }],
        lazyConnect: true,
        scaleReads: 'slave',
        tls: { enabled: true, rejectUnauthorized: false },
      });
      expect(cluster).toBeInstanceOf(Cluster);
      expect(isClusterClient(cluster)).toBe(true);
      const asOrbit: OrbitRedisClient = cluster;
      expect(acceptCommandClient(asOrbit)).toBe(cluster);
      cluster.disconnect();
    });

    it('rejects invalid Redis URLs and invalid cluster node endpoints', () => {
      expect(() =>
        createRedisClient({ mode: 'single', url: 'http://localhost:6379', lazyConnect: true })
      ).toThrow(DomainError);
      expect(() =>
        createRedisClient({ mode: 'cluster', nodes: ['invalid-node-without-port'] })
      ).toThrow(DomainError);
    });

    it('reports health status from PING', async () => {
      const stub = new InMemoryRedisStub();
      const healthy = await checkRedisHealth(stub);
      expect(healthy.ok).toBe(true);

      stub.failPingWith = new Error('ECONNREFUSED');
      const unhealthy = await checkRedisHealth(stub);
      expect(unhealthy.ok).toBe(false);
      expect(unhealthy.error).toContain('ECONNREFUSED');
    });
  });

  describe('GEO index helpers', () => {
    it('adds, searches nearest units in ascending distance order, and removes units', async () => {
      const stub = new InMemoryRedisStub();

      const added1 = await upsertResponderGeo(stub, {
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'ambulance',
        unitId: UNIT_ID_1,
        coordinates: { lat: 12.9716, lng: 77.5946 },
      });
      const added2 = await upsertResponderGeo(stub, {
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'ambulance',
        unitId: UNIT_ID_2,
        coordinates: { lat: 12.9816, lng: 77.6046 },
      });
      expect(added1).toBe(1);
      expect(added2).toBe(1);

      const candidates = await searchNearestResponders(stub, {
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'ambulance',
        center: { lat: 12.972, lng: 77.595 },
        radiusMeters: 5000,
        limit: 5,
      });

      expect(candidates.map((c) => c.unitId)).toEqual([UNIT_ID_1, UNIT_ID_2]);
      expect(candidates[0]?.distanceMeters).toBeLessThan(candidates[1]?.distanceMeters ?? 0);
      expect(candidates[0]?.coordinates).toEqual({ lat: 12.9716, lng: 77.5946 });

      const removed = await removeResponderGeo(stub, {
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'ambulance',
        unitId: UNIT_ID_1,
      });
      expect(removed).toBe(1);

      const afterRemove = await searchNearestResponders(stub, {
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'ambulance',
        center: { lat: 12.972, lng: 77.595 },
        radiusMeters: 5000,
      });
      expect(afterRemove.map((c) => c.unitId)).toEqual([UNIT_ID_2]);
    });
  });

  describe('monotonic unit state guard (Lua)', () => {
    it('accepts strictly increasing seq and rejects stale or duplicate seq fixes', async () => {
      const stub = new InMemoryRedisStub();

      const first = await updateUnitStateIfNewer(stub, {
        unitId: UNIT_ID_1,
        lat: 12.9716,
        lng: 77.5946,
        seq: parseSeqNumber(10),
        observedAt: '2026-12-19T01:00:00.000Z',
        status: 'on-duty',
      });
      expect(first).toEqual({ accepted: true, seq: 10 });

      const duplicate = await updateUnitStateIfNewer(stub, {
        unitId: UNIT_ID_1,
        lat: 12.97,
        lng: 77.59,
        seq: parseSeqNumber(10),
        observedAt: '2026-12-19T00:59:59.000Z',
        status: 'on-duty',
      });
      expect(duplicate).toEqual({ accepted: false, reason: 'stale_seq', lastSeq: 10 });

      const stale = await updateUnitStateIfNewer(stub, {
        unitId: UNIT_ID_1,
        lat: 12.96,
        lng: 77.58,
        seq: parseSeqNumber(8),
        observedAt: '2026-12-19T00:59:50.000Z',
        status: 'off-duty',
      });
      expect(stale).toEqual({ accepted: false, reason: 'stale_seq', lastSeq: 10 });

      // State remains at seq 10
      const stateAfterStale = await getUnitState(stub, UNIT_ID_1);
      expect(stateAfterStale).toEqual({
        unitId: UNIT_ID_1,
        lat: 12.9716,
        lng: 77.5946,
        seq: 10,
        observedAt: '2026-12-19T01:00:00.000Z',
        status: 'on-duty',
      });

      const newer = await updateUnitStateIfNewer(stub, {
        unitId: UNIT_ID_1,
        lat: 12.975,
        lng: 77.598,
        seq: parseSeqNumber(11),
        observedAt: '2026-12-19T01:00:05.000Z',
        status: 'dispatched',
        ttlSeconds: 90,
      });
      expect(newer).toEqual({ accepted: true, seq: 11 });
      expect(stub.hashes.get(unitStateKey(UNIT_ID_1))?.ttlSeconds).toBe(90);

      const finalState = await getUnitState(stub, UNIT_ID_1);
      expect(finalState?.seq).toBe(11);
      expect(finalState?.status).toBe('dispatched');
    });
  });

  describe('Cluster-safe Lua sliding-window rate limiter', () => {
    it('passes hash-tagged keys to Lua and enforces sliding-window thresholds across time', async () => {
      const stub = new InMemoryRedisStub();

      const r1 = await checkRateLimit(stub, {
        scope: 'location-ping',
        principalId: 'AMB-101',
        limit: 2,
        windowMs: 1000,
        nowMs: 10_000,
      });
      expect(r1).toEqual({
        allowed: true,
        limit: 2,
        currentCount: 1,
        remaining: 1,
        resetAtMs: 11_000,
        retryAfterMs: 0,
      });

      // Verify both Lua KEYS share the exact Cluster {...} hash tag
      const lastEval = stub.evalCalls.at(-1);
      expect(lastEval?.script).toBe(SLIDING_WINDOW_RATE_LIMIT_LUA);
      expect(lastEval?.keys).toEqual([
        'orbit:rl:{location-ping:AMB-101}:window',
        'orbit:rl:{location-ping:AMB-101}:seq',
      ]);

      const r2 = await checkRateLimit(stub, {
        scope: 'location-ping',
        principalId: 'AMB-101',
        limit: 2,
        windowMs: 1000,
        nowMs: 10_200,
      });
      expect(r2.allowed).toBe(true);
      expect(r2.remaining).toBe(0);

      // 3rd call inside the 1000ms window is rejected
      const r3 = await checkRateLimit(stub, {
        scope: 'location-ping',
        principalId: 'AMB-101',
        limit: 2,
        windowMs: 1000,
        nowMs: 10_500,
      });
      expect(r3).toEqual({
        allowed: false,
        limit: 2,
        currentCount: 2,
        remaining: 0,
        resetAtMs: 11_000,
        retryAfterMs: 500,
      });

      // At t=11_000, the t=10_000 entry expires from the sliding window
      const r4 = await checkRateLimit(stub, {
        scope: 'location-ping',
        principalId: 'AMB-101',
        limit: 2,
        windowMs: 1000,
        nowMs: 11_000,
      });
      expect(r4.allowed).toBe(true);
      expect(r4.currentCount).toBe(2);
      expect(r4.resetAtMs).toBe(11_200);
    });
  });

  describe('GPS ingestion stream, caches, idempotency, and Pub/Sub', () => {
    it('appends, reads via consumer group idempotently, and acknowledges location stream events', async () => {
      const stub = new InMemoryRedisStub();

      const firstGroup = await ensureLocationStreamGroup(stub, { groupName: 'location-sink' });
      const repeatGroup = await ensureLocationStreamGroup(stub, { groupName: 'location-sink' });
      expect(firstGroup.created).toBe(true);
      expect(repeatGroup.created).toBe(false);

      const entryId = await appendLocationStreamEvent(stub, {
        responderId: RESPONDER_ID,
        unitId: UNIT_ID_1,
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'ambulance',
        lat: 12.9716,
        lng: 77.5946,
        accuracy: 4.5,
        heading: 180,
        seq: parseSeqNumber(1),
        observedAt: '2026-12-19T01:00:00.000Z',
        status: 'on-duty',
      });
      expect(entryId).toBe('1700000000000-0');

      const batch = await readLocationStreamBatch(stub, {
        groupName: 'location-sink',
        consumerName: 'worker-1',
        count: 10,
      });
      expect(batch).toHaveLength(1);
      expect(batch[0]?.event).toEqual({
        responderId: RESPONDER_ID,
        unitId: UNIT_ID_1,
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'ambulance',
        lat: 12.9716,
        lng: 77.5946,
        accuracy: 4.5,
        heading: 180,
        seq: 1,
        observedAt: '2026-12-19T01:00:00.000Z',
        status: 'on-duty',
      });

      const ackCount = await ackLocationStreamEvents(stub, {
        groupName: 'location-sink',
        ids: batch.map((r) => r.id),
      });
      expect(ackCount).toBe(1);

      const emptyBatch = await readLocationStreamBatch(stub, {
        groupName: 'location-sink',
        consumerName: 'worker-1',
      });
      expect(emptyBatch).toEqual([]);
    });

    it('stores, reads, and invalidates ETA and geocode caches', async () => {
      const stub = new InMemoryRedisStub();

      expect(await getCachedEta(stub, INCIDENT_ID, UNIT_ID_1)).toBeNull();
      await setCachedEta(stub, INCIDENT_ID, UNIT_ID_1, {
        durationSeconds: 245,
        distanceMeters: 1820,
        encodedPolyline: 'abcd1234',
        origin: { lat: 12.9716, lng: 77.5946 },
        destination: { lat: 12.98, lng: 77.61 },
        computedAt: '2026-12-19T01:00:00.000Z',
      });
      expect(stub.strings.get(etaCacheKey(INCIDENT_ID, UNIT_ID_1))?.ttlSeconds).toBe(15);
      expect(await getCachedEta(stub, INCIDENT_ID, UNIT_ID_1)).toEqual({
        durationSeconds: 245,
        distanceMeters: 1820,
        encodedPolyline: 'abcd1234',
        origin: { lat: 12.9716, lng: 77.5946 },
        destination: { lat: 12.98, lng: 77.61 },
        computedAt: '2026-12-19T01:00:00.000Z',
      });
      expect(await invalidateCachedEta(stub, INCIDENT_ID, UNIT_ID_1)).toBe(1);
      expect(await getCachedEta(stub, INCIDENT_ID, UNIT_ID_1)).toBeNull();

      const hash = hashGeoQuery('Indiranagar, Bengaluru');
      await setCachedGeocode(stub, hash, {
        location: { lat: 12.9784, lng: 77.6408, city: 'Bengaluru' },
        formattedAddress: 'Indiranagar, Bengaluru, Karnataka',
        cachedAt: '2026-12-19T01:00:00.000Z',
      });
      expect(await getCachedGeocode(stub, hash)).toEqual({
        location: { lat: 12.9784, lng: 77.6408, city: 'Bengaluru' },
        formattedAddress: 'Indiranagar, Bengaluru, Karnataka',
        cachedAt: '2026-12-19T01:00:00.000Z',
      });
      expect(await invalidateCachedGeocode(stub, hash)).toBe(1);
      expect(await getCachedGeocode(stub, hash)).toBeNull();
    });

    it('handles idempotency acquire, in-progress, completed replay, conflict, and release', async () => {
      const stub = new InMemoryRedisStub();

      const acquired = await claimIdempotencyKey(stub, {
        route: 'dispatch.create',
        key: IDEM_KEY,
        requestHash: 'sha256-a',
      });
      expect(acquired).toEqual({ status: 'acquired' });

      const inProgress = await claimIdempotencyKey(stub, {
        route: 'dispatch.create',
        key: IDEM_KEY,
        requestHash: 'sha256-a',
      });
      expect(inProgress).toEqual({ status: 'in_progress' });

      const conflict = await claimIdempotencyKey(stub, {
        route: 'dispatch.create',
        key: IDEM_KEY,
        requestHash: 'sha256-different',
      });
      expect(conflict).toEqual({ status: 'conflict', existingRequestHash: 'sha256-a' });

      await completeIdempotencyKey(stub, {
        route: 'dispatch.create',
        key: IDEM_KEY,
        requestHash: 'sha256-a',
        responseStatus: 201,
        responseBody: { assignmentId: 'assign-1' },
        nowIso: '2026-12-19T01:00:01.000Z',
      });

      const replay = await claimIdempotencyKey(stub, {
        route: 'dispatch.create',
        key: IDEM_KEY,
        requestHash: 'sha256-a',
      });
      expect(replay).toEqual({
        status: 'completed',
        responseStatus: 201,
        responseBody: { assignmentId: 'assign-1' },
        completedAt: '2026-12-19T01:00:01.000Z',
      });

      expect(await releaseIdempotencyKey(stub, { route: 'dispatch.create', key: IDEM_KEY })).toBe(
        1
      );
      const reacquired = await claimIdempotencyKey(stub, {
        route: 'dispatch.create',
        key: IDEM_KEY,
        requestHash: 'sha256-a',
      });
      expect(reacquired).toEqual({ status: 'acquired' });
    });

    it('publishes and subscribes validated WsServerEvent payloads across scoped channels', async () => {
      const stub = new InMemoryRedisStub();
      const received: Array<{ channel: string; event: WsServerEvent }> = [];
      const errors: Error[] = [];

      const subscription = await subscribeRealtimeEvents(stub, {
        channels: [
          realtimeJurisdictionChannel(JURISDICTION_ID),
          realtimeUnitChannel(UNIT_ID_1),
          realtimeIncidentChannel(INCIDENT_ID),
        ],
        onEvent: (msg) => received.push(msg),
        onError: (err) => errors.push(err),
      });

      const mapEvent: WsServerEvent = {
        type: 'map.delta',
        jurisdictionId: JURISDICTION_ID,
        seq: parseSeqNumber(1),
        timestamp: '2026-12-19T01:00:00.000Z',
        updates: [
          {
            responderId: RESPONDER_ID,
            unitId: UNIT_ID_1,
            serviceType: 'ambulance',
            status: 'on-duty',
            location: { lat: 12.9716, lng: 77.5946 },
            observedAt: '2026-12-19T01:00:00.000Z',
          },
        ],
      };

      const trackingEvent: WsServerEvent = {
        type: 'tracking.delta',
        incidentId: INCIDENT_ID,
        incidentStatus: 'dispatched',
        seq: parseSeqNumber(2),
        timestamp: '2026-12-19T01:00:05.000Z',
        etaSeconds: 180,
      };

      const unitEvent: WsServerEvent = {
        type: 'heartbeat',
        seq: parseSeqNumber(3),
        timestamp: '2026-12-19T01:00:10.000Z',
      };

      await publishJurisdictionEvent(stub, JURISDICTION_ID, mapEvent);
      await publishIncidentEvent(stub, INCIDENT_ID, trackingEvent);
      await publishUnitEvent(stub, UNIT_ID_1, unitEvent);

      // Invalid payload on subscribed channel routes to onError without throwing
      await stub.publish(realtimeIncidentChannel(INCIDENT_ID), '{"bad":true}');

      expect(received).toHaveLength(3);
      expect(received[0]?.event).toEqual(mapEvent);
      expect(received[1]?.event).toEqual(trackingEvent);
      expect(received[2]?.event).toEqual(unitEvent);
      expect(errors).toHaveLength(1);

      await subscription.unsubscribe();
      await publishIncidentEvent(stub, INCIDENT_ID, trackingEvent);
      expect(received).toHaveLength(3);
    });
  });
});
