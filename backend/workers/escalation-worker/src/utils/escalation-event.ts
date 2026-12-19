import { createHash } from 'node:crypto';
import { z } from 'zod';

export const ESCALATION_EVENT_TYPE = 'dispatch.escalation_requested' as const;

export const ESCALATION_REASONS = [
  'no_response_timeout',
  'pending_attempt_timeout',
  'calling_attempt_timeout',
  'unknown_attempt_timeout',
] as const;

export type EscalationReason = (typeof ESCALATION_REASONS)[number];

export const ESCALATION_TARGET_ATTEMPT_STATUSES = ['no_response', 'failed'] as const;
export type EscalationTargetAttemptStatus = (typeof ESCALATION_TARGET_ATTEMPT_STATUSES)[number];

export const EscalationEventPayloadSchema = z.object({
  eventId: z.uuid(),
  eventType: z.literal(ESCALATION_EVENT_TYPE),
  schemaVersion: z.literal(1),
  occurredAt: z.iso.datetime(),
  correlationId: z.string().min(1),
  jurisdictionId: z.string().min(1),
  incidentId: z.string().min(1),
  assignmentId: z.string().min(1),
  attemptId: z.string().min(1),
  responderId: z.string().min(1),
  serviceType: z.string().min(1),
  attemptStatus: z.string().min(1),
  nextAttemptStatus: z.enum(ESCALATION_TARGET_ATTEMPT_STATUSES),
  escalationReason: z.enum(ESCALATION_REASONS),
  attemptCount: z.number().int().positive(),
  maxAssignmentAttempts: z.number().int().positive(),
  supervisorAttentionRequired: z.boolean(),
  releaseAssignment: z.boolean(),
});

export type EscalationEventPayload = z.infer<typeof EscalationEventPayloadSchema>;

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
  readonly correlationId: string;
  readonly jurisdictionId: string;
  readonly incidentId: string;
  readonly assignmentId: string;
  readonly attemptId: string;
  readonly responderId: string;
  readonly serviceType: string;
  readonly attemptStatus: string;
  readonly nextAttemptStatus: EscalationTargetAttemptStatus;
  readonly escalationReason: EscalationReason;
  readonly attemptCount: number;
  readonly maxAssignmentAttempts: number;
  readonly releaseAssignment: boolean;
}

/**
 * Builds and validates a dispatch escalation event payload for the emergency-escalation queue.
 */
export function buildEscalationEvent(input: BuildEscalationEventInput): EscalationEventPayload {
  return EscalationEventPayloadSchema.parse({
    eventId: buildEscalationEventId(input.attemptId, input.nextAttemptStatus),
    eventType: ESCALATION_EVENT_TYPE,
    schemaVersion: 1,
    occurredAt: input.occurredAt.toISOString(),
    correlationId: input.correlationId,
    jurisdictionId: input.jurisdictionId,
    incidentId: input.incidentId,
    assignmentId: input.assignmentId,
    attemptId: input.attemptId,
    responderId: input.responderId,
    serviceType: input.serviceType,
    attemptStatus: input.attemptStatus,
    nextAttemptStatus: input.nextAttemptStatus,
    escalationReason: input.escalationReason,
    attemptCount: input.attemptCount,
    maxAssignmentAttempts: input.maxAssignmentAttempts,
    supervisorAttentionRequired: input.attemptCount >= input.maxAssignmentAttempts,
    releaseAssignment: input.releaseAssignment,
  });
}

/**
 * Returns whether the reconciliation grace period past an attempt's deadline has elapsed.
 */
export function isGracePeriodElapsed(deadlineAt: Date, now: Date, graceSeconds: number): boolean {
  return now.getTime() >= deadlineAt.getTime() + graceSeconds * 1000;
}
