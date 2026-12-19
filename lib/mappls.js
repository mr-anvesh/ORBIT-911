/**
 * Mappls (MapmyIndia) API SDK Wrapper
 *
 * OAuth2 client_credentials authentication with token caching.
 * Wraps 5 core APIs:
 *   1. Reverse Geocode   — coords → address
 *   2. Distance Matrix    — multi-origin ETA/distance with traffic
 *   3. Route / Directions — polyline + turn-by-turn + ETA
 *   4. Nearby Search      — geofencing filter by radius
 *   5. Geocoding          — address → coords
 *
 * Plus a composite helper:
 *   findNearestResponder — geofence filter → distance matrix → nearest unit
 */

// ── Token cache ──────────────────────────────────────────────────────
let _cachedToken = null;
let _tokenExpiresAt = 0;

/**
 * Obtain (or reuse a cached) OAuth2 access token from Mappls.
 */
export async function getAccessToken() {
  const now = Date.now();
  if (_cachedToken && now < _tokenExpiresAt - 60_000) {
    return _cachedToken;
  }

  const clientId = process.env.MAPPLS_CLIENT_ID;
  const clientSecret = process.env.MAPPLS_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error(
      'MAPPLS_CLIENT_ID and MAPPLS_CLIENT_SECRET must be set in .env'
    );
  }

  const res = await fetch(
    'https://outpost.mappls.com/api/security/oauth/token',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: clientSecret,
      }),
    }
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Mappls token error ${res.status}: ${text}`);
  }

  const data = await res.json();
  _cachedToken = data.access_token;
  _tokenExpiresAt = now + (data.expires_in || 86400) * 1000;

  return _cachedToken;
}

// ── 1. Reverse Geocode ───────────────────────────────────────────────

/**
 * Convert latitude/longitude to a human-readable address.
 * @param {number} lat
 * @param {number} lng
 * @returns {{ formatted_address: string, area: string, city: string, state: string, pincode: string, ... }}
 */
export async function reverseGeocode(lat, lng) {
  const token = await getAccessToken();
  const url = `https://apis.mappls.com/advancedmaps/v1/${token}/rev_geocode?lat=${lat}&lng=${lng}`;

  const res = await fetch(url);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Mappls reverseGeocode error ${res.status}: ${text}`);
  }

  const data = await res.json();
  // API returns { responseCode, version, results: [{ ... }] }
  const result = data.results?.[0] || {};
  return {
    formatted_address: result.formatted_address || '',
    area: result.area || '',
    city: result.city || '',
    district: result.district || '',
    state: result.state || '',
    pincode: result.pincode || '',
    locality: result.locality || '',
    subLocality: result.subLocality || '',
    raw: result,
  };
}

// ── 2. Distance Matrix (with ETA / Traffic) ──────────────────────────

/**
 * Calculate driving distances + ETAs between origins and destinations.
 *
 * @param {{ lat: number, lng: number }[]} origins
 * @param {{ lat: number, lng: number }[]} destinations
 * @returns {{ distances: number[][], durations: number[][] }}
 *   distances in metres, durations in seconds
 */
export async function distanceMatrix(origins, destinations) {
  const token = await getAccessToken();

  // Format: lng,lat;lng,lat — origins first, then destinations
  const originStr = origins.map((o) => `${o.lng},${o.lat}`).join(';');
  const destStr = destinations.map((d) => `${d.lng},${d.lat}`).join(';');
  const coords = `${originStr};${destStr}`;

  // sources: indices of origins, destinations: indices of destinations
  const srcIndices = origins.map((_, i) => i).join(';');
  const dstIndices = destinations
    .map((_, i) => i + origins.length)
    .join(';');

  const url =
    `https://apis.mappls.com/advancedmaps/v1/${token}/distance_matrix/driving/${coords}` +
    `?sources=${srcIndices}&destinations=${dstIndices}&rtype=1`;
  // rtype=1 = optimal route considering traffic

  const res = await fetch(url);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Mappls distanceMatrix error ${res.status}: ${text}`);
  }

  const data = await res.json();

  // data.results.distances = 2D array [origins][destinations] in metres
  // data.results.durations = 2D array [origins][destinations] in seconds
  return {
    distances: data.results?.distances || [],
    durations: data.results?.durations || [],
    status: data.responseCode,
  };
}

// ── 3. Route / Directions (with ETA / Traffic) ───────────────────────

/**
 * Get driving route between two points.
 *
 * @param {{ lat: number, lng: number }} start
 * @param {{ lat: number, lng: number }} end
 * @returns {{ distance: number, duration: number, geometry: string, steps: object[] }}
 */
export async function getRoute(start, end) {
  const token = await getAccessToken();

  const coords = `${start.lng},${start.lat};${end.lng},${end.lat}`;
  const url =
    `https://apis.mappls.com/advancedmaps/v1/${token}/route_adv/driving/${coords}` +
    `?geometries=polyline&overview=full&steps=true&region=IND&rtype=1&alternatives=false`;

  const res = await fetch(url);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Mappls route error ${res.status}: ${text}`);
  }

  const data = await res.json();
  const route = data.routes?.[0] || {};

  return {
    distance: route.distance || 0, // metres
    duration: route.duration || 0, // seconds
    geometry: route.geometry || '', // encoded polyline
    steps: route.legs?.[0]?.steps || [],
    raw: route,
  };
}

// ── 4. Nearby Search (Geofencing Filter) ─────────────────────────────

/**
 * Search for nearby places (used as a geofence filter).
 *
 * @param {number} lat
 * @param {number} lng
 * @param {string} keyword  — e.g. "police station", "hospital", "fire station"
 * @param {number} [radius=10000]  — radius in metres (default 10 km)
 * @returns {{ suggestedLocations: object[] }}
 */
export async function nearbySearch(lat, lng, keyword, radius = 10000) {
  const token = await getAccessToken();

  const url =
    `https://apis.mappls.com/advancedmaps/v1/${token}/nearby_search/json` +
    `?keyword=${encodeURIComponent(keyword)}&refLocation=${lat},${lng}` +
    `&radius=${radius}&region=IND`;

  const res = await fetch(url);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Mappls nearbySearch error ${res.status}: ${text}`);
  }

  const data = await res.json();
  return {
    suggestedLocations: data.suggestedLocations || [],
  };
}

// ── 5. Geocoding (Address → Coordinates) ─────────────────────────────

/**
 * Convert an address string to geographic coordinates.
 *
 * @param {string} address
 * @returns {{ lat: number, lng: number, formatted_address: string, eLoc: string }}
 */
export async function geocode(address) {
  const token = await getAccessToken();

  const url = `https://apis.mappls.com/advancedmaps/v1/${token}/geo_code?addr=${encodeURIComponent(
    address
  )}&region=IND`;

  const res = await fetch(url);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Mappls geocode error ${res.status}: ${text}`);
  }

  const data = await res.json();
  const result = data.copResults?.[0] || {};
  return {
    lat: parseFloat(result.latitude) || 0,
    lng: parseFloat(result.longitude) || 0,
    formatted_address: result.formattedAddress || '',
    eLoc: result.eLoc || '',
    raw: result,
  };
}

