-- ORVA Fleet Management: vehicles (driver from HR), odometer readings, fuel
-- logs (consumption km/l), service plans by km and/or days, service records,
-- vehicle documents with expiry (STNK, pajak, KIR, asuransi) and history.
-- Costs with a payment method are journalled by Finance (fleet.cost.recorded).
BEGIN;

CREATE SCHEMA IF NOT EXISTS fleet;

CREATE TABLE IF NOT EXISTS fleet.vehicles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  plate_number varchar(20) NOT NULL,                 -- B 1234 XYZ, stored upper case
  name varchar(160) NOT NULL,                        -- e.g. Toyota Avanza 1.3 G
  vehicle_type varchar(20) NOT NULL DEFAULT 'car' CHECK (vehicle_type IN ('car','motorcycle','pickup','van','truck','bus','heavy_equipment','other')),
  brand varchar(80) NOT NULL DEFAULT '',
  model varchar(80) NOT NULL DEFAULT '',
  year integer CHECK (year IS NULL OR year BETWEEN 1950 AND 2100),
  color varchar(40) NOT NULL DEFAULT '',
  chassis_number varchar(60) NOT NULL DEFAULT '',
  engine_number varchar(60) NOT NULL DEFAULT '',
  fuel_type varchar(20) NOT NULL DEFAULT 'gasoline' CHECK (fuel_type IN ('gasoline','diesel','electric','hybrid','lpg','other')),
  tank_capacity numeric(8,2),
  ownership varchar(20) NOT NULL DEFAULT 'owned' CHECK (ownership IN ('owned','leased','rented','employee')),
  asset_code varchar(40) NOT NULL DEFAULT '',        -- reference to the fixed asset, if any
  location varchar(200) NOT NULL DEFAULT '',
  driver_employee_id uuid,                            -- HR employee (by id)
  driver_user_id uuid,                                -- the driver's login, for "own vehicles" scope
  driver_name varchar(160) NOT NULL DEFAULT '',
  initial_odometer numeric(12,1) NOT NULL DEFAULT 0 CHECK (initial_odometer >= 0),
  status varchar(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','in_service','inactive','retired')),
  retired_at date,
  retire_reason varchar(500) NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, plate_number)
);
CREATE INDEX IF NOT EXISTS fleet_vehicles_org_idx ON fleet.vehicles(organization_id, status);

CREATE TABLE IF NOT EXISTS fleet.odometer_readings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  vehicle_id uuid NOT NULL REFERENCES fleet.vehicles(id) ON DELETE CASCADE,
  reading_date date NOT NULL,
  odometer numeric(12,1) NOT NULL CHECK (odometer >= 0),
  source varchar(20) NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','fuel','service')),
  source_id uuid,
  note varchar(300) NOT NULL DEFAULT '',
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fleet_odometer_idx ON fleet.odometer_readings(vehicle_id, reading_date DESC, odometer DESC);

CREATE TABLE IF NOT EXISTS fleet.fuel_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  vehicle_id uuid NOT NULL REFERENCES fleet.vehicles(id) ON DELETE CASCADE,
  fill_date date NOT NULL,
  odometer numeric(12,1) CHECK (odometer IS NULL OR odometer >= 0),
  liters numeric(10,2) NOT NULL CHECK (liters > 0),
  price_per_liter numeric(14,2) NOT NULL DEFAULT 0 CHECK (price_per_liter >= 0),
  total numeric(18,2) NOT NULL CHECK (total >= 0),
  full_tank boolean NOT NULL DEFAULT true,
  station varchar(160) NOT NULL DEFAULT '',
  driver_name varchar(160) NOT NULL DEFAULT '',
  payment_method varchar(20) NOT NULL DEFAULT 'none' CHECK (payment_method IN ('bank','cash','payable','none')),
  receipt_number varchar(60) NOT NULL DEFAULT '',
  status varchar(20) NOT NULL DEFAULT 'posted' CHECK (status IN ('posted','cancelled')),
  notes varchar(500) NOT NULL DEFAULT '',
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fleet_fuel_idx ON fleet.fuel_logs(organization_id, fill_date DESC);
CREATE INDEX IF NOT EXISTS fleet_fuel_vehicle_idx ON fleet.fuel_logs(vehicle_id, fill_date DESC);

