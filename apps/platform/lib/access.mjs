// Declarative access policies from module manifests ("access" block):
//
//   "access": {
//     "scopes":  [{ "resource": "crm.leads", "label": "Leads" }],
//     "actions": [{ "key": "sales.orders.cancel", "label": "Batalkan sales order", "hint": "…",
//                   "routes": ["POST /orders/:id/actions/cancel"] }],
//     "fields":  [{ "key": "sales.cost_price", "label": "Harga pokok produk", "hint": "…",
//                   "policies": ["visible", "readonly", "hidden"],
//                   "mask": ["cost_price"], "paths": ["/products*"],
//                   "block": ["/export/stock"], "writes": ["PUT /payroll/*"] }]
//   }
//
// Route patterns are relative to /api/<module>; ":x" matches one segment and a
// trailing "*" matches the rest. A role grants every action by default; an
// action guard set to "not allowed" answers 403 on its routes. A field policy:
//   visible   no change
//   readonly  `writes` routes answer 403 (the module keeps the stored value)
//   hidden    `block` and `writes` routes answer 403 and the `mask` properties
//             are emptied (null) in JSON answers on `paths`
// Organization administrators are never restricted. The modules themselves
// only call fieldPolicy() where a value leaves through a contract (analytics,
// dashboard summary) or must be preserved on save.
import { setPolicyHook, fail } from './http.mjs';
import { getSession } from './session.mjs';

export const FIELD_POLICIES = ['visible', 'readonly', 'hidden'];
const KEY_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/;
const ROUTE_RE = /^(GET|POST|PUT|PATCH|DELETE) \/[a-z0-9_:/*.-]*$/;
const PATH_RE = /^\/[a-z0-9_:/*.-]*$/;

/** Validation errors of a manifest's access block (used by registry.validateManifest). */
export function validateAccess(m) {
  const a = m.access; const errs = [];
  if (a === undefined) return errs;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return ['access harus objek'];
  const own = (k) => typeof k === 'string' && k.startsWith(`${m.key}.`) && KEY_RE.test(k);
  for (const [i, s] of (a.scopes || []).entries()) if (!own(s.resource) || !s.label) errs.push(`access.scopes[${i}] butuh resource "${m.key}.x" dan label`);
  for (const [i, x] of (a.actions || []).entries()) {
    if (!own(x.key) || !x.label) errs.push(`access.actions[${i}] butuh key "${m.key}.x.y" dan label`);
    if (!Array.isArray(x.routes) || !x.routes.length || x.routes.some((r) => !ROUTE_RE.test(r))) errs.push(`access.actions[${i}].routes harus "METHOD /path"`);
  }
  for (const [i, f] of (a.fields || []).entries()) {
    if (!own(f.key) || !f.label) errs.push(`access.fields[${i}] butuh key "${m.key}.x" dan label`);
    if (f.policies && (!Array.isArray(f.policies) || f.policies.some((p) => !FIELD_POLICIES.includes(p)))) errs.push(`access.fields[${i}].policies hanya ${FIELD_POLICIES.join('/')}`);
    for (const k of ['paths', 'block']) if (f[k] && (!Array.isArray(f[k]) || f[k].some((p) => !PATH_RE.test(p)))) errs.push(`access.fields[${i}].${k} harus daftar path`);
    if (f.writes && (!Array.isArray(f.writes) || f.writes.some((r) => !ROUTE_RE.test(r)))) errs.push(`access.fields[${i}].writes harus "METHOD /path"`);
    if (f.mask && (!Array.isArray(f.mask) || f.mask.some((p) => !/^[a-z_][a-z0-9_]*$/.test(p)))) errs.push(`access.fields[${i}].mask harus daftar nama properti`);
  }
  return errs;
}

function compile(pattern) {
  const star = pattern.endsWith('*');
  const body = (star ? pattern.slice(0, -1) : pattern).split('/').map((seg) => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('/');
  return new RegExp(`^${body}${star ? '.*' : '/?'}$`);
}
const route = (base, r) => { const [method, p] = r.split(' '); return { method, re: compile(base + p) }; };
const hits = (rules, method, path) => rules.some((r) => (!r.method || r.method === method) && r.re.test(path));

const rules = { actions: [], fields: [] };
let catalog = [];

/** Register every module's access block and install the request hook. */
export function registerAccess(manifests) {
  rules.actions = []; rules.fields = [];
  catalog = manifests.map((m) => {
    const base = `/api/${m.key}`; const a = m.access || {};
    for (const x of a.actions || []) rules.actions.push({ key: x.key, routes: x.routes.map((r) => route(base, r)) });
    for (const f of a.fields || []) {
      rules.fields.push({
        key: f.key, mask: new Set(f.mask || []),
        paths: (f.paths || []).map((p) => ({ re: compile(base + p) })),
        block: (f.block || []).map((p) => ({ re: compile(base + p) })),
        writes: (f.writes || []).map((r) => route(base, r)),
      });
    }
    return {
      module_key: m.key, name: m.name, icon: m.icon, color: m.color, order: m.order ?? 100,
      scopes: (a.scopes || []).map(({ resource, label, hint }) => ({ resource, label, hint: hint || '' })),
      actions: (a.actions || []).map(({ key, label, hint }) => ({ key, label, hint: hint || '' })),
      fields: (a.fields || []).map(({ key, label, hint, policies }) => ({ key, label, hint: hint || '', policies: policies || FIELD_POLICIES })),
    };
  }).sort((x, y) => x.order - y.order);
  setPolicyHook(enforce, maskValue);
}

export const accessCatalog = () => catalog;

/** A role's policy for a declared field ('visible' when none or for admins). */
export function fieldPolicy(session, key) {
  if (!session || session.isOrgAdmin) return 'visible';
  return session.fieldPolicies?.get(key) || 'visible';
}
export const actionAllowed = (session, key) => !session || session.isOrgAdmin || !session.deniedActions?.has(key);

/** Request hook run by http.dispatch before a module handler: may throw 403, returns properties to mask. */
async function enforce(req, pathname) {
  const s = await getSession(req);
  if (!s || s.isOrgAdmin || (!s.deniedActions?.size && !s.fieldPolicies?.size)) return null;
  const method = req.method;
  for (const a of rules.actions) {
    if (s.deniedActions.has(a.key) && hits(a.routes, method, pathname)) fail(403, 'Aksi ini dibatasi untuk role Anda. Hubungi administrator.');
  }
  let mask = null;
  for (const f of rules.fields) {
    const p = s.fieldPolicies.get(f.key);
    if (!p || p === 'visible') continue;
    if (method !== 'GET' && hits(f.writes, method, pathname)) fail(403, 'Role Anda hanya dapat melihat data ini, tidak dapat mengubahnya.');
    if (p !== 'hidden') continue;
    if (hits(f.block, method, pathname)) fail(403, 'Data ini disembunyikan untuk role Anda.');
    if (method === 'GET' && hits(f.paths, method, pathname)) { mask ||= new Set(); for (const k of f.mask) mask.add(k); }
  }
  return mask;
}

/** Empty the masked properties anywhere in a JSON answer. */
export function maskValue(value, props) {
  if (Array.isArray(value)) { for (const v of value) maskValue(v, props); return value; }
  if (value && typeof value === 'object') {
    for (const k of Object.keys(value)) {
      if (props.has(k)) value[k] = null; else maskValue(value[k], props);
    }
  }
  return value;
}
