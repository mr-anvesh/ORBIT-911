-- AI 911 Dispatch System — Supabase Schema
-- Run this SQL in your Supabase SQL Editor to set up the database

-- Create tickets table
CREATE TABLE IF NOT EXISTS tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  caller_phone TEXT,
  caller_location JSONB,
  transcript TEXT,
  call_id TEXT,
  ai_classification TEXT,
  ai_severity TEXT,
  ai_summary TEXT,
  ai_recommended_dispatch JSONB,
  ai_notes TEXT,
  status TEXT DEFAULT 'new' CHECK (status IN ('new', 'ai_analyzed', 'approved', 'dispatched', 'resolved', 'rejected')),
  admin_notes TEXT,
  dispatch_log JSONB,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Create index on status for filtering
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);

-- Create index on created_at for ordering
CREATE INDEX IF NOT EXISTS idx_tickets_created_at ON tickets(created_at DESC);

-- Enable Row Level Security (optional, for production)
-- ALTER TABLE tickets ENABLE ROW LEVEL SECURITY;

-- Enable Realtime for tickets table
ALTER PUBLICATION supabase_realtime ADD TABLE tickets;

-- Create updated_at trigger
CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER tickets_updated_at
  BEFORE UPDATE ON tickets
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at();

-- Create responders table
CREATE TABLE IF NOT EXISTS responders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  unit_id TEXT NOT NULL UNIQUE,
  service_type TEXT CHECK (service_type IN ('police', 'ambulance', 'fire')),
  phone_number TEXT,
  location JSONB, -- { lat: number, lng: number }
  status TEXT DEFAULT 'off-duty' CHECK (status IN ('off-duty', 'on-duty', 'dispatched')),
  last_ping TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Ensure phone_number exists for existing deployments
ALTER TABLE responders
  ADD COLUMN IF NOT EXISTS phone_number TEXT;

-- Enable Realtime for responders table
ALTER PUBLICATION supabase_realtime ADD TABLE responders;

-- Create updated_at trigger for responders
CREATE TRIGGER responders_updated_at
  BEFORE UPDATE ON responders
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at();

-- Create admin credentials table for Admin Console authentication
CREATE TABLE IF NOT EXISTS admin_credentials (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_email TEXT NOT NULL UNIQUE,
  admin_password TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Ensure columns exist for existing deployments
ALTER TABLE admin_credentials
  ADD COLUMN IF NOT EXISTS admin_email TEXT;

ALTER TABLE admin_credentials
  ADD COLUMN IF NOT EXISTS admin_password TEXT;

ALTER TABLE admin_credentials
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();

ALTER TABLE admin_credentials
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();

DROP TRIGGER IF EXISTS admin_credentials_updated_at ON admin_credentials;

CREATE TRIGGER admin_credentials_updated_at
  BEFORE UPDATE ON admin_credentials
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at();
