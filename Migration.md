# ORBIT 2.0 — Microservices & 1M-User Scale Migration Blueprint

**Target Architecture:** Decoupled **Vite (React + TypeScript)** Frontend + **Express (TypeScript) HTTP-to-gRPC API Gateway & gRPC Microservices** Backend on **AWS**  
**Language:** **TypeScript (`strict: true`)** across the entire migrated application (`frontend/`, `backend/gateway`, `backend/services/*`, `backend/workers/*`, and `backend/packages/*`), replacing all legacy JavaScript code  
**Service Transport:** **gRPC (Protobuf v3 over HTTP/2 + mTLS)** for all internal microservice calls · **REST/WebSockets** behind Amazon CloudFront + ALB · **Amazon SQS + Redis Streams** for async/high-churn work  
**Database & Cache Stack:** **Prisma ORM + Amazon RDS for PostgreSQL + PostGIS** (Primary ACID Source of Truth + PgBouncer) + **Amazon ElastiCache for Valkey/Redis (`ioredis` Cluster Mode + TLS)** (Hot Geo, Streams, Caching, Rate Limiting, Pub/Sub) + **Amazon S3** (Artifacts & Glacier Archives)  
**Scale Target:** 1,000,000 Registered Users · ~100,000 DAU · 10,000 Concurrent Sessions · 5,000 Active Responders · 10× Regional Surge Resilience  

---

## 1. Executive Summary: Why & How We Migrate

Today, ORBIT runs as a Next.js monolith (`app/`, `app/api/`, `lib/`, `components/`) backed by Supabase PostgreSQL (`supabase-schema.sql`) with synchronous third-party calls (Vapi, Gemini/Groq, Mappls, Twilio) inside HTTP request lifecycles, table-wide Realtime refetches, and in-memory demo fallbacks (`memoryStore`).

Migrating the legacy JavaScript codebase to separate **TypeScript-only** `frontend/` (Vite + React + TypeScript SPA) and `backend/` (Express API Gateway + gRPC microservices + workers + shared packages, all sharing strict `tsconfig.base.json`) directories allows:
1. **Independent Scaling & Fault Isolation (Bulkheads):** High-frequency GPS ingestion (`1,000–10,000 req/s`) and slow LLM classification (`Gemini`/`Groq`) can scale and degrade independently without starving life-critical emergency intake or dispatch.
2. **Strict Security Boundaries:** Moving away from direct browser-to-Supabase subscriptions (`lib/supabase-browser.js`) and unauthenticated API routes (`app/api/tickets`, `app/api/dispatch`, `app/api/mappls`) behind a zero-trust **API Gateway** with JWT/RBAC enforcement.
3. **Distributed Correctness:** Enforcing ACID reservations, idempotency, transactional outbox messaging, and Saga orchestration so an emergency unit is never double-booked and an accepted 911 call is never dropped.

---

## 2. Should You Use SQL or NoSQL?

### Verdict: **Use SQL (PostgreSQL + PostGIS) as the primary database, paired with Redis (in-memory NoSQL) — do NOT use a document/NoSQL database (like MongoDB or DynamoDB) as your primary store.**

An emergency dispatch system is **transactional, state-machine-driven, and spatially constrained**. Choosing pure NoSQL for core incident and dispatch state introduces severe correctness risks around double-dispatch, partial updates, and geospatial eligibility.

### Architectural Comparison for ORBIT

| Dimension | SQL (PostgreSQL + PostGIS) | NoSQL (MongoDB / DynamoDB) | ORBIT Decision |
|---|---|---|---|
| **Atomic Unit Reservation** | Single-DB ACID transactions + partial unique index (`UNIQUE (responder_id) WHERE released_at IS NULL`) guarantees zero double-dispatch under race conditions. | Multi-document transactions add high latency/contention or require complex distributed locks; single-table DynamoDB patterns make cross-entity constraints brittle. | **PostgreSQL** |
| **Ticket State Machine** | `CHECK` constraints + optimistic concurrency (`WHERE id = $1 AND version = $2`) prevent stale dispatcher overrides. | Requires manual conditional expressions in every write path; no relational foreign-key integrity between `incidents`, `assignments`, and `attempts`. | **PostgreSQL** |
| **Geospatial Nearest-Unit** | **PostGIS** `GEOGRAPHY(Point, 4326)` + `GIST` index answers *"top 5 on-duty units within 25km, fresh within 30s, not currently assigned"* in one indexed query. | Basic 2dsphere indexes lack rich relational joins against active assignment tables without secondary round-trips. | **PostGIS + Redis GEO** |
| **Flexible Payloads** | Native `JSONB` columns handle variable Vapi webhooks, AI outputs, and route metadata alongside strict relational columns. | Native document model, but sacrifices strong relational joins for audits and reporting. | **PostgreSQL `JSONB`** |
| **High-Frequency GPS Pings** | Writing 1,000–10,000 GPS pings/sec directly to Postgres causes WAL bloat and vacuum pressure. | Key-value / in-memory stores handle high write churn effortlessly. | **Redis (`GEOADD`)** hot tier + batched PostGIS sink |
| **Scale to 1M Users** | 1M registered users (~100k DAU, 10k–100k incidents/day) fits comfortably on a single well-indexed PostgreSQL primary + read replicas + PgBouncer + monthly table partitioning. | Horizontal sharding is built-in, but ORBIT's bottleneck is **concurrency & write hot-spots**, not petabyte storage. | **PostgreSQL + Read Replicas + Partitioning** |

### Recommended Polyglot Persistence Split

1. **PostgreSQL + PostGIS (Primary Source of Truth):**
   - Owns `users`, `jurisdictions`, `incidents`, `calls`, `webhook_events`, `ai_analyses`, `dispatch_assignments`, `dispatch_attempts`, `responders`, `responder_locations` (latest durable fix), `location_history` (monthly partitioned), `audit_logs`, and `outbox_events`.
   - Use **logical schema isolation per service** (`auth.*`, `incident.*`, `dispatch.*`, `location.*`) initially, splitting into separate physical Postgres clusters only when I/O profiles diverge (typically `location_history` first).
2. **Amazon ElastiCache for Valkey or Redis (Cluster Mode + TLS):**
   - **Hot Geospatial Index:** `GEOADD` / `GEOSEARCH` for sub-millisecond responder positions with TTL expiration for stale units.
   - **Rate Limiting & Idempotency Cache:** Gateway token-bucket counters and fast idempotency-key lookups.
   - **Routing/ETA Cache:** Cached Google Maps Routes / Distance Matrix responses keyed by `(unit_grid_cell, incident_grid_cell)` so 5,000 tracking viewers don't trigger 5,000 Google Maps API calls.
   - **Pub/Sub & Streams:** Fan-out backbone for the `realtime-gateway`.
3. **Amazon S3 (Private Bucket + S3 Glacier Lifecycle):**
   - Offloads large call audio recordings, verbose Vapi artifacts, and archived `location_history` Parquet exports, with lifecycle rules transitioning aged files to Glacier storage.

---

## 3. Target Repository Structure (`frontend/` & `backend/`)

Separate the repository into a workspace monorepo (e.g., `pnpm` or `npm` workspaces) with strict boundaries between client bundles, API Gateway, microservices, and shared contracts:

