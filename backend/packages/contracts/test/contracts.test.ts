import { describe, expect, it } from 'vitest';
import {
  AI_CLASSIFICATIONS,
  AI_SEVERITIES,
  AI_STATUSES,
  ASSIGNMENT_STATUSES,
  AckAssignmentRequestSchema,
  AdminJwtClaimsSchema,
  AdminLoginRequestSchema,
  AdminLoginResponseSchema,
  AdminSessionSchema,
  ApproveIncidentRequestSchema,
  CallerLocationSchema,
  ComputeRouteEtaRequestSchema,
  CoordinatesSchema,
  CreateCallSessionResponseSchema,
  DISPATCH_ATTEMPT_STATUSES,
  DomainError,
  DomainEventV1Schema,
  ERROR_CATALOG,
  EVENT_TO_QUEUE_MAP,
  INCIDENT_STATUSES,
  IncidentDetailSchema,
  IncidentSummarySchema,
  IngestLocationRequestSchema,
  ListIncidentsQuerySchema,
  ManualIntakeBodySchema,
  NearbyPlacesRequestSchema,
  RejectIncidentRequestSchema,
  ResolveIncidentRequestSchema,
  SERVICE_TYPES,
  SQS_QUEUE_NAMES,
  SetResponderDutyRequestSchema,
  TrackingTokenClaimsSchema,
  TrackingTokenResponseSchema,
  TriggerDispatchRequestSchema,
  TriggerDispatchResponseSchema,
  USER_ROLES,
  VapiWebhookBodySchema,
  WsServerEventSchema,
  assertAssignmentTransition,
  assertDispatchAttemptTransition,
  assertIncidentTransition,
  canTransitionAssignment,
  canTransitionDispatchAttempt,
  canTransitionIncident,
  getErrorMapping,
  getTargetQueueForEvent,
  isAssignmentId,
  isAttemptId,
  isCorrelationId,
  isDomainError,
  isE164PhoneNumber,
  isIdempotencyKey,
  isIncidentId,
  isJurisdictionId,
  isResponderId,
  isSeqNumber,
  isTrackingToken,
  isUnitId,
  isUserId,
  parseAssignmentId,
  parseAttemptId,
  parseCorrelationId,
  parseE164Phone,
  parseIdempotencyKey,
  parseIncidentId,
  parseJurisdictionId,
  parseResponderId,
  parseSeqNumber,
  parseTrackingToken,
  parseUnitId,
  parseUserId,
} from '../src/index.js';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_4 = '44444444-4444-4444-8444-444444444444';
const UUID_5 = '55555555-5555-4555-8555-555555555555';
const NOW_ISO = '2026-12-19T01:00:00.000Z';

