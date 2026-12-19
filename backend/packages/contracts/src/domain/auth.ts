import { z } from 'zod';
import { IncidentIdSchema, JurisdictionIdSchema, UserIdSchema } from '../primitives.js';

export const USER_ROLES = ['admin', 'dispatcher', 'supervisor', 'responder'] as const;
export type UserRole = (typeof USER_ROLES)[number];
export const UserRoleSchema = z.enum(USER_ROLES);

export const AdminJwtClaimsSchema = z.object({
  sub: UserIdSchema,
  email: z.email(),
  role: UserRoleSchema,
  jurisdictionId: JurisdictionIdSchema,
  jti: z.string().min(1),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
});

export type AdminJwtClaims = z.infer<typeof AdminJwtClaimsSchema>;

export const TrackingTokenClaimsSchema = z.object({
  sub: z.string().min(1),
  incidentId: IncidentIdSchema,
  scope: z.literal('tracking'),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
});

export type TrackingTokenClaims = z.infer<typeof TrackingTokenClaimsSchema>;
