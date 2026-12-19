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

    CF["Amazon CloudFront, AWS WAF, and ACM\nSingle-Origin Edge"]
    S3_WEB[("Amazon S3\nStatic Vite SPA (/*)")]
    ALB["Application Load Balancer\n(/v1/* REST, /ws/* WSS, idle_timeout=3600s)"]

    subgraph EdgeLayer["Edge and Realtime Tier"]
        GW["API Gateway\nExpress + TS, Zod, Rate Limit, Cookie-JWT, Idempotency"]
        WS["Realtime Gateway\nWebSocket Server, Cookie-JWT Upgrade, 25s Heartbeat"]
    end

    CALLER & ADMIN & RESPONDER & TRACKER & VAPI_IN --> CF
    CF -->|"/*"| S3_WEB
    CF -->|"/v1/* and /ws/*"| ALB
    ALB -->|HTTPS REST| GW
    ALB -->|WSS| WS

    MESH["Amazon EKS (Headless DNS / Envoy) or ECS Service Connect\ngRPC HTTP/2, mTLS, Deadlines"]
    GW -->|gRPC| MESH

    subgraph Services["gRPC Microservices (Amazon ECR + EKS or ECS Fargate)"]
        AUTH["auth-service\nRS256 JWT, bcrypt, Tracking Tokens"]
        INTAKE["intake-service\nWebhook Dedup, Persist-First"]
        INCIDENT["incident-service\nCursor Reads, OCC Writes"]
        DISPATCH["dispatch-service\nUnit Lock, Dispatch Saga"]
        LOC["location-service\nGPS Ingest, Maps Proxy, ETA Cache"]
    end

    MESH --> AUTH & INTAKE & INCIDENT & DISPATCH & LOC
    DISPATCH <-->|gRPC| LOC
    DISPATCH <-->|gRPC| INCIDENT

    subgraph DataPlane["AWS Data, Cache, and Messaging"]
        PGB["PgBouncer\nTransaction Pooling (Avoid RDS Proxy)"]
        PG_PRI[("Amazon RDS PostgreSQL + PostGIS Primary\nMulti-AZ ACID State, Locks, Outbox")]
        PG_REP[("Amazon RDS Read Replicas\nIncident List Queries")]
        REDIS[("Amazon ElastiCache (Valkey/Redis Cluster)\nTLS, GEO, Stream, ETA Cache, Pub/Sub")]
        SQS{{"Amazon SQS\nPriority Standard Queues + orbit-dead DLQ"}}
        S3[("Amazon S3\nCall Audio and Glacier Archives")]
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
    INTAKE -.->|S3 Gateway Endpoint| S3

    subgraph Workers["Async Worker Pools (EKS or ECS Fargate)"]
        RELAY["outbox-relay\nSKIP LOCKED Poll + SQS SendMessageBatch"]
        ENRICH["enrichment-worker\nSQS Long-Poll: Geocoding and AI Triage"]
        TELEPHONY["telephony-worker\nSQS Long-Poll: Outbound Dispatch Calls"]
        ESCALATE["escalation-worker\nDeadline Scan and UNKNOWN Reconcile"]
        LOCSINK["location-sink-worker\nBatched PostGIS Upserts"]
        NOTIFY["Amazon SNS and SES\nnotification-send"]
    end

    PGB -->|Poll Pending Outbox| RELAY
    RELAY -->|SendMessageBatch| SQS
    SQS -->|incident-created, ai, geo| ENRICH
    SQS -->|emergency-dispatch| TELEPHONY
    SQS -->|emergency-escalation| ESCALATE
    SQS -->|notification-send| NOTIFY
    REDIS -->|location:ingest Stream| LOCSINK
    LOCSINK --> PGB
    ENRICH & TELEPHONY & ESCALATE --> PGB

    subgraph External["External Providers with Circuit Breakers (via NAT Gateways)"]
        EXT_AI["Gemini and Groq\nFallback: manual_review_required"]
        EXT_MAPS["Google Maps Platform\nRoutes, Geocoding, Places"]
        EXT_CALL["Vapi Outbound and Twilio"]
    end

    ENRICH --> EXT_AI
    ENRICH --> EXT_MAPS
    LOC --> EXT_MAPS
    TELEPHONY --> EXT_CALL

    subgraph Observability["Observability, Secrets, and Alerting"]
        OBS["ADOT (AWS X-Ray, Managed Prometheus, Grafana),\nCloudWatch Logs/Alarms, Secrets Manager, SSM"]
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

