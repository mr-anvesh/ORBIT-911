import type { Coordinates } from '@orbit/contracts';

export const EARTH_RADIUS_METERS = 6_371_000;
export const DEFAULT_FALLBACK_SPEED_MPS = 11.11; // ~40 km/h urban response average
export const DEFAULT_FALLBACK_ROAD_FACTOR = 1.3;

export interface ApproximateEtaOptions {
  readonly speedMps?: number;
  readonly roadFactor?: number;
}

export interface ApproximateRouteEstimate {
  readonly distanceMeters: number;
  readonly durationSeconds: number;
}

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

/**
 * Computes the great-circle distance in meters between two WGS84 coordinates.
 */
export function haversineDistanceMeters(origin: Coordinates, destination: Coordinates): number {
  const deltaLat = toRadians(destination.lat - origin.lat);
  const deltaLng = toRadians(destination.lng - origin.lng);
  const originLatRad = toRadians(origin.lat);
  const destLatRad = toRadians(destination.lat);

  const sinHalfLat = Math.sin(deltaLat / 2);
  const sinHalfLng = Math.sin(deltaLng / 2);
  const a =
    sinHalfLat * sinHalfLat +
    Math.cos(originLatRad) * Math.cos(destLatRad) * sinHalfLng * sinHalfLng;
  const clamped = Math.min(1, Math.max(0, a));
  const centralAngle = 2 * Math.atan2(Math.sqrt(clamped), Math.sqrt(1 - clamped));

  return EARTH_RADIUS_METERS * centralAngle;
}

/**
 * Estimates road distance (meters) and ETA (seconds) from straight-line distance
 * when Google Maps Routes API is unconfigured or its circuit breaker is open.
 */
export function estimateApproximateRoute(
  origin: Coordinates,
  destination: Coordinates,
  options: ApproximateEtaOptions = {}
): ApproximateRouteEstimate {
  const speedMps = options.speedMps ?? DEFAULT_FALLBACK_SPEED_MPS;
  const roadFactor = options.roadFactor ?? DEFAULT_FALLBACK_ROAD_FACTOR;

  if (!Number.isFinite(speedMps) || speedMps <= 0) {
    throw new RangeError('speedMps must be a positive finite number');
  }
  if (!Number.isFinite(roadFactor) || roadFactor <= 0) {
    throw new RangeError('roadFactor must be a positive finite number');
  }

  const straightLineMeters = haversineDistanceMeters(origin, destination);
  const distanceMeters = Math.round(straightLineMeters * roadFactor);
  const durationSeconds =
    distanceMeters === 0 ? 0 : Math.max(1, Math.round(distanceMeters / speedMps));

  return {
    distanceMeters,
    durationSeconds,
  };
}
