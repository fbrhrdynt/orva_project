// Sales master data: product & service catalog, categories, units, taxes,
// payment terms and module settings.
import { pool, tx } from '../../../platform/lib/db.mjs';
import { fail, readJson, requireUuid, isUuid, text, decimal, oneOf, pageParams, pagination } from '../../../platform/lib/http.mjs';
import { requirePermission } from '../../../platform/lib/session.mjs';
import { fieldPolicy } from '../../../platform/lib/access.mjs';
import { audit } from '../../../platform/lib/audit.mjs';
import { saveOrgSetting } from '../../../platform/lib/settings.mjs';
import { MODULE, ensureDefaults, logDocEvent, docEvents, salesSettings, DEFAULT_SETTINGS } from './common.mjs';

// ------------------------------------------------------------------ products
const PRODUCT_SELECT = `
  SELECT p.id, p.sku, p.name, p.product_type, p.category_id, c.name AS category_name, p.uom_id, u.name AS uom_name,
         p.sale_price, p.cost_price, p.tax_id, t.name AS tax_name, t.rate AS tax_rate, p.description, p.active,
         p.created_at, p.updated_at
    FROM sales.products p
    LEFT JOIN sales.product_categories c ON c.id = p.category_id
    LEFT JOIN sales.uoms u ON u.id = p.uom_id
    LEFT JOIN sales.taxes t ON t.id = p.tax_id`;

