import { randomUUID } from 'node:crypto';
import {
  DomainError,
  IncidentApprovedEventV1Schema,
  IncidentRejectedEventV1Schema,
  IncidentResolvedEventV1Schema,
  canTransitionIncident,
  parseCorrelationId,
  type CorrelationId,
  type IncidentId,
  type IncidentStatus,
  type JurisdictionId,
  type ServiceType,
  type UserId,
  type UserRole,
} from '@orbit/contracts';
import type { IncidentServiceConfig } from '../config/index.js';
import type {
  IncidentRecord,
  IncidentRepository,
  TransitionIncidentResult,
} from '../models/incident-repository.js';
import { decodeIncidentCursor, encodeIncidentCursor } from '../utils/cursor.js';

export interface CallerIdentity {
  readonly userId: UserId;
  readonly userRole: UserRole;
  readonly jurisdictionId: JurisdictionId;
  readonly correlationId?: CorrelationId;
}

export interface ListIncidentsInput {
  readonly caller: CallerIdentity;
  readonly requestedJurisdictionId?: JurisdictionId;
  readonly statuses?: readonly IncidentStatus[];
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ListIncidentsOutput {
  readonly incidents: readonly IncidentRecord[];
  readonly nextCursor: string;
  readonly hasMore: boolean;
}

export interface GetIncidentInput {
  readonly caller: CallerIdentity;
  readonly incidentId: IncidentId;
  readonly requestedJurisdictionId?: JurisdictionId;
}

export interface ApproveIncidentInput {
  readonly caller: CallerIdentity;
  readonly incidentId: IncidentId;
  readonly requestedJurisdictionId?: JurisdictionId;
  readonly requestedActorId?: UserId;
  readonly expectedVersion: number;
  readonly notes?: string;
  readonly dispatchServices?: readonly ServiceType[];
}

export interface RejectIncidentInput {
  readonly caller: CallerIdentity;
  readonly incidentId: IncidentId;
  readonly requestedJurisdictionId?: JurisdictionId;
  readonly requestedActorId?: UserId;
  readonly expectedVersion: number;
  readonly reason: string;
}

export interface ResolveIncidentInput {
  readonly caller: CallerIdentity;
  readonly incidentId: IncidentId;
  readonly requestedJurisdictionId?: JurisdictionId;
  readonly requestedActorId?: UserId;
  readonly expectedVersion: number;
  readonly resolutionNotes?: string;
}

export interface IncidentDomainServiceDeps {
  readonly config: IncidentServiceConfig;
  readonly repository: IncidentRepository;
  readonly now?: () => Date;
}

function assertJurisdictionScope(
  callerJurisdictionId: JurisdictionId,
  requestedJurisdictionId?: JurisdictionId
): void {
  if (requestedJurisdictionId !== undefined && requestedJurisdictionId !== callerJurisdictionId) {
    throw new DomainError({
      code: 'FORBIDDEN',
      message: 'Cross-jurisdiction incident access is forbidden',
    });
  }
}

function assertActorScope(callerUserId: UserId, requestedActorId?: UserId): void {
  if (requestedActorId !== undefined && requestedActorId !== callerUserId) {
    throw new DomainError({
      code: 'FORBIDDEN',
      message: 'actorId must match authenticated caller identity',
    });
  }
}

function assertAllowedTransition(from: IncidentStatus, to: IncidentStatus): void {
  if (!canTransitionIncident(from, to)) {
    throw new DomainError({
      code: 'PRECONDITION_FAILED',
      message: `Invalid incident transition from '${from}' to '${to}'`,
      details: { from, to },
    });
  }
}

function resolveCorrelationId(caller: CallerIdentity, incident: IncidentRecord): CorrelationId {
  if (caller.correlationId !== undefined) {
    return caller.correlationId;
  }
  if (incident.correlationId !== null) {
    return incident.correlationId;
  }
  return parseCorrelationId(randomUUID());
}

function normalizeOptionalNotes(value?: string): string | null {
  if (value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function unwrapTransitionResult(
  incidentId: IncidentId,
  expectedVersion: number,
  result: TransitionIncidentResult
): IncidentRecord {
  switch (result.status) {
    case 'not_found':
      throw new DomainError({
        code: 'NOT_FOUND',
        message: `Incident '${incidentId}' not found`,
      });
    case 'version_conflict':
      throw new DomainError({
        code: 'VERSION_CONFLICT',
        message: `Incident '${incidentId}' version conflict: expected ${expectedVersion}, current ${result.currentVersion}`,
        details: {
          incidentId,
          expectedVersion,
          currentVersion: result.currentVersion,
        },
      });
    case 'updated':
      return result.incident;
    default: {
      const _exhaustive: never = result;
      return _exhaustive;
    }
  }
}

/**
 * Pure domain service implementing jurisdiction-scoped incident queries,
 * keyset cursor pagination, state-machine-guarded OCC transitions, audit logging,
 * and schema-validated transactional outbox events.
 */
export class IncidentDomainService {
  private readonly config: IncidentServiceConfig;
  private readonly repository: IncidentRepository;
  private readonly now: () => Date;

  public constructor(deps: IncidentDomainServiceDeps) {
    this.config = deps.config;
    this.repository = deps.repository;
    this.now = deps.now ?? (() => new Date());
  }

  public async listIncidents(input: ListIncidentsInput): Promise<ListIncidentsOutput> {
    assertJurisdictionScope(input.caller.jurisdictionId, input.requestedJurisdictionId);

    const requestedLimit = input.limit;
    const limit =
      requestedLimit === undefined || requestedLimit <= 0
        ? this.config.defaultPageLimit
        : Math.min(requestedLimit, this.config.maxPageLimit);

    const cursor =
      input.cursor !== undefined && input.cursor.trim().length > 0
        ? decodeIncidentCursor(input.cursor)
        : undefined;

    const result = await this.repository.listIncidents({
      jurisdictionId: input.caller.jurisdictionId,
      ...(input.statuses !== undefined && input.statuses.length > 0
        ? { statuses: input.statuses }
        : {}),
      limit,
      ...(cursor !== undefined ? { cursor } : {}),
    });

    const lastItem = result.incidents.at(-1);
    const nextCursor =
      result.hasMore && lastItem !== undefined
        ? encodeIncidentCursor({
            createdAtIso: lastItem.createdAt.toISOString(),
            id: lastItem.id,
          })
        : '';

    return {
      incidents: result.incidents,
      nextCursor,
      hasMore: result.hasMore,
    };
  }

  public async getIncident(input: GetIncidentInput): Promise<IncidentRecord> {
    assertJurisdictionScope(input.caller.jurisdictionId, input.requestedJurisdictionId);

    const incident = await this.repository.getIncidentById(
      input.incidentId,
      input.caller.jurisdictionId
    );
    if (incident === null) {
      throw new DomainError({
        code: 'NOT_FOUND',
        message: `Incident '${input.incidentId}' not found`,
      });
    }
    return incident;
  }

  public async approveIncident(input: ApproveIncidentInput): Promise<IncidentRecord> {
    assertJurisdictionScope(input.caller.jurisdictionId, input.requestedJurisdictionId);
    assertActorScope(input.caller.userId, input.requestedActorId);

    const now = this.now();
    const notes = normalizeOptionalNotes(input.notes);

    const result = await this.repository.transitionIncidentAtomic({
      incidentId: input.incidentId,
      jurisdictionId: input.caller.jurisdictionId,
      expectedVersion: input.expectedVersion,
      now,
      prepare: (current) => {
        // Allow human-in-the-loop approval when AI enrichment degraded to manual review.
        const isManualReviewOverride =
          current.status === 'new' && current.aiStatus === 'manual_review_required';
        if (!isManualReviewOverride) {
          assertAllowedTransition(current.status, 'approved');
        }

        const dispatchServices =
          input.dispatchServices !== undefined && input.dispatchServices.length > 0
            ? [...new Set(input.dispatchServices)]
            : [...current.aiRecommendedDispatch];

        if (dispatchServices.length === 0) {
          throw new DomainError({
            code: 'VALIDATION_ERROR',
            message: 'dispatchServices is required when incident has no AI recommended dispatch',
          });
        }

        const nextVersion = input.expectedVersion + 1;
        const eventId = randomUUID();
        const event = IncidentApprovedEventV1Schema.parse({
          eventId,
          eventType: 'incident.approved',
          schemaVersion: 1,
          occurredAt: now.toISOString(),
          correlationId: resolveCorrelationId(input.caller, current),
          jurisdictionId: current.jurisdictionId,
          payload: {
            incidentId: current.id,
            approvedBy: input.caller.userId,
            version: nextVersion,
            dispatchServices,
            notes,
          },
        });

        return {
          nextStatus: 'approved',
          adminNotes: notes ?? 'Approved by admin',
          aiRecommendedDispatch: dispatchServices,
          auditLog: {
            actorId: input.caller.userId,
            actorRole: input.caller.userRole,
            action: 'incident.approved',
            entityType: 'incident',
            entityId: current.id,
            metadata: {
              fromStatus: current.status,
              toStatus: 'approved',
              previousVersion: input.expectedVersion,
              newVersion: nextVersion,
              dispatchServices,
              notes,
            },
            createdAt: now,
          },
          outboxEvent: {
            id: eventId,
            aggregateType: 'incident',
            aggregateId: current.id,
            eventType: event.eventType,
            payload: event,
          },
        };
      },
    });

    return unwrapTransitionResult(input.incidentId, input.expectedVersion, result);
  }

  public async rejectIncident(input: RejectIncidentInput): Promise<IncidentRecord> {
    assertJurisdictionScope(input.caller.jurisdictionId, input.requestedJurisdictionId);
    assertActorScope(input.caller.userId, input.requestedActorId);

    const reason = input.reason.trim();
    if (reason.length === 0) {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: 'Rejection reason must not be empty',
      });
    }

    const now = this.now();

    const result = await this.repository.transitionIncidentAtomic({
      incidentId: input.incidentId,
      jurisdictionId: input.caller.jurisdictionId,
      expectedVersion: input.expectedVersion,
      now,
      prepare: (current) => {
        assertAllowedTransition(current.status, 'rejected');

        const nextVersion = input.expectedVersion + 1;
        const eventId = randomUUID();
        const event = IncidentRejectedEventV1Schema.parse({
          eventId,
          eventType: 'incident.rejected',
          schemaVersion: 1,
          occurredAt: now.toISOString(),
          correlationId: resolveCorrelationId(input.caller, current),
          jurisdictionId: current.jurisdictionId,
          payload: {
            incidentId: current.id,
            rejectedBy: input.caller.userId,
            version: nextVersion,
            reason,
          },
        });

        return {
          nextStatus: 'rejected',
          adminNotes: reason,
          auditLog: {
            actorId: input.caller.userId,
            actorRole: input.caller.userRole,
            action: 'incident.rejected',
            entityType: 'incident',
            entityId: current.id,
            metadata: {
              fromStatus: current.status,
              toStatus: 'rejected',
              previousVersion: input.expectedVersion,
              newVersion: nextVersion,
              reason,
            },
            createdAt: now,
          },
          outboxEvent: {
            id: eventId,
            aggregateType: 'incident',
            aggregateId: current.id,
            eventType: event.eventType,
            payload: event,
          },
        };
      },
    });

    return unwrapTransitionResult(input.incidentId, input.expectedVersion, result);
  }

  public async resolveIncident(input: ResolveIncidentInput): Promise<IncidentRecord> {
    assertJurisdictionScope(input.caller.jurisdictionId, input.requestedJurisdictionId);
    assertActorScope(input.caller.userId, input.requestedActorId);

    const now = this.now();
    const notes = normalizeOptionalNotes(input.resolutionNotes);

    const result = await this.repository.transitionIncidentAtomic({
      incidentId: input.incidentId,
      jurisdictionId: input.caller.jurisdictionId,
      expectedVersion: input.expectedVersion,
      now,
      prepare: (current) => {
        assertAllowedTransition(current.status, 'resolved');

        const nextVersion = input.expectedVersion + 1;
        const eventId = randomUUID();
        const event = IncidentResolvedEventV1Schema.parse({
          eventId,
          eventType: 'incident.resolved',
          schemaVersion: 1,
          occurredAt: now.toISOString(),
          correlationId: resolveCorrelationId(input.caller, current),
          jurisdictionId: current.jurisdictionId,
          payload: {
            incidentId: current.id,
            resolvedBy: input.caller.userId,
            version: nextVersion,
            notes,
          },
        });

        return {
          nextStatus: 'resolved',
          adminNotes: notes ?? current.adminNotes,
          auditLog: {
            actorId: input.caller.userId,
            actorRole: input.caller.userRole,
            action: 'incident.resolved',
            entityType: 'incident',
            entityId: current.id,
            metadata: {
              fromStatus: current.status,
              toStatus: 'resolved',
              previousVersion: input.expectedVersion,
              newVersion: nextVersion,
              notes,
            },
            createdAt: now,
          },
          outboxEvent: {
            id: eventId,
            aggregateType: 'incident',
            aggregateId: current.id,
            eventType: event.eventType,
            payload: event,
          },
        };
      },
    });

    return unwrapTransitionResult(input.incidentId, input.expectedVersion, result);
  }
}
