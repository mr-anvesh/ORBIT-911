import { DomainError, type DomainEventV1 } from '@orbit/contracts';
import type { Logger } from '@orbit/observability';
import type { TelephonyWorkerConfig } from '../config/index.js';
import {
  shouldSkipDispatchAttempt,
  type DispatchIncidentDetails,
  type StoredDispatchAttemptStatus,
  type TelephonyProvider,
  type TelephonyRepository,
} from '../models/telephony-repository.js';
import { CircuitBreaker } from '../utils/circuit-breaker.js';
import { buildDispatchTwiml } from '../utils/xml.js';

export type DispatchAttemptRequestedEventV1 = Extract<
  DomainEventV1,
  { eventType: 'dispatch.attempt_requested' }
>;

export type FetchFn = typeof globalThis.fetch;

export const VAPI_CALLS_API_URL = 'https://api.vapi.ai/call';
export const DEFAULT_PROVIDER_TIMEOUT_MS = 10_000;

export type DispatchCallResult =
  | {
      readonly outcome: 'skipped';
      readonly attemptId: string;
      readonly status: StoredDispatchAttemptStatus;
    }
  | {
      readonly outcome: 'ringing';
      readonly attemptId: string;
      readonly provider: TelephonyProvider;
      readonly providerCallId: string;
      readonly status: 'ringing';
      readonly demo: boolean;
    }
  | {
      readonly outcome: 'unknown';
      readonly attemptId: string;
      readonly provider: TelephonyProvider;
      readonly status: 'unknown';
      readonly errorMessage: string;
    }
  | {
      readonly outcome: 'failed';
      readonly attemptId: string;
      readonly provider?: TelephonyProvider;
      readonly status: 'failed';
      readonly errorMessage: string;
    };

type ProviderAttemptOutcome =
  | { readonly kind: 'accepted'; readonly provider: TelephonyProvider; readonly callId: string }
  | { readonly kind: 'ambiguous'; readonly provider: TelephonyProvider; readonly message: string }
  | { readonly kind: 'rejected'; readonly provider: TelephonyProvider; readonly message: string }
  | { readonly kind: 'circuit_open'; readonly provider: TelephonyProvider };

export interface CallDispatcherOptions {
  readonly config: TelephonyWorkerConfig;
  readonly repository: TelephonyRepository;
  readonly logger: Logger;
  readonly vapiBreaker?: CircuitBreaker;
  readonly twilioBreaker?: CircuitBreaker;
  readonly fetchFn?: FetchFn;
  readonly providerTimeoutMs?: number;
}

function classifyHttpStatus(status: number): 'accepted' | 'ambiguous' | 'rejected' {
  if (status >= 200 && status < 300) {
    return 'accepted';
  }
  if (status === 408 || status === 504) {
    return 'ambiguous';
  }
  return 'rejected';
}

function shouldTripBreakerForStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function extractStringField(payload: unknown, fieldName: string): string | undefined {
  if (payload !== null && typeof payload === 'object') {
    const value = (payload as Record<string, unknown>)[fieldName];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function buildDefaultIncidentDetails(
  event: DispatchAttemptRequestedEventV1
): DispatchIncidentDetails {
  return {
    classification: event.payload.serviceType,
    severity: 'high',
    summary: `Emergency ${event.payload.serviceType} dispatch requested for unit ${event.payload.unitId}`,
    location: null,
  };
}

function buildVapiDispatchInstructions(
  event: DispatchAttemptRequestedEventV1,
  details: DispatchIncidentDetails
) {
  const locationStr = details.location ?? 'Unknown location';
  return {
    model: {
      provider: 'groq',
      model: 'llama-3.3-70b-versatile',
      messages: [
        {
          role: 'system',
          content:
            'You are calling emergency services on behalf of ORBIT to report an existing incident. ' +
            'The person answering is the dispatcher. Read the incident details and ask them to confirm receipt. ' +
            'Answer follow-up questions using the details below. Say when information is unavailable.\n\n' +
            'IDENTIFY YOURSELF: "This is the ORBIT AI Emergency Dispatch System."\n\n' +
            'REPORT THE INCIDENT CLEARLY:\n' +
            `- Service: ${event.payload.serviceType}\n` +
            `- Unit: ${event.payload.unitId}\n` +
            `- Classification: ${details.classification}\n` +
            `- Severity: ${details.severity}\n` +
            `- Summary: ${details.summary}\n` +
            `- Location: ${locationStr}\n\n` +
            'Be brief, confirm receipt, and terminate once confirmed.',
        },
      ],
    },
    firstMessage:
      `This is the ORBIT AI Emergency Dispatch System with an emergency report. ` +
      `Incident: ${details.classification} with ${details.severity} severity. ` +
      `Details: ${details.summary}. ` +
      `Location: ${locationStr}. ` +
      `Please confirm you have received these details.`,
    firstMessageMode: 'assistant-speaks-first',
  };
}

/**
 * Places outbound dispatch calls idempotently using Vapi as primary provider,
 * Twilio REST Calls API as fallback, and per-provider circuit breakers.
 */
export class CallDispatcher {
  private readonly config: TelephonyWorkerConfig;
  private readonly repository: TelephonyRepository;
  private readonly logger: Logger;
  private readonly vapiBreaker: CircuitBreaker;
  private readonly twilioBreaker: CircuitBreaker;
  private readonly fetchFn: FetchFn;
  private readonly providerTimeoutMs: number;

  public constructor(options: CallDispatcherOptions) {
    if (options.config.nodeEnv === 'production' && options.config.demoMode) {
      throw new DomainError({
        code: 'PRECONDITION_FAILED',
        message: 'DEMO_MODE cannot be enabled when NODE_ENV is production',
      });
    }

    this.config = options.config;
    this.repository = options.repository;
    this.logger = options.logger;
    this.vapiBreaker = options.vapiBreaker ?? new CircuitBreaker({ name: 'vapi' });
    this.twilioBreaker = options.twilioBreaker ?? new CircuitBreaker({ name: 'twilio' });
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.providerTimeoutMs = options.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  }

  public isVapiConfigured(): boolean {
    return this.config.vapiApiKey !== undefined && this.config.vapiPhoneNumberId !== undefined;
  }

  public isTwilioConfigured(): boolean {
    return (
      this.config.twilioAccountSid !== undefined &&
      this.config.twilioAuthToken !== undefined &&
      this.config.twilioPhoneNumber !== undefined
    );
  }

  public async dispatch(event: DispatchAttemptRequestedEventV1): Promise<DispatchCallResult> {
    const { attemptId, idempotencyKey, incidentId } = event.payload;

    const existing = await this.repository.findAttemptById(attemptId);
    if (existing !== null && shouldSkipDispatchAttempt(existing.status)) {
      this.logger.info(
        { attemptId, incidentId, status: existing.status },
        'Skipping duplicate dispatch attempt'
      );
      return {
        outcome: 'skipped',
        attemptId,
        status: existing.status,
      };
    }

    // Transition to `calling` before any external I/O so mid-flight crashes leave
    // the attempt distinguishable for escalation-worker reconciliation.
    const claimed = await this.repository.claimAttemptForCalling(attemptId, idempotencyKey);
    if (!claimed.claimed) {
      this.logger.info(
        { attemptId, incidentId, status: claimed.attempt.status },
        'Dispatch attempt already claimed concurrently; skipping'
      );
      return {
        outcome: 'skipped',
        attemptId,
        status: claimed.attempt.status,
      };
    }

    if (this.config.demoMode && this.config.nodeEnv !== 'production') {
      const demoCallId = `DEMO_${attemptId}`;
      await this.repository.updateAttempt({
        attemptId,
        provider: 'demo',
        providerCallId: demoCallId,
        status: 'ringing',
        errorMessage: null,
      });
      this.logger.info(
        { attemptId, incidentId, provider: 'demo', providerCallId: demoCallId },
        'Demo dispatch call recorded'
      );
      return {
        outcome: 'ringing',
        attemptId,
        provider: 'demo',
        providerCallId: demoCallId,
        status: 'ringing',
        demo: true,
      };
    }

    const details =
      (await this.repository.getIncidentDetails(incidentId)) ?? buildDefaultIncidentDetails(event);

    const errors: string[] = [];
    let lastProvider: TelephonyProvider | undefined;

    if (this.isVapiConfigured()) {
      const vapiResult = await this.tryPlaceVapiCall(event, details);
      if (vapiResult.kind === 'accepted') {
        await this.repository.updateAttempt({
          attemptId,
          provider: 'vapi',
          providerCallId: vapiResult.callId,
          status: 'ringing',
          errorMessage: null,
        });
        return {
          outcome: 'ringing',
          attemptId,
          provider: 'vapi',
          providerCallId: vapiResult.callId,
          status: 'ringing',
          demo: false,
        };
      }

      if (vapiResult.kind === 'ambiguous') {
        await this.repository.updateAttempt({
          attemptId,
          provider: 'vapi',
          status: 'unknown',
          errorMessage: vapiResult.message,
        });
        this.logger.warn(
          { attemptId, incidentId, provider: 'vapi', reason: vapiResult.message },
          'Vapi call outcome ambiguous; skipping fallback to prevent duplicate call'
        );
        return {
          outcome: 'unknown',
          attemptId,
          provider: 'vapi',
          status: 'unknown',
          errorMessage: vapiResult.message,
        };
      }

      lastProvider = 'vapi';
      errors.push(
        vapiResult.kind === 'circuit_open' ? 'vapi circuit breaker open' : vapiResult.message
      );
      this.logger.warn(
        { attemptId, incidentId, provider: 'vapi', reason: errors[errors.length - 1] },
        'Vapi dispatch failed; attempting Twilio fallback'
      );
    }

    if (this.isTwilioConfigured()) {
      const twilioResult = await this.tryPlaceTwilioCall(event, details);
      if (twilioResult.kind === 'accepted') {
        await this.repository.updateAttempt({
          attemptId,
          provider: 'twilio',
          providerCallId: twilioResult.callId,
          status: 'ringing',
          errorMessage: null,
        });
        return {
          outcome: 'ringing',
          attemptId,
          provider: 'twilio',
          providerCallId: twilioResult.callId,
          status: 'ringing',
          demo: false,
        };
      }

      if (twilioResult.kind === 'ambiguous') {
        await this.repository.updateAttempt({
          attemptId,
          provider: 'twilio',
          status: 'unknown',
          errorMessage: twilioResult.message,
        });
        this.logger.warn(
          { attemptId, incidentId, provider: 'twilio', reason: twilioResult.message },
          'Twilio call outcome ambiguous; marking attempt unknown for reconciliation'
        );
        return {
          outcome: 'unknown',
          attemptId,
          provider: 'twilio',
          status: 'unknown',
          errorMessage: twilioResult.message,
        };
      }

      lastProvider = 'twilio';
      errors.push(
        twilioResult.kind === 'circuit_open' ? 'twilio circuit breaker open' : twilioResult.message
      );
    }

    const errorMessage = errors.length > 0 ? errors.join('; ') : 'No telephony provider configured';

    await this.repository.updateAttempt({
      attemptId,
      ...(lastProvider !== undefined ? { provider: lastProvider } : {}),
      status: 'failed',
      errorMessage,
    });

    this.logger.error(
      { attemptId, incidentId, provider: lastProvider, errorMessage },
      'Dispatch call failed across all configured providers'
    );

    return {
      outcome: 'failed',
      attemptId,
      ...(lastProvider !== undefined ? { provider: lastProvider } : {}),
      status: 'failed',
      errorMessage,
    };
  }

  private async tryPlaceVapiCall(
    event: DispatchAttemptRequestedEventV1,
    details: DispatchIncidentDetails
  ): Promise<ProviderAttemptOutcome> {
    if (!this.vapiBreaker.tryAcquire()) {
      return { kind: 'circuit_open', provider: 'vapi' };
    }

    const apiKey = this.config.vapiApiKey;
    const phoneNumberId = this.config.vapiPhoneNumberId;
    if (apiKey === undefined || phoneNumberId === undefined) {
      this.vapiBreaker.recordSuccess();
      return { kind: 'rejected', provider: 'vapi', message: 'Vapi credentials missing' };
    }

    const bodyPayload: Record<string, unknown> = {
      phoneNumberId,
      customer: {
        number: event.payload.targetPhone,
      },
      metadata: {
        incidentId: event.payload.incidentId,
        assignmentId: event.payload.assignmentId,
        attemptId: event.payload.attemptId,
        idempotencyKey: event.payload.idempotencyKey,
        serviceType: event.payload.serviceType,
        unitId: event.payload.unitId,
      },
    };

    const dispatchInstructions = buildVapiDispatchInstructions(event, details);
    if (this.config.vapiAssistantId !== undefined) {
      bodyPayload['assistantId'] = this.config.vapiAssistantId;
      bodyPayload['assistantOverrides'] = {
        ...dispatchInstructions,
        variableValues: {
          classification: details.classification,
          severity: details.severity,
          summary: details.summary,
          location: details.location ?? 'Unknown location',
          serviceType: event.payload.serviceType,
          unitId: event.payload.unitId,
        },
      };
    } else {
      bodyPayload['assistant'] = {
        ...dispatchInstructions,
        voice: { provider: '11labs', voiceId: 'sarah' },
        endCallMessage:
          'Thank you for receiving this dispatch. The ORBIT system will follow up if additional information becomes available. Goodbye.',
        maxDurationSeconds: 120,
      };
    }

    const fetchResult = await this.fetchWithTimeout(VAPI_CALLS_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(bodyPayload),
    });

    if (!fetchResult.ok) {
      this.vapiBreaker.recordFailure();
      return {
        kind: 'ambiguous',
        provider: 'vapi',
        message: `Vapi request ambiguous: ${extractErrorMessage(fetchResult.error)}`,
      };
    }

    const { response } = fetchResult;

    const classification = classifyHttpStatus(response.status);
    if (classification === 'accepted') {
      const payload = await this.safeParseJson(response);
      const callId = extractStringField(payload, 'id');
      this.vapiBreaker.recordSuccess();
      if (callId === undefined) {
        return {
          kind: 'ambiguous',
          provider: 'vapi',
          message: `Vapi returned HTTP ${response.status} without call id`,
        };
      }
      return { kind: 'accepted', provider: 'vapi', callId };
    }

    if (shouldTripBreakerForStatus(response.status)) {
      this.vapiBreaker.recordFailure();
    } else {
      this.vapiBreaker.recordSuccess();
    }

    const errText = await this.safeReadText(response);
    const message = `Vapi HTTP ${response.status}${errText ? `: ${errText}` : ''}`;
    return {
      kind: classification === 'ambiguous' ? 'ambiguous' : 'rejected',
      provider: 'vapi',
      message,
    };
  }

  private async tryPlaceTwilioCall(
    event: DispatchAttemptRequestedEventV1,
    details: DispatchIncidentDetails
  ): Promise<ProviderAttemptOutcome> {
    if (!this.twilioBreaker.tryAcquire()) {
      return { kind: 'circuit_open', provider: 'twilio' };
    }

    const accountSid = this.config.twilioAccountSid;
    const authToken = this.config.twilioAuthToken;
    const fromPhone = this.config.twilioPhoneNumber;
    if (accountSid === undefined || authToken === undefined || fromPhone === undefined) {
      this.twilioBreaker.recordSuccess();
      return { kind: 'rejected', provider: 'twilio', message: 'Twilio credentials missing' };
    }

    const twiml = buildDispatchTwiml({
      classification: details.classification,
      severity: details.severity,
      summary: details.summary,
      location: details.location,
      serviceType: event.payload.serviceType,
      unitId: event.payload.unitId,
      incidentId: event.payload.incidentId,
    });

    const formBody = new URLSearchParams({
      To: event.payload.targetPhone,
      From: fromPhone,
      Twiml: twiml,
    });

    const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Calls.json`;
    const basicAuth = Buffer.from(`${accountSid}:${authToken}`, 'utf8').toString('base64');

    const fetchResult = await this.fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basicAuth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: formBody.toString(),
    });

    if (!fetchResult.ok) {
      this.twilioBreaker.recordFailure();
      return {
        kind: 'ambiguous',
        provider: 'twilio',
        message: `Twilio request ambiguous: ${extractErrorMessage(fetchResult.error)}`,
      };
    }

    const { response } = fetchResult;

    const classification = classifyHttpStatus(response.status);
    if (classification === 'accepted') {
      const payload = await this.safeParseJson(response);
      const callSid = extractStringField(payload, 'sid');
      this.twilioBreaker.recordSuccess();
      if (callSid === undefined) {
        return {
          kind: 'ambiguous',
          provider: 'twilio',
          message: `Twilio returned HTTP ${response.status} without call sid`,
        };
      }
      return { kind: 'accepted', provider: 'twilio', callId: callSid };
    }

    if (shouldTripBreakerForStatus(response.status)) {
      this.twilioBreaker.recordFailure();
    } else {
      this.twilioBreaker.recordSuccess();
    }

    const errText = await this.safeReadText(response);
    const message = `Twilio HTTP ${response.status}${errText ? `: ${errText}` : ''}`;
    return {
      kind: classification === 'ambiguous' ? 'ambiguous' : 'rejected',
      provider: 'twilio',
      message,
    };
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit
  ): Promise<
    | { readonly ok: true; readonly response: Response }
    | { readonly ok: false; readonly error: unknown }
  > {
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => {
      controller.abort(
        new Error(`Telephony provider request timed out after ${this.providerTimeoutMs}ms`)
      );
    }, this.providerTimeoutMs);

    try {
      const response = await this.fetchFn(url, {
        ...init,
        signal: controller.signal,
      });
      return { ok: true, response };
    } catch (error) {
      return { ok: false, error };
    } finally {
      globalThis.clearTimeout(timer);
    }
  }

  private async safeParseJson(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      return undefined;
    }
  }

  private async safeReadText(response: Response): Promise<string> {
    try {
      const text = await response.text();
      return text.trim().slice(0, 300);
    } catch {
      return '';
    }
  }
}
