import {
  ackLocationStreamEvents,
  ensureLocationStreamGroup,
  internalRedisError,
  type StreamRedisClient,
} from '@orbit/redis';
import type { RawLocationStreamEntry } from '../utils/parse-location-entry.js';

export type LocationStreamRedisClient = Pick<StreamRedisClient, 'xgroup' | 'xreadgroup' | 'xack'>;

export interface LocationStreamConsumer {
  ensureConsumerGroup(): Promise<{ readonly created: boolean }>;
  readStreamBatch(count: number, blockMs: number): Promise<readonly RawLocationStreamEntry[]>;
  acknowledgeStreamEntries(ids: readonly string[]): Promise<number>;
}

export interface RedisLocationStreamConsumerOptions {
  readonly client: LocationStreamRedisClient;
  readonly streamName: string;
  readonly consumerGroup: string;
  readonly consumerName: string;
  readonly startId?: string;
}

function decodeStreamFields(rawFields: unknown): Record<string, unknown> | null {
  if (!Array.isArray(rawFields) || rawFields.length % 2 !== 0) {
    return null;
  }

  const fields: Record<string, unknown> = {};
  for (let i = 0; i < rawFields.length; i += 2) {
    const key = rawFields[i];
    const value = rawFields[i + 1];
    if (typeof key !== 'string' || typeof value !== 'string') {
      return null;
    }
    fields[key] = value;
  }

  return fields;
}

function decodeStreamEntry(entry: unknown): RawLocationStreamEntry | null {
  if (!Array.isArray(entry) || entry.length < 2) {
    return null;
  }

  const id = entry[0];
  if (typeof id !== 'string' || id.length === 0) {
    return null;
  }

  const fields = decodeStreamFields(entry[1]);
  if (fields === null) {
    return {
      id,
      fields: { __malformedStreamFields: true },
    };
  }

  return { id, fields };
}

/**
 * Redis Stream consumer adapter built over `@orbit/redis` group and ACK helpers.
 * Decodes raw `XREADGROUP` tuples defensively so one poison entry does not throw
 * before the service can log and ACK it individually.
 */
export class RedisLocationStreamConsumer implements LocationStreamConsumer {
  private readonly client: LocationStreamRedisClient;
  private readonly streamName: string;
  private readonly consumerGroup: string;
  private readonly consumerName: string;
  private readonly startId: string;

  constructor(options: RedisLocationStreamConsumerOptions) {
    this.client = options.client;
    this.streamName = options.streamName;
    this.consumerGroup = options.consumerGroup;
    this.consumerName = options.consumerName;
    this.startId = options.startId ?? '0';
  }

  ensureConsumerGroup(): Promise<{ readonly created: boolean }> {
    return ensureLocationStreamGroup(this.client, {
      streamKey: this.streamName,
      groupName: this.consumerGroup,
      startId: this.startId,
    });
  }

  async readStreamBatch(
    count: number,
    blockMs: number
  ): Promise<readonly RawLocationStreamEntry[]> {
    const raw = await this.client.xreadgroup(
      'GROUP',
      this.consumerGroup,
      this.consumerName,
      'COUNT',
      String(count),
      'BLOCK',
      String(blockMs),
      'STREAMS',
      this.streamName,
      '>'
    );

    if (raw === null || raw.length === 0) {
      return [];
    }

    const entries: RawLocationStreamEntry[] = [];
    for (const streamTuple of raw) {
      if (!Array.isArray(streamTuple) || streamTuple.length < 2) {
        throw internalRedisError('Malformed XREADGROUP stream tuple from Redis', { streamTuple });
      }
      const rawEntries = streamTuple[1];
      if (!Array.isArray(rawEntries)) {
        throw internalRedisError('Malformed XREADGROUP entries array from Redis', { rawEntries });
      }
      for (const rawEntry of rawEntries) {
        const decoded = decodeStreamEntry(rawEntry);
        if (decoded !== null) {
          entries.push(decoded);
        }
      }
    }

    return entries;
  }

  acknowledgeStreamEntries(ids: readonly string[]): Promise<number> {
    return ackLocationStreamEvents(this.client, {
      streamKey: this.streamName,
      groupName: this.consumerGroup,
      ids,
    });
  }
}

/**
 * In-memory Redis Stream consumer stub modeling consumer-group delivery, pending IDs,
 * and explicit acknowledgements for deterministic unit tests.
 */
export class InMemoryLocationStream implements LocationStreamConsumer {
  private readonly entries: RawLocationStreamEntry[] = [];
  private readonly pendingIds = new Set<string>();
  private readonly ackedIds = new Set<string>();
  private groupCreated = false;
  private nextSequence = 1;
  private readCursor = 0;

  append(fields: Record<string, unknown>, id?: string): string {
    const entryId = id ?? `${this.nextSequence}-0`;
    this.nextSequence += 1;
    this.entries.push({ id: entryId, fields });
    return entryId;
  }

  async ensureConsumerGroup(): Promise<{ readonly created: boolean }> {
    if (this.groupCreated) {
      return { created: false };
    }
    this.groupCreated = true;
    return { created: true };
  }

  async readStreamBatch(count: number): Promise<readonly RawLocationStreamEntry[]> {
    const batch = this.entries.slice(this.readCursor, this.readCursor + count);
    this.readCursor += batch.length;
    for (const entry of batch) {
      this.pendingIds.add(entry.id);
    }
    return batch;
  }

  async acknowledgeStreamEntries(ids: readonly string[]): Promise<number> {
    let acked = 0;
    for (const id of ids) {
      if (this.pendingIds.delete(id)) {
        this.ackedIds.add(id);
        acked += 1;
      }
    }
    return acked;
  }

  getPendingIds(): string[] {
    return Array.from(this.pendingIds);
  }

  getAckedIds(): string[] {
    return Array.from(this.ackedIds);
  }
}