```text
orbit/
├── package.json                        # Workspace root scripts & tooling
├── docker-compose.yml                  # Local Postgres+PostGIS, Redis, ElasticMQ (SQS), Gateway, Services
├── infra/                              # Terraform / AWS CDK / Helm / K8s / CloudFront+ALB / ADOT / CloudWatch
│
├── frontend/                           # Vite + React + TypeScript SPA
│   ├── package.json
│   ├── tsconfig.json
│   ├── vite.config.ts
│   ├── index.html
│   └── src/
│       ├── main.tsx
│       ├── App.tsx                     # React Router routes (/, /admin, /admin/login, /responder, /track/:ticketId)
│       ├── api/                        # Typed Axios/fetch client talking ONLY to API Gateway
│       ├── ws/                         # Authenticated WebSocket client with reconnect & sequence watermarks
│       ├── features/
│       │   ├── caller/                 # Home + CallButton (Vapi Web SDK + correlationId handshake)
│       │   ├── admin/                  # Dispatcher console, IncidentMap, TicketCard, TicketDetail
│       │   ├── responder/              # Duty toggle, GPS watchPosition throttled emitter, active assignment
│       │   └── tracking/               # Public/token-scoped incident progress & ETA viewer
│       ├── components/                 # Shared UI primitives (StatusBadge, BarVisualizer, Google Maps wrapper)
│       └── stores/                     # TanStack Query + Zustand UI state
│
└── backend/
    ├── packages/                       # Internal shared TypeScript libraries (compiled via tsup/tsc)
    │   ├── proto/                      # Protobuf v3 (.proto) service contracts + ts-proto generated @grpc/grpc-js stubs
    │   ├── contracts/                  # Edge Zod schemas, REST/WS DTOs, domain event schemas (v1), error codes
    │   ├── auth-middleware/            # Gateway JWT verification (JWKS) + gRPC metadata auth/RBAC interceptors
    │   ├── db/                         # Prisma Client + PostGIS raw helpers + Read Replica extension + Outbox tx helper
    │   ├── messaging/                  # Amazon SQS (@aws-sdk/client-sqs) batch publisher, long-poll consumer, visibility lease, DLQ setup
    │   ├── redis/                      # ioredis cluster client, GEO helpers, Streams, sliding-window rate limiter, cache
    │   └── observability/              # OpenTelemetry HTTP/gRPC tracing, Pino logger (PII redaction), Prometheus metrics
    │
    ├── gateway/                        # Express (TypeScript) API Gateway (MVC: Edge REST -> Internal gRPC Translator)
    │   ├── package.json
    │   ├── tsconfig.json
    │   └── src/
    │       ├── app.ts                  # Express app factory (middleware, routes, error handler; no port bind)
    │       ├── server.ts               # Process entrypoint (loads config, binds HTTP port, graceful shutdown)
    │       ├── config/                 # Validated env config, CORS/CSP options, gRPC channel deadlines
    │       ├── routes/                 # Versioned Express routers (v1/auth, v1/incidents, v1/dispatch, v1/responders, v1/maps)
    │       ├── controllers/            # Thin HTTP request/response handlers calling gateway services
    │       ├── services/               # Gateway orchestration & gRPC client wrappers (grpc-clients)
    │       ├── models/                 # Request/response DTOs, gRPC-to-HTTP error & domain mappers
    │       ├── middleware/             # Helmet/CSP, CORS, rateLimit, jwtAuth, Zod validation, correlationId, circuitBreaker
    │       └── utils/                  # Cookie helpers, Origin/CSRF checks, pure request utilities
    │
    ├── services/                       # Domain Microservices (TypeScript + MVC Structure)
    │   ├── auth-service/               # gRPC AuthService (Login, bcrypt, JWT/RS256, JWKS, tracking capability tokens)
    │   ├── intake-service/             # gRPC IntakeService + webhook receiver (Vapi dedup, correlation, outbox insert)
    │   ├── incident-service/           # gRPC IncidentService (CRUD, cursor pagination, approve/reject/resolve OCC)
    │   ├── dispatch-service/           # gRPC DispatchService (PostGIS+Redis eligibility, Saga reservation, escalation)
    │   ├── location-service/           # gRPC LocationService (GPS ingestion, Google Maps proxy + ETA cache, duty state)
    │   └── realtime-gateway/           # WebSocket server (ws/Socket.IO) + Redis Pub/Sub fan-out by room/jurisdiction
    │       # Every service under backend/services/* follows the standard TypeScript MVC layout:
    │       # ├── package.json & tsconfig.json (extends ../../tsconfig.base.json)
    │       # └── src/
    │       #     ├── app.ts              # Wires gRPC/WS/HTTP server, interceptors, and controller bindings
    │       #     ├── server.ts           # Entrypoint: loads config, starts app, registers health & graceful shutdown
    │       #     ├── config/             # Service-scoped Zod-validated env & runtime configuration (no scattered process.env)
    │       #     ├── routes/             # gRPC RPC service mappings (or WS channel/upgrade routes in realtime-gateway)
    │       #     ├── controllers/        # Boundary handlers: validate input/metadata, call services/, format output
    │       #     ├── services/           # Business logic, state machines, Saga & transaction orchestration
    │       #     ├── models/             # Prisma/PostGIS repositories, Redis state accessors & domain entities
    │       #     ├── middleware/         # Auth/RBAC interceptors, correlation/tracing, validation, error mapping
    │       #     └── utils/              # Pure, stateless helpers (geo math, time/seq checks, error builders)
    │
    └── workers/                        # Asynchronous Event Consumers (Node.js + TypeScript)
        ├── outbox-relay/               # Polls outbox_events -> publishes to Amazon SQS via SendMessageBatch
        ├── enrichment-worker/          # Consumes incident.created -> Google Maps geocoding + Gemini/Groq AI triage
        ├── telephony-worker/           # Consumes dispatch.requested -> Vapi outbound / Twilio fallback calls
        ├── escalation-worker/          # Deadline scanner for unacknowledged dispatches & unknown call reconciliation
        └── location-sink-worker/       # Drains Redis GEO/stream batches -> Postgres responder_locations & location_history
            # Each worker uses the same modular layout: src/{app.ts,server.ts,config/,consumers/,services/,models/,utils/}
```

### 3.1 Service-Internal MVC Rules & Formatting Standards

Every service in `backend/gateway`, `backend/services/*`, and `backend/workers/*` must keep strict separation of concerns across folders:

| Folder / File | Owns | Forbidden Here |
|---|---|---|
| `src/server.ts` | Bootstraps `config/`, starts the listener from `app.ts`, handles `SIGTERM`/`SIGINT` graceful shutdown. | Business logic, SQL queries, route handlers. |
| `src/app.ts` | Constructs and exports the wired Express, gRPC, or WebSocket server without opening a network port (enables in-process testing). | Calling `.listen()` directly or reading `process.env`. |
| `src/config/` | Parses and validates `process.env` once via Zod at startup; exports typed readonly config objects. | Mutable globals or runtime business logic. |
| `src/routes/` | Maps HTTP paths (`gateway`) or gRPC/WebSocket endpoints (`services/*`) to `middleware/` + `controllers/`. | Direct database calls or business conditionals. |
| `src/controllers/` | Parses boundary inputs, reads verified caller claims, invokes `services/`, and maps results to HTTP/gRPC responses. | Raw SQL, Prisma calls, Redis commands, or multi-step transactions. |
| `src/services/` | Domain logic, state-machine guards, Saga steps, external provider orchestration, and transaction boundaries. | Express `req`/`res` objects, raw gRPC `ServerUnaryCall`, or `process.env`. |
| `src/models/` | Domain types, Prisma/PostGIS repository methods, Redis data accessors, and row-to-domain mappers. | HTTP status codes, gRPC metadata, or UI formatting. |
| `src/middleware/` | Cross-cutting boundary interceptors (JWT verification, RBAC, Zod validation, rate limits, tracing, error handling). | Domain-specific persistence logic. |
| `src/utils/` | Pure, side-effect-free helper functions (e.g., haversine distance, polyline decoding, monotonic sequence guards). | Network I/O, DB access, or hidden state. |