export async function listProducts(req, url) {
  const s = await requirePermission(req, MODULE, 'read');
  await ensureDefaults(s.organization.id);
  const { limit, page, offset } = pageParams(url, { defaultLimit: 25, maxLimit: 200 });
  const values = [s.organization.id];
  const where = ['p.organization_id = $1'];
  const status = url.searchParams.get('status') || 'active';
  if (status === 'active') where.push('p.active');
  else if (status === 'archived') where.push('NOT p.active');
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q) { values.push(q); where.push(`(p.name ILIKE '%' || $${values.length} || '%' OR p.sku ILIKE '%' || $${values.length} || '%')`); }
  const type = url.searchParams.get('type');
  if (type) { values.push(oneOf(type, ['goods', 'service'], 'Tipe')); where.push(`p.product_type = $${values.length}`); }
  const category = url.searchParams.get('category_id');
  if (category) { values.push(requireUuid(category, 'Kategori')); where.push(`p.category_id = $${values.length}`); }
  const sortMap = { name: 'lower(p.name)', sku: 'lower(p.sku)', sale_price: 'p.sale_price', updated_at: 'p.updated_at', category_name: 'lower(c.name)' };
  const sort = sortMap[url.searchParams.get('sort')] || 'lower(p.name)';
  const dir = url.searchParams.get('direction') === 'desc' ? 'DESC' : 'ASC';
  const whereSql = where.join(' AND ');
  const [count, rows] = await Promise.all([
    pool.query(`SELECT count(*) AS total FROM sales.products p LEFT JOIN sales.product_categories c ON c.id = p.category_id WHERE ${whereSql}`, values),
    pool.query(`${PRODUCT_SELECT} WHERE ${whereSql} ORDER BY ${sort} ${dir} NULLS LAST, p.id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, limit, offset]),
  ]);
  return { data: rows.rows, pagination: pagination(page, limit, count.rows[0].total) };
}

export async function getProduct(req, url, { id }) {
  requireUuid(id, 'Produk');
  const s = await requirePermission(req, MODULE, 'read');
  const { rows } = await pool.query(`${PRODUCT_SELECT} WHERE p.id = $1 AND p.organization_id = $2`, [id, s.organization.id]);
  if (!rows.length) fail(404, 'Produk tidak ditemukan.');
  const usage = await pool.query(
    `SELECT (SELECT count(*) FROM sales.quotation_lines l JOIN sales.quotations d ON d.id = l.document_id WHERE l.product_id = $1 AND d.organization_id = $2) AS quotations,
            (SELECT count(*) FROM sales.order_lines l JOIN sales.orders d ON d.id = l.document_id WHERE l.product_id = $1 AND d.organization_id = $2 AND d.status <> 'cancelled') AS orders,
            (SELECT COALESCE(sum(l.quantity),0) FROM sales.order_lines l JOIN sales.orders d ON d.id = l.document_id WHERE l.product_id = $1 AND d.organization_id = $2 AND d.status <> 'cancelled') AS qty_sold`,
    [id, s.organization.id]);
  return { data: { ...rows[0], usage: usage.rows[0], events: await docEvents(s.organization.id, 'product', id) } };
}

async function refInOrg(db, table, orgId, id, label) {
  if (!id) return null;
  if (!isUuid(id)) fail(422, `${label} tidak valid.`);
  const { rows } = await db.query(`SELECT 1 FROM sales.${table} WHERE id = $1 AND organization_id = $2`, [id, orgId]);
  if (!rows.length) fail(422, `${label} tidak ditemukan.`);
  return id;
}

async function productInput(db, orgId, b) {
  return {
    sku: text(b.sku, { label: 'SKU / kode', max: 60, required: true }).toUpperCase(),
    name: text(b.name, { label: 'Nama produk', max: 200, required: true }),
    product_type: oneOf(b.product_type || 'goods', ['goods', 'service'], 'Tipe produk'),
    category_id: await refInOrg(db, 'product_categories', orgId, b.category_id, 'Kategori'),
    uom_id: await refInOrg(db, 'uoms', orgId, b.uom_id, 'Satuan'),
    sale_price: decimal(b.sale_price, { label: 'Harga jual', min: 0, max: 1e13 }),
    cost_price: decimal(b.cost_price, { label: 'Harga pokok', min: 0, max: 1e13 }),
    tax_id: await refInOrg(db, 'taxes', orgId, b.tax_id, 'Pajak'),
    description: text(b.description, { label: 'Deskripsi', max: 5000 }),
  };
}

export async function createProduct(req) {
  const s = await requirePermission(req, MODULE, 'create');
  const b = await readJson(req);
  return tx(async (client) => {
    const p = await productInput(client, s.organization.id, b);
    if (fieldPolicy(s, 'sales.cost_price') !== 'visible') p.cost_price = 0;  // role may not set cost
    const exists = await client.query(`SELECT 1 FROM sales.products WHERE organization_id = $1 AND sku = $2`, [s.organization.id, p.sku]);
    if (exists.rowCount) fail(409, `SKU ${p.sku} sudah digunakan produk lain.`);
    const { rows } = await client.query(
      `INSERT INTO sales.products(organization_id, sku, name, product_type, category_id, uom_id, sale_price, cost_price, tax_id, description, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11) RETURNING id`,
      [s.organization.id, p.sku, p.name, p.product_type, p.category_id, p.uom_id, p.sale_price, p.cost_price, p.tax_id, p.description, s.user.id]);
    await logDocEvent(client, s, 'product', rows[0].id, 'created', `Produk dibuat: ${p.sku} ${p.name}`);
    await audit(client, s, { action: 'CREATE', resourceType: 'sales.product', resourceId: rows[0].id, summary: `Created product ${p.sku}`, moduleKey: MODULE });
    return { status: 201, body: { data: { id: rows[0].id } } };
  });
}

export async function updateProduct(req, url, { id }) {
  requireUuid(id, 'Produk');
  const s = await requirePermission(req, MODULE, 'update');
  const b = await readJson(req);
  return tx(async (client) => {
    const before = await client.query(`SELECT sku, name, sale_price, cost_price FROM sales.products WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [id, s.organization.id]);
    if (!before.rowCount) fail(404, 'Produk tidak ditemukan.');
    const p = await productInput(client, s.organization.id, b);
    if (fieldPolicy(s, 'sales.cost_price') !== 'visible') p.cost_price = Number(before.rows[0].cost_price);  // keep the stored cost
    const dup = await client.query(`SELECT 1 FROM sales.products WHERE organization_id = $1 AND sku = $2 AND id <> $3`, [s.organization.id, p.sku, id]);
    if (dup.rowCount) fail(409, `SKU ${p.sku} sudah digunakan produk lain.`);
    await client.query(
      `UPDATE sales.products SET sku=$3, name=$4, product_type=$5, category_id=$6, uom_id=$7, sale_price=$8, cost_price=$9, tax_id=$10, description=$11, updated_by=$12, updated_at=now()
        WHERE id = $1 AND organization_id = $2`,
      [id, s.organization.id, p.sku, p.name, p.product_type, p.category_id, p.uom_id, p.sale_price, p.cost_price, p.tax_id, p.description, s.user.id]);
    const old = before.rows[0];
    const notes = [];
    if (Number(old.sale_price) !== p.sale_price) notes.push(`harga jual ${Number(old.sale_price)} → ${p.sale_price}`);
    if (old.name !== p.name) notes.push('nama');
    if (old.sku !== p.sku) notes.push(`SKU ${old.sku} → ${p.sku}`);
    await logDocEvent(client, s, 'product', id, 'updated', `Produk diperbarui${notes.length ? ': ' + notes.join(', ') : ''}`);
    await audit(client, s, { action: 'UPDATE', resourceType: 'sales.product', resourceId: id, summary: `Updated product ${p.sku}`, moduleKey: MODULE });
    return { data: { id } };
  });
}

export async function setProductActive(req, url, { id }, active) {
  requireUuid(id, 'Produk');
  const s = await requirePermission(req, MODULE, 'delete');
  return tx(async (client) => {
    const { rows } = await client.query(`UPDATE sales.products SET active = $3, updated_by = $4, updated_at = now() WHERE id = $1 AND organization_id = $2 RETURNING sku`, [id, s.organization.id, active, s.user.id]);
    if (!rows.length) fail(404, 'Produk tidak ditemukan.');
    await logDocEvent(client, s, 'product', id, active ? 'restored' : 'archived', active ? 'Produk diaktifkan kembali' : 'Produk diarsipkan');
    await audit(client, s, { action: active ? 'RESTORE' : 'ARCHIVE', resourceType: 'sales.product', resourceId: id, summary: `${active ? 'Restored' : 'Archived'} product ${rows[0].sku}`, moduleKey: MODULE });
    return { ok: true };
  });
}

