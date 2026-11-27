-- ORVA Procurement module foundation.
-- Purchase Requisition → Approval → RFQ → Comparison → Purchase Order →
-- Goods/Service Receipt → Supplier Bill → Payment.
--
-- Products and taxes come from the Sales catalog contract; goods receipts are
-- Inventory operations created from confirmed purchase orders (events).
BEGIN;

CREATE SCHEMA IF NOT EXISTS procurement;

CREATE TABLE IF NOT EXISTS procurement.suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  code varchar(30) NOT NULL,
  name varchar(200) NOT NULL,
  category varchar(120) NOT NULL DEFAULT '',
  contact_name varchar(160) NOT NULL DEFAULT '',
  email varchar(254) NOT NULL DEFAULT '',
  phone varchar(40) NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  tax_id varchar(40) NOT NULL DEFAULT '',
  payment_term_days integer NOT NULL DEFAULT 30 CHECK (payment_term_days BETWEEN 0 AND 365),
  bank_account varchar(200) NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code)
);
CREATE INDEX IF NOT EXISTS procurement_suppliers_name_idx ON procurement.suppliers(organization_id, lower(name));

-- ------------------------------------------------------------- requisitions
CREATE TABLE IF NOT EXISTS procurement.requisitions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  requested_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  department varchar(120) NOT NULL DEFAULT '',
  needed_by date,
  priority varchar(10) NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  reason text NOT NULL DEFAULT '',
  status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','approved','rejected','ordered','cancelled')),
  status_reason varchar(500) NOT NULL DEFAULT '',
  approved_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  estimated_total numeric(18,2) NOT NULL DEFAULT 0,
  source varchar(20) NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','reorder')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number)
);
CREATE INDEX IF NOT EXISTS procurement_requisitions_list_idx ON procurement.requisitions(organization_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS procurement.requisition_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requisition_id uuid NOT NULL REFERENCES procurement.requisitions(id) ON DELETE CASCADE,
  sequence integer NOT NULL DEFAULT 10,
  product_id uuid,
  description varchar(1000) NOT NULL,
  quantity numeric(18,4) NOT NULL CHECK (quantity > 0),
  uom_name varchar(60) NOT NULL DEFAULT '',
  estimated_price numeric(18,4) NOT NULL DEFAULT 0 CHECK (estimated_price >= 0)
);

-- ---------------------------------------------------------- RFQs and POs
-- One document: an RFQ (draft/sent) becomes a Purchase Order when confirmed.
CREATE TABLE IF NOT EXISTS procurement.orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  rfq_number varchar(40) NOT NULL,
  po_number varchar(40),
  revision integer NOT NULL DEFAULT 0,
  requisition_id uuid REFERENCES procurement.requisitions(id) ON DELETE SET NULL,
  supplier_id uuid NOT NULL REFERENCES procurement.suppliers(id) ON DELETE RESTRICT,
  supplier_name varchar(200) NOT NULL,
  supplier_email varchar(254) NOT NULL DEFAULT '',
  supplier_address text NOT NULL DEFAULT '',
  supplier_reference varchar(120) NOT NULL DEFAULT '',
  buyer_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  order_date date NOT NULL DEFAULT CURRENT_DATE,
  expected_date date,
  payment_term_days integer NOT NULL DEFAULT 30,
  currency char(3) NOT NULL DEFAULT 'IDR',
  status varchar(20) NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','sent','pending_approval','purchase','done','cancelled')),
  approval_required boolean NOT NULL DEFAULT false,
  approved_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  sent_at timestamptz,
  confirmed_at timestamptz,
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
  UNIQUE (organization_id, rfq_number)
);
CREATE UNIQUE INDEX IF NOT EXISTS procurement_orders_po_uq ON procurement.orders(organization_id, po_number) WHERE po_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS procurement_orders_list_idx ON procurement.orders(organization_id, status, order_date DESC);
CREATE INDEX IF NOT EXISTS procurement_orders_supplier_idx ON procurement.orders(organization_id, supplier_id);
CREATE INDEX IF NOT EXISTS procurement_orders_req_idx ON procurement.orders(requisition_id);

CREATE TABLE IF NOT EXISTS procurement.order_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES procurement.orders(id) ON DELETE CASCADE,
  sequence integer NOT NULL DEFAULT 10,
  requisition_line_id uuid REFERENCES procurement.requisition_lines(id) ON DELETE SET NULL,
  product_id uuid,
  product_type varchar(20) NOT NULL DEFAULT 'goods' CHECK (product_type IN ('goods','service')),
  description varchar(1000) NOT NULL,
  quantity numeric(18,4) NOT NULL CHECK (quantity > 0),
  uom_name varchar(60) NOT NULL DEFAULT '',
  unit_price numeric(18,4) NOT NULL CHECK (unit_price >= 0),
  discount_percent numeric(7,4) NOT NULL DEFAULT 0 CHECK (discount_percent BETWEEN 0 AND 100),
  tax_id uuid,
  tax_name varchar(80) NOT NULL DEFAULT '',
  tax_rate numeric(7,4) NOT NULL DEFAULT 0,
  amount_discount numeric(18,2) NOT NULL DEFAULT 0,
  amount_untaxed numeric(18,2) NOT NULL DEFAULT 0,
  amount_tax numeric(18,2) NOT NULL DEFAULT 0,
  amount_total numeric(18,2) NOT NULL DEFAULT 0,
  qty_received numeric(18,4) NOT NULL DEFAULT 0 CHECK (qty_received >= 0),
  qty_billed numeric(18,4) NOT NULL DEFAULT 0 CHECK (qty_billed >= 0)
);
CREATE INDEX IF NOT EXISTS procurement_order_lines_doc_idx ON procurement.order_lines(document_id, sequence);

