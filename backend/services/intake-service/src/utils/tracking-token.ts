import { SignJWT } from 'jose';
import {
  DomainError,
  type CorrelationId,
  type IncidentId,
  type JurisdictionId,
} from '@orbit/contracts';

export interface SignCallSessionTokenInput {
  readonly correlationId: CorrelationId;
  readonly jurisdictionId: JurisdictionId;
  readonly ttlSeconds: number;
  readonly nowSec: number;
}

export interface SignIncidentTrackingTokenInput {
  readonly incidentId: IncidentId;
  readonly correlationId: CorrelationId;
  readonly jurisdictionId: JurisdictionId;
  readonly ttlSeconds: number;
  readonly nowSec: number;
}

export interface SignedTrackingToken {
  readonly trackingToken: string;
  readonly expiresAtUnixMs: number;
}

export interface TrackingTokenSigner {
  signCallSessionToken(input: SignCallSessionTokenInput): Promise<SignedTrackingToken>;
  signIncidentToken(input: SignIncidentTrackingTokenInput): Promise<SignedTrackingToken>;
}

export interface CreateHs256TrackingTokenSignerOptions {
  readonly secret: string;
  readonly issuer: string;
  readonly audience: string;
}

/**
 * Creates an HS256 JWT signer for scoped caller tracking capability tokens.
 */
export function createHs256TrackingTokenSigner(
  options: CreateHs256TrackingTokenSignerOptions
): TrackingTokenSigner {
  if (options.secret.length < 32) {
    throw new DomainError({
      code: 'VALIDATION_ERROR',
      message: 'TRACKING_TOKEN_SECRET must be at least 32 characters',
    });
  }

  const secretKey = new TextEncoder().encode(options.secret);

  return {
    async signCallSessionToken(input: SignCallSessionTokenInput): Promise<SignedTrackingToken> {
      const expSec = input.nowSec + input.ttlSeconds;
      const trackingToken = await new SignJWT({
        correlationId: input.correlationId,
        jurisdictionId: input.jurisdictionId,
        scope: 'tracking',
      })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(`call-session:${input.correlationId}`)
        .setIssuer(options.issuer)
        .setAudience(options.audience)
        .setIssuedAt(input.nowSec)
        .setExpirationTime(expSec)
        .sign(secretKey);

      return {
        trackingToken,
        expiresAtUnixMs: expSec * 1000,
      };
    },

    async signIncidentToken(input: SignIncidentTrackingTokenInput): Promise<SignedTrackingToken> {
      const expSec = input.nowSec + input.ttlSeconds;
      const trackingToken = await new SignJWT({
        incidentId: input.incidentId,
        correlationId: input.correlationId,
        jurisdictionId: input.jurisdictionId,
        scope: 'tracking',
      })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(`tracking:${input.incidentId}`)
        .setIssuer(options.issuer)
        .setAudience(options.audience)
        .setIssuedAt(input.nowSec)
        .setExpirationTime(expSec)
        .sign(secretKey);

      return {
        trackingToken,
        expiresAtUnixMs: expSec * 1000,
      };
    },
  };
}
