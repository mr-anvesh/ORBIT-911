import { NextResponse } from 'next/server';
import {
  reverseGeocode,
  distanceMatrix,
  getRoute,
  nearbySearch,
  geocode,
} from '@/lib/mappls';

/**
 * POST /api/mappls
 *
 * Server-side proxy for Mappls API calls.
 * Keeps API keys on the server; the client sends:
 *   { action: string, params: object }
 *
 * Actions:
 *   reverseGeocode  — { lat, lng }
 *   distanceMatrix  — { origins: [{lat,lng}], destinations: [{lat,lng}] }
 *   getRoute        — { start: {lat,lng}, end: {lat,lng} }
 *   nearbySearch    — { lat, lng, keyword, radius? }
 *   geocode         — { address }
 */
export async function POST(request) {
  try {
    const { action, params } = await request.json();

    if (!action || !params) {
      return NextResponse.json(
        { error: 'Missing action or params' },
        { status: 400 }
      );
    }

    let result;

    switch (action) {
      case 'reverseGeocode':
        if (!params.lat || !params.lng) {
          return NextResponse.json(
            { error: 'lat and lng are required' },
            { status: 400 }
          );
        }
        result = await reverseGeocode(params.lat, params.lng);
        break;

      case 'distanceMatrix':
        if (!params.origins || !params.destinations) {
          return NextResponse.json(
            { error: 'origins and destinations arrays are required' },
            { status: 400 }
          );
        }
        result = await distanceMatrix(params.origins, params.destinations);
        break;

      case 'getRoute':
        if (!params.start || !params.end) {
          return NextResponse.json(
            { error: 'start and end coordinates are required' },
            { status: 400 }
          );
        }
        result = await getRoute(params.start, params.end);
        break;

      case 'nearbySearch':
        if (!params.lat || !params.lng || !params.keyword) {
          return NextResponse.json(
            { error: 'lat, lng, and keyword are required' },
            { status: 400 }
          );
        }
        result = await nearbySearch(
          params.lat,
          params.lng,
          params.keyword,
          params.radius || 10000
        );
        break;

      case 'geocode':
        if (!params.address) {
          return NextResponse.json(
            { error: 'address is required' },
            { status: 400 }
          );
        }
        result = await geocode(params.address);
        break;

      default:
        return NextResponse.json(
          { error: `Unknown action: ${action}` },
          { status: 400 }
        );
    }

    return NextResponse.json({ success: true, result });
  } catch (error) {
    console.error('[Mappls Proxy] Error:', error);
    return NextResponse.json(
      { error: 'Mappls API call failed', details: error.message },
      { status: 500 }
    );
  }
}
