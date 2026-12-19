-- Enable PostGIS and UUID generation
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Jurisdictions
CREATE TABLE "jurisdictions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "timezone" TEXT NOT NULL DEFAULT 'UTC',
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "jurisdictions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "jurisdictions_code_key" ON "jurisdictions" ("code");

-- Admin Users
CREATE TABLE "admin_users" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "jurisdiction_id" UUID NOT NULL,
  "email" TEXT NOT NULL,
  "password_hash" TEXT NOT NULL,
  "role" TEXT NOT NULL DEFAULT 'dispatcher',
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "admin_users_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "admin_users_jurisdiction_id_fkey" FOREIGN KEY ("jurisdiction_id") REFERENCES "jurisdictions" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "chk_admin_users_role" CHECK ("role" IN ('admin', 'dispatcher', 'supervisor', 'responder'))
);

CREATE UNIQUE INDEX "admin_users_email_key" ON "admin_users" ("email");
CREATE INDEX "idx_admin_users_jurisdiction" ON "admin_users" ("jurisdiction_id");

-- Refresh Sessions
CREATE TABLE "refresh_sessions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "token_hash" TEXT NOT NULL,
  "expires_at" TIMESTAMPTZ NOT NULL,
  "revoked_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "refresh_sessions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "refresh_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "admin_users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "refresh_sessions_token_hash_key" ON "refresh_sessions" ("token_hash");
CREATE INDEX "idx_refresh_sessions_user" ON "refresh_sessions" ("user_id", "revoked_at");

-- Incidents
CREATE TABLE "incidents" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "jurisdiction_id" UUID NOT NULL,
  "call_id" TEXT,
  "correlation_id" TEXT,
  "caller_phone" TEXT,
  "caller_location" JSONB,
  "caller_point" geography(Point, 4326),
  "transcript" TEXT,
  "ai_classification" TEXT,
  "ai_severity" TEXT,
  "ai_summary" TEXT,
  "ai_recommended_dispatch" JSONB,
  "ai_status" TEXT NOT NULL DEFAULT 'pending',
  "ai_notes" TEXT,
  "admin_notes" TEXT,
  "status" TEXT NOT NULL DEFAULT 'new',
  "version" INTEGER NOT NULL DEFAULT 1,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "incidents_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "incidents_jurisdiction_id_fkey" FOREIGN KEY ("jurisdiction_id") REFERENCES "jurisdictions" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "chk_incidents_status" CHECK ("status" IN ('new', 'ai_analyzed', 'approved', 'dispatched', 'resolved', 'rejected')),
  CONSTRAINT "chk_incidents_ai_status" CHECK ("ai_status" IN ('pending', 'completed', 'manual_review_required')),
  CONSTRAINT "chk_incidents_ai_classification" CHECK ("ai_classification" IS NULL OR "ai_classification" IN ('police', 'ambulance', 'fire', 'multiple')),
  CONSTRAINT "chk_incidents_ai_severity" CHECK ("ai_severity" IS NULL OR "ai_severity" IN ('critical', 'high', 'medium', 'low')),
  CONSTRAINT "chk_incidents_version_positive" CHECK ("version" >= 1)
);

CREATE UNIQUE INDEX "incidents_correlation_id_key" ON "incidents" ("correlation_id");
CREATE INDEX "idx_incidents_queue" ON "incidents" ("jurisdiction_id", "status", "created_at" DESC, "id" DESC);
CREATE INDEX "idx_incidents_caller_point_gist" ON "incidents" USING GIST ("caller_point");

-- Responders
CREATE TABLE "responders" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "jurisdiction_id" UUID NOT NULL,
  "unit_id" TEXT NOT NULL,
  "service_type" TEXT NOT NULL,
  "phone_number" TEXT,
  "status" TEXT NOT NULL DEFAULT 'off-duty',
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "responders_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "responders_jurisdiction_id_fkey" FOREIGN KEY ("jurisdiction_id") REFERENCES "jurisdictions" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "chk_responders_service_type" CHECK ("service_type" IN ('police', 'ambulance', 'fire')),
  CONSTRAINT "chk_responders_status" CHECK ("status" IN ('off-duty', 'on-duty', 'dispatched'))
);

CREATE UNIQUE INDEX "responders_unit_id_key" ON "responders" ("unit_id");
CREATE INDEX "idx_responders_eligibility" ON "responders" ("jurisdiction_id", "service_type", "status");

