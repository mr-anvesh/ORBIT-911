import { randomUUID } from 'node:crypto';
import {
  AiClassificationSchema,
  AiSeveritySchema,
  AiStatusSchema,
  CallerLocationSchema,
  DomainError,
  IncidentStatusSchema,
  ServiceTypeSchema,
  parseAssignmentId,
  parseCorrelationId,
  parseIncidentId,
  parseJurisdictionId,
  parseResponderId,
  parseUnitId,
  type AiClassification,
  type AiSeverity,
  type AiStatus,
  type AssignmentId,
  type CallerLocation,
  type CorrelationId,
  type DomainEventTypeV1,
  type IncidentId,
  type IncidentStatus,
  type JurisdictionId,
  type ResponderId,
  type ServiceType,
  type UnitId,
  type UserId,
  type UserRole,
} from '@orbit/contracts';
import {
  insertOutboxEvent,
  withOutboxTransaction,
  type AuditLog as PrismaAuditLog,
  type DispatchAssignment as PrismaDispatchAssignment,
  type Incident as PrismaIncident,
  type OutboxEvent as PrismaOutboxEvent,
  type OutboxTransactionClient,
  type Prisma,
  type Responder as PrismaResponder,
} from '@orbit/db';
import type { IncidentCursor } from '../utils/cursor.js';

const INCIDENT_INCLUDE = {
  assignments: {
    include: {
      responder: {
        select: { unitId: true },
      },
    },
    orderBy: { createdAt: 'asc' as const },
  },
} as const;

export type PrismaIncidentWithAssignments = PrismaIncident & {
  assignments: (PrismaDispatchAssignment & { responder: Pick<PrismaResponder, 'unitId'> })[];
};

export interface IncidentPrismaTx extends OutboxTransactionClient {
  readonly incident: {
    findFirst(args: {
      where?: Prisma.IncidentWhereInput;
      include: typeof INCIDENT_INCLUDE;
    }): Promise<PrismaIncidentWithAssignments | null>;
    updateMany(args: Prisma.IncidentUpdateManyArgs): Promise<Prisma.BatchPayload>;
  };
  readonly auditLog: {
    create(args: Prisma.AuditLogCreateArgs): Promise<PrismaAuditLog>;
  };
}

export interface IncidentPrismaClient {
  readonly incident: {
    findMany(args: {
      where?: Prisma.IncidentWhereInput;
      orderBy?: Prisma.IncidentOrderByWithRelationInput[];
      take?: number;
      include: typeof INCIDENT_INCLUDE;
    }): Promise<PrismaIncidentWithAssignments[]>;
    findFirst(args: {
      where?: Prisma.IncidentWhereInput;
      include: typeof INCIDENT_INCLUDE;
    }): Promise<PrismaIncidentWithAssignments | null>;
  };
  $transaction<TResult>(fn: (tx: IncidentPrismaTx) => Promise<TResult>): Promise<TResult>;
}

export interface IncidentAssignmentRecord {
  readonly id: AssignmentId;
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly serviceType: ServiceType;
  readonly status: string;
  readonly createdAt: Date;
  readonly releasedAt: Date | null;
}

export interface IncidentRecord {
  readonly id: IncidentId;
  readonly jurisdictionId: JurisdictionId;
  readonly callId: string | null;
  readonly correlationId: CorrelationId | null;
  readonly callerPhone: string | null;
  readonly callerLocation: CallerLocation | null;
  readonly transcript: string | null;
  readonly aiClassification: AiClassification | null;
  readonly aiSeverity: AiSeverity | null;
  readonly aiSummary: string | null;
  readonly aiRecommendedDispatch: readonly ServiceType[];
  readonly aiNotes: string | null;
  readonly aiStatus: AiStatus;
  readonly status: IncidentStatus;
  readonly adminNotes: string | null;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly assignments: readonly IncidentAssignmentRecord[];
}

export interface IncidentAuditLogInput {
  readonly actorId: UserId;
  readonly actorRole: UserRole;
  readonly action: string;
  readonly entityType: 'incident';
  readonly entityId: IncidentId;
  readonly metadata: Prisma.InputJsonValue;
  readonly createdAt: Date;
}

export interface IncidentOutboxEventInput {
  readonly id: string;
  readonly aggregateType: 'incident';
  readonly aggregateId: IncidentId;
  readonly eventType: DomainEventTypeV1;
  readonly payload: Prisma.InputJsonValue;
}

export interface StoredAuditLogRecord extends IncidentAuditLogInput {
  readonly id: string;
}

export interface StoredOutboxEventRecord extends IncidentOutboxEventInput {
  readonly createdAt: Date;
}

export interface ListIncidentsParams {
  readonly jurisdictionId: JurisdictionId;
  readonly statuses?: readonly IncidentStatus[];
  readonly limit: number;
  readonly cursor?: IncidentCursor;
}

