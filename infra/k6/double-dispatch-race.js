import http from 'k6/http';
import { check, fail } from 'k6';
import { Counter, Trend } from 'k6/metrics';

/**
 * Phase 4 concurrency gate: 2 dispatchers racing to dispatch the same incident/unit.
 * Asserts zero double-dispatch (exactly 1 reserved winner; loser either gets 409 or
 * returns 2xx with a non-empty coverage array where every entry has status no_unit_available)
 * and < 1s p95 latency.
 *
 * Required env:
 *   INCIDENT_ID             Approved incident UUID ready for dispatch
 *   DISPATCHER_A_COOKIE     Cookie header for dispatcher A, e.g. "orbit_admin_jwt=<token>"
 *   DISPATCHER_B_COOKIE     Cookie header for dispatcher B, e.g. "orbit_admin_jwt=<token>"
 *
 * Optional env:
 *   BASE_URL                Target gateway origin (default: http://localhost:4000)
 *   ALLOWED_ORIGIN          CSRF Origin header (default: http://localhost:5173)
 *   EXPECTED_VERSION        Incident OCC version (default: 1)
 *   SERVICE_TYPE            Single service type to contend on (default: ambulance)
 */

const BASE_URL = (__ENV.BASE_URL || 'http://localhost:4000').replace(/\/+$/, '');
const ALLOWED_ORIGIN = __ENV.ALLOWED_ORIGIN || 'http://localhost:5173';
const INCIDENT_ID = __ENV.INCIDENT_ID || '';
const DISPATCHER_A_COOKIE = __ENV.DISPATCHER_A_COOKIE || '';
const DISPATCHER_B_COOKIE = __ENV.DISPATCHER_B_COOKIE || '';
const EXPECTED_VERSION = Number(__ENV.EXPECTED_VERSION || '1');
const SERVICE_TYPE = __ENV.SERVICE_TYPE || 'ambulance';

const dispatchLatencyMs = new Trend('orbit_dispatch_latency_ms', true);
const dispatchWinners = new Counter('orbit_dispatch_winners');
const dispatchConflicts = new Counter('orbit_dispatch_conflicts');
const dispatchUnexpected = new Counter('orbit_dispatch_unexpected');

export const options = {
  scenarios: {
    double_dispatch_race: {
      executor: 'per-vu-iterations',
      vus: 1,
      iterations: 1,
    },
  },
  thresholds: {
    orbit_dispatch_latency_ms: ['p(95)<1000'],
    orbit_dispatch_winners: ['count==1'],
    orbit_dispatch_conflicts: ['count==1'],
    orbit_dispatch_unexpected: ['count==0'],
    checks: ['rate==1'],
  },
};

export function setup() {
  if (!INCIDENT_ID || !DISPATCHER_A_COOKIE || !DISPATCHER_B_COOKIE) {
    fail(
      'INCIDENT_ID, DISPATCHER_A_COOKIE, and DISPATCHER_B_COOKIE are required for double-dispatch-race.js'
    );
  }
}

export default function () {
  const url = `${BASE_URL}/v1/incidents/${encodeURIComponent(INCIDENT_ID)}/dispatch`;
  const runStamp = Date.now();

  const bodyA = JSON.stringify({
    services: [SERVICE_TYPE],
    expectedIncidentVersion: EXPECTED_VERSION,
    idempotencyKey: `k6-race-a-${runStamp}`,
  });
  const bodyB = JSON.stringify({
    services: [SERVICE_TYPE],
    expectedIncidentVersion: EXPECTED_VERSION,
    idempotencyKey: `k6-race-b-${runStamp}`,
  });

  // Fire both requests concurrently in a single batch to maximize lock contention.
  const responses = http.batch([
    [
      'POST',
      url,
      bodyA,
      {
        headers: {
          'Content-Type': 'application/json',
          Origin: ALLOWED_ORIGIN,
          Cookie: DISPATCHER_A_COOKIE,
          'Idempotency-Key': `k6-race-a-${runStamp}`,
          'X-Correlation-Id': `k6-race-a-${runStamp}`,
        },
        tags: { actor: 'dispatcher_a' },
      },
    ],
    [
      'POST',
      url,
      bodyB,
      {
        headers: {
          'Content-Type': 'application/json',
          Origin: ALLOWED_ORIGIN,
          Cookie: DISPATCHER_B_COOKIE,
          'Idempotency-Key': `k6-race-b-${runStamp}`,
          'X-Correlation-Id': `k6-race-b-${runStamp}`,
        },
        tags: { actor: 'dispatcher_b' },
      },
    ],
  ]);

  let winners = 0;
  let conflicts = 0;

  for (const res of responses) {
    dispatchLatencyMs.add(res.timings.duration);
    if (res.status >= 200 && res.status < 300) {
      let body = null;
      try {
        body = JSON.parse(res.body || 'null');
      } catch {
        dispatchUnexpected.add(1);
        continue;
      }
      if (!body || !Array.isArray(body.coverage) || body.coverage.length === 0) {
        dispatchUnexpected.add(1);
        continue;
      }
      const coverage = body.coverage;
      const allValidStatuses = coverage.every(
        (c) => c && (c.status === 'reserved' || c.status === 'no_unit_available')
      );
      if (!allValidStatuses) {
        dispatchUnexpected.add(1);
        continue;
      }
      const reservedCount = coverage.filter((c) => c.status === 'reserved').length;
      const noUnitCount = coverage.filter((c) => c.status === 'no_unit_available').length;
      if (reservedCount === 1) {
        winners += 1;
        dispatchWinners.add(1);
      } else if (reservedCount === 0 && noUnitCount === coverage.length) {
        conflicts += 1;
        dispatchConflicts.add(1);
      } else {
        dispatchUnexpected.add(1);
      }
    } else if (res.status === 409) {
      conflicts += 1;
      dispatchConflicts.add(1);
    } else {
      dispatchUnexpected.add(1);
    }
  }

  check(responses, {
    'exactly one dispatch reserved a unit': () => winners === 1,
    'exactly one dispatch conflicted or saw no unit available': () => conflicts === 1,
  });
}
