import { z } from 'zod';
import {
  CallerLocationSchema,
  CorrelationIdSchema,
  E164PhoneNumberSchema,
  JurisdictionIdSchema,
} from '../primitives.js';

export const CreateCallSessionResponseSchema = z.object({
  correlationId: CorrelationIdSchema,
  expiresAt: z.iso.datetime(),
});

export type CreateCallSessionResponse = z.infer<typeof CreateCallSessionResponseSchema>;

export const VapiCallCustomerSchema = z.object({
  number: z.string().min(1).nullable().optional(),
});

export const VapiCallSchema = z.object({
  id: z.string().min(1).optional(),
  type: z.string().min(1).optional(),
  customer: VapiCallCustomerSchema.nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
});

export const VapiArtifactSchema = z.object({
  transcript: z.string().nullable().optional(),
  recordingUrl: z.url().nullable().optional(),
});

export const VapiAnalysisSchema = z.object({
  summary: z.string().nullable().optional(),
});

export const VapiWebhookMessageSchema = z.object({
  type: z.string().min(1),
  artifact: VapiArtifactSchema.nullable().optional(),
  analysis: VapiAnalysisSchema.nullable().optional(),
  call: VapiCallSchema.nullable().optional(),
  transcript: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
});

export const VapiNestedWebhookBodySchema = z.object({
  message: VapiWebhookMessageSchema,
  correlationId: CorrelationIdSchema.optional(),
});

export const VapiFlatWebhookBodySchema = z.object({
  type: z.string().min(1),
  artifact: VapiArtifactSchema.nullable().optional(),
  analysis: VapiAnalysisSchema.nullable().optional(),
  call: VapiCallSchema.nullable().optional(),
  customer: VapiCallCustomerSchema.nullable().optional(),
  callId: z.string().min(1).optional(),
  transcript: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  correlationId: CorrelationIdSchema.optional(),
});

export const VapiWebhookBodySchema = z.union([
  VapiNestedWebhookBodySchema,
  VapiFlatWebhookBodySchema,
]);

export type VapiWebhookBody = z.infer<typeof VapiWebhookBodySchema>;

export const ManualIntakeBodySchema = z.object({
  transcript: z.string().trim().min(1),
  callerPhone: E164PhoneNumberSchema.optional(),
  callerLocation: CallerLocationSchema.optional(),
  correlationId: CorrelationIdSchema.optional(),
  jurisdictionId: JurisdictionIdSchema.optional(),
});

export type ManualIntakeBody = z.infer<typeof ManualIntakeBodySchema>;
