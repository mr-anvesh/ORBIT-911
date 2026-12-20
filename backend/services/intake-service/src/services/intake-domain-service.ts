import { randomUUID } from 'node:crypto';
import {
  DomainError,
  IncidentCreatedEventV1Schema,
  parseCorrelationId,
  parseIncidentId,
  parseJurisdictionId,
  type CallerLocation,
  type CorrelationId,
  type IncidentStatus,
  type JurisdictionId,
} from '@orbit/contracts';
import type { IntakeServiceConfig } from '../config/index.js';
import type { IntakeRepository, JsonObject } from '../models/intake-repository.js';
import type { TrackingTokenSigner } from '../utils/tracking-token.js';

export interface CreateCallSessionInput {
  readonly jurisdictionId?: string;
  readonly callerPhone?: string;
  readonly callerLocation?: CallerLocation;
  readonly clientIp?: string;
}

export interface CreateCallSessionResult {
  readonly correlationId: CorrelationId;
  readonly trackingToken: string;
  readonly expiresAtUnixMs: number;
}

export interface IngestWebhookInput {
  readonly provider: string;
  readonly providerEventId: string;
  readonly providerCallId?: string;
  readonly correlationId?: string;
  readonly eventType: string;
  readonly jurisdictionId?: string;
  readonly callerPhone?: string;
  readonly callerLocation?: CallerLocation;
  readonly transcript: string;
  readonly rawPayload?: JsonObject;
  readonly receivedAt?: Date;
}

export interface IngestWebhookResult {
  readonly incidentId: string;
  readonly deduplicated: boolean;
  readonly status: IncidentStatus;
  readonly trackingToken: string;
}

export interface IntakeDomainServiceDeps {
  readonly config: IntakeServiceConfig;
  readonly repository: IntakeRepository;
  readonly tokenSigner: TrackingTokenSigner;
  readonly nowMs?: () => number;
  readonly generateId?: () => string;
}

function normalizeOptionalString(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Pure domain service handling emergency call session creation, tracking capability token
 * issuance, and idempotent webhook ingestion with transactional outbox event emission.
 */
export class IntakeDomainService {
  private readonly config: IntakeServiceConfig;
  private readonly repository: IntakeRepository;
  private readonly tokenSigner: TrackingTokenSigner;
  private readonly nowMs: () => number;
  private readonly generateId: () => string;

  public constructor(deps: IntakeDomainServiceDeps) {
    this.config = deps.config;
    this.repository = deps.repository;
    this.tokenSigner = deps.tokenSigner;
    this.nowMs = deps.nowMs ?? Date.now;
    this.generateId = deps.generateId ?? randomUUID;
  }

  private resolveJurisdictionId(rawJurisdictionId: string | undefined): JurisdictionId {
    const normalized = normalizeOptionalString(rawJurisdictionId);
    if (normalized !== null) {
      return parseJurisdictionId(normalized);
    }
    if (this.config.defaultJurisdictionId !== undefined) {
      return this.config.defaultJurisdictionId;
    }
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'jurisdictionId is required when DEFAULT_JURISDICTION_ID is not configured',
    });
  }

  public async createCallSession(input: CreateCallSessionInput): Promise<CreateCallSessionResult> {
    const jurisdictionId = this.resolveJurisdictionId(input.jurisdictionId);
    const correlationId = parseCorrelationId(this.generateId());
    const nowSec = Math.floor(this.nowMs() / 1000);

    const signed = await this.tokenSigner.signCallSessionToken({
      correlationId,
      jurisdictionId,
      ttlSeconds: this.config.trackingTokenTtlSeconds,
      nowSec,
    });

    return {
      correlationId,
      trackingToken: signed.trackingToken,
      expiresAtUnixMs: signed.expiresAtUnixMs,
    };
  }

  public async ingestWebhook(input: IngestWebhookInput): Promise<IngestWebhookResult> {
    const provider = input.provider.trim();
    const providerEventId = input.providerEventId.trim();
    const eventType = input.eventType.trim();
    const transcript = input.transcript.trim();

    if (provider.length === 0) {
      throw new DomainError({ code: 'VALIDATION_ERROR', message: 'provider is required' });
    }
    if (providerEventId.length === 0) {
      throw new DomainError({ code: 'VALIDATION_ERROR', message: 'providerEventId is required' });
    }
    if (eventType.length === 0) {
      throw new DomainError({ code: 'VALIDATION_ERROR', message: 'eventType is required' });
    }
    if (transcript.length === 0) {
      throw new DomainError({ code: 'VALIDATION_ERROR', message: 'transcript is required' });
    }

    const jurisdictionId = this.resolveJurisdictionId(input.jurisdictionId);
    const rawCorrelationId = normalizeOptionalString(input.correlationId);
    const correlationId = parseCorrelationId(rawCorrelationId ?? this.generateId());
    const callId = normalizeOptionalString(input.providerCallId);
    const callerPhone = normalizeOptionalString(input.callerPhone);
    const callerLocation = input.callerLocation ?? null;

    const currentMs = this.nowMs();
    const nowDate = new Date(currentMs);
    const receivedAt = input.receivedAt ?? nowDate;
    const incidentId = parseIncidentId(this.generateId());
    const webhookEventId = this.generateId();
    const outboxEventId = this.generateId();

    const outboxEvent = IncidentCreatedEventV1Schema.parse({
      eventId: outboxEventId,
      schemaVersion: 1,
      occurredAt: nowDate.toISOString(),
      correlationId,
      jurisdictionId,
      eventType: 'incident.created',
      payload: {
        incidentId,
        callId,
        callerPhone,
        callerLocation,
        transcript,
      },
    });

    const webhookPayload: JsonObject = input.rawPayload ?? {
      provider,
      providerEventId,
      providerCallId: callId,
      correlationId,
      eventType,
      jurisdictionId,
      callerPhone,
      callerLocation,
      transcript,
      receivedAt: receivedAt.toISOString(),
    };

    const result = await this.repository.createIncidentFromWebhookAtomic({
      webhookEvent: {
        id: webhookEventId,
        provider,
        providerEventId,
        providerCallId: callId,
        eventType,
        payload: webhookPayload,
        receivedAt,
      },
      incident: {
        id: incidentId,
        jurisdictionId,
        callId,
        correlationId,
        callerPhone,
        callerLocation,
        transcript,
        status: 'new',
        aiStatus: 'pending',
        createdAt: nowDate,
      },
      outboxEvent,
    });

    let trackingToken = '';
    if (!result.deduplicated) {
      const nowSec = Math.floor(currentMs / 1000);
      const signed = await this.tokenSigner.signIncidentToken({
        incidentId: result.incidentId,
        correlationId: result.correlationId,
        jurisdictionId: result.jurisdictionId,
        ttlSeconds: this.config.trackingTokenTtlSeconds,
        nowSec,
      });
      trackingToken = signed.trackingToken;
    }

    return {
      incidentId: result.incidentId,
      deduplicated: result.deduplicated,
      status: result.status,
      trackingToken,
    };
  }
}
