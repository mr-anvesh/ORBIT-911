import { DomainError, type CallerLocation } from '@orbit/contracts';
import type { ConsumeMessageHandler, ConsumedMessageContext } from '@orbit/messaging';
import { withCorrelationContext, type Logger } from '@orbit/observability';
import type { EnrichmentRepository } from '../models/enrichment-repository.js';
import type { AiEnrichmentResult, ClassifyEmergencyInput } from '../services/ai-classifier.js';
import type { GeocodedLocation } from '../services/geocoder.js';

export interface IncidentAiClassifier {
  classify(input: ClassifyEmergencyInput): Promise<AiEnrichmentResult>;
}

export interface IncidentGeocoder {
  geocodeAddress(address: string): Promise<GeocodedLocation | null>;
  reverseGeocode(lat: number, lng: number): Promise<GeocodedLocation | null>;
}

export interface IncidentCreatedHandlerDeps {
  readonly aiClassifier: IncidentAiClassifier;
  readonly geocoder: IncidentGeocoder;
  readonly repository: EnrichmentRepository;
  readonly logger: Logger;
}

async function resolveCallerLocation(
  geocoder: IncidentGeocoder,
  location: CallerLocation | null
): Promise<CallerLocation | null> {
  if (location === null) {
    return null;
  }

  if (location.address !== undefined && location.address.trim().length > 0) {
    return location;
  }

  const resolved = await geocoder.reverseGeocode(location.lat, location.lng);
  if (resolved === null) {
    return location;
  }

  return {
    ...location,
    address: resolved.address,
  };
}

/**
 * Creates the SQS message handler for `incident.created` events.
 * Runs geocoding enrichment (best-effort) and circuit-broken AI triage, then
 * persists the incident update, PostGIS point, and `incident.enriched` outbox event atomically.
 */
export function createIncidentCreatedHandler(
  deps: IncidentCreatedHandlerDeps
): ConsumeMessageHandler {
  return async (context: ConsumedMessageContext): Promise<void> => {
    const { event, correlationId, traceparent, messageId } = context;

    if (event.eventType !== 'incident.created') {
      throw new DomainError({
        code: 'VALIDATION_ERROR',
        message: `Expected eventType "incident.created", received "${event.eventType}"`,
        details: { eventId: event.eventId, eventType: event.eventType, messageId },
      });
    }

    const log = withCorrelationContext(deps.logger, {
      correlationId,
      ...(traceparent !== undefined ? { traceparent } : {}),
    });

    const enrichedLocation = await resolveCallerLocation(
      deps.geocoder,
      event.payload.callerLocation
    );

    const aiResult = await deps.aiClassifier.classify({
      transcript: event.payload.transcript,
      location: enrichedLocation,
    });

    const persisted = await deps.repository.updateIncidentEnrichmentAtomic({
      incidentId: event.payload.incidentId,
      jurisdictionId: event.jurisdictionId,
      correlationId,
      aiStatus: aiResult.aiStatus,
      aiClassification: aiResult.aiClassification,
      aiSeverity: aiResult.aiSeverity,
      aiSummary: aiResult.aiSummary,
      aiRecommendedDispatch: aiResult.aiRecommendedDispatch,
      aiNotes: aiResult.aiNotes,
      callerLocation: enrichedLocation,
    });

    log.info(
      {
        incidentId: event.payload.incidentId,
        eventId: event.eventId,
        aiStatus: aiResult.aiStatus,
        provider: aiResult.provider,
        updated: persisted.updated,
        outboxEventId: persisted.outboxEventId,
      },
      persisted.updated ? 'Incident enriched' : 'Incident enrichment skipped (already processed)'
    );
  };
}
