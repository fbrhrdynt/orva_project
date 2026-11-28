-- Draft invoices have no number; cancelling a draft must keep it unnumbered.
-- The original check only allowed an empty number for drafts.
BEGIN;
ALTER TABLE sales.invoices DROP CONSTRAINT IF EXISTS invoices_check1;
ALTER TABLE sales.invoices ADD CONSTRAINT invoices_number_check CHECK (status IN ('draft','cancelled') OR number IS NOT NULL);
COMMIT;
