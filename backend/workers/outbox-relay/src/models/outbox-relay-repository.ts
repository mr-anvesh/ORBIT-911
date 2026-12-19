import {
  claimOutboxBatch,
  type ClaimedOutboxEvent,
  type Prisma,
  type RawQueryClient,
} from '@orbit/db';

export interface OutboxRelayRepository {
  claimBatch(workerId: string, limit: number, leaseSeconds: number): Promise<ClaimedOutboxEvent[]>;
  markPublished(ids: readonly string[], workerId: string, publishedAt?: Date): Promise<number>;
  releaseLease(ids: readonly string[], workerId: string): Promise<number>;
  moveToDeadLetter(
    ids: readonly string[],
    workerId: string,
    reason: string,
    deadLetteredAt?: Date
  ): Promise<number>;
}

export interface OutboxEventUpdateManyClient {
  updateMany(args: Prisma.OutboxEventUpdateManyArgs): Promise<{ count: number }>;
}

export interface OutboxRelayPrismaClient extends RawQueryClient {
  readonly outboxEvent: OutboxEventUpdateManyClient;
}

/**
 * PostgreSQL-backed outbox relay repository using `FOR UPDATE SKIP LOCKED` via `@orbit/db`.
 */
export class PrismaOutboxRelayRepository implements OutboxRelayRepository {
  private readonly prisma: OutboxRelayPrismaClient;

  public constructor(prisma: OutboxRelayPrismaClient) {
    this.prisma = prisma;
  }

  public async claimBatch(
    workerId: string,
    limit: number,
    leaseSeconds: number
  ): Promise<ClaimedOutboxEvent[]> {
    return claimOutboxBatch(this.prisma, workerId, limit, leaseSeconds);
  }

  public async markPublished(
    ids: readonly string[],
    workerId: string,
    publishedAt: Date = new Date()
  ): Promise<number> {
    if (ids.length === 0) {
      return 0;
    }

    const result = await this.prisma.outboxEvent.updateMany({
      where: {
        id: { in: [...ids] },
        publishedAt: null,
        leaseOwner: workerId,
      },
      data: {
        publishedAt,
        leaseOwner: null,
        leaseUntil: null,
      },
    });

    return result.count;
  }

  public async releaseLease(ids: readonly string[], workerId: string): Promise<number> {
    if (ids.length === 0) {
      return 0;
    }

    const result = await this.prisma.outboxEvent.updateMany({
      where: {
        id: { in: [...ids] },
        publishedAt: null,
        leaseOwner: workerId,
      },
      data: {
        leaseOwner: null,
        leaseUntil: null,
      },
    });

    return result.count;
  }

  public async moveToDeadLetter(
    ids: readonly string[],
    workerId: string,
    _reason: string,
    deadLetteredAt: Date = new Date()
  ): Promise<number> {
    if (ids.length === 0) {
      return 0;
    }

    const result = await this.prisma.outboxEvent.updateMany({
      where: {
        id: { in: [...ids] },
        publishedAt: null,
        leaseOwner: workerId,
      },
      data: {
        publishedAt: deadLetteredAt,
        leaseOwner: null,
        leaseUntil: null,
      },
    });

    return result.count;
  }
}

export interface InMemoryOutboxEventSeed {
  readonly id: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly payload: Prisma.JsonValue;
  readonly attempts?: number;
  readonly leaseOwner?: string | null;
  readonly leaseUntil?: Date | null;
  readonly publishedAt?: Date | null;
  readonly createdAt?: Date;
}

export interface DeadLetterRecord {
  readonly id: string;
  readonly reason: string;
  readonly deadLetteredAt: Date;
}

interface MutableOutboxRecord {
  readonly id: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly payload: Prisma.JsonValue;
  attempts: number;
  leaseOwner: string | null;
  leaseUntil: Date | null;
  publishedAt: Date | null;
  readonly createdAt: Date;
}

