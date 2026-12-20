import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * Phase 4 gate: 500 intake calls/min with < 500ms p95 latency
 * against POST /v1/intake/webhooks/vapi (including during simulated AI outage).
 *
 * Optional env:
 *   BASE_URL            Target gateway origin (default: http://localhost:4000)
 *   VAPI_WEBHOOK_SECRET Sent as X-Vapi-Secret when configured on gateway
 *   INTAKE_PER_MIN      Intake webhook rate per minute (default: 500)
 *   DURATION            Steady-state duration (default: 3m)
 *   PRE_ALLOCATED_VUS   Initial VU pool (default: 40)
 *   MAX_VUS             Upper VU cap (default: 200)
 */

const BASE_URL = (__ENV.BASE_URL || 'http://localhost:4000').replace(/\/+$/, '');
const VAPI_WEBHOOK_SECRET = __ENV.VAPI_WEBHOOK_SECRET || '';
const JURISDICTION_ID = __ENV.JURISDICTION_ID || '';
const INTAKE_PER_MIN = Number(__ENV.INTAKE_PER_MIN || '500');
const DURATION = __ENV.DURATION || '3m';
const PRE_ALLOCATED_VUS = Number(__ENV.PRE_ALLOCATED_VUS || '40');
const MAX_VUS = Number(__ENV.MAX_VUS || '200');

const intakeLatencyMs = new Trend('orbit_intake_latency_ms', true);
const intakeAccepted = new Counter('orbit_intake_accepted_total');
const intakeErrors = new Rate('orbit_intake_error_rate');

export const options = {
  scenarios: {
    intake_surge: {
      executor: 'constant-arrival-rate',
      rate: INTAKE_PER_MIN,
      timeUnit: '1m',
      duration: DURATION,
      preAllocatedVUs: PRE_ALLOCATED_VUS,
      maxVUs: MAX_VUS,
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    orbit_intake_error_rate: ['rate<0.01'],
    orbit_intake_latency_ms: ['p(95)<500', 'p(99)<1000'],
    checks: ['rate>0.99'],
  },
};

export default function () {
  const iteration = exec.scenario.iterationInTest + 1;
  const runStamp = Date.now();
  const callId = `k6-call-${runStamp}-${iteration}`;
  const correlationId = `k6-corr-${runStamp}-${iteration}`;

  const payload = JSON.stringify({
    correlationId,
    message: {
      type: 'end-of-call-report',
      call: {
        id: callId,
        customer: {
          number: `+155501${String(iteration % 10000).padStart(4, '0')}`,
        },
        metadata: {
          source: 'k6-phase4-intake-surge',
          ...(JURISDICTION_ID ? { jurisdictionId: JURISDICTION_ID } : {}),
        },
      },
      summary: 'Simulated Phase 4 emergency intake call under regional surge.',
      artifact: {
        transcript:
          'Caller reports a multi-vehicle collision with injuries at Sector 14 main intersection.',
      },
    },
  });

  const headers = {
    'Content-Type': 'application/json',
    'X-Correlation-Id': correlationId,
  };
  if (VAPI_WEBHOOK_SECRET) {
    headers['X-Vapi-Secret'] = VAPI_WEBHOOK_SECRET;
  }

  const res = http.post(`${BASE_URL}/v1/intake/webhooks/vapi`, payload, {
    headers,
    tags: { endpoint: 'intake_vapi_webhook' },
  });

  intakeLatencyMs.add(res.timings.duration);
  const ok = check(res, {
    'intake persisted (2xx)': (r) => r.status >= 200 && r.status < 300,
    'intake latency under 500ms': (r) => r.timings.duration < 500,
  });
  if (ok) {
    intakeAccepted.add(1);
  }
  intakeErrors.add(!ok);
}
