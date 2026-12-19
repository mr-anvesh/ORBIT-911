import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseIncidentId,
  parseJurisdictionId,
  parseResponderId,
  parseSeqNumber,
  parseUnitId,
} from '@orbit/contracts';
import { createLogger } from '@orbit/observability';
import {
  GrpcStatus,
  Metadata,
  ORBIT_METADATA_KEYS,
  ServerCredentials,
  credentials,
  healthV1,
  locationV1,
  type ServiceError,
} from '@orbit/proto';
import type { RedisCommandClient } from '@orbit/redis';
import { createLocationGrpcApp, type LocationGrpcApp } from '../src/app.js';
import { loadLocationServiceConfig, type LocationServiceConfig } from '../src/config/index.js';
import {
  CompositeLocationRepository,
  InMemoryLocationRepository,
  type LocationPrismaClient,
} from '../src/models/location-repository.js';
import {
  GoogleMapsClient,
  nearbyPlaces,
  type FetchFn,
} from '../src/services/google-maps-client.js';
import { CircuitBreaker, CircuitBreakerOpenError } from '../src/utils/circuit-breaker.js';
import { estimateApproximateRoute, haversineDistanceMeters } from '../src/utils/geo.js';

const JURISDICTION_ID = parseJurisdictionId('11111111-1111-4111-8111-111111111111');
const RESPONDER_A = parseResponderId('22222222-2222-4222-8222-222222222222');
const RESPONDER_B = parseResponderId('33333333-3333-4333-8333-333333333333');
const RESPONDER_C = parseResponderId('44444444-4444-4444-8444-444444444444');
const INCIDENT_ID = parseIncidentId('55555555-5555-4555-8555-555555555555');
const UNIT_A = parseUnitId('POL-01');
const UNIT_B = parseUnitId('POL-02');
const UNIT_C = parseUnitId('AMB-01');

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

