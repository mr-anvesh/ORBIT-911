import { z } from 'zod';
import {
  IncidentIdSchema,
  JurisdictionIdSchema,
  UnitIdSchema,
  UserIdSchema,
} from '../primitives.js';

export const DEFAULT_JWT_ISSUER = 'orbit-auth' as const;
export const DEFAULT_JWT_AUDIENCE = 'orbit-api' as const;

export const USER_ROLES = ['admin', 'dispatcher', 'supervisor', 'responder'] as const;
export type UserRole = (typeof USER_ROLES)[number];
export const UserRoleSchema = z.enum(USER_ROLES);

export const AdminJwtClaimsSchema = z.object({
  sub: UserIdSchema,
  email: z.email(),
  role: UserRoleSchema,
  jurisdictionId: JurisdictionIdSchema,
  unitId: UnitIdSchema.optional(),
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
