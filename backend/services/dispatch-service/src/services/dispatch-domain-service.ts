import { createHash, randomUUID } from 'node:crypto';
import {
  DomainError,
  isCorrelationId,
  parseCorrelationId,
  parseIdempotencyKey,
  type AssignmentId,
  type AssignmentStatus,
  type CorrelationId,
  type IdempotencyKey,
  type IncidentId,
  type JurisdictionId,
  type ResponderId,
  type ServiceType,
  type UnitId,
} from '@orbit/contracts';
import type { Metadata } from '@orbit/proto';
import type { DispatchServiceConfig } from '../config/index.js';
import type {
  AssignmentRecord,
  DispatchRepository,
  GetActiveAssignmentQuery,
} from '../models/dispatch-repository.js';
import type { CandidateFinder } from './candidate-finder.js';

const DEFAULT_DISPATCH_PROVIDER = 'vapi';
const DEFAULT_CANDIDATE_LIMIT = 10;

export interface TriggerDispatchInput {
  readonly incidentId: IncidentId;
  readonly services: readonly ServiceType[];
  readonly expectedIncidentVersion: number;
  readonly idempotencyKey: IdempotencyKey;
  readonly jurisdictionId: JurisdictionId;
  readonly correlationId?: string;
  readonly callerMetadata?: Metadata;
}

export interface ServiceCoverageResult {
  readonly serviceType: ServiceType;
  readonly status: 'reserved' | 'no_unit_available';
  readonly assignedUnitId: string;
}

export interface TriggerDispatchResult {
  readonly dispatchOperationId: string;
  readonly coverage: readonly ServiceCoverageResult[];
}

export interface AcknowledgeAssignmentCommand {
  readonly assignmentId: AssignmentId;
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly status: AssignmentStatus;
  readonly acknowledgedAt: Date;
  readonly correlationId?: string;
}

export interface GetActiveAssignmentResult {
  readonly hasActive: boolean;
  readonly assignment?: AssignmentRecord;
}

export interface DispatchDomainServiceOptions {
  readonly config: DispatchServiceConfig;
  readonly repository: DispatchRepository;
  readonly candidateFinder: CandidateFinder;
  readonly now?: () => Date;
  readonly candidateLimit?: number;
  readonly provider?: string;
}

/**
 * Derives a deterministic UUID from the dispatch idempotency key so retries
 * return the exact same `dispatchOperationId` across restarts and replicas.
 */
function deriveDispatchOperationId(idempotencyKey: IdempotencyKey): string {
  const hash = createHash('sha256').update(`orbit:dispatch-op:${idempotencyKey}`).digest('hex');
  const timeLow = hash.slice(0, 8);
  const timeMid = hash.slice(8, 12);
  const timeHi = `5${hash.slice(13, 16)}`;
  const clockSeqNum = (Number.parseInt(hash.slice(16, 18), 16) & 0x3f) | 0x80;
  const clockSeq = `${clockSeqNum.toString(16).padStart(2, '0')}${hash.slice(18, 20)}`;
  const node = hash.slice(20, 32);
  return `${timeLow}-${timeMid}-${timeHi}-${clockSeq}-${node}`;
}

function deriveAttemptIdempotencyKey(
  baseKey: IdempotencyKey,
  serviceType: ServiceType,
  singleService: boolean
): IdempotencyKey {
  if (singleService) {
    return baseKey;
  }
  const combined = `${baseKey}:${serviceType}`;
  if (combined.length <= 128) {
    return parseIdempotencyKey(combined);
  }
  const digest = createHash('sha256').update(combined).digest('hex').slice(0, 48);
  return parseIdempotencyKey(`disp:${serviceType.slice(0, 3)}:${digest}`);
}

function resolveCorrelationId(raw?: string): CorrelationId {
  if (raw !== undefined && isCorrelationId(raw)) {
    return raw;
  }
  return parseCorrelationId(randomUUID());
}

/**
 * Pure domain orchestration for atomic dispatch reservation, idempotent replay,
 * responder acknowledgement, and active assignment lookup.
 */
export class DispatchDomainService {
  private readonly config: DispatchServiceConfig;
  private readonly repository: DispatchRepository;
  private readonly candidateFinder: CandidateFinder;
  private readonly now: () => Date;
  private readonly candidateLimit: number;
  private readonly provider: string;

