import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGrpcClaimsMetadata } from '@orbit/auth-middleware';
import {
  parseIncidentId,
  parseJurisdictionId,
  parseResponderId,
  parseSeqNumber,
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
const DISPATCHER_ID = parseUserId('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
const UNIT_A = parseUnitId('POL-01');
const UNIT_B = parseUnitId('POL-02');
const UNIT_C = parseUnitId('AMB-01');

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
      jurisdictionId: options?.jurisdictionId ?? JURISDICTION_ID,
    },
    options?.correlationId ?? 'corr-location-test-001'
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
    const authMetadata = makeAuthMetadata();
    const onDuty = await unaryCall(
      locationClient.setResponderDuty.bind(locationClient),
      {
        responderId: RESPONDER_A,
        unitId: UNIT_A,
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'police',
        phoneNumber: '+15551234567',
        status: 'on-duty',
      },
      authMetadata
    );

    expect(onDuty).toEqual({
      responderId: RESPONDER_A,
      unitId: UNIT_A,
      status: 'on-duty',
      updatedAt: new Date(currentNowMs).toISOString(),
    });

    const busy = await unaryCall(
      locationClient.setResponderDuty.bind(locationClient),
      {
        responderId: RESPONDER_B,
        unitId: UNIT_B,
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'police',
        phoneNumber: '',
        status: 'busy',
      },
      authMetadata
    );
    expect(busy.status).toBe('busy');

    const offDuty = await unaryCall(
      locationClient.setResponderDuty.bind(locationClient),
      {
        responderId: RESPONDER_C,
        unitId: UNIT_C,
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'ambulance',
        phoneNumber: '',
        status: 'off-duty',
      },
      authMetadata
    );
    expect(offDuty.status).toBe('off-duty');

    // Missing phone on on-duty -> INVALID_ARGUMENT
    await expect(
      unaryCall(
        locationClient.setResponderDuty.bind(locationClient),
        {
          responderId: RESPONDER_A,
          unitId: UNIT_A,
          jurisdictionId: JURISDICTION_ID,
          serviceType: 'police',
          phoneNumber: '',
          status: 'on-duty',
        },
        authMetadata
      )
    ).rejects.toMatchObject({ code: GrpcStatus.INVALID_ARGUMENT });

    // Invalid duty status -> INVALID_ARGUMENT
    await expect(
      unaryCall(
        locationClient.setResponderDuty.bind(locationClient),
        {
          responderId: RESPONDER_A,
          unitId: UNIT_A,
          jurisdictionId: JURISDICTION_ID,
          serviceType: 'police',
          phoneNumber: '+15551234567',
          status: 'sleeping',
        },
        authMetadata
      )
    ).rejects.toMatchObject({ code: GrpcStatus.INVALID_ARGUMENT });
  });

  it('IngestLocation accepts monotonic seq, rejects stale/duplicate seq, and rejects invalid coordinates', async () => {
    const metadata = makeAuthMetadata({ correlationId: 'corr-ingest-001' });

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

    const duplicate = await unaryCall(
      locationClient.ingestLocation.bind(locationClient),
      {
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
      },
      metadata
    );
    expect(duplicate).toEqual({ accepted: false, rejectionReason: 'stale_seq', latestSeq: 10 });

    const older = await unaryCall(
      locationClient.ingestLocation.bind(locationClient),
      {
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
      },
      metadata
    );
    expect(older).toEqual({ accepted: false, rejectionReason: 'stale_seq', latestSeq: 10 });

    const newer = await unaryCall(
      locationClient.ingestLocation.bind(locationClient),
      {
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
      },
      metadata
    );
    expect(newer).toEqual({ accepted: true, rejectionReason: '', latestSeq: 11 });

    // Only the 2 accepted updates are appended to the stream
    expect(repository.getStreamEvents()).toHaveLength(2);
    expect(logLines.join('')).toContain('corr-ingest-001');

    // Invalid coordinates -> INVALID_ARGUMENT
    await expect(
      unaryCall(
        locationClient.ingestLocation.bind(locationClient),
        {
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
        },
        metadata
      )
    ).rejects.toMatchObject({ code: GrpcStatus.INVALID_ARGUMENT });

    await expect(
      unaryCall(
        locationClient.ingestLocation.bind(locationClient),
        {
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
        },
        metadata
      )
    ).rejects.toMatchObject({ code: GrpcStatus.INVALID_ARGUMENT });
  });

  it('FindNearestFreeCandidates returns fresh on-duty units within radius and excludes busy/stale units', async () => {
    const authMetadata = makeAuthMetadata();
    const freshObservedAt = new Date(currentNowMs - 5_000).toISOString();
    const staleObservedAt = new Date(currentNowMs - 45_000).toISOString();

    await unaryCall(
      locationClient.setResponderDuty.bind(locationClient),
      {
        responderId: RESPONDER_A,
        unitId: UNIT_A,
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'police',
        phoneNumber: '+15551234567',
        status: 'on-duty',
      },
      authMetadata
    );
    await unaryCall(
      locationClient.setResponderDuty.bind(locationClient),
      {
        responderId: RESPONDER_B,
        unitId: UNIT_B,
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'police',
        phoneNumber: '+15557654321',
        status: 'busy',
      },
      authMetadata
    );
    await unaryCall(
      locationClient.setResponderDuty.bind(locationClient),
      {
        responderId: RESPONDER_C,
        unitId: UNIT_C,
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'police',
        phoneNumber: '+15559999999',
        status: 'on-duty',
      },
      authMetadata
    );

    await unaryCall(
      locationClient.ingestLocation.bind(locationClient),
      {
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
      },
      authMetadata
    );
    await unaryCall(
      locationClient.ingestLocation.bind(locationClient),
      {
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
      },
      authMetadata
    );
    await unaryCall(
      locationClient.ingestLocation.bind(locationClient),
      {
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
      },
      authMetadata
    );

    const result = await unaryCall(
      locationClient.findNearestFreeCandidates.bind(locationClient),
      {
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'police',
        targetLat: 28.6139,
        targetLng: 77.209,
        radiusMeters: 5_000,
        limit: 5,
        maxStalenessSeconds: 30,
      },
      authMetadata
    );

    expect(result.fallbackUsed).toBe(false);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.unitId).toBe(UNIT_A);
    expect(result.candidates[0]?.phoneNumber).toBe('+15551234567');

    const withoutCallerLocation = await unaryCall(
      locationClient.findNearestFreeCandidates.bind(locationClient),
      {
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'police',
        targetLat: 0,
        targetLng: 0,
        jurisdictionWide: true,
        radiusMeters: 5_000,
        limit: 5,
        maxStalenessSeconds: 30,
      },
      authMetadata
    );

    expect(withoutCallerLocation.candidates.map(({ unitId }) => unitId)).toEqual([UNIT_A]);
  });

  it('NearbyPlaces RPC returns mapped places and validates coords, radius, and maxResultCount', async () => {
    const authMetadata = makeAuthMetadata({ role: 'responder', userId: parseUserId(RESPONDER_A) });
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        places: [
          {
            id: 'place-rpc-1',
            displayName: { text: 'City Trauma Center' },
            formattedAddress: '42 Emergency Way',
            location: { latitude: 28.621, longitude: 77.211 },
            types: ['hospital', 'health'],
          },
        ],
      })
    );

    const res = await unaryCall(
      locationClient.nearbyPlaces.bind(locationClient),
      {
        lat: 28.6139,
        lng: 77.209,
        radiusMeters: 3_000,
        includedTypes: ['hospital'],
        maxResultCount: 5,
      },
      authMetadata
    );

    expect(res).toEqual({
      places: [
        {
          id: 'place-rpc-1',
          name: 'City Trauma Center',
          address: '42 Emergency Way',
          lat: 28.621,
          lng: 77.211,
          types: ['hospital', 'health'],
        },
      ],
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0] ?? [];
    expect(calledUrl).toBe('https://places.googleapis.com/v1/places:searchNearby');
    expect(JSON.parse(calledInit?.body as string)).toEqual({
      locationRestriction: {
        circle: {
          center: { latitude: 28.6139, longitude: 77.209 },
          radius: 3_000,
        },
      },
      maxResultCount: 5,
      includedTypes: ['hospital'],
    });

    // Invalid coordinates -> INVALID_ARGUMENT
    await expect(
      unaryCall(
        locationClient.nearbyPlaces.bind(locationClient),
        {
          lat: 95,
          lng: 77.209,
          radiusMeters: 3_000,
          includedTypes: [],
          maxResultCount: 5,
        },
        authMetadata
      )
    ).rejects.toMatchObject({ code: GrpcStatus.INVALID_ARGUMENT });

    // Out-of-range radiusMeters -> INVALID_ARGUMENT
    await expect(
      unaryCall(
        locationClient.nearbyPlaces.bind(locationClient),
        {
          lat: 28.6139,
          lng: 77.209,
          radiusMeters: 60_000,
          includedTypes: [],
          maxResultCount: 5,
        },
        authMetadata
      )
    ).rejects.toMatchObject({ code: GrpcStatus.INVALID_ARGUMENT });

    // Out-of-range maxResultCount -> INVALID_ARGUMENT
    await expect(
      unaryCall(
        locationClient.nearbyPlaces.bind(locationClient),
        {
          lat: 28.6139,
          lng: 77.209,
          radiusMeters: 1_000,
          includedTypes: [],
          maxResultCount: 25,
        },
        authMetadata
      )
    ).rejects.toMatchObject({ code: GrpcStatus.INVALID_ARGUMENT });
  });

  it('enforces gRPC RBAC claims on FindNearestFreeCandidates, NearbyPlaces, and IngestLocation ownership', async () => {
    const responderMetadata = makeAuthMetadata({
      role: 'responder',
      userId: parseUserId(RESPONDER_A),
    });

    // Unauthenticated (no metadata) -> UNAUTHENTICATED
    await expect(
      unaryCall(locationClient.findNearestFreeCandidates.bind(locationClient), {
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'police',
        targetLat: 28.6139,
        targetLng: 77.209,
        radiusMeters: 5_000,
        limit: 5,
        maxStalenessSeconds: 30,
      })
    ).rejects.toMatchObject({ code: GrpcStatus.UNAUTHENTICATED });

    await expect(
      unaryCall(locationClient.nearbyPlaces.bind(locationClient), {
        lat: 28.6139,
        lng: 77.209,
        radiusMeters: 2_000,
        includedTypes: ['hospital'],
        maxResultCount: 5,
      })
    ).rejects.toMatchObject({ code: GrpcStatus.UNAUTHENTICATED });

    // Invalid role header on NearbyPlaces -> UNAUTHENTICATED
    const invalidRoleMetadata = new Metadata();
    invalidRoleMetadata.set(ORBIT_METADATA_KEYS.userId, DISPATCHER_ID);
    invalidRoleMetadata.set(ORBIT_METADATA_KEYS.userRole, 'viewer');
    invalidRoleMetadata.set(ORBIT_METADATA_KEYS.jurisdictionId, JURISDICTION_ID);
    await expect(
      unaryCall(
        locationClient.nearbyPlaces.bind(locationClient),
        {
          lat: 28.6139,
          lng: 77.209,
          radiusMeters: 2_000,
          includedTypes: ['hospital'],
          maxResultCount: 5,
        },
        invalidRoleMetadata
      )
    ).rejects.toMatchObject({ code: GrpcStatus.UNAUTHENTICATED });

    // Responder role denied on operator-only FindNearestFreeCandidates -> PERMISSION_DENIED
    await expect(
      unaryCall(
        locationClient.findNearestFreeCandidates.bind(locationClient),
        {
          jurisdictionId: JURISDICTION_ID,
          serviceType: 'police',
          targetLat: 28.6139,
          targetLng: 77.209,
          radiusMeters: 5_000,
          limit: 5,
          maxStalenessSeconds: 30,
        },
        responderMetadata
      )
    ).rejects.toMatchObject({ code: GrpcStatus.PERMISSION_DENIED });

    // Responder cannot ingest another responder's location -> PERMISSION_DENIED
    const observedAt = new Date(currentNowMs).toISOString();
    await expect(
      unaryCall(
        locationClient.ingestLocation.bind(locationClient),
        {
          responderId: RESPONDER_B,
          unitId: UNIT_B,
          jurisdictionId: JURISDICTION_ID,
          serviceType: 'police',
          lat: 28.6139,
          lng: 77.209,
          accuracyMeters: 5,
          headingDegrees: 0,
          observedAt,
          seq: 50,
        },
        responderMetadata
      )
    ).rejects.toMatchObject({ code: GrpcStatus.PERMISSION_DENIED });

    // Responder can ingest their own location
    const ownIngest = await unaryCall(
      locationClient.ingestLocation.bind(locationClient),
      {
        responderId: RESPONDER_A,
        unitId: UNIT_A,
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'police',
        lat: 28.6139,
        lng: 77.209,
        accuracyMeters: 5,
        headingDegrees: 0,
        observedAt,
        seq: 50,
      },
      responderMetadata
    );
    expect(ownIngest.accepted).toBe(true);
  });

  it('ComputeRouteEta calls Google Maps Routes API, caches hits, and falls back to haversine when circuit breaker opens', async () => {
    const authMetadata = makeAuthMetadata();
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

    const first = await unaryCall(
      locationClient.computeRouteEta.bind(locationClient),
      {
        incidentId: INCIDENT_ID,
        unitId: UNIT_A,
        originLat: 28.6139,
        originLng: 77.209,
        destinationLat: 28.63,
        destinationLng: 77.22,
        includePolyline: true,
      },
      authMetadata
    );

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
    const cachedHit = await unaryCall(
      locationClient.computeRouteEta.bind(locationClient),
      {
        incidentId: INCIDENT_ID,
        unitId: UNIT_A,
        originLat: 28.6139,
        originLng: 77.209,
        destinationLat: 28.63,
        destinationLng: 77.22,
        includePolyline: true,
      },
      authMetadata
    );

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

    const fail1 = await unaryCall(
      locationClient.computeRouteEta.bind(locationClient),
      {
        incidentId: INCIDENT_ID,
        unitId: UNIT_B,
        originLat: 28.6139,
        originLng: 77.209,
        destinationLat: 28.63,
        destinationLng: 77.22,
        includePolyline: false,
      },
      authMetadata
    );
    expect(fail1.approximate).toBe(true);
    expect(fail1.cached).toBe(false);
    expect(fail1.distanceMeters).toBe(expectedFallback.distanceMeters);

    const fail2 = await unaryCall(
      locationClient.computeRouteEta.bind(locationClient),
      {
        incidentId: INCIDENT_ID,
        unitId: UNIT_B,
        originLat: 28.6139,
        originLng: 77.209,
        destinationLat: 28.63,
        destinationLng: 77.22,
        includePolyline: false,
      },
      authMetadata
    );
    expect(fail2.approximate).toBe(true);
    expect(app.googleMapsClient.getCircuitState()).toBe('open');

    const callsBeforeOpenFallback = fetchMock.mock.calls.length;
    const whileOpen = await unaryCall(
      locationClient.computeRouteEta.bind(locationClient),
      {
        incidentId: INCIDENT_ID,
        unitId: UNIT_B,
        originLat: 28.6139,
        originLng: 77.209,
        destinationLat: 28.63,
        destinationLng: 77.22,
        includePolyline: false,
      },
      authMetadata
    );
    expect(whileOpen.approximate).toBe(true);
    expect(whileOpen.durationSeconds).toBe(expectedFallback.durationSeconds);
    // Open circuit short-circuits upstream HTTP call
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeOpenFallback);

    // NearbyPlaces maps open circuit breaker to UNAVAILABLE instead of INTERNAL
    await expect(
      unaryCall(
        locationClient.nearbyPlaces.bind(locationClient),
        {
          lat: 28.6139,
          lng: 77.209,
          radiusMeters: 0,
          includedTypes: [],
          maxResultCount: 0,
        },
        authMetadata
      )
    ).rejects.toMatchObject({ code: GrpcStatus.UNAVAILABLE });
  });

  it('publishes accepted responder locations with their service type and skips stale fixes', async () => {
    const publishMapUpdate = vi.fn().mockResolvedValue(undefined);
    const redis = {
      ...createFailingRedisStub(),
      eval: vi.fn().mockResolvedValueOnce([1, 1]).mockResolvedValueOnce([0, 1]),
      geoadd: vi.fn().mockResolvedValue(1),
      xadd: vi.fn().mockResolvedValue('1-0'),
    };
    const prisma: LocationPrismaClient = {
      responder: { upsert: vi.fn(), findUnique: vi.fn(), findMany: vi.fn() },
      $queryRaw: vi.fn(),
      $executeRaw: vi.fn(),
    };
    const repository = new CompositeLocationRepository({ redis, prisma, publishMapUpdate });
    const fix = {
      responderId: RESPONDER_A,
      unitId: UNIT_A,
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'police',
      status: 'on-duty',
      lat: 28.615,
      lng: 77.21,
      observedAt: '2026-12-20T00:00:00.000Z',
      seq: parseSeqNumber(1),
    } as const;

    await expect(repository.ingestLocation(fix)).resolves.toMatchObject({ accepted: true });
    await expect(repository.ingestLocation(fix)).resolves.toMatchObject({ accepted: false });
    expect(publishMapUpdate).toHaveBeenCalledTimes(1);
    expect(publishMapUpdate).toHaveBeenCalledWith(JURISDICTION_ID, {
      responderId: RESPONDER_A,
      unitId: UNIT_A,
      serviceType: 'police',
      status: 'on-duty',
      location: { lat: 28.615, lng: 77.21 },
      observedAt: fix.observedAt,
    });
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

  it('resolves canonical unitId and serviceType when IngestLocation sends responderId as unitId', async () => {
    const metadata = makeAuthMetadata(RESPONDER_A, 'responder');
    await unaryCall(
      locationClient.setResponderDuty.bind(locationClient),
      {
        responderId: RESPONDER_A,
        unitId: UNIT_A,
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'ambulance',
        phoneNumber: '+15550001111',
        status: 'on-duty',
      },
      metadata
    );

    const res = await unaryCall(
      locationClient.ingestLocation.bind(locationClient),
      {
        responderId: RESPONDER_A,
        unitId: RESPONDER_A,
        jurisdictionId: JURISDICTION_ID,
        serviceType: '',
        lat: 28.6139,
        lng: 77.209,
        accuracyMeters: 5,
        headingDegrees: 90,
        observedAt: new Date().toISOString(),
        seq: 999,
      },
      metadata
    );
    expect(res.accepted).toBe(true);
    const events = repository.getStreamEvents();
    const last = events[events.length - 1];
    expect(last?.unitId).toBe(UNIT_A);
    expect(last?.serviceType).toBe('ambulance');
  });

  it('prevents another responder or jurisdiction from hijacking an existing unitId via SetResponderDuty', async () => {
    const authMetadata = makeAuthMetadata();
    const otherJurisdictionId = parseJurisdictionId('99999999-9999-4999-8999-999999999999');
    const guardedUnit = parseUnitId('POL-GUARD-01');
    const ownerId = parseResponderId('98768765-9876-4987-8987-987654321098');

    await unaryCall(
      locationClient.setResponderDuty.bind(locationClient),
      {
        responderId: ownerId,
        unitId: guardedUnit,
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'police',
        phoneNumber: '+15551112222',
        status: 'on-duty',
      },
      authMetadata
    );

    // Different responderId attempting to hijack guardedUnit -> PERMISSION_DENIED
    await expect(
      unaryCall(
        locationClient.setResponderDuty.bind(locationClient),
        {
          responderId: RESPONDER_B,
          unitId: guardedUnit,
          jurisdictionId: JURISDICTION_ID,
          serviceType: 'fire',
          phoneNumber: '+15559998888',
          status: 'off-duty',
        },
        authMetadata
      )
    ).rejects.toMatchObject({ code: GrpcStatus.PERMISSION_DENIED });

    // Same responderId attempting to move guardedUnit to another jurisdiction -> PERMISSION_DENIED
    await expect(
      unaryCall(
        locationClient.setResponderDuty.bind(locationClient),
        {
          responderId: ownerId,
          unitId: guardedUnit,
          jurisdictionId: otherJurisdictionId,
          serviceType: 'police',
          phoneNumber: '+15551112222',
          status: 'on-duty',
        },
        authMetadata
      )
    ).rejects.toMatchObject({ code: GrpcStatus.PERMISSION_DENIED });

    await expect(
      unaryCall(
        locationClient.setResponderDuty.bind(locationClient),
        {
          responderId: ownerId,
          unitId: parseUnitId('POL-GUARD-02'),
          jurisdictionId: JURISDICTION_ID,
          serviceType: 'police',
          phoneNumber: '+15551112222',
          status: 'on-duty',
        },
        authMetadata
      )
    ).rejects.toMatchObject({ code: GrpcStatus.ALREADY_EXISTS });

    // Original owner mapping and serviceType remain untouched
    expect(await repository.resolveResponderById(ownerId)).toEqual({
      unitId: guardedUnit,
      serviceType: 'police',
    });
    expect(await repository.resolveResponderServiceType(guardedUnit)).toBe('police');

    // CompositeLocationRepository uses a single atomic conditional upsert and rejects hijack when 0 rows return
    const observedAt = new Date('2026-12-20T00:00:00.000Z');
    const findUniqueMock = vi.fn();
    const upsertMock = vi.fn();
    const queryRawMock = vi.fn(async <T>(): Promise<T> => [] as unknown as T);
    const prismaStub: LocationPrismaClient = {
      responder: {
        findUnique: findUniqueMock,
        upsert: upsertMock,
        findMany: async () => [],
      },
      $queryRaw: queryRawMock,
      $executeRaw: async () => 0,
    };

    const composite = new CompositeLocationRepository({
      redis: null,
      prisma: prismaStub,
      logger: createLogger({ service: 'composite-hijack-test', level: 'silent' }),
    });

    await expect(
      composite.upsertResponderDuty({
        responderId: RESPONDER_B,
        unitId: guardedUnit,
        jurisdictionId: JURISDICTION_ID,
        serviceType: 'fire',
        phoneNumber: '+15559998888',
        status: 'off-duty',
        updatedAt: observedAt,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      composite.upsertResponderDuty({
        responderId: ownerId,
        unitId: guardedUnit,
        jurisdictionId: otherJurisdictionId,
        serviceType: 'police',
        phoneNumber: '+15551112222',
        status: 'on-duty',
        updatedAt: observedAt,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(findUniqueMock).not.toHaveBeenCalled();
    expect(upsertMock).not.toHaveBeenCalled();
    expect(queryRawMock).toHaveBeenCalledTimes(2);
    const sqlQuery = queryRawMock.mock.calls[0]?.[0] as { readonly sql?: string } | undefined;
    expect(sqlQuery?.sql).toContain('ON CONFLICT (unit_id) DO UPDATE');
    expect(sqlQuery?.sql).toContain('WHERE responders.id = EXCLUDED.id');
    expect(sqlQuery?.sql).toContain('AND responders.jurisdiction_id = EXCLUDED.jurisdiction_id');
    expect(sqlQuery?.sql).toContain('RETURNING');

    // Valid atomic upsert returns mapped ResponderRecord without findUnique/upsert calls
    queryRawMock.mockResolvedValueOnce([
      {
        id: ownerId,
        unit_id: guardedUnit,
        jurisdiction_id: JURISDICTION_ID,
        service_type: 'police',
        phone_number: '+15551112222',
        status: 'on-duty',
        created_at: observedAt,
        updated_at: observedAt,
      },
    ]);

    const updated = await composite.upsertResponderDuty({
      responderId: ownerId,
      unitId: guardedUnit,
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'police',
      phoneNumber: '+15551112222',
      status: 'on-duty',
      updatedAt: observedAt,
    });
    expect(updated).toEqual({
      responderId: ownerId,
      unitId: guardedUnit,
      jurisdictionId: JURISDICTION_ID,
      serviceType: 'police',
      phoneNumber: '+15551112222',
      status: 'on-duty',
      updatedAt: observedAt,
    });
    expect(findUniqueMock).not.toHaveBeenCalled();
    expect(upsertMock).not.toHaveBeenCalled();
  });
});