// -------------------------------------------------------- simple catalogs
const CATALOGS = {
  categories: { table: 'product_categories', label: 'Kategori', fields: (b) => ({ name: text(b.name, { label: 'Nama kategori', max: 120, required: true }) }) },
  uoms: { table: 'uoms', label: 'Satuan', fields: (b) => ({ name: text(b.name, { label: 'Nama satuan', max: 60, required: true }) }) },
  taxes: {
    table: 'taxes', label: 'Pajak',
    fields: (b) => ({ name: text(b.name, { label: 'Nama pajak', max: 80, required: true }), rate: decimal(b.rate, { label: 'Tarif (%)', min: 0, max: 100, required: true }), is_default: b.is_default === true }),
  },
  'payment-terms': {
    table: 'payment_terms', label: 'Payment term',
    fields: (b) => {
      const days = Number(b.days);
      if (!Number.isInteger(days) || days < 0 || days > 365) fail(422, 'Jumlah hari harus 0–365.');
      return { name: text(b.name, { label: 'Nama payment term', max: 80, required: true }), days };
    },
  },
};

function catalog(name) {
  const c = CATALOGS[name];
  if (!c) fail(404, 'Katalog tidak dikenal.');
  return c;
}

export async function listCatalog(req, url, { catalog: name }) {
  const c = catalog(name);
  const s = await requirePermission(req, MODULE, 'read');
  await ensureDefaults(s.organization.id);
  const all = url.searchParams.get('all') === '1';
  const order = c.table === 'payment_terms' ? 'days, name' : c.table === 'taxes' ? 'rate, name' : 'lower(name)';
  const { rows } = await pool.query(`SELECT * FROM sales.${c.table} WHERE organization_id = $1 ${all ? '' : 'AND active'} ORDER BY ${order}`, [s.organization.id]);
  return { data: rows };
}

export async function saveCatalog(req, url, { catalog: name, id }) {
  const c = catalog(name);
  const s = await requirePermission(req, MODULE, id ? 'update' : 'create');
  const b = await readJson(req);
  const values = c.fields(b);
  if (id) requireUuid(id, c.label);
  return tx(async (client) => {
    if (c.table === 'taxes' && values.is_default) await client.query(`UPDATE sales.taxes SET is_default = false WHERE organization_id = $1`, [s.organization.id]);
    const cols = Object.keys(values);
    let row;
    if (id) {
      const active = typeof b.active === 'boolean' ? b.active : true;
      const sets = cols.map((col, i) => `${col} = $${i + 3}`).join(', ');
      const r = await client.query(`UPDATE sales.${c.table} SET ${sets}, active = $${cols.length + 3} WHERE id = $1 AND organization_id = $2 RETURNING *`, [id, s.organization.id, ...cols.map((k) => values[k]), active]);
      if (!r.rowCount) fail(404, `${c.label} tidak ditemukan.`);
      row = r.rows[0];
    } else {
      const r = await client.query(
        `INSERT INTO sales.${c.table}(organization_id, ${cols.join(', ')}) VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING *`,
        [s.organization.id, ...cols.map((k) => values[k])]);
      row = r.rows[0];
    }
    await audit(client, s, { action: id ? 'UPDATE' : 'CREATE', resourceType: `sales.${c.table}`, resourceId: row.id, summary: `${id ? 'Updated' : 'Created'} ${c.label.toLowerCase()} ${row.name}`, moduleKey: MODULE });
    return { status: id ? 200 : 201, body: { data: row } };
  });
}

// ------------------------------------------------------------------ settings
export async function getSettings(req) {
  const s = await requirePermission(req, MODULE, 'read');
  return { data: await salesSettings(s.organization.id), can_edit: s.isOrgAdmin };
}

export async function putSettings(req) {
  const s = await requirePermission(req, MODULE, 'update');
  if (!s.isOrgAdmin) fail(403, 'Hanya admin organisasi yang dapat mengubah pengaturan Sales.');
  const b = await readJson(req);
  const value = {
    quotation_validity_days: Math.round(decimal(b.quotation_validity_days ?? DEFAULT_SETTINGS.quotation_validity_days, { label: 'Masa berlaku quotation', min: 1, max: 365 })),
    quotation_approval_threshold: decimal(b.quotation_approval_threshold, { label: 'Batas persetujuan', min: 0, max: 1e15 }),
    max_discount_without_approval: decimal(b.max_discount_without_approval, { label: 'Diskon maksimum tanpa persetujuan', min: 0, max: 100 }),
    default_terms: text(b.default_terms, { label: 'Syarat & ketentuan', max: 5000 }),
  };
  await saveOrgSetting(s.organization.id, 'sales', value, s.user.id);
  await audit(null, s, { action: 'UPDATE', resourceType: 'sales.settings', summary: 'Updated Sales settings', metadata: { threshold: value.quotation_approval_threshold, max_discount: value.max_discount_without_approval }, moduleKey: MODULE });
  return { data: await salesSettings(s.organization.id) };
}
