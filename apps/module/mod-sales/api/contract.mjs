// Sales contract for other modules: read-only product catalog snapshots.
// Inventory (and later Procurement) use this instead of querying sales tables.
import { pool } from '../../../platform/lib/db.mjs';

const SELECT = `SELECT p.id, p.sku, p.name, p.product_type, p.active, p.cost_price, p.sale_price, p.tax_id, COALESCE(u.name, '') AS uom_name, c.name AS category_name
                  FROM sales.products p LEFT JOIN sales.uoms u ON u.id = p.uom_id LEFT JOIN sales.product_categories c ON c.id = p.category_id`;

export const contract = {
  /** Products by id (any status). */
  async getProducts(orgId, ids, db = pool) {
    if (!ids.length) return [];
    const { rows } = await db.query(`${SELECT} WHERE p.organization_id = $1 AND p.id = ANY($2::uuid[])`, [orgId, ids]);
    return rows;
  },
  /** Active products and services matching a search (purchasing lookups). */
  async searchProducts(orgId, q = '', limit = 20, db = pool) {
    const { rows } = await db.query(
      `${SELECT} WHERE p.organization_id = $1 AND p.active AND ($2 = '' OR p.name ILIKE '%' || $2 || '%' OR p.sku ILIKE '%' || $2 || '%')
        ORDER BY lower(p.name) LIMIT $3`, [orgId, q, limit]);
    return rows;
  },
  /** Taxes of the organization (shared by sales and purchasing documents). */
  async getTaxes(orgId, db = pool) {
    const { rows } = await db.query(`SELECT id, name, rate, active, is_default FROM sales.taxes WHERE organization_id = $1 ORDER BY rate, name`, [orgId]);
    return rows;
  },
  /** Active goods (stockable products), paginated, for stock lists and lookups. */
  async listGoods(orgId, { q = '', limit = 25, offset = 0, ids = null } = {}, db = pool) {
    const values = [orgId, q];
    let extra = '';
    if (ids) { values.push(ids); extra = `AND p.id = ANY($${values.length}::uuid[])`; }
    const where = `p.organization_id = $1 AND p.active AND p.product_type = 'goods'
                   AND ($2 = '' OR p.name ILIKE '%' || $2 || '%' OR p.sku ILIKE '%' || $2 || '%') ${extra}`;
    const [count, rows] = await Promise.all([
      db.query(`SELECT count(*) AS total FROM sales.products p WHERE ${where}`, values),
      db.query(`${SELECT} WHERE ${where} ORDER BY lower(p.name) LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
    ]);
    return { rows: rows.rows, total: count.rows[0].total };
  },
};
