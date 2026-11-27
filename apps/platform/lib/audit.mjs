// Audit trail, domain events and document numbering shared by all modules.
import { pool } from './db.mjs';

/** Write an audit event. `db` may be a transaction client. Metadata must never contain secrets. */
export async function audit(db, session, { action, resourceType, resourceId = null, summary, metadata = {}, moduleKey = null }) {
  await (db || pool).query(
    `INSERT INTO core.admin_audit_events(organization_id, actor_id, action, resource_type, resource_id, summary, metadata, module_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
    [session.organization.id, session.user.id, action, resourceType, resourceId, String(summary).slice(0, 500), JSON.stringify(metadata), moduleKey],
  );
}

// ---------- domain events (integration by contract, not by shared tables) ----------
const subscribers = new Map();

/** Register an in-process handler for an event type, e.g. 'sales.order.confirmed'. */
export function subscribe(eventType, handler) {
  if (!subscribers.has(eventType)) subscribers.set(eventType, []);
  subscribers.get(eventType).push(handler);
}

/**
 * Persist the event in the outbox and run in-process subscribers inside the
 * same transaction, so the producer's change and the consumers' reactions
 * commit or roll back together.
 */
export async function publish(client, session, eventType, payload) {
  const { rows } = await client.query(
    `INSERT INTO core.domain_events(organization_id, event_type, producer, payload, actor_id, schema_version)
     VALUES ($1, $2, $3, $4::jsonb, $5, 1) RETURNING id, created_at`,
    [session.organization.id, eventType, eventType.split('.')[0], JSON.stringify(payload), session.user.id],
  );
  const event = { id: rows[0].id, type: eventType, organization_id: session.organization.id, created_at: rows[0].created_at, payload };
  for (const handler of subscribers.get(eventType) || []) await handler(client, session, event);
  await client.query(`UPDATE core.domain_events SET delivered_at = now() WHERE id = $1`, [event.id]);
  return event;
}

/**
 * Next document number for (organization, sequence key), e.g. 'sales.quotation'
 * → 'SQ/2026/00001'. Row-locked, so numbers are gap-free inside a transaction.
 */
export async function nextNumber(client, organizationId, key, { prefix, padding = 5, date = new Date() } = {}) {
  const year = date.getUTCFullYear();
  await client.query(
    `INSERT INTO core.document_sequences(organization_id, sequence_key, prefix, padding, period, next_value)
     VALUES ($1, $2, $3, $4, $5, 1) ON CONFLICT (organization_id, sequence_key, period) DO NOTHING`,
    [organizationId, key, prefix, padding, String(year)],
  );
  const { rows } = await client.query(
    `UPDATE core.document_sequences SET next_value = next_value + 1, updated_at = now()
      WHERE organization_id = $1 AND sequence_key = $2 AND period = $3
      RETURNING prefix, padding, next_value - 1 AS value`,
    [organizationId, key, String(year)],
  );
  const r = rows[0];
  return `${r.prefix}/${year}/${String(r.value).padStart(r.padding, '0')}`;
}