CREATE TABLE IF NOT EXISTS fleet.service_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  vehicle_id uuid NOT NULL REFERENCES fleet.vehicles(id) ON DELETE CASCADE,
  name varchar(160) NOT NULL,                         -- e.g. Ganti oli mesin
  interval_km numeric(10,1) CHECK (interval_km IS NULL OR interval_km > 0),
  interval_days integer CHECK (interval_days IS NULL OR interval_days BETWEEN 1 AND 3650),
  last_date date NOT NULL,
  last_odometer numeric(12,1) NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (interval_km IS NOT NULL OR interval_days IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS fleet.services (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  vehicle_id uuid NOT NULL REFERENCES fleet.vehicles(id) ON DELETE CASCADE,
  plan_id uuid REFERENCES fleet.service_plans(id) ON DELETE SET NULL,
  number varchar(40) NOT NULL,
  service_type varchar(20) NOT NULL DEFAULT 'routine' CHECK (service_type IN ('routine','repair','tire','inspection','accident','other')),
  title varchar(200) NOT NULL,
  description text NOT NULL DEFAULT '',
  vendor varchar(200) NOT NULL DEFAULT '',
  scheduled_date date NOT NULL,
  done_date date,
  odometer numeric(12,1),
  cost numeric(18,2) NOT NULL DEFAULT 0 CHECK (cost >= 0),
  payment_method varchar(20) NOT NULL DEFAULT 'none' CHECK (payment_method IN ('bank','cash','payable','none')),
  downtime_days numeric(6,1) NOT NULL DEFAULT 0,
  status varchar(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','cancelled')),
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, number)
);
CREATE INDEX IF NOT EXISTS fleet_services_idx ON fleet.services(organization_id, status, scheduled_date);

CREATE TABLE IF NOT EXISTS fleet.documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  vehicle_id uuid NOT NULL REFERENCES fleet.vehicles(id) ON DELETE CASCADE,
  doc_type varchar(20) NOT NULL CHECK (doc_type IN ('stnk','tax','kir','insurance','permit','other')),
  name varchar(160) NOT NULL DEFAULT '',
  number varchar(80) NOT NULL DEFAULT '',
  issuer varchar(160) NOT NULL DEFAULT '',
  issued_date date,
  expiry_date date NOT NULL,
  cost numeric(18,2) NOT NULL DEFAULT 0 CHECK (cost >= 0),
  payment_method varchar(20) NOT NULL DEFAULT 'none' CHECK (payment_method IN ('bank','cash','payable','none')),
  replaced_by uuid REFERENCES fleet.documents(id) ON DELETE SET NULL,   -- renewal
  reminded_at timestamptz,
  notes varchar(500) NOT NULL DEFAULT '',
  created_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fleet_documents_expiry_idx ON fleet.documents(organization_id, expiry_date) WHERE replaced_by IS NULL;

CREATE TABLE IF NOT EXISTS fleet.events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
  vehicle_id uuid NOT NULL REFERENCES fleet.vehicles(id) ON DELETE CASCADE,
  event_type varchar(40) NOT NULL,
  summary varchar(500) NOT NULL,
  actor_id uuid REFERENCES core.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fleet_events_idx ON fleet.events(vehicle_id, created_at DESC);

-- Finance account for vehicle running costs (orgs already using Finance).
INSERT INTO finance.accounts(organization_id, code, name, account_type, subtype, system_key)
SELECT DISTINCT j.organization_id, '6-5200', 'Beban Kendaraan (BBM, Servis, Pajak)', 'expense', 'expense', 'vehicle_expense'
  FROM finance.journals j
ON CONFLICT DO NOTHING;

UPDATE core.modules SET description = 'Kendaraan, pengemudi, BBM, servis & dokumen kendaraan', updated_at = now() WHERE module_key = 'fleet';

COMMIT;
