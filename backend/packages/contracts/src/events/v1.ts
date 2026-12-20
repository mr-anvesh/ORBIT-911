import { z } from 'zod';
import { AssignmentStatusSchema } from '../domain/dispatch.js';
import {
  AiClassificationSchema,
  AiSeveritySchema,
  AiStatusSchema,
  ServiceTypeSchema,
} from '../domain/incident.js';
import {
  AssignmentIdSchema,
  AttemptIdSchema,
  CallerLocationSchema,
  CoordinatesSchema,
  CorrelationIdSchema,
  E164PhoneNumberSchema,
  IdempotencyKeySchema,
  IncidentIdSchema,
  JurisdictionIdSchema,
  ResponderIdSchema,
  SeqNumberSchema,
  UnitIdSchema,
  UserIdSchema,
} from '../primitives.js';

const DomainEventEnvelopeBaseSchema = z.object({
  eventId: z.uuid(),
  schemaVersion: z.literal(1),
  occurredAt: z.iso.datetime(),
  correlationId: CorrelationIdSchema,
  jurisdictionId: JurisdictionIdSchema,
});

export const IncidentCreatedEventV1Schema = DomainEventEnvelopeBaseSchema.extend({
  eventType: z.literal('incident.created'),
  payload: z.object({
    incidentId: IncidentIdSchema,
    callId: z.string().min(1).nullable(),
    callerPhone: z.string().nullable(),
    callerLocation: CallerLocationSchema.nullable(),
    transcript: z.string().nullable(),
  }),
});

export const IncidentEnrichedEventV1Schema = DomainEventEnvelopeBaseSchema.extend({
  eventType: z.literal('incident.enriched'),
  payload: z.object({
    incidentId: IncidentIdSchema,
    aiStatus: AiStatusSchema,
    aiClassification: AiClassificationSchema.nullable(),
    aiSeverity: AiSeveritySchema.nullable(),
    aiSummary: z.string().nullable(),
    aiRecommendedDispatch: z.array(ServiceTypeSchema),
    callerLocation: CallerLocationSchema.nullable(),
  }),
});

export const IncidentApprovedEventV1Schema = DomainEventEnvelopeBaseSchema.extend({
  eventType: z.literal('incident.approved'),
  payload: z.object({
    incidentId: IncidentIdSchema,
    approvedBy: UserIdSchema,
    version: z.number().int().positive(),
    dispatchServices: z.array(ServiceTypeSchema).min(1),
    notes: z.string().nullable(),
  }),
});

export const IncidentRejectedEventV1Schema = DomainEventEnvelopeBaseSchema.extend({
  eventType: z.literal('incident.rejected'),
  payload: z.object({
    incidentId: IncidentIdSchema,
    rejectedBy: UserIdSchema,
    version: z.number().int().positive(),
    reason: z.string().min(1),
  }),
});

export const IncidentResolvedEventV1Schema = DomainEventEnvelopeBaseSchema.extend({
  eventType: z.literal('incident.resolved'),
  payload: z.object({
    incidentId: IncidentIdSchema,
    resolvedBy: UserIdSchema,
    version: z.number().int().positive(),
    notes: z.string().nullable(),
  }),
});

export const DispatchAttemptRequestedEventV1Schema = DomainEventEnvelopeBaseSchema.extend({
  eventType: z.literal('dispatch.attempt_requested'),
  payload: z.object({
    incidentId: IncidentIdSchema,
    assignmentId: AssignmentIdSchema,
    attemptId: AttemptIdSchema,
    responderId: ResponderIdSchema,
    unitId: UnitIdSchema,
    serviceType: ServiceTypeSchema,
    targetPhone: E164PhoneNumberSchema,
    idempotencyKey: IdempotencyKeySchema,
    deadlineAt: z.iso.datetime(),
  }),
});

export const DispatchAcknowledgedEventV1Schema = DomainEventEnvelopeBaseSchema.extend({
  eventType: z.literal('dispatch.acknowledged'),
  payload: z.object({
    incidentId: IncidentIdSchema,
    assignmentId: AssignmentIdSchema,
    attemptId: AttemptIdSchema.optional(),
    responderId: ResponderIdSchema,
    unitId: UnitIdSchema,
    status: AssignmentStatusSchema.optional(),
    acknowledgedAt: z.iso.datetime(),
  }),
});

export const DispatchEscalationRequestedEventV1Schema = DomainEventEnvelopeBaseSchema.extend({
  eventType: z.literal('dispatch.escalation_requested'),
  payload: z.object({
    incidentId: IncidentIdSchema,
    assignmentId: AssignmentIdSchema,
    attemptId: AttemptIdSchema,
    responderId: ResponderIdSchema,
    unitId: UnitIdSchema,
    serviceType: ServiceTypeSchema,
    attemptCount: z.number().int().positive(),
    reason: z.string().min(1),
    previousAttemptStatus: z.string().min(1),
    nextAttemptStatus: z.enum(['no_response', 'failed']),
    assignmentReleased: z.boolean(),
    supervisorAttentionRequired: z.boolean(),
    deadlineAt: z.iso.datetime(),
    escalatedAt: z.iso.datetime(),
  }),
});

