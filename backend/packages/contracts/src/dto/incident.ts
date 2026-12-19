import { z } from 'zod';
import {
  AiClassificationSchema,
  AiSeveritySchema,
  AiStatusSchema,
  IncidentStatusSchema,
  ServiceTypeSchema,
} from '../domain/incident.js';
import {
  CallerLocationSchema,
  CorrelationIdSchema,
  IncidentIdSchema,
  JurisdictionIdSchema,
} from '../primitives.js';

export const ListIncidentsQuerySchema = z.object({
  status: IncidentStatusSchema.optional(),
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  jurisdictionId: JurisdictionIdSchema.optional(),
});

export type ListIncidentsQuery = z.infer<typeof ListIncidentsQuerySchema>;

export const ApproveIncidentRequestSchema = z.object({
  expectedVersion: z.number().int().positive(),
  notes: z.string().max(2000).optional(),
  dispatchServices: z.array(ServiceTypeSchema).min(1).optional(),
});

export type ApproveIncidentRequest = z.infer<typeof ApproveIncidentRequestSchema>;

export const RejectIncidentRequestSchema = z.object({
  expectedVersion: z.number().int().positive(),
  reason: z.string().trim().min(1).max(2000),
});

export type RejectIncidentRequest = z.infer<typeof RejectIncidentRequestSchema>;

export const ResolveIncidentRequestSchema = z.object({
  expectedVersion: z.number().int().positive(),
  notes: z.string().max(2000).optional(),
});

export type ResolveIncidentRequest = z.infer<typeof ResolveIncidentRequestSchema>;

export const IncidentSummarySchema = z.object({
  id: IncidentIdSchema,
  jurisdictionId: JurisdictionIdSchema,
  status: IncidentStatusSchema,
  version: z.number().int().positive(),
  callerPhone: z.string().nullable(),
  callerLocation: CallerLocationSchema.nullable(),
  aiStatus: AiStatusSchema,
  aiClassification: AiClassificationSchema.nullable(),
  aiSeverity: AiSeveritySchema.nullable(),
  aiSummary: z.string().nullable(),
  aiRecommendedDispatch: z.array(ServiceTypeSchema),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export type IncidentSummary = z.infer<typeof IncidentSummarySchema>;

export const IncidentDetailSchema = IncidentSummarySchema.extend({
  callId: z.string().nullable(),
  correlationId: CorrelationIdSchema.nullable(),
  transcript: z.string().nullable(),
  aiNotes: z.string().nullable(),
  adminNotes: z.string().nullable(),
});

export type IncidentDetail = z.infer<typeof IncidentDetailSchema>;
