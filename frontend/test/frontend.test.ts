import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, OrbitApiClient } from '../src/api/client';
import { useUiStore } from '../src/stores/uiStore';
import { OrbitWsClient } from '../src/ws/client';
import type { WebSocketLike, WsConnectionState, WsSequenceGapInfo } from '../src/ws/client';

const SAMPLE_INCIDENT_SUMMARY = {
  id: '11111111-1111-4111-8111-111111111111',
  jurisdictionId: '22222222-2222-4222-8222-222222222222',
  status: 'ai_analyzed' as const,
  version: 2,
  callerPhone: '+14155550100',
  callerLocation: { lat: 37.7749, lng: -122.4194, address: '123 Market St' },
  aiStatus: 'completed' as const,
  aiClassification: 'ambulance' as const,
  aiSeverity: 'high' as const,
  aiSummary: 'Chest pain reported at downtown intersection',
  aiRecommendedDispatch: ['ambulance' as const],
  createdAt: '2026-12-19T01:00:00.000Z',
  updatedAt: '2026-12-19T01:00:05.000Z',
};

describe('OrbitApiClient', () => {
  it('sends credentials: include on all /v1/* requests and validates responses with Zod', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          correlationId: 'corr_abc123',
          expiresAt: '2026-12-19T02:00:00.000Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );

    const client = new OrbitApiClient({ baseUrl: '', fetchFn: fetchMock });
    const session = await client.createCallSession({
      callerLocation: { lat: 37.7749, lng: -122.4194 },
    });

    expect(session.correlationId).toBe('corr_abc123');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('/v1/intake/sessions');
    expect(init?.credentials).toBe('include');
    expect(init?.method).toBe('POST');
  });

  it('unwraps { user } envelope from GET /v1/auth/admin/session', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          user: {
            userId: '11111111-1111-4111-8111-111111111111',
            email: 'admin@orbit.dev',
            role: 'admin',
            jurisdictionId: '22222222-2222-4222-8222-222222222222',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );

    const client = new OrbitApiClient({ baseUrl: '', fetchFn: fetchMock });
    const session = await client.getAdminSession();

    expect(session.email).toBe('admin@orbit.dev');
    expect(session.role).toBe('admin');
  });

  it('sends Idempotency-Key header on dispatch and parses structured ApiError payloads', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            dispatchOperationId: '33333333-3333-4333-8333-333333333333',
            incidentId: SAMPLE_INCIDENT_SUMMARY.id,
            coverage: [
              {
                serviceType: 'ambulance',
                status: 'reserved',
                assignedUnitId: 'MED-1',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'VERSION_CONFLICT',
            message: 'Incident version mismatch',
            details: { expectedVersion: 2, actualVersion: 3 },
          }),
          { status: 409, headers: { 'content-type': 'application/json' } }
        )
      );

    const client = new OrbitApiClient({ fetchFn: fetchMock });

    const dispatchResult = await client.dispatchIncident(SAMPLE_INCIDENT_SUMMARY.id, {
      expectedIncidentVersion: 2,
      idempotencyKey: 'idem-key-001',
      services: ['ambulance'],
    });
    expect(dispatchResult.coverage[0]?.assignedUnitId).toBe('MED-1');

    const [, dispatchInit] = fetchMock.mock.calls[0] ?? [];
    expect(dispatchInit?.credentials).toBe('include');
    expect(dispatchInit?.headers).toMatchObject({
      'Idempotency-Key': 'idem-key-001',
      'Content-Type': 'application/json',
    });

    await expect(
      client.approveIncident(SAMPLE_INCIDENT_SUMMARY.id, { expectedVersion: 2 })
    ).rejects.toMatchObject({
      name: 'ApiError',
      status: 409,
      code: 'VERSION_CONFLICT',
      message: 'Incident version mismatch',
      details: { expectedVersion: 2, actualVersion: 3 },
    });
  });

  it('parses nested error payloads and throws INVALID_RESPONSE when schema validation fails', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: 'UNAUTHORIZED',
              message: 'Admin cookie expired',
            },
          }),
          { status: 401, headers: { 'content-type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ unexpected: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );

    const client = new OrbitApiClient({ fetchFn: fetchMock });

    await expect(client.getAdminSession()).rejects.toBeInstanceOf(ApiError);

    try {
      await client.getTrackingSnapshot(SAMPLE_INCIDENT_SUMMARY.id);
      expect.unreachable('Expected validation error');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      if (err instanceof ApiError) {
        expect(err.code).toBe('INVALID_RESPONSE');
        expect(err.status).toBe(200);
      }
    }
  });

  it('supports responder location pings and tracking snapshot retrieval with credentials', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accepted: true, latestSeq: 4 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            incidentId: SAMPLE_INCIDENT_SUMMARY.id,
            status: 'dispatched',
            callerLocation: { lat: 37.7749, lng: -122.4194 },
            etaSeconds: 240,
            unitLocation: { lat: 37.78, lng: -122.42 },
            assignedUnitId: 'MED-1',
            updatedAt: '2026-12-19T01:02:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );

    const client = new OrbitApiClient({ fetchFn: fetchMock });
    const ping = await client.pingResponderLocation({
      lat: 37.78,
      lng: -122.42,
      observedAt: '2026-12-19T01:01:59.000Z',
      seq: 4,
    });
    expect(ping.accepted).toBe(true);
    expect(ping.latestSeq).toBe(4);

    const snapshot = await client.getTrackingSnapshot(
      SAMPLE_INCIDENT_SUMMARY.id,
      'tok_1234567890abcdef'
    );
    expect(snapshot.etaSeconds).toBe(240);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      `/v1/tracking/${SAMPLE_INCIDENT_SUMMARY.id}?token=tok_1234567890abcdef`
    );
  });
});

