-- Allow 'ringing' status persisted by telephony-worker after provider call acceptance
ALTER TABLE "dispatch_attempts"
  DROP CONSTRAINT IF EXISTS "chk_dispatch_attempts_status";

ALTER TABLE "dispatch_attempts"
  ADD CONSTRAINT "chk_dispatch_attempts_status"
  CHECK ("status" IN ('pending', 'calling', 'ringing', 'succeeded', 'failed', 'no_response', 'unknown'));

-- Prevent concurrent double-dispatch of multiple units for the same incident and service type
CREATE UNIQUE INDEX IF NOT EXISTS "idx_active_incident_service"
  ON "dispatch_assignments" ("incident_id", "service_type")
  WHERE "released_at" IS NULL;
