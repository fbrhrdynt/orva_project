-- Module registry: every implemented module ships a manifest (module.json)
-- with its own version and changelog. On start the platform records each
-- release here, logs upgrades, and lets the platform owner put a module in
-- beta or maintenance, or withdraw a release (which puts the module in
-- maintenance until a newer version is deployed or the release is restored).
BEGIN;

ALTER TABLE core.modules DROP CONSTRAINT IF EXISTS modules_status_check;
ALTER TABLE core.modules ADD CONSTRAINT modules_status_check CHECK (status IN ('available','beta','maintenance','disabled','coming_soon'));
ALTER TABLE core.modules ADD COLUMN IF NOT EXISTS status_message varchar(300) NOT NULL DEFAULT '';
ALTER TABLE core.modules ADD COLUMN IF NOT EXISTS implemented boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS core.module_releases (
  module_key varchar(80) NOT NULL REFERENCES core.modules(module_key) ON DELETE CASCADE,
  version varchar(32) NOT NULL,
  released_on date,
  notes jsonb NOT NULL DEFAULT '[]'::jsonb,
  status varchar(12) NOT NULL DEFAULT 'released' CHECK (status IN ('released','withdrawn')),
  withdrawn_reason varchar(500) NOT NULL DEFAULT '',
  withdrawn_at timestamptz,
  withdrawn_by uuid REFERENCES core.users(id) ON DELETE SET NULL,
  installed_at timestamptz,                 -- first time this version ran on this installation
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (module_key, version)
);

CREATE TABLE IF NOT EXISTS core.module_upgrades (
  id bigserial PRIMARY KEY,
  module_key varchar(80) NOT NULL REFERENCES core.modules(module_key) ON DELETE CASCADE,
  from_version varchar(32),
  to_version varchar(32) NOT NULL,
  kind varchar(12) NOT NULL CHECK (kind IN ('install','upgrade','downgrade')),
  platform_version varchar(32) NOT NULL DEFAULT '',
  applied_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS module_upgrades_key_idx ON core.module_upgrades(module_key, applied_at DESC);

COMMIT;