  public constructor(options: DispatchDomainServiceOptions) {
    this.config = options.config;
    this.repository = options.repository;
    this.candidateFinder = options.candidateFinder;
    this.now = options.now ?? (() => new Date());
    this.candidateLimit = options.candidateLimit ?? DEFAULT_CANDIDATE_LIMIT;
    this.provider = options.provider ?? DEFAULT_DISPATCH_PROVIDER;
  }

  public async triggerDispatch(input: TriggerDispatchInput): Promise<TriggerDispatchResult> {
    const incident = await this.repository.getIncidentForDispatch(
      input.incidentId,
      input.jurisdictionId
    );
    if (incident === null) {
      throw new DomainError({
        code: 'NOT_FOUND',
        message: `Incident '${input.incidentId}' not found in jurisdiction '${input.jurisdictionId}'`,
      });
    }

    const requestedServices =
      input.services.length > 0 ? input.services : incident.aiRecommendedDispatch;
    const targetServices = Array.from(new Set(requestedServices));
    if (targetServices.length === 0) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: 'At least one service type is required for dispatch',
      });
    }

    const singleService = targetServices.length === 1;
    const attemptKeys = new Map<ServiceType, IdempotencyKey>();
    const existingByService = new Map<ServiceType, string>();

    for (const serviceType of targetServices) {
      const attemptKey = deriveAttemptIdempotencyKey(
        input.idempotencyKey,
        serviceType,
        singleService
      );
      attemptKeys.set(serviceType, attemptKey);
      const existing = await this.repository.findAttemptByIdempotencyKey(attemptKey);
      if (existing !== null) {
        if (existing.assignment.incidentId !== input.incidentId) {
          throw new DomainError({
            code: 'IDEMPOTENCY_CONFLICT',
            message: `Idempotency key '${input.idempotencyKey}' is already bound to a different incident`,
          });
        }
        existingByService.set(serviceType, existing.assignment.unitId);
      }
    }

    const dispatchOperationId = deriveDispatchOperationId(input.idempotencyKey);

    if (existingByService.size === targetServices.length) {
      return {
        dispatchOperationId,
        coverage: targetServices.map((serviceType) => ({
          serviceType,
          status: 'reserved' as const,
          assignedUnitId: existingByService.get(serviceType) ?? '',
        })),
      };
    }

    if (incident.status !== 'approved' && incident.status !== 'dispatched') {
      throw new DomainError({
        code: 'PRECONDITION_FAILED',
        message: `Incident '${input.incidentId}' must be approved before dispatch (current status: '${incident.status}')`,
      });
    }

    if (incident.version !== input.expectedIncidentVersion) {
      throw new DomainError({
        code: 'VERSION_CONFLICT',
        message: `Incident version mismatch: expected ${input.expectedIncidentVersion}, current ${incident.version}`,
        details: {
          expectedVersion: input.expectedIncidentVersion,
          currentVersion: incident.version,
        },
      });
    }

    const correlationId = resolveCorrelationId(input.correlationId);
    const now = this.now();
    const deadlineAt = new Date(now.getTime() + this.config.attemptDeadlineSeconds * 1000);
    const targetLat = incident.callerLocation?.lat ?? 0;
    const targetLng = incident.callerLocation?.lng ?? 0;

    const coverage: ServiceCoverageResult[] = [];

    for (const serviceType of targetServices) {
      const replayedUnitId = existingByService.get(serviceType);
      if (replayedUnitId !== undefined) {
        coverage.push({
          serviceType,
          status: 'reserved',
          assignedUnitId: replayedUnitId,
        });
        continue;
      }

      const attemptKey = attemptKeys.get(serviceType);
      if (attemptKey === undefined) {
        throw new DomainError({
          code: 'INTERNAL_ERROR',
          message: `Missing derived idempotency key for service '${serviceType}'`,
        });
      }

      const candidates = await this.candidateFinder.findNearestFreeCandidates({
        jurisdictionId: input.jurisdictionId,
        serviceType,
        targetLat,
        targetLng,
        jurisdictionWide: incident.callerLocation === null,
        radiusMeters: this.config.candidateRadiusMeters,
        limit: this.candidateLimit,
        maxStalenessSeconds: this.config.candidateMaxStalenessSeconds,
        correlationId,
        ...(input.callerMetadata !== undefined ? { callerMetadata: input.callerMetadata } : {}),
      });

      let assignedUnitId: string | null = null;

      for (const candidate of candidates) {
        const reservation = await this.repository.reserveUnitAndCreateAttemptAtomic({
          incidentId: input.incidentId,
          jurisdictionId: input.jurisdictionId,
          expectedIncidentVersion: input.expectedIncidentVersion,
          responderId: candidate.responderId,
          unitId: candidate.unitId,
          serviceType,
          targetPhone: candidate.phoneNumber,
          provider: this.provider,
          idempotencyKey: attemptKey,
          deadlineAt,
          correlationId,
          now,
        });

        if (reservation.status === 'reserved' || reservation.status === 'idempotent_replay') {
          assignedUnitId = reservation.assignment.unitId;
          break;
        }

        if (reservation.status === 'unit_conflict') {
          continue;
        }

        if (reservation.status === 'service_already_assigned') {
          throw new DomainError({
            code: 'CONFLICT',
            message: `An active '${serviceType}' assignment already exists for incident '${input.incidentId}'`,
            details: {
              incidentId: input.incidentId,
              serviceType,
            },
          });
        }

        if (reservation.status === 'idempotency_conflict') {
          throw new DomainError({
            code: 'IDEMPOTENCY_CONFLICT',
            message: `Idempotency key '${input.idempotencyKey}' is already bound to a different incident`,
          });
        }

        if (reservation.status === 'version_conflict') {
          throw new DomainError({
            code: 'VERSION_CONFLICT',
            message: `Incident version mismatch: expected ${input.expectedIncidentVersion}, current ${reservation.currentVersion}`,
            details: {
              expectedVersion: input.expectedIncidentVersion,
              currentVersion: reservation.currentVersion,
            },
          });
        }

        if (reservation.status === 'invalid_incident_status') {
          throw new DomainError({
            code: 'PRECONDITION_FAILED',
            message: `Incident '${input.incidentId}' must be approved before dispatch (current status: '${reservation.currentStatus}')`,
          });
        }

        if (reservation.status === 'forbidden') {
          throw new DomainError({
            code: 'FORBIDDEN',
            message: `Incident '${input.incidentId}' does not belong to jurisdiction '${input.jurisdictionId}'`,
          });
        }

        throw new DomainError({
          code: 'NOT_FOUND',
          message: `Incident '${input.incidentId}' not found`,
        });
      }

      if (assignedUnitId !== null) {
        coverage.push({
          serviceType,
          status: 'reserved',
          assignedUnitId,
        });
      } else {
        coverage.push({
          serviceType,
          status: 'no_unit_available',
          assignedUnitId: '',
        });
      }
    }

    return {
      dispatchOperationId,
      coverage,
    };
  }

  public async acknowledgeAssignment(
    command: AcknowledgeAssignmentCommand
  ): Promise<AssignmentRecord> {
    const correlationId = resolveCorrelationId(command.correlationId);
    const result = await this.repository.acknowledgeAssignmentAtomic({
      assignmentId: command.assignmentId,
      responderId: command.responderId,
      unitId: command.unitId,
      nextStatus: command.status,
      acknowledgedAt: command.acknowledgedAt,
      correlationId,
    });

    if (result.status === 'not_found') {
      throw new DomainError({
        code: 'NOT_FOUND',
        message: `Assignment '${command.assignmentId}' not found`,
      });
    }

    if (result.status === 'forbidden') {
      throw new DomainError({
        code: 'FORBIDDEN',
        message: `Assignment '${command.assignmentId}' does not belong to responder '${command.responderId}' / unit '${command.unitId}'`,
      });
    }

    return result.assignment;
  }

  public async getActiveAssignment(
    query: GetActiveAssignmentQuery
  ): Promise<GetActiveAssignmentResult> {
    const assignment = await this.repository.getActiveAssignment(query);
    if (assignment === null) {
      return { hasActive: false };
    }
    return { hasActive: true, assignment };
  }
}
