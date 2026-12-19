import { z } from 'zod';
import { AssignmentStatusSchema, ResponderDutyStatusSchema } from '../domain/dispatch.js';
import { IncidentStatusSchema, ServiceTypeSchema } from '../domain/incident.js';
import { IncidentSummarySchema } from '../dto/incident.js';
import {
  AssignmentIdSchema,
  CallerLocationSchema,
  CoordinatesSchema,
  IncidentIdSchema,
  JurisdictionIdSchema,
  ResponderIdSchema,
  SeqNumberSchema,
  UnitIdSchema,
} from '../primitives.js';

export const WsIncidentDeltaEventSchema = z.object({
  type: z.literal('incident.delta'),
  jurisdictionId: JurisdictionIdSchema,
  incidentId: IncidentIdSchema,
  version: z.number().int().positive(),
  seq: SeqNumberSchema,
  timestamp: z.iso.datetime(),
  incident: IncidentSummarySchema,
});

export const WsMapResponderDeltaSchema = z.object({
  responderId: ResponderIdSchema,
  unitId: UnitIdSchema,
  serviceType: ServiceTypeSchema,
  status: ResponderDutyStatusSchema,
  location: CoordinatesSchema,
  heading: z.number().finite().min(0).max(360).optional(),
  observedAt: z.iso.datetime(),
});

export const WsMapDeltaEventSchema = z.object({
  type: z.literal('map.delta'),
  jurisdictionId: JurisdictionIdSchema,
  seq: SeqNumberSchema,
  timestamp: z.iso.datetime(),
  updates: z.array(WsMapResponderDeltaSchema),
});

export const WsAssignmentDeltaEventSchema = z.object({
  type: z.literal('assignment.delta'),
  unitId: UnitIdSchema,
  assignmentId: AssignmentIdSchema,
  incidentId: IncidentIdSchema,
  status: AssignmentStatusSchema,
  seq: SeqNumberSchema,
  timestamp: z.iso.datetime(),
  callerLocation: CallerLocationSchema.nullable().optional(),
});

export const WsTrackingDeltaEventSchema = z.object({
  type: z.literal('tracking.delta'),
  incidentId: IncidentIdSchema,
  incidentStatus: IncidentStatusSchema,
  seq: SeqNumberSchema,
  timestamp: z.iso.datetime(),
  etaSeconds: z.number().int().nonnegative().nullable().optional(),
  unitLocation: CoordinatesSchema.nullable().optional(),
  polyline: z.string().nullable().optional(),
});

export const WsHeartbeatEventSchema = z.object({
  type: z.literal('heartbeat'),
  seq: SeqNumberSchema,
  timestamp: z.iso.datetime(),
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
