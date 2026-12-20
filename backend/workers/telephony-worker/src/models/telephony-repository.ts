import { DomainError } from '@orbit/contracts';
import type { DispatchAttempt, PrismaClient } from '@orbit/db';

export type TelephonyProvider = 'vapi' | 'twilio' | 'demo';

export const STORED_DISPATCH_ATTEMPT_STATUSES = [
  'pending',
  'calling',
  'ringing',
  'acknowledged',
  'completed',
  'succeeded',
  'failed',
  'no_response',
  'unknown',
] as const;

export type StoredDispatchAttemptStatus = (typeof STORED_DISPATCH_ATTEMPT_STATUSES)[number];

/**
 * Statuses for which redelivered dispatch events must be skipped to prevent duplicate calls.
 * `unknown` is included because an ambiguous call may already be in flight and must be
 * reconciled by escalation-worker rather than re-dialed.
 */
export const IDEMPOTENT_SKIP_STATUSES: readonly StoredDispatchAttemptStatus[] = [
  'calling',
  'ringing',
  'acknowledged',
  'completed',
  'succeeded',
  'unknown',
] as const;

const IDEMPOTENT_SKIP_STATUS_SET = new Set<string>(IDEMPOTENT_SKIP_STATUSES);

export function shouldSkipDispatchAttempt(status: string): boolean {
  return IDEMPOTENT_SKIP_STATUS_SET.has(status);
}

export interface DispatchAttemptRecord {
  readonly id: string;
  readonly assignmentId: string;
  readonly provider: string;
  readonly providerCallId: string | null;
  readonly targetPhone: string;
  readonly idempotencyKey: string;
  readonly status: StoredDispatchAttemptStatus;
  readonly deadlineAt: Date;
  readonly errorMessage: string | null;
  readonly updatedAt: Date;
}

export interface DispatchIncidentDetails {
  readonly classification: string;
  readonly severity: string;
  readonly summary: string;
  readonly location: string | null;
}

export interface ClaimAttemptResult {
  readonly claimed: boolean;
  readonly attempt: DispatchAttemptRecord;
}

export interface UpdateDispatchAttemptInput {
  readonly attemptId: string;
  readonly provider?: TelephonyProvider;
  readonly providerCallId?: string | null;
  readonly status: StoredDispatchAttemptStatus;
  readonly errorMessage?: string | null;
}

export interface TelephonyRepository {
  findAttemptById(attemptId: string): Promise<DispatchAttemptRecord | null>;
  findAttemptByIdempotencyKey(idempotencyKey: string): Promise<DispatchAttemptRecord | null>;
  claimAttemptForCalling(attemptId: string, idempotencyKey: string): Promise<ClaimAttemptResult>;
  updateAttempt(input: UpdateDispatchAttemptInput): Promise<DispatchAttemptRecord>;
  getIncidentDetails(incidentId: string): Promise<DispatchIncidentDetails | null>;
}

function isStoredStatus(value: string): value is StoredDispatchAttemptStatus {
  return (STORED_DISPATCH_ATTEMPT_STATUSES as readonly string[]).includes(value);
}

function toAttemptRecord(row: DispatchAttempt): DispatchAttemptRecord {
  if (!isStoredStatus(row.status)) {
    throw new DomainError({
      code: 'INTERNAL_ERROR',
      message: `Unexpected dispatch attempt status "${row.status}" for attempt "${row.id}"`,
    });
  }

  return {
    id: row.id,
    assignmentId: row.assignmentId,
    provider: row.provider,
    providerCallId: row.providerCallId,
    targetPhone: row.targetPhone,
    idempotencyKey: row.idempotencyKey,
    status: row.status,
    deadlineAt: row.deadlineAt,
    errorMessage: row.errorMessage,
    updatedAt: row.updatedAt,
  };
}

