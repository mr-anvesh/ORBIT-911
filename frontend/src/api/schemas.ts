import { z } from 'zod';

export const INCIDENT_STATUSES = [
  'new',
  'ai_analyzed',
  'approved',
  'dispatched',
  'resolved',
  'rejected',
] as const;

export const IncidentStatusSchema = z.enum(INCIDENT_STATUSES);
export type IncidentStatus = z.infer<typeof IncidentStatusSchema>;

export const SERVICE_TYPES = ['police', 'ambulance', 'fire'] as const;
export const ServiceTypeSchema = z.enum(SERVICE_TYPES);
export type ServiceType = z.infer<typeof ServiceTypeSchema>;

export const AI_CLASSIFICATIONS = ['police', 'ambulance', 'fire', 'multiple'] as const;
export const AiClassificationSchema = z.enum(AI_CLASSIFICATIONS);
export type AiClassification = z.infer<typeof AiClassificationSchema>;

export const AI_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export const AiSeveritySchema = z.enum(AI_SEVERITIES);
export type AiSeverity = z.infer<typeof AiSeveritySchema>;

export const AI_STATUSES = ['pending', 'completed', 'manual_review_required'] as const;
export const AiStatusSchema = z.enum(AI_STATUSES);
export type AiStatus = z.infer<typeof AiStatusSchema>;

export const USER_ROLES = ['admin', 'dispatcher', 'supervisor', 'responder'] as const;
export const UserRoleSchema = z.enum(USER_ROLES);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const ASSIGNMENT_STATUSES = [
  'reserved',
  'calling',
  'acknowledged',
  'en_route',
  'completed',
  'cancelled',
] as const;
export const AssignmentStatusSchema = z.enum(ASSIGNMENT_STATUSES);
export type AssignmentStatus = z.infer<typeof AssignmentStatusSchema>;

export const RESPONDER_DUTY_STATUSES = ['off-duty', 'on-duty', 'dispatched'] as const;
export const ResponderDutyStatusSchema = z.enum(RESPONDER_DUTY_STATUSES);
export type ResponderDutyStatus = z.infer<typeof ResponderDutyStatusSchema>;

export const SERVICE_COVERAGE_STATUSES = [
  'reserved',
  'calling',
  'acknowledged',
  'uncovered',
  'no_unit_available',
  'failed',
] as const;
export const ServiceCoverageStatusSchema = z.enum(SERVICE_COVERAGE_STATUSES);
export type ServiceCoverageStatus = z.infer<typeof ServiceCoverageStatusSchema>;

const emptyStringToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim().length === 0 ? undefined : value;

const emptyStringToNull = (value: unknown): unknown => {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === 'string' && value.trim().length === 0) {
    return null;
  }
  return value;
};

export const CoordinatesSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
});
export type Coordinates = z.infer<typeof CoordinatesSchema>;

export const CallerLocationSchema = CoordinatesSchema.extend({
  address: z.preprocess(emptyStringToUndefined, z.string().min(1).optional()),
  area: z.preprocess(emptyStringToUndefined, z.string().min(1).optional()),
  city: z.preprocess(emptyStringToUndefined, z.string().min(1).optional()),
  state: z.preprocess(emptyStringToUndefined, z.string().min(1).optional()),
  pincode: z.preprocess(emptyStringToUndefined, z.string().min(1).optional()),
  source: z.preprocess(emptyStringToUndefined, z.string().min(1).optional()),
});
export type CallerLocation = z.infer<typeof CallerLocationSchema>;

export const AdminSessionSchema = z.object({
  userId: z.string().min(1),
  email: z.string().email(),
  role: UserRoleSchema,
  jurisdictionId: z.string().min(1),
});
export type AdminSession = z.infer<typeof AdminSessionSchema>;

export const AdminLoginResponseSchema = z.object({
  user: AdminSessionSchema,
  expiresAt: z.string().datetime(),
});
export type AdminLoginResponse = z.infer<typeof AdminLoginResponseSchema>;

export const LogoutResponseSchema = z.object({
  success: z.boolean().default(true),
});
export type LogoutResponse = z.infer<typeof LogoutResponseSchema>;

