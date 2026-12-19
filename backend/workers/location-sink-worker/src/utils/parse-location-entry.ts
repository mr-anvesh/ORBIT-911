import {
  JurisdictionIdSchema,
  ResponderDutyStatusSchema,
  ResponderIdSchema,
  SeqNumberSchema,
  ServiceTypeSchema,
  UnitIdSchema,
  parseJurisdictionId,
  parseResponderId,
  parseSeqNumber,
  parseUnitId,
  type JurisdictionId,
  type ResponderDutyStatus,
  type ResponderId,
  type SeqNumber,
  type ServiceType,
  type UnitId,
} from '@orbit/contracts';
import { z, type ZodIssue } from 'zod';

export interface RawLocationStreamEntry {
  readonly id: string;
  readonly fields: Record<string, unknown>;
}

export interface ParsedLocationFix {
  readonly streamId: string;
  readonly responderId: ResponderId;
  readonly unitId?: UnitId;
  readonly jurisdictionId?: JurisdictionId;
  readonly serviceType?: ServiceType;
  readonly lat: number;
  readonly lng: number;
  readonly seq: SeqNumber;
  readonly observedAt: Date;
  readonly accuracy: number | null;
  readonly heading: number | null;
  readonly status?: ResponderDutyStatus;
}

export type ParseLocationEntryResult =
  | { readonly ok: true; readonly value: ParsedLocationFix }
  | { readonly ok: false; readonly issues: readonly ZodIssue[] };

function parseNumericInput(value: unknown): unknown {
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return Number.NaN;
    }
    return Number(trimmed);
  }
  return value;
}

const finiteNumberField = (min: number, max: number) =>
  z.preprocess(parseNumericInput, z.number().finite().min(min).max(max));
const optionalFiniteNumberField = (min: number, max?: number) => {
  const base =
    max !== undefined ? z.number().finite().min(min).max(max) : z.number().finite().min(min);
  return z.preprocess(
    (value) =>
      value === undefined || value === null || value === '' ? undefined : parseNumericInput(value),
    base.optional()
  );
};

export const LocationStreamEntryFieldsSchema = z.object({
  responderId: ResponderIdSchema,
  unitId: UnitIdSchema.optional(),
  jurisdictionId: JurisdictionIdSchema.optional(),
  serviceType: ServiceTypeSchema.optional(),
  lat: finiteNumberField(-90, 90),
  lng: finiteNumberField(-180, 180),
  seq: z.preprocess(parseNumericInput, SeqNumberSchema),
  observedAt: z.iso.datetime({ offset: true }),
  accuracy: optionalFiniteNumberField(0),
  heading: optionalFiniteNumberField(0, 360),
  status: ResponderDutyStatusSchema.optional(),
});

/**
 * Validates a raw Redis stream entry into a typed `ParsedLocationFix` at the consumer boundary.
 */
export function parseLocationStreamEntry(entry: RawLocationStreamEntry): ParseLocationEntryResult {
  const parsed = LocationStreamEntryFieldsSchema.safeParse(entry.fields);
  if (!parsed.success) {
    return { ok: false, issues: parsed.error.issues };
  }

  const data = parsed.data;
  const fix: ParsedLocationFix = {
    streamId: entry.id,
    responderId: parseResponderId(data.responderId),
    lat: data.lat,
    lng: data.lng,
    seq: parseSeqNumber(data.seq),
    observedAt: new Date(data.observedAt),
    accuracy: data.accuracy ?? null,
    heading: data.heading ?? null,
    ...(data.unitId !== undefined ? { unitId: parseUnitId(data.unitId) } : {}),
    ...(data.jurisdictionId !== undefined
      ? { jurisdictionId: parseJurisdictionId(data.jurisdictionId) }
      : {}),
    ...(data.serviceType !== undefined ? { serviceType: data.serviceType } : {}),
    ...(data.status !== undefined ? { status: data.status } : {}),
  };

  return { ok: true, value: fix };
}

/**
 * Collapses a batch of validated location fixes to the single highest-`seq` fix per responder.
 */
export function collapseLatestFixesByResponder(
  entries: readonly ParsedLocationFix[]
): ParsedLocationFix[] {
  const latestByResponder = new Map<ResponderId, ParsedLocationFix>();
  for (const entry of entries) {
    const existing = latestByResponder.get(entry.responderId);
    if (existing === undefined || entry.seq > existing.seq) {
      latestByResponder.set(entry.responderId, entry);
    }
  }
  return Array.from(latestByResponder.values());
}
