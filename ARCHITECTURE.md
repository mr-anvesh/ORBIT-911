# 🏗️ ORBIT — System Architecture

This document describes the system architecture of the **ORBIT AI 911 Dispatch & Emergency Response System**, including data flow diagrams, component relationships, and the database schema.

---

## 1. High-Level System Overview

```mermaid
graph TB
    subgraph Caller["📞 Caller Side"]
        PHONE["Caller Phone"]
        WEB_CALLER["Web Caller\n(Vapi Widget)"]
    end

    subgraph Vapi["🎙️ Vapi Voice AI Platform"]
        VAPI_AGENT["Voice AI Agent\n(Inbound Call Handler)"]
        VAPI_TRANSCRIPT["Call Transcript\n& End-of-Call Report"]
    end

    subgraph ORBIT["🚀 ORBIT Next.js Application"]
        WEBHOOK["POST /api/vapi-webhook\n(Entry Point)"]
        GEMINI_AI["Gemini AI Orchestrator\n(lib/gemini.js)"]
        TICKETS_API["Tickets API\n(/api/tickets)"]
        DISPATCH_API["Dispatch API\n(/api/dispatch/[ticketId])"]
        RESPONDERS_API["Responders API\n(/api/responders)"]
    end

    subgraph Admin["🖥️ Admin Dashboard"]
        MAP["Real-Time Incident Map\n(Leaflet.js)"]
        TICKET_LIST["Ticket Queue\n& Detail View"]
        RESPONDER_VIEW["Responder Tracker"]
    end

    subgraph Dispatch["📡 Emergency Services"]
        VAPI_OUTBOUND["Vapi Outbound Call\n(AI Dispatch Operator)"]
        POLICE["🚔 Police Unit"]
        AMBULANCE["🚑 Ambulance Unit"]
        FIRE["🚒 Fire Unit"]
    end

    subgraph DB["🗄️ Supabase"]
        TICKETS_TABLE[("tickets table")]
        RESPONDERS_TABLE[("responders table")]
        REALTIME["Supabase Realtime\n(WebSocket)"]
    end

    PHONE --> VAPI_AGENT
    WEB_CALLER --> VAPI_AGENT
    VAPI_AGENT --> VAPI_TRANSCRIPT
    VAPI_TRANSCRIPT -->|"end-of-call-report webhook"| WEBHOOK
    WEBHOOK --> GEMINI_AI
    GEMINI_AI -->|"analysis JSON"| WEBHOOK
    WEBHOOK --> TICKETS_TABLE

    TICKETS_TABLE --> REALTIME
    REALTIME -->|"live updates"| TICKET_LIST
    REALTIME -->|"live updates"| MAP

    TICKET_LIST -->|"Admin: Approve"| DISPATCH_API
    DISPATCH_API --> VAPI_OUTBOUND
    DISPATCH_API --> TICKETS_TABLE

    VAPI_OUTBOUND --> POLICE
    VAPI_OUTBOUND --> AMBULANCE
    VAPI_OUTBOUND --> FIRE

    RESPONDERS_API <-->|"GPS ping"| RESPONDER_VIEW
    RESPONDERS_API --> RESPONDERS_TABLE
    RESPONDERS_TABLE --> REALTIME
    REALTIME --> MAP
```

---

## 2. Call Ingestion & Ticket Creation Flow

The core lifecycle of an emergency call from receipt to dispatch.

```mermaid
sequenceDiagram
    actor Caller
    participant Vapi as Vapi Voice AI
    participant Webhook as POST /api/vapi-webhook
    participant Gemini as Gemini AI (lib/gemini.js)
    participant Supabase as Supabase DB

    Caller->>Vapi: Places emergency 911 call
    Vapi->>Vapi: Handles call, records transcript
    Vapi->>Webhook: Send end-of-call-report webhook
    Webhook->>Webhook: Parse transcript & caller info
    Webhook->>Gemini: analyzeEmergency(transcript, location)
    Gemini->>Gemini: Classify severity, type, dispatch list
    Gemini-->>Webhook: Return JSON analysis
    Webhook->>Supabase: INSERT ticket (status: 'ai_analyzed')
    Supabase-->>Webhook: Return saved ticket
    Webhook-->>Vapi: 200 OK { success: true, ticket }
```

---

## 3. Admin Review & Dispatch Flow

How an admin reviews an AI-analyzed ticket and triggers emergency service dispatch.

