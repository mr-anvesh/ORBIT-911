import type {
  JurisdictionId,
  ResponderDutyStatus,
  ResponderId,
  SeqNumber,
  ServiceType,
  UnitId,
} from '@orbit/contracts';
import {
  CoordinatesSchema,
  ResponderDutyStatusSchema,
  ServiceTypeSchema,
  parseJurisdictionId,
  parseResponderId,
  parseSeqNumber,
  parseUnitId,
} from '@orbit/contracts';
import { LOCATION_INGEST_STREAM_KEY } from './keys.js';
import type { RedisCommandClient } from './types.js';
import {
  assertIsoDatetime,
  internalRedisError,
  parseFiniteNumberFromRedis,
  parseNonNegativeIntFromRedis,
  parsePositiveInt,
  validationError,
} from './types.js';

export type StreamRedisClient = Pick<RedisCommandClient, 'xadd' | 'xgroup' | 'xreadgroup' | 'xack'>;

export const DEFAULT_LOCATION_STREAM_MAXLEN = 200_000;
export const DEFAULT_LOCATION_STREAM_READ_COUNT = 100;

export interface LocationStreamEvent {
  readonly responderId: ResponderId;
  readonly unitId: UnitId;
  readonly jurisdictionId: JurisdictionId;
  readonly serviceType: ServiceType;
  readonly lat: number;
  readonly lng: number;
  readonly accuracy?: number;
  readonly heading?: number;
  readonly seq: SeqNumber;
  readonly observedAt: string;
  readonly status?: ResponderDutyStatus;
}

export interface LocationStreamRecord {
  readonly id: string;
  readonly event: LocationStreamEvent;
}

export interface AppendLocationStreamOptions {
  readonly streamKey?: string;
  readonly maxLen?: number;
}

export interface EnsureLocationStreamGroupInput {
  readonly groupName: string;
  readonly streamKey?: string;
  readonly startId?: string;
}

export interface ReadLocationStreamBatchInput {
  readonly groupName: string;
  readonly consumerName: string;
  readonly streamKey?: string;
  readonly count?: number;
  readonly blockMs?: number;
  readonly readId?: string;
}

export interface AckLocationStreamEventsInput {
  readonly groupName: string;
  readonly ids: readonly string[];
  readonly streamKey?: string;
}

function assertNonEmptyParam(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw validationError(`Invalid ${label}: expected non-empty string`);
  }
  return trimmed;
}

function parseOptionalBoundedFloat(
  raw: string | undefined,
  label: string,
  min: number,
  max?: number
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const num = parseFiniteNumberFromRedis(raw, label);
  if (num < min || (max !== undefined && num > max)) {
    throw internalRedisError(`Out-of-bounds stream value for ${label}`, { raw, min, max });
  }
  return num;
}

function parseStreamFieldArray(rawFields: unknown): Record<string, string> {
  if (!Array.isArray(rawFields) || rawFields.length % 2 !== 0) {
    throw internalRedisError('Malformed stream entry fields from Redis', { rawFields });
  }
  const record: Record<string, string> = {};
  for (let i = 0; i < rawFields.length; i += 2) {
    const field = rawFields[i];
    const value = rawFields[i + 1];
    if (typeof field !== 'string' || typeof value !== 'string') {
      throw internalRedisError('Expected string field/value pairs in Redis stream entry', {
        field,
        value,
      });
    }
    record[field] = value;
  }
  return record;
}

function parseStreamRecord(entry: unknown): LocationStreamRecord {
  if (!Array.isArray(entry) || entry.length < 2) {
    throw internalRedisError('Malformed stream entry tuple from Redis', { entry });
  }
  const id = entry[0];
  if (typeof id !== 'string' || id.length === 0) {
    throw internalRedisError('Malformed stream entry id from Redis', { id });
  }

  const fields = parseStreamFieldArray(entry[1]);
  const responderId = parseResponderId(fields['responderId']);
  const unitId = parseUnitId(fields['unitId']);
  const jurisdictionId = parseJurisdictionId(fields['jurisdictionId']);
  const serviceType = ServiceTypeSchema.parse(fields['serviceType']);
  const lat = parseFiniteNumberFromRedis(fields['lat'], 'stream.lat');
  const lng = parseFiniteNumberFromRedis(fields['lng'], 'stream.lng');
  const coords = CoordinatesSchema.parse({ lat, lng });
  const seq = parseSeqNumber(parseNonNegativeIntFromRedis(fields['seq'], 'stream.seq'));
  const observedAt = fields['observedAt'];
  if (typeof observedAt !== 'string' || observedAt.length === 0) {
    throw internalRedisError('Missing observedAt in stream event');
  }

  const accuracy = parseOptionalBoundedFloat(fields['accuracy'], 'stream.accuracy', 0);
  const heading = parseOptionalBoundedFloat(fields['heading'], 'stream.heading', 0, 360);
  const status =
    fields['status'] !== undefined ? ResponderDutyStatusSchema.parse(fields['status']) : undefined;

  return {
    id,
    event: {
      responderId,
      unitId,
      jurisdictionId,
      serviceType,
      lat: coords.lat,
      lng: coords.lng,
      seq,
      observedAt,
      ...(accuracy !== undefined ? { accuracy } : {}),
      ...(heading !== undefined ? { heading } : {}),
      ...(status !== undefined ? { status } : {}),
    },
  };
}

/**
 * Appends a validated responder GPS update to the ingestion stream using approximate `MAXLEN ~`.
 */