**Formatting & Code Hygiene:** Enforce shared **ESLint** (TypeScript strict rules, import sorting, no unused vars) and **Prettier** from the workspace root so every `.ts`/`.tsx` file across `frontend/` and `backend/` follows identical formatting and folder boundaries.

---

## 4. Target Distributed System Architecture

### High-Level Topology

```mermaid
flowchart TB
    subgraph Clients["Clients (Vite SPA & External Webhooks)"]
        CALLER["Caller Browser / Phone"]
        ADMIN["Dispatcher Console"]
        RESPONDER["Responder Unit"]
        TRACKER["Caller Tracking Link"]
        VAPI_IN["Vapi Inbound Webhook"]
    end

    CF["Amazon CloudFront + AWS WAF + ACM\nSingle-Origin Edge Routing"]
    S3_WEB[("Amazon S3\nStatic Vite SPA (/*)")]
    ALB["Application Load Balancer\n(/v1/* REST, /ws/* WSS, idle_timeout=3600s)"]
    GW["API Gateway (Express + TS)\nJWT · Rate Limit · CORS/CSP · Correlation ID"]
    WS["Realtime Gateway (WS + Redis Pub/Sub)\nJurisdiction & Incident Rooms + 25s Heartbeat"]

    CALLER & ADMIN & RESPONDER & TRACKER & VAPI_IN --> CF
    CF -->|"/*"| S3_WEB
    CF -->|"/v1/* & /ws/*"| ALB
    ALB -->|HTTP/REST| GW
    ALB -->|WSS| WS

    subgraph CoreServices["TypeScript gRPC Microservices (EKS or ECS Fargate + Service Connect)"]
        AUTH["auth-service\n(gRPC :50051)"]
        INTAKE["intake-service\n(gRPC :50052)"]
        INCIDENT["incident-service\n(gRPC :50053)"]
        DISPATCH["dispatch-service\n(gRPC :50054)"]
        LOC["location-service\n(gRPC :50055)"]
    end

    GW -->|gRPC / HTTP2| AUTH & INTAKE & INCIDENT & DISPATCH & LOC
    DISPATCH <-->|gRPC| LOC
    DISPATCH <-->|gRPC| INCIDENT

    subgraph DataPlane["AWS Managed Data & Messaging Backbone"]
        PGB["PgBouncer\n(Transaction Pooling)"]
        PG_PRI[("Amazon RDS PostgreSQL + PostGIS\n(Multi-AZ Primary + Read Replicas)")]
        REDIS[("Amazon ElastiCache (Valkey / Redis)\nCluster Mode + TLS")]
        SQS{{"Amazon SQS\n(Priority Standard Queues + orbit-dead DLQ)"}}
        S3[("Amazon S3\nAudio & Glacier Archives")]
    end

    AUTH & INTAKE & INCIDENT & DISPATCH --> PGB
    PGB --> PG_PRI
    LOC --> REDIS
    LOC -->|Cache/Google Maps ETA| REDIS
    WS <--> REDIS

    PG_PRI -->|Transactional Outbox| RELAY["outbox-relay worker"]
    RELAY -->|SendMessageBatch| SQS

    subgraph AsyncWorkers["Independent Worker Pools (EKS / ECS Fargate)"]
        ENRICH["enrichment-worker\n(Gemini / Groq / Google Maps)"]
        TELEPHONY["telephony-worker\n(Vapi Outbound / Twilio)"]
        ESCALATE["escalation-worker\n(Deadlines & Reconciliation)"]
        LOCSINK["location-sink-worker\n(Batched PostGIS Writes)"]
        NOTIFY["Amazon SNS / SES\n(notification-send)"]
    end

    SQS -->|Long Poll| ENRICH & TELEPHONY & ESCALATE
    SQS -->|notification-send| NOTIFY
    REDIS -->|Stream / Batch| LOCSINK
    LOCSINK --> PGB
    ENRICH & TELEPHONY & ESCALATE --> PGB
    TELEPHONY --> VAPI_OUT["Vapi / Twilio APIs"]
    ENRICH --> EXT_AI["Gemini / Groq / Google Maps"]
    INTAKE -.->|S3 Gateway Endpoint| S3
```

### 4.1 AWS Deployment Topology & Networking

1. **Single-Origin Edge Routing (`Amazon CloudFront` + `AWS WAF` + `ALB`):** Serve the Vite SPA from a private **Amazon S3** bucket (`/*`) and proxy `/v1/*` and `/ws/*` to an **Application Load Balancer** behind one CloudFront domain. Single-origin routing keeps `SameSite=Strict` refresh cookies (`orbit_admin_refresh`) and `orbit_admin_jwt` WebSocket upgrade cookies working across browsers. Set the ALB `idle_timeout` above the 60-second default (such as `3600` seconds) and send WebSocket ping frames every 20 to 30 seconds from `realtime-gateway` so idle connections stay open.
2. **Container Runtime (`Amazon ECR` + `Amazon EKS` or `ECS Fargate`):** Store all service and worker images in **Amazon ECR**. Run containers on **Amazon EKS** (matching the headless DNS and Envoy mesh layout) or **Amazon ECS on Fargate with ECS Service Connect** if you prefer managed HTTP/2 gRPC service discovery and mTLS without operating Kubernetes nodes. Keep `outbox-relay` and `escalation-worker` as continuous container tasks rather than EventBridge or Lambda cron jobs so dispatch pickup stays under 1 second.
3. **Private Subnets, NAT Gateways & VPC Endpoints:** Place microservices, workers, PgBouncer, RDS, and ElastiCache in private subnets. Attach an **S3 Gateway VPC Endpoint** (no per-GB transfer charge) for call audio and Parquet uploads, and route outbound calls to Vapi, Twilio, Gemini, Groq, and Google Maps Platform through **NAT Gateways** across Availability Zones.
4. **Secrets, IAM & Observability:** Store RDS credentials, RS256 signing keys, and third-party API keys in **AWS Secrets Manager**, inject non-secret config via **SSM Parameter Store**, and grant pod permissions through **EKS Pod Identity** or **ECS Task Roles** (no static AWS keys). Forward redacted Pino logs to **Amazon CloudWatch Logs**, trigger **CloudWatch Alarms** on `orbit-dead` queue depth, and run **AWS Distro for OpenTelemetry (ADOT)** to export traces to **AWS X-Ray** and metrics to **Amazon Managed Service for Prometheus** and **Amazon Managed Grafana**.

---

## 5. Data Layer Design: Prisma + PostgreSQL + PostGIS & Redis

### 5.1 Prisma + PostgreSQL + PostGIS (`backend/packages/db`)

Using **Prisma ORM** on top of **PostgreSQL + PostGIS** gives every Express (TypeScript) service compile-time type safety, declarative schema migrations (`prisma migrate`), and zero-boilerplate CRUD—while dropping down to parameterized `prisma.$queryRaw` inside `prisma.$transaction` for PostGIS spatial indexing and pessimistic row locking.

#### Prisma Schema Configuration & Spatial Modeling
Enable `postgresqlExtensions` in `schema.prisma` and model PostGIS `geography(Point, 4326)` fields via `Unsupported(...)` alongside custom SQL migrations for partial unique indexes and GIST indexes:

