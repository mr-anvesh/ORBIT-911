# ORBIT 2.0 architecture

This document describes the implemented ORBIT 2.0 TypeScript microservices architecture. For the initial target design diagram (which predated the move from RabbitMQ to SQS), see [MICROSERVICE_ARCHITECTURE.md](./MICROSERVICE_ARCHITECTURE.md). For full migration rationale and phase notes, see [Migration.md](./Migration.md). For HTTP, WebSocket, and gRPC contracts, see [API_REFERENCE.md](./API_REFERENCE.md).

## System topology

```mermaid
flowchart TB
    subgraph Clients["Clients and webhooks"]
        WEB["React + Vite SPA\nCaller, Admin, Responder, Tracking"]
        VAPI_IN["Vapi inbound webhook"]
    end

    subgraph Edge["Edge tier"]
        GW["backend/gateway\nExpress 5 REST :4000"]
        WS["realtime-gateway\nHTTP + WebSocket :4010"]
    end

    WEB -->|HTTPS /v1| GW
    VAPI_IN -->|POST /v1/intake/webhooks/vapi| GW
    WEB -->|WSS /ws/*| WS

    subgraph Services["gRPC microservices"]
        AUTH["auth-service :50051"]
        INTAKE["intake-service :50052"]
        INCIDENT["incident-service :50053"]
        DISPATCH["dispatch-service :50054"]
        LOC["location-service :50055"]
    end

    GW -->|gRPC| AUTH & INTAKE & INCIDENT & DISPATCH & LOC
    DISPATCH -->|gRPC| LOC

    subgraph Data["Data, cache, and messaging"]
        PGB["PgBouncer :6432"]
        PG[("PostgreSQL 16 + PostGIS :5432")]
        REDIS[("Valkey / Redis :6379\nGEO, State, Stream, Cache, Pub/Sub")]
        SQS{{"SQS / ElasticMQ :9324\n6 queues + orbit-dead DLQ"}}
    end

    AUTH & INTAKE & INCIDENT & DISPATCH --> PGB
    PGB --> PG
    LOC -->|GEO, stream, ETA cache| REDIS
    LOC -.->|Fallback| PGB
    GW -->|Rate limit| REDIS
    WS <-->|Pub/Sub| REDIS

    subgraph Workers["Async workers"]
        RELAY["outbox-relay"]
        ENRICH["enrichment-worker"]
        TELEPHONY["telephony-worker"]
        ESCALATE["escalation-worker"]
        LOCSINK["location-sink-worker"]
    end

    PGB -->|SKIP LOCKED poll| RELAY
    RELAY -->|SendMessage| SQS
    SQS -->|incident-created| ENRICH
    SQS -->|emergency-dispatch| TELEPHONY
    SQS -->|emergency-escalation| ESCALATE
    REDIS -->|orbit:stream:location_ingest| LOCSINK
    ENRICH & TELEPHONY & ESCALATE & LOCSINK --> PGB

    subgraph External["External providers"]
        AI["Gemini and Groq"]
        MAPS["Google Maps Platform"]
        CALL["Vapi and Twilio"]
    end

    ENRICH --> AI & MAPS
    LOC --> MAPS
    TELEPHONY --> CALL
```

## Service boundaries

- **Frontend (`frontend/`).** Single-page application built with React 19, Vite 6, React Router, TanStack Query, Zustand, `@vis.gl/react-google-maps`, and `@vapi-ai/web`. Routes are `/`, `/admin`, `/admin/login`, `/responder`, and `/track/:ticketId`.
- **API Gateway (`backend/gateway`).** Express 5 boundary that parses Zod schemas, enforces Helmet CSP, CORS, CSRF origin checks, and sliding-window rate limits, verifies RS256 cookies, attaches correlation and trace headers, and translates domain or gRPC errors into HTTP responses. Contains no database access or business transactions.
- **Realtime Gateway (`backend/services/realtime-gateway`).** Raw HTTP plus RFC 6455 WebSocket server with dynamic Redis Pub/Sub subscription management, scoped rooms (`jurisdiction:<id>`, `unit:<id>`, `tracking:<id>`), per-room connection caps (`MAX_CONNECTIONS_PER_ROOM`, default `5000`), and periodic heartbeats.
- **`auth-service` (`:50051`).** Verifies admin passwords with bcrypt (cost at least `12`, 72-byte UTF-8 limit), signs RS256 access JWTs, exposes JWKS, stores hashed revocable refresh sessions in `refresh_sessions`, and issues/verifies HS256 tracking tokens.
- **`intake-service` (`:50052`).** Generates server-side call `correlationId` values, deduplicates provider webhooks via `webhook_events`, and writes `incidents` and `outbox_events` in one transaction.
- **`incident-service` (`:50053`).** Serves cursor-paginated incident queries and enforces state-machine and optimistic-concurrency (`version`) transitions for approve, reject, and resolve actions.
- **`dispatch-service` (`:50054`).** Finds nearby free responders via `location-service`, reserves units transactionally, enforces idempotent retries via derived keys, creates `dispatch_assignments` and `dispatch_attempts`, and emits `dispatch.attempt_requested` outbox events.
- **`location-service` (`:50055`).** Accepts monotonic `seq` GPS pings, updates Redis GEO indexes and unit state hashes, appends to `orbit:stream:location_ingest`, falls back to PostGIS when Redis cannot serve candidates, proxies Google Maps Routes and Places, and caches ETAs in Redis.
- **Shared packages (`backend/packages/*`).** `contracts` (Zod schemas, branded IDs, domain errors, state transitions, event envelopes, WS events), `proto` (`.proto` specs and generated TS bindings), `db` (Prisma client, read-replica extension, outbox helpers, spatial helpers), `redis` (key builders, GEO, streams, rate limiter, cache, idempotency, Pub/Sub), `messaging` (AWS SDK v3 SQS client, publisher, consumer), `auth-middleware` (JWKS verifier, Express and gRPC guards), and `observability` (Pino redaction, W3C tracing, Prometheus metrics).

