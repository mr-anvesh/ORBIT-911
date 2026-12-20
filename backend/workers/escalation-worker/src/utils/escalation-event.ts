import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { DispatchEscalationRequestedEventV1Schema } from '@orbit/contracts';

export { DispatchEscalationRequestedEventV1Schema };
export type DispatchEscalationRequestedEventV1 = z.infer<
  typeof DispatchEscalationRequestedEventV1Schema
>;

export const ESCALATION_EVENT_TYPE = 'dispatch.escalation_requested' as const;

export const ESCALATION_REASONS = [
  'no_response_timeout',
  'pending_attempt_timeout',
  'calling_attempt_timeout',
  'unknown_attempt_timeout',
  'attempt_failed',
] as const;

export type EscalationReason = (typeof ESCALATION_REASONS)[number];

export const ESCALATION_TARGET_ATTEMPT_STATUSES = ['no_response', 'failed'] as const;
export type EscalationTargetAttemptStatus = (typeof ESCALATION_TARGET_ATTEMPT_STATUSES)[number];

/**
 * Derives a deterministic UUID for an escalation transition so retries produce identical event IDs.
 */
export function buildEscalationEventId(
  attemptId: string,
  nextAttemptStatus: EscalationTargetAttemptStatus
): string {
  const hash = createHash('sha256')
    .update(`${ESCALATION_EVENT_TYPE}:${attemptId}:${nextAttemptStatus}`)
    .digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface BuildEscalationEventInput {
  readonly occurredAt: Date;
  readonly deadlineAt: Date;
  readonly correlationId: string;
  readonly jurisdictionId: string;
  readonly incidentId: string;
  readonly assignmentId: string;
  readonly attemptId: string;
  readonly responderId: string;
  readonly unitId: string;
  readonly serviceType: string;
  readonly attemptStatus: string;
  readonly nextAttemptStatus: EscalationTargetAttemptStatus;
  readonly escalationReason: EscalationReason;
  readonly attemptCount: number;
  readonly maxAssignmentAttempts: number;
  readonly releaseAssignment: boolean;
}

/**
 * Builds and validates a DispatchEscalationRequestedEventV1 domain event for the emergency-escalation queue.
 */
export function buildEscalationEvent(
  input: BuildEscalationEventInput
): DispatchEscalationRequestedEventV1 {
  const occurredAtIso = input.occurredAt.toISOString();
  return DispatchEscalationRequestedEventV1Schema.parse({
    eventId: buildEscalationEventId(input.attemptId, input.nextAttemptStatus),
    schemaVersion: 1,
    occurredAt: occurredAtIso,
    correlationId: input.correlationId,
    jurisdictionId: input.jurisdictionId,
    eventType: ESCALATION_EVENT_TYPE,
    payload: {
      incidentId: input.incidentId,
      assignmentId: input.assignmentId,
      attemptId: input.attemptId,
      responderId: input.responderId,
      unitId: input.unitId,
      serviceType: input.serviceType,
      attemptCount: input.attemptCount,
      reason: input.escalationReason,
      previousAttemptStatus: input.attemptStatus,
      nextAttemptStatus: input.nextAttemptStatus,
      assignmentReleased: input.releaseAssignment,
      supervisorAttentionRequired: input.attemptCount >= input.maxAssignmentAttempts,
      deadlineAt: input.deadlineAt.toISOString(),
      escalatedAt: occurredAtIso,
    },
  });
}

/**
 * Returns whether the reconciliation grace period past an attempt's deadline has elapsed.
 */
export function isGracePeriodElapsed(deadlineAt: Date, now: Date, graceSeconds: number): boolean {
  return now.getTime() >= deadlineAt.getTime() + graceSeconds * 1000;
}
