-- ORVA Sales module foundation.
-- Customer-to-cash: Product/Service → Quotation → Approval → Sales Order →
-- Delivery → Invoice → Payment.
--
-- Customers live in the CRM module. Sales stores the customer id plus a
-- snapshot (name, email, address) on each document and never joins CRM tables.
BEGIN;

CREATE SCHEMA IF NOT EXISTS sales;

-- ---------------------------------------------------------------- master data
CREATE TABLE IF NOT EXISTS sales.product_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  name varchar(120) NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);

CREATE TABLE IF NOT EXISTS sales.uoms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  name varchar(60) NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);

CREATE TABLE IF NOT EXISTS sales.taxes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  name varchar(80) NOT NULL,
  rate numeric(7,4) NOT NULL CHECK (rate >= 0 AND rate <= 100),
  is_default boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);

CREATE TABLE IF NOT EXISTS sales.payment_terms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  name varchar(80) NOT NULL,
  days integer NOT NULL DEFAULT 0 CHECK (days BETWEEN 0 AND 365),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);

CREATE TABLE IF NOT EXISTS sales.products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  sku varchar(60) NOT NULL,
  name varchar(200) NOT NULL,
  product_type varchar(20) NOT NULL DEFAULT 'goods' CHECK (product_type IN ('goods','service')),
  category_id uuid REFERENCES sales.product_categories(id) ON DELETE SET NULL,
  uom_id uuid REFERENCES sales.uoms(id) ON DELETE SET NULL,
  sale_price numeric(18,4) NOT NULL DEFAULT 0 CHECK (sale_price >= 0),
  cost_price numeric(18,4) NOT NULL DEFAULT 0 CHECK (cost_price >= 0),
  tax_id uuid REFERENCES sales.taxes(id) ON DELETE SET NULL,
  description text NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, sku)
);
CREATE INDEX IF NOT EXISTS sales_products_search_idx ON sales.products(organization_id, active, lower(name));

-- ------------------------------------------------------------------ documents
CREATE TABLE IF NOT EXISTS sales.quotations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  revision integer NOT NULL DEFAULT 0,
  revision_of uuid REFERENCES sales.quotations(id) ON DELETE SET NULL,
  customer_id uuid NOT NULL,
  customer_name varchar(200) NOT NULL,
  customer_email varchar(254) NOT NULL DEFAULT '',
  customer_phone varchar(60) NOT NULL DEFAULT '',
  customer_address text NOT NULL DEFAULT '',
  contact_name varchar(200) NOT NULL DEFAULT '',
  opportunity_id uuid,
  opportunity_name varchar(200) NOT NULL DEFAULT '',
  salesperson_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  quotation_date date NOT NULL DEFAULT CURRENT_DATE,
  valid_until date NOT NULL,
  payment_term_id uuid REFERENCES sales.payment_terms(id) ON DELETE SET NULL,
  currency char(3) NOT NULL DEFAULT 'IDR',
  status varchar(20) NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','pending_approval','approved','sent','accepted','rejected','cancelled','superseded')),
  approval_required boolean NOT NULL DEFAULT false,
  approved_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  sent_at timestamptz,
  accepted_at timestamptz,
  status_reason varchar(500) NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  terms text NOT NULL DEFAULT '',
  amount_untaxed numeric(18,2) NOT NULL DEFAULT 0,
  amount_discount numeric(18,2) NOT NULL DEFAULT 0,
  amount_tax numeric(18,2) NOT NULL DEFAULT 0,
  amount_total numeric(18,2) NOT NULL DEFAULT 0,
  order_id uuid,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number),
  CHECK (valid_until >= quotation_date)
);
CREATE INDEX IF NOT EXISTS sales_quotations_list_idx ON sales.quotations(organization_id, status, quotation_date DESC);
CREATE INDEX IF NOT EXISTS sales_quotations_customer_idx ON sales.quotations(organization_id, customer_id);

