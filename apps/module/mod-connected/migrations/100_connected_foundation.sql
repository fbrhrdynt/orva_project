-- Connected Apps: external web apps that report visitors to ORVA with a
-- per-app ingest key (server to server).
BEGIN;
CREATE SCHEMA IF NOT EXISTS connected;
CREATE TABLE IF NOT EXISTS connected.apps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  slug varchar(40) NOT NULL CHECK (slug ~ '^[a-z][a-z0-9-]{1,39}$'),
  name varchar(120) NOT NULL,
  url varchar(300) NOT NULL DEFAULT '',
  description varchar(500) NOT NULL DEFAULT '',
  key_prefix varchar(16),
  key_hash char(64) UNIQUE,
  status varchar(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
  last_event_at timestamptz,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, slug)
);
CREATE TABLE IF NOT EXISTS connected.visitors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id uuid NOT NULL REFERENCES connected.apps(id) ON DELETE CASCADE,
  visitor_uid varchar(64) NOT NULL,
  name varchar(120) NOT NULL DEFAULT '',
  browser varchar(60) NOT NULL DEFAULT '',
  os varchar(60) NOT NULL DEFAULT '',
  device_type varchar(20) NOT NULL DEFAULT '',
  screen varchar(20) NOT NULL DEFAULT '',
  language varchar(20) NOT NULL DEFAULT '',
  timezone varchar(60) NOT NULL DEFAULT '',
  user_agent varchar(500) NOT NULL DEFAULT '',
  first_ip varchar(64) NOT NULL DEFAULT '',
  last_ip varchar(64) NOT NULL DEFAULT '',
  visits integer NOT NULL DEFAULT 0,
  first_seen timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now(),
  UNIQUE (app_id, visitor_uid)
);
CREATE INDEX IF NOT EXISTS connected_visitors_seen_idx ON connected.visitors(app_id, last_seen DESC);
CREATE TABLE IF NOT EXISTS connected.events (
  id bigserial PRIMARY KEY,
  app_id uuid NOT NULL REFERENCES connected.apps(id) ON DELETE CASCADE,
  visitor_id uuid REFERENCES connected.visitors(id) ON DELETE CASCADE,
  kind varchar(20) NOT NULL CHECK (kind IN ('register','visit','rename','action')),
  path varchar(300) NOT NULL DEFAULT '',
  detail varchar(300) NOT NULL DEFAULT '',
  ip varchar(64) NOT NULL DEFAULT '',
  referrer varchar(300) NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS connected_events_app_idx ON connected.events(app_id, created_at DESC);
CREATE INDEX IF NOT EXISTS connected_events_visitor_idx ON connected.events(visitor_id, created_at DESC);
COMMIT;
