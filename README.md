# ORVA ERP Platform

ORVA is a modular ERP platform: one workspace, one sign-in, and business
modules that each organization (tenant) enables separately. Product scope and
principles: see the ORVA Product Feature Specification.

Version series: `0.x.x.x`. Every module has its own version and changelog in `apps/module/mod-<key>/module.json` (`npm run module:list`); see docs/MODULES.md for releasing versions, maintenance/withdrawal and adding modules.

## Layout

```
apps/
  web/                 Node.js HTTP service: Console SPA, static assets, API dispatch
    server.mjs
    public/            app.html (Console), login.html, admin.html (Settings Center), assets/
  platform/            Platform services shared by all modules
    lib/               db, http/router/validation, session & RBAC, audit/events/numbering, settings
    api/               identity (auth + Settings Center admin API), console (shell API)
    migrations/        platform migrations
    migrations.json    ordered list of every migration (all modules)
    migrate.mjs        migration runner (checksums, records core.schema_migrations)
    modules.mjs        modules implemented in this service
  module/
    mod-crm/           CRM: api/ (module.mjs, entities.mjs), migrations/
    mod-sales/         Sales: api/ (module, masterdata, documents, common, contract), migrations/
    mod-inventory/     Inventory: api/ (module, stock), migrations/
    mod-procurement/   Procurement: api/ (module, documents, common), migrations/
    mod-finance/       Finance: api/ (module, ledger), migrations/
    mod-hr/            HR: api/, migrations/
    mod-projects/      Projects & Timesheet: api/, migrations/
    mod-service/       Service / Helpdesk: api/, migrations/
    mod-manufacturing/ Manufacturing: api/, migrations/
    mod-quality/       Quality Management: api/, migrations/
    mod-analytics/     Analytics (no own tables; reads analytics contracts)
    mod-assets/        Asset Management: api/, migrations/ (UI at /fixed-assets; /assets is static files)
scripts/               deploy-orva.sh, check-syntax.mjs, bootstrap-orva-admin.mjs
tests/                 API integration tests (node:test)
```

## Architecture rules

- **Access is enforced on the server.** A module is usable only when it is
  `available` in `core.modules`, enabled for the organization
  (`core.organization_modules`), and — for non-admin members — granted to the
  user (`core.user_module_access`). Actions (`read/create/update/delete/export/approve`)
  come from the member's security role; members without a role get
  read/create/update. Role record scopes (`own`) limit lists to the user's records.
- **Tenant isolation.** Every query is scoped to the session's active organization.
- **Integration by contract.** Modules never query another module's tables.
  Sales reads customers through `mod-crm` `contract`, and modules react to each
  other through domain events (`core.domain_events`): `sales.order.confirmed`
  wins the CRM opportunity and creates an Inventory delivery order;
  `inventory.delivery.done` updates delivered quantities on the sales order;
  `sales.order.cancelled` cancels open deliveries; `procurement.order.confirmed`
  creates an Inventory receipt at the PO price and `inventory.receipt.done`
  updates received quantities on the PO; `procurement.order.cancelled` (also on
  PO revision) cancels open receipts. Inventory and Procurement read products
  and taxes through the Sales `contract`; Procurement reads reorder
  suggestions through the Inventory `contract`. Finance books automatic
  double-entry journals from these events (invoices, credit notes, customer
  and supplier payments and their cancellation, supplier bills and debit
  notes, receipts, deliveries, stock counts, approved and paid employee
  expense claims from HR), idempotently and in the same
  transaction as the source document; a closed period refuses both.
- **Auditability.** Important changes write `core.admin_audit_events` and the
  document history (CRM timeline, `sales.document_events`).
- **No silent changes to posted documents.** Sent quotations are revised,
  posted invoices are corrected with credit notes, records are archived
  instead of deleted.

## Run locally

```bash
npm ci
cp /path/to/dev.env .env.dev   # PGHOST, PGPORT, PGDATABASE (a dev DB!), PGUSER, PGPASSWORD_B64, ORVA_AUTH_SECRET (≥32 chars), PORT
set -a; . ./.env.dev; set +a
npm run migrate
npm start
npm test             # refuses to run against the database named "orva"
npm run check
```

## Deploy (VPS)

```bash
# from a fetched remote or a git bundle; backs up the DB, migrates, restarts, verifies, rolls back on failure
sudo bash scripts/deploy-orva.sh origin feat/erp-console-crm-sales
```

Service: `orva.service` (`/etc/systemd/system`), env `/etc/orva/crm.env`,
nginx `orva.febro.id` → `127.0.0.1:3210`. Health: `GET /healthz`.

## Status