export const ResponderLocationUpdatedEventV1Schema = DomainEventEnvelopeBaseSchema.extend({
  eventType: z.literal('responder.location_updated'),
  payload: z.object({
    responderId: ResponderIdSchema,
    unitId: UnitIdSchema,
    serviceType: ServiceTypeSchema,
    location: CoordinatesSchema,
    accuracy: z.number().finite().nonnegative().optional(),
    heading: z.number().finite().min(0).max(360).optional(),
    seq: SeqNumberSchema,
    observedAt: z.iso.datetime(),
  }),
});

export const DomainEventV1Schema = z.discriminatedUnion('eventType', [
  IncidentCreatedEventV1Schema,
  IncidentEnrichedEventV1Schema,
  IncidentApprovedEventV1Schema,
  IncidentRejectedEventV1Schema,
  IncidentResolvedEventV1Schema,
  DispatchAttemptRequestedEventV1Schema,
  DispatchAcknowledgedEventV1Schema,
  DispatchEscalationRequestedEventV1Schema,
  ResponderLocationUpdatedEventV1Schema,
]);

export type DomainEventV1 = z.infer<typeof DomainEventV1Schema>;
export type DomainEventTypeV1 = DomainEventV1['eventType'];

export const SQS_QUEUE_NAMES = {
  INCIDENT_CREATED: 'incident-created',
  AI_CLASSIFICATION: 'ai-classification',
  LOCATION_GEOCODING: 'location-geocoding',
  EMERGENCY_DISPATCH: 'emergency-dispatch',
  EMERGENCY_ESCALATION: 'emergency-escalation',
  NOTIFICATION_SEND: 'notification-send',
  DEAD_LETTER: 'orbit-dead',
} as const;

export type SqsQueueName = (typeof SQS_QUEUE_NAMES)[keyof typeof SQS_QUEUE_NAMES];

export const EVENT_TO_QUEUE_MAP = {
  'incident.created': SQS_QUEUE_NAMES.INCIDENT_CREATED,
  'incident.enriched': SQS_QUEUE_NAMES.NOTIFICATION_SEND,
  'incident.approved': SQS_QUEUE_NAMES.NOTIFICATION_SEND,
  'incident.rejected': SQS_QUEUE_NAMES.NOTIFICATION_SEND,
  'incident.resolved': SQS_QUEUE_NAMES.NOTIFICATION_SEND,
  'dispatch.attempt_requested': SQS_QUEUE_NAMES.EMERGENCY_DISPATCH,
  'dispatch.acknowledged': SQS_QUEUE_NAMES.NOTIFICATION_SEND,
  'dispatch.escalation_requested': SQS_QUEUE_NAMES.EMERGENCY_ESCALATION,
  'responder.location_updated': SQS_QUEUE_NAMES.LOCATION_GEOCODING,
} as const satisfies Record<DomainEventTypeV1, SqsQueueName>;

export const EVENT_TO_QUEUES_MAP = {
  'incident.created': [SQS_QUEUE_NAMES.INCIDENT_CREATED],
  'incident.enriched': [SQS_QUEUE_NAMES.NOTIFICATION_SEND],
  'incident.approved': [SQS_QUEUE_NAMES.NOTIFICATION_SEND],
  'incident.rejected': [SQS_QUEUE_NAMES.NOTIFICATION_SEND],
  'incident.resolved': [SQS_QUEUE_NAMES.NOTIFICATION_SEND],
  'dispatch.attempt_requested': [
    SQS_QUEUE_NAMES.EMERGENCY_DISPATCH,
    SQS_QUEUE_NAMES.NOTIFICATION_SEND,
  ],
  'dispatch.acknowledged': [SQS_QUEUE_NAMES.NOTIFICATION_SEND],
  'dispatch.escalation_requested': [SQS_QUEUE_NAMES.EMERGENCY_ESCALATION],
  'responder.location_updated': [SQS_QUEUE_NAMES.LOCATION_GEOCODING],
} as const satisfies Record<DomainEventTypeV1, readonly SqsQueueName[]>;

export function getTargetQueueForEvent(event: DomainEventV1): SqsQueueName {
  return EVENT_TO_QUEUE_MAP[event.eventType];
}

export function getTargetQueuesForEvent(event: DomainEventV1): readonly SqsQueueName[] {
  return EVENT_TO_QUEUES_MAP[event.eventType];
}
