import http from 'k6/http';
import { check } from 'k6';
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
 *   GPS_RATE             Requests per second (default: 10000)
 *   DURATION             Steady-state duration (default: 60s)
 *   PRE_ALLOCATED_VUS    Initial VU pool (default: 500)
 *   MAX_VUS              Upper VU cap (default: 3000)
 *   ALLOWED_ORIGIN       CSRF Origin header (default: http://localhost:5173)
 */

const BASE_URL = (__ENV.BASE_URL || 'http://localhost:4000').replace(/\/+$/, '');
const ALLOWED_ORIGIN = __ENV.ALLOWED_ORIGIN || 'http://localhost:5173';
const RESPONDER_JWT_COOKIE = __ENV.RESPONDER_JWT_COOKIE || '';
const GPS_RATE = Number(__ENV.GPS_RATE || '10000');
const DURATION = __ENV.DURATION || '60s';
const PRE_ALLOCATED_VUS = Number(__ENV.PRE_ALLOCATED_VUS || '500');
const MAX_VUS = Number(__ENV.MAX_VUS || '3000');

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
  discardResponseBodies: true,
};

export default function () {
  // Monotonic sequence per VU so location-service accepts every ping in order.
  const seq = exec.vu.iterationInInstance + 1;
  const vuId = exec.vu.idInTest;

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
  if (RESPONDER_JWT_COOKIE) {
    headers.Cookie = RESPONDER_JWT_COOKIE;
  }

  const res = http.post(`${BASE_URL}/v1/responders/me/location`, payload, {
    headers,
    tags: { endpoint: 'responder_location_ingest' },
  });

  gpsLatencyMs.add(res.timings.duration);
  const ok = check(res, {
    'gps ping accepted (2xx)': (r) => r.status >= 200 && r.status < 300,
  });
  if (ok) {
    gpsAccepted.add(1);
  }
  gpsErrors.add(!ok);
}
