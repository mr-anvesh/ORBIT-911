import { z } from 'zod';
import { UserRoleSchema } from '../domain/auth.js';
import {
  IncidentIdSchema,
  JurisdictionIdSchema,
  TrackingTokenSchema,
  UserIdSchema,
} from '../primitives.js';

const utf8Encoder = new TextEncoder();

export const AdminLoginRequestSchema = z.object({
  email: z.email(),
  password: z
    .string()
    .min(1)
    .refine((value) => utf8Encoder.encode(value).length <= 72, {
      message: 'Password must not exceed 72 UTF-8 bytes',
    }),
});

export type AdminLoginRequest = z.infer<typeof AdminLoginRequestSchema>;

export const AdminSessionSchema = z.object({
  userId: UserIdSchema,
  email: z.email(),
  role: UserRoleSchema,
  jurisdictionId: JurisdictionIdSchema,
});

export type AdminSession = z.infer<typeof AdminSessionSchema>;

export const AdminLoginResponseSchema = z.object({
  user: AdminSessionSchema,
  expiresAt: z.iso.datetime(),
});

export type AdminLoginResponse = z.infer<typeof AdminLoginResponseSchema>;

export const TrackingTokenResponseSchema = z.object({
  trackingToken: TrackingTokenSchema,
  incidentId: IncidentIdSchema,
  expiresAt: z.iso.datetime(),
});

export type TrackingTokenResponse = z.infer<typeof TrackingTokenResponseSchema>;