describe('primitives and branded ID guards', () => {
  it('validates and parses UUID-backed branded IDs', () => {
    expect(isIncidentId(UUID_1)).toBe(true);
    expect(parseIncidentId(UUID_1)).toBe(UUID_1);
    expect(isJurisdictionId(UUID_2)).toBe(true);
    expect(parseJurisdictionId(UUID_2)).toBe(UUID_2);
    expect(isUserId(UUID_3)).toBe(true);
    expect(parseUserId(UUID_3)).toBe(UUID_3);
    expect(isResponderId(UUID_4)).toBe(true);
    expect(parseResponderId(UUID_4)).toBe(UUID_4);
    expect(isAssignmentId(UUID_5)).toBe(true);
    expect(parseAssignmentId(UUID_5)).toBe(UUID_5);
    expect(isAttemptId(UUID_1)).toBe(true);
    expect(parseAttemptId(UUID_1)).toBe(UUID_1);

    expect(isIncidentId('not-a-uuid')).toBe(false);
    expect(() => parseIncidentId('not-a-uuid')).toThrow(DomainError);
    expect(() => parseJurisdictionId(123)).toThrow(DomainError);
  });

  it('validates and parses unit, correlation, tracking, idempotency, phone, and seq primitives', () => {
    expect(isUnitId('POLICE-01')).toBe(true);
    expect(parseUnitId('POLICE-01')).toBe('POLICE-01');
    expect(isUnitId('bad unit')).toBe(false);
    expect(() => parseUnitId('')).toThrow(DomainError);

    expect(isCorrelationId('corr-1234')).toBe(true);
    expect(parseCorrelationId(UUID_1)).toBe(UUID_1);
    expect(() => parseCorrelationId('ab')).toThrow(DomainError);

    const token = 'trk_1234567890abcdef';
    expect(isTrackingToken(token)).toBe(true);
    expect(parseTrackingToken(token)).toBe(token);
    expect(() => parseTrackingToken('short')).toThrow(DomainError);

    expect(isIdempotencyKey('idem-0001')).toBe(true);
    expect(parseIdempotencyKey('idem-0001')).toBe('idem-0001');
    expect(() => parseIdempotencyKey('has space')).toThrow(DomainError);

    expect(isE164PhoneNumber('+15551234567')).toBe(true);
    expect(parseE164Phone('+919876543210')).toBe('+919876543210');
    expect(isE164PhoneNumber('5551234567')).toBe(false);
    expect(isE164PhoneNumber('+0123456789')).toBe(false);
    expect(() => parseE164Phone('+12')).toThrow(DomainError);

    expect(isSeqNumber(0)).toBe(true);
    expect(isSeqNumber(42)).toBe(true);
    expect(parseSeqNumber(10)).toBe(10);
    expect(isSeqNumber(-1)).toBe(false);
    expect(isSeqNumber(1.5)).toBe(false);
    expect(() => parseSeqNumber(-1)).toThrow(DomainError);
  });

  it('validates coordinates and caller location bounds', () => {
    expect(CoordinatesSchema.parse({ lat: 37.7749, lng: -122.4194 })).toEqual({
      lat: 37.7749,
      lng: -122.4194,
    });
    expect(() => CoordinatesSchema.parse({ lat: 91, lng: 0 })).toThrow();
    expect(() => CoordinatesSchema.parse({ lat: 0, lng: -181 })).toThrow();

    const loc = CallerLocationSchema.parse({
      lat: 28.6139,
      lng: 77.209,
      address: 'Connaught Place',
      city: 'New Delhi',
      state: 'DL',
      pincode: '110001',
      source: 'geocoded_from_transcript',
    });
    expect(loc.city).toBe('New Delhi');
  });
});