## Data plane

PostgreSQL 16 with PostGIS stores durable state via Prisma (`backend/packages/db/prisma/schema.prisma`, initial migration `20261219000000_init_orbit_2_0`). Application processes connect through PgBouncer (`transaction` pool mode on `:6432`) via `DATABASE_URL`; migrations run directly against PostgreSQL (`:5432`) via `DIRECT_URL`. `@orbit/db` also supports optional read-replica routing through `@prisma/extension-read-replicas`.

Core tables and constraints:

- `jurisdictions`, `admin_users`, and `refresh_sessions` isolate access and sessions by jurisdiction.
- `incidents` stores `caller_point` as `geography(Point, 4326)` with a GIST index (`idx_incidents_caller_point_gist`), a unique `correlation_id`, a queue index (`idx_incidents_queue`), and an integer `version` column for optimistic concurrency.
- `responders`, `responder_locations` (GIST index `idx_responder_location_gist`), and monthly range-partitioned `location_history` (with `location_history_default`) store unit duty status and GPS positions.
- `dispatch_assignments` has a partial unique index `idx_active_assignment` on `(responder_id) WHERE released_at IS NULL` so one responder cannot hold two active assignments.
- `dispatch_attempts` enforces a unique `idempotency_key` and indexes `(status, deadline_at)` for deadline scans.
- `webhook_events` enforces a unique `(provider, provider_event_id)` index (`idx_webhook_dedup`).
- `audit_logs` is monthly range-partitioned on `created_at` with `audit_logs_default`.
- `outbox_events` indexes `(published_at, lease_until, created_at)` for pending relay polling.

Redis / Valkey key layout (`backend/packages/redis/src/keys.ts`):

- `orbit:geo:<jurisdictionId>:<serviceType>`: active responder GEO index.
- `orbit:unit:state:<unitId>`: responder state and monotonic `seq` watermark.
- `orbit:stream:location_ingest`: Redis Stream drained by `location-sink-worker` into PostGIS.
- `orbit:cache:eta:<incidentId>:<unitId>` and `orbit:cache:geo:<sha256>`: ETA and geocoding caches.
- `orbit:rl:{<scope>:<principalId>}`: cluster-safe hash-tagged rate-limit keys.
- `orbit:idem:<route>:<key>`: idempotency keys.
- `orbit:rt:jurisdiction:<id>`, `orbit:rt:unit:<id>`, `orbit:rt:incident:<id>`: Pub/Sub fan-out channels.

## Transactional outbox and SQS queues

Domain services mutate Postgres state and insert an `outbox_events` row inside one ACID transaction using `withOutboxTransaction` and `insertOutboxEvent` (`backend/packages/db/src/outbox.ts`).

`outbox-relay` polls unpublished rows with expired or null leases using `claimOutboxBatch` (`SELECT ... FOR UPDATE SKIP LOCKED`), increments `attempts`, sets `lease_owner` and `lease_until` (`LEASE_SECONDS`, default `30`), and publishes typed v1 events to SQS (ElasticMQ locally per `infra/local/elasticmq.conf`). Each queue uses `maxReceiveCount = 5` routing to `orbit-dead`.

| Domain event                                                                                                | Target SQS queue       |
| ----------------------------------------------------------------------------------------------------------- | ---------------------- |
| `incident.created`                                                                                          | `incident-created`     |
| `dispatch.attempt_requested`                                                                                | `emergency-dispatch`   |
| `dispatch.escalation_requested`                                                                             | `emergency-escalation` |
| `responder.location_updated`                                                                                | `location-geocoding`   |
| `incident.enriched`, `incident.approved`, `incident.rejected`, `incident.resolved`, `dispatch.acknowledged` | `notification-send`    |