-- Responder Latest Locations (PostGIS)
CREATE TABLE "responder_locations" (
  "responder_id" UUID NOT NULL,
  "position" geography(Point, 4326) NOT NULL,
  "seq" BIGINT NOT NULL DEFAULT 0,
  "accuracy" DOUBLE PRECISION,
  "heading" DOUBLE PRECISION,
  "observed_at" TIMESTAMPTZ NOT NULL,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "responder_locations_pkey" PRIMARY KEY ("responder_id"),
  CONSTRAINT "responder_locations_responder_id_fkey" FOREIGN KEY ("responder_id") REFERENCES "responders" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "idx_responder_location_gist" ON "responder_locations" USING GIST ("position");

-- Responder Location History (Monthly Range Partitioned)
CREATE TABLE "location_history" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "responder_id" UUID NOT NULL,
  "position" geography(Point, 4326) NOT NULL,
  "seq" BIGINT NOT NULL DEFAULT 0,
  "accuracy" DOUBLE PRECISION,
  "heading" DOUBLE PRECISION,
  "observed_at" TIMESTAMPTZ NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "location_history_pkey" PRIMARY KEY ("id", "created_at"),
  CONSTRAINT "location_history_responder_id_fkey" FOREIGN KEY ("responder_id") REFERENCES "responders" ("id") ON DELETE CASCADE ON UPDATE CASCADE
) PARTITION BY RANGE ("created_at");

CREATE TABLE "location_history_default" PARTITION OF "location_history" DEFAULT;
CREATE INDEX "idx_location_history_responder_observed" ON "location_history" ("responder_id", "observed_at" DESC);

-- Dispatch Assignments
CREATE TABLE "dispatch_assignments" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "incident_id" UUID NOT NULL,
  "responder_id" UUID NOT NULL,
  "service_type" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "notes" TEXT,
  "released_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "dispatch_assignments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "dispatch_assignments_incident_id_fkey" FOREIGN KEY ("incident_id") REFERENCES "incidents" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dispatch_assignments_responder_id_fkey" FOREIGN KEY ("responder_id") REFERENCES "responders" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "chk_dispatch_assignments_service_type" CHECK ("service_type" IN ('police', 'ambulance', 'fire')),
  CONSTRAINT "chk_dispatch_assignments_status" CHECK ("status" IN ('reserved', 'calling', 'acknowledged', 'en_route', 'completed', 'cancelled'))
);

CREATE INDEX "idx_dispatch_assignments_incident" ON "dispatch_assignments" ("incident_id", "service_type");
CREATE UNIQUE INDEX "idx_active_assignment" ON "dispatch_assignments" ("responder_id") WHERE "released_at" IS NULL;

-- Dispatch Attempts
CREATE TABLE "dispatch_attempts" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "assignment_id" UUID NOT NULL,
  "provider" TEXT NOT NULL,
  "provider_call_id" TEXT,
  "target_phone" TEXT NOT NULL,
  "idempotency_key" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "deadline_at" TIMESTAMPTZ NOT NULL,
  "error_message" TEXT,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "dispatch_attempts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "dispatch_attempts_assignment_id_fkey" FOREIGN KEY ("assignment_id") REFERENCES "dispatch_assignments" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "chk_dispatch_attempts_status" CHECK ("status" IN ('pending', 'calling', 'succeeded', 'failed', 'no_response', 'unknown'))
);

CREATE UNIQUE INDEX "dispatch_attempts_idempotency_key_key" ON "dispatch_attempts" ("idempotency_key");
CREATE INDEX "idx_dispatch_attempts_deadline" ON "dispatch_attempts" ("status", "deadline_at");
CREATE INDEX "idx_dispatch_attempts_assignment" ON "dispatch_attempts" ("assignment_id");

-- Webhook Deduplication Events
CREATE TABLE "webhook_events" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "provider" TEXT NOT NULL,
  "provider_event_id" TEXT NOT NULL,
  "provider_call_id" TEXT,
  "event_type" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "received_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "webhook_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "idx_webhook_dedup" ON "webhook_events" ("provider", "provider_event_id");
CREATE INDEX "idx_webhook_provider_call" ON "webhook_events" ("provider", "provider_call_id");

-- Audit Logs (Monthly Range Partitioned)
CREATE TABLE "audit_logs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "actor_id" TEXT,
  "actor_role" TEXT,
  "action" TEXT NOT NULL,
  "entity_type" TEXT NOT NULL,
  "entity_id" TEXT NOT NULL,
  "metadata" JSONB,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id", "created_at")
) PARTITION BY RANGE ("created_at");

CREATE TABLE "audit_logs_default" PARTITION OF "audit_logs" DEFAULT;
CREATE INDEX "idx_audit_logs_entity" ON "audit_logs" ("entity_type", "entity_id", "created_at" DESC);

-- Transactional Outbox Events
CREATE TABLE "outbox_events" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "aggregate_type" TEXT NOT NULL,
  "aggregate_id" TEXT NOT NULL,
  "event_type" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "lease_owner" TEXT,
  "lease_until" TIMESTAMPTZ,
  "published_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "idx_outbox_pending" ON "outbox_events" ("published_at", "lease_until", "created_at");