```prisma
generator client {
  provider        = "prisma-client-js"
  previewFeatures = ["postgresqlExtensions"]
}

datasource db {
  provider   = "postgresql"
  url        = env("DATABASE_URL") // Routed through PgBouncer (?pgbouncer=true)
  directUrl  = env("DIRECT_URL")   // Direct Postgres URL for prisma migrate
  extensions = [postgis]
}

model Incident {
  id                    String               @id @default(uuid()) @db.Uuid
  jurisdictionId        String               @map("jurisdiction_id") @db.Uuid
  callId                String?              @map("call_id")
  callerPhone           String?              @map("caller_phone")
  callerLocation        Json?                @map("caller_location")
  callerPoint           Unsupported("geography(Point, 4326)")? @map("caller_point")
  transcript            String?
  aiClassification      String?              @map("ai_classification")
  aiSeverity            String?              @map("ai_severity")
  aiSummary             String?              @map("ai_summary")
  aiRecommendedDispatch Json?                @map("ai_recommended_dispatch")
  status                String               @default("new")
  version               Int                  @default(1) // Optimistic Concurrency Control
  createdAt             DateTime             @default(now()) @map("created_at") @db.Timestamptz()
  updatedAt             DateTime             @updatedAt @map("updated_at") @db.Timestamptz()
  assignments           DispatchAssignment[]

  @@index([jurisdictionId, status, createdAt(sort: Desc), id(sort: Desc)], map: "idx_incidents_queue")
  @@map("incidents")
}

model Responder {
  id             String              @id @default(uuid()) @db.Uuid
  jurisdictionId String              @map("jurisdiction_id") @db.Uuid
  unitId         String              @unique @map("unit_id")
  serviceType    String              @map("service_type") // police | ambulance | fire
  phoneNumber    String?             @map("phone_number")
  status         String              @default("off-duty")
  location       ResponderLocation?
  assignments    DispatchAssignment[]

  @@map("responders")
}

model ResponderLocation {
  responderId String    @id @map("responder_id") @db.Uuid
  position    Unsupported("geography(Point, 4326)")
  seq         BigInt    @default(0)
  observedAt  DateTime  @map("observed_at") @db.Timestamptz()
  updatedAt   DateTime  @updatedAt @map("updated_at") @db.Timestamptz()
  responder   Responder @relation(fields: [responderId], references: [id])

  @@map("responder_locations")
}

model DispatchAssignment {
  id          String    @id @default(uuid()) @db.Uuid
  incidentId  String    @map("incident_id") @db.Uuid
  responderId String    @map("responder_id") @db.Uuid
  serviceType String    @map("service_type")
  status      String    // reserved | calling | acknowledged | en_route | completed | cancelled
  releasedAt  DateTime? @map("released_at") @db.Timestamptz()
  createdAt   DateTime  @default(now()) @map("created_at") @db.Timestamptz()
  incident    Incident  @relation(fields: [incidentId], references: [id])
  responder   Responder @relation(fields: [responderId], references: [id])

  @@map("dispatch_assignments")
}

model OutboxEvent {
  id            String    @id @default(uuid()) @db.Uuid
  aggregateType String    @map("aggregate_type")
  aggregateId   String    @map("aggregate_id")
  eventType     String    @map("event_type")
  payload       Json
  attempts      Int       @default(0)
  leaseOwner    String?   @map("lease_owner")
  leaseUntil    DateTime? @map("lease_until") @db.Timestamptz()
  publishedAt   DateTime? @map("published_at") @db.Timestamptz()
  createdAt     DateTime  @default(now()) @map("created_at") @db.Timestamptz()

  @@index([publishedAt, leaseUntil, createdAt], map: "idx_outbox_pending")
  @@map("outbox_events")
}
```

#### Custom SQL Migrations Alongside Prisma
Prisma migrations include raw SQL files (`prisma/migrations/*/migration.sql`) for PostgreSQL features not expressed directly in PSL:
- **PostGIS GIST Index:** `CREATE INDEX idx_responder_location_gist ON responder_locations USING GIST (position);`
- **Zero Double-Dispatch Partial Unique Index:**
  ```sql
  CREATE UNIQUE INDEX idx_active_assignment
    ON dispatch_assignments (responder_id)
    WHERE released_at IS NULL;
  ```
- **Deduplication Unique Constraints:** `CREATE UNIQUE INDEX idx_webhook_dedup ON webhook_events (provider, provider_event_id);`
- **Monthly Partitioning:** Partition `location_history` and `audit_logs` by `created_at` (`RANGE`) so old telemetry drops cheaply without vacuum stalls.

#### How Prisma + PostGIS Executes Critical Queries
1. **Nearest Eligible Unit Shortlist (`dispatch-service` via `prisma.$queryRaw`):**
   ```sql
   SELECT r.id, r.unit_id, r.phone_number,
          ST_Y(p.position::geometry) AS lat,
          ST_X(p.position::geometry) AS lng
   FROM responders AS r
   JOIN responder_locations AS p ON p.responder_id = r.id
   WHERE r.jurisdiction_id = $1::uuid
     AND r.service_type = $2
     AND r.status = 'on-duty'
     AND p.observed_at > now() - interval '30 seconds'
     AND ST_DWithin(p.position, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, 25000)
     AND NOT EXISTS (
       SELECT 1 FROM dispatch_assignments AS a
       WHERE a.responder_id = r.id AND a.released_at IS NULL
     )
   ORDER BY p.position <-> ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography
   LIMIT 5;
   ```
2. **Atomic Reservation + Outbox (`prisma.$transaction`):**
   Inside a short transaction, `dispatch-service` locks the chosen responder (`SELECT id FROM responders WHERE id = $1 FOR UPDATE SKIP LOCKED`), verifies `incidents.version`, inserts `dispatch_assignments` + `dispatch_attempts`, and inserts `outbox_events` atomically.
3. **CQRS Read Replicas & PgBouncer (Avoid AWS RDS Proxy):**
   - Host the database on **Amazon RDS for PostgreSQL (Multi-AZ Primary + Read Replicas)** with PostGIS enabled, or upgrade to **Amazon Aurora PostgreSQL** only if you exceed 5 read replicas or need sub-100ms replication lag.
   - Configure `@prisma/extension-read-replicas` in `packages/db` so `incident-service` list/dashboard queries route to Read Replicas while all mutations and reservations stay strictly on the Primary.
   - Route all Prisma runtime traffic through **PgBouncer containers (transaction pooling mode)** (`?pgbouncer=true`) rather than **AWS RDS Proxy**. Prisma prepared statements and queries larger than 16 KB (such as call transcripts or telemetry batches) trigger session pinning in RDS Proxy and defeat connection multiplexing.

---

### 5.2 Redis Architecture on Amazon ElastiCache (`backend/packages/redis`)

**Amazon ElastiCache for Valkey or Redis (`ioredis` in Cluster Mode with TLS)** absorbs high-churn telemetry, caching, rate limiting, and real-time distribution so RDS PostgreSQL stays fast for ACID transactions. Use `{...}` hash tags on multi-key Lua rate-limiter scripts so Cluster Mode avoids `CROSSSLOT` errors.

