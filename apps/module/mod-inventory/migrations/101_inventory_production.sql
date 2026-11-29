-- Production operations for Manufacturing: components move from a warehouse
-- location to a virtual production location, finished goods come back from
-- it (valued at the consumed component cost).
BEGIN;
ALTER TABLE inventory.operations DROP CONSTRAINT IF EXISTS operations_operation_type_check;
ALTER TABLE inventory.operations ADD CONSTRAINT operations_operation_type_check CHECK (operation_type IN ('receipt','delivery','internal','adjustment','production'));
ALTER TABLE inventory.locations DROP CONSTRAINT IF EXISTS locations_location_type_check;
ALTER TABLE inventory.locations ADD CONSTRAINT locations_location_type_check CHECK (location_type IN ('internal','supplier','customer','adjustment','production'));
COMMIT;
