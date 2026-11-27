-- Archive the tables and enum types left in schema "public" by the abandoned
-- Next.js/Prisma ORVA prototype (Tenant, Subscription, PurchaseOrder, ...).
-- Nothing in the current platform uses them. They are moved, not dropped:
-- to restore, run ALTER TABLE archive_legacy_prisma."<Table>" SET SCHEMA public.
BEGIN;

CREATE SCHEMA IF NOT EXISTS archive_legacy_prisma;
COMMENT ON SCHEMA archive_legacy_prisma IS
  'Read-only archive of the legacy ORVA Next.js/Prisma prototype tables, moved from public on 2026-11-27. Not used by the application.';

DO $$
DECLARE
  legacy text[] := ARRAY['AuditEvent','AuthThrottle','BillingInvoice','BusinessUnit','Company','CompanyConfiguration',
    'CompanyCustomFieldDefinition','CompanyModuleSetting','CustomFieldDefinition','Customer','GoodsReceipt','GoodsReceiptLine',
    'Item','ItemCategory','MembershipCompanyAccess','MembershipRole','Permission','PlatformOperator','ProductPlan',
    'ProductPlanModule','PurchaseOrder','PurchaseOrderLine','PurchaseRequisition','PurchaseRequisitionLine','Role',
    'RolePermission','Session','StockLedgerEntry','Subscription','Supplier','Tenant','TenantMembership',
    'TenantModuleEntitlement','UnitOfMeasure','User','Warehouse','_prisma_migrations'];
  legacy_types text[] := ARRAY['TenantStatus','MembershipStatus','UserStatus','SubscriptionStatus','BillingInterval',
    'DeploymentMode','AuditSeverity','ProcurementDocumentStatus','ProcurementPriority','PlatformOperatorRole','InventoryMovementType'];
  t text;
BEGIN
  FOREACH t IN ARRAY legacy LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I SET SCHEMA archive_legacy_prisma', t);
    END IF;
  END LOOP;
  FOREACH t IN ARRAY legacy_types LOOP
    IF EXISTS (SELECT 1 FROM pg_type ty JOIN pg_namespace n ON n.oid = ty.typnamespace WHERE n.nspname = 'public' AND ty.typname = t) THEN
      EXECUTE format('ALTER TYPE public.%I SET SCHEMA archive_legacy_prisma', t);
    END IF;
  END LOOP;
END $$;

-- Reference data only. Other roles get no write access; the owner (orva_app) keeps
-- ownership so the tables can be restored or dropped later.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA archive_legacy_prisma FROM PUBLIC;

COMMIT;