| Redis Capability | Keyspace / Pattern | Commands & TTL | Owner Service(s) | Purpose at 1M Scale |
|---|---|---|---|---|
| **Hot Geospatial Index** | `orbit:geo:{jurisdictionId}:{serviceType}` | `GEOADD`, `GEOSEARCH`, `ZREM` | `location-service`, `dispatch-service` | Sub-millisecond nearest-unit candidate lookup across 5,000+ moving responders. |
| **Responder Freshness & Seq** | `orbit:unit:state:{unitId}` (Hash) | `HSET`, `HGETALL`, `EXPIRE 60` | `location-service` | Stores `{ lat, lng, seq, observedAt, status }`; drops out-of-order GPS fixes and expires stale units automatically. |
| **GPS Ingestion Stream** | `orbit:stream:location_ingest` | `XADD` (`MAXLEN ~ 200000`), `XREADGROUP`, `XACK` | `location-service` → `location-sink-worker` | Buffers 1,000–10,000 GPS pings/sec and flushes batched PostGIS `UPSERT`s every 1–2s. |
| **Route & ETA Cache** | `orbit:cache:eta:{incidentId}:{unitId}` | `SETEX 15` (or invalidation on >150m move) | `location-service` | Prevents 5,000 tracking viewers from triggering 5,000 Google Maps Routes API calls. |
| **Gateway Rate Limiting** | `orbit:rl:{scope}:{principalId}` | Lua sliding-window / token-bucket | `api-gateway` | Enforces per-IP, per-caller, and per-unit quotas before hitting backend services or Google Maps/Gemini. |
| **Idempotency Store** | `orbit:idem:{route}:{idempotencyKey}` | `SET NX EX 86400` | `api-gateway`, `dispatch-service` | Fast-path duplicate command detection alongside durable DB constraints. |
| **Realtime Pub/Sub Fan-Out** | `orbit:rt:jurisdiction:{id}`, `orbit:rt:unit:{id}`, `orbit:rt:incident:{id}` | `PUBLISH`, `SUBSCRIBE` | `location-service`, `outbox-relay` → `realtime-gateway` | Broadcasts scoped state & throttled map deltas across horizontally scaled WebSocket servers. |

#### Redis Failure & Consistency Guardrails
- **Never Dispatch from Stale Cache Alone:** `dispatch-service` may pre-filter candidates with Redis `GEOSEARCH`, but **always verifies unit availability, freshness, and active assignment exclusivity in PostgreSQL (`dispatch_assignments`)** inside the reservation transaction.
- **Degraded Redis Fallback:** If Redis is temporarily unreachable, `location-service` falls back to writing `responder_locations` directly for critical units (with circuit-broken throttling), and `dispatch-service` queries PostGIS `responder_locations` (`observed_at > now() - interval '30 seconds'`) directly.

---

## 6. Microservice Boundaries & Responsibilities

### 6.1 API Gateway (`backend/gateway`)
- **Pattern:** Express (TypeScript) **HTTP/REST-to-gRPC Edge Gateway** (fronted by Amazon CloudFront, AWS WAF, and an Application Load Balancer). Browsers and external webhooks (Vapi) speak HTTPS/JSON to CloudFront, which proxies `/v1/*` to the ALB and Gateway; the Gateway translates validated requests into **typed gRPC calls over HTTP/2** to internal microservices.
- **Responsibilities:**
  - **Protocol Translation & Validation:** Validates incoming JSON payloads via Zod (`packages/contracts`), maps REST endpoints (`/v1/incidents`, `/v1/dispatch/:ticketId`, etc.) to Protobuf RPCs, and translates gRPC status codes (`NOT_FOUND`, `FAILED_PRECONDITION`, `ABORTED`, `DEADLINE_EXCEEDED`) into consistent HTTP status codes (`404`, `409`, `504`).
  - **Authentication Offloading (Cookie-Based JWT):** For admin/dispatcher sessions, the Gateway reads the standard **RS256 JWT** from the `HttpOnly` cookie (`orbit_admin_jwt` via `cookie-parser`, with `credentials: true` CORS for Vite), verifies its signature via `auth-service`'s cached JWKS/gRPC endpoint, and enforces CSRF checks (`SameSite=Lax` + `Origin` verification / CSRF header) on mutating requests. Verified claims are injected as internal gRPC metadata (`x-user-id`, `x-user-role`, `x-jurisdiction-id`, `x-unit-id`). Microservices reject gRPC calls missing verified internal claims/mTLS identity.
  - **Distributed Rate Limiting:** Redis sliding-window/token-bucket limits per IP, per caller session, and per responder (`POST /v1/responders/me/location` vs `POST /v1/maps/*`).
  - **Webhook Security:** Validates Vapi HMAC signatures / shared webhook secrets before invoking `IntakeService.IngestWebhook` over gRPC.
  - **Correlation, Deadlines & Tracing:** Sets per-RPC gRPC deadlines (`deadline = now + budgetMs`), propagates `x-correlation-id` and W3C `traceparent` in gRPC metadata, and enforces CSP/CORS headers (replacing `next.config.mjs`).

### 6.2 `auth-service` (Admin Cookie-JWT Authentication)
- Replaces `lib/admin-auth.js` (which currently stores a custom 2-part `payload.hmac` string in `orbit_admin_session` rather than a standard 3-part JWT) and `app/api/admin-auth/*`.
- Fixes current critical security gaps: removes plain-text password comparison and hardcoded HMAC fallback secret (`ADMIN_SESSION_SECRET`).
- Uses **bcrypt** (cost factor ≥ 12, enforcing a 72-byte UTF-8 max length check to avoid silent truncation) password hashing for admins/dispatchers/supervisors.
- **Cookie-Delivered JWT Flow for Admins:**
  - **Login (`POST /v1/auth/admin/login` → `AuthService.LoginAdmin`):** Issues a standard 3-part **RS256 JWT** (`header.payload.signature`, claims `{ sub, email, role, jurisdictionId, jti, iat, exp }`, 15m TTL) stored inside an **`HttpOnly`, `Secure`, `SameSite=Lax` cookie (`orbit_admin_jwt`)**—never in `localStorage` or readable by client JavaScript—so XSS cannot exfiltrate admin tokens.
  - **Silent Refresh (`POST /v1/auth/admin/refresh`):** Issues a separate **`HttpOnly` refresh cookie (`orbit_admin_refresh`, `Path=/v1/auth/refresh`, `SameSite=Strict`)** backed by a hashed, revocable session record in PostgreSQL, rotating `orbit_admin_jwt` seamlessly before expiry.
  - **Logout (`POST /v1/auth/admin/logout`):** Clears both cookies (`maxAge: 0`) and revokes the hashed refresh session record in PostgreSQL so new access tokens cannot be minted (no token state is stored in Redis; short-lived `orbit_admin_jwt` tokens remain stateless until `exp`).
  - **CSRF Defense:** Combines `SameSite=Lax` (and `SameSite=Strict` on refresh) with strict `Origin`/`Referer` validation on the API Gateway for all state-changing routes.
- Issues **scoped, expiring capability tokens** for anonymous callers (`trackingToken` tied strictly to one `incidentId`) so `/track/:ticketId` cannot enumerate other incidents or download fleet GPS.

### 6.3 `intake-service`
- Replaces `app/api/vapi-webhook/route.js` and browser submission inside `components/CallButton.js`.
- **Two-Step Call Correlation:** Before the Vite browser widget starts a Vapi call, it requests `POST /v1/intake/sessions` to obtain a server-generated `correlationId`. Both the browser transcript fallback and Vapi `end-of-call-report` carry this key.
- **Persist-First Intake:** Within **one PostgreSQL transaction**, `intake-service` deduplicates by `(provider, provider_event_id)` and `(provider, provider_call_id)`, inserts the `incidents` row (`status = 'new'`) so dispatchers see the emergency immediately (< 100ms), and writes an `incident.created` row to `outbox_events`.
- **Zero Synchronous AI/Geo Blocking:** Geocoding and Gemini/Groq classification move completely off the webhook critical path into `enrichment-worker`.