function createFailingRedisStub(): RedisCommandClient {
  const fail = async (): Promise<never> => {
    throw new Error('Redis connection refused');
  };
  return {
    ping: fail,
    get: fail,
    set: fail,
    setex: fail,
    del: fail,
    hgetall: fail,
    geoadd: fail,
    geosearch: fail,
    zrem: fail,
    xadd: fail,
    xgroup: fail,
    xreadgroup: fail,
    xack: fail,
    publish: fail,
    eval: fail,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('@orbit/location-service gRPC microservice', () => {
  let config: LocationServiceConfig;
  let repository: InMemoryLocationRepository;
  let app: LocationGrpcApp;
  let locationClient: locationV1.LocationServiceClient;
  let healthClient: healthV1.HealthClient;
  let fetchMock: ReturnType<typeof vi.fn<FetchFn>>;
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

    config = loadLocationServiceConfig({
      GRPC_HOST: '127.0.0.1',
      GRPC_PORT: '0',
      GOOGLE_MAPS_API_KEY: 'test-maps-key',
      ETA_CACHE_TTL_SECONDS: '60',
      DEFAULT_CANDIDATE_RADIUS_METERS: '25000',
      MAX_LOCATION_STALENESS_SECONDS: '30',
      GOOGLE_MAPS_BREAKER_FAILURE_THRESHOLD: '2',
      GOOGLE_MAPS_BREAKER_COOLDOWN_MS: '10000',
    });

    fetchMock = vi.fn<FetchFn>();
    repository = new InMemoryLocationRepository({ nowMs: () => currentNowMs });

    const googleMapsClient = new GoogleMapsClient({
      apiKey: config.googleMapsApiKey,
      fetchFn: fetchMock,
      timeoutMs: config.googleMapsTimeoutMs,
      failureThreshold: config.googleMapsBreakerFailureThreshold,
      cooldownMs: config.googleMapsBreakerCooldownMs,
      nowMs: () => currentNowMs,
    });

    app = await createLocationGrpcApp({
      config,
      repository,
      googleMapsClient,
      logger: createLogger({
        service: 'location-service-test',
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
    locationClient = new locationV1.LocationServiceClient(target, credentials.createInsecure());
    healthClient = new healthV1.HealthClient(target, credentials.createInsecure());
  });

  beforeEach(() => {
    currentNowMs = Date.parse('2026-12-20T00:00:00.000Z');
    logLines = [];
    fetchMock.mockReset();
  });

  afterAll(async () => {
    locationClient.close();
    healthClient.close();
    await app.shutdown();
  });

  it('Health.Check returns SERVING for LocationService and SERVICE_UNKNOWN for unknown service', async () => {
    const defaultHealth = await unaryCall(healthClient.check.bind(healthClient), {
      service: '',
    });
    expect(defaultHealth.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVING);

    const locHealth = await unaryCall(healthClient.check.bind(healthClient), {
      service: 'orbit.location.v1.LocationService',
    });
    expect(locHealth.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVING);

    const unknownHealth = await unaryCall(healthClient.check.bind(healthClient), {
      service: 'orbit.other.v1.Unknown',
    });
    expect(unknownHealth.status).toBe(healthV1.HealthCheckResponse_ServingStatus.SERVICE_UNKNOWN);
  });

  it('SetResponderDuty validates duty status, serviceType, and E.164 phoneNumber', async () => {
    const onDuty = await unaryCall(locationClient.setResponderDuty.bind(locationClient), {
      responderId: RESPONDER_A,
      unitId: UNIT_A,
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'police',
      phoneNumber: '+15551234567',
      status: 'on-duty',
    });

    expect(onDuty).toEqual({
      responderId: RESPONDER_A,
      unitId: UNIT_A,
      status: 'on-duty',
      updatedAt: new Date(currentNowMs).toISOString(),
    });

    const busy = await unaryCall(locationClient.setResponderDuty.bind(locationClient), {
      responderId: RESPONDER_B,
      unitId: UNIT_B,
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'police',
      phoneNumber: '',
      status: 'busy',
    });
    expect(busy.status).toBe('busy');

    const offDuty = await unaryCall(locationClient.setResponderDuty.bind(locationClient), {
      responderId: RESPONDER_C,
      unitId: UNIT_C,
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'ambulance',
      phoneNumber: '',
      status: 'off-duty',
    });
    expect(offDuty.status).toBe('off-duty');

    // Missing phone on on-duty -> INVALID_ARGUMENT
    await expect(
      unaryCall(locationClient.setResponderDuty.bind(locationClient), {
        responderId: RESPONDER_A,
        unitId: UNIT_A,
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'police',
        phoneNumber: '',
        status: 'on-duty',
      })
    ).rejects.toMatchObject({ code: GrpcStatus.INVALID_ARGUMENT });

    // Invalid duty status -> INVALID_ARGUMENT
    await expect(
      unaryCall(locationClient.setResponderDuty.bind(locationClient), {
        responderId: RESPONDER_A,
        unitId: UNIT_A,
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'police',
        phoneNumber: '+15551234567',
        status: 'sleeping',
      })
    ).rejects.toMatchObject({ code: GrpcStatus.INVALID_ARGUMENT });
  });

  it('IngestLocation accepts monotonic seq, rejects stale/duplicate seq, and rejects invalid coordinates', async () => {
    const metadata = new Metadata();
    metadata.set(ORBIT_METADATA_KEYS.correlationId, 'corr-ingest-001');

    const observedAt = new Date(currentNowMs).toISOString();
    const first = await unaryCall(
      locationClient.ingestLocation.bind(locationClient),
      {
        responderId: RESPONDER_A,
        unitId: UNIT_A,
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'police',
        lat: 28.6139,
        lng: 77.209,
        accuracyMeters: 5,
        headingDegrees: 90,
        observedAt,
        seq: 10,
      },
      metadata
    );

    expect(first).toEqual({ accepted: true, rejectionReason: '', latestSeq: 10 });

    const duplicate = await unaryCall(locationClient.ingestLocation.bind(locationClient), {
      responderId: RESPONDER_A,
      unitId: UNIT_A,
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'police',
      lat: 28.614,
      lng: 77.2091,
      accuracyMeters: 5,
      headingDegrees: 90,
      observedAt,
      seq: 10,
    });
    expect(duplicate).toEqual({ accepted: false, rejectionReason: 'stale_seq', latestSeq: 10 });

    const older = await unaryCall(locationClient.ingestLocation.bind(locationClient), {
      responderId: RESPONDER_A,
      unitId: UNIT_A,
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'police',
      lat: 28.614,
      lng: 77.2091,
      accuracyMeters: 5,
      headingDegrees: 90,
      observedAt,
      seq: 7,
    });
    expect(older).toEqual({ accepted: false, rejectionReason: 'stale_seq', latestSeq: 10 });

    const newer = await unaryCall(locationClient.ingestLocation.bind(locationClient), {
      responderId: RESPONDER_A,
      unitId: UNIT_A,
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'police',
      lat: 28.615,
      lng: 77.21,
      accuracyMeters: 4,
      headingDegrees: 180,
      observedAt,
      seq: 11,
    });
    expect(newer).toEqual({ accepted: true, rejectionReason: '', latestSeq: 11 });

    // Only the 2 accepted updates are appended to the stream
    expect(repository.getStreamEvents()).toHaveLength(2);
    expect(logLines.join('')).toContain('corr-ingest-001');

    // Invalid coordinates -> INVALID_ARGUMENT
    await expect(
      unaryCall(locationClient.ingestLocation.bind(locationClient), {
        responderId: RESPONDER_A,
        unitId: UNIT_A,
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'police',
        lat: 91,
        lng: 77.21,
        accuracyMeters: 4,
        headingDegrees: 180,
        observedAt,
        seq: 12,
      })
    ).rejects.toMatchObject({ code: GrpcStatus.INVALID_ARGUMENT });

    await expect(
      unaryCall(locationClient.ingestLocation.bind(locationClient), {
        responderId: RESPONDER_A,
        unitId: UNIT_A,
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'police',
        lat: 28.6,
        lng: -181,
        accuracyMeters: 4,
        headingDegrees: 180,
        observedAt,
        seq: 12,
      })
    ).rejects.toMatchObject({ code: GrpcStatus.INVALID_ARGUMENT });
  });

  it('FindNearestFreeCandidates returns fresh on-duty units within radius and excludes busy/stale units', async () => {
    const freshObservedAt = new Date(currentNowMs - 5_000).toISOString();
    const staleObservedAt = new Date(currentNowMs - 45_000).toISOString();

    await unaryCall(locationClient.setResponderDuty.bind(locationClient), {
      responderId: RESPONDER_A,
      unitId: UNIT_A,
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'police',
      phoneNumber: '+15551234567',
      status: 'on-duty',
    });
    await unaryCall(locationClient.setResponderDuty.bind(locationClient), {
      responderId: RESPONDER_B,
      unitId: UNIT_B,
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'police',
      phoneNumber: '+15557654321',
      status: 'busy',
    });
    await unaryCall(locationClient.setResponderDuty.bind(locationClient), {
      responderId: RESPONDER_C,
      unitId: UNIT_C,
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'police',
      phoneNumber: '+15559999999',
      status: 'on-duty',
    });

    await unaryCall(locationClient.ingestLocation.bind(locationClient), {
      responderId: RESPONDER_A,
      unitId: UNIT_A,
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'police',
      lat: 28.616,
      lng: 77.21,
      accuracyMeters: 5,
      headingDegrees: 0,
      observedAt: freshObservedAt,
      seq: 20,
    });
    await unaryCall(locationClient.ingestLocation.bind(locationClient), {
      responderId: RESPONDER_B,
      unitId: UNIT_B,
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'police',
      lat: 28.614,
      lng: 77.209,
      accuracyMeters: 5,
      headingDegrees: 0,
      observedAt: freshObservedAt,
      seq: 20,
    });
    await unaryCall(locationClient.ingestLocation.bind(locationClient), {
      responderId: RESPONDER_C,
      unitId: UNIT_C,
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'police',
      lat: 28.6145,
      lng: 77.2095,
      accuracyMeters: 5,
      headingDegrees: 0,
      observedAt: staleObservedAt,
      seq: 20,
    });

    const result = await unaryCall(locationClient.findNearestFreeCandidates.bind(locationClient), {
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'police',
      targetLat: 28.6139,
      targetLng: 77.209,
      radiusMeters: 5_000,
      limit: 5,
      maxStalenessSeconds: 30,
    });

    expect(result.fallbackUsed).toBe(false);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.unitId).toBe(UNIT_A);
    expect(result.candidates[0]?.phoneNumber).toBe('+15551234567');
  });

  it('ComputeRouteEta calls Google Maps Routes API, caches hits, and falls back to haversine when circuit breaker opens', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        routes: [
          {
            duration: '420s',
            distanceMeters: 3150,
            polyline: { encodedPolyline: 'abc_encoded_poly' },
          },
        ],
      })
    );

    const first = await unaryCall(locationClient.computeRouteEta.bind(locationClient), {
      incidentId: INCIDENT_ID,
      unitId: UNIT_A,
      originLat: 28.6139,
      originLng: 77.209,
      destinationLat: 28.63,
      destinationLng: 77.22,
      includePolyline: true,
    });

    expect(first).toEqual({
      durationSeconds: 420,
      distanceMeters: 3150,
      encodedPolyline: 'abc_encoded_poly',
      cached: false,
      approximate: false,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0] ?? [];
    expect(calledUrl).toBe('https://routes.googleapis.com/directions/v2:computeRoutes');
    const headers = calledInit?.headers as Record<string, string>;
    expect(headers['X-Goog-Api-Key']).toBe('test-maps-key');
    expect(headers['X-Goog-FieldMask']).toContain('routes.polyline.encodedPolyline');

    // Second call with same incidentId/unitId hits cache without calling fetch
    const cachedHit = await unaryCall(locationClient.computeRouteEta.bind(locationClient), {
      incidentId: INCIDENT_ID,
      unitId: UNIT_A,
      originLat: 28.6139,
      originLng: 77.209,
      destinationLat: 28.63,
      destinationLng: 77.22,
      includePolyline: true,
    });

    expect(cachedHit).toEqual({
      durationSeconds: 420,
      distanceMeters: 3150,
      encodedPolyline: 'abc_encoded_poly',
      cached: true,
      approximate: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Advance past cache TTL and force 2 consecutive upstream errors to open breaker (threshold = 2)
    currentNowMs += 61_000;
    fetchMock.mockResolvedValue(jsonResponse({ error: { message: 'upstream down' } }, 503));

    const expectedFallback = estimateApproximateRoute(
      { lat: 28.6139, lng: 77.209 },
      { lat: 28.63, lng: 77.22 }
    );

    const fail1 = await unaryCall(locationClient.computeRouteEta.bind(locationClient), {
      incidentId: INCIDENT_ID,
      unitId: UNIT_B,
      originLat: 28.6139,
      originLng: 77.209,
      destinationLat: 28.63,
      destinationLng: 77.22,
      includePolyline: false,
    });
    expect(fail1.approximate).toBe(true);
    expect(fail1.cached).toBe(false);
    expect(fail1.distanceMeters).toBe(expectedFallback.distanceMeters);

    const fail2 = await unaryCall(locationClient.computeRouteEta.bind(locationClient), {
      incidentId: INCIDENT_ID,
      unitId: UNIT_B,
      originLat: 28.6139,
      originLng: 77.209,
      destinationLat: 28.63,
      destinationLng: 77.22,
      includePolyline: false,
    });
    expect(fail2.approximate).toBe(true);
    expect(app.googleMapsClient.getCircuitState()).toBe('open');

    const callsBeforeOpenFallback = fetchMock.mock.calls.length;
    const whileOpen = await unaryCall(locationClient.computeRouteEta.bind(locationClient), {
      incidentId: INCIDENT_ID,
      unitId: UNIT_B,
      originLat: 28.6139,
      originLng: 77.209,
      destinationLat: 28.63,
      destinationLng: 77.22,
      includePolyline: false,
    });
    expect(whileOpen.approximate).toBe(true);
    expect(whileOpen.durationSeconds).toBe(expectedFallback.durationSeconds);
    // Open circuit short-circuits upstream HTTP call
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeOpenFallback);
  });

  it('CompositeLocationRepository falls back to PostGIS with fallbackUsed=true when Redis is down', async () => {
    const observedAt = new Date('2026-12-20T00:00:00.000Z');
    const prismaStub: LocationPrismaClient = {
      responder: {
        upsert: async (args) => ({
          id: args.create.id ?? RESPONDER_A,
          jurisdictionId: args.create.jurisdictionId,
          unitId: args.create.unitId,
          serviceType: args.create.serviceType,
          phoneNumber: args.create.phoneNumber ?? null,
          status: args.create.status ?? 'off-duty',
          createdAt: observedAt,
          updatedAt: observedAt,
        }),
        findUnique: async () => null,
        findMany: async () => [],
      },
      $queryRaw: async <T>(): Promise<T> =>
        [
          {
            id: RESPONDER_A,
            unitId: UNIT_A,
            phoneNumber: '+15551234567',
            lat: 28.615,
            lng: 77.21,
            distanceMeters: 155,
            observedAt,
          },
        ] as unknown as T,
      $executeRaw: async () => 1,
    };

    const composite = new CompositeLocationRepository({
      redis: createFailingRedisStub(),
      prisma: prismaStub,
      logger: createLogger({ service: 'composite-test', level: 'silent' }),
    });

    const ingestResult = await composite.ingestLocation({
      responderId: RESPONDER_A,
      unitId: UNIT_A,
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'police',
      lat: 28.615,
      lng: 77.21,
      observedAt: observedAt.toISOString(),
      seq: parseSeqNumber(1),
    });
    expect(ingestResult).toEqual({ accepted: true, latestSeq: 1 });

    const found = await composite.findNearestFreeCandidates({
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'police',
      targetLat: 28.6139,
      targetLng: 77.209,
      radiusMeters: 25_000,
      limit: 5,
      maxStalenessSeconds: 30,
      nowMs: observedAt.getTime(),
    });

    expect(found.fallbackUsed).toBe(true);
    expect(found.candidates).toEqual([
      {
        responderId: RESPONDER_A,
        unitId: UNIT_A,
        phoneNumber: '+15551234567',
        serviceType: 'police',
        lat: 28.615,
        lng: 77.21,
        distanceMeters: 155,
        observedAt: observedAt.toISOString(),
      },
    ]);
  });

  it('nearbyPlaces calls Google Places API New and rejects cleanly when API key is missing', async () => {
    const placesFetch = vi.fn<FetchFn>().mockResolvedValueOnce(
      jsonResponse({
        places: [
          {
            id: 'place-1',
            displayName: { text: 'Central Hospital' },
            formattedAddress: '100 Main St',
            location: { latitude: 28.62, longitude: 77.21 },
            types: ['hospital'],
          },
        ],
      })
    );

    const configuredClient = new GoogleMapsClient({
      apiKey: 'places-key',
      fetchFn: placesFetch,
    });

    const result = await nearbyPlaces(configuredClient, {
      lat: 28.6139,
      lng: 77.209,
      radiusMeters: 5_000,
      includedTypes: ['hospital'],
      maxResultCount: 5,
    });

    expect(result.places).toEqual([
      {
        id: 'place-1',
        displayName: 'Central Hospital',
        formattedAddress: '100 Main St',
        location: { lat: 28.62, lng: 77.21 },
        types: ['hospital'],
      },
    ]);

    const unconfiguredClient = new GoogleMapsClient({ fetchFn: placesFetch });
    expect(unconfiguredClient.isConfigured).toBe(false);
    await expect(
      nearbyPlaces(unconfiguredClient, { lat: 28.6139, lng: 77.209, radiusMeters: 1_000 })
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('CircuitBreaker transitions closed -> open -> half_open -> closed and config/geo helpers behave deterministically', async () => {
    let now = 1_000;
    const breaker = new CircuitBreaker({
      failureThreshold: 2,
      cooldownMs: 5_000,
      nowMs: () => now,
    });

    expect(breaker.getState()).toBe('closed');
    await expect(
      breaker.execute(async () => {
        throw new Error('boom-1');
      })
    ).rejects.toThrow('boom-1');
    expect(breaker.getState()).toBe('closed');

    await expect(
      breaker.execute(async () => {
        throw new Error('boom-2');
      })
    ).rejects.toThrow('boom-2');
    expect(breaker.getState()).toBe('open');

    await expect(breaker.execute(async () => 'should-skip')).rejects.toBeInstanceOf(
      CircuitBreakerOpenError
    );

    now += 5_000;
    expect(breaker.getState()).toBe('half_open');
    await expect(breaker.execute(async () => 'recovered')).resolves.toBe('recovered');
    expect(breaker.getState()).toBe('closed');

    const distance = haversineDistanceMeters(
      { lat: 28.6139, lng: 77.209 },
      { lat: 28.6139, lng: 77.209 }
    );
    expect(distance).toBe(0);

    const defaults = loadLocationServiceConfig({});
    expect(defaults.grpcPort).toBe(50055);
    expect(defaults.etaCacheTtlSeconds).toBe(60);
    expect(defaults.defaultCandidateRadiusMeters).toBe(25_000);
    expect(defaults.maxLocationStalenessSeconds).toBe(30);
    expect(() => loadLocationServiceConfig({ GRPC_PORT: '99999' })).toThrow();

    const unhealthyApp = await createLocationGrpcApp({
      config,
      repository: new InMemoryLocationRepository(),
      logger: createLogger({ service: 'location-unhealthy', level: 'silent' }),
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
        service: 'orbit.location.v1.LocationService',
      });
      expect(res.status).toBe(healthV1.HealthCheckResponse_ServingStatus.NOT_SERVING);
    } finally {
      unhealthyHealthClient.close();
      await unhealthyApp.shutdown();
    }
  });
});
