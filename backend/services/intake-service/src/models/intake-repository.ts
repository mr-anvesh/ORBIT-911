import type { z } from 'zod';
import {
  CallerLocationSchema,
  DomainError,
  IncidentStatusSchema,
  parseCorrelationId,
  parseIncidentId,
  parseJurisdictionId,
  type CallerLocation,
  type CorrelationId,
  type IncidentCreatedEventV1Schema,
  type IncidentId,
  type IncidentStatus,
  type JurisdictionId,
} from '@orbit/contracts';

export type IncidentCreatedEventV1 = z.infer<typeof IncidentCreatedEventV1Schema>;
import {
  insertOutboxEvent,
  upsertIncidentPoint,
  withOutboxTransaction,
  type Incident as PrismaIncident,
  type OutboxTransactionClient,
  type Prisma,
  type RawExecuteClient,
  type WebhookEvent as PrismaWebhookEvent,
} from '@orbit/db';

export type JsonObject = Readonly<Record<string, unknown>>;

export interface WebhookEventInput {
  readonly id: string;
  readonly provider: string;
  readonly providerEventId: string;
  readonly providerCallId: string | null;
  readonly eventType: string;
  readonly payload: JsonObject;
  readonly receivedAt: Date;
}

export type WebhookEventRecord = WebhookEventInput;

export interface NewIncidentInput {
  readonly id: IncidentId;
  readonly jurisdictionId: JurisdictionId;
  readonly callId: string | null;
  readonly correlationId: CorrelationId;
  readonly callerPhone: string | null;
  readonly callerLocation: CallerLocation | null;
  readonly transcript: string;
  readonly status: 'new';
  readonly aiStatus: 'pending';
  readonly createdAt: Date;
}

export interface IncidentRecord {
  readonly id: IncidentId;
  readonly jurisdictionId: JurisdictionId;
  readonly callId: string | null;
  readonly correlationId: CorrelationId | null;
  readonly callerPhone: string | null;
  readonly callerLocation: CallerLocation | null;
  readonly transcript: string | null;
  readonly status: IncidentStatus;
  readonly aiStatus: string;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreateIncidentFromWebhookInput {
  readonly webhookEvent: WebhookEventInput;
  readonly incident: NewIncidentInput;
  readonly outboxEvent: IncidentCreatedEventV1;
}

export interface CreateIncidentFromWebhookResult {
  readonly deduplicated: boolean;
  readonly incidentId: IncidentId;
  readonly jurisdictionId: JurisdictionId;
  readonly correlationId: CorrelationId;
  readonly status: IncidentStatus;
}

export interface IntakeRepository {
  findWebhookEvent(provider: string, providerEventId: string): Promise<WebhookEventRecord | null>;
  createIncidentFromWebhookAtomic(
    input: CreateIncidentFromWebhookInput
  ): Promise<CreateIncidentFromWebhookResult>;
  getIncidentByCorrelationId(correlationId: CorrelationId): Promise<IncidentRecord | null>;
}

export interface IntakePrismaTx extends OutboxTransactionClient, RawExecuteClient {
  readonly webhookEvent: {
    findUnique(args: Prisma.WebhookEventFindUniqueArgs): Promise<PrismaWebhookEvent | null>;
    create(args: Prisma.WebhookEventCreateArgs): Promise<PrismaWebhookEvent>;
  };
  readonly incident: {
    findUnique(args: Prisma.IncidentFindUniqueArgs): Promise<PrismaIncident | null>;
    findFirst(args: Prisma.IncidentFindFirstArgs): Promise<PrismaIncident | null>;
    create(args: Prisma.IncidentCreateArgs): Promise<PrismaIncident>;
  };
}

export interface IntakePrismaClient {
  readonly webhookEvent: {
    findUnique(args: Prisma.WebhookEventFindUniqueArgs): Promise<PrismaWebhookEvent | null>;
  };
  readonly incident: {
    findUnique(args: Prisma.IncidentFindUniqueArgs): Promise<PrismaIncident | null>;
    findFirst(args: Prisma.IncidentFindFirstArgs): Promise<PrismaIncident | null>;
  };
  $transaction<TResult>(fn: (tx: IntakePrismaTx) => Promise<TResult>): Promise<TResult>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: unknown }).code === 'P2002'
  );
}