### 6.4 `incident-service`
- Replaces `app/api/tickets/route.js`, `app/api/tickets/[id]/route.js`, `/approve`, and `/reject`.
- **Strict State Machine + Optimistic Concurrency Control (OCC):**
  - Every `approve`, `reject`, or `resolve` request requires `expectedVersion`.
  - SQL update runs `UPDATE incidents SET status = $next, version = version + 1 WHERE id = $1 AND version = $2 AND status = $expected`. Two concurrent admins cannot overwrite each other (`409 Conflict`).
- **CQRS Read Optimizations:**
  - List queries (`GET /v1/incidents`) use **cursor-based pagination** `(created_at, id)` and slim projections (excluding `transcript`, `dispatch_log`, and full route geometry), served from **PostgreSQL Read Replicas** for dispatchers scoped to their `jurisdiction_id`.
  - Detail queries (`GET /v1/incidents/:id`) fetch full transcripts/audit trails only on demand.

### 6.5 `dispatch-service` & `telephony-worker`
- Replaces `app/api/dispatch/[ticketId]/route.js`, `lib/dispatch.js`, and `lib/twilio.js`.
- **Idempotency:** `POST /v1/incidents/:id/dispatch` requires an `Idempotency-Key` header. Retries return the original operation status without placing duplicate calls.
- **Atomic Unit Reservation (Zero Double-Dispatch):**
  - Queries candidate units (fresh position `< 30s`, `status = 'on-duty'`, matching `service_type` and `jurisdiction_id`) using Redis GEO / PostGIS `ST_DWithin`.
  - Ranks top 5 candidates via cached Google Maps Routes / Distance Matrix travel-time *outside* the database transaction.
  - Opens a short PostgreSQL transaction: locks the candidate responder row (`SELECT ... FOR UPDATE SKIP LOCKED`), verifies no active assignment exists (`UNIQUE INDEX ON dispatch_assignments(responder_id) WHERE released_at IS NULL`), inserts `dispatch_assignments` (`status = 'reserved'`) and `dispatch_attempts` (`status = 'pending'`), and writes a `dispatch.attempt_requested` outbox event.
- **Provider Execution (`telephony-worker`):**
  - Consumes `dispatch.attempt_requested` from **Amazon SQS** (`emergency-dispatch` Standard queue) using long polling (`WaitTimeSeconds: 20`). Keep at least two warm worker tasks polling continuously so pickup stays under 1 second.
  - Places outbound Vapi call (or Twilio fallback) with a strict timeout and provider idempotency key.
  - **Uncertain Outcome Handling:** Network timeouts after sending transition the attempt to `UNKNOWN` (not `dispatched` or `failed`) and trigger `escalation-worker` reconciliation before retrying another call.
  - **Coverage Tracking:** Per-service status (`police`, `ambulance`, `fire`) is tracked independently so partial coverage or zero successful calls is visibly flagged to dispatchers.

### 6.6 `location-service` & `location-sink-worker`
- Replaces `app/api/responders/route.js` and `app/api/mappls/route.js` (migrating from Mappls to **Google Maps Platform**).
- **Decoupled Telemetry vs. Duty State:**
  - `POST /v1/responders/me/location` accepts `{ lat, lng, accuracy, heading, observedAt, seq }`.
  - **Never alters duty or assignment state** (fixes the current race where a GPS ping in `app/api/responders/route.js` queries `tickets` and risks mutating status).
  - Rejects stale or out-of-order fixes (`seq <= lastSeq` or `observedAt` older than threshold).
  - Writes immediately to **Redis GEO** (`GEOADD responders:geo:{jurisdiction}:{service}`) + Redis Hash (`HSET responder:{id}`) + appends to a **Redis Stream** (`location:ingest`) + publishes throttled delta to **Redis Pub/Sub**.
- **Async Durable Persistence:** `location-sink-worker` consumes `location:ingest` in batches (e.g., every 1–2s or 500 events) and performs bulk `INSERT/UPSERT` into PostGIS `responder_locations` and time-partitioned `location_history`.
- **Shared Route & ETA Caching (Google Maps):** Google Maps **Routes API** (`computeRoutes`, `computeRouteMatrix`), **Geocoding API**, and **Places API** calls go exclusively through `location-service` / `enrichment-worker` with Redis caching and per-principal quotas, eliminating redundant billing/quota burn when 5,000 viewers watch the same incident.

### 6.7 `realtime-gateway`
- Replaces direct client `supabase.channel(...)` subscriptions (`lib/supabase-browser.js`).
- **Cookie-JWT WebSocket Handshake:** Admin/dispatcher browsers never pass JWTs in query strings or JS payloads—`realtime-gateway` reads and verifies the `orbit_admin_jwt` `HttpOnly` cookie directly on the HTTP `Upgrade` handshake.
- **Scoped Rooms (Fixing the 200k refetches/sec amplification problem):**
  - **Dispatcher rooms:** `jurisdiction:{id}:incidents` and `jurisdiction:{id}:map` (pushes coalesced location deltas every 1–2 seconds and incident state deltas—clients do **not** refetch the full list on every event).
  - **Responder private room:** `unit:{unitId}:assignments` (only receives its own new/updated dispatch assignments—no polling `GET /api/tickets?status=dispatched`).
  - **Caller tracking room:** `incident:{ticketId}:tracking` (authenticated by caller tracking token; receives only sanitized progress + shared ETA, never fleet-wide responder data).
- **Reconnect Recovery:** Every event carries a monotonic `version` / stream offset. On WebSocket reconnect or sequence gap, the client fetches one scoped REST snapshot and resumes delta application.

### 6.8 Inter-Service Communication: gRPC + Protobuf Design (`backend/packages/proto`)

All synchronous backend communication (API Gateway → Microservices and Microservice ↔ Microservice) uses **gRPC (Protocol Buffers v3 over HTTP/2)** via `@grpc/grpc-js` and `ts-proto` code generation:

| Communication Path | Protocol | Why |
|---|---|---|
| Vite SPA ↔ API Gateway | HTTPS / JSON (REST) | Native browser support, CDN/WAF inspection, simple client caching. |
| Vite SPA ↔ `realtime-gateway` | WSS (WebSocket) | Bi-directional push for live maps, responder assignments, and tracking. |
| **API Gateway ↔ Backend Services** | **gRPC (HTTP/2 + Protobuf)** | Strongly typed `.proto` contracts, binary framing, multiplexing, deadline propagation. |
| **Microservice ↔ Microservice (Sync)** | **gRPC (HTTP/2 + mTLS)** | Low-latency RPCs (e.g., `DispatchService` → `LocationService.FindNearestCandidates`, `IncidentService.GetIncident`). |
| **Async / Durable / Telemetry** | **Amazon SQS + Redis Streams** | Decoupled retries, dead-lettering (`orbit-dead`), and burst buffering (AI enrichment, outbound calls, 10k/s GPS sink). |

#### Example Protobuf Service Definitions (`backend/packages/proto/`)

```protobuf
syntax = "proto3";
package orbit.dispatch.v1;

service DispatchService {
  rpc TriggerDispatch (TriggerDispatchRequest) returns (TriggerDispatchResponse);
  rpc AcknowledgeAssignment (AckAssignmentRequest) returns (AckAssignmentResponse);
  rpc GetActiveAssignment (GetActiveAssignmentRequest) returns (GetActiveAssignmentResponse);
}

message TriggerDispatchRequest {
  string incident_id = 1;
  repeated string services = 2; // police, ambulance, fire
  int32 expected_incident_version = 3;
  string idempotency_key = 4;
}

message ServiceCoverage {
  string service_type = 1;
  string status = 2; // reserved | calling | acknowledged | uncovered | failed
  string assigned_unit_id = 3;
}

message TriggerDispatchResponse {
  string dispatch_operation_id = 1;
  repeated ServiceCoverage coverage = 2;
}
```

