import { z } from 'zod';
import { DomainError } from '../errors.js';

export const INCIDENT_STATUSES = [
  'new',
  'ai_analyzed',
  'approved',
  'dispatched',
  'resolved',
  'rejected',
] as const;

export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
export const IncidentStatusSchema = z.enum(INCIDENT_STATUSES);

export const SERVICE_TYPES = ['police', 'ambulance', 'fire'] as const;
export type ServiceType = (typeof SERVICE_TYPES)[number];
export const ServiceTypeSchema = z.enum(SERVICE_TYPES);

export const AI_CLASSIFICATIONS = ['police', 'ambulance', 'fire', 'multiple'] as const;
export type AiClassification = (typeof AI_CLASSIFICATIONS)[number];
export const AiClassificationSchema = z.enum(AI_CLASSIFICATIONS);

export const AI_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type AiSeverity = (typeof AI_SEVERITIES)[number];
export const AiSeveritySchema = z.enum(AI_SEVERITIES);

export const AI_STATUSES = ['pending', 'completed', 'manual_review_required'] as const;
export type AiStatus = (typeof AI_STATUSES)[number];
export const AiStatusSchema = z.enum(AI_STATUSES);

export const INCIDENT_TRANSITIONS: Record<IncidentStatus, readonly IncidentStatus[]> = {
  new: ['ai_analyzed', 'rejected'],
  ai_analyzed: ['approved', 'rejected'],
  approved: ['dispatched', 'rejected'],
  dispatched: ['resolved'],
  resolved: [],
  rejected: [],
};

/**
 * Returns whether an incident can legally transition from `from` to `to`.
 */
export function canTransitionIncident(from: IncidentStatus, to: IncidentStatus): boolean {
  return INCIDENT_TRANSITIONS[from].includes(to);
}

/**
 * Asserts a valid incident state transition or throws a `CONFLICT` DomainError.
 */
export function assertIncidentTransition(from: IncidentStatus, to: IncidentStatus): void {
  if (!canTransitionIncident(from, to)) {
    throw new DomainError({
      code: 'CONFLICT',
      message: `Invalid incident transition from '${from}' to '${to}'`,
      details: { from, to },
    });
  }
}
