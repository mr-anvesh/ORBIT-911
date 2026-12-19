import type { Logger } from '@orbit/observability';
import {
  DEFAULT_GEO_CACHE_TTL_SECONDS,
  getCachedGeocode,
  hashGeoQuery,
  setCachedGeocode,
  type CacheRedisClient,
} from '@orbit/redis';
import { z } from 'zod';
import { CircuitBreaker, CircuitBreakerOpenError } from '../utils/circuit-breaker.js';
import type { FetchFn } from './ai-classifier.js';

const GOOGLE_GEOCODE_API_URL = 'https://maps.googleapis.com/maps/api/geocode/json';
const DEFAULT_REQUEST_TIMEOUT_MS = 8_000;

const GoogleGeocodeResponseSchema = z.object({
  status: z.string(),
  error_message: z.string().optional(),
  results: z
    .array(
      z.object({
        formatted_address: z.string().min(1),
        geometry: z.object({
          location: z.object({
            lat: z.number().finite().min(-90).max(90),
            lng: z.number().finite().min(-180).max(180),
          }),
        }),
      })
    )
    .optional(),
});

export interface GeocodedLocation {
  readonly lat: number;
  readonly lng: number;
  readonly address: string;
}

export type GeocodeCacheClient = Pick<CacheRedisClient, 'get' | 'setex'>;

export interface GeocoderOptions {
  readonly apiKey?: string;
  readonly cache?: GeocodeCacheClient;
  readonly cacheTtlSeconds?: number;
  readonly breaker?: CircuitBreaker;
  readonly fetchFn?: FetchFn;
  readonly requestTimeoutMs?: number;
  readonly logger?: Logger;
}

/**
 * Google Maps Geocoding API client protected by a circuit breaker and optional Redis cache
 * keyed by `orbit:cache:geo:{hash}`.
 */
export class GeocoderService {
  private readonly apiKey: string | undefined;
  private readonly cache: GeocodeCacheClient | undefined;
  private readonly cacheTtlSeconds: number;
  private readonly breaker: CircuitBreaker;
  private readonly fetchFn: FetchFn;
  private readonly requestTimeoutMs: number;
  private readonly logger: Logger | undefined;

  public constructor(options: GeocoderOptions = {}) {
    this.apiKey = options.apiKey;
    this.cache = options.cache;
    this.cacheTtlSeconds = options.cacheTtlSeconds ?? DEFAULT_GEO_CACHE_TTL_SECONDS;
    this.breaker = options.breaker ?? new CircuitBreaker({ name: 'google_maps_geocoding' });
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.logger = options.logger;
  }

  public async geocodeAddress(address: string): Promise<GeocodedLocation | null> {
    const trimmed = address.trim();
    if (trimmed.length === 0) {
      return null;
    }

    const cacheHash = hashGeoQuery(`addr:${trimmed}`);
    const params = new URLSearchParams({ address: trimmed });
    return this.resolveWithCache(cacheHash, params);
  }

  public async reverseGeocode(lat: number, lng: number): Promise<GeocodedLocation | null> {
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      return null;
    }
    if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
      return null;
    }

    const roundedLat = lat.toFixed(5);
    const roundedLng = lng.toFixed(5);
    const cacheHash = hashGeoQuery(`rev:${roundedLat},${roundedLng}`);
    const params = new URLSearchParams({ latlng: `${lat},${lng}` });
    return this.resolveWithCache(cacheHash, params);
  }

  private async resolveWithCache(
    cacheHash: string,
    queryParams: URLSearchParams
  ): Promise<GeocodedLocation | null> {
    if (this.cache !== undefined) {
      try {
        const cached = await getCachedGeocode(this.cache, cacheHash);
        if (cached !== null) {
          const address = cached.formattedAddress ?? cached.location.address;
          if (address !== undefined && address.length > 0) {
            return {
              lat: cached.location.lat,
              lng: cached.location.lng,
              address,
            };
          }
        }
      } catch (error) {
        this.logger?.warn({ err: error, cacheHash }, 'Geocode cache read failed');
      }
    }

    if (this.apiKey === undefined) {
      return null;
    }

    let resolved: GeocodedLocation | null;
    try {
      resolved = await this.breaker.execute(() =>
        this.fetchGoogleGeocode(this.apiKey ?? '', queryParams)
      );
    } catch (error) {
      const reason =
        error instanceof CircuitBreakerOpenError
          ? 'circuit breaker open'
          : error instanceof Error
            ? error.message
            : String(error);
      this.logger?.warn(
        { provider: 'google_maps_geocoding', reason, state: this.breaker.getState() },
        'Google Maps geocoding request failed'
      );
      return null;
    }

    if (resolved !== null && this.cache !== undefined) {
      try {
        await setCachedGeocode(
          this.cache,
          cacheHash,
          {
            location: {
              lat: resolved.lat,
              lng: resolved.lng,
              address: resolved.address,
              source: 'google_maps',
            },
            formattedAddress: resolved.address,
            cachedAt: new Date().toISOString(),
          },
          this.cacheTtlSeconds
        );
      } catch (error) {
        this.logger?.warn({ err: error, cacheHash }, 'Geocode cache write failed');
      }
    }

    return resolved;
  }

  private async fetchGoogleGeocode(
    apiKey: string,
    queryParams: URLSearchParams
  ): Promise<GeocodedLocation | null> {
    const url = new URL(GOOGLE_GEOCODE_API_URL);
    for (const [key, value] of queryParams.entries()) {
      url.searchParams.set(key, value);
    }
    url.searchParams.set('key', apiKey);

    const response = await this.fetchFn(url.toString(), {
      method: 'GET',
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });

    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`HTTP ${response.status}: ${detail.slice(0, 200)}`);
    }

    const parsed = GoogleGeocodeResponseSchema.parse(await response.json());
    if (parsed.status === 'ZERO_RESULTS') {
      return null;
    }
    if (parsed.status !== 'OK') {
      const detail = parsed.error_message ? `: ${parsed.error_message}` : '';
      throw new Error(`Google Maps Geocoding status ${parsed.status}${detail}`);
    }

    const first = parsed.results?.[0];
    if (first === undefined) {
      return null;
    }

    return {
      lat: first.geometry.location.lat,
      lng: first.geometry.location.lng,
      address: first.formatted_address,
    };
  }
}