```mermaid
sequenceDiagram
    actor Admin
    participant Dashboard as Admin Dashboard
    participant ApproveAPI as POST /api/tickets/[id]/approve
    participant DispatchAPI as POST /api/dispatch/[ticketId]
    participant DispatchLib as lib/dispatch.js
    participant Vapi as Vapi Outbound Call API
    participant Supabase as Supabase DB

    Dashboard->>Dashboard: Receives real-time ticket via Supabase Realtime
    Admin->>Dashboard: Reviews ticket, clicks "Approve & Dispatch"
    Dashboard->>ApproveAPI: POST (status → 'approved')
    ApproveAPI->>Supabase: UPDATE ticket status = 'approved'
    ApproveAPI-->>Dashboard: Return updated ticket

    Dashboard->>DispatchAPI: POST (services: ['police', 'ambulance'])
    DispatchAPI->>Supabase: Fetch ticket details
    DispatchAPI->>Supabase: Fetch on-duty responders for selected services
    DispatchAPI->>DispatchLib: dispatchResponderTargets(responderPhones, emergencyDetails)
    loop For each responder target
        DispatchLib->>Vapi: POST /call (AI outbound dispatch call)
        Vapi-->>DispatchLib: Call initiated { id, status }
    end
    DispatchLib-->>DispatchAPI: Return dispatch results
    DispatchAPI->>Supabase: UPDATE ticket status = 'dispatched', dispatch_log = results
    DispatchAPI-->>Dashboard: Return { success, dispatched, results }
```

---

## 4. Responder Geolocation Tracking Flow

How real-time responder location updates from the field reach the admin map.

```mermaid
sequenceDiagram
    actor Responder as Responder (Mobile Browser)
    participant ResponderPage as /responder Duty Page
    participant GeoAPI as Browser Geolocation API
    participant RespondersAPI as POST /api/responders
    participant Supabase as Supabase DB
    participant AdminMap as Admin Dashboard Map

    Responder->>ResponderPage: Opens Duty page & goes "On Duty"
    loop Every 10 seconds
        ResponderPage->>GeoAPI: navigator.geolocation.getCurrentPosition()
        GeoAPI-->>ResponderPage: { lat, lng }
        ResponderPage->>RespondersAPI: POST { unit_id, service_type, phone_number, location, status }
        RespondersAPI->>Supabase: UPSERT responders ON CONFLICT unit_id
        Supabase->>AdminMap: Realtime broadcast → update responder marker
    end
```

---

## 5. Database Schema

### `tickets` Table

| Column | Type | Description |
|---|---|---|
| `id` | `UUID` (PK) | Auto-generated ticket identifier |
| `caller_phone` | `TEXT` | Phone number of the caller |
| `caller_location` | `JSONB` | `{ lat, lng, address }` |
| `transcript` | `TEXT` | Full call transcript |
| `call_id` | `TEXT` | Vapi call identifier |
| `ai_classification` | `TEXT` | `police` \| `ambulance` \| `fire` \| `multiple` |
| `ai_severity` | `TEXT` | `critical` \| `high` \| `medium` \| `low` |
| `ai_summary` | `TEXT` | 1-2 sentence AI-generated incident summary |
| `ai_recommended_dispatch` | `JSONB` | Array of services: `["police", "ambulance"]` |
| `ai_notes` | `TEXT` | Additional notes from Gemini analysis |
| `status` | `TEXT` | `new` → `ai_analyzed` → `approved` → `dispatched` → `resolved` \| `rejected` |
| `admin_notes` | `TEXT` | Notes added by the admin |
| `dispatch_log` | `JSONB` | Log of outbound dispatch call results |
| `created_at` | `TIMESTAMPTZ` | Ticket creation timestamp |
| `updated_at` | `TIMESTAMPTZ` | Last update timestamp (auto-updated by trigger) |

### `responders` Table

| Column | Type | Description |
|---|---|---|
| `id` | `UUID` (PK) | Auto-generated responder identifier |
| `unit_id` | `TEXT` (UNIQUE) | Human-readable unit identifier e.g. `POLICE-42` |
| `service_type` | `TEXT` | `police` \| `ambulance` \| `fire` |
| `phone_number` | `TEXT` | E.164 responder phone number used for outbound dispatch calls |
| `location` | `JSONB` | `{ lat, lng }` — latest GPS position |
| `status` | `TEXT` | `off-duty` \| `on-duty` \| `dispatched` |
| `last_ping` | `TIMESTAMPTZ` | Timestamp of last GPS update |
| `updated_at` | `TIMESTAMPTZ` | Last update timestamp |

---

## 6. Ticket Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> new : Vapi webhook received
    new --> ai_analyzed : Gemini analysis complete
    ai_analyzed --> approved : Admin approves
    ai_analyzed --> rejected : Admin rejects
    approved --> dispatched : Dispatch API called
    dispatched --> resolved : Admin marks resolved
    rejected --> [*]
    resolved --> [*]
```

---

## 7. Target ORBIT 2.0 distributed architecture

Sections 1 through 6 describe the current Next.js and Supabase application. The diagram below models the planned Vite, Express API Gateway, gRPC microservices, and async worker topology defined in [Migration.md](./Migration.md).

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
