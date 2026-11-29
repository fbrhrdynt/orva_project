-- ORVA Service / Helpdesk: tickets with SLA (response & resolution targets
-- per priority), conversation (replies, customer messages, internal notes),
-- categories, time spent (also pushed to the Projects timesheet) and history.
BEGIN;

CREATE SCHEMA IF NOT EXISTS service;

CREATE TABLE IF NOT EXISTS service.categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  name varchar(120) NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);

CREATE TABLE IF NOT EXISTS service.tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  subject varchar(250) NOT NULL,
  description text NOT NULL DEFAULT '',
  customer_id uuid,                                   -- CRM customer (via CRM contract)
  customer_name varchar(200) NOT NULL DEFAULT '',
  contact_name varchar(160) NOT NULL DEFAULT '',
  contact_email varchar(254) NOT NULL DEFAULT '',
  contact_phone varchar(40) NOT NULL DEFAULT '',
  channel varchar(20) NOT NULL DEFAULT 'phone' CHECK (channel IN ('phone','email','whatsapp','web','walk_in','internal')),
  category_id uuid REFERENCES service.categories(id) ON DELETE SET NULL,
  priority varchar(10) NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  status varchar(20) NOT NULL DEFAULT 'new' CHECK (status IN ('new','open','pending','resolved','closed','cancelled')),
  assignee_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  response_due timestamptz NOT NULL,
  resolution_due timestamptz NOT NULL,
  first_response_at timestamptz,
  resolved_at timestamptz,
  closed_at timestamptz,
  response_breached boolean NOT NULL DEFAULT false,
  resolution_breached boolean NOT NULL DEFAULT false,
  resolution_note text NOT NULL DEFAULT '',
  satisfaction smallint CHECK (satisfaction BETWEEN 1 AND 5),
  status_reason varchar(500) NOT NULL DEFAULT '',
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number)
);
CREATE INDEX IF NOT EXISTS service_tickets_queue_idx ON service.tickets(organization_id, status, resolution_due);
CREATE INDEX IF NOT EXISTS service_tickets_assignee_idx ON service.tickets(organization_id, assignee_id, status);
CREATE INDEX IF NOT EXISTS service_tickets_customer_idx ON service.tickets(organization_id, customer_id);

CREATE TABLE IF NOT EXISTS service.messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES service.tickets(id) ON DELETE CASCADE,
  kind varchar(10) NOT NULL CHECK (kind IN ('reply','customer','note')),
  body text NOT NULL,
  author_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS service_messages_idx ON service.messages(ticket_id, created_at);

CREATE TABLE IF NOT EXISTS service.time_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES service.tickets(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES core.users(id) ON DELETE RESTRICT,
  work_date date NOT NULL,
  hours numeric(5,2) NOT NULL CHECK (hours > 0 AND hours <= 24),
  description varchar(500) NOT NULL DEFAULT '',
  timesheet_id uuid,                                  -- Projects timesheet entry (by id)
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS service_time_idx ON service.time_entries(ticket_id);

CREATE TABLE IF NOT EXISTS service.events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES service.tickets(id) ON DELETE CASCADE,
  event_type varchar(40) NOT NULL,
  summary varchar(500) NOT NULL,
  actor_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS service_events_idx ON service.events(ticket_id, created_at DESC);

-- The registry row is maintained from module.json; make Service available
-- and enable it for organizations already running CRM.
UPDATE core.modules SET status = 'available', name = 'Service', description = 'Helpdesk: tiket keluhan pelanggan, SLA & jam penanganan', updated_at = now() WHERE module_key = 'service';
INSERT INTO core.organization_modules(organization_id, module_key, enabled)
SELECT organization_id, 'service', true FROM core.organization_modules WHERE module_key = 'crm' AND enabled
ON CONFLICT (organization_id, module_key) DO NOTHING;

COMMIT;