// ── Composite: Find Nearest Responder ────────────────────────────────

/**
 * Geofence filter → Distance Matrix → return the single nearest on-duty
 * responder to the incident location for a given service type.
 *
 * @param {{ lat: number, lng: number }} incidentLocation
 * @param {Array<{ unit_id: string, service_type: string, phone_number: string, location: { lat: number, lng: number }, status: string }>} responders
 * @param {string} serviceType — 'police' | 'ambulance' | 'fire'
 * @param {number} [radiusMetres=25000] — geofence radius in metres
 * @returns {{ responder: object, distance: number, duration: number, route: object } | null}
 */
export async function findNearestResponder(
  incidentLocation,
  responders,
  serviceType,
  radiusMetres = 25000
) {
  // 1. Filter by service type and on-duty status
  const candidates = responders.filter(
    (r) =>
      r.service_type === serviceType &&
      (r.status === 'on-duty') &&
      r.location?.lat &&
      r.location?.lng
  );

  if (candidates.length === 0) return null;

  // 2. Geofence filter — only keep responders within radius
  const geofenced = candidates.filter((r) => {
    const dist = haversineDistance(
      incidentLocation.lat,
      incidentLocation.lng,
      r.location.lat,
      r.location.lng
    );
    return dist <= radiusMetres;
  });

  const pool = geofenced.length > 0 ? geofenced : candidates;

  if (pool.length === 0) return null;

  // 3. Distance Matrix — all pool members as origins → incident as destination
  try {
    const origins = pool.map((r) => r.location);
    const destinations = [incidentLocation];

    const matrix = await distanceMatrix(origins, destinations);

    // Find the origin with shortest duration
    let bestIdx = 0;
    let bestDuration = Infinity;
    let bestDistance = Infinity;

    for (let i = 0; i < pool.length; i++) {
      const dur = matrix.durations?.[i]?.[0] ?? Infinity;
      const dst = matrix.distances?.[i]?.[0] ?? Infinity;
      if (dur < bestDuration) {
        bestDuration = dur;
        bestDistance = dst;
        bestIdx = i;
      }
    }

    const bestResponder = pool[bestIdx];

    // 4. Get the actual route for the best responder
    const route = await getRoute(bestResponder.location, incidentLocation);

    return {
      responder: bestResponder,
      distance: bestDistance,     // metres
      duration: bestDuration,     // seconds
      route,
    };
  } catch (error) {
    console.error('[Mappls] findNearestResponder error:', error);
    // Fallback: return the first candidate without distance info
    return {
      responder: pool[0],
      distance: null,
      duration: null,
      route: null,
    };
  }
}

// ── Utility: Haversine distance (metres) ─────────────────────────────

function haversineDistance(lat1, lon1, lat2, lon2) {
  const R = 6371000; // Earth's radius in metres
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
