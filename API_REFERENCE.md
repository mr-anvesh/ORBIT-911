# ORBIT 2.0 API reference

This reference covers the implemented Express API Gateway (`backend/gateway`), the WebSocket server (`backend/services/realtime-gateway`), and the internal gRPC services (`backend/packages/proto`).

## Base URLs

- REST API Gateway default: `http://localhost:4000` (versioned routes under `/v1`).
- Realtime WebSocket Gateway default: `ws://localhost:4010` (upgrade routes under `/ws`).
- Internal gRPC services: `127.0.0.1:50051` through `127.0.0.1:50055` (configurable via `*_SERVICE_ADDR`).

## Operational endpoints

Both `backend/gateway` (`:4000`) and `realtime-gateway` (`:4010`) expose the same operational HTTP routes outside `/v1`:

| Method | Path       | Response                                                                                                                                                                |
| ------ | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/healthz` | `200` with `{ "status": "ok", "service": "<service-name>" }`.                                                                                                           |
| `GET`  | `/readyz`  | `200` when dependencies are ready or `503` when not ready. Gateway includes `{ "status", "checks" }`; realtime gateway includes `{ "status", "connections", "rooms" }`. |
| `GET`  | `/metrics` | `200` Prometheus text exposition format.                                                                                                                                |

## Authentication, cookies, and CSRF contract

- **Access cookie (`orbit_admin_jwt`).** `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` when `NODE_ENV=production`, default max age `900s`. Contains an RS256 JWT verified via `auth-service` JWKS (`issuer: orbit-auth`, `audience: orbit-api`).
- **Refresh cookie (`orbit_admin_refresh`).** `HttpOnly`, `SameSite=Strict`, `Path=/v1/auth/admin`, `Secure` when `NODE_ENV=production`, default max age `7d`. Backed by a hashed row in `refresh_sessions`.
- **Roles.** Allowed values in JWT claims are `admin`, `dispatcher`, `supervisor`, and `responder`.
- **CORS.** Credentials enabled for origins listed in `CORS_ALLOWED_ORIGINS`. Allowed headers include `Content-Type`, `Authorization`, `X-Correlation-Id`, `Idempotency-Key`, `Traceparent`, `Tracestate`, `X-Vapi-Secret`, and `X-Vapi-Signature`. Exposed headers are `X-Correlation-Id`, `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`.
- **CSRF origin check.** Mutating methods (`POST`, `PUT`, `PATCH`, `DELETE`) must carry an `Origin` or `Referer` header matching `CORS_ALLOWED_ORIGINS`, returning `403 FORBIDDEN` otherwise. Safe methods (`GET`, `HEAD`, `OPTIONS`) and `/v1/intake/webhooks/vapi` bypass the check.
- **Webhook authentication.** When `VAPI_WEBHOOK_SECRET` is configured, `POST /v1/intake/webhooks/vapi` verifies the `X-Vapi-Secret` header with `crypto.timingSafeEqual`.
- **Rate limiting.** Applied to all `/v1/*` routes using Redis sliding windows (with in-memory fallback and fail-open on Redis errors). Default is `100` requests per `60000ms` per authenticated user or client IP. Responses include `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`; `429` responses also include `Retry-After`.
- **Correlation headers.** Gateway accepts and echoes `X-Correlation-Id` and W3C `Traceparent`/`Tracestate`, forwarding them into gRPC metadata.

## REST `/v1` endpoints

Every route below is mounted in `backend/gateway/src/routes/v1/`.

### Auth (`/v1/auth`)

| Method | Path                            | Auth and roles                                         | Status | Notes                                                                                                                                       |
| ------ | ------------------------------- | ------------------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/v1/auth/admin/login`          | Public (CSRF checked)                                  | `200`  | Body: `{ email, password }` (password max 72 UTF-8 bytes). Sets `orbit_admin_jwt` and `orbit_admin_refresh`. Returns `{ user, expiresAt }`. |
| `POST` | `/v1/auth/admin/refresh`        | `orbit_admin_refresh` cookie                           | `200`  | Rotates session cookies. Returns `{ user, expiresAt }`.                                                                                     |
| `POST` | `/v1/auth/admin/logout`         | Optional cookies                                       | `200`  | Revokes refresh session when cookie is present and clears both cookies. Returns `{ success: true }`.                                        |
| `GET`  | `/v1/auth/admin/session`        | `orbit_admin_jwt`                                      | `200`  | Returns `{ user: { userId, email, role, jurisdictionId } }`.                                                                                |
| `POST` | `/v1/auth/tracking/:incidentId` | `orbit_admin_jwt`; `admin`, `dispatcher`, `supervisor` | `200`  | Body: `{ ttlSeconds }` (default `3600`, range `60` to `86400`). Returns `{ trackingToken, incidentId, expiresAt }`.                         |

### Intake (`/v1/intake`)

| Method | Path                       | Auth and roles                          | Status | Notes                                                                                                                                                                                 |
| ------ | -------------------------- | --------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/v1/intake/sessions`      | Public (CSRF checked)                   | `201`  | Optional body: `{ jurisdictionId?, callerPhone?, callerLocation? }`. Returns `{ correlationId, trackingToken, expiresAt }`.                                                           |
| `POST` | `/v1/intake/webhooks/vapi` | Optional `X-Vapi-Secret` (CSRF skipped) | `202`  | Accepts nested (`{ message, correlationId? }`) or flat Vapi webhook payloads. Deduplicates on `(provider, providerEventId)` and persists incident plus `incident.created` outbox row. |

### Incidents (`/v1/incidents`)

All `/v1/incidents` routes require `orbit_admin_jwt` with role `admin`, `dispatcher`, or `supervisor`.

| Method | Path                        | Status | Notes                                                                                                                                                                                               |
| ------ | --------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/v1/incidents`             | `200`  | Query: `status?` (`new`, `ai_analyzed`, `approved`, `dispatched`, `resolved`, `rejected`), `cursor?`, `limit?` (`1` to `100`, default `20`), `jurisdictionId?`. Returns cursor-paginated summaries. |
| `GET`  | `/v1/incidents/:id`         | `200`  | Returns full incident detail including assignments and transcript.                                                                                                                                  |
| `POST` | `/v1/incidents/:id/approve` | `200`  | Body: `{ expectedVersion, notes?, dispatchServices? }`. Transitions incident with optimistic concurrency check on `expectedVersion`.                                                                |
| `POST` | `/v1/incidents/:id/reject`  | `200`  | Body: `{ expectedVersion, reason }`. Transitions incident with optimistic concurrency check.                                                                                                        |
| `POST` | `/v1/incidents/:id/resolve` | `200`  | Body: `{ expectedVersion, notes? }`. Transitions incident with optimistic concurrency check.                                                                                                        |

### Dispatch (`/v1/incidents/:id/dispatch`)

| Method | Path                         | Auth and roles                                         | Status | Notes                                                                                                                                                                                                                  |
| ------ | ---------------------------- | ------------------------------------------------------ | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/v1/incidents/:id/dispatch` | `orbit_admin_jwt`; `admin`, `dispatcher`, `supervisor` | `200`  | Body: `{ expectedIncidentVersion, idempotencyKey, services? }`. Also accepts `Idempotency-Key` header; if both header and body are provided, they must match. Returns `{ dispatchOperationId, incidentId, coverage }`. |

### Responders (`/v1/responders`)

All `/v1/responders` routes require `orbit_admin_jwt` with role `responder`, `admin`, or `supervisor`.

| Method | Path                         | Status | Notes                                                                                                                                                       |
| ------ | ---------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/v1/responders/me/location` | `202`  | Body: `{ lat, lng, accuracy?, heading?, observedAt, seq }`. Uses `X-Unit-Id` header when provided, falling back to `claims.sub`. Validates monotonic `seq`. |
| `POST` | `/v1/responders/me/duty`     | `200`  | Body: `{ unitId, serviceType, status, phoneNumber?, location? }` (`status`: `on-duty` or `off-duty`; `phoneNumber` required for `on-duty`).                 |

### Maps (`/v1/maps`)

All `/v1/maps` routes require `orbit_admin_jwt`.

| Method | Path              | Status | Notes                                                                                                                                                       |
| ------ | ----------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/v1/maps/eta`    | `200`  | Body: `{ origin, destination, incidentId?, unitId? }`. Proxies Google Maps Routes with Redis caching and circuit-breaker fallback.                          |
| `POST` | `/v1/maps/nearby` | `200`  | Body: `{ lat, lng, radiusMeters?, includedTypes?, maxResultCount? }` (`radiusMeters` default `5000`, max `50000`; `maxResultCount` default `10`, max `20`). |

### Unmounted client helper paths

`frontend/src/api/client.ts` currently defines three helper methods whose routes are not mounted in `backend/gateway/src/routes/v1/index.ts`: `POST /v1/intake/manual`, `GET /v1/responders/me/assignment`, and `GET /v1/tracking/:ticketId`. Treat them as pending gateway routes rather than active endpoints.

## Error format and status mapping

All gateway errors return JSON with this envelope:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Human-readable message",
    "correlationId": "uuid-or-header-value",
    "details": {}
  }
}
```

`details` is omitted when empty.

| Error code             | DomainError HTTP status | gRPC code                   | Gateway gRPC fallback HTTP status |
| ---------------------- | ----------------------- | --------------------------- | --------------------------------- |
| `VALIDATION_ERROR`     | `400`                   | `INVALID_ARGUMENT` (`3`)    | `400`                             |
| `UNAUTHORIZED`         | `401`                   | `UNAUTHENTICATED` (`16`)    | `401`                             |
| `FORBIDDEN`            | `403`                   | `PERMISSION_DENIED` (`7`)   | `403`                             |
| `NOT_FOUND`            | `404`                   | `NOT_FOUND` (`5`)           | `404`                             |
| `CONFLICT`             | `409`                   | `ALREADY_EXISTS` (`6`)      | `409`                             |
| `IDEMPOTENCY_CONFLICT` | `409`                   | `ALREADY_EXISTS` (`6`)      | `409`                             |
| `VERSION_CONFLICT`     | `409`                   | `ABORTED` (`10`)            | `409`                             |
| `PRECONDITION_FAILED`  | `412`                   | `FAILED_PRECONDITION` (`9`) | `409`                             |
| `RATE_LIMITED`         | `429`                   | `RESOURCE_EXHAUSTED` (`8`)  | `429`                             |
| `NOT_IMPLEMENTED`      | N/A                     | `UNIMPLEMENTED` (`12`)      | `501`                             |
| `PROVIDER_UNAVAILABLE` | `503`                   | `UNAVAILABLE` (`14`)        | `503`                             |
| `TIMEOUT`              | `504`                   | `DEADLINE_EXCEEDED` (`4`)   | `504`                             |
| `INTERNAL_ERROR`       | `500`                   | `INTERNAL` (`13`)           | `500`                             |

Note: in-process `DomainError('PRECONDITION_FAILED')` returns `412`, while a gRPC `FAILED_PRECONDITION` error mapped by `grpc-error-mapper.ts` returns `409`.

Malformed JSON bodies return `400 VALIDATION_ERROR`, and unmatched routes return `404 NOT_FOUND`.

## WebSocket endpoints

`realtime-gateway` enforces `Origin` validation against `ALLOWED_ORIGINS` (CSWSH protection) on every HTTP upgrade before checking route credentials. Failed upgrades return HTTP `400`, `401`, `403`, `404`, `500`, or `503` with a JSON error body.

| Route                               | Auth                                                                     | Allowed roles or scope                     | Room key                        | Redis Pub/Sub channel                    |
| ----------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------ | ------------------------------- | ---------------------------------------- |
| `/ws/admin`                         | `orbit_admin_jwt` cookie                                                 | `admin`, `dispatcher`, `supervisor`        | `jurisdiction:<jurisdictionId>` | `orbit:rt:jurisdiction:<jurisdictionId>` |
| `/ws/responder?unitId=<unitId>`     | `orbit_admin_jwt` cookie                                                 | `responder` (validated `unitId`)           | `unit:<unitId>`                 | `orbit:rt:unit:<unitId>`                 |
| `/ws/track/:incidentId?token=<jwt>` | HS256 tracking capability token (`token` or `trackingToken` query param) | `scope: "tracking"`, matching `incidentId` | `tracking:<incidentId>`         | `orbit:rt:incident:<incidentId>`         |

### Server event types

All WebSocket server frames are validated against `WsServerEventSchema` (`backend/packages/contracts/src/ws/events.ts`) and carry a monotonic `seq` number and ISO `timestamp`:

- `incident.delta`: `{ type, jurisdictionId, incidentId, version, seq, timestamp, incident }`
- `map.delta`: `{ type, jurisdictionId, seq, timestamp, updates }`
- `assignment.delta`: `{ type, unitId, assignmentId, incidentId, status, seq, timestamp, callerLocation? }`
- `tracking.delta`: `{ type, incidentId, incidentStatus, seq, timestamp, etaSeconds?, unitLocation?, polyline? }`
- `heartbeat`: `{ type, seq, timestamp }` (default interval `25000ms`)

The frontend client (`frontend/src/ws/client.ts`) tracks per-channel sequence watermarks, drops stale frames, and invokes `onGapDetected` when a sequence gap requires a snapshot resync.

## gRPC services and RPCs

Source definitions live under `backend/packages/proto/proto/`. Every service also implements `grpc.health.v1.Health` for readiness probes.

| Service           | Package             | Default port      | RPCs                                                                                                 |
| ----------------- | ------------------- | ----------------- | ---------------------------------------------------------------------------------------------------- |
| `AuthService`     | `orbit.auth.v1`     | `50051`           | `LoginAdmin`, `RefreshSession`, `Logout`, `GetJwks`, `IssueTrackingToken`, `VerifyTrackingToken`     |
| `IntakeService`   | `orbit.intake.v1`   | `50052`           | `CreateCallSession`, `IngestWebhook`                                                                 |
| `IncidentService` | `orbit.incident.v1` | `50053`           | `ListIncidents`, `GetIncident`, `ApproveIncident`, `RejectIncident`, `ResolveIncident`               |
| `DispatchService` | `orbit.dispatch.v1` | `50054`           | `TriggerDispatch`, `AcknowledgeAssignment`, `GetActiveAssignment`                                    |
| `LocationService` | `orbit.location.v1` | `50055`           | `IngestLocation`, `FindNearestFreeCandidates`, `ComputeRouteEta`, `SetResponderDuty`, `NearbyPlaces` |
| `Health`          | `grpc.health.v1`    | All gRPC services | `Check`, `Watch`                                                                                     |

Gateway sets a default gRPC deadline of `1500ms` (`GRPC_DEFAULT_DEADLINE_MS`).
