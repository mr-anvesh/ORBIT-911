# ORBIT 2.0 microservice architecture

This document defines the target microservices architecture for ORBIT 2.0 as specified in [Migration.md](./Migration.md). Sections 1 through 6 of [ARCHITECTURE.md](./ARCHITECTURE.md) document the current Next.js and Supabase application, while this file covers the planned Vite, Express API Gateway, gRPC microservices, and async worker topology.

## System topology

```mermaid
flowchart TB
    subgraph Clients["Clients and External Webhooks"]
        CALLER["Caller Browser or Phone"]
        ADMIN["Dispatcher Console"]
        RESPONDER["Responder Unit"]
        TRACKER["Caller Tracking Link"]
        VAPI_IN["Vapi Inbound Webhook"]
    end

    EDGE["CDN, WAF, and L7 Load Balancer"]

    subgraph EdgeLayer["Edge and Realtime Tier"]
        GW["API Gateway\nExpress + TS, Zod, Rate Limit, Cookie-JWT, Idempotency"]
        WS["Realtime Gateway\nWebSocket Server, Cookie-JWT Upgrade, Scoped Rooms"]
    end

    CALLER & ADMIN & RESPONDER & TRACKER & VAPI_IN --> EDGE
    EDGE -->|HTTPS REST| GW
    EDGE -->|WSS| WS

    MESH["L7 Envoy or Headless DNS\ngRPC HTTP/2, mTLS, Deadlines"]
    GW -->|gRPC| MESH

    subgraph Services["gRPC Microservices"]
        AUTH["auth-service\nRS256 JWT, bcrypt, Tracking Tokens"]
        INTAKE["intake-service\nWebhook Dedup, Persist-First"]
        INCIDENT["incident-service\nCursor Reads, OCC Writes"]
        DISPATCH["dispatch-service\nUnit Lock, Dispatch Saga"]
        LOC["location-service\nGPS Ingest, Maps Proxy, ETA Cache"]
    end

    MESH --> AUTH & INTAKE & INCIDENT & DISPATCH & LOC
    DISPATCH <-->|gRPC| LOC
    DISPATCH <-->|gRPC| INCIDENT

    subgraph DataPlane["Data, Cache, and Messaging"]
        PGB["PgBouncer\nTransaction Pooling"]
        PG_PRI[("PostgreSQL + PostGIS Primary\nACID State, Locks, Outbox")]
        PG_REP[("PostgreSQL Read Replicas\nIncident List Queries")]
        REDIS[("Redis Cluster\nGEO, Unit State, Stream, ETA Cache, Pub/Sub")]
        RMQ{{"RabbitMQ Cluster\nPriority Quorum Queues + orbit.dead DLQ"}}
        S3[("S3 Object Storage\nCall Audio and Archives")]
    end

    AUTH & INTAKE & DISPATCH --> PGB
    INCIDENT -->|Writes| PGB
    INCIDENT -->|List Reads| PG_REP
    PGB --> PG_PRI
    PG_PRI -.->|Replication| PG_REP

    LOC -->|Hot GEO, Stream, Pub/Sub| REDIS
    LOC -.->|Redis-Down Fallback| PGB
    GW -->|Rate Limit and Idempotency| REDIS
    WS <-->|Pub/Sub Fan-Out| REDIS
    INTAKE -.-> S3

    subgraph Workers["Async Worker Pools"]
        RELAY["outbox-relay\nSKIP LOCKED Poll + Publisher Confirms"]
        ENRICH["enrichment-worker\nGeocoding and AI Triage"]
        TELEPHONY["telephony-worker\nOutbound Dispatch Calls"]
        ESCALATE["escalation-worker\nDeadline Scan and UNKNOWN Reconcile"]
        LOCSINK["location-sink-worker\nBatched PostGIS Upserts"]
    end

    PGB -->|Poll Pending Outbox| RELAY
    RELAY -->|Publish with Confirms| RMQ
    RMQ -->|incident.created, ai, geo| ENRICH
    RMQ -->|emergency.dispatch| TELEPHONY
    RMQ -->|emergency.escalation| ESCALATE
    REDIS -->|location:ingest Stream| LOCSINK
    LOCSINK --> PGB
    ENRICH & TELEPHONY & ESCALATE --> PGB

    subgraph External["External Providers with Circuit Breakers"]
        EXT_AI["Gemini and Groq\nFallback: manual_review_required"]
        EXT_MAPS["Google Maps Platform\nRoutes, Geocoding, Places"]
        EXT_CALL["Vapi Outbound and Twilio"]
    end

    ENRICH --> EXT_AI
    ENRICH --> EXT_MAPS
    LOC --> EXT_MAPS
    TELEPHONY --> EXT_CALL

    subgraph Observability["Observability and Alerting"]
        OBS["OpenTelemetry, Pino PII Redaction,\nPrometheus, Grafana, PagerDuty or Slack"]
    end

    EdgeLayer & Services & Workers -.->|Traces, Metrics, Logs, DLQ Alerts| OBS
```

## Service responsibilities

| Component | Protocol and port | Responsibility |
|---|---|---|
| `backend/gateway` | HTTPS REST to gRPC | Validates Zod schemas, verifies RS256 cookies, enforces Redis rate limits and idempotency, and sets gRPC deadlines. |
| `realtime-gateway` | WSS and Redis Pub/Sub | Verifies `orbit_admin_jwt` on `Upgrade` and pushes delta updates to jurisdiction, unit, and tracking rooms. |
| `auth-service` | gRPC `:50051` | Handles admin bcrypt login, RS256 JWT cookies, revocable refresh sessions, and scoped caller tracking tokens. |
| `intake-service` | gRPC `:50052` | Issues call `correlationId` values, deduplicates Vapi webhooks, and persists `incidents` plus `outbox_events` atomically. |
| `incident-service` | gRPC `:50053` | Serves cursor-paginated lists from PostgreSQL read replicas and runs OCC `version` transitions on approvals and resolutions. |
| `dispatch-service` | gRPC `:50054` | Shortlists nearby units via Redis GEO and PostGIS, ranks top 5 via Google Maps, and locks units with `FOR UPDATE SKIP LOCKED`. |
| `location-service` | gRPC `:50055` | Validates monotonic `seq` GPS pings, updates Redis GEO and streams, and caches Google Maps routes and ETAs. |

## Async workers and reliability controls

- **Transactional outbox.** `outbox-relay` claims pending `outbox_events` rows using `FOR UPDATE SKIP LOCKED` with expiring leases and publishes to RabbitMQ quorum queues with publisher confirms.
- **AI and geocoding isolation.** `enrichment-worker` consumes `incident.created` from isolated RabbitMQ queues and marks `ai_status = 'manual_review_required'` when circuit breakers open on both Gemini and Groq.
- **Dispatch execution and reconciliation.** `telephony-worker` places outbound Vapi or fallback Twilio calls and marks post-send timeouts as `UNKNOWN`, while `escalation-worker` scans expired deadlines, reconciles `UNKNOWN` attempts, and releases or reassigns reservations.
- **Batched telemetry sink.** `location-sink-worker` drains `orbit:stream:location_ingest` in batches to bulk upsert `responder_locations` and partitioned `location_history`.
- **Observability.** Shared packages propagate `x-correlation-id` and W3C `traceparent`, redact PII in Pino logs, export Prometheus metrics, and alert on `orbit.dead` dead-letter messages.
