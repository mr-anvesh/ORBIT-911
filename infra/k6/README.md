# ORBIT Phase 4 k6 Load & Concurrency Tests

Scripts implement the scale and correctness gates from [Migration.md](../../Migration.md) Section 9 (Phase 4):

| Script | Endpoint | Target Gate | Key Thresholds |
|---|---|---|---|
| `gps-surge.js` | `POST /v1/responders/me/location` | 10,000 GPS pings/s | `p95 < 250ms`, `error < 1%` |
| `intake-surge.js` | `POST /v1/intake/webhooks/vapi` | 500 intake calls/min | `p95 < 500ms`, `error < 1%` |
| `tracking-ws.js` | `WS /ws/track/:incidentId?token=...` | 5,000 concurrent viewers | `connect p95 < 1000ms`, `error < 1%` |
| `double-dispatch-race.js` | `POST /v1/incidents/:id/dispatch` | 2-dispatcher race | `1 winner`, `1 conflict (409)`, `0 unexpected`, `p95 < 1000ms` |

## Prerequisites

- Install `k6` (`brew install k6` on macOS).
- Run against a staging environment or the full-stack Compose profile (`docker compose --profile app up --build`).
- Mint test cookies/tokens via `POST /v1/auth/admin/login` and `POST /v1/auth/tracking/:incidentId`.

## Running

```bash
# 1. GPS surge (10,000 req/s)
k6 run \
  -e BASE_URL=http://localhost:4000 \
  -e RESPONDER_JWT_COOKIE="orbit_admin_jwt=<RESPONDER_JWT>" \
  infra/k6/gps-surge.js

# 2. Intake surge (500 calls/min, < 500ms p95)
k6 run \
  -e BASE_URL=http://localhost:4000 \
  -e VAPI_WEBHOOK_SECRET="<SECRET_IF_ENABLED>" \
  infra/k6/intake-surge.js

# 3. Tracking WebSocket viewers (5,000 concurrent)
k6 run \
  -e WS_BASE_URL=ws://localhost:4010 \
  -e ALLOWED_ORIGIN=http://localhost:5173 \
  -e INCIDENT_ID="<INCIDENT_UUID>" \
  -e TRACKING_TOKEN="<HS256_TRACKING_JWT>" \
  infra/k6/tracking-ws.js

# 4. Double-dispatch concurrency race (< 1s p95, 1x 2xx + 1x 409)
k6 run \
  -e BASE_URL=http://localhost:4000 \
  -e INCIDENT_ID="<APPROVED_INCIDENT_UUID>" \
  -e EXPECTED_VERSION=1 \
  -e DISPATCHER_A_COOKIE="orbit_admin_jwt=<TOKEN_A>" \
  -e DISPATCHER_B_COOKIE="orbit_admin_jwt=<TOKEN_B>" \
  infra/k6/double-dispatch-race.js
```

> **Note on combined Phase 4 gate:** To simulate a Gemini outage during `intake-surge.js`, point `enrichment-worker` at an invalid/unreachable `GEMINI_API_KEY` and verify intake p95 stays `< 500ms` while incidents transition to `manual_review_required`.