| Area | Status |
| --- | --- |
| Console (login, launcher, dashboard, search, notifications, org switch) | Existing |
| Settings Center (organizations, users, roles, modules, currencies, SMTP, audit) | Existing (owner only; legacy UI) |
| CRM (leads, pipeline, customers, contacts, activities, plans, reporting) | Existing |
| Sales (catalog, quotations + approval/revision, orders, deliveries, invoices, credit notes, payments, reports) | Existing |
| Inventory (warehouses, locations, stock levels, receipts, delivery orders from Sales, transfers, stock counts, backorders, moving-average valuation, reorder rules, stock ledger) | Existing |
| Procurement (suppliers, purchase requisitions with approval, RFQs and offer comparison, purchase orders with value-based approval and revisions, goods receipts via Inventory, service receipts, supplier bills matched to received quantities, debit notes, supplier payments, supplier performance, AP aging, reorder-based requisitions) | Existing |
| Finance (chart of accounts, journals, automatic and manual double-entry, reversals, bank reconciliation, period lock, P&L, balance sheet, trial balance, general ledger, cash, partner balances) | Existing |
| Email: platform mailer (SMTP servers from Settings Center, priority failover, outbox with retries, Log Email page); used by Service replies, acknowledgements and resolution notices | Existing |
| Email for quotations, sales orders and invoices (document in the email, CC, history); inbound helpdesk email over IMAP (replies join tickets, new emails open tickets, loop/duplicate protection) | Existing |
| PDF attachments, inbound attachments, OAuth mailboxes | Planned |
| Pricelists, sales returns, multi-currency documents | Planned |
| Purchase returns, purchase contracts, budget checks | Planned |
| Budgeting, cost centers, fixed asset depreciation, tax reports (e-Faktur), multi-currency revaluation | Planned |
| HR (employee directory with protected personal data, departments, positions, org chart, self-service check-in/out, leave types/allocations/requests with manager approval, leave calendar, public holidays, attendance corrections, expense claims journaled to Finance, offboarding) | Existing |
| Projects (projects with members and budgets, kanban tasks with comments, milestones, weekly timesheets with submit/approve and no self-approval, leave and holidays from HR in the grid, personnel cost/billing rates, time & material and milestone billing as Sales draft invoices, hours analysis, CSV export) | Existing |
| Payroll (salary profiles and components, monthly runs with prorating, attendance allowances, unpaid leave, overtime per Kepmenaker 102/2004, BPJS Kesehatan/JHT/JKK/JKM/JP with configurable rates and caps, PPh 21 TER monthly and annual Pasal 17 in December/at exit, one-off adjustments, payslips for employees, bank transfer list, Finance journals on confirm/pay/cancel) | Existing |
| Company profile & branding (org admins: name, legal identity, contacts, bank accounts, document footer, signatory, logo on topbar and printed documents) | Existing |
| Operator time (internal projects open to all employees, mobile quick log, supervisors log time for crew incl. employees without login) | Existing |
| Payroll: gross-up method, prior-employer income, BPJS/e-Bupot exports; performance reviews, recruitment | Planned |
| Project expenses and purchases, resource planning, Gantt view | Planned |
| Asset Management (categories with fiscal groups, asset register with custodian from HR, straight-line and declining-balance schedules, opening balances for existing assets, monthly depreciation batches, sale/scrap disposal with gain/loss, preventive plans and work orders, labels, CSV export; journals via Finance) | Existing |
| Asset revaluation, partial disposal, asset creation from Procurement bills | Planned |
| Service / Helpdesk (tickets from CRM customers, SLA per priority, assignment, replies / customer messages / internal notes, resolution & satisfaction, time pushed to the Projects timesheet, CRM timeline, reports) | Existing |
| Module registry (per-module versions & changelogs, release history, beta/maintenance/disabled, version withdrawal, module generator) | Existing |
| Service: WhatsApp, customer portal, business-hours SLA | Planned |
| Manufacturing (work centers with cost/hour, BOMs with components, allowance and routing, BOM cost, manufacturing orders with requirements & shortages, work orders with operator timers and shop-floor queue, production through Inventory production operations valued at consumed material cost, labor cost per MO, make-to-order MOs from confirmed sales orders, material requirements) | Existing |
| Manufacturing: overhead absorption into inventory value, quality checks, subcontracting, capacity scheduling | Planned |
| Quality Management (control points per product or all products: pass/fail, measurement with limits, checklist; checks created from goods receipts and production or by hand; failed checks raise NCRs with root cause, corrective and preventive action; pass rates per product and supplier) | Existing |
| Quality: quarantine stock, supplier ratings in Procurement, SPC charts | Planned |
| Analytics (executive dashboard across modules through each module's analytics contract: finance P&L and cash, sales, purchases, inventory, production, quality, HR, projects, service, assets; periods, trend charts with tooltips and table view, top lists, CSV export) | Existing |
| Other modules (Fleet, Marketing, Subscriptions, Documents) | Planned |
| Separate database per module | Planned — modules currently use separate schemas in one database |
