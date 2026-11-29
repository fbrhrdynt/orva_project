-- ORVA Manufacturing: work centers, bills of materials (components and
-- routing operations), manufacturing orders with component requirements and
-- work orders (operator time per operation), production through Inventory.
BEGIN;

CREATE SCHEMA IF NOT EXISTS manufacturing;

CREATE TABLE IF NOT EXISTS manufacturing.workcenters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  code varchar(20) NOT NULL,
  name varchar(120) NOT NULL,
  cost_per_hour numeric(18,2) NOT NULL DEFAULT 0 CHECK (cost_per_hour >= 0),
  hours_per_day numeric(5,2) NOT NULL DEFAULT 8 CHECK (hours_per_day > 0 AND hours_per_day <= 24),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code)
);

CREATE TABLE IF NOT EXISTS manufacturing.boms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  code varchar(40) NOT NULL,
  product_id uuid NOT NULL,                        -- Sales catalog product (goods)
  product_sku varchar(60) NOT NULL,
  product_name varchar(200) NOT NULL,
  uom_name varchar(60) NOT NULL DEFAULT '',
  quantity numeric(18,4) NOT NULL DEFAULT 1 CHECK (quantity > 0),   -- output quantity of one BOM run
  make_to_order boolean NOT NULL DEFAULT false,     -- confirmed sales orders create draft MOs
  active boolean NOT NULL DEFAULT true,
  notes text NOT NULL DEFAULT '',
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code)
);
CREATE INDEX IF NOT EXISTS mfg_boms_product_idx ON manufacturing.boms(organization_id, product_id, active);

CREATE TABLE IF NOT EXISTS manufacturing.bom_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bom_id uuid NOT NULL REFERENCES manufacturing.boms(id) ON DELETE CASCADE,
  sequence integer NOT NULL DEFAULT 10,
  product_id uuid NOT NULL,
  sku varchar(60) NOT NULL,
  name varchar(200) NOT NULL,
  uom_name varchar(60) NOT NULL DEFAULT '',
  quantity numeric(18,4) NOT NULL CHECK (quantity > 0),
  scrap_percent numeric(6,2) NOT NULL DEFAULT 0 CHECK (scrap_percent >= 0 AND scrap_percent < 100)
);

CREATE TABLE IF NOT EXISTS manufacturing.bom_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bom_id uuid NOT NULL REFERENCES manufacturing.boms(id) ON DELETE CASCADE,
  sequence integer NOT NULL DEFAULT 10,
  name varchar(160) NOT NULL,
  workcenter_id uuid NOT NULL REFERENCES manufacturing.workcenters(id) ON DELETE RESTRICT,
  minutes numeric(10,2) NOT NULL CHECK (minutes > 0)     -- per BOM quantity
);

CREATE TABLE IF NOT EXISTS manufacturing.orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  bom_id uuid NOT NULL REFERENCES manufacturing.boms(id) ON DELETE RESTRICT,
  product_id uuid NOT NULL,
  product_sku varchar(60) NOT NULL,
  product_name varchar(200) NOT NULL,
  uom_name varchar(60) NOT NULL DEFAULT '',
  quantity numeric(18,4) NOT NULL CHECK (quantity > 0),
  quantity_produced numeric(18,4) NOT NULL DEFAULT 0,
  status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','confirmed','in_progress','done','cancelled')),
  planned_start date NOT NULL,
  deadline date,
  origin varchar(120) NOT NULL DEFAULT '',
  source_order_id uuid,                              -- Sales order (by id)
  responsible_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  location_id uuid,                                  -- Inventory stock location (by id)
  component_cost numeric(18,2) NOT NULL DEFAULT 0,
  labor_cost numeric(18,2) NOT NULL DEFAULT 0,
  inventory_consumption_id uuid,
  inventory_output_id uuid,
  inventory_reference varchar(120) NOT NULL DEFAULT '',
  status_reason varchar(500) NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  started_at timestamptz,
  done_at timestamptz,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number)
);
CREATE INDEX IF NOT EXISTS mfg_orders_list_idx ON manufacturing.orders(organization_id, status, planned_start);

CREATE TABLE IF NOT EXISTS manufacturing.order_components (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES manufacturing.orders(id) ON DELETE CASCADE,
  sequence integer NOT NULL DEFAULT 10,
  product_id uuid NOT NULL,
  sku varchar(60) NOT NULL,
  name varchar(200) NOT NULL,
  uom_name varchar(60) NOT NULL DEFAULT '',
  quantity_required numeric(18,4) NOT NULL CHECK (quantity_required > 0),
  quantity_consumed numeric(18,4) NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS manufacturing.work_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES manufacturing.orders(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  sequence integer NOT NULL DEFAULT 10,
  name varchar(160) NOT NULL,
  workcenter_id uuid NOT NULL REFERENCES manufacturing.workcenters(id) ON DELETE RESTRICT,
  planned_minutes numeric(10,2) NOT NULL DEFAULT 0,
  actual_minutes numeric(10,2) NOT NULL DEFAULT 0,
  status varchar(12) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','paused','done')),
  started_at timestamptz,
  running_since timestamptz,
  finished_at timestamptz,
  operator_id uuid REFERENCES core.users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS mfg_wo_queue_idx ON manufacturing.work_orders(organization_id, workcenter_id, status);

CREATE TABLE IF NOT EXISTS manufacturing.events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES manufacturing.orders(id) ON DELETE CASCADE,
  event_type varchar(40) NOT NULL,
  summary varchar(500) NOT NULL,
  actor_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mfg_events_idx ON manufacturing.events(order_id, created_at DESC);

-- Available from the start for organizations running Inventory.
UPDATE core.modules SET status = 'available', updated_at = now() WHERE module_key = 'manufacturing';
INSERT INTO core.organization_modules(organization_id, module_key, enabled)
SELECT om.organization_id, 'manufacturing', true FROM core.organization_modules om
  JOIN core.modules m ON m.module_key = 'manufacturing' WHERE om.module_key = 'inventory' AND om.enabled
ON CONFLICT (organization_id, module_key) DO NOTHING;

COMMIT;
