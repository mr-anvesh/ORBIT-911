import type { Logger } from '@orbit/observability';
import type { LocationStreamConsumer } from '../consumers/stream-consumer.js';
import type { LocationSinkRepository } from '../models/location-sink-repository.js';
import { parseLocationStreamEntry, type ParsedLocationFix } from '../utils/parse-location-entry.js';

export interface LocationSinkBatchResult {
  readonly readCount: number;
  readonly validCount: number;
  readonly malformedCount: number;
  readonly latestUpdatedCount: number;
  readonly historyInsertedCount: number;
  readonly ackedCount: number;
}

export interface LocationSinkServiceOptions {
  readonly consumer: LocationStreamConsumer;
  readonly repository: LocationSinkRepository;
  readonly logger: Logger;
  readonly batchSize: number;
  readonly pollBlockMs: number;
}

/**
 * Drains bounded batches from the location ingestion stream, filters malformed entries,
 * persists valid fixes transactionally to PostGIS, and ACKs only after durable commit.
 */
export class LocationSinkService {
  private readonly consumer: LocationStreamConsumer;
  private readonly repository: LocationSinkRepository;
  private readonly logger: Logger;
  private readonly batchSize: number;
  private readonly pollBlockMs: number;

  constructor(options: LocationSinkServiceOptions) {
    this.consumer = options.consumer;
    this.repository = options.repository;
    this.logger = options.logger;
    this.batchSize = options.batchSize;
    this.pollBlockMs = options.pollBlockMs;
  }

  async runOnce(): Promise<LocationSinkBatchResult> {
    const rawEntries = await this.consumer.readStreamBatch(this.batchSize, this.pollBlockMs);
    if (rawEntries.length === 0) {
      return {
        readCount: 0,
        validCount: 0,
        malformedCount: 0,
        latestUpdatedCount: 0,
        historyInsertedCount: 0,
        ackedCount: 0,
      };
    }

    const validEntries: ParsedLocationFix[] = [];
    const validIds: string[] = [];
    const malformedIds: string[] = [];

    for (const rawEntry of rawEntries) {
      const parsed = parseLocationStreamEntry(rawEntry);
      if (parsed.ok) {
        validEntries.push(parsed.value);
        validIds.push(rawEntry.id);
      } else {
        malformedIds.push(rawEntry.id);
        this.logger.warn(
          { streamId: rawEntry.id, issues: parsed.issues },
          'Skipping malformed location stream entry'
        );
      }
    }

    let latestUpdatedCount = 0;
    let historyInsertedCount = 0;

    if (validEntries.length > 0) {
      const persisted = await this.repository.persistBatch(validEntries);
      latestUpdatedCount = persisted.latestUpdatedCount;
      historyInsertedCount = persisted.historyInsertedCount;
    }

    const idsToAck = [...malformedIds, ...validIds];
    const ackedCount =
      idsToAck.length > 0 ? await this.consumer.acknowledgeStreamEntries(idsToAck) : 0;

    return {
      readCount: rawEntries.length,
      validCount: validEntries.length,
      malformedCount: malformedIds.length,
      latestUpdatedCount,
      historyInsertedCount,
      ackedCount,
    };
  }
}
