-- ORVA Subscriptions & Rental.
-- Subscriptions: plans (billing interval & price), customer subscriptions with
-- lines, billing periods invoiced as Sales draft invoices (in advance), pause,
-- resume and cancellation; MRR from active subscriptions.
-- Rental: rentable products with a number of units and day/week/month rates,
-- rental orders with availability check, pickup, return, late fees; invoiced
-- through Sales. Customers and products come from CRM / Sales contracts.
BEGIN;

CREATE SCHEMA IF NOT EXISTS subscriptions;

CREATE TABLE IF NOT EXISTS subscriptions.plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  code varchar(30) NOT NULL,
  name varchar(160) NOT NULL,
  description text NOT NULL DEFAULT '',
  interval_months integer NOT NULL DEFAULT 1 CHECK (interval_months IN (1, 3, 6, 12)),
  product_id uuid,                                   -- Sales product (by id)
  price numeric(18,2) NOT NULL DEFAULT 0 CHECK (price >= 0),
  tax_id uuid,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code)
);

CREATE TABLE IF NOT EXISTS subscriptions.subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  customer_id uuid NOT NULL,                         -- CRM customer (by id)
  customer_name varchar(200) NOT NULL,
  plan_id uuid REFERENCES subscriptions.plans(id) ON DELETE SET NULL,
  status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','paused','cancelled','expired')),
  interval_months integer NOT NULL DEFAULT 1 CHECK (interval_months IN (1, 3, 6, 12)),
  start_date date NOT NULL,
  end_date date,                                     -- fixed term; NULL = until cancelled
  next_invoice_date date,                            -- start of the next period to bill
  due_days integer NOT NULL DEFAULT 14 CHECK (due_days BETWEEN 0 AND 365),
  auto_invoice boolean NOT NULL DEFAULT true,
  reference varchar(120) NOT NULL DEFAULT '',        -- customer PO / contract number
  notes text NOT NULL DEFAULT '',
  paused_at date,
  cancel_date date,                                  -- last day of service
  cancel_reason varchar(500) NOT NULL DEFAULT '',
  salesperson_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number),
  CHECK (end_date IS NULL OR end_date >= start_date)
);
CREATE INDEX IF NOT EXISTS subscriptions_due_idx ON subscriptions.subscriptions(organization_id, status, next_invoice_date);

CREATE TABLE IF NOT EXISTS subscriptions.subscription_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES subscriptions.subscriptions(id) ON DELETE CASCADE,
  sequence integer NOT NULL DEFAULT 0,
  product_id uuid,
  description varchar(500) NOT NULL,
  quantity numeric(14,4) NOT NULL CHECK (quantity > 0),
  unit_price numeric(18,2) NOT NULL CHECK (unit_price >= 0),
  tax_id uuid
);

CREATE TABLE IF NOT EXISTS subscriptions.billings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  subscription_id uuid REFERENCES subscriptions.subscriptions(id) ON DELETE CASCADE,
  rental_id uuid,                                    -- set for rental invoices (see below)
  kind varchar(20) NOT NULL DEFAULT 'period' CHECK (kind IN ('period','rental','late_fee')),
  period_start date,
  period_end date,
  invoice_id uuid NOT NULL,                          -- Sales invoice (by id)
  amount numeric(18,2) NOT NULL DEFAULT 0,
  status varchar(20) NOT NULL DEFAULT 'invoiced' CHECK (status IN ('invoiced','cancelled')),
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS subscriptions_billings_sub_idx ON subscriptions.billings(subscription_id, period_start DESC);
CREATE INDEX IF NOT EXISTS subscriptions_billings_invoice_idx ON subscriptions.billings(invoice_id);
CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_billings_period_uq ON subscriptions.billings(subscription_id, period_start) WHERE status = 'invoiced' AND kind = 'period';

-- ------------------------------------------------------------------ rental
CREATE TABLE IF NOT EXISTS subscriptions.rental_products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  product_id uuid NOT NULL,                          -- Sales product (by id)
  units integer NOT NULL CHECK (units BETWEEN 1 AND 100000),
  price_day numeric(18,2) CHECK (price_day IS NULL OR price_day >= 0),
  price_week numeric(18,2) CHECK (price_week IS NULL OR price_week >= 0),
  price_month numeric(18,2) CHECK (price_month IS NULL OR price_month >= 0),
  deposit numeric(18,2) NOT NULL DEFAULT 0 CHECK (deposit >= 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, product_id),
  CHECK (price_day IS NOT NULL OR price_week IS NOT NULL OR price_month IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS subscriptions.rentals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  customer_id uuid NOT NULL,
  customer_name varchar(200) NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','reserved','picked_up','returned','cancelled')),
  start_date date NOT NULL,
  end_date date NOT NULL,
  picked_up_at date,
  returned_at date,
  deposit numeric(18,2) NOT NULL DEFAULT 0 CHECK (deposit >= 0),
  deposit_returned boolean NOT NULL DEFAULT false,
  amount numeric(18,2) NOT NULL DEFAULT 0,
  late_fee numeric(18,2) NOT NULL DEFAULT 0,
  due_days integer NOT NULL DEFAULT 0 CHECK (due_days BETWEEN 0 AND 365),
  reference varchar(120) NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  return_notes varchar(1000) NOT NULL DEFAULT '',
  cancel_reason varchar(500) NOT NULL DEFAULT '',
  salesperson_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number),
  CHECK (end_date >= start_date)
);
CREATE INDEX IF NOT EXISTS subscriptions_rentals_idx ON subscriptions.rentals(organization_id, status, start_date);

CREATE TABLE IF NOT EXISTS subscriptions.rental_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rental_id uuid NOT NULL REFERENCES subscriptions.rentals(id) ON DELETE CASCADE,
  sequence integer NOT NULL DEFAULT 0,
  product_id uuid NOT NULL,
  description varchar(500) NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  rate_unit varchar(10) NOT NULL CHECK (rate_unit IN ('day','week','month')),
  rate numeric(18,2) NOT NULL CHECK (rate >= 0),
  periods integer NOT NULL CHECK (periods > 0),
  amount numeric(18,2) NOT NULL,
  tax_id uuid
);
CREATE INDEX IF NOT EXISTS subscriptions_rental_lines_product_idx ON subscriptions.rental_lines(product_id);

ALTER TABLE subscriptions.billings ADD CONSTRAINT billings_rental_fk FOREIGN KEY (rental_id) REFERENCES subscriptions.rentals(id) ON DELETE CASCADE;

CREATE TABLE IF NOT EXISTS subscriptions.events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  document_type varchar(20) NOT NULL CHECK (document_type IN ('subscription','rental')),
  document_id uuid NOT NULL,
  event_type varchar(40) NOT NULL,
  summary varchar(500) NOT NULL,
  actor_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS subscriptions_events_idx ON subscriptions.events(document_id, created_at DESC);

UPDATE core.modules SET description = 'Langganan berulang (MRR), invoice otomatis & penyewaan barang', updated_at = now() WHERE module_key = 'subscriptions';

COMMIT;