describe('domain constants and state machines', () => {
  it('exposes canonical domain enums', () => {
    expect(INCIDENT_STATUSES).toEqual([
      'new',
      'ai_analyzed',
      'approved',
      'dispatched',
      'resolved',
      'rejected',
    ]);
    expect(SERVICE_TYPES).toEqual(['police', 'ambulance', 'fire']);
    expect(AI_CLASSIFICATIONS).toEqual(['police', 'ambulance', 'fire', 'multiple']);
    expect(AI_SEVERITIES).toEqual(['critical', 'high', 'medium', 'low']);
    expect(AI_STATUSES).toEqual(['pending', 'completed', 'manual_review_required']);
    expect(ASSIGNMENT_STATUSES).toEqual([
      'reserved',
      'calling',
      'acknowledged',
      'en_route',
      'completed',
      'cancelled',
    ]);
    expect(DISPATCH_ATTEMPT_STATUSES).toEqual([
      'pending',
      'calling',
      'ringing',
      'succeeded',
      'failed',
      'no_response',
      'unknown',
    ]);
    expect(USER_ROLES).toEqual(['admin', 'dispatcher', 'supervisor', 'responder']);
  });

  it('enforces incident state transitions', () => {
    expect(canTransitionIncident('new', 'ai_analyzed')).toBe(true);
    expect(canTransitionIncident('new', 'rejected')).toBe(true);
    expect(canTransitionIncident('ai_analyzed', 'approved')).toBe(true);
    expect(canTransitionIncident('approved', 'dispatched')).toBe(true);
    expect(canTransitionIncident('dispatched', 'resolved')).toBe(true);

    expect(canTransitionIncident('new', 'dispatched')).toBe(false);
    expect(canTransitionIncident('resolved', 'approved')).toBe(false);
    expect(canTransitionIncident('rejected', 'new')).toBe(false);

    expect(() => assertIncidentTransition('ai_analyzed', 'approved')).not.toThrow();
    expect(() => assertIncidentTransition('resolved', 'new')).toThrow(DomainError);
    try {
      assertIncidentTransition('new', 'resolved');
    } catch (error) {
      expect(isDomainError(error)).toBe(true);
      if (isDomainError(error)) {
        expect(error.code).toBe('CONFLICT');
        expect(error.httpStatus).toBe(409);
      }
    }
  });

  it('enforces assignment and dispatch attempt state transitions', () => {
    expect(canTransitionAssignment('reserved', 'calling')).toBe(true);
    expect(canTransitionAssignment('calling', 'acknowledged')).toBe(true);
    expect(canTransitionAssignment('acknowledged', 'en_route')).toBe(true);
    expect(canTransitionAssignment('en_route', 'completed')).toBe(true);
    expect(canTransitionAssignment('completed', 'cancelled')).toBe(false);
    expect(() => assertAssignmentTransition('reserved', 'calling')).not.toThrow();
    expect(() => assertAssignmentTransition('cancelled', 'reserved')).toThrow(DomainError);

    expect(canTransitionDispatchAttempt('pending', 'calling')).toBe(true);
    expect(canTransitionDispatchAttempt('calling', 'unknown')).toBe(true);
    expect(canTransitionDispatchAttempt('unknown', 'no_response')).toBe(true);
    expect(canTransitionDispatchAttempt('succeeded', 'failed')).toBe(false);
    expect(() => assertDispatchAttemptTransition('unknown', 'succeeded')).not.toThrow();
    expect(() => assertDispatchAttemptTransition('failed', 'calling')).toThrow(DomainError);
  });

  it('validates auth JWT and tracking token claims', () => {
    const adminClaims = AdminJwtClaimsSchema.parse({
      sub: UUID_1,
      email: 'dispatcher@orbit.dev',
      role: 'dispatcher',
      jurisdictionId: UUID_2,
      jti: 'jti-123',
      iat: 1700000000,
      exp: 1700000900,
    });
    expect(adminClaims.role).toBe('dispatcher');

    const trackingClaims = TrackingTokenClaimsSchema.parse({
      sub: 'caller-session-1',
      incidentId: UUID_1,
      scope: 'tracking',
      iat: 1700000000,
      exp: 1700003600,
    });
    expect(trackingClaims.scope).toBe('tracking');

    expect(() =>
      TrackingTokenClaimsSchema.parse({
        sub: 'caller-session-1',
        incidentId: UUID_1,
        scope: 'admin',
        iat: 1700000000,
        exp: 1700003600,
      })
    ).toThrow();
  });
});

describe('DomainError and ERROR_CATALOG', () => {
  it('maps every error code to standard HTTP and gRPC codes', () => {
    expect(ERROR_CATALOG.VALIDATION_ERROR).toEqual({ httpStatus: 400, grpcCode: 3 });
    expect(ERROR_CATALOG.UNAUTHORIZED).toEqual({ httpStatus: 401, grpcCode: 16 });
    expect(ERROR_CATALOG.FORBIDDEN).toEqual({ httpStatus: 403, grpcCode: 7 });
    expect(ERROR_CATALOG.NOT_FOUND).toEqual({ httpStatus: 404, grpcCode: 5 });
    expect(ERROR_CATALOG.CONFLICT).toEqual({ httpStatus: 409, grpcCode: 6 });
    expect(ERROR_CATALOG.VERSION_CONFLICT).toEqual({ httpStatus: 409, grpcCode: 10 });
    expect(ERROR_CATALOG.PRECONDITION_FAILED).toEqual({ httpStatus: 412, grpcCode: 9 });
    expect(ERROR_CATALOG.RATE_LIMITED).toEqual({ httpStatus: 429, grpcCode: 8 });
    expect(ERROR_CATALOG.IDEMPOTENCY_CONFLICT).toEqual({ httpStatus: 409, grpcCode: 6 });
    expect(ERROR_CATALOG.TIMEOUT).toEqual({ httpStatus: 504, grpcCode: 4 });
    expect(ERROR_CATALOG.PROVIDER_UNAVAILABLE).toEqual({ httpStatus: 503, grpcCode: 14 });
    expect(ERROR_CATALOG.INTERNAL_ERROR).toEqual({ httpStatus: 500, grpcCode: 13 });

    const err = new DomainError({
      code: 'VERSION_CONFLICT',
      message: 'Stale version',
      details: { expectedVersion: 2, actualVersion: 3 },
    });
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('DomainError');
    expect(err.httpStatus).toBe(409);
    expect(err.grpcCode).toBe(10);
    expect(err.details).toEqual({ expectedVersion: 2, actualVersion: 3 });
    expect(getErrorMapping('TIMEOUT')).toEqual({ httpStatus: 504, grpcCode: 4 });
  });
});