CREATE TABLE IF NOT EXISTS sales.orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  quotation_id uuid REFERENCES sales.quotations(id) ON DELETE RESTRICT,
  direct_reason varchar(500) NOT NULL DEFAULT '',
  customer_id uuid NOT NULL,
  customer_name varchar(200) NOT NULL,
  customer_email varchar(254) NOT NULL DEFAULT '',
  customer_phone varchar(60) NOT NULL DEFAULT '',
  customer_address text NOT NULL DEFAULT '',
  contact_name varchar(200) NOT NULL DEFAULT '',
  opportunity_id uuid,
  customer_reference varchar(120) NOT NULL DEFAULT '',
  salesperson_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  order_date date NOT NULL DEFAULT CURRENT_DATE,
  commitment_date date,
  payment_term_id uuid REFERENCES sales.payment_terms(id) ON DELETE SET NULL,
  currency char(3) NOT NULL DEFAULT 'IDR',
  status varchar(20) NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','done','cancelled')),
  status_reason varchar(500) NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  terms text NOT NULL DEFAULT '',
  amount_untaxed numeric(18,2) NOT NULL DEFAULT 0,
  amount_discount numeric(18,2) NOT NULL DEFAULT 0,
  amount_tax numeric(18,2) NOT NULL DEFAULT 0,
  amount_total numeric(18,2) NOT NULL DEFAULT 0,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number),
  -- A sales order references its quotation, or states why it was created directly.
  CHECK (quotation_id IS NOT NULL OR length(btrim(direct_reason)) > 0)
);
CREATE INDEX IF NOT EXISTS sales_orders_list_idx ON sales.orders(organization_id, status, order_date DESC);
CREATE INDEX IF NOT EXISTS sales_orders_customer_idx ON sales.orders(organization_id, customer_id);

CREATE TABLE IF NOT EXISTS sales.invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40),
  move_type varchar(20) NOT NULL DEFAULT 'invoice' CHECK (move_type IN ('invoice','credit_note')),
  order_id uuid REFERENCES sales.orders(id) ON DELETE RESTRICT,
  reversed_invoice_id uuid REFERENCES sales.invoices(id) ON DELETE RESTRICT,
  customer_id uuid NOT NULL,
  customer_name varchar(200) NOT NULL,
  customer_email varchar(254) NOT NULL DEFAULT '',
  customer_address text NOT NULL DEFAULT '',
  invoice_date date NOT NULL DEFAULT CURRENT_DATE,
  due_date date NOT NULL,
  payment_term_id uuid REFERENCES sales.payment_terms(id) ON DELETE SET NULL,
  currency char(3) NOT NULL DEFAULT 'IDR',
  status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted','cancelled')),
  payment_state varchar(20) NOT NULL DEFAULT 'not_paid' CHECK (payment_state IN ('not_paid','partial','paid','reversed')),
  status_reason varchar(500) NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  amount_untaxed numeric(18,2) NOT NULL DEFAULT 0,
  amount_discount numeric(18,2) NOT NULL DEFAULT 0,
  amount_tax numeric(18,2) NOT NULL DEFAULT 0,
  amount_total numeric(18,2) NOT NULL DEFAULT 0,
  amount_paid numeric(18,2) NOT NULL DEFAULT 0,
  amount_residual numeric(18,2) NOT NULL DEFAULT 0,
  posted_at timestamptz,
  posted_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (due_date >= invoice_date),
  CHECK (status = 'draft' OR number IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS sales_invoices_number_uq ON sales.invoices(organization_id, number) WHERE number IS NOT NULL;
CREATE INDEX IF NOT EXISTS sales_invoices_list_idx ON sales.invoices(organization_id, status, invoice_date DESC);
CREATE INDEX IF NOT EXISTS sales_invoices_order_idx ON sales.invoices(order_id);

-- Line tables share one shape. Amounts are computed server-side.
CREATE TABLE IF NOT EXISTS sales.quotation_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES sales.quotations(id) ON DELETE CASCADE,
  sequence integer NOT NULL DEFAULT 10,
  product_id uuid REFERENCES sales.products(id) ON DELETE SET NULL,
  description varchar(1000) NOT NULL,
  quantity numeric(18,4) NOT NULL CHECK (quantity > 0),
  uom_name varchar(60) NOT NULL DEFAULT '',
  unit_price numeric(18,4) NOT NULL CHECK (unit_price >= 0),
  discount_percent numeric(7,4) NOT NULL DEFAULT 0 CHECK (discount_percent >= 0 AND discount_percent <= 100),
  tax_id uuid REFERENCES sales.taxes(id) ON DELETE SET NULL,
  tax_name varchar(80) NOT NULL DEFAULT '',
  tax_rate numeric(7,4) NOT NULL DEFAULT 0,
  amount_discount numeric(18,2) NOT NULL DEFAULT 0,
  amount_untaxed numeric(18,2) NOT NULL DEFAULT 0,
  amount_tax numeric(18,2) NOT NULL DEFAULT 0,
  amount_total numeric(18,2) NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS sales_quotation_lines_doc_idx ON sales.quotation_lines(document_id, sequence);

CREATE TABLE IF NOT EXISTS sales.order_lines (
  LIKE sales.quotation_lines INCLUDING DEFAULTS INCLUDING CONSTRAINTS,
  qty_delivered numeric(18,4) NOT NULL DEFAULT 0 CHECK (qty_delivered >= 0),
  qty_invoiced numeric(18,4) NOT NULL DEFAULT 0 CHECK (qty_invoiced >= 0),
  PRIMARY KEY (id)
);
ALTER TABLE sales.order_lines DROP CONSTRAINT IF EXISTS order_lines_document_fk;
ALTER TABLE sales.order_lines ADD CONSTRAINT order_lines_document_fk FOREIGN KEY (document_id) REFERENCES sales.orders(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS sales_order_lines_doc_idx ON sales.order_lines(document_id, sequence);

CREATE TABLE IF NOT EXISTS sales.invoice_lines (
  LIKE sales.quotation_lines INCLUDING DEFAULTS INCLUDING CONSTRAINTS,
  order_line_id uuid REFERENCES sales.order_lines(id) ON DELETE SET NULL,
  PRIMARY KEY (id)
);
ALTER TABLE sales.invoice_lines DROP CONSTRAINT IF EXISTS invoice_lines_document_fk;
ALTER TABLE sales.invoice_lines ADD CONSTRAINT invoice_lines_document_fk FOREIGN KEY (document_id) REFERENCES sales.invoices(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS sales_invoice_lines_doc_idx ON sales.invoice_lines(document_id, sequence);

-- LIKE does not copy foreign keys: add product/tax references explicitly.
ALTER TABLE sales.order_lines DROP CONSTRAINT IF EXISTS order_lines_product_fk;
ALTER TABLE sales.order_lines ADD CONSTRAINT order_lines_product_fk FOREIGN KEY (product_id) REFERENCES sales.products(id) ON DELETE SET NULL;
ALTER TABLE sales.order_lines DROP CONSTRAINT IF EXISTS order_lines_tax_fk;
ALTER TABLE sales.order_lines ADD CONSTRAINT order_lines_tax_fk FOREIGN KEY (tax_id) REFERENCES sales.taxes(id) ON DELETE SET NULL;
ALTER TABLE sales.invoice_lines DROP CONSTRAINT IF EXISTS invoice_lines_product_fk;
ALTER TABLE sales.invoice_lines ADD CONSTRAINT invoice_lines_product_fk FOREIGN KEY (product_id) REFERENCES sales.products(id) ON DELETE SET NULL;
ALTER TABLE sales.invoice_lines DROP CONSTRAINT IF EXISTS invoice_lines_tax_fk;
ALTER TABLE sales.invoice_lines ADD CONSTRAINT invoice_lines_tax_fk FOREIGN KEY (tax_id) REFERENCES sales.taxes(id) ON DELETE SET NULL;

-- Delivery / fulfillment references (the Inventory module will own stock moves later).
CREATE TABLE IF NOT EXISTS sales.deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  order_id uuid NOT NULL REFERENCES sales.orders(id) ON DELETE RESTRICT,
  delivery_date date NOT NULL DEFAULT CURRENT_DATE,
  reference varchar(120) NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number)
);
CREATE TABLE IF NOT EXISTS sales.delivery_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id uuid NOT NULL REFERENCES sales.deliveries(id) ON DELETE CASCADE,
  order_line_id uuid NOT NULL REFERENCES sales.order_lines(id) ON DELETE RESTRICT,
  quantity numeric(18,4) NOT NULL CHECK (quantity > 0)
);
CREATE INDEX IF NOT EXISTS sales_deliveries_order_idx ON sales.deliveries(order_id);