describe('OrbitWsClient', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('tracks monotonic seq watermarks per channel, ignores stale frames, and invokes onGapDetected', () => {
    const gaps: WsSequenceGapInfo[] = [];
    const staleSeqs: number[] = [];
    const deliveredSeqs: number[] = [];

    const client = new OrbitWsClient({
      onGapDetected: (gap) => gaps.push(gap),
      onStaleEvent: (stale) => staleSeqs.push(stale.receivedSeq),
      onEvent: (event) => deliveredSeqs.push(event.seq),
    });

    const makeIncidentDelta = (seq: number) =>
      JSON.stringify({
        type: 'incident.delta',
        jurisdictionId: SAMPLE_INCIDENT_SUMMARY.jurisdictionId,
        incidentId: SAMPLE_INCIDENT_SUMMARY.id,
        version: seq,
        seq,
        timestamp: '2026-12-19T01:00:00.000Z',
        incident: SAMPLE_INCIDENT_SUMMARY,
      });

    const makeMapDelta = (seq: number) =>
      JSON.stringify({
        type: 'map.delta',
        jurisdictionId: SAMPLE_INCIDENT_SUMMARY.jurisdictionId,
        seq,
        timestamp: '2026-12-19T01:00:00.000Z',
        updates: [],
      });

    expect(client.handleIncomingData(makeIncidentDelta(1))).toBe(true);
    expect(client.handleIncomingData(makeIncidentDelta(2))).toBe(true);
    expect(client.handleIncomingData(makeIncidentDelta(2))).toBe(false);
    expect(client.handleIncomingData(makeIncidentDelta(1))).toBe(false);
    // Independent channel starts cleanly at seq 10 without triggering a gap against incidents channel
    expect(client.handleIncomingData(makeMapDelta(10))).toBe(true);
    // Gap on incidents channel: expected 3, received 5
    expect(client.handleIncomingData(makeIncidentDelta(5))).toBe(false);

    expect(staleSeqs).toEqual([2, 1]);
    expect(gaps).toEqual([
      {
        channel: `jurisdiction:${SAMPLE_INCIDENT_SUMMARY.jurisdictionId}:incidents`,
        expectedSeq: 3,
        receivedSeq: 5,
      },
    ]);
    expect(deliveredSeqs).toEqual([1, 2, 10, 5]);
    expect(
      client.getWatermark(`jurisdiction:${SAMPLE_INCIDENT_SUMMARY.jurisdictionId}:incidents`)
    ).toBe(5);

    client.resetWatermark(`jurisdiction:${SAMPLE_INCIDENT_SUMMARY.jurisdictionId}:incidents`, 8);
    expect(client.handleIncomingData(makeIncidentDelta(9))).toBe(true);
  });

  it('reconnects after unexpected socket close and stops on manual disconnect', () => {
    const sockets: WebSocketLike[] = [];
    const states: WsConnectionState[] = [];

    const client = new OrbitWsClient({
      url: 'ws://localhost:4001/ws',
      channels: ['jurisdiction:j1:incidents'],
      reconnectBaseDelayMs: 500,
      reconnectMaxDelayMs: 2000,
      createSocket: () => {
        const mockSocket: WebSocketLike = {
          readyState: 1,
          onopen: null,
          onclose: null,
          onerror: null,
          onmessage: null,
          send: vi.fn(),
          close: vi.fn(),
        };
        sockets.push(mockSocket);
        return mockSocket;
      },
      onStateChange: (state) => states.push(state),
    });

    client.connect();
    expect(sockets).toHaveLength(1);
    sockets[0]?.onopen?.({});
    expect(sockets[0]?.send).toHaveBeenCalledWith(
      JSON.stringify({ type: 'subscribe', channels: ['jurisdiction:j1:incidents'] })
    );

    // Unexpected close triggers reconnect backoff
    sockets[0]?.onclose?.({});
    expect(client.getState()).toBe('reconnecting');

    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(2);
    sockets[1]?.onopen?.({});
    expect(client.getState()).toBe('connected');

    client.disconnect();
    expect(client.getState()).toBe('disconnected');
    expect(states).toEqual([
      'connecting',
      'connected',
      'reconnecting',
      'connected',
      'disconnected',
    ]);
  });
});

describe('useUiStore', () => {
  beforeEach(() => {
    useUiStore.getState().resetUiState();
  });

  it('transitions jurisdiction, selected incident, WS connection state, and reset', () => {
    expect(useUiStore.getState()).toMatchObject({
      activeJurisdictionId: null,
      selectedIncidentId: null,
      wsConnectionState: 'disconnected',
      lastSyncError: null,
    });

    useUiStore.getState().setActiveJurisdictionId('22222222-2222-4222-8222-222222222222');
    useUiStore.getState().setSelectedIncidentId('11111111-1111-4111-8111-111111111111');
    useUiStore.getState().setWsConnectionState('connected');
    useUiStore.getState().setLastSyncError('Transient gap');

    expect(useUiStore.getState()).toMatchObject({
      activeJurisdictionId: '22222222-2222-4222-8222-222222222222',
      selectedIncidentId: '11111111-1111-4111-8111-111111111111',
      wsConnectionState: 'connected',
      lastSyncError: 'Transient gap',
    });

    useUiStore.getState().resetUiState();
    expect(useUiStore.getState()).toMatchObject({
      activeJurisdictionId: null,
      selectedIncidentId: null,
      wsConnectionState: 'disconnected',
      lastSyncError: null,
    });
  });
});
