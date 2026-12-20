import { describe, expect, it, vi } from 'vitest';
import { OrbitApiClient } from './client';
import {
  IncidentDetailSchema,
  ListIncidentsResponseSchema,
  ManualIntakeResponseSchema,
  TriggerDispatchResponseSchema,
} from './schemas';

describe('API response schema normalization', () => {
  it('parses a pending incident list payload from incident-controller proto shape', () => {
    const raw = {
      incidents: [
        {
          id: 'inc-001',
          jurisdictionId: 'sf-metro',
          callId: '',
          callerPhone: '',
          aiClassification: '',
          aiSeverity: '',
          aiSummary: '',
          aiRecommendedDispatch: [],
          aiStatus: 'pending',
          status: 'new',
          version: 1,
          createdAt: '2026-12-20T05:00:00.000Z',
          updatedAt: '2026-12-20T05:00:00.000Z',
        },
        {
          id: 'inc-002',
          jurisdictionId: 'sf-metro',
          callId: 'call-2',
          callerPhone: '+14155550101',
          callerLocation: {
            lat: 37.7749,
            lng: -122.4194,
            address: '',
          },
          aiClassification: 'ambulance',
          aiSeverity: 'high',
          aiSummary: 'Medical emergency reported',
          aiRecommendedDispatch: ['ambulance'],
          aiStatus: 'completed',
          status: 'ai_analyzed',
          version: 2,
          createdAt: '2026-12-20T05:01:00.000Z',
          updatedAt: '2026-12-20T05:01:30.000Z',
        },
      ],
      nextCursor: '',
      hasMore: false,
    };

    const parsed = ListIncidentsResponseSchema.parse(raw);

    expect(parsed.incidents).toHaveLength(2);
    expect(parsed.incidents[0]).toMatchObject({
      id: 'inc-001',
      callerPhone: null,
      callerLocation: null,
      aiClassification: null,
      aiSeverity: null,
      aiSummary: null,
      aiRecommendedDispatch: [],
      aiStatus: 'pending',
      status: 'new',
    });
    expect(parsed.incidents[1]?.callerLocation).toEqual({
      lat: 37.7749,
      lng: -122.4194,
      address: undefined,
    });
    expect(parsed.hasMore).toBe(false);
  });

  it('parses an incident detail payload without correlationId and with active assignment', () => {
    const raw = {
      id: 'inc-003',
      jurisdictionId: 'sf-metro',
      callId: '',
      callerPhone: '+14155550199',
      callerLocation: {
        lat: 37.78,
        lng: -122.41,
        address: '123 Market St',
      },
      transcript: 'Help, fire on the second floor.',
      aiClassification: 'fire',
      aiSeverity: 'critical',
      aiSummary: 'Structure fire with smoke visible',
      aiRecommendedDispatch: ['fire', 'ambulance'],
      aiNotes: '',
      aiStatus: 'completed',
      status: 'dispatched',
      adminNotes: '',
      dispatchLogJson: '[]',
      version: 3,
      createdAt: '2026-12-20T05:02:00.000Z',
      updatedAt: '2026-12-20T05:03:00.000Z',
      assignments: [
        {
          id: 'asgn-001',
          responderId: 'resp-001',
          unitId: 'ENGINE-1',
          serviceType: 'fire',
          status: 'calling',
          createdAt: '2026-12-20T05:02:30.000Z',
          releasedAt: '',
        },
      ],
    };

    const parsed = IncidentDetailSchema.parse(raw);

    expect(parsed.correlationId).toBeNull();
    expect(parsed.callId).toBeNull();
    expect(parsed.aiNotes).toBeNull();
    expect(parsed.adminNotes).toBeNull();
    expect(parsed.assignments?.[0]?.releasedAt).toBeNull();
  });

  it('parses a successful dispatch response without incidentId', () => {
    const raw = {
      dispatchOperationId: 'op-123',
      coverage: [
        {
          serviceType: 'ambulance',
          status: 'reserved',
          assignedUnitId: 'AMB-7',
        },
      ],
    };

    const parsed = TriggerDispatchResponseSchema.parse(raw);

    expect(parsed).toEqual({
      dispatchOperationId: 'op-123',
      incidentId: undefined,
      coverage: [
        {
          serviceType: 'ambulance',
          status: 'reserved',
          assignmentId: undefined,
          assignedUnitId: 'AMB-7',
        },
      ],
    });
  });

  it('parses a no_unit_available dispatch response and normalizes empty assignedUnitId to null', () => {
    const raw = {
      dispatchOperationId: 'op-456',
      incidentId: '',
      coverage: [
        {
          serviceType: 'fire',
          status: 'no_unit_available',
          assignedUnitId: '',
        },
        {
          serviceType: 'police',
          status: 'no_unit_available',
          assignedUnitId: null,
        },
        {
          serviceType: 'ambulance',
          status: 'no_unit_available',
        },
      ],
    };

    const parsed = TriggerDispatchResponseSchema.parse(raw);

    expect(parsed.incidentId).toBeUndefined();
    expect(parsed.coverage).toEqual([
      {
        serviceType: 'fire',
        status: 'no_unit_available',
        assignmentId: undefined,
        assignedUnitId: null,
      },
      {
        serviceType: 'police',
        status: 'no_unit_available',
        assignmentId: undefined,
        assignedUnitId: null,
      },
      {
        serviceType: 'ambulance',
        status: 'no_unit_available',
        assignmentId: undefined,
        assignedUnitId: null,
      },
    ]);
  });

  it('rejects invalid AI classification and coverage status values', () => {
    const invalidIncident = ListIncidentsResponseSchema.safeParse({
      incidents: [
        {
          id: 'inc-bad',
          jurisdictionId: 'sf-metro',
          callerPhone: null,
          callerLocation: null,
          aiClassification: 'spaceship',
          aiSeverity: 'high',
          aiSummary: null,
          aiRecommendedDispatch: [],
          aiStatus: 'completed',
          status: 'ai_analyzed',
          version: 1,
          createdAt: '2026-12-20T05:00:00.000Z',
          updatedAt: '2026-12-20T05:00:00.000Z',
        },
      ],
    });
    expect(invalidIncident.success).toBe(false);

    const invalidDispatch = TriggerDispatchResponseSchema.safeParse({
      dispatchOperationId: 'op-bad',
      coverage: [
        {
          serviceType: 'fire',
          status: 'bogus_status',
          assignedUnitId: '',
        },
      ],
    });
    expect(invalidDispatch.success).toBe(false);
  });

  it('posts assignment acknowledgement to the encoded dispatch route', async () => {
    const assignment = {
      assignmentId: 'asgn/123',
      incidentId: 'inc-003',
      unitId: 'UNIT-1',
      serviceType: 'police' as const,
      status: 'acknowledged' as const,
      callerLocation: null,
      incidentSummary: '',
      aiSeverity: '',
      createdAt: '2026-12-20T05:02:30.000Z',
    };
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ assignment }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );

    const client = new OrbitApiClient({ baseUrl: 'http://localhost:4000', fetchFn });
    const result = await client.acknowledgeAssignment('asgn/123', { unitId: 'UNIT-1' });

    expect(fetchFn).toHaveBeenCalledWith(
      'http://localhost:4000/v1/dispatch/assignments/asgn%2F123/ack',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        headers: expect.objectContaining({
          'X-Unit-Id': 'UNIT-1',
        }),
        body: JSON.stringify({ assignmentId: 'asgn/123', accepted: true }),
      })
    );
    expect(result.assignment).toMatchObject({
      assignmentId: 'asgn/123',
      status: 'acknowledged',
      incidentSummary: null,
      aiSeverity: null,
    });
  });

  it('normalizes empty or omitted trackingToken on deduplicated manual intake responses', () => {
    const withEmptyToken = ManualIntakeResponseSchema.parse({
      incidentId: 'inc-dedup-1',
      status: 'new',
      trackingToken: '',
      deduplicated: true,
    });
    expect(withEmptyToken).toEqual({
      incidentId: 'inc-dedup-1',
      status: 'new',
      trackingToken: undefined,
      deduplicated: true,
    });

    const withOmittedToken = ManualIntakeResponseSchema.parse({
      incidentId: 'inc-dedup-2',
      status: 'new',
      deduplicated: true,
    });
    expect(withOmittedToken.trackingToken).toBeUndefined();
    expect(withOmittedToken.deduplicated).toBe(true);
  });
});