CREATE TABLE IF NOT EXISTS sales.payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  invoice_id uuid NOT NULL REFERENCES sales.invoices(id) ON DELETE RESTRICT,
  customer_id uuid NOT NULL,
  customer_name varchar(200) NOT NULL,
  payment_date date NOT NULL DEFAULT CURRENT_DATE,
  amount numeric(18,2) NOT NULL CHECK (amount > 0),
  currency char(3) NOT NULL DEFAULT 'IDR',
  method varchar(20) NOT NULL CHECK (method IN ('bank_transfer','cash','card','giro','other')),
  reference varchar(120) NOT NULL DEFAULT '',
  status varchar(20) NOT NULL DEFAULT 'posted' CHECK (status IN ('posted','cancelled')),
  status_reason varchar(500) NOT NULL DEFAULT '',
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number)
);
CREATE INDEX IF NOT EXISTS sales_payments_list_idx ON sales.payments(organization_id, payment_date DESC);
CREATE INDEX IF NOT EXISTS sales_payments_invoice_idx ON sales.payments(invoice_id);

-- Chatter / document history for quotations, orders, invoices and payments.
CREATE TABLE IF NOT EXISTS sales.document_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  document_type varchar(20) NOT NULL CHECK (document_type IN ('quotation','order','invoice','payment','product')),
  document_id uuid NOT NULL,
  event_type varchar(40) NOT NULL,
  summary varchar(500) NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sales_document_events_doc_idx ON sales.document_events(organization_id, document_type, document_id, created_at DESC);

COMMIT;