```protobuf
syntax = "proto3";
package orbit.location.v1;

service LocationService {
  rpc IngestLocation (IngestLocationRequest) returns (IngestLocationResponse);
  rpc FindNearestFreeCandidates (FindCandidatesRequest) returns (FindCandidatesResponse);
  rpc ComputeRouteEta (ComputeRouteEtaRequest) returns (ComputeRouteEtaResponse);
}
```

#### gRPC Operational Standards for 1M Scale
1. **Strict Deadlines & Cancellation:** Every Gateway-to-service and service-to-service gRPC call carries a hard `deadline` (e.g., `500ms` for intake/reads, `1500ms` for dispatch reservation). If the caller times out, HTTP/2 `RST_STREAM` cancels downstream work.
2. **Safe Retry Policy (gRPC Service Config):** Configure automatic retries *only* for `UNAVAILABLE` / `RESOURCE_EXHAUSTED` on read RPCs or write RPCs carrying an `idempotency_key` (`maxAttempts: 3`, exponential backoff). Never blindly retry non-idempotent mutations.
3. **Load Balancing & Channel Pooling:** Because gRPC multiplexes over long-lived HTTP/2 connections, standard L4 TCP load balancers pin traffic to one pod. Use **L7 Envoy proxy**, **ECS Service Connect**, or **client-side round-robin DNS (`dns:///incident-service.orbit.svc.cluster.local:50053`)** across EKS headless services.
4. **Interceptors (`packages/auth-middleware` & `packages/observability`):** Shared gRPC server/client interceptors automatically propagate `x-correlation-id`, OpenTelemetry `traceparent`, verified caller claims, and export per-RPC `grpc_server_handling_seconds` histograms to Prometheus.
5. **Health Probes:** Every gRPC service implements the standard `grpc.health.v1.Health` check for orchestrator readiness/liveness probes.

---

## 7. Distributed Systems Concepts & Scale-to-1M Design

### 7.1 Capacity Model (1,000,000 Registered Users)
*Note: 1M registered users ≠ 1M concurrent emergency calls. Planning assumes regional bursts and 10× surge headroom:*

| Metric | Nominal Load | 10× Surge Target | Architectural Mechanism |
|---|---:|---:|---|
| Registered Users | 1,000,000 | — | Partitioned RDS PostgreSQL + CloudFront/S3 Vite SPA |
| Concurrent Sessions | 10,000 | 100,000 | Horizontal stateless Express pods + WebSocket fan-out cluster |
| Active Responders (5s GPS) | 5,000 (1,000 req/s) | 10,000 req/s | ElastiCache GEO hot ingestion + batched `location-sink-worker` |
| Active Tracking Viewers | 5,000 | 50,000 | WebSocket incident rooms + shared ElastiCache ETA cache |
| Concurrent Dispatchers | 200 | 1,000 | Jurisdiction-scoped WS delta batching + RDS Read Replicas |
| Incident Intake | ~10,000/day | Regional spike (e.g., 500/min) | Persist-first intake + Amazon SQS async AI/Geo buffering |

### 7.2 Core Distributed Patterns Applied

1. **Transactional Outbox Pattern (Zero Lost Events):**
   - Business state (`incidents`, `dispatch_assignments`) and `outbox_events` are committed in the **same local ACID transaction**.
   - `outbox-relay` claims pending rows using `FOR UPDATE SKIP LOCKED` with expiring leases, maps `eventType` directly to the destination **Amazon SQS Standard queue**, and publishes via `SendMessageBatch`, marking rows published only after SQS returns HTTP 200.
2. **Dispatch Saga (Orchestration + Compensation):**
   - `Approve Incident` → `Reserve Eligible Units (Local Tx)` → `Publish Dispatch Command` → `Place Outbound Call (Vapi/Twilio)` → `Await Responder Ack (Deadline Timer)`.
   - **Compensations:** If Vapi returns failure, or `escalation-worker` sees `deadline_at < now()` with no responder ACK, the Saga marks the attempt `NO_RESPONSE`/`FAILED`, releases the unit reservation cleanly, and either reserves the next candidate or escalates to a human supervisor.
3. **Priority-Isolated Queues (Bulkheads) in Amazon SQS:**
   - Dedicated **Standard SQS Queues** (not FIFO, because Postgres unique constraints and OCC `version` checks already guarantee deduplication and ordering without FIFO throughput bottlenecks):
     - `emergency-dispatch` (Critical — dedicated warm worker pool, `WaitTimeSeconds: 20`, strict SLA `< 1s` pickup)
     - `emergency-escalation` (Critical)
     - `incident-created` (Critical)
     - `ai-classification` (High — isolated so Gemini/Groq latency spikes never delay dispatch)
     - `location-geocoding` (High)
     - `notification-send` (Normal — wired to **Amazon SNS** and **Amazon SES**)
   - Workers apply exponential backoff with jitter via `ChangeMessageVisibility`. Messages exceeding `maxReceiveCount` move via SQS `RedrivePolicy` to the `orbit-dead` DLQ, triggering **CloudWatch Alarms** to PagerDuty or Slack via **Amazon SNS**. Use **ElasticMQ** locally in `docker-compose.yml`.
4. **Circuit Breakers & Graceful Degradation:**
   - Wrap Gemini, Groq, Google Maps, Vapi, and Twilio clients in **Circuit Breakers** (`opossum` or custom state machine: Closed → Open → Half-Open).
   - If Gemini and Groq both trip Open, `enrichment-worker` marks `ai_status = 'manual_review_required'` (never silently faking a mock classification in production!) so dispatchers can still triage and dispatch manually.
   - If Google Maps trips Open, `dispatch-service` falls back to PostGIS straight-line (`ST_Distance`) shortlist ranking and flags ETA as approximate.
5. **Connection Pooling & Backpressure:**
   - All Postgres-backed Express services connect through **PgBouncer (transaction pooling mode)** so 100+ microservice pods don't exhaust Postgres `max_connections`.
   - Workers enforce bounded `prefetch` counts and backpressure concurrency limits matching downstream provider rate quotas.
6. **Observability & Distributed Tracing:**
   - Every request from Vite → CloudFront → ALB → Gateway → Service → Outbox → Amazon SQS → Worker propagates a `correlationId` and OpenTelemetry `traceparent`.
   - Structured Pino logs automatically redact PII (`caller_phone`, `transcript`, exact home address) before shipping to **Amazon CloudWatch Logs**, while **ADOT** exports traces to **AWS X-Ray** and metrics to **Amazon Managed Service for Prometheus**.

---

## 8. Next.js to Vite + Express Migration Map

