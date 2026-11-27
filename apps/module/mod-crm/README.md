# ORVA CRM Module

Served by the ORVA web process; data in PostgreSQL schema `crm` (`crm.records`
typed JSON documents validated against `api/entities.mjs`, plus
`crm.activity_events` timeline and `crm.activity_plan_runs`).

## API (`/api/crm`)

| Method | Path | Permission |
| --- | --- | --- |
| GET | `/records?entity=&q=&page=&limit=&sort=&direction=&<field>=&archived=` | read |
| POST | `/records` `{entity, data, force?}` (409 on likely duplicate unless `force`) | create |
| GET | `/records/:id` | read |
| PUT/PATCH | `/records/:id` `{data, force?}` (partial update) | update |
| DELETE | `/records/:id` (archive) · POST `/records/:id/restore` | delete |
| GET | `/records/:id/timeline` · POST `/records/:id/notes` | read · update |
| POST | `/leads/:id/convert` `{customer_id?, create_opportunity?, opportunity_name?, expected_value?}` | create |
| GET | `/options?kind=<entity>|users|related&q=` | read |
| GET | `/reporting` | read |
| GET | `/export?entity=` (CSV) | export |

Entities: leads, customers, contacts, opportunities, activities and the
configuration entities lead_sources, pipeline_stages, activity_types,
lost_reasons, sales_teams, activity_plans, opportunity_tags, lead_mining_requests.

Display names of references (customer, stage, owner, …) are filled by the
server from the referenced record or user. Owner record scope (`own`) is
applied from the member's security role.

## Integration

- `contract` (exported by `api/module.mjs`) gives other modules customer and
  opportunity snapshots.
- Subscribes to `sales.quotation.created|sent`, `sales.invoice.posted`
  (timeline entries) and `sales.order.confirmed` (opportunity → Won).

## Activity Plans

An active plan needs 1–20 steps: `[{"subject":"Call customer","type":"Call","delay_days":1}]`
(type: Call, Meeting, Email, Task). Triggers: Lead Created, Lead Qualified,
Opportunity Created, Stage Changed.