export async function appendLocationStreamEvent(
  client: Pick<StreamRedisClient, 'xadd'>,
  event: LocationStreamEvent,
  options: AppendLocationStreamOptions = {}
): Promise<string> {
  const streamKey = assertNonEmptyParam(
    options.streamKey ?? LOCATION_INGEST_STREAM_KEY,
    'streamKey'
  );
  const maxLen =
    options.maxLen !== undefined
      ? parsePositiveInt(options.maxLen, 'maxLen')
      : DEFAULT_LOCATION_STREAM_MAXLEN;

  const responderId = parseResponderId(event.responderId);
  const unitId = parseUnitId(event.unitId);
  const jurisdictionId = parseJurisdictionId(event.jurisdictionId);
  const serviceType = ServiceTypeSchema.parse(event.serviceType);
  const coords = CoordinatesSchema.parse({ lat: event.lat, lng: event.lng });
  const seq = parseSeqNumber(event.seq);
  const observedAt = assertIsoDatetime(event.observedAt, 'observedAt');

  const args: string[] = [
    'responderId',
    responderId,
    'unitId',
    unitId,
    'jurisdictionId',
    jurisdictionId,
    'serviceType',
    serviceType,
    'lat',
    String(coords.lat),
    'lng',
    String(coords.lng),
    'seq',
    String(seq),
    'observedAt',
    observedAt,
  ];

  if (event.accuracy !== undefined) {
    if (!Number.isFinite(event.accuracy) || event.accuracy < 0) {
      throw validationError('Invalid accuracy: expected non-negative finite number');
    }
    args.push('accuracy', String(event.accuracy));
  }
  if (event.heading !== undefined) {
    if (!Number.isFinite(event.heading) || event.heading < 0 || event.heading > 360) {
      throw validationError('Invalid heading: expected finite number in [0, 360]');
    }
    args.push('heading', String(event.heading));
  }
  if (event.status !== undefined) {
    const status = ResponderDutyStatusSchema.parse(event.status);
    args.push('status', status);
  }

  const entryId = await client.xadd(streamKey, 'MAXLEN', '~', String(maxLen), '*', ...args);
  if (entryId === null) {
    throw internalRedisError('Redis XADD unexpectedly returned null');
  }
  return entryId;
}

/**
 * Idempotently creates a consumer group (`MKSTREAM`), ignoring `BUSYGROUP` if it already exists.
 */
export async function ensureLocationStreamGroup(
  client: Pick<StreamRedisClient, 'xgroup'>,
  input: EnsureLocationStreamGroupInput
): Promise<{ readonly created: boolean }> {
  const streamKey = assertNonEmptyParam(input.streamKey ?? LOCATION_INGEST_STREAM_KEY, 'streamKey');
  const groupName = assertNonEmptyParam(input.groupName, 'groupName');
  const startId = assertNonEmptyParam(input.startId ?? '0', 'startId');

  try {
    await client.xgroup('CREATE', streamKey, groupName, startId, 'MKSTREAM');
    return { created: true };
  } catch (err) {
    if (err instanceof Error && err.message.includes('BUSYGROUP')) {
      return { created: false };
    }
    throw err;
  }
}

/**
 * Reads a batch of GPS ingestion entries for a consumer group via `XREADGROUP`.
 */
export async function readLocationStreamBatch(
  client: Pick<StreamRedisClient, 'xreadgroup'>,
  input: ReadLocationStreamBatchInput
): Promise<readonly LocationStreamRecord[]> {
  const streamKey = assertNonEmptyParam(input.streamKey ?? LOCATION_INGEST_STREAM_KEY, 'streamKey');
  const groupName = assertNonEmptyParam(input.groupName, 'groupName');
  const consumerName = assertNonEmptyParam(input.consumerName, 'consumerName');
  const count =
    input.count !== undefined
      ? parsePositiveInt(input.count, 'count')
      : DEFAULT_LOCATION_STREAM_READ_COUNT;
  const readId = assertNonEmptyParam(input.readId ?? '>', 'readId');

  const args: (string | number)[] = ['GROUP', groupName, consumerName, 'COUNT', String(count)];
  if (input.blockMs !== undefined) {
    if (!Number.isSafeInteger(input.blockMs) || input.blockMs < 0) {
      throw validationError('Invalid blockMs: expected non-negative safe integer');
    }
    args.push('BLOCK', String(input.blockMs));
  }
  args.push('STREAMS', streamKey, readId);

  const raw = await client.xreadgroup(...args);
  if (raw === null || raw.length === 0) {
    return [];
  }

  const records: LocationStreamRecord[] = [];
  for (const streamTuple of raw) {
    if (!Array.isArray(streamTuple) || streamTuple.length < 2) {
      throw internalRedisError('Malformed XREADGROUP stream tuple from Redis', { streamTuple });
    }
    const entries = streamTuple[1];
    if (!Array.isArray(entries)) {
      throw internalRedisError('Malformed XREADGROUP entries array from Redis', { entries });
    }
    for (const entry of entries) {
      records.push(parseStreamRecord(entry));
    }
  }
  return records;
}

/**
 * Acknowledges processed GPS ingestion stream entry IDs via `XACK`.
 */
export async function ackLocationStreamEvents(
  client: Pick<StreamRedisClient, 'xack'>,
  input: AckLocationStreamEventsInput
): Promise<number> {
  if (input.ids.length === 0) {
    return 0;
  }
  const streamKey = assertNonEmptyParam(input.streamKey ?? LOCATION_INGEST_STREAM_KEY, 'streamKey');
  const groupName = assertNonEmptyParam(input.groupName, 'groupName');
  return client.xack(streamKey, groupName, ...input.ids);
}
