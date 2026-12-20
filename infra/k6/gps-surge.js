import http from 'k6/http';
import { check, fail } from 'k6';
import exec from 'k6/execution';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * Phase 4 gate: 10,000 GPS pings/sec against POST /v1/responders/me/location.
 *
 * Required env:
 *   BASE_URL             Target gateway origin (default: http://localhost:4000)
 *   RESPONDER_JWT_COOKIE Full Cookie header value, e.g. "orbit_admin_jwt=<token>"
 *
 * Optional env:
 *   RESPONDER_COOKIES    Comma-separated Cookie header values indexed by VU (avoids seq collisions)
 *   UNIT_IDS             Comma-separated X-Unit-Id values indexed by VU (avoids seq collisions)
 *   ALLOW_SHARED_IDENTITY Set to "true" to permit fewer identities than MAX_VUS (default: false)
 *   GPS_RATE             Requests per second (default: 10000)
 *   DURATION             Steady-state duration (default: 60s)
 *   PRE_ALLOCATED_VUS    Initial VU pool (default: 500)
 *   MAX_VUS              Upper VU cap (default: 3000)
 *   ALLOWED_ORIGIN       CSRF Origin header (default: http://localhost:5173)
 */

const BASE_URL = (__ENV.BASE_URL || 'http://localhost:4000').replace(/\/+$/, '');
const ALLOWED_ORIGIN = __ENV.ALLOWED_ORIGIN || 'http://localhost:5173';
const RESPONDER_JWT_COOKIE = __ENV.RESPONDER_JWT_COOKIE || '';
const RESPONDER_COOKIES = (__ENV.RESPONDER_COOKIES || '')
  .split(',')
  .map((value) => value.trim())
  .filter((value) => value.length > 0);
const UNIT_IDS = (__ENV.UNIT_IDS || '')
  .split(',')
  .map((value) => value.trim())
  .filter((value) => value.length > 0);
const COOKIE_POOL =
  RESPONDER_COOKIES.length > 0
    ? RESPONDER_COOKIES
    : RESPONDER_JWT_COOKIE
      ? [RESPONDER_JWT_COOKIE]
      : [];
const GPS_RATE = Number(__ENV.GPS_RATE || '10000');
const DURATION = __ENV.DURATION || '60s';
const PRE_ALLOCATED_VUS = Number(__ENV.PRE_ALLOCATED_VUS || '500');
const MAX_VUS = Number(__ENV.MAX_VUS || '3000');
const SEQ_BASE = Number(__ENV.SEQ_BASE || String(Date.now()));

const gpsLatencyMs = new Trend('orbit_gps_latency_ms', true);
const gpsAccepted = new Counter('orbit_gps_accepted_total');
const gpsErrors = new Rate('orbit_gps_error_rate');

export const options = {
  scenarios: {
    gps_surge: {
      executor: 'constant-arrival-rate',
      rate: GPS_RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: PRE_ALLOCATED_VUS,
      maxVUs: MAX_VUS,
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    orbit_gps_error_rate: ['rate<0.01'],
    orbit_gps_latency_ms: ['p(95)<250', 'p(99)<500'],
    checks: ['rate>0.99'],
  },
};

export function setup() {
  if (COOKIE_POOL.length === 0) {
    fail('RESPONDER_COOKIES (or RESPONDER_JWT_COOKIE) must contain at least one session cookie');
  }
  if (UNIT_IDS.length > 0 && COOKIE_POOL.length !== UNIT_IDS.length) {
    fail(
      `RESPONDER_COOKIES (${COOKIE_POOL.length}) and UNIT_IDS (${UNIT_IDS.length}) must have the same length`
    );
  }
  if (new Set(COOKIE_POOL).size !== COOKIE_POOL.length && __ENV.ALLOW_SHARED_IDENTITY !== 'true') {
    fail(
      'Duplicate entries detected in RESPONDER_COOKIES; set ALLOW_SHARED_IDENTITY=true to override'
    );
  }
  if (new Set(UNIT_IDS).size !== UNIT_IDS.length && __ENV.ALLOW_SHARED_IDENTITY !== 'true') {
    fail('Duplicate entries detected in UNIT_IDS; set ALLOW_SHARED_IDENTITY=true to override');
  }
  const identityPool = UNIT_IDS.length > 0 ? UNIT_IDS : COOKIE_POOL;
  if (identityPool.length < MAX_VUS && __ENV.ALLOW_SHARED_IDENTITY !== 'true') {
    fail(
      `Identity pool has ${identityPool.length} entries for MAX_VUS=${MAX_VUS}; provide at least ${MAX_VUS} unique RESPONDER_COOKIES or UNIT_IDS, or set ALLOW_SHARED_IDENTITY=true`
    );
  }
}

export default function () {
  const vuId = exec.vu.idInTest;
  const vuIndex = vuId - 1;
  // Non-overlapping monotonic sequence per VU so location-service accepts every ping in order across runs.
  const seq = SEQ_BASE + vuId * 1_000_000_000 + exec.vu.iterationInInstance + 1;

  const lat = 28.6139 + ((vuId % 100) - 50) * 0.001 + (seq % 20) * 0.0001;
  const lng = 77.209 + ((vuId % 100) - 50) * 0.001 + (seq % 20) * 0.0001;

  const payload = JSON.stringify({
    lat,
    lng,
    accuracy: 5.5,
    heading: (seq * 15) % 360,
    observedAt: new Date().toISOString(),
    seq,
  });

  const headers = {
    'Content-Type': 'application/json',
    Origin: ALLOWED_ORIGIN,
    'X-Correlation-Id': `k6-gps-${vuId}-${seq}`,
  };
  if (COOKIE_POOL.length > 0) {
    headers.Cookie = COOKIE_POOL[vuIndex % COOKIE_POOL.length];
  }
  if (UNIT_IDS.length > 0) {
    headers['X-Unit-Id'] = UNIT_IDS[vuIndex % UNIT_IDS.length];
  }

  const res = http.post(`${BASE_URL}/v1/responders/me/location`, payload, {
    headers,
    tags: { endpoint: 'responder_location_ingest' },
  });

  gpsLatencyMs.add(res.timings.duration);
  const ok = check(res, {
    'gps ping returned 2xx': (r) => r.status >= 200 && r.status < 300,
    'gps ping accepted === true': (r) => {
      if (r.status < 200 || r.status >= 300) {
        return false;
      }
      try {
        const body = JSON.parse(r.body || 'null');
        return body !== null && body.accepted === true;
      } catch {
        return false;
      }
    },
  });
  if (ok) {
    gpsAccepted.add(1);
  }
  gpsErrors.add(!ok);
}
