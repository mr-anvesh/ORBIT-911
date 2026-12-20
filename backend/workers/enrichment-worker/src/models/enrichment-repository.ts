import { randomUUID } from 'node:crypto';
import {
  DomainError,
  IncidentEnrichedEventV1Schema,
  type AiClassification,
  type AiSeverity,
  type AiStatus,
  type CallerLocation,
  type Coordinates,
  type IncidentStatus,
  type ServiceType,
} from '@orbit/contracts';
import {
  insertOutboxEvent,
  upsertIncidentPoint,
  withOutboxTransaction,
  type OutboxTransactionClient,
  type Prisma,
  type RawExecuteClient,
  type TransactionalClient,
} from '@orbit/db';
import type { z } from 'zod';

export type IncidentEnrichedEventV1 = z.infer<typeof IncidentEnrichedEventV1Schema>;

export interface EnrichmentUpdateInput {
  readonly incidentId: string;
  readonly jurisdictionId: string;
  readonly correlationId: string;
  readonly aiStatus: AiStatus;
  readonly aiClassification: AiClassification | null;
  readonly aiSeverity: AiSeverity | null;
  readonly aiSummary: string | null;
  readonly aiRecommendedDispatch: readonly ServiceType[];
  readonly aiNotes: string | null;
  readonly callerLocation: CallerLocation | null;
  readonly occurredAt?: string;
  readonly eventId?: string;
}

export interface EnrichmentUpdateResult {
  readonly updated: boolean;
  readonly incidentStatus: string;
  readonly outboxEventId: string | null;
  readonly event: IncidentEnrichedEventV1 | null;
}

export interface EnrichmentRepository {
  updateIncidentEnrichmentAtomic(input: EnrichmentUpdateInput): Promise<EnrichmentUpdateResult>;
}

/**
 * Builds and validates an `incident.enriched` v1 domain event for the outbox table.
 */
export function buildIncidentEnrichedEvent(input: EnrichmentUpdateInput): IncidentEnrichedEventV1 {
  const payload = {
    eventId: input.eventId ?? randomUUID(),
    schemaVersion: 1 as const,
    occurredAt: input.occurredAt ?? new Date().toISOString(),
    correlationId: input.correlationId,
    jurisdictionId: input.jurisdictionId,
    eventType: 'incident.enriched' as const,
    payload: {
      incidentId: input.incidentId,
      aiStatus: input.aiStatus,
      aiClassification: input.aiClassification,
      aiSeverity: input.aiSeverity,
      aiSummary: input.aiSummary,
      aiRecommendedDispatch: [...input.aiRecommendedDispatch],
      callerLocation: input.callerLocation,
    },
  };

  return IncidentEnrichedEventV1Schema.parse(payload);
}

const ENRICHABLE_INCIDENT_STATUSES: readonly IncidentStatus[] = ['new', 'ai_analyzed'];

function isEnrichableStatus(status: string): boolean {
  return ENRICHABLE_INCIDENT_STATUSES.includes(status as IncidentStatus);
}

function shouldSkipEnrichment(
  existingStatus: string,
  existingAiStatus: string,
  incomingAiStatus: AiStatus
): boolean {
  if (!isEnrichableStatus(existingStatus)) {
    return true;
  }
  if (existingAiStatus === 'completed') {
    return true;
  }
  return existingAiStatus === 'manual_review_required' && incomingAiStatus !== 'completed';
}

function resolveNextIncidentStatus(existingStatus: string, incomingAiStatus: AiStatus): string {
  if (existingStatus === 'new' && incomingAiStatus === 'completed') {
    return 'ai_analyzed' satisfies IncidentStatus;
  }
  return existingStatus;
}

export interface InMemoryIncidentRecord {
  readonly id: string;
  readonly jurisdictionId: string;
  readonly status: string;
  readonly version: number;
  readonly aiStatus: string;
  readonly aiClassification: AiClassification | null;
  readonly aiSeverity: AiSeverity | null;
  readonly aiSummary: string | null;
  readonly aiRecommendedDispatch: readonly ServiceType[];
  readonly aiNotes: string | null;
  readonly callerLocation: CallerLocation | null;
  readonly callerPoint: Coordinates | null;
}

export interface InMemoryOutboxRecord {
  readonly id: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly payload: IncidentEnrichedEventV1;
}

/**
 * In-memory `EnrichmentRepository` for unit tests and local harnesses.
 */
export class InMemoryEnrichmentRepository implements EnrichmentRepository {
  private readonly incidents = new Map<string, InMemoryIncidentRecord>();
  private readonly outbox: InMemoryOutboxRecord[] = [];

  public seedIncident(
    incident: Pick<InMemoryIncidentRecord, 'id' | 'jurisdictionId'> &
      Partial<Omit<InMemoryIncidentRecord, 'id' | 'jurisdictionId'>>
  ): void {
    this.incidents.set(incident.id, {
      id: incident.id,
      jurisdictionId: incident.jurisdictionId,
      status: incident.status ?? 'new',
      version: incident.version ?? 1,
      aiStatus: incident.aiStatus ?? 'pending',
      aiClassification: incident.aiClassification ?? null,
      aiSeverity: incident.aiSeverity ?? null,
      aiSummary: incident.aiSummary ?? null,
      aiRecommendedDispatch: incident.aiRecommendedDispatch ?? [],
      aiNotes: incident.aiNotes ?? null,
      callerLocation: incident.callerLocation ?? null,
      callerPoint: incident.callerPoint ?? null,
    });
  }

  public getIncident(incidentId: string): InMemoryIncidentRecord | undefined {
    return this.incidents.get(incidentId);
  }

  public getOutboxEvents(): readonly InMemoryOutboxRecord[] {
    return [...this.outbox];
  }