| Current Next.js Artifact | Target Location & Change |
|---|---|
| `app/page.js`, `components/CallButton.js` | `frontend/src/features/caller/` — Replace `next/link` with `react-router-dom`, `NEXT_PUBLIC_VAPI_*` with `VITE_VAPI_*`, add `correlationId` session handshake. |
| `app/admin/page.js`, `app/admin/login/page.js`, `components/Ticket*.js` | `frontend/src/features/admin/` — Replace `next/navigation` & `dynamic(..., { ssr: false })` (no SSR needed in Vite), send API/WS requests with `credentials: 'include'` (`orbit_admin_jwt` `HttpOnly` cookie), and swap `getSupabaseBrowser()` for `realtime-gateway` WebSocket + cursor-paginated REST API. |
| `app/responder/page.js` | `frontend/src/features/responder/` — Replace 10s `/api/tickets?status=dispatched` polling with private WebSocket assignment channel + throttled GPS emitter to `/v1/responders/me/location`. |
| `app/track/[ticketId]/page.js` | `frontend/src/features/tracking/` — Authenticate via incident-scoped tracking token; stop downloading full responder list or recalculating Google Maps routes per viewer. |
| `components/IncidentMap.js` | `frontend/src/components/IncidentMap.tsx` — Migrate from `mappls-web-maps` & hardcoded `MAPPLS_SDK_URL` to **Google Maps JavaScript API** (`@vis.gl/react-google-maps` + `VITE_GOOGLE_MAPS_API_KEY`); support incremental marker updates rather than full re-renders. |
| `next.config.mjs` (CSP headers) | **CloudFront Response Headers Policy** (for S3 SPA) + `backend/gateway` `helmet` middleware (replace Mappls domains with `https://maps.googleapis.com` and `https://maps.gstatic.com`). |
| `app/api/admin-auth/*`, `lib/admin-auth.js` | `backend/services/auth-service/` — Upgrade to bcrypt + **RS256 JWT stored inside `HttpOnly` cookies** (`orbit_admin_jwt` + revocable `orbit_admin_refresh`), replacing the custom 2-part HMAC cookie (`orbit_admin_session`). |
| `app/api/vapi-webhook/route.js` | `backend/services/intake-service/` + `backend/workers/enrichment-worker/` — Remove `memoryStore`, verify Vapi signatures, deduplicate, persist first, classify async. |
| `app/api/tickets/**` | `backend/services/incident-service/` — Enforce RBAC/jurisdiction checks, OCC `version`, cursor pagination, explicit command endpoints instead of unrestricted `PATCH`. |
| `app/api/dispatch/[ticketId]/route.js`, `lib/dispatch.js`, `lib/twilio.js` | `backend/services/dispatch-service/` + `backend/workers/telephony-worker/` — Atomic PostGIS/Postgres unit locking, Saga state tracking, per-attempt audit rows. |
| `app/api/responders/route.js`, `app/api/mappls/route.js`, `lib/mappls.js` | `backend/services/location-service/` + `backend/workers/location-sink-worker/` — Redis GEO ingestion + cached **Google Maps Platform** (Geocoding, Routes, Places) proxy with rate limits. |
| `lib/gemini.js` | `backend/workers/enrichment-worker/` — Circuit-broken Gemini/Groq adapter; remove silent mock fallback in production mode. |
| `package.json` (`mcp*` scripts) | Remove orphaned `mcp*` scripts referencing deleted `mcp-server/` directory. |

### 8.1 Mappls → Google Maps Platform Migration Details

| Capability | Legacy (Next.js + Mappls) | Target (Vite + Express + Google Maps Platform) |
|---|---|---|
| **Interactive Map UI** | `mappls-web-maps` + hardcoded `MAPPLS_SDK_URL` in `components/IncidentMap.js` | `@vis.gl/react-google-maps` (Maps JavaScript API) with `VITE_GOOGLE_MAPS_API_KEY` (HTTP referrer-restricted) and Advanced Markers (`mapId`). |
| **Geocode / Reverse Geocode** | `lib/mappls.js` (`geocode`, `reverseGeocode` via OAuth2 token) | Google Maps **Geocoding API** in `enrichment-worker` & `location-service` using server-side `GOOGLE_MAPS_API_KEY` (IP-restricted) + Redis cache (`orbit:cache:geo:{hash}`). |
| **ETA Matrix & Route Polyline** | `lib/mappls.js` (`distanceMatrix`, `getRoute`) | Google Maps **Routes API** (`computeRouteMatrix` for top-5 free units; `computeRoutes` for encoded polyline + traffic-aware ETA) cached in Redis (`orbit:cache:eta:{incidentId}:{unitId}`). |
| **Nearby Place Lookup** | `lib/mappls.js` (`nearbySearch`) | Google Maps **Places API (New)** (`places:searchNearby`) behind `POST /v1/maps/nearby` with Gateway rate limits. |
| **CSP Policy** | `next.config.mjs` allowing `*.mappls.com` | Update CloudFront Response Headers Policy and Gateway CSP to allow `https://maps.googleapis.com`, `https://maps.gstatic.com`, and `data:` / `blob:` map tiles/workers. |

---

## 9. Phased Migration Roadmap (Strangler Fig Strategy)

Avoid a "big-bang" rewrite. Migrate incrementally behind the new Express API Gateway while keeping the system verifiable at every step:

### Phase 1: Foundation, Contracts & Schema Hardening
- Initialize a root `tsconfig.base.json` (`"strict": true`), shared root ESLint + Prettier config, `frontend/` (Vite + React + TypeScript), and `backend/` TypeScript workspace with `packages/proto` (Protobuf v3 + `ts-proto`), `packages/contracts`, `packages/observability`, `packages/db`, and `packages/redis`. Every service must follow the MVC folder layout (`src/{app.ts,server.ts,config/,routes/,controllers/,services/,models/,middleware/,utils/}`) and be written strictly in TypeScript (`.ts` / `.tsx`).
- Initialize **Prisma (`prisma/schema.prisma`)** with `postgresqlExtensions = [postgis]` on **Amazon RDS for PostgreSQL** with **PgBouncer** connection pooling (not RDS Proxy); run additive migrations adding `version` to `incidents`, `jurisdiction_id`, `responder_locations` (`geography(Point, 4326)` + `GIST` index), `dispatch_assignments` (partial unique index `WHERE released_at IS NULL`), `dispatch_attempts`, `webhook_events`, `audit_logs`, and `outbox_events`.
- Build `backend/gateway` (Express REST-to-gRPC translator) and `auth-service` (gRPC `AuthService` with JWT + bcrypt + RBAC).

### Phase 2: Extract High-Risk & High-Throughput Paths
- Extract `intake-service` + `outbox-relay` + `enrichment-worker` backed by **Amazon SQS** (decouples Vapi webhooks from Gemini/Google Maps latency and removes `memoryStore`).
- Extract `location-service` + `location-sink-worker` + **ElastiCache** Redis GEO (absorbs 1,000–10,000 GPS pings/sec off RDS PostgreSQL).
- Stand up `realtime-gateway` behind **CloudFront + ALB (`idle_timeout = 3600s`)** backed by ElastiCache Pub/Sub to replace direct browser Supabase Realtime.

### Phase 3: Extract Core Domain & Saga Orchestration
- Extract `incident-service` (cursor pagination, OCC state transitions) and `dispatch-service` + `telephony-worker` + `escalation-worker` (atomic reservations, Standard SQS priority queues, Vapi/Twilio circuit breakers).
- Cut over Vite `frontend/` pages (`/`, `/admin`, `/responder`, `/track/:ticketId`) to point exclusively at `backend/gateway` and `realtime-gateway`.
- Decommission Next.js `app/api/*` routes.

### Phase 4: Scale Validation & Production Gates (1M Readiness)
- **Concurrency Tests:** Simulate 2 dispatchers approving/dispatching the same unit simultaneously → assert 1 reservation, 1 conflict, zero double-calls.
- **Idempotency & Crash Recovery:** Replay Vapi webhooks 10× and kill `telephony-worker` mid-flight → assert 1 incident and reconciled `UNKNOWN` attempt.
- **Load & Surge Benchmarks (k6):** Run 10,000 GPS writes/sec + 5,000 tracking WS connections + 500 intake calls/min + simulated Gemini outage; verify dispatch pickup stays `< 1s p95` and intake `< 500ms p95`.