describe('Zod boundary DTOs', () => {
  it('validates auth DTOs including 72-byte password boundary', () => {
    const req = AdminLoginRequestSchema.parse({
      email: 'admin@orbit.dev',
      password: 'correct-horse-battery-staple',
    });
    expect(req.email).toBe('admin@orbit.dev');

    expect(() =>
      AdminLoginRequestSchema.parse({
        email: 'admin@orbit.dev',
        password: 'a'.repeat(73),
      })
    ).toThrow();

    const session = AdminSessionSchema.parse({
      userId: UUID_1,
      email: 'admin@orbit.dev',
      role: 'admin',
      jurisdictionId: UUID_2,
    });
    expect(
      AdminLoginResponseSchema.parse({
        user: session,
        expiresAt: NOW_ISO,
      }).user.role
    ).toBe('admin');

    expect(
      TrackingTokenResponseSchema.parse({
        trackingToken: 'tok_abcdef1234567890',
        incidentId: UUID_1,
        expiresAt: NOW_ISO,
      }).incidentId
    ).toBe(UUID_1);
  });

  it('validates intake DTOs', () => {
    expect(
      CreateCallSessionResponseSchema.parse({
        correlationId: 'corr-abc-1234',
        expiresAt: NOW_ISO,
      }).correlationId
    ).toBe('corr-abc-1234');

    const vapiPayload = VapiWebhookBodySchema.parse({
      message: {
        type: 'end-of-call-report',
        artifact: { transcript: 'Structure fire at 123 Main St' },
        call: { id: 'call-1', customer: { number: '+15551234567' } },
      },
      correlationId: 'corr-abc-1234',
    });
    expect('message' in vapiPayload).toBe(true);

    const vapiWebCallPayload = VapiWebhookBodySchema.parse({
      message: {
        type: 'end-of-call-report',
        artifact: { transcript: 'Medical emergency', recordingUrl: null },
        analysis: { summary: 'Caller reports chest pain' },
        call: { id: 'call-web-1', customer: { number: null }, metadata: null },
      },
    });
    expect('message' in vapiWebCallPayload).toBe(true);

    const manual = ManualIntakeBodySchema.parse({
      transcript: 'Traffic collision on highway 101',
      callerPhone: '+15551234567',
      callerLocation: { lat: 37.77, lng: -122.41 },
    });
    expect(manual.transcript).toBe('Traffic collision on highway 101');
  });

  it('validates incident DTOs', () => {
    const query = ListIncidentsQuerySchema.parse({ status: 'ai_analyzed', limit: '25' });
    expect(query.limit).toBe(25);

    expect(
      ApproveIncidentRequestSchema.parse({
        expectedVersion: 1,
        dispatchServices: ['police', 'ambulance'],
      }).expectedVersion
    ).toBe(1);

    expect(
      RejectIncidentRequestSchema.parse({
        expectedVersion: 2,
        reason: 'Duplicate incident report',
      }).reason
    ).toBe('Duplicate incident report');

    expect(() =>
      RejectIncidentRequestSchema.parse({
        expectedVersion: 2,
        reason: '   ',
      })
    ).toThrow();

    expect(
      ResolveIncidentRequestSchema.parse({
        expectedVersion: 3,
        notes: 'Scene cleared',
      }).expectedVersion
    ).toBe(3);

    const summary = {
      id: UUID_1,
      jurisdictionId: UUID_2,
      status: 'ai_analyzed' as const,
      version: 2,
      callerPhone: '+15551234567',
      callerLocation: { lat: 37.7749, lng: -122.4194 },
      aiStatus: 'completed' as const,
      aiClassification: 'fire' as const,
      aiSeverity: 'critical' as const,
      aiSummary: 'Fire reported',
      aiRecommendedDispatch: ['fire' as const, 'ambulance' as const],
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    };
    expect(IncidentSummarySchema.parse(summary).status).toBe('ai_analyzed');

    const detail = IncidentDetailSchema.parse({
      ...summary,
      callId: 'vapi-call-1',
      correlationId: 'corr-1234',
      transcript: 'There is smoke coming from the roof',
      aiNotes: 'Dispatch fire immediately',
      adminNotes: null,
    });
    expect(detail.transcript).toContain('smoke');
  });

  it('validates dispatch and location DTOs', () => {
    const triggerReq = TriggerDispatchRequestSchema.parse({
      services: ['police'],
      expectedIncidentVersion: 2,
      idempotencyKey: 'idem-dispatch-1',
    });
    expect(triggerReq.idempotencyKey).toBe('idem-dispatch-1');

    const triggerRes = TriggerDispatchResponseSchema.parse({
      dispatchOperationId: UUID_3,
      incidentId: UUID_1,
      coverage: [
        {
          serviceType: 'police',
          status: 'reserved',
          assignmentId: UUID_4,
          assignedUnitId: 'POLICE-01',
        },
      ],
    });
    expect(triggerRes.coverage).toHaveLength(1);

    expect(
      AckAssignmentRequestSchema.parse({
        assignmentId: UUID_4,
      }).accepted
    ).toBe(true);

    const gpsPing = IngestLocationRequestSchema.parse({
      lat: 37.7749,
      lng: -122.4194,
      accuracy: 4.5,
      heading: 180,
      observedAt: NOW_ISO,
      seq: 12,
    });
    expect(gpsPing.seq).toBe(12);

    expect(() =>
      SetResponderDutyRequestSchema.parse({
        unitId: 'POLICE-01',
        serviceType: 'police',
        status: 'on-duty',
      })
    ).toThrow();

    expect(
      SetResponderDutyRequestSchema.parse({
        unitId: 'POLICE-01',
        serviceType: 'police',
        status: 'on-duty',
        phoneNumber: '+15551234567',
      }).status
    ).toBe('on-duty');

    expect(
      ComputeRouteEtaRequestSchema.parse({
        origin: { lat: 37.77, lng: -122.41 },
        destination: { lat: 37.78, lng: -122.42 },
      }).origin.lat
    ).toBe(37.77);

    expect(
      NearbyPlacesRequestSchema.parse({
        lat: 37.77,
        lng: -122.41,
      }).radiusMeters
    ).toBe(5000);
  });
});

