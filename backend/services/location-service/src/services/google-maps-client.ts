import { z } from 'zod';
import { DomainError, type Coordinates } from '@orbit/contracts';
import { CircuitBreaker, type CircuitBreakerState } from '../utils/circuit-breaker.js';

export const DEFAULT_ROUTES_API_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes';
export const DEFAULT_PLACES_API_URL = 'https://places.googleapis.com/v1/places:searchNearby';

export type FetchFn = typeof fetch;

const ComputeRoutesResponseSchema = z.object({
  routes: z
    .array(
      z.object({
        duration: z.string().optional(),
        distanceMeters: z.number().finite().nonnegative().optional(),
        polyline: z
          .object({
            encodedPolyline: z.string().optional(),
          })
          .optional(),
      })
    )
    .optional(),
});

const NearbyPlacesResponseSchema = z.object({
  places: z
    .array(
      z.object({
        id: z.string().optional(),
        displayName: z
          .object({
            text: z.string().optional(),
          })
          .optional(),
        formattedAddress: z.string().optional(),
        location: z
          .object({
            latitude: z.number().finite().min(-90).max(90),
            longitude: z.number().finite().min(-180).max(180),
          })
          .optional(),
        types: z.array(z.string()).optional(),
      })
    )
    .optional(),
});

export interface GoogleMapsClientOptions {
  readonly apiKey?: string;
  readonly fetchFn?: FetchFn;
  readonly timeoutMs?: number;
  readonly circuitBreaker?: CircuitBreaker;
  readonly failureThreshold?: number;
  readonly cooldownMs?: number;
  readonly nowMs?: () => number;
  readonly routesApiUrl?: string;
  readonly placesApiUrl?: string;
}

export interface ComputeRoutesParams {
  readonly origin: Coordinates;
  readonly destination: Coordinates;
  readonly includePolyline?: boolean;
}

export interface ComputeRoutesResult {
  readonly durationSeconds: number;
  readonly distanceMeters: number;
  readonly encodedPolyline?: string;
}

export interface NearbyPlacesParams {
  readonly lat: number;
  readonly lng: number;
  readonly radiusMeters: number;
  readonly includedTypes?: readonly string[];
  readonly maxResultCount?: number;
}

export interface NearbyPlace {
  readonly id: string;
  readonly displayName: string;
  readonly formattedAddress: string;
  readonly location: Coordinates;
  readonly types: readonly string[];
}

export interface NearbyPlacesResult {
  readonly places: readonly NearbyPlace[];
}

function parseGoogleDurationSeconds(raw: string | undefined): number {
  if (raw === undefined) {
    throw new DomainError({
      code: 'PROVIDER_UNAVAILABLE',
      message: 'Google Maps Routes API returned a route without duration',
    });
  }
  const match = /^([0-9]+(?:\.[0-9]+)?)s$/.exec(raw.trim());
  if (match === null || match[1] === undefined) {
    throw new DomainError({
      code: 'PROVIDER_UNAVAILABLE',
      message: `Unexpected Google Maps duration format: ${raw}`,
    });
  }
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new DomainError({
      code: 'PROVIDER_UNAVAILABLE',
      message: `Invalid Google Maps duration value: ${raw}`,
    });
  }
  return Math.round(seconds);
}

/**
 * HTTP client for Google Maps Platform Routes API (`computeRoutes`) and Places API New
 * (`places:searchNearby`), guarded by a circuit breaker with no fake key fallbacks.
 */
export class GoogleMapsClient {
  private readonly apiKey: string | undefined;
  private readonly fetchFn: FetchFn;
  private readonly timeoutMs: number;
  private readonly circuitBreaker: CircuitBreaker;
  private readonly routesApiUrl: string;
  private readonly placesApiUrl: string;

  public constructor(options: GoogleMapsClientOptions = {}) {
    const trimmedKey = options.apiKey?.trim();
    this.apiKey = trimmedKey !== undefined && trimmedKey.length > 0 ? trimmedKey : undefined;
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.routesApiUrl = options.routesApiUrl ?? DEFAULT_ROUTES_API_URL;
    this.placesApiUrl = options.placesApiUrl ?? DEFAULT_PLACES_API_URL;
    this.circuitBreaker =
      options.circuitBreaker ??
      new CircuitBreaker({
        failureThreshold: options.failureThreshold ?? 3,
        cooldownMs: options.cooldownMs ?? 30_000,
        ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
      });
  }

  public get isConfigured(): boolean {
    return this.apiKey !== undefined;
  }

  public getCircuitState(): CircuitBreakerState {
    return this.circuitBreaker.getState();
  }

