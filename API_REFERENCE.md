# 📡 ORBIT — API Reference

This document provides a complete reference for all internal API endpoints in the ORBIT system. All routes are Next.js App Router API handlers located in `app/api/`.

**Base URL**: `http://localhost:3000` (development) or your deployed URL.

---

## Table of Contents
- [Vapi Webhook](#1-vapi-webhook)
- [Tickets](#2-tickets)
  - [List Tickets](#21-list-tickets)
  - [Get Ticket](#22-get-ticket)
  - [Update Ticket](#23-update-ticket)
  - [Approve Ticket](#24-approve-ticket)
  - [Reject Ticket](#25-reject-ticket)
- [Dispatch](#3-dispatch)
  - [Dispatch Services](#31-dispatch-services-for-a-ticket)
- [Responders](#4-responders)
  - [List Responders](#41-list-responders)
  - [Upsert Responder Location](#42-upsert-responder-location)

---

## 1. Vapi Webhook

### `POST /api/vapi-webhook`

The primary entry point for the system. Called by the Vapi platform at the end of every emergency call. Parses the call transcript, runs it through Gemini AI for classification, and saves the resulting ticket to Supabase.

**Trigger**: Vapi `end-of-call-report` webhook event.

**Request Body (Vapi Format)**:
```json
{
  "message": {
    "type": "end-of-call-report",
    "artifact": {
      "transcript": "Caller: There is a fire at 123 Main Street..."
    },
    "call": {
      "id": "vapi-call-id-xyz",
      "customer": { "number": "+15551234567" }
    }
  }
}
```

**Request Body (Manual/Direct Format)**:
```json
{
  "transcript": "Caller: There is a fire at 123 Main Street...",
  "caller_phone": "+15551234567",
  "caller_location": { "lat": 37.7749, "lng": -122.4194, "address": "123 Main St" }
}
```

**Success Response** `200 OK`:
```json
{
  "success": true,
  "ticket": {
    "id": "uuid-v4",
    "caller_phone": "+15551234567",
    "caller_location": { "lat": 37.7749, "lng": -122.4194 },
    "transcript": "...",
    "status": "ai_analyzed",
    "ai_classification": "fire",
    "ai_severity": "critical",
    "ai_summary": "Structure fire at 123 Main Street requiring immediate fire department response.",
    "ai_recommended_dispatch": ["fire", "ambulance"],
    "ai_notes": "Caller reported smoke and visible flames.",
    "created_at": "2026-03-15T10:00:00Z",
    "updated_at": "2026-03-15T10:00:01Z"
  }
}
```

**Error Responses**:
| Status | Reason |
|---|---|
| `400` | No transcript provided in the request body |
| `500` | Gemini analysis failed or Supabase insert error |

---

## 2. Tickets

### 2.1 List Tickets

#### `GET /api/tickets`

Fetches all tickets, ordered by `created_at` descending. Optionally filters by status.

**Query Parameters**:
| Parameter | Type | Required | Description |
|---|---|---|---|
| `status` | `string` | No | Filter by ticket status. One of: `new`, `ai_analyzed`, `approved`, `dispatched`, `resolved`, `rejected`, `all`. |

**Example**:
```
GET /api/tickets?status=ai_analyzed
```

**Success Response** `200 OK`:
```json
{
  "tickets": [
    {
      "id": "uuid-v4",
      "status": "ai_analyzed",
      "ai_classification": "police",
      "ai_severity": "high",
      "ai_summary": "...",
      ...
    }
  ]
}
```

---

### 2.2 Get Ticket

#### `GET /api/tickets/[id]`

Fetches a single ticket by its UUID.

**Path Parameters**:
| Parameter | Type | Description |
|---|---|---|
| `id` | `string` (UUID) | The unique ticket ID. |

**Success Response** `200 OK`:
```json
{
  "ticket": { ... }
}
```

**Error Responses**:
| Status | Reason |
|---|---|
| `404` | Ticket with the given `id` not found |
| `500` | Database error |

---

### 2.3 Update Ticket

#### `PATCH /api/tickets/[id]`

Applies a partial update to a ticket. Used for general field updates such as changing `ai_severity` or `admin_notes`. The `updated_at` timestamp is automatically set.

**Path Parameters**:
| Parameter | Type | Description |
|---|---|---|
| `id` | `string` (UUID) | The unique ticket ID. |

**Request Body**: Any valid ticket fields to update.
```json
{
  "ai_severity": "medium",
  "admin_notes": "Caller confirmed it's a minor incident."
}
```

**Success Response** `200 OK`:
```json
{
  "ticket": { ... }
}
```

---

### 2.4 Approve Ticket

#### `POST /api/tickets/[id]/approve`

Transitions a ticket's status to `approved`, making it eligible for dispatch. Optionally allows the admin to override the AI-recommended dispatch services.

**Path Parameters**:
| Parameter | Type | Description |
|---|---|---|
| `id` | `string` (UUID) | The unique ticket ID. |

**Request Body**:
```json
{
  "notes": "Verified emergency. Dispatching police and ambulance.",
  "dispatch_services": ["police", "ambulance"]
}
```
> `dispatch_services` is optional. If provided, it overrides `ai_recommended_dispatch`. If omitted, the AI's recommendation is used.

**Success Response** `200 OK`:
```json
{
  "success": true,
  "ticket": {
    "id": "...",
    "status": "approved",
    "admin_notes": "Verified emergency. Dispatching police and ambulance.",
    ...
  }
}
```

---

### 2.5 Reject Ticket

#### `POST /api/tickets/[id]/reject`

Transitions a ticket's status to `rejected`. Records the reason for rejection in `admin_notes`.

**Path Parameters**:
| Parameter | Type | Description |
|---|---|---|
| `id` | `string` (UUID) | The unique ticket ID. |

**Request Body**:
```json
{
  "reason": "Duplicate call. Original ticket #abc123 already active."
}
```

**Success Response** `200 OK`:
```json
{
  "success": true,
  "ticket": {
    "id": "...",
    "status": "rejected",
    "admin_notes": "Duplicate call...",
    ...
  }
}
```

---

## 3. Dispatch

### 3.1 Dispatch Services for a Ticket

#### `POST /api/dispatch/[ticketId]`

Triggers outbound AI voice dispatch calls to the appropriate emergency services for a given ticket. The ticket **must** be in `approved` status before this can be called.

Uses `lib/dispatch.js` to place calls via the **Vapi Outbound Call API**. In `DEMO_MODE=true`, calls are logged to the console but not actually placed.

Dispatch target resolution order:
1. On-duty responders in the `responders` table matching the requested service(s), with a valid `phone_number`.
2. Fallback service numbers from environment variables (`DISPATCH_*_NUMBER`) when no matching responder numbers are available.

**Path Parameters**:
| Parameter | Type | Description |
|---|---|---|
| `ticketId` | `string` (UUID) | The unique ticket ID. |

**Request Body**:
```json
{
  "services": ["police", "fire"]
}
```
> `services` is optional. If omitted, the value of `ticket.ai_recommended_dispatch` is used.

**Success Response** `200 OK`:
```json
{
  "success": true,
  "dispatched": ["police", "fire"],
  "results": [
    {
      "service": "police",
      "number": "+15551112222",
      "success": true,
      "demo": false,
      "sid": "vapi-call-id-abc",
      "status": "queued",
      "provider": "vapi"
    },
    {
      "service": "fire",
      "number": "+15553334444",
      "success": true,
      "demo": false,
      "sid": "vapi-call-id-def",
      "status": "queued",
      "provider": "vapi"
    }
  ]
}
```

**Error Responses**:
| Status | Reason |
|---|---|
| `400` | Ticket status is not `approved` |
| `404` | Ticket not found |
| `500` | Vapi API call failed |

---

## 4. Responders

### 4.1 List Responders

#### `GET /api/responders`

Fetches all registered responder units and their last known location and status, ordered by `unit_id`.

**Success Response** `200 OK`:
```json
{
  "responders": [
    {
      "id": "uuid-v4",
      "unit_id": "POLICE-01",
      "service_type": "police",
      "phone_number": "+15551234567",
      "location": { "lat": 37.7749, "lng": -122.4194 },
      "status": "on-duty",
      "last_ping": "2026-03-15T10:05:00Z",
      "updated_at": "2026-03-15T10:05:00Z"
    }
  ]
}
```

---

### 4.2 Upsert Responder Location

#### `POST /api/responders`

Creates or updates a responder's location and status based on `unit_id`. This is the endpoint called by the **Responder Duty Page** on a recurring interval to ping the responder's GPS location.

**Request Body**:
```json
{
  "unit_id": "POLICE-01",
  "service_type": "police",
  "phone_number": "+15551234567",
  "location": { "lat": 37.7749, "lng": -122.4194 },
  "status": "on-duty"
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `unit_id` | `string` | **Yes** | Unique identifier for the responder unit. |
| `service_type` | `string` | No | `police` \| `ambulance` \| `fire` |
| `phone_number` | `string` | Conditionally | Required when `status` is `on-duty`. Must be E.164 format, e.g. `+15551234567`. |
| `location` | `object` | No | `{ lat: number, lng: number }` |
| `status` | `string` | No | `off-duty` \| `on-duty` \| `dispatched` |

**Success Response** `200 OK`:
```json
{
  "success": true,
  "responder": {
    "unit_id": "POLICE-01",
    "service_type": "police",
    "phone_number": "+15551234567",
    "location": { "lat": 37.7749, "lng": -122.4194 },
    "status": "on-duty",
    "last_ping": "2026-03-15T10:05:30Z",
    "updated_at": "2026-03-15T10:05:30Z"
  }
}
```

**Error Responses**:
| Status | Reason |
|---|---|
| `400` | `unit_id` is missing from the request body |
| `500` | Database upsert error |

---

## Gemini AI Analysis Schema

The Gemini AI (`lib/gemini.js`) returns structured JSON after analyzing a call transcript:

```typescript
{
  classification: "police" | "ambulance" | "fire" | "multiple",
  severity: "critical" | "high" | "medium" | "low",
  summary: string,                   // 1-2 sentence incident description
  recommendedDispatch: string[],     // e.g. ["police", "ambulance"]
  estimatedResponseNeeded: "immediate" | "urgent" | "standard",
  notes: string                      // Additional context for dispatchers
}
```
