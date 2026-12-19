import ws from 'k6/ws';
import { check, fail } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * Phase 4 gate: 5,000 concurrent caller tracking WebSocket connections
 * against /ws/track/:incidentId?token=<HS256 tracking capability token>.
 *
 * Required env:
 *   INCIDENT_ID     Target incident UUID
 *   TRACKING_TOKEN  Valid HS256 capability token scoped to INCIDENT_ID
 *
 * Optional env:
 *   WS_BASE_URL     Realtime gateway origin (default: ws://localhost:4010)
 *   ALLOWED_ORIGIN  CSWSH Origin header matching ALLOWED_ORIGINS (default: http://localhost:5173)
 *   TARGET_VUS      Concurrent WS viewers (default: 5000)
 *   RAMP_UP         Ramp-up duration (default: 60s)
 *   HOLD_DURATION   Steady hold duration (default: 120s)
 *   RAMP_DOWN       Ramp-down duration (default: 30s)
 *   HOLD_MS         Per-socket lifetime in ms (default: 120000)
 */

const WS_BASE_URL = (__ENV.WS_BASE_URL || 'ws://localhost:4010').replace(/\/+$/, '');
const ALLOWED_ORIGIN = __ENV.ALLOWED_ORIGIN || 'http://localhost:5173';
const INCIDENT_ID = __ENV.INCIDENT_ID || '';
const TRACKING_TOKEN = __ENV.TRACKING_TOKEN || '';
const TARGET_VUS = Number(__ENV.TARGET_VUS || '5000');
const RAMP_UP = __ENV.RAMP_UP || '60s';
const HOLD_DURATION = __ENV.HOLD_DURATION || '120s';
const RAMP_DOWN = __ENV.RAMP_DOWN || '30s';
const HOLD_MS = Number(__ENV.HOLD_MS || '120000');

const wsConnectMs = new Trend('orbit_ws_connect_ms', true);
const wsConnectErrors = new Rate('orbit_ws_connect_error_rate');
const wsMessagesReceived = new Counter('orbit_ws_messages_received');

export const options = {
  scenarios: {
    tracking_viewers: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: RAMP_UP, target: TARGET_VUS },
        { duration: HOLD_DURATION, target: TARGET_VUS },
        { duration: RAMP_DOWN, target: 0 },
      ],
      gracefulRampDown: '15s',
    },
  },
  thresholds: {
    orbit_ws_connect_error_rate: ['rate<0.01'],
    orbit_ws_connect_ms: ['p(95)<1000'],
    checks: ['rate>0.99'],
  },
};

export function setup() {
  if (!INCIDENT_ID || !TRACKING_TOKEN) {
    fail('INCIDENT_ID and TRACKING_TOKEN env vars are required for tracking-ws.js');
  }
}

export default function () {
  const url =
    `${WS_BASE_URL}/ws/track/${encodeURIComponent(INCIDENT_ID)}` +
    `?token=${encodeURIComponent(TRACKING_TOKEN)}`;

  const startedAt = Date.now();
  const res = ws.connect(
    url,
    {
      headers: {
        Origin: ALLOWED_ORIGIN,
      },
      tags: { endpoint: 'ws_tracking' },
    },
    function (socket) {
      socket.on('open', () => {
        wsConnectMs.add(Date.now() - startedAt);
      });

      socket.on('message', () => {
        wsMessagesReceived.add(1);
      });

      socket.on('error', () => {
        wsConnectErrors.add(1);
      });

      socket.setTimeout(() => {
        socket.close();
      }, HOLD_MS);
    }
  );

  const ok = check(res, {
    'websocket upgraded (101)': (r) => r && r.status === 101,
  });
  wsConnectErrors.add(!ok);
}