  public async updateIncidentEnrichmentAtomic(
    input: EnrichmentUpdateInput
  ): Promise<EnrichmentUpdateResult> {
    const existing = this.incidents.get(input.incidentId);
    if (existing === undefined) {
      throw new DomainError({
        code: 'NOT_FOUND',
        message: `Incident "${input.incidentId}" not found`,
      });
    }

    if (shouldSkipEnrichment(existing.status, existing.aiStatus, input.aiStatus)) {
      return {
        updated: false,
        incidentStatus: existing.status,
        outboxEventId: null,
        event: null,
      };
    }

    const event = buildIncidentEnrichedEvent({
      ...input,
      jurisdictionId: existing.jurisdictionId,
    });

    const nextStatus = resolveNextIncidentStatus(existing.status, input.aiStatus);
    const nextCallerLocation = input.callerLocation ?? existing.callerLocation;
    const nextCallerPoint: Coordinates | null =
      input.callerLocation !== null
        ? { lat: input.callerLocation.lat, lng: input.callerLocation.lng }
        : existing.callerPoint;

    this.incidents.set(existing.id, {
      ...existing,
      status: nextStatus,
      version: existing.version + 1,
      aiStatus: input.aiStatus,
      aiClassification: input.aiClassification,
      aiSeverity: input.aiSeverity,
      aiSummary: input.aiSummary,
      aiRecommendedDispatch: [...input.aiRecommendedDispatch],
      aiNotes: input.aiNotes,
      callerLocation: nextCallerLocation,
      callerPoint: nextCallerPoint,
    });

    this.outbox.push({
      id: event.eventId,
      aggregateType: 'incident',
      aggregateId: existing.id,
      eventType: event.eventType,
      payload: event,
    });

    return {
      updated: true,
      incidentStatus: nextStatus,
      outboxEventId: event.eventId,
      event,
    };
  }
}

export interface EnrichmentIncidentSnapshot {
  readonly id: string;
  readonly jurisdictionId: string;
  readonly status: string;
  readonly aiStatus: string;
  readonly version: number;
}

export interface EnrichmentTransactionClient extends OutboxTransactionClient, RawExecuteClient {
  incident: {
    findUnique(args: {
      where: { id: string };
      select: { id: true; jurisdictionId: true; status: true; aiStatus: true; version: true };
    }): Promise<EnrichmentIncidentSnapshot | null>;
    updateMany(args: Prisma.IncidentUpdateManyArgs): Promise<Prisma.BatchPayload>;
  };
}

/**
 * Prisma/PostgreSQL `EnrichmentRepository` that updates incident triage fields,
 * writes PostGIS `caller_point` when coordinates exist, and inserts the
 * `incident.enriched` outbox event within a single ACID transaction.
 */
export class PrismaEnrichmentRepository implements EnrichmentRepository {
  private readonly prisma: TransactionalClient<EnrichmentTransactionClient>;

  public constructor(prisma: TransactionalClient<EnrichmentTransactionClient>) {
    this.prisma = prisma;
  }

  public async updateIncidentEnrichmentAtomic(
    input: EnrichmentUpdateInput
  ): Promise<EnrichmentUpdateResult> {
    return withOutboxTransaction(this.prisma, async (tx) => {
      const existing = await tx.incident.findUnique({
        where: { id: input.incidentId },
        select: { id: true, jurisdictionId: true, status: true, aiStatus: true, version: true },
      });

      if (existing === null) {
        throw new DomainError({
          code: 'NOT_FOUND',
          message: `Incident "${input.incidentId}" not found`,
        });
      }

      if (shouldSkipEnrichment(existing.status, existing.aiStatus, input.aiStatus)) {
        return {
          updated: false,
          incidentStatus: existing.status,
          outboxEventId: null,
          event: null,
        };
      }

      const nextStatus = resolveNextIncidentStatus(existing.status, input.aiStatus);

      const updateResult = await tx.incident.updateMany({
        where: {
          id: existing.id,
          status: { in: ['new', 'ai_analyzed'] },
          version: existing.version,
        },
        data: {
          status: nextStatus,
          aiStatus: input.aiStatus,
          aiClassification: input.aiClassification,
          aiSeverity: input.aiSeverity,
          aiSummary: input.aiSummary,
          aiRecommendedDispatch: [...input.aiRecommendedDispatch],
          aiNotes: input.aiNotes,
          version: { increment: 1 },
          ...(input.callerLocation !== null
            ? {
                callerLocation: {
                  ...input.callerLocation,
                } satisfies Prisma.InputJsonObject,
              }
            : {}),
        },
      });

      if (updateResult.count === 0) {
        return {
          updated: false,
          incidentStatus: existing.status,
          outboxEventId: null,
          event: null,
        };
      }

      const event = buildIncidentEnrichedEvent({
        ...input,
        jurisdictionId: existing.jurisdictionId,
      });

      if (input.callerLocation !== null) {
        await upsertIncidentPoint(tx, {
          incidentId: existing.id,
          lat: input.callerLocation.lat,
          lng: input.callerLocation.lng,
        });
      }

      const outboxPayload: Prisma.InputJsonValue = {
        ...event,
        payload: {
          ...event.payload,
          aiRecommendedDispatch: [...event.payload.aiRecommendedDispatch],
          callerLocation:
            event.payload.callerLocation !== null ? { ...event.payload.callerLocation } : null,
        },
      };

      const outboxRow = await insertOutboxEvent(tx, {
        id: event.eventId,
        aggregateType: 'incident',
        aggregateId: existing.id,
        eventType: event.eventType,
        payload: outboxPayload,
      });

      return {
        updated: true,
        incidentStatus: nextStatus,
        outboxEventId: outboxRow.id,
        event,
      };
    });
  }
}
