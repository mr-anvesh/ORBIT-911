import { DomainError } from '@orbit/contracts';
import { Prisma, type OutboxEvent } from '@prisma/client';

export interface OutboxEventInput {
  readonly id?: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly payload: Prisma.InputJsonValue;
}

export interface ClaimedOutboxEvent {
  readonly id: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly payload: Prisma.JsonValue;
  readonly attempts: number;
  readonly leaseOwner: string;
  readonly leaseUntil: Date;
  readonly publishedAt: Date | null;
  readonly createdAt: Date;
}

export interface TransactionOptions {
  readonly maxWait?: number;
  readonly timeout?: number;
  readonly isolationLevel?: Prisma.TransactionIsolationLevel;
}

export interface OutboxTransactionClient {
  outboxEvent: {
    create(args: Prisma.OutboxEventCreateArgs): Promise<OutboxEvent>;
  };
}

export interface TransactionalClient<
  TTx extends OutboxTransactionClient = Prisma.TransactionClient,
> {
  $transaction<TResult>(
    fn: (tx: TTx) => Promise<TResult>,
    options?: TransactionOptions
  ): Promise<TResult>;
}

export interface RawQueryClient {
  $queryRaw<TResult = unknown>(query: Prisma.Sql): Promise<TResult>;
}

function assertNonEmptyField(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: `${fieldName} must be a non-empty string`,
    });
  }
  return trimmed;
}

/**
 * Executes domain mutations and outbox inserts inside a single ACID transaction.
 */
export async function withOutboxTransaction<
  TResult,
  TTx extends OutboxTransactionClient = Prisma.TransactionClient,
>(
  prisma: TransactionalClient<TTx>,
  fn: (tx: TTx) => Promise<TResult>,
  options?: TransactionOptions
): Promise<TResult> {
  if (options) {
    return prisma.$transaction(fn, options);
  }
  return prisma.$transaction(fn);
}

/**
 * Inserts an outbox event inside the active transaction so state changes and
 * event publication commit atomically.
 */
export async function insertOutboxEvent(
  tx: OutboxTransactionClient,
  event: OutboxEventInput
): Promise<OutboxEvent> {
  const aggregateType = assertNonEmptyField(event.aggregateType, 'aggregateType');
  const aggregateId = assertNonEmptyField(event.aggregateId, 'aggregateId');
  const eventType = assertNonEmptyField(event.eventType, 'eventType');

  return tx.outboxEvent.create({
    data: {
      ...(event.id !== undefined ? { id: event.id } : {}),
      aggregateType,
      aggregateId,
      eventType,
      payload: event.payload,
    },
  });
}

/**
 * Atomically claims a batch of unpublished outbox events whose lease is unset or
 * expired using `FOR UPDATE SKIP LOCKED`.
 */
export async function claimOutboxBatch(
  prisma: RawQueryClient,
  workerId: string,
  limit: number,
  leaseSeconds: number
): Promise<ClaimedOutboxEvent[]> {
  const normalizedWorkerId = assertNonEmptyField(workerId, 'workerId');

  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'limit must be an integer between 1 and 1000',
    });
  }

  if (!Number.isFinite(leaseSeconds) || leaseSeconds <= 0) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'leaseSeconds must be a positive finite number',
    });
  }

  const query = Prisma.sql`
    WITH candidate_events AS (
      SELECT id
      FROM outbox_events
      WHERE published_at IS NULL
        AND (lease_until IS NULL OR lease_until <= now())
      ORDER BY created_at ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE outbox_events AS target
    SET
      lease_owner = ${normalizedWorkerId},
      lease_until = now() + (${leaseSeconds} * interval '1 second'),
      attempts = target.attempts + 1
    FROM candidate_events
    WHERE target.id = candidate_events.id
    RETURNING
      target.id,
      target.aggregate_type AS "aggregateType",
      target.aggregate_id AS "aggregateId",
      target.event_type AS "eventType",
      target.payload,
      target.attempts,
      target.lease_owner AS "leaseOwner",
      target.lease_until AS "leaseUntil",
      target.published_at AS "publishedAt",
      target.created_at AS "createdAt"
  `;

  const rows = await prisma.$queryRaw<ClaimedOutboxEvent[]>(query);
  return [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}