export interface ListIncidentsResult {
  readonly incidents: readonly IncidentRecord[];
  readonly hasMore: boolean;
}

export interface PreparedIncidentTransition {
  readonly nextStatus: IncidentStatus;
  readonly adminNotes: string | null;
  readonly aiRecommendedDispatch?: readonly ServiceType[];
  readonly auditLog: IncidentAuditLogInput;
  readonly outboxEvent: IncidentOutboxEventInput;
}

export interface TransitionIncidentAtomicInput {
  readonly incidentId: IncidentId;
  readonly jurisdictionId: JurisdictionId;
  readonly expectedVersion: number;
  readonly now: Date;
  readonly prepare: (current: IncidentRecord) => PreparedIncidentTransition;
}

export type TransitionIncidentResult =
  | { readonly status: 'not_found' }
  | { readonly status: 'version_conflict'; readonly currentVersion: number }
  | { readonly status: 'updated'; readonly incident: IncidentRecord };

export interface IncidentRepository {
  listIncidents(params: ListIncidentsParams): Promise<ListIncidentsResult>;
  getIncidentById(
    incidentId: IncidentId,
    jurisdictionId: JurisdictionId
  ): Promise<IncidentRecord | null>;
  transitionIncidentAtomic(input: TransitionIncidentAtomicInput): Promise<TransitionIncidentResult>;
}

function mapCallerLocation(raw: Prisma.JsonValue | null): CallerLocation | null {
  if (raw === null) {
    return null;
  }
  const parsed = CallerLocationSchema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }
  return parsed.data;
}

function mapRecommendedDispatch(raw: Prisma.JsonValue | null): ServiceType[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const services: ServiceType[] = [];
  for (const item of raw) {
    const parsed = ServiceTypeSchema.safeParse(item);
    if (parsed.success) {
      services.push(parsed.data);
    }
  }
  return services;
}

function mapIncidentRow(row: PrismaIncidentWithAssignments): IncidentRecord {
  const statusParsed = IncidentStatusSchema.safeParse(row.status);
  if (!statusParsed.success) {
    throw new DomainError({
      code: 'INTERNAL_ERROR',
      message: `Invalid persisted incident status '${row.status}' for incident ${row.id}`,
    });
  }

  const aiStatusParsed = AiStatusSchema.safeParse(row.aiStatus);
  if (!aiStatusParsed.success) {
    throw new DomainError({
      code: 'INTERNAL_ERROR',
      message: `Invalid persisted aiStatus '${row.aiStatus}' for incident ${row.id}`,
    });
  }

  const aiClassification =
    row.aiClassification !== null
      ? (() => {
          const parsed = AiClassificationSchema.safeParse(row.aiClassification);
          return parsed.success ? parsed.data : null;
        })()
      : null;

  const aiSeverity =
    row.aiSeverity !== null
      ? (() => {
          const parsed = AiSeveritySchema.safeParse(row.aiSeverity);
          return parsed.success ? parsed.data : null;
        })()
      : null;

  const assignments: IncidentAssignmentRecord[] = row.assignments.map((assignment) => {
    const serviceTypeParsed = ServiceTypeSchema.safeParse(assignment.serviceType);
    if (!serviceTypeParsed.success) {
      throw new DomainError({
        code: 'INTERNAL_ERROR',
        message: `Invalid persisted serviceType '${assignment.serviceType}' for assignment ${assignment.id}`,
      });
    }
    return {
      id: parseAssignmentId(assignment.id),
      responderId: parseResponderId(assignment.responderId),
      unitId: parseUnitId(assignment.responder.unitId),
      serviceType: serviceTypeParsed.data,
      status: assignment.status,
      createdAt: assignment.createdAt,
      releasedAt: assignment.releasedAt,
    };
  });

  return {
    id: parseIncidentId(row.id),
    jurisdictionId: parseJurisdictionId(row.jurisdictionId),
    callId: row.callId,
    correlationId: row.correlationId !== null ? parseCorrelationId(row.correlationId) : null,
    callerPhone: row.callerPhone,
    callerLocation: mapCallerLocation(row.callerLocation),
    transcript: row.transcript,
    aiClassification,
    aiSeverity,
    aiSummary: row.aiSummary,
    aiRecommendedDispatch: mapRecommendedDispatch(row.aiRecommendedDispatch),
    aiNotes: row.aiNotes,
    aiStatus: aiStatusParsed.data,
    status: statusParsed.data,
    adminNotes: row.adminNotes,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    assignments,
  };
}

/**
 * PostgreSQL-backed `IncidentRepository` using `@orbit/db` Prisma connections,
 * composite keyset pagination, conditional OCC updates, and transactional outbox writes.
 */
