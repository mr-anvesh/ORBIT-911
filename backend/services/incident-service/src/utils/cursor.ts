import { z } from 'zod';
import { DomainError, IncidentIdSchema, parseIncidentId, type IncidentId } from '@orbit/contracts';

const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;

const IncidentCursorPayloadSchema = z
  .object({
    createdAtIso: z.iso.datetime(),
    id: IncidentIdSchema,
  })
  .strict();

export interface IncidentCursor {
  readonly createdAtIso: string;
  readonly id: IncidentId;
}

/**
 * Encodes a `(createdAtIso, id)` keyset position into an opaque base64url pagination cursor.
 */
export function encodeIncidentCursor(cursor: IncidentCursor): string {
  const parsed = IncidentCursorPayloadSchema.safeParse(cursor);
  if (!parsed.success) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'Invalid pagination cursor payload',
      cause: parsed.error,
    });
  }
  const canonical: IncidentCursor = {
    createdAtIso: new Date(parsed.data.createdAtIso).toISOString(),
    id: parseIncidentId(parsed.data.id),
  };
  return Buffer.from(JSON.stringify(canonical), 'utf8').toString('base64url');
}

/**
 * Decodes and validates an opaque base64url keyset pagination cursor.
 * Throws `DomainError('VALIDATION_ERROR')` on malformed input.
 */
export function decodeIncidentCursor(rawCursor: string): IncidentCursor {
  const trimmed = rawCursor.trim();
  if (trimmed.length === 0 || !BASE64URL_REGEX.test(trimmed)) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'Malformed pagination cursor',
    });
  }

  let decodedJson: string;
  try {
    decodedJson = Buffer.from(trimmed, 'base64url').toString('utf8');
  } catch (error) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'Malformed pagination cursor',
      cause: error,
    });
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(decodedJson);
  } catch (error) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'Malformed pagination cursor',
      cause: error,
    });
  }

  const parsed = IncidentCursorPayloadSchema.safeParse(parsedRaw);
  if (!parsed.success) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'Malformed pagination cursor',
      cause: parsed.error,
    });
  }

  return {
    createdAtIso: new Date(parsed.data.createdAtIso).toISOString(),
    id: parseIncidentId(parsed.data.id),
  };
}