export const CreateCallSessionResponseSchema = z.object({
  correlationId: z.string().min(4),
  expiresAt: z.string().datetime(),
  trackingToken: z.string().min(16).optional(),
});
export type CreateCallSessionResponse = z.infer<typeof CreateCallSessionResponseSchema>;

export const ManualIntakeResponseSchema = z.object({
  incidentId: z.string().min(1),
  status: IncidentStatusSchema,
  trackingToken: z.preprocess(emptyStringToUndefined, z.string().min(16).optional()),
  deduplicated: z.boolean().optional(),
});
export type ManualIntakeResponse = z.infer<typeof ManualIntakeResponseSchema>;

export const IncidentAssignmentSummarySchema = z.object({
  id: z.string().min(1),
  responderId: z.string().min(1),
  unitId: z.string().min(1),
  serviceType: ServiceTypeSchema,
  status: AssignmentStatusSchema,
  createdAt: z.string().datetime(),
  releasedAt: z.preprocess(emptyStringToNull, z.string().datetime().nullable()).optional(),
});
export type IncidentAssignmentSummary = z.infer<typeof IncidentAssignmentSummarySchema>;

export const IncidentSummarySchema = z.object({
  id: z.string().min(1),
  jurisdictionId: z.string().min(1),
  status: IncidentStatusSchema,
  version: z.number().int().positive(),
  callerPhone: z.preprocess(emptyStringToNull, z.string().nullable()),
  callerLocation: CallerLocationSchema.nullable()
    .optional()
    .transform((value) => value ?? null),
  aiStatus: AiStatusSchema,
  aiClassification: z.preprocess(emptyStringToNull, AiClassificationSchema.nullable()),
  aiSeverity: z.preprocess(emptyStringToNull, AiSeveritySchema.nullable()),
  aiSummary: z.preprocess(emptyStringToNull, z.string().nullable()),
  aiRecommendedDispatch: z.array(ServiceTypeSchema),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type IncidentSummary = z.infer<typeof IncidentSummarySchema>;

export const IncidentDetailSchema = IncidentSummarySchema.extend({
  callId: z.preprocess(emptyStringToNull, z.string().nullable()),
  correlationId: z.preprocess(emptyStringToNull, z.string().nullable()),
  transcript: z.preprocess(emptyStringToNull, z.string().nullable()),
  aiNotes: z.preprocess(emptyStringToNull, z.string().nullable()),
  adminNotes: z.preprocess(emptyStringToNull, z.string().nullable()),
  assignments: z.array(IncidentAssignmentSummarySchema).optional(),
});
export type IncidentDetail = z.infer<typeof IncidentDetailSchema>;

export const ListIncidentsResponseSchema = z.object({
  incidents: z.array(IncidentSummarySchema),
  nextCursor: z.string().nullable().optional(),
  hasMore: z.boolean().optional(),
});
export type ListIncidentsResponse = z.infer<typeof ListIncidentsResponseSchema>;

export const IncidentMutationResponseSchema = z.object({
  incident: IncidentDetailSchema,
});
export type IncidentMutationResponse = z.infer<typeof IncidentMutationResponseSchema>;

export const ServiceCoverageSchema = z.object({
  serviceType: ServiceTypeSchema,
  status: ServiceCoverageStatusSchema,
  assignmentId: z.preprocess(emptyStringToUndefined, z.string().min(1).optional()),
  assignedUnitId: z.preprocess(emptyStringToNull, z.string().min(1).nullable()),
});
export type ServiceCoverage = z.infer<typeof ServiceCoverageSchema>;

export const TriggerDispatchResponseSchema = z.object({
  dispatchOperationId: z.string().min(1),
  incidentId: z.preprocess(emptyStringToUndefined, z.string().min(1).optional()),
  coverage: z.array(ServiceCoverageSchema),
});
export type TriggerDispatchResponse = z.infer<typeof TriggerDispatchResponseSchema>;

export const IngestLocationResponseSchema = z.object({
  accepted: z.boolean(),
  rejectionReason: z.string().optional(),
  latestSeq: z.number().int().nonnegative().optional(),
});
export type IngestLocationResponse = z.infer<typeof IngestLocationResponseSchema>;

export const SetResponderDutyResponseSchema = z.object({
  responderId: z.string().min(1),
  unitId: z.string().min(1),
  status: ResponderDutyStatusSchema,
  updatedAt: z.string().datetime(),
  standalone: z.boolean().optional(),
});
export type SetResponderDutyResponse = z.infer<typeof SetResponderDutyResponseSchema>;

export const ResponderAssignmentSnapshotSchema = z.object({
  assignmentId: z.string().min(1),
  incidentId: z.string().min(1),
  unitId: z.string().min(1),
  serviceType: ServiceTypeSchema,
  status: AssignmentStatusSchema,
  callerLocation: CallerLocationSchema.nullable().optional(),
  incidentSummary: z.preprocess(emptyStringToNull, z.string().nullable()).optional(),
  aiSeverity: z.preprocess(emptyStringToNull, AiSeveritySchema.nullable()).optional(),
  createdAt: z.string().datetime(),
});
export type ResponderAssignmentSnapshot = z.infer<typeof ResponderAssignmentSnapshotSchema>;

export const TrackingSnapshotSchema = z.object({
  incidentId: z.string().min(1),
  status: IncidentStatusSchema,
  callerLocation: CallerLocationSchema.nullable(),
  aiClassification: AiClassificationSchema.nullable().optional(),
  aiSeverity: AiSeveritySchema.nullable().optional(),
  aiSummary: z.string().nullable().optional(),
  etaSeconds: z.number().int().nonnegative().nullable().optional(),
  unitLocation: CoordinatesSchema.nullable().optional(),
  assignedUnitId: z.string().nullable().optional(),
  polyline: z.string().nullable().optional(),
  updatedAt: z.string().datetime(),
});
export type TrackingSnapshot = z.infer<typeof TrackingSnapshotSchema>;

export const WsIncidentDeltaEventSchema = z.object({
  type: z.literal('incident.delta'),
  jurisdictionId: z.string().min(1),
  incidentId: z.string().min(1),
  version: z.number().int().positive(),
  seq: z.number().int().nonnegative(),
  timestamp: z.string().datetime(),
  incident: IncidentSummarySchema,
});

export const WsMapResponderDeltaSchema = z.object({
  responderId: z.string().min(1),
  unitId: z.string().min(1),
  serviceType: ServiceTypeSchema,
  status: ResponderDutyStatusSchema,
  location: CoordinatesSchema,
  heading: z.number().finite().min(0).max(360).optional(),
  observedAt: z.string().datetime(),
});
export type WsMapResponderDelta = z.infer<typeof WsMapResponderDeltaSchema>;

export const WsMapDeltaEventSchema = z.object({
  type: z.literal('map.delta'),
  jurisdictionId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  timestamp: z.string().datetime(),
  updates: z.array(WsMapResponderDeltaSchema),
});

export const WsAssignmentDeltaEventSchema = z.object({
  type: z.literal('assignment.delta'),
  unitId: z.string().min(1),
  assignmentId: z.string().min(1),
  incidentId: z.string().min(1),
  status: AssignmentStatusSchema,
  seq: z.number().int().nonnegative(),
  timestamp: z.string().datetime(),
  callerLocation: CallerLocationSchema.nullable().optional(),
});

export const WsTrackingDeltaEventSchema = z.object({
  type: z.literal('tracking.delta'),
  incidentId: z.string().min(1),
  incidentStatus: IncidentStatusSchema,
  seq: z.number().int().nonnegative(),
  timestamp: z.string().datetime(),
  etaSeconds: z.number().int().nonnegative().nullable().optional(),
  unitLocation: CoordinatesSchema.nullable().optional(),
  polyline: z.string().nullable().optional(),
});

export const WsHeartbeatEventSchema = z.object({
  type: z.literal('heartbeat'),
  seq: z.number().int().nonnegative(),
  timestamp: z.string().datetime(),
});

export const WsServerEventSchema = z.discriminatedUnion('type', [
  WsIncidentDeltaEventSchema,
  WsMapDeltaEventSchema,
  WsAssignmentDeltaEventSchema,
  WsTrackingDeltaEventSchema,
  WsHeartbeatEventSchema,
]);

export type WsServerEvent = z.infer<typeof WsServerEventSchema>;
export type WsServerEventType = WsServerEvent['type'];
