-- ORVA Inventory module foundation: warehouses, locations, stock on hand
-- (quants), stock operations (receipts, deliveries, internal transfers,
-- stock counts), an immutable stock move ledger and moving-average valuation.
--
-- Products live in the Sales catalog; Inventory stores the product id plus a
-- snapshot (SKU, name, unit) and reads products only through the Sales contract.
BEGIN;

CREATE SCHEMA IF NOT EXISTS inventory;

CREATE TABLE IF NOT EXISTS inventory.warehouses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  code varchar(10) NOT NULL,
  name varchar(120) NOT NULL,
  address text NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code)
);

-- internal: physical storage; supplier/customer/adjustment: virtual counterparts.
CREATE TABLE IF NOT EXISTS inventory.locations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  warehouse_id uuid REFERENCES inventory.warehouses(id) ON DELETE RESTRICT,
  code varchar(60) NOT NULL,
  name varchar(120) NOT NULL,
  location_type varchar(20) NOT NULL CHECK (location_type IN ('internal','supplier','customer','adjustment')),
  is_default boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code),
  CHECK (location_type <> 'internal' OR warehouse_id IS NOT NULL)
);

-- Stock on hand per product and internal location.
CREATE TABLE IF NOT EXISTS inventory.quants (
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  product_id uuid NOT NULL,
  location_id uuid NOT NULL REFERENCES inventory.locations(id) ON DELETE RESTRICT,
  quantity numeric(18,4) NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, product_id, location_id)
);
CREATE INDEX IF NOT EXISTS inventory_quants_location_idx ON inventory.quants(location_id);

-- Per-product inventory data: moving-average cost and reorder rule.
CREATE TABLE IF NOT EXISTS inventory.product_stock (
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  product_id uuid NOT NULL,
  sku varchar(60) NOT NULL,
  name varchar(200) NOT NULL,
  uom_name varchar(60) NOT NULL DEFAULT '',
  average_cost numeric(18,4) NOT NULL DEFAULT 0 CHECK (average_cost >= 0),
  min_quantity numeric(18,4) NOT NULL DEFAULT 0 CHECK (min_quantity >= 0),
  max_quantity numeric(18,4) NOT NULL DEFAULT 0 CHECK (max_quantity >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, product_id)
);

CREATE TABLE IF NOT EXISTS inventory.operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  operation_type varchar(20) NOT NULL CHECK (operation_type IN ('receipt','delivery','internal','adjustment')),
  status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','ready','done','cancelled')),
  source_location_id uuid NOT NULL REFERENCES inventory.locations(id),
  destination_location_id uuid NOT NULL REFERENCES inventory.locations(id),
  partner_id uuid,
  partner_name varchar(200) NOT NULL DEFAULT '',
  origin varchar(120) NOT NULL DEFAULT '',
  source_module varchar(40),
  source_document_id uuid,
  backorder_of uuid REFERENCES inventory.operations(id) ON DELETE SET NULL,
  scheduled_date date NOT NULL DEFAULT CURRENT_DATE,
  done_at timestamptz,
  done_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  status_reason varchar(500) NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number),
  CHECK (source_location_id <> destination_location_id)
);
CREATE INDEX IF NOT EXISTS inventory_operations_list_idx ON inventory.operations(organization_id, operation_type, status, scheduled_date);
CREATE INDEX IF NOT EXISTS inventory_operations_source_idx ON inventory.operations(organization_id, source_module, source_document_id);

CREATE TABLE IF NOT EXISTS inventory.operation_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL REFERENCES inventory.operations(id) ON DELETE CASCADE,
  sequence integer NOT NULL DEFAULT 10,
  product_id uuid NOT NULL,
  sku varchar(60) NOT NULL,
  name varchar(200) NOT NULL,
  uom_name varchar(60) NOT NULL DEFAULT '',
  quantity numeric(18,4) NOT NULL CHECK (quantity >= 0),        -- demand (counted quantity for stock counts)
  quantity_done numeric(18,4) NOT NULL DEFAULT 0 CHECK (quantity_done >= 0),
  theoretical_quantity numeric(18,4),                            -- stock counts: system quantity when counted
  unit_cost numeric(18,4) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  source_line_id uuid                                            -- e.g. sales order line
);
CREATE INDEX IF NOT EXISTS inventory_operation_lines_op_idx ON inventory.operation_lines(operation_id, sequence);

-- Immutable stock ledger: one row per product movement.
CREATE TABLE IF NOT EXISTS inventory.stock_moves (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  operation_id uuid REFERENCES inventory.operations(id) ON DELETE RESTRICT,
  product_id uuid NOT NULL,
  sku varchar(60) NOT NULL,
  name varchar(200) NOT NULL,
  from_location_id uuid NOT NULL REFERENCES inventory.locations(id),
  to_location_id uuid NOT NULL REFERENCES inventory.locations(id),
  quantity numeric(18,4) NOT NULL CHECK (quantity > 0),
  unit_cost numeric(18,4) NOT NULL DEFAULT 0,
  value numeric(18,2) NOT NULL DEFAULT 0,
  reference varchar(120) NOT NULL DEFAULT '',
  actor_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  done_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inventory_moves_product_idx ON inventory.stock_moves(organization_id, product_id, done_at DESC);
CREATE INDEX IF NOT EXISTS inventory_moves_org_idx ON inventory.stock_moves(organization_id, done_at DESC);

CREATE TABLE IF NOT EXISTS inventory.operation_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  operation_id uuid NOT NULL REFERENCES inventory.operations(id) ON DELETE CASCADE,
  event_type varchar(40) NOT NULL,
  summary varchar(500) NOT NULL,
  actor_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inventory_operation_events_idx ON inventory.operation_events(operation_id, created_at DESC);

-- Module registry: Inventory becomes available; organizations already using
-- Sales receive it (deliveries of goods now flow through Inventory).
UPDATE core.modules SET status = 'available', version = '0.1.0.0', description = 'Gudang, stok, penerimaan, pengiriman & stock opname', updated_at = now()
 WHERE module_key = 'inventory';
INSERT INTO core.organization_modules(organization_id, module_key, enabled)
SELECT organization_id, 'inventory', true FROM core.organization_modules WHERE module_key = 'sales' AND enabled
ON CONFLICT (organization_id, module_key) DO NOTHING;

COMMIT;