export class PrismaIncidentRepository implements IncidentRepository {
  private readonly primary: IncidentPrismaClient;

  public constructor(client: IncidentPrismaClient) {
    this.primary = client;
  }

  public async listIncidents(params: ListIncidentsParams): Promise<ListIncidentsResult> {
    const andFilters: Prisma.IncidentWhereInput[] = [{ jurisdictionId: params.jurisdictionId }];

    if (params.statuses !== undefined && params.statuses.length > 0) {
      andFilters.push({ status: { in: [...params.statuses] } });
    }

    if (params.cursor !== undefined) {
      const cursorDate = new Date(params.cursor.createdAtIso);
      andFilters.push({
        OR: [
          { createdAt: { lt: cursorDate } },
          { createdAt: cursorDate, id: { lt: params.cursor.id } },
        ],
      });
    }

    const rows = await this.primary.incident.findMany({
      where: { AND: andFilters },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: params.limit + 1,
      include: INCIDENT_INCLUDE,
    });

    const hasMore = rows.length > params.limit;
    const pageRows = hasMore ? rows.slice(0, params.limit) : rows;
    return {
      incidents: pageRows.map(mapIncidentRow),
      hasMore,
    };
  }

  public async getIncidentById(
    incidentId: IncidentId,
    jurisdictionId: JurisdictionId
  ): Promise<IncidentRecord | null> {
    const row = await this.primary.incident.findFirst({
      where: { id: incidentId, jurisdictionId },
      include: INCIDENT_INCLUDE,
    });
    return row !== null ? mapIncidentRow(row) : null;
  }

  public async transitionIncidentAtomic(
    input: TransitionIncidentAtomicInput
  ): Promise<TransitionIncidentResult> {
    return withOutboxTransaction(this.primary, async (tx) => {
      const existingRow = await tx.incident.findFirst({
        where: { id: input.incidentId, jurisdictionId: input.jurisdictionId },
        include: INCIDENT_INCLUDE,
      });

      if (existingRow === null) {
        return { status: 'not_found' };
      }

      if (existingRow.version !== input.expectedVersion) {
        return { status: 'version_conflict', currentVersion: existingRow.version };
      }

      const current = mapIncidentRow(existingRow);
      const prepared = input.prepare(current);

      const updateResult = await tx.incident.updateMany({
        where: {
          id: input.incidentId,
          jurisdictionId: input.jurisdictionId,
          version: input.expectedVersion,
          status: current.status,
        },
        data: {
          status: prepared.nextStatus,
          adminNotes: prepared.adminNotes,
          ...(prepared.aiRecommendedDispatch !== undefined
            ? { aiRecommendedDispatch: [...prepared.aiRecommendedDispatch] }
            : {}),
          version: { increment: 1 },
          updatedAt: input.now,
        },
      });

      if (updateResult.count === 0) {
        const latest = await tx.incident.findFirst({
          where: { id: input.incidentId, jurisdictionId: input.jurisdictionId },
          include: INCIDENT_INCLUDE,
        });
        if (latest === null) {
          return { status: 'not_found' };
        }
        return { status: 'version_conflict', currentVersion: latest.version };
      }

      const updatedRow = await tx.incident.findFirst({
        where: { id: input.incidentId, jurisdictionId: input.jurisdictionId },
        include: INCIDENT_INCLUDE,
      });

      if (updatedRow === null) {
        throw new DomainError({
          code: 'INTERNAL_ERROR',
          message: `Updated incident ${input.incidentId} could not be reloaded`,
        });
      }

      await tx.auditLog.create({
        data: {
          actorId: prepared.auditLog.actorId,
          actorRole: prepared.auditLog.actorRole,
          action: prepared.auditLog.action,
          entityType: prepared.auditLog.entityType,
          entityId: prepared.auditLog.entityId,
          metadata: prepared.auditLog.metadata,
          createdAt: prepared.auditLog.createdAt,
        },
      });

      await insertOutboxEvent(tx, {
        id: prepared.outboxEvent.id,
        aggregateType: prepared.outboxEvent.aggregateType,
        aggregateId: prepared.outboxEvent.aggregateId,
        eventType: prepared.outboxEvent.eventType,
        payload: prepared.outboxEvent.payload,
      });

      return {
        status: 'updated',
        incident: mapIncidentRow(updatedRow),
      };
    });
  }
}

export type { PrismaOutboxEvent };

function cloneIncident(record: IncidentRecord): IncidentRecord {
  return {
    ...record,
    callerLocation: record.callerLocation !== null ? { ...record.callerLocation } : null,
    aiRecommendedDispatch: [...record.aiRecommendedDispatch],
    createdAt: new Date(record.createdAt.getTime()),
    updatedAt: new Date(record.updatedAt.getTime()),
    assignments: record.assignments.map((assignment) => ({
      ...assignment,
      createdAt: new Date(assignment.createdAt.getTime()),
      releasedAt: assignment.releasedAt !== null ? new Date(assignment.releasedAt.getTime()) : null,
    })),
  };
}