-- Every receipt of goods (from Inventory) or services (confirmed in Procurement).
CREATE TABLE IF NOT EXISTS procurement.receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  order_id uuid NOT NULL REFERENCES procurement.orders(id) ON DELETE RESTRICT,
  order_line_id uuid NOT NULL REFERENCES procurement.order_lines(id) ON DELETE RESTRICT,
  quantity numeric(18,4) NOT NULL CHECK (quantity > 0),
  received_at timestamptz NOT NULL DEFAULT now(),
  source varchar(20) NOT NULL CHECK (source IN ('inventory','service','manual')),
  reference varchar(120) NOT NULL DEFAULT '',
  inventory_operation_id uuid,
  actor_id uuid REFERENCES core.users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS procurement_receipts_order_idx ON procurement.receipts(order_id, received_at);
CREATE UNIQUE INDEX IF NOT EXISTS procurement_receipts_op_line_uq ON procurement.receipts(inventory_operation_id, order_line_id) WHERE inventory_operation_id IS NOT NULL;

-- ------------------------------------------------------- supplier bills
CREATE TABLE IF NOT EXISTS procurement.bills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40),
  move_type varchar(20) NOT NULL DEFAULT 'bill' CHECK (move_type IN ('bill','debit_note')),
  order_id uuid REFERENCES procurement.orders(id) ON DELETE RESTRICT,
  reversed_bill_id uuid REFERENCES procurement.bills(id) ON DELETE RESTRICT,
  supplier_id uuid NOT NULL REFERENCES procurement.suppliers(id) ON DELETE RESTRICT,
  supplier_name varchar(200) NOT NULL,
  supplier_invoice_number varchar(120) NOT NULL DEFAULT '',
  bill_date date NOT NULL DEFAULT CURRENT_DATE,
  due_date date NOT NULL,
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
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (due_date >= bill_date),
  CHECK (status = 'draft' OR number IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS procurement_bills_number_uq ON procurement.bills(organization_id, number) WHERE number IS NOT NULL;
CREATE INDEX IF NOT EXISTS procurement_bills_list_idx ON procurement.bills(organization_id, status, bill_date DESC);

CREATE TABLE IF NOT EXISTS procurement.bill_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES procurement.bills(id) ON DELETE CASCADE,
  sequence integer NOT NULL DEFAULT 10,
  order_line_id uuid REFERENCES procurement.order_lines(id) ON DELETE SET NULL,
  product_id uuid,
  description varchar(1000) NOT NULL,
  quantity numeric(18,4) NOT NULL CHECK (quantity > 0),
  uom_name varchar(60) NOT NULL DEFAULT '',
  unit_price numeric(18,4) NOT NULL CHECK (unit_price >= 0),
  discount_percent numeric(7,4) NOT NULL DEFAULT 0,
  tax_id uuid,
  tax_name varchar(80) NOT NULL DEFAULT '',
  tax_rate numeric(7,4) NOT NULL DEFAULT 0,
  amount_discount numeric(18,2) NOT NULL DEFAULT 0,
  amount_untaxed numeric(18,2) NOT NULL DEFAULT 0,
  amount_tax numeric(18,2) NOT NULL DEFAULT 0,
  amount_total numeric(18,2) NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS procurement_bill_lines_doc_idx ON procurement.bill_lines(document_id, sequence);

CREATE TABLE IF NOT EXISTS procurement.payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  number varchar(40) NOT NULL,
  bill_id uuid NOT NULL REFERENCES procurement.bills(id) ON DELETE RESTRICT,
  supplier_id uuid NOT NULL REFERENCES procurement.suppliers(id) ON DELETE RESTRICT,
  supplier_name varchar(200) NOT NULL,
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
CREATE INDEX IF NOT EXISTS procurement_payments_bill_idx ON procurement.payments(bill_id);

CREATE TABLE IF NOT EXISTS procurement.document_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  document_type varchar(20) NOT NULL CHECK (document_type IN ('requisition','order','bill','payment','supplier')),
  document_id uuid NOT NULL,
  event_type varchar(40) NOT NULL,
  summary varchar(500) NOT NULL,
  actor_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS procurement_document_events_doc_idx ON procurement.document_events(organization_id, document_type, document_id, created_at DESC);

-- Module registry: Procurement becomes available for organizations running Inventory.
UPDATE core.modules SET status = 'available', version = '0.1.0.0', description = 'Permintaan pembelian, RFQ, purchase order, penerimaan & tagihan supplier', updated_at = now()
 WHERE module_key = 'procurement';
INSERT INTO core.organization_modules(organization_id, module_key, enabled)
SELECT organization_id, 'procurement', true FROM core.organization_modules WHERE module_key = 'inventory' AND enabled
ON CONFLICT (organization_id, module_key) DO NOTHING;

COMMIT;
