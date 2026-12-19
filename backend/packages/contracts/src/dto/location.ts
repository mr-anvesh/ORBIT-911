import { z } from 'zod';
import { ServiceTypeSchema } from '../domain/incident.js';
import {
  CoordinatesSchema,
  E164PhoneNumberSchema,
  IncidentIdSchema,
  SeqNumberSchema,
  UnitIdSchema,
} from '../primitives.js';

export const IngestLocationRequestSchema = CoordinatesSchema.extend({
  accuracy: z.number().finite().nonnegative().optional(),
  heading: z.number().finite().min(0).max(360).optional(),
  observedAt: z.iso.datetime(),
  seq: SeqNumberSchema,
});

export type IngestLocationRequest = z.infer<typeof IngestLocationRequestSchema>;

export const SetResponderDutyRequestSchema = z
  .object({
    unitId: UnitIdSchema,
    serviceType: ServiceTypeSchema,
    status: z.enum(['off-duty', 'on-duty']),
    phoneNumber: E164PhoneNumberSchema.optional(),
    location: CoordinatesSchema.optional(),
  })
  .refine((data) => data.status !== 'on-duty' || data.phoneNumber !== undefined, {
    message: 'phoneNumber is required when status is on-duty',
    path: ['phoneNumber'],
  });

export type SetResponderDutyRequest = z.infer<typeof SetResponderDutyRequestSchema>;

export const ComputeRouteEtaRequestSchema = z.object({
  origin: CoordinatesSchema,
  destination: CoordinatesSchema,
  incidentId: IncidentIdSchema.optional(),
  unitId: UnitIdSchema.optional(),
});

export type ComputeRouteEtaRequest = z.infer<typeof ComputeRouteEtaRequestSchema>;

export const NearbyPlacesRequestSchema = CoordinatesSchema.extend({
  radiusMeters: z.number().finite().positive().max(50000).default(5000),
  includedTypes: z.array(z.string().min(1)).min(1).max(20).optional(),
  maxResultCount: z.number().int().min(1).max(20).default(10),
});

export type NearbyPlacesRequest = z.infer<typeof NearbyPlacesRequestSchema>;