function compareIncidentDesc(a: IncidentRecord, b: IncidentRecord): number {
  const timeDiff = b.createdAt.getTime() - a.createdAt.getTime();
  if (timeDiff !== 0) {
    return timeDiff;
  }
  const aId = a.id.toLowerCase();
  const bId = b.id.toLowerCase();
  if (aId < bId) {
    return 1;
  }
  if (aId > bId) {
    return -1;
  }
  return 0;
}

/**
 * In-memory `IncidentRepository` mirroring `PrismaIncidentRepository` semantics
 * for deterministic unit and in-process gRPC tests.
 */
export class InMemoryIncidentRepository implements IncidentRepository {
  private readonly incidents = new Map<string, IncidentRecord>();
  private readonly auditLogEntries: StoredAuditLogRecord[] = [];
  private readonly outboxEventEntries: StoredOutboxEventRecord[] = [];

  public constructor(initialIncidents: readonly IncidentRecord[] = []) {
    for (const incident of initialIncidents) {
      this.seedIncident(incident);
    }
  }

  public seedIncident(incident: IncidentRecord): void {
    this.incidents.set(incident.id.toLowerCase(), cloneIncident(incident));
  }

  public getAuditLogs(): readonly StoredAuditLogRecord[] {
    return [...this.auditLogEntries];
  }

  public getOutboxEvents(): readonly StoredOutboxEventRecord[] {
    return [...this.outboxEventEntries];
  }

  public async listIncidents(params: ListIncidentsParams): Promise<ListIncidentsResult> {
    const allowedStatuses =
      params.statuses !== undefined && params.statuses.length > 0 ? new Set(params.statuses) : null;
    const cursorTimeMs =
      params.cursor !== undefined ? new Date(params.cursor.createdAtIso).getTime() : null;
    const cursorIdLower = params.cursor !== undefined ? params.cursor.id.toLowerCase() : null;

    const matching: IncidentRecord[] = [];
    for (const record of this.incidents.values()) {
      if (record.jurisdictionId !== params.jurisdictionId) {
        continue;
      }
      if (allowedStatuses !== null && !allowedStatuses.has(record.status)) {
        continue;
      }
      if (cursorTimeMs !== null && cursorIdLower !== null) {
        const recordTimeMs = record.createdAt.getTime();
        const isAfterCursor =
          recordTimeMs < cursorTimeMs ||
          (recordTimeMs === cursorTimeMs && record.id.toLowerCase() < cursorIdLower);
        if (!isAfterCursor) {
          continue;
        }
      }
      matching.push(record);
    }

    matching.sort(compareIncidentDesc);
    const hasMore = matching.length > params.limit;
    const page = hasMore ? matching.slice(0, params.limit) : matching;
    return {
      incidents: page.map(cloneIncident),
      hasMore,
    };
  }

  public async getIncidentById(
    incidentId: IncidentId,
    jurisdictionId: JurisdictionId
  ): Promise<IncidentRecord | null> {
    const record = this.incidents.get(incidentId.toLowerCase());
    if (record === undefined || record.jurisdictionId !== jurisdictionId) {
      return null;
    }
    return cloneIncident(record);
  }

  public async transitionIncidentAtomic(
    input: TransitionIncidentAtomicInput
  ): Promise<TransitionIncidentResult> {
    const key = input.incidentId.toLowerCase();
    const existing = this.incidents.get(key);
    if (existing === undefined || existing.jurisdictionId !== input.jurisdictionId) {
      return { status: 'not_found' };
    }

    if (existing.version !== input.expectedVersion) {
      return { status: 'version_conflict', currentVersion: existing.version };
    }

    const prepared = input.prepare(cloneIncident(existing));
    const updated: IncidentRecord = {
      ...existing,
      status: prepared.nextStatus,
      adminNotes: prepared.adminNotes,
      aiRecommendedDispatch:
        prepared.aiRecommendedDispatch !== undefined
          ? [...prepared.aiRecommendedDispatch]
          : [...existing.aiRecommendedDispatch],
      version: existing.version + 1,
      updatedAt: new Date(input.now.getTime()),
    };

    this.incidents.set(key, updated);
    this.auditLogEntries.push({
      ...prepared.auditLog,
      id: randomUUID(),
    });
    this.outboxEventEntries.push({
      ...prepared.outboxEvent,
      createdAt: new Date(input.now.getTime()),
    });

    return {
      status: 'updated',
      incident: cloneIncident(updated),
    };
  }
}