  public async computeRoutes(params: ComputeRoutesParams): Promise<ComputeRoutesResult> {
    const apiKey = this.requireApiKey();
    const fieldMask = params.includePolyline
      ? 'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline'
      : 'routes.duration,routes.distanceMeters';

    return this.circuitBreaker.execute(async () => {
      const response = await this.postJson(
        this.routesApiUrl,
        apiKey,
        fieldMask,
        {
          origin: {
            location: {
              latLng: { latitude: params.origin.lat, longitude: params.origin.lng },
            },
          },
          destination: {
            location: {
              latLng: { latitude: params.destination.lat, longitude: params.destination.lng },
            },
          },
          travelMode: 'DRIVE',
          routingPreference: 'TRAFFIC_AWARE',
        },
        'Routes API'
      );

      const parsed = ComputeRoutesResponseSchema.safeParse(response);
      if (!parsed.success) {
        throw new DomainError({
          code: 'PROVIDER_UNAVAILABLE',
          message: 'Malformed Google Maps Routes API response',
          cause: parsed.error,
        });
      }

      const route = parsed.data.routes?.[0];
      if (route === undefined) {
        throw new DomainError({
          code: 'PROVIDER_UNAVAILABLE',
          message: 'Google Maps Routes API returned no routes',
        });
      }

      const durationSeconds = parseGoogleDurationSeconds(route.duration);
      const distanceMeters = Math.round(route.distanceMeters ?? 0);
      const encodedPolyline = route.polyline?.encodedPolyline;

      return {
        durationSeconds,
        distanceMeters,
        ...(encodedPolyline !== undefined && encodedPolyline.length > 0 ? { encodedPolyline } : {}),
      };
    });
  }

  public async nearbyPlaces(params: NearbyPlacesParams): Promise<NearbyPlacesResult> {
    const apiKey = this.requireApiKey();
    const fieldMask =
      'places.id,places.displayName,places.formattedAddress,places.location,places.types';

    const body: Record<string, unknown> = {
      locationRestriction: {
        circle: {
          center: { latitude: params.lat, longitude: params.lng },
          radius: params.radiusMeters,
        },
      },
      maxResultCount: params.maxResultCount ?? 10,
      ...(params.includedTypes !== undefined && params.includedTypes.length > 0
        ? { includedTypes: [...params.includedTypes] }
        : {}),
    };

    return this.circuitBreaker.execute(async () => {
      const response = await this.postJson(
        this.placesApiUrl,
        apiKey,
        fieldMask,
        body,
        'Places API'
      );

      const parsed = NearbyPlacesResponseSchema.safeParse(response);
      if (!parsed.success) {
        throw new DomainError({
          code: 'PROVIDER_UNAVAILABLE',
          message: 'Malformed Google Maps Places API response',
          cause: parsed.error,
        });
      }

      const places: NearbyPlace[] = [];
      for (const raw of parsed.data.places ?? []) {
        if (raw.location === undefined) {
          continue;
        }
        places.push({
          id: raw.id ?? '',
          displayName: raw.displayName?.text ?? '',
          formattedAddress: raw.formattedAddress ?? '',
          location: {
            lat: raw.location.latitude,
            lng: raw.location.longitude,
          },
          types: raw.types ?? [],
        });
      }

      return { places };
    });
  }

  private requireApiKey(): string {
    if (this.apiKey === undefined) {
      throw new DomainError({
        code: 'PROVIDER_UNAVAILABLE',
        message: 'GOOGLE_MAPS_API_KEY is not configured',
      });
    }
    return this.apiKey;
  }

  private async postJson(
    url: string,
    apiKey: string,
    fieldMask: string,
    body: Record<string, unknown>,
    apiLabel: string
  ): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': fieldMask,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new DomainError({
          code: 'PROVIDER_UNAVAILABLE',
          message: `Google Maps ${apiLabel} request failed with HTTP ${res.status}`,
        });
      }

      return (await res.json()) as unknown;
    } catch (error) {
      if (error instanceof DomainError) {
        throw error;
      }
      throw new DomainError({
        code: 'PROVIDER_UNAVAILABLE',
        message: `Google Maps ${apiLabel} request failed`,
        cause: error,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Standalone helper wrapping `GoogleMapsClient.nearbyPlaces` for future proto/gateway wiring.
 */
export async function nearbyPlaces(
  client: Pick<GoogleMapsClient, 'nearbyPlaces'>,
  params: NearbyPlacesParams
): Promise<NearbyPlacesResult> {
  return client.nearbyPlaces(params);
}
