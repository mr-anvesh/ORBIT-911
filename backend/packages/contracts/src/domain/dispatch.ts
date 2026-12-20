import { z } from 'zod';
import { DomainError } from '../errors.js';

export const ASSIGNMENT_STATUSES = [
  'reserved',
  'calling',
  'acknowledged',
  'en_route',
  'completed',
  'cancelled',
] as const;

export type AssignmentStatus = (typeof ASSIGNMENT_STATUSES)[number];
export const AssignmentStatusSchema = z.enum(ASSIGNMENT_STATUSES);

export const DISPATCH_ATTEMPT_STATUSES = [
  'pending',
  'calling',
  'ringing',
  'succeeded',
  'failed',
  'no_response',
  'unknown',
] as const;

export type DispatchAttemptStatus = (typeof DISPATCH_ATTEMPT_STATUSES)[number];
export const DispatchAttemptStatusSchema = z.enum(DISPATCH_ATTEMPT_STATUSES);

export const RESPONDER_DUTY_STATUSES = ['off-duty', 'on-duty', 'dispatched'] as const;
export type ResponderDutyStatus = (typeof RESPONDER_DUTY_STATUSES)[number];
export const ResponderDutyStatusSchema = z.enum(RESPONDER_DUTY_STATUSES);

export const ASSIGNMENT_TRANSITIONS: Record<AssignmentStatus, readonly AssignmentStatus[]> = {
  reserved: ['calling', 'acknowledged', 'cancelled'],
  calling: ['acknowledged', 'cancelled'],
  acknowledged: ['en_route', 'completed', 'cancelled'],
  en_route: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

export const DISPATCH_ATTEMPT_TRANSITIONS: Record<
  DispatchAttemptStatus,
  readonly DispatchAttemptStatus[]
> = {
  pending: ['calling', 'failed', 'unknown'],
  calling: ['ringing', 'succeeded', 'failed', 'no_response', 'unknown'],
  ringing: ['succeeded', 'failed', 'no_response', 'unknown'],
  unknown: ['succeeded', 'failed', 'no_response'],
  succeeded: [],
  failed: [],
  no_response: [],
};

/**
 * Returns whether a dispatch assignment can legally transition from `from` to `to`.
 */
export function canTransitionAssignment(from: AssignmentStatus, to: AssignmentStatus): boolean {
  return ASSIGNMENT_TRANSITIONS[from].includes(to);
}

/**
 * Asserts a valid assignment state transition or throws a `CONFLICT` DomainError.
 */
export function assertAssignmentTransition(from: AssignmentStatus, to: AssignmentStatus): void {
  if (!canTransitionAssignment(from, to)) {
    throw new DomainError({
      code: 'CONFLICT',
      message: `Invalid assignment transition from '${from}' to '${to}'`,
      details: { from, to },
    });
  }
}

/**
 * Returns whether a dispatch attempt can legally transition from `from` to `to`.
 */
export function canTransitionDispatchAttempt(
  from: DispatchAttemptStatus,
  to: DispatchAttemptStatus
): boolean {
  return DISPATCH_ATTEMPT_TRANSITIONS[from].includes(to);
}

/**
 * Asserts a valid dispatch attempt state transition or throws a `CONFLICT` DomainError.
 */
export function assertDispatchAttemptTransition(
  from: DispatchAttemptStatus,
  to: DispatchAttemptStatus
): void {
  if (!canTransitionDispatchAttempt(from, to)) {
    throw new DomainError({
      code: 'CONFLICT',
      message: `Invalid dispatch attempt transition from '${from}' to '${to}'`,
      details: { from, to },
    });
  }
}