function extractLocationLabel(callerLocation: unknown): string | null {
  if (typeof callerLocation === 'string') {
    const trimmed = callerLocation.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (callerLocation !== null && typeof callerLocation === 'object') {
    const candidate = callerLocation as Record<string, unknown>;
    const address = candidate['address'];
    if (typeof address === 'string' && address.trim().length > 0) {
      return address.trim();
    }
    const label = candidate['label'];
    if (typeof label === 'string' && label.trim().length > 0) {
      return label.trim();
    }
    const lat = candidate['lat'];
    const lng = candidate['lng'];
    if (
      typeof lat === 'number' &&
      Number.isFinite(lat) &&
      typeof lng === 'number' &&
      Number.isFinite(lng)
    ) {
      return `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    }
  }
  return null;
}

/**
 * Prisma-backed repository using conditional updates for safe concurrent SQS consumption.
 */
export class PrismaTelephonyRepository implements TelephonyRepository {
  public constructor(private readonly prisma: PrismaClient) {}

  public async findAttemptById(attemptId: string): Promise<DispatchAttemptRecord | null> {
    const row = await this.prisma.dispatchAttempt.findUnique({ where: { id: attemptId } });
    return row ? toAttemptRecord(row) : null;
  }

  public async findAttemptByIdempotencyKey(
    idempotencyKey: string
  ): Promise<DispatchAttemptRecord | null> {
    const row = await this.prisma.dispatchAttempt.findUnique({ where: { idempotencyKey } });
    return row ? toAttemptRecord(row) : null;
  }

  public async claimAttemptForCalling(
    attemptId: string,
    idempotencyKey: string
  ): Promise<ClaimAttemptResult> {
    const updated = await this.prisma.dispatchAttempt.updateMany({
      where: {
        id: attemptId,
        idempotencyKey,
        status: {
          notIn: [...IDEMPOTENT_SKIP_STATUSES],
        },
        assignment: {
          releasedAt: null,
          status: { not: 'cancelled' },
        },
      },
      data: {
        status: 'calling',
        errorMessage: null,
      },
    });

    const current = await this.prisma.dispatchAttempt.findUnique({ where: { id: attemptId } });
    if (current === null) {
      throw new DomainError({
        code: 'NOT_FOUND',
        message: `Dispatch attempt "${attemptId}" not found`,
      });
    }

    return {
      claimed: updated.count === 1,
      attempt: toAttemptRecord(current),
    };
  }

  public async updateAttempt(input: UpdateDispatchAttemptInput): Promise<DispatchAttemptRecord> {
    const row = await this.prisma.dispatchAttempt.update({
      where: { id: input.attemptId },
      data: {
        status: input.status,
        ...(input.provider !== undefined ? { provider: input.provider } : {}),
        ...(input.providerCallId !== undefined ? { providerCallId: input.providerCallId } : {}),
        ...(input.errorMessage !== undefined ? { errorMessage: input.errorMessage } : {}),
      },
    });

    return toAttemptRecord(row);
  }

  public async getIncidentDetails(incidentId: string): Promise<DispatchIncidentDetails | null> {
    const row = await this.prisma.incident.findUnique({
      where: { id: incidentId },
      select: {
        aiClassification: true,
        aiSeverity: true,
        aiSummary: true,
        callerLocation: true,
      },
    });

    if (row === null) {
      return null;
    }

    return {
      classification: row.aiClassification ?? 'emergency',
      severity: row.aiSeverity ?? 'high',
      summary: row.aiSummary ?? 'Emergency dispatch requested',
      location: extractLocationLabel(row.callerLocation),
    };
  }
}

export interface SeedAssignmentRecord {
  readonly id: string;
  readonly status: string;
  readonly releasedAt: Date | null;
}

/**
 * In-memory TelephonyRepository for deterministic unit tests and local harnesses.
 */
export class InMemoryTelephonyRepository implements TelephonyRepository {
  private readonly attempts = new Map<string, DispatchAttemptRecord>();
  private readonly attemptIdsByKey = new Map<string, string>();
  private readonly assignments = new Map<string, SeedAssignmentRecord>();
  private readonly incidents = new Map<string, DispatchIncidentDetails>();

  public seedAttempt(record: DispatchAttemptRecord): void {
    this.attempts.set(record.id, { ...record });
    this.attemptIdsByKey.set(record.idempotencyKey, record.id);
  }

  public seedAssignment(record: SeedAssignmentRecord): void {
    this.assignments.set(record.id, { ...record });
  }

  public seedIncidentDetails(incidentId: string, details: DispatchIncidentDetails): void {
    this.incidents.set(incidentId, { ...details });
  }

  public async findAttemptById(attemptId: string): Promise<DispatchAttemptRecord | null> {
    const record = this.attempts.get(attemptId);
    return record ? { ...record } : null;
  }

  public async findAttemptByIdempotencyKey(
    idempotencyKey: string
  ): Promise<DispatchAttemptRecord | null> {
    const id = this.attemptIdsByKey.get(idempotencyKey);
    if (id === undefined) {
      return null;
    }
    return this.findAttemptById(id);
  }

  public async claimAttemptForCalling(
    attemptId: string,
    idempotencyKey: string
  ): Promise<ClaimAttemptResult> {
    const existing = this.attempts.get(attemptId);
    if (existing === undefined || existing.idempotencyKey !== idempotencyKey) {
      throw new DomainError({
        code: 'NOT_FOUND',
        message: `Dispatch attempt "${attemptId}" not found`,
      });
    }

    if (shouldSkipDispatchAttempt(existing.status)) {
      return { claimed: false, attempt: { ...existing } };
    }

    const assignment = this.assignments.get(existing.assignmentId);
    if (
      assignment !== undefined &&
      (assignment.releasedAt !== null || assignment.status === 'cancelled')
    ) {
      return { claimed: false, attempt: { ...existing } };
    }

    const next: DispatchAttemptRecord = {
      ...existing,
      status: 'calling',
      errorMessage: null,
      updatedAt: new Date(),
    };
    this.attempts.set(attemptId, next);
    return { claimed: true, attempt: { ...next } };
  }

  public async updateAttempt(input: UpdateDispatchAttemptInput): Promise<DispatchAttemptRecord> {
    const existing = this.attempts.get(input.attemptId);
    if (existing === undefined) {
      throw new DomainError({
        code: 'NOT_FOUND',
        message: `Dispatch attempt "${input.attemptId}" not found`,
      });
    }

    const next: DispatchAttemptRecord = {
      ...existing,
      provider: input.provider ?? existing.provider,
      providerCallId:
        input.providerCallId !== undefined ? input.providerCallId : existing.providerCallId,
      status: input.status,
      errorMessage: input.errorMessage !== undefined ? input.errorMessage : existing.errorMessage,
      updatedAt: new Date(),
    };
    this.attempts.set(input.attemptId, next);
    return { ...next };
  }

  public async getIncidentDetails(incidentId: string): Promise<DispatchIncidentDetails | null> {
    const details = this.incidents.get(incidentId);
    return details ? { ...details } : null;
  }
}