## AWS infrastructure mapping

| Layer | AWS service | Key operational constraint |
|---|---|---|
| Single-origin edge | Amazon CloudFront, AWS WAF, ACM, and ALB | Route `/*` to Amazon S3 and `/v1/*` and `/ws/*` to the ALB under one domain so `SameSite=Strict` refresh cookies work. Set the ALB `idle_timeout` to `3600` seconds and emit WebSocket heartbeats every 20 to 30 seconds. |
| Compute and registry | Amazon ECR and Amazon EKS (or ECS on Fargate with Service Connect) | Run services and continuous workers in private subnets behind NAT Gateways for external provider calls. |
| Relational database | Amazon RDS for PostgreSQL (Multi-AZ and Read Replicas) with PgBouncer | Keep PgBouncer in transaction pooling mode instead of AWS RDS Proxy because Prisma prepared statements and queries over 16 KB trigger RDS Proxy pinning. |
| Cache and streams | Amazon ElastiCache for Valkey or Redis (Cluster Mode and TLS) | Wrap multi-key Lua rate-limiter keys in `{...}` hash tags to avoid `CROSSSLOT` errors. |
| Async queues | Amazon SQS (Standard queues and `orbit-dead` DLQ) | Keep at least two warm `telephony-worker` pollers (`WaitTimeSeconds: 20`) on `emergency-dispatch`. Use ElasticMQ in local `docker-compose.yml`. |
| Artifacts and notifications | Amazon S3, S3 Glacier Lifecycle, Amazon SNS, and Amazon SES | Attach an S3 Gateway VPC Endpoint to avoid NAT Gateway transfer costs on call audio and Parquet archives. |
| Secrets and observability | AWS Secrets Manager, SSM Parameter Store, ADOT, CloudWatch, X-Ray, AMP, and AMG | Grant permissions via EKS Pod Identity or ECS Task Roles, redact PII in Pino logs, and trigger CloudWatch Alarms on `orbit-dead` depth. |

## Async workers and reliability controls

- **Transactional outbox.** `outbox-relay` claims pending `outbox_events` rows using `FOR UPDATE SKIP LOCKED` with expiring leases, maps `eventType` to the target SQS queue URL, and publishes via `SendMessageBatch` before marking rows published.
- **AI and geocoding isolation.** `enrichment-worker` long-polls `incident-created`, `ai-classification`, and `location-geocoding` SQS queues and marks `ai_status = 'manual_review_required'` when circuit breakers open on both Gemini and Groq.
- **Dispatch execution and reconciliation.** `telephony-worker` long-polls `emergency-dispatch`, places outbound Vapi or fallback Twilio calls, and marks post-send timeouts as `UNKNOWN`, while `escalation-worker` scans expired deadlines, reconciles `UNKNOWN` attempts, and releases or reassigns reservations.
- **Batched telemetry sink.** `location-sink-worker` drains `orbit:stream:location_ingest` from ElastiCache in batches to bulk upsert `responder_locations` and partitioned `location_history`.
- **Observability.** Shared packages propagate `x-correlation-id` and W3C `traceparent`, redact PII in Pino logs shipped to CloudWatch Logs, export traces and metrics via ADOT, and alert PagerDuty or Slack via CloudWatch Alarms and Amazon SNS when messages enter `orbit-dead`.
