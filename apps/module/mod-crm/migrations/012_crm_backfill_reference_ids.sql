-- Backfill reference ids for CRM records created by the first CRM UI, which
-- stored only display names (source, owner, customer, stage, type, related_to).
-- Matching is by case-insensitive name inside the same organization; records
-- without a match keep their display name and gain no id.
BEGIN;

-- Lead source
UPDATE crm.records l SET data = l.data || jsonb_build_object('source_id', s.id::text)
  FROM crm.records s
 WHERE l.record_type = 'leads' AND s.record_type = 'lead_sources' AND s.organization_id = l.organization_id
   AND COALESCE(l.data->>'source_id','') = '' AND lower(btrim(s.data->>'name')) = lower(btrim(l.data->>'source'));

-- Opportunities need a customer: create customers for names that do not exist yet.
INSERT INTO crm.records(organization_id, record_type, data, created_by, updated_by)
SELECT DISTINCT ON (o.organization_id, lower(btrim(o.data->>'customer')))
       o.organization_id, 'customers', jsonb_build_object('name', btrim(o.data->>'customer'), 'type', 'Company'), o.created_by, o.created_by
  FROM crm.records o
 WHERE o.record_type = 'opportunities' AND COALESCE(o.data->>'customer_id','') = '' AND COALESCE(btrim(o.data->>'customer'),'') <> ''
   AND NOT EXISTS (SELECT 1 FROM crm.records c WHERE c.organization_id = o.organization_id AND c.record_type = 'customers'
                    AND lower(btrim(c.data->>'name')) = lower(btrim(o.data->>'customer')));

UPDATE crm.records o SET data = o.data || jsonb_build_object('customer_id', c.id::text)
  FROM crm.records c
 WHERE o.record_type = 'opportunities' AND c.record_type = 'customers' AND c.organization_id = o.organization_id
   AND COALESCE(o.data->>'customer_id','') = '' AND lower(btrim(c.data->>'name')) = lower(btrim(o.data->>'customer'));

-- Contact company
UPDATE crm.records x SET data = x.data || jsonb_build_object('company_id', c.id::text)
  FROM crm.records c
 WHERE x.record_type = 'contacts' AND c.record_type = 'customers' AND c.organization_id = x.organization_id
   AND COALESCE(x.data->>'company_id','') = '' AND lower(btrim(c.data->>'name')) = lower(btrim(x.data->>'company'));

-- Opportunity stage
UPDATE crm.records o SET data = o.data || jsonb_build_object('stage_id', st.id::text)
  FROM crm.records st
 WHERE o.record_type = 'opportunities' AND st.record_type = 'pipeline_stages' AND st.organization_id = o.organization_id
   AND COALESCE(o.data->>'stage_id','') = '' AND lower(btrim(st.data->>'name')) = lower(btrim(o.data->>'stage'));

-- Activity type
UPDATE crm.records a SET data = a.data || jsonb_build_object('type_id', t.id::text)
  FROM crm.records t
 WHERE a.record_type = 'activities' AND t.record_type = 'activity_types' AND t.organization_id = a.organization_id
   AND COALESCE(a.data->>'type_id','') = '' AND lower(btrim(t.data->>'name')) = lower(btrim(a.data->>'type'));

-- Activity related record (customers first, then leads)
UPDATE crm.records a SET data = a.data || jsonb_build_object('related_to_id', r.id::text, 'related_to_type', r.record_type)
  FROM crm.records r
 WHERE a.record_type = 'activities' AND r.record_type IN ('customers','leads','opportunities') AND r.organization_id = a.organization_id
   AND COALESCE(a.data->>'related_to_id','') = '' AND lower(btrim(r.data->>'name')) = lower(btrim(a.data->>'related_to'));

-- Owners / managers stored as a (first) name: match active members whose full name starts with it.
UPDATE crm.records x SET data = x.data || jsonb_build_object('owner_id', u.id::text, 'owner', u.full_name)
  FROM core.users u JOIN core.memberships m ON m.user_id = u.id AND m.status = 'active'
 WHERE x.record_type IN ('leads','contacts','opportunities','activities') AND m.organization_id = x.organization_id
   AND COALESCE(x.data->>'owner_id','') = '' AND COALESCE(btrim(x.data->>'owner'),'') NOT IN ('', 'Unassigned')
   AND lower(u.full_name) LIKE lower(btrim(x.data->>'owner')) || '%';

UPDATE crm.records x SET data = x.data || jsonb_build_object('manager_id', u.id::text, 'manager', u.full_name)
  FROM core.users u JOIN core.memberships m ON m.user_id = u.id AND m.status = 'active'
 WHERE x.record_type = 'sales_teams' AND m.organization_id = x.organization_id
   AND COALESCE(x.data->>'manager_id','') = '' AND COALESCE(btrim(x.data->>'manager'),'') <> ''
   AND lower(u.full_name) LIKE lower(btrim(x.data->>'manager')) || '%';

-- Unassigned owners carried no meaning beyond "empty".
UPDATE crm.records SET data = data - 'owner'
 WHERE record_type IN ('leads','contacts','opportunities','activities') AND data->>'owner' = 'Unassigned' AND COALESCE(data->>'owner_id','') = '';

COMMIT;
