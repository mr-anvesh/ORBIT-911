import type { ResponderId } from '@orbit/contracts';
import { Prisma, upsertResponderLocation, type RawExecuteClient } from '@orbit/db';
import {
  collapseLatestFixesByResponder,
  type ParsedLocationFix,
} from '../utils/parse-location-entry.js';

export interface PersistLocationBatchResult {
  readonly latestUpdatedCount: number;
  readonly historyInsertedCount: number;
}

export interface LocationSinkRepository {
  persistBatch(entries: readonly ParsedLocationFix[]): Promise<PersistLocationBatchResult>;
}

export interface LocationSinkPrismaClient {
  $transaction<T>(fn: (tx: RawExecuteClient) => Promise<T>): Promise<T>;
}

/**
 * In-memory location sink repository enforcing monotonic `seq` per responder for latest
 * fixes while appending every valid entry to location history.
 */
export class InMemoryLocationSinkRepository implements LocationSinkRepository {
  private readonly latestByResponder = new Map<ResponderId, ParsedLocationFix>();
  private readonly history: ParsedLocationFix[] = [];

  async persistBatch(entries: readonly ParsedLocationFix[]): Promise<PersistLocationBatchResult> {
    if (entries.length === 0) {
      return { latestUpdatedCount: 0, historyInsertedCount: 0 };
    }

    const latestCandidates = collapseLatestFixesByResponder(entries);
    let latestUpdatedCount = 0;

    for (const candidate of latestCandidates) {
      const existing = this.latestByResponder.get(candidate.responderId);
      if (existing === undefined || candidate.seq > existing.seq) {
        this.latestByResponder.set(candidate.responderId, candidate);
        latestUpdatedCount += 1;
      }
    }

    for (const entry of entries) {
      this.history.push(entry);
    }

    return {
      latestUpdatedCount,
      historyInsertedCount: entries.length,
    };
  }

  getLatestLocation(responderId: ResponderId): ParsedLocationFix | undefined {
    return this.latestByResponder.get(responderId);
  }

  getAllLatestLocations(): ParsedLocationFix[] {
    return Array.from(this.latestByResponder.values());
  }

  getHistory(): ParsedLocationFix[] {
    return [...this.history];
  }
}

/**
 * PostGIS-backed location sink repository that atomically upserts latest responder fixes
 * (guarded by monotonic `seq`) and batch-inserts history rows in one transaction.
 */
export class PrismaLocationSinkRepository implements LocationSinkRepository {
  constructor(private readonly prisma: LocationSinkPrismaClient) {}

  async persistBatch(entries: readonly ParsedLocationFix[]): Promise<PersistLocationBatchResult> {
    if (entries.length === 0) {
      return { latestUpdatedCount: 0, historyInsertedCount: 0 };
    }

    const latestCandidates = collapseLatestFixesByResponder(entries);

    return this.prisma.$transaction(async (tx) => {
      let latestUpdatedCount = 0;

      for (const fix of latestCandidates) {
        const updated = await upsertResponderLocation(tx, {
          responderId: fix.responderId,
          lat: fix.lat,
          lng: fix.lng,
          seq: fix.seq,
          observedAt: fix.observedAt,
          accuracy: fix.accuracy,
          heading: fix.heading,
        });
        if (updated) {
          latestUpdatedCount += 1;
        }
      }

      const valueTuples = entries.map(
        (entry) => Prisma.sql`(
          ${entry.responderId}::uuid,
          ST_SetSRID(ST_MakePoint(${entry.lng}, ${entry.lat}), 4326)::geography,
          ${BigInt(entry.seq)},
          ${entry.accuracy},
          ${entry.heading},
          ${entry.observedAt}
        )`
      );

      const historyInsertedCount = await tx.$executeRaw(Prisma.sql`
        INSERT INTO location_history (
          responder_id,
          position,
          seq,
          accuracy,
          heading,
          observed_at
        )
        VALUES ${Prisma.join(valueTuples)}
      `);

      return {
        latestUpdatedCount,
        historyInsertedCount,
      };
    });
  }
}
