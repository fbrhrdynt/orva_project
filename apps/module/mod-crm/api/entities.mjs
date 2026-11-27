// CRM entity definitions: the server-side contract for what each record type
// may contain. Unknown keys are dropped, values are type-checked, and display
// names for references are filled in by the server (never trusted from the client).
//
// Field spec: type, required, options (enum), ref (entity for lookups), max.
// Types: text, longtext, email, phone, url, number, percent, date, time, enum, ref, user, json, color.

const ACTIVE = { type: 'enum', options: ['Yes', 'No'], default: 'Yes' };

export const ENTITIES = {
  leads: {
    label: 'Leads', title: 'name', owner: true,
    fields: {
      name: { type: 'text', required: true, max: 200 },
      company: { type: 'text', max: 200 },
      email: { type: 'email' },
      phone: { type: 'phone' },
      source_id: { type: 'ref', ref: 'lead_sources', display: 'source' },
      status: { type: 'enum', options: ['New', 'Contacted', 'Qualified', 'Unqualified', 'Lost', 'Converted'], default: 'New' },
      expected_value: { type: 'number' },
      owner_id: { type: 'user', display: 'owner' },
      notes: { type: 'longtext' },
    },
    system: ['converted_customer_id', 'converted_contact_id', 'converted_opportunity_id', 'converted_at', 'converted_by'],
    lockedStatus: ['Converted'],
  },
  customers: {
    label: 'Customers', title: 'name',
    fields: {
      name: { type: 'text', required: true, max: 200 },
      type: { type: 'enum', options: ['Company', 'Individual'], default: 'Company' },
      category: { type: 'text', max: 120 },
      group: { type: 'text', max: 120 },
      email: { type: 'email' },
      phone: { type: 'phone' },
      website: { type: 'url' },
      tax_id: { type: 'text', max: 40 },
      address: { type: 'longtext', max: 1000 },
      city: { type: 'text', max: 120 },
      country: { type: 'text', max: 120 },
      notes: { type: 'longtext' },
    },
    system: ['created_from_lead_id'],
  },
  contacts: {
    label: 'Contacts', title: 'name', owner: true,
    fields: {
      name: { type: 'text', required: true, max: 200 },
      company_id: { type: 'ref', ref: 'customers', display: 'company' },
      job_title: { type: 'text', max: 120 },
      email: { type: 'email' },
      phone: { type: 'phone' },
      owner_id: { type: 'user', display: 'owner' },
      notes: { type: 'longtext' },
    },
    system: ['created_from_lead_id'],
  },
  opportunities: {
    label: 'Opportunities', title: 'name', owner: true,
    fields: {
      name: { type: 'text', required: true, max: 200 },
      customer_id: { type: 'ref', ref: 'customers', display: 'customer', required: true },
      contact_id: { type: 'ref', ref: 'contacts', display: 'contact' },
      value: { type: 'number' },
      stage_id: { type: 'ref', ref: 'pipeline_stages', display: 'stage' },
      stage: { type: 'enum', options: null }, // pipeline stage name, or Won / Lost
      probability: { type: 'percent' },
      expected_close: { type: 'date' },
      owner_id: { type: 'user', display: 'owner' },
      lost_reason_id: { type: 'ref', ref: 'lost_reasons', display: 'lost_reason' },
      tags: { type: 'text', max: 255 },
      notes: { type: 'longtext' },
    },
    system: ['lead_id', 'won_at', 'lost_at', 'won_by_order_id', 'won_by_order_number'],
  },
  activities: {
    label: 'Activities', title: 'subject', owner: true,
    fields: {
      subject: { type: 'text', required: true, max: 200 },
      type_id: { type: 'ref', ref: 'activity_types', display: 'type' },
      related_to_type: { type: 'enum', options: ['leads', 'customers', 'contacts', 'opportunities'] },
      related_to_id: { type: 'related', display: 'related_to' },
      due_date: { type: 'date' },
      time: { type: 'time' },
      owner_id: { type: 'user', display: 'owner' },
      status: { type: 'enum', options: ['Planned', 'Scheduled', 'Completed', 'Cancelled'], default: 'Planned' },
      description: { type: 'longtext' },
    },
    system: ['completed_at', 'source_plan_id', 'plan_run_id', 'plan_step_index'],
  },
  lead_sources: { label: 'Lead Sources', title: 'name', config: true, fields: { name: { type: 'text', required: true, max: 120 }, description: { type: 'text' }, active: ACTIVE } },
  pipeline_stages: {
    label: 'Pipeline Stages', title: 'name', config: true,
    fields: { name: { type: 'text', required: true, max: 120 }, probability: { type: 'percent' }, sequence: { type: 'number' }, active: ACTIVE },
  },
  activity_types: { label: 'Activity Types', title: 'name', config: true, fields: { name: { type: 'text', required: true, max: 120 }, description: { type: 'text' }, active: ACTIVE } },
  lost_reasons: { label: 'Lost Reasons', title: 'name', config: true, fields: { name: { type: 'text', required: true, max: 120 }, description: { type: 'text' }, active: ACTIVE } },
  sales_teams: {
    label: 'Sales Teams', title: 'name', config: true,
    fields: { name: { type: 'text', required: true, max: 120 }, manager_id: { type: 'user', display: 'manager' }, members: { type: 'text', max: 1000 }, target: { type: 'number' }, active: ACTIVE },
  },
  activity_plans: {
    label: 'Activity Plans', title: 'name', config: true,
    fields: {
      name: { type: 'text', required: true, max: 160 },
      trigger: { type: 'enum', options: ['Lead Created', 'Lead Qualified', 'Opportunity Created', 'Stage Changed'] },
      description: { type: 'text', max: 1000 },
      steps: { type: 'json' },
      active: ACTIVE,
    },
  },
  opportunity_tags: { label: 'Opportunity Tags', title: 'name', config: true, fields: { name: { type: 'text', required: true, max: 80 }, color: { type: 'color' }, description: { type: 'text' }, active: ACTIVE } },
  lead_mining_requests: {
    label: 'Lead Mining Requests', title: 'name', config: true,
    fields: {
      name: { type: 'text', required: true, max: 160 }, country: { type: 'text' }, industry: { type: 'text' },
      company_size: { type: 'enum', options: ['1–10', '11–50', '51–200', '201–500', '501–1000', '1000+'] },
      target_roles: { type: 'text', max: 500 },
      status: { type: 'enum', options: ['Draft', 'Queued', 'Processing', 'Completed', 'Failed', 'Cancelled'], default: 'Draft' },
    },
  },
};

export const ENTITY_KEYS = Object.keys(ENTITIES);
export const MAIN_ENTITIES = ['leads', 'customers', 'contacts', 'opportunities', 'activities'];

/** Columns that may be used for list sorting, per entity (all map to data->>'key'). */
export function sortableKeys(entity) {
  const def = ENTITIES[entity];
  const keys = new Set([def.title]);
  for (const [k, f] of Object.entries(def.fields)) {
    if (['text', 'email', 'phone', 'number', 'percent', 'date', 'enum'].includes(f.type)) keys.add(k);
    if (f.display) keys.add(f.display);
  }
  return keys;
}
