import type { ExpiredDispatchAttempt } from '../models/escalation-repository.js';

export type ReconcileResult =
  | {
      readonly status: 'answered';
      readonly providerStatus?: string;
    }
  | {
      readonly status: 'unresolved';
      readonly reason?: string;
      readonly providerStatus?: string;
    };

export interface ReconcileContext {
  readonly now: Date;
}

/**
 * Injectable adapter that checks external telephony/provider status for unknown or stale calling attempts.
 */
export type AttemptReconciler = (
  attempt: ExpiredDispatchAttempt,
  context: ReconcileContext
) => Promise<ReconcileResult>;