/**
 * In-memory outbox repository matching `claimOutboxBatch` lease semantics for unit tests.
 */
export class InMemoryOutboxRelayRepository implements OutboxRelayRepository {
  private readonly records = new Map<string, MutableOutboxRecord>();
  private readonly deadLetterRecords: DeadLetterRecord[] = [];
  private readonly now: () => Date;

  public constructor(
    initialEvents: readonly InMemoryOutboxEventSeed[] = [],
    options?: { readonly now?: () => Date }
  ) {
    this.now = options?.now ?? (() => new Date());
    for (const seed of initialEvents) {
      this.insert(seed);
    }
  }

  public insert(seed: InMemoryOutboxEventSeed): void {
    this.records.set(seed.id, {
      id: seed.id,
      aggregateType: seed.aggregateType,
      aggregateId: seed.aggregateId,
      eventType: seed.eventType,
      payload: seed.payload,
      attempts: seed.attempts ?? 0,
      leaseOwner: seed.leaseOwner ?? null,
      leaseUntil: seed.leaseUntil ?? null,
      publishedAt: seed.publishedAt ?? null,
      createdAt: seed.createdAt ?? this.now(),
    });
  }

  public getRecord(id: string): Readonly<MutableOutboxRecord> | undefined {
    const record = this.records.get(id);
    return record ? { ...record } : undefined;
  }

  public getAllRecords(): ReadonlyArray<Readonly<MutableOutboxRecord>> {
    return Array.from(this.records.values(), (record) => ({ ...record }));
  }

  public getDeadLetters(): readonly DeadLetterRecord[] {
    return [...this.deadLetterRecords];
  }

  public async claimBatch(
    workerId: string,
    limit: number,
    leaseSeconds: number
  ): Promise<ClaimedOutboxEvent[]> {
    const now = this.now();
    const leaseUntil = new Date(now.getTime() + leaseSeconds * 1000);

    const candidates = Array.from(this.records.values())
      .filter(
        (record) =>
          record.publishedAt === null &&
          (record.leaseUntil === null || record.leaseUntil.getTime() <= now.getTime())
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit);

    return candidates.map((record) => {
      record.leaseOwner = workerId;
      record.leaseUntil = leaseUntil;
      record.attempts += 1;
      return {
        id: record.id,
        aggregateType: record.aggregateType,
        aggregateId: record.aggregateId,
        eventType: record.eventType,
        payload: record.payload,
        attempts: record.attempts,
        leaseOwner: workerId,
        leaseUntil,
        publishedAt: null,
        createdAt: record.createdAt,
      };
    });
  }

  public async markPublished(
    ids: readonly string[],
    workerId: string,
    publishedAt: Date = this.now()
  ): Promise<number> {
    let count = 0;
    for (const id of ids) {
      const record = this.records.get(id);
      if (record && record.publishedAt === null && record.leaseOwner === workerId) {
        record.publishedAt = publishedAt;
        record.leaseOwner = null;
        record.leaseUntil = null;
        count += 1;
      }
    }
    return count;
  }

  public async releaseLease(ids: readonly string[], workerId: string): Promise<number> {
    let count = 0;
    for (const id of ids) {
      const record = this.records.get(id);
      if (record && record.publishedAt === null && record.leaseOwner === workerId) {
        record.leaseOwner = null;
        record.leaseUntil = null;
        count += 1;
      }
    }
    return count;
  }

  public async moveToDeadLetter(
    ids: readonly string[],
    workerId: string,
    reason: string,
    deadLetteredAt: Date = this.now()
  ): Promise<number> {
    let count = 0;
    for (const id of ids) {
      const record = this.records.get(id);
      if (record && record.publishedAt === null && record.leaseOwner === workerId) {
        record.publishedAt = deadLetteredAt;
        record.leaseOwner = null;
        record.leaseUntil = null;
        this.deadLetterRecords.push({ id, reason, deadLetteredAt });
        count += 1;
      }
    }
    return count;
  }
}
