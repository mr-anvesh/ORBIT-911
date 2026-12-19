import { z } from 'zod';
import {
  CoordinatesSchema,
  CorrelationIdSchema,
  DomainError,
  JurisdictionIdSchema,
  type CallerLocation,
} from '@orbit/contracts';
import type { intakeV1 } from '@orbit/proto';
import type { JsonObject } from '../models/intake-repository.js';
import type { IntakeDomainService } from '../services/intake-domain-service.js';

const GeoPointProtoSchema = CoordinatesSchema.extend({
  address: z.string(),
}).transform((point): CallerLocation => ({
  lat: point.lat,
  lng: point.lng,
  ...(point.address.trim().length > 0 ? { address: point.address.trim() } : {}),
}));

const optionalTrimmedString = z
  .string()
  .trim()
  .transform((value) => (value.length > 0 ? value : undefined));

const CreateCallSessionProtoSchema = z
  .object({
    jurisdictionId: optionalTrimmedString,
    callerPhone: optionalTrimmedString,
    callerLocation: GeoPointProtoSchema.optional(),
    clientIp: optionalTrimmedString,
  })
  .superRefine((val, ctx) => {
    if (val.jurisdictionId !== undefined) {
      const parsed = JurisdictionIdSchema.safeParse(val.jurisdictionId);
      if (!parsed.success) {
        ctx.addIssue({
          code: 'custom',
          message: 'Invalid jurisdictionId: expected UUID',
          path: ['jurisdictionId'],
        });
      }
    }
  });

const IngestWebhookProtoSchema = z
  .object({
    provider: z.string().trim().min(1, 'provider is required'),
    providerEventId: z.string().trim().min(1, 'providerEventId is required'),
    providerCallId: optionalTrimmedString,
    correlationId: optionalTrimmedString,
    eventType: z.string().trim().min(1, 'eventType is required'),
    jurisdictionId: optionalTrimmedString,
    callerPhone: optionalTrimmedString,
    callerLocation: GeoPointProtoSchema.optional(),
    transcript: z.string().trim().min(1, 'transcript is required'),
    rawPayloadJson: optionalTrimmedString,
    receivedAt: optionalTrimmedString,
  })
  .superRefine((val, ctx) => {
    if (val.jurisdictionId !== undefined) {
      const parsed = JurisdictionIdSchema.safeParse(val.jurisdictionId);
      if (!parsed.success) {
        ctx.addIssue({
          code: 'custom',
          message: 'Invalid jurisdictionId: expected UUID',
          path: ['jurisdictionId'],
        });
      }
    }
    if (val.correlationId !== undefined) {
      const parsed = CorrelationIdSchema.safeParse(val.correlationId);
      if (!parsed.success) {
        ctx.addIssue({
          code: 'custom',
          message: 'Invalid correlationId: expected 4-128 token characters',
          path: ['correlationId'],
        });
      }
    }
    if (val.receivedAt !== undefined) {
      const parsedDate = new Date(val.receivedAt);
      if (Number.isNaN(parsedDate.getTime())) {
        ctx.addIssue({
          code: 'custom',
          message: 'Invalid receivedAt: expected ISO-8601 timestamp',
          path: ['receivedAt'],
        });
      }
    }
  });

function parseProtoInput<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: firstIssue?.message ?? 'Invalid request payload',
      cause: parsed.error,
    });
  }
  return parsed.data;
}

function parseRawPayloadJson(rawJson: string | undefined): JsonObject | undefined {
  if (rawJson === undefined) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'rawPayloadJson must be valid JSON',
      cause: error,
    });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'rawPayloadJson must decode to a JSON object',
    });
  }
  return parsed as JsonObject;
}

/**
 * Boundary controller translating validated `orbit.intake.v1` proto requests
 * to `IntakeDomainService` calls and formatting proto responses.
 */
export class IntakeController {
  private readonly domainService: IntakeDomainService;

  public constructor(domainService: IntakeDomainService) {
    this.domainService = domainService;
  }

  public async createCallSession(
    request: intakeV1.CreateCallSessionRequest
  ): Promise<intakeV1.CreateCallSessionResponse> {
    const input = parseProtoInput(CreateCallSessionProtoSchema, request);
    const result = await this.domainService.createCallSession({
      ...(input.jurisdictionId !== undefined ? { jurisdictionId: input.jurisdictionId } : {}),
      ...(input.callerPhone !== undefined ? { callerPhone: input.callerPhone } : {}),
      ...(input.callerLocation !== undefined ? { callerLocation: input.callerLocation } : {}),
      ...(input.clientIp !== undefined ? { clientIp: input.clientIp } : {}),
    });

    return {
      correlationId: result.correlationId,
      trackingToken: result.trackingToken,
      expiresAtUnixMs: result.expiresAtUnixMs,
    };
  }

  public async ingestWebhook(
    request: intakeV1.IngestWebhookRequest
  ): Promise<intakeV1.IngestWebhookResponse> {
    const input = parseProtoInput(IngestWebhookProtoSchema, request);
    const rawPayload = parseRawPayloadJson(input.rawPayloadJson);
    const receivedAt = input.receivedAt !== undefined ? new Date(input.receivedAt) : undefined;

    const result = await this.domainService.ingestWebhook({
      provider: input.provider,
      providerEventId: input.providerEventId,
      eventType: input.eventType,
      transcript: input.transcript,
      ...(input.providerCallId !== undefined ? { providerCallId: input.providerCallId } : {}),
      ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
      ...(input.jurisdictionId !== undefined ? { jurisdictionId: input.jurisdictionId } : {}),
      ...(input.callerPhone !== undefined ? { callerPhone: input.callerPhone } : {}),
      ...(input.callerLocation !== undefined ? { callerLocation: input.callerLocation } : {}),
      ...(rawPayload !== undefined ? { rawPayload } : {}),
      ...(receivedAt !== undefined ? { receivedAt } : {}),
    });

    return {
      incidentId: result.incidentId,
      deduplicated: result.deduplicated,
      status: result.status,
      trackingToken: result.trackingToken,
    };
  }
}