`ai-classification` and `orbit-dead` are also provisioned in `infra/local/elasticmq.conf`.

## Dispatch and escalation flow

1. A dispatcher approves an incident (`POST /v1/incidents/:id/approve`) and calls `POST /v1/incidents/:id/dispatch` with `expectedIncidentVersion` and an `idempotencyKey`.
2. `dispatch-service` derives deterministic per-service attempt idempotency keys and a deterministic UUID `dispatchOperationId` from `idempotencyKey`. If all requested services already have attempts for that incident, it replays the existing coverage; if a key belongs to a different incident, it returns `IDEMPOTENCY_CONFLICT`.
3. For each uncovered service, `dispatch-service` requests up to 10 nearby free candidates from `location-service` (default radius `25000m`, max staleness `30s`) and attempts atomic reservation via `reserveUnitAndCreateAttemptAtomic`.
4. Reservation writes the `dispatch_assignments` row (guarded by `idx_active_assignment`), creates the `dispatch_attempts` row with deadline `ATTEMPT_DEADLINE_SECONDS` (`45s` default), and inserts a `dispatch.attempt_requested` outbox event.
5. `outbox-relay` publishes the event to `emergency-dispatch`. `telephony-worker` places an outbound call via Vapi and falls back to Twilio. HTTP `408` and `504` (ambiguous post-send timeouts) record the attempt status as `unknown` instead of retrying blindly.
6. `escalation-worker` scans expired attempts every `SCAN_INTERVAL_MS` (`5000ms` default). It waits `UNKNOWN_RECONCILE_GRACE_SECONDS` (`60s` default) before reconciling `unknown` or `calling` attempts, transitions `ringing` and `pending` timeouts to `no_response`, releases reservations when needed, and publishes `dispatch.escalation_requested` to `emergency-escalation`.

## Circuit breakers

Three components wrap external HTTP calls in typed `closed -> open -> half_open` circuit breakers (default `failureThreshold = 3`, cooldown/reset `30000ms`, single half-open probe):

- **`location-service`.** Wraps Google Maps Routes and Places calls (`GOOGLE_MAPS_TIMEOUT_MS`, `GOOGLE_MAPS_BREAKER_FAILURE_THRESHOLD`, `GOOGLE_MAPS_BREAKER_COOLDOWN_MS`).
- **`enrichment-worker`.** Wraps Gemini (`gemini-2.0-flash`), Groq (`llama-3.3-70b-versatile`), and Google Maps geocoding calls. When AI providers fail or their breakers open, incidents are marked `ai_status = 'manual_review_required'`.
- **`telephony-worker`.** Wraps Vapi and Twilio outbound call APIs and updates Prometheus `circuit_breaker_state` gauges on transitions. Only HTTP `408`, `429`, and `5xx` statuses trip the telephony breaker.

## Observability

Shared helpers in `backend/packages/observability` standardize telemetry:

- **Structured logging.** Pino JSON logs (`LOG_LEVEL`, default `info`) redact `callerPhone`, `caller_phone`, `phoneNumber`, `phone_number`, `transcript`, `password`, `adminPassword`, `admin_password`, `refreshToken`, `accessToken`, `authorization`, `cookie`, and matching nested fields with `[Redacted]`.
- **Trace propagation.** OpenTelemetry helpers extract and inject W3C `traceparent`, `tracestate`, and `x-correlation-id` across HTTP headers and `@grpc/grpc-js` metadata.
- **Metrics.** `prom-client` registries export `http_request_duration_seconds`, `grpc_server_handling_seconds`, `outbox_lag_seconds`, and `circuit_breaker_state` (`0=closed`, `1=half_open`, `2=open`), plus `realtime_active_connections` and `realtime_active_rooms` on `realtime-gateway`.

## Security boundaries

- **Admin and responder auth.** RS256 JWTs stored in `HttpOnly` `orbit_admin_jwt` cookies, verified against `auth-service` JWKS. Refresh tokens live in `HttpOnly`, `SameSite=Strict`, path-scoped `orbit_admin_refresh` cookies backed by hashed DB records.
- **Tracking capability tokens.** Scoped HS256 JWTs bound to one `incidentId` and verified on `/ws/track/:incidentId`.
- **CSRF and CSWSH.** Mutating REST requests require an allowlisted `Origin` or `Referer` (except `/v1/intake/webhooks/vapi`). Every WebSocket upgrade validates `Origin` against `ALLOWED_ORIGINS`.
- **Webhook verification.** Optional `VAPI_WEBHOOK_SECRET` checked via constant-time `timingSafeEqual`.
- **Content Security Policy.** Helmet restricts scripts, styles, images, fonts, and connections to `'self'`, Google Maps origins, and Vapi (`https://api.vapi.ai`, `wss://api.vapi.ai`).
- **Demo mode guard.** `telephony-worker` rejects `DEMO_MODE=true` when `NODE_ENV=production`.
