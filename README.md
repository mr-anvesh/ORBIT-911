# ORBIT 2.0

ORBIT 2.0 is an AI-assisted emergency dispatch platform built as a TypeScript monorepo. A React and Vite client talks to an Express API Gateway and a WebSocket realtime gateway backed by five gRPC microservices, PostgreSQL with PostGIS, Valkey (Redis-compatible), SQS-compatible queues (ElasticMQ locally), and five background workers.

## Directory layout

- `frontend/`: React 19, Vite 6, React Router, TanStack Query, Zustand, Google Maps (`@vis.gl/react-google-maps`), and Vapi web SDK (`@vapi-ai/web`).
- `backend/gateway/`: Express 5 REST API Gateway (`/v1/*`) with Zod validation, RS256 cookie-JWT auth, CSRF origin checks, rate limiting, and gRPC clients.
- `backend/services/`:
  - `auth-service`: gRPC authentication, RS256 JWT issuance, JWKS, refresh sessions, and HS256 tracking tokens.
  - `intake-service`: gRPC call session handshake, webhook deduplication, and atomic incident plus outbox creation.
  - `incident-service`: gRPC cursor-paginated reads and optimistic-concurrency incident transitions.
  - `dispatch-service`: gRPC candidate lookup, atomic unit reservation, and dispatch attempt creation.
  - `location-service`: gRPC GPS ingestion, Redis GEO indexing, PostGIS fallback, ETA caching, and Google Maps proxy.
  - `realtime-gateway`: HTTP and RFC 6455 WebSocket server fanning out Redis Pub/Sub deltas to scoped rooms.
- `backend/workers/`:
  - `outbox-relay`: claims unpublished `outbox_events` rows with `FOR UPDATE SKIP LOCKED` and publishes to SQS.
  - `enrichment-worker`: geocodes incidents and runs Gemini and Groq AI triage with circuit breakers.
  - `telephony-worker`: places outbound Vapi or fallback Twilio dispatch calls.
  - `escalation-worker`: scans expired dispatch deadlines, reconciles `unknown` attempts, and escalates.
  - `location-sink-worker`: drains the `orbit:stream:location_ingest` stream into PostGIS tables.
- `backend/packages/`: shared workspace packages (`auth-middleware`, `contracts`, `db`, `messaging`, `observability`, `proto`, `redis`).
- `infra/`: local ElasticMQ queue configuration (`infra/local/elasticmq.conf`).

## Prerequisites

- Node.js 20 or later.
- `pnpm` matching the workspace lockfile.
- Docker and Docker Compose (for local PostgreSQL/PostGIS, PgBouncer, Valkey, and ElasticMQ).

## Local quickstart

1. Copy the environment template and fill in any external provider keys you need.

   ```bash
   cp .env.example .env
   ```

2. Start local backing services.

   ```bash
   docker compose up -d
   ```

   This starts PostgreSQL/PostGIS on `5432`, PgBouncer on `6432`, Valkey on `6379`, and ElasticMQ on `9324` (stats on `9325`).

3. Install workspace dependencies.

   ```bash
   pnpm install
   ```

4. Generate the Prisma client and apply migrations against the direct PostgreSQL port.

   ```bash
   pnpm --filter @orbit/db generate
   DATABASE_URL="postgresql://orbit:orbit_dev_password@localhost:5432/orbit" \
   DIRECT_URL="postgresql://orbit:orbit_dev_password@localhost:5432/orbit" \
   pnpm --filter @orbit/db exec prisma migrate deploy
   ```

5. Build, typecheck, lint, and run tests across the workspace.

   ```bash
   pnpm build
   pnpm typecheck
   pnpm lint
   pnpm test
   ```

6. Regenerate TypeScript types from `.proto` definitions when contracts change.

   ```bash
   pnpm proto:generate
   ```

7. Run individual services or the Vite frontend dev server as needed. In `frontend/`, set `VITE_API_BASE_URL=http://localhost:4000` and `VITE_WS_BASE_URL=ws://localhost:4010/ws` because `frontend/vite.config.ts` currently proxies `/ws` to `ws://localhost:4001` while `realtime-gateway` defaults to `4010`.

## Service ports

| Component          | Protocol    | Default port | Purpose                                                           |
| ------------------ | ----------- | ------------ | ----------------------------------------------------------------- |
| `frontend`         | HTTP (Vite) | `5173`       | Caller, admin, responder, and tracking web app                    |
| `backend/gateway`  | HTTP REST   | `4000`       | Public `/v1/*` API Gateway plus `/healthz`, `/readyz`, `/metrics` |
| `realtime-gateway` | HTTP / WS   | `4010`       | WebSocket server (`/ws/*`) plus `/healthz`, `/readyz`, `/metrics` |
| `auth-service`     | gRPC        | `50051`      | Admin auth, JWKS, refresh sessions, tracking tokens               |
| `intake-service`   | gRPC        | `50052`      | Call session creation and Vapi webhook intake                     |
| `incident-service` | gRPC        | `50053`      | Incident queries and OCC lifecycle transitions                    |
| `dispatch-service` | gRPC        | `50054`      | Unit reservation, dispatch attempts, acknowledgements             |
| `location-service` | gRPC        | `50055`      | GPS ingest, nearest-unit search, ETA, nearby places               |
| `postgres`         | TCP         | `5432`       | PostGIS 16 primary database (direct URL for migrations)           |
| `pgbouncer`        | TCP         | `6432`       | Transaction-pooled database endpoint                              |
| `redis` (Valkey 8) | TCP         | `6379`       | GEO index, unit state, streams, cache, rate limits, Pub/Sub       |
| `elasticmq`        | HTTP        | `9324`       | Local SQS-compatible endpoint (stats UI on `9325`)                |

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md): implemented ORBIT 2.0 system design, data plane, outbox, dispatch flow, circuit breakers, observability, and security boundaries.
- [API_REFERENCE.md](./API_REFERENCE.md): REST `/v1/*` endpoints, WebSocket endpoints, gRPC RPC tables, cookie and CSRF contract, and error mapping.
- [MICROSERVICE_ARCHITECTURE.md](./MICROSERVICE_ARCHITECTURE.md): initial target microservice topology diagram and service summary.
- [Migration.md](./Migration.md): full migration plan and architectural rationale.
