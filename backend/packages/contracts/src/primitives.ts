import { z } from 'zod';
import { DomainError } from './errors.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UNIT_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_TOKEN_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:-]{3,127}$/;
const TRACKING_TOKEN_REGEX = /^[A-Za-z0-9._-]{16,2048}$/;
const E164_PHONE_REGEX = /^\+[1-9]\d{6,14}$/;

export type IncidentId = string & { readonly __brand: 'IncidentId' };
export type JurisdictionId = string & { readonly __brand: 'JurisdictionId' };
export type UserId = string & { readonly __brand: 'UserId' };
export type ResponderId = string & { readonly __brand: 'ResponderId' };
export type UnitId = string & { readonly __brand: 'UnitId' };
export type CorrelationId = string & { readonly __brand: 'CorrelationId' };
export type TrackingToken = string & { readonly __brand: 'TrackingToken' };
export type IdempotencyKey = string & { readonly __brand: 'IdempotencyKey' };
export type E164PhoneNumber = string & { readonly __brand: 'E164PhoneNumber' };
export type AssignmentId = string & { readonly __brand: 'AssignmentId' };
export type AttemptId = string & { readonly __brand: 'AttemptId' };
export type SeqNumber = number & { readonly __brand: 'SeqNumber' };

function isUuidString(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

function failValidation(label: string, expected: string): never {
  throw new DomainError({
    code: 'VALIDATION_ERROR',
    message: `Invalid ${label}: expected ${expected}`,
  });
}

export function isIncidentId(value: unknown): value is IncidentId {
  return isUuidString(value);
}

export function parseIncidentId(value: unknown): IncidentId {
  if (!isIncidentId(value)) {
    failValidation('IncidentId', 'UUID');
  }
  return value;
}

export const IncidentIdSchema = z
  .string()
  .refine(isIncidentId, { message: 'Invalid IncidentId: expected UUID' });

export function isJurisdictionId(value: unknown): value is JurisdictionId {
  return isUuidString(value);
}

export function parseJurisdictionId(value: unknown): JurisdictionId {
  if (!isJurisdictionId(value)) {
    failValidation('JurisdictionId', 'UUID');
  }
  return value;
}

export const JurisdictionIdSchema = z
  .string()
  .refine(isJurisdictionId, { message: 'Invalid JurisdictionId: expected UUID' });

export function isUserId(value: unknown): value is UserId {
  return isUuidString(value);
}

export function parseUserId(value: unknown): UserId {
  if (!isUserId(value)) {
    failValidation('UserId', 'UUID');
  }
  return value;
}

export const UserIdSchema = z
  .string()
  .refine(isUserId, { message: 'Invalid UserId: expected UUID' });

export function isResponderId(value: unknown): value is ResponderId {
  return isUuidString(value);
}

export function parseResponderId(value: unknown): ResponderId {
  if (!isResponderId(value)) {
    failValidation('ResponderId', 'UUID');
  }
  return value;
}

export const ResponderIdSchema = z
  .string()
  .refine(isResponderId, { message: 'Invalid ResponderId: expected UUID' });

export function isAssignmentId(value: unknown): value is AssignmentId {
  return isUuidString(value);
}

export function parseAssignmentId(value: unknown): AssignmentId {
  if (!isAssignmentId(value)) {
    failValidation('AssignmentId', 'UUID');
  }
  return value;
}

export const AssignmentIdSchema = z
  .string()
  .refine(isAssignmentId, { message: 'Invalid AssignmentId: expected UUID' });

export function isAttemptId(value: unknown): value is AttemptId {
  return isUuidString(value);
}

export function parseAttemptId(value: unknown): AttemptId {
  if (!isAttemptId(value)) {
    failValidation('AttemptId', 'UUID');
  }
  return value;
}

export const AttemptIdSchema = z
  .string()
  .refine(isAttemptId, { message: 'Invalid AttemptId: expected UUID' });

export function isUnitId(value: unknown): value is UnitId {
  return typeof value === 'string' && UNIT_ID_REGEX.test(value);
}

export function parseUnitId(value: unknown): UnitId {
  if (!isUnitId(value)) {
    failValidation('UnitId', '1-64 alphanumeric/._- characters');
  }
  return value;
}

export const UnitIdSchema = z
  .string()
  .refine(isUnitId, { message: 'Invalid UnitId: expected 1-64 alphanumeric/._- characters' });

export function isCorrelationId(value: unknown): value is CorrelationId {
  return typeof value === 'string' && SAFE_TOKEN_REGEX.test(value);
}

export function parseCorrelationId(value: unknown): CorrelationId {
  if (!isCorrelationId(value)) {
    failValidation('CorrelationId', '4-128 token characters');
  }
  return value;
}

export const CorrelationIdSchema = z
  .string()
  .refine(isCorrelationId, { message: 'Invalid CorrelationId: expected 4-128 token characters' });

export function isTrackingToken(value: unknown): value is TrackingToken {
  return typeof value === 'string' && TRACKING_TOKEN_REGEX.test(value);
}

export function parseTrackingToken(value: unknown): TrackingToken {
  if (!isTrackingToken(value)) {
    failValidation('TrackingToken', '16-2048 token characters');
  }
  return value;
}

export const TrackingTokenSchema = z
  .string()
  .refine(isTrackingToken, { message: 'Invalid TrackingToken: expected 16-2048 token characters' });

export function isIdempotencyKey(value: unknown): value is IdempotencyKey {
  return typeof value === 'string' && SAFE_TOKEN_REGEX.test(value);
}

export function parseIdempotencyKey(value: unknown): IdempotencyKey {
  if (!isIdempotencyKey(value)) {
    failValidation('IdempotencyKey', '4-128 token characters');
  }
  return value;
}

export const IdempotencyKeySchema = z
  .string()
  .refine(isIdempotencyKey, { message: 'Invalid IdempotencyKey: expected 4-128 token characters' });

export function isE164PhoneNumber(value: unknown): value is E164PhoneNumber {
  return typeof value === 'string' && E164_PHONE_REGEX.test(value);
}

export function parseE164Phone(value: unknown): E164PhoneNumber {
  if (!isE164PhoneNumber(value)) {
    failValidation('E164PhoneNumber', 'E.164 format (+ followed by 7-15 digits)');
  }
  return value;
}

export const E164PhoneNumberSchema = z.string().refine(isE164PhoneNumber, {
  message: 'Invalid E164PhoneNumber: expected E.164 format (+ followed by 7-15 digits)',
});

export function isSeqNumber(value: unknown): value is SeqNumber {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function parseSeqNumber(value: unknown): SeqNumber {
  if (!isSeqNumber(value)) {
    failValidation('SeqNumber', 'non-negative safe integer');
  }
  return value;
}

export const SeqNumberSchema = z
  .number()
  .int()
  .nonnegative()
  .refine(isSeqNumber, { message: 'Invalid SeqNumber: expected non-negative safe integer' });

export const CoordinatesSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
});

export type Coordinates = z.infer<typeof CoordinatesSchema>;

export const CallerLocationSchema = CoordinatesSchema.extend({
  address: z.string().min(1).optional(),
  area: z.string().min(1).optional(),
  city: z.string().min(1).optional(),
  state: z.string().min(1).optional(),
  pincode: z.string().min(1).optional(),
  source: z.string().min(1).optional(),
});

export type CallerLocation = z.infer<typeof CallerLocationSchema>;