function toJsonObject(value: Prisma.JsonValue): JsonObject {
  return isPlainRecord(value) ? value : {};
}

function extractCorrelationIdFromPayload(payload: unknown): string | undefined {
  if (!isPlainRecord(payload)) {
    return undefined;
  }
  const value = payload['correlationId'];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function enrichWebhookPayload(payload: JsonObject, correlationId: CorrelationId): JsonObject {
  if (extractCorrelationIdFromPayload(payload) !== undefined) {
    return payload;
  }
  return { ...payload, correlationId };
}

function mapWebhookEventRow(row: PrismaWebhookEvent): WebhookEventRecord {
  return {
    id: row.id,
    provider: row.provider,
    providerEventId: row.providerEventId,
    providerCallId: row.providerCallId,
    eventType: row.eventType,
    payload: toJsonObject(row.payload),
    receivedAt: row.receivedAt,
  };
}

function mapIncidentRow(row: PrismaIncident): IncidentRecord {
  const parsedStatus = IncidentStatusSchema.safeParse(row.status);
  if (!parsedStatus.success) {
    throw new DomainError({
      code: 'INTERNAL_ERROR',
      message: `Invalid persisted incident status '${row.status}' for incident ${row.id}`,
    });
  }

  let callerLocation: CallerLocation | null = null;
  if (row.callerLocation !== null) {
    const parsedLocation = CallerLocationSchema.safeParse(row.callerLocation);
    if (!parsedLocation.success) {
      throw new DomainError({
        code: 'INTERNAL_ERROR',
        message: `Invalid persisted callerLocation for incident ${row.id}`,
      });
    }
    callerLocation = parsedLocation.data;
  }

  return {
    id: parseIncidentId(row.id),
    jurisdictionId: parseJurisdictionId(row.jurisdictionId),
    callId: row.callId,
    correlationId: row.correlationId !== null ? parseCorrelationId(row.correlationId) : null,
    callerPhone: row.callerPhone,
    callerLocation,
    transcript: row.transcript,
    status: parsedStatus.data,
    aiStatus: row.aiStatus,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toInputJsonObject(value: JsonObject): Prisma.InputJsonObject {
  return value as Prisma.InputJsonObject;
}

/**
 * PostgreSQL-backed `IntakeRepository` using `@orbit/db` transactions, outbox inserts,
 * and PostGIS `caller_point` updates for atomic, idempotent webhook ingestion.
 */
export class PrismaIntakeRepository implements IntakeRepository {
  private readonly primary: IntakePrismaClient;

  public constructor(client: IntakePrismaClient) {
    this.primary = client;
  }

  public async findWebhookEvent(
    provider: string,
    providerEventId: string
  ): Promise<WebhookEventRecord | null> {
    const row = await this.primary.webhookEvent.findUnique({
      where: {
        provider_providerEventId: { provider, providerEventId },
      },
    });
    return row !== null ? mapWebhookEventRow(row) : null;
  }

  public async getIncidentByCorrelationId(
    correlationId: CorrelationId
  ): Promise<IncidentRecord | null> {
    const row = await this.primary.incident.findUnique({
      where: { correlationId },
    });
    return row !== null ? mapIncidentRow(row) : null;
  }

  private async resolveExistingIncidentForWebhook(
    client: { readonly incident: Pick<IntakePrismaTx['incident'], 'findUnique' | 'findFirst'> },
    existingWebhook: PrismaWebhookEvent,
    fallbackCorrelationId: CorrelationId
  ): Promise<IncidentRecord | null> {
    const payloadCorrelationId = extractCorrelationIdFromPayload(existingWebhook.payload);
    const candidateCorrelationId = payloadCorrelationId ?? fallbackCorrelationId;

    const byCorrelation = await client.incident.findUnique({
      where: { correlationId: candidateCorrelationId },
    });
    if (byCorrelation !== null) {
      return mapIncidentRow(byCorrelation);
    }

    if (existingWebhook.providerCallId !== null) {
      const byCallId = await client.incident.findFirst({
        where: { callId: existingWebhook.providerCallId },
      });
      if (byCallId !== null) {
        return mapIncidentRow(byCallId);
      }
    }

    return null;
  }

  public async createIncidentFromWebhookAtomic(
    input: CreateIncidentFromWebhookInput
  ): Promise<CreateIncidentFromWebhookResult> {
    const webhookPayload = enrichWebhookPayload(
      input.webhookEvent.payload,
      input.incident.correlationId
    );

    try {
      return await withOutboxTransaction(this.primary, async (tx) => {
        const existingWebhook = await tx.webhookEvent.findUnique({
          where: {
            provider_providerEventId: {
              provider: input.webhookEvent.provider,
              providerEventId: input.webhookEvent.providerEventId,
            },
          },
        });

        if (existingWebhook !== null) {
          const existingIncident = await this.resolveExistingIncidentForWebhook(
            tx,
            existingWebhook,
            input.incident.correlationId
          );
          if (existingIncident === null) {
            throw new DomainError({
              code: 'CONFLICT',
              message: `Webhook event '${input.webhookEvent.provider}:${input.webhookEvent.providerEventId}' already exists without a linked incident`,
            });
          }
          return {
            deduplicated: true,
            incidentId: existingIncident.id,
            jurisdictionId: existingIncident.jurisdictionId,
            correlationId: existingIncident.correlationId ?? input.incident.correlationId,
            status: existingIncident.status,
          };
        }

        const existingIncident = await tx.incident.findUnique({
          where: { correlationId: input.incident.correlationId },
        });

        if (existingIncident !== null) {
          const mapped = mapIncidentRow(existingIncident);
          await tx.webhookEvent.create({
            data: {
              id: input.webhookEvent.id,
              provider: input.webhookEvent.provider,
              providerEventId: input.webhookEvent.providerEventId,
              providerCallId: input.webhookEvent.providerCallId,
              eventType: input.webhookEvent.eventType,
              payload: toInputJsonObject(
                enrichWebhookPayload(
                  webhookPayload,
                  mapped.correlationId ?? input.incident.correlationId
                )
              ),
              receivedAt: input.webhookEvent.receivedAt,
            },
          });

          return {
            deduplicated: true,
            incidentId: mapped.id,
            jurisdictionId: mapped.jurisdictionId,
            correlationId: mapped.correlationId ?? input.incident.correlationId,
            status: mapped.status,
          };
        }

        await tx.webhookEvent.create({
          data: {
            id: input.webhookEvent.id,
            provider: input.webhookEvent.provider,
            providerEventId: input.webhookEvent.providerEventId,
            providerCallId: input.webhookEvent.providerCallId,
            eventType: input.webhookEvent.eventType,
            payload: toInputJsonObject(webhookPayload),
            receivedAt: input.webhookEvent.receivedAt,
          },
        });

        const createdIncident = await tx.incident.create({
          data: {
            id: input.incident.id,
            jurisdictionId: input.incident.jurisdictionId,
            callId: input.incident.callId,
            correlationId: input.incident.correlationId,
            callerPhone: input.incident.callerPhone,
            ...(input.incident.callerLocation !== null
              ? { callerLocation: toInputJsonObject(input.incident.callerLocation) }
              : {}),
            transcript: input.incident.transcript,
            status: input.incident.status,
            aiStatus: input.incident.aiStatus,
            createdAt: input.incident.createdAt,
          },
        });

        if (input.incident.callerLocation !== null) {
          await upsertIncidentPoint(tx, {
            incidentId: createdIncident.id,
            lat: input.incident.callerLocation.lat,
            lng: input.incident.callerLocation.lng,
          });
        }

        await insertOutboxEvent(tx, {
          id: input.outboxEvent.eventId,
          aggregateType: 'incident',
          aggregateId: createdIncident.id,
          eventType: input.outboxEvent.eventType,
          payload: input.outboxEvent as unknown as Prisma.InputJsonValue,
        });

        const mappedCreated = mapIncidentRow(createdIncident);
        return {
          deduplicated: false,
          incidentId: mappedCreated.id,
          jurisdictionId: mappedCreated.jurisdictionId,
          correlationId: mappedCreated.correlationId ?? input.incident.correlationId,
          status: mappedCreated.status,
        };
      });
    } catch (error) {
      if (!isUniqueConstraintError(error)) {
        throw error;
      }

      // A concurrent request won the unique key insert; re-read outside the aborted tx.
      const racedWebhook = await this.primary.webhookEvent.findUnique({
        where: {
          provider_providerEventId: {
            provider: input.webhookEvent.provider,
            providerEventId: input.webhookEvent.providerEventId,
          },
        },
      });
      if (racedWebhook !== null) {
        const linked = await this.resolveExistingIncidentForWebhook(
          this.primary,
          racedWebhook,
          input.incident.correlationId
        );
        if (linked !== null) {
          return {
            deduplicated: true,
            incidentId: linked.id,
            jurisdictionId: linked.jurisdictionId,
            correlationId: linked.correlationId ?? input.incident.correlationId,
            status: linked.status,
          };
        }
      }

      const racedIncident = await this.primary.incident.findUnique({
        where: { correlationId: input.incident.correlationId },
      });
      if (racedIncident !== null) {
        const mapped = mapIncidentRow(racedIncident);
        return {
          deduplicated: true,
          incidentId: mapped.id,
          jurisdictionId: mapped.jurisdictionId,
          correlationId: mapped.correlationId ?? input.incident.correlationId,
          status: mapped.status,
        };
      }

      throw error;
    }
  }
}

export interface InMemoryOutboxRecord {
  readonly id: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly payload: IncidentCreatedEventV1;
  readonly createdAt: Date;
}

function makeWebhookKey(provider: string, providerEventId: string): string {
  return `${provider}\0${providerEventId}`;
}

/**
 * In-memory `IntakeRepository` matching `PrismaIntakeRepository` deduplication and
 * idempotency semantics for deterministic unit and in-process gRPC tests.
 */
export class InMemoryIntakeRepository implements IntakeRepository {
  private readonly webhookEventsByKey = new Map<string, WebhookEventRecord>();
  private readonly incidentsById = new Map<IncidentId, IncidentRecord>();
  private readonly incidentIdByCorrelationId = new Map<CorrelationId, IncidentId>();
  private readonly incidentIdByCallId = new Map<string, IncidentId>();
  private readonly outboxEvents: InMemoryOutboxRecord[] = [];

  public getWebhookEvents(): readonly WebhookEventRecord[] {
    return Array.from(this.webhookEventsByKey.values());
  }

  public getIncidents(): readonly IncidentRecord[] {
    return Array.from(this.incidentsById.values());
  }

  public getOutboxEvents(): readonly InMemoryOutboxRecord[] {
    return [...this.outboxEvents];
  }

  public async findWebhookEvent(
    provider: string,
    providerEventId: string
  ): Promise<WebhookEventRecord | null> {
    return this.webhookEventsByKey.get(makeWebhookKey(provider, providerEventId)) ?? null;
  }

  public async getIncidentByCorrelationId(
    correlationId: CorrelationId
  ): Promise<IncidentRecord | null> {
    const incidentId = this.incidentIdByCorrelationId.get(correlationId);
    if (incidentId === undefined) {
      return null;
    }
    return this.incidentsById.get(incidentId) ?? null;
  }

  public async createIncidentFromWebhookAtomic(
    input: CreateIncidentFromWebhookInput
  ): Promise<CreateIncidentFromWebhookResult> {
    const webhookKey = makeWebhookKey(
      input.webhookEvent.provider,
      input.webhookEvent.providerEventId
    );
    const existingWebhook = this.webhookEventsByKey.get(webhookKey);

    if (existingWebhook !== undefined) {
      const payloadCorrelationId = extractCorrelationIdFromPayload(existingWebhook.payload);
      const byCorrelation =
        payloadCorrelationId !== undefined
          ? this.incidentIdByCorrelationId.get(payloadCorrelationId as CorrelationId)
          : this.incidentIdByCorrelationId.get(input.incident.correlationId);
      const byCallId =
        existingWebhook.providerCallId !== null
          ? this.incidentIdByCallId.get(existingWebhook.providerCallId)
          : undefined;
      const existingId = byCorrelation ?? byCallId;
      const existingIncident =
        existingId !== undefined ? this.incidentsById.get(existingId) : undefined;

      if (existingIncident === undefined) {
        throw new DomainError({
          code: 'CONFLICT',
          message: `Webhook event '${input.webhookEvent.provider}:${input.webhookEvent.providerEventId}' already exists without a linked incident`,
        });
      }

      return {
        deduplicated: true,
        incidentId: existingIncident.id,
        jurisdictionId: existingIncident.jurisdictionId,
        correlationId: existingIncident.correlationId ?? input.incident.correlationId,
        status: existingIncident.status,
      };
    }

    const existingIncidentId = this.incidentIdByCorrelationId.get(input.incident.correlationId);
    if (existingIncidentId !== undefined) {
      const existingIncident = this.incidentsById.get(existingIncidentId);
      if (existingIncident !== undefined) {
        this.webhookEventsByKey.set(webhookKey, {
          ...input.webhookEvent,
          payload: enrichWebhookPayload(
            input.webhookEvent.payload,
            existingIncident.correlationId ?? input.incident.correlationId
          ),
        });

        return {
          deduplicated: true,
          incidentId: existingIncident.id,
          jurisdictionId: existingIncident.jurisdictionId,
          correlationId: existingIncident.correlationId ?? input.incident.correlationId,
          status: existingIncident.status,
        };
      }
    }

    const webhookRecord: WebhookEventRecord = {
      ...input.webhookEvent,
      payload: enrichWebhookPayload(input.webhookEvent.payload, input.incident.correlationId),
    };
    const incidentRecord: IncidentRecord = {
      id: input.incident.id,
      jurisdictionId: input.incident.jurisdictionId,
      callId: input.incident.callId,
      correlationId: input.incident.correlationId,
      callerPhone: input.incident.callerPhone,
      callerLocation: input.incident.callerLocation,
      transcript: input.incident.transcript,
      status: input.incident.status,
      aiStatus: input.incident.aiStatus,
      version: 1,
      createdAt: input.incident.createdAt,
      updatedAt: input.incident.createdAt,
    };

    this.webhookEventsByKey.set(webhookKey, webhookRecord);
    this.incidentsById.set(incidentRecord.id, incidentRecord);
    this.incidentIdByCorrelationId.set(input.incident.correlationId, incidentRecord.id);
    if (incidentRecord.callId !== null) {
      this.incidentIdByCallId.set(incidentRecord.callId, incidentRecord.id);
    }
    this.outboxEvents.push({
      id: input.outboxEvent.eventId,
      aggregateType: 'incident',
      aggregateId: incidentRecord.id,
      eventType: input.outboxEvent.eventType,
      payload: input.outboxEvent,
      createdAt: input.incident.createdAt,
    });

    return {
      deduplicated: false,
      incidentId: incidentRecord.id,
      jurisdictionId: incidentRecord.jurisdictionId,
      correlationId: input.incident.correlationId,
      status: incidentRecord.status,
    };
  }
}