describe('v1 domain events and WS delta events', () => {
  it('parses all v1 domain events and maps them to SQS queues', () => {
    const base = {
      eventId: UUID_1,
      schemaVersion: 1 as const,
      occurredAt: NOW_ISO,
      correlationId: 'corr-1234',
      jurisdictionId: UUID_2,
    };

    const events = [
      {
        ...base,
        eventType: 'incident.created' as const,
        payload: {
          incidentId: UUID_3,
          callId: 'call-1',
          callerPhone: '+15551234567',
          callerLocation: null,
          transcript: 'Help needed',
        },
      },
      {
        ...base,
        eventType: 'incident.enriched' as const,
        payload: {
          incidentId: UUID_3,
          aiStatus: 'completed' as const,
          aiClassification: 'police' as const,
          aiSeverity: 'high' as const,
          aiSummary: 'Robbery in progress',
          aiRecommendedDispatch: ['police' as const],
          callerLocation: { lat: 37.77, lng: -122.41 },
        },
      },
      {
        ...base,
        eventType: 'incident.approved' as const,
        payload: {
          incidentId: UUID_3,
          approvedBy: UUID_4,
          version: 2,
          dispatchServices: ['police' as const],
          notes: null,
        },
      },
      {
        ...base,
        eventType: 'incident.rejected' as const,
        payload: {
          incidentId: UUID_3,
          rejectedBy: UUID_4,
          version: 2,
          reason: 'Prank call',
        },
      },
      {
        ...base,
        eventType: 'incident.resolved' as const,
        payload: {
          incidentId: UUID_3,
          resolvedBy: UUID_4,
          version: 4,
          notes: 'Resolved cleanly',
        },
      },
      {
        ...base,
        eventType: 'dispatch.attempt_requested' as const,
        payload: {
          incidentId: UUID_3,
          assignmentId: UUID_4,
          attemptId: UUID_5,
          responderId: UUID_1,
          unitId: 'POLICE-01',
          serviceType: 'police' as const,
          targetPhone: '+15551234567',
          idempotencyKey: 'idem-call-1',
          deadlineAt: NOW_ISO,
        },
      },
      {
        ...base,
        eventType: 'dispatch.acknowledged' as const,
        payload: {
          incidentId: UUID_3,
          assignmentId: UUID_4,
          responderId: UUID_1,
          unitId: 'POLICE-01',
          acknowledgedAt: NOW_ISO,
        },
      },
      {
        ...base,
        eventType: 'responder.location_updated' as const,
        payload: {
          responderId: UUID_1,
          unitId: 'POLICE-01',
          serviceType: 'police' as const,
          location: { lat: 37.77, lng: -122.41 },
          seq: 1,
          observedAt: NOW_ISO,
        },
      },
    ];

    for (const raw of events) {
      const parsed = DomainEventV1Schema.parse(raw);
      expect(getTargetQueueForEvent(parsed)).toBe(EVENT_TO_QUEUE_MAP[parsed.eventType]);
    }

    expect(SQS_QUEUE_NAMES.DEAD_LETTER).toBe('orbit-dead');
    expect(EVENT_TO_QUEUE_MAP['incident.created']).toBe('incident-created');
    expect(EVENT_TO_QUEUE_MAP['dispatch.attempt_requested']).toBe('emergency-dispatch');
    expect(() =>
      DomainEventV1Schema.parse({
        ...base,
        eventType: 'incident.unknown',
        payload: {},
      })
    ).toThrow();
  });

  it('parses all WebSocket server delta events with monotonic seq watermarks', () => {
    const wsEvents = [
      {
        type: 'incident.delta' as const,
        jurisdictionId: UUID_2,
        incidentId: UUID_1,
        version: 2,
        seq: 100,
        timestamp: NOW_ISO,
        incident: {
          id: UUID_1,
          jurisdictionId: UUID_2,
          status: 'approved' as const,
          version: 2,
          callerPhone: null,
          callerLocation: null,
          aiStatus: 'completed' as const,
          aiClassification: 'ambulance' as const,
          aiSeverity: 'high' as const,
          aiSummary: 'Medical emergency',
          aiRecommendedDispatch: ['ambulance' as const],
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      },
      {
        type: 'map.delta' as const,
        jurisdictionId: UUID_2,
        seq: 101,
        timestamp: NOW_ISO,
        updates: [
          {
            responderId: UUID_3,
            unitId: 'AMB-01',
            serviceType: 'ambulance' as const,
            status: 'on-duty' as const,
            location: { lat: 37.77, lng: -122.41 },
            observedAt: NOW_ISO,
          },
        ],
      },
      {
        type: 'assignment.delta' as const,
        unitId: 'AMB-01',
        assignmentId: UUID_4,
        incidentId: UUID_1,
        status: 'acknowledged' as const,
        seq: 102,
        timestamp: NOW_ISO,
        callerLocation: { lat: 37.77, lng: -122.41 },
      },
      {
        type: 'tracking.delta' as const,
        incidentId: UUID_1,
        incidentStatus: 'dispatched' as const,
        seq: 103,
        timestamp: NOW_ISO,
        etaSeconds: 240,
        unitLocation: { lat: 37.76, lng: -122.42 },
      },
      {
        type: 'heartbeat' as const,
        seq: 104,
        timestamp: NOW_ISO,
      },
    ];

    for (const raw of wsEvents) {
      const parsed = WsServerEventSchema.parse(raw);
      expect(parsed.seq).toBeGreaterThanOrEqual(100);
    }

    expect(() =>
      WsServerEventSchema.parse({
        type: 'heartbeat',
        seq: -1,
        timestamp: NOW_ISO,
      })
    ).toThrow();
  });
});
