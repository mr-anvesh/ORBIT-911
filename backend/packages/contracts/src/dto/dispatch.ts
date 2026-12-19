import { z } from 'zod';
import { ServiceTypeSchema } from '../domain/incident.js';
import {
  AssignmentIdSchema,
  IdempotencyKeySchema,
  IncidentIdSchema,
  ResponderIdSchema,
  UnitIdSchema,
} from '../primitives.js';

export const SERVICE_COVERAGE_STATUSES = [
  'reserved',
  'calling',
  'acknowledged',
  'uncovered',
  'failed',
] as const;

export type ServiceCoverageStatus = (typeof SERVICE_COVERAGE_STATUSES)[number];
export const ServiceCoverageStatusSchema = z.enum(SERVICE_COVERAGE_STATUSES);

export const TriggerDispatchRequestSchema = z.object({
  services: z.array(ServiceTypeSchema).min(1).optional(),
  expectedIncidentVersion: z.number().int().positive(),
  idempotencyKey: IdempotencyKeySchema,
});

export type TriggerDispatchRequest = z.infer<typeof TriggerDispatchRequestSchema>;

export const ServiceCoverageSchema = z.object({
  serviceType: ServiceTypeSchema,
  status: ServiceCoverageStatusSchema,
  assignmentId: AssignmentIdSchema.optional(),
  assignedUnitId: UnitIdSchema.optional(),
});

export type ServiceCoverage = z.infer<typeof ServiceCoverageSchema>;

export const TriggerDispatchResponseSchema = z.object({
  dispatchOperationId: z.uuid(),
  incidentId: IncidentIdSchema,
  coverage: z.array(ServiceCoverageSchema),
});

export type TriggerDispatchResponse = z.infer<typeof TriggerDispatchResponseSchema>;

export const AckAssignmentRequestSchema = z.object({
  assignmentId: AssignmentIdSchema,
  responderId: ResponderIdSchema.optional(),
  accepted: z.boolean().default(true),
  notes: z.string().max(1000).optional(),
});

export type AckAssignmentRequest = z.infer<typeof AckAssignmentRequestSchema>;
