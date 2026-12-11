# ORVA modules: versions, releases and new modules

Every business module lives in `apps/module/mod-<key>/` and carries its own
version. The platform has its own version as well (`PLATFORM_VERSION` in
`apps/platform/registry.mjs`).

```
apps/module/mod-<key>/
  module.json          manifest: key, name, version, changelog, route, ...
  api/module.mjs       API (/api/<key>/*), summary(), search(), init(), contract
  migrations/          SQL files, listed in apps/platform/migrations.json
apps/web/public/assets/js/views/<key>.js   Console pages (routes(route, guard))
tests/<key>.test.mjs
```

## Versions

Versions use the `0.F.I.X` series:

| Part | Bump when | Command |
|------|-----------|---------|
| F    | new feature set / module capability | `npm run module:release -- <key> --feature "note"` |
| I    | improvement of existing features   | `npm run module:release -- <key> --improve "note"` |
| X    | bug fix                             | `npm run module:release -- <key> --fix "note"` |

`module:release` updates `module.json` (version + a dated changelog entry,
newest first). A version must always be higher than the current one. Commit
and deploy as usual. On start the platform:

1. validates every manifest (an invalid manifest stops the start-up and the
   deploy script, which runs `module.mjs check` first),
2. updates `core.modules` (name, route, version, ...),
3. records every changelog entry in `core.module_releases`,
4. logs `install` / `upgrade` / `downgrade` in `core.module_upgrades`.

`npm run module:list` shows every module and its version; the platform owner
sees the same in **Pengaturan → Registry Modul**, with the release notes and
the upgrade history per module.

## Status and disabling

The platform owner manages each module in **Registry Modul**:

| Status | Effect |
|--------|--------|
| `available` | normal |
| `beta` | usable, shown with a *Beta* label |
| `maintenance` | `/api/<key>/*` answers 503 with the message and pages show a maintenance notice; the platform owner can still open it to verify a fix. Event subscribers keep running, so other modules stay consistent. |
| `disabled` | removed from every organization's session |
| `coming_soon` | catalog entry without code |

Per organization, modules are still enabled/disabled in Settings Center.

**Withdrawing a version** marks a release as bad. If it is the running
version, the module goes into maintenance immediately. A withdrawn version
cannot be re-enabled by setting the status or by deploying the same version
again: fix it and release a newer version (or restore the release if the
withdrawal was a mistake). Code rollback to an earlier build is done with the
deploy script (it keeps database backups in `/home/ubuntu/backups`).

## Adding a module

```
npm run module:new -- <key> "<Name>" [--route /path] [--category operations] [--icon grid] [--color blue]
npm run migrate
```

The generator creates the manifest (0.1.0.0), API, foundation migration,
Console page, a test, registers the migration and the page. On the next start
the module is registered in **beta**; enable it per organization in Settings
Center, and set it to available in Registry Modul when ready.

Rules for modules:

- Own schema `<key>`; never read or write another module's tables. Use the
  other module's exported `contract` or domain events (`publish` /
  `subscribe` in `apps/platform/lib/audit.mjs`).
- Declare required modules in `requires` (start-up checks they exist).
- Optional `workspace` (e.g. `"logisource"`): pins the module to a workspace. Without it a new module starts in Corporate ERP and the owner can move it in Settings Center → Workspaces. Sessions only include modules whose workspace is active and enabled for the organization; members get modules through direct access or access groups.
- Routes must be unique and may not use platform paths (`/assets`, `/api`,
  `/admin`, `/login`, `/settings`, ...).
- Applied migrations are never edited; add a new file instead.

## Role access policies (`access` in module.json)

A module declares what the Settings Center role editor (Roles & Permissions)
can restrict beyond the read/create/update/delete/export/approve matrix. The
platform enforces it in `http.dispatch` (apps/platform/lib/access.mjs); an
organization administrator is never restricted.

```json
"access": {
  "scopes":  [{ "resource": "sales.orders", "label": "Sales order" }],
  "actions": [{ "key": "sales.orders.cancel", "label": "Batalkan sales order",
                "routes": ["POST /orders/:id/actions/cancel"] }],
  "fields":  [{ "key": "sales.cost_price", "label": "Harga pokok produk",
                "policies": ["visible", "readonly", "hidden"],
                "mask": ["cost_price"], "paths": ["/*"],
                "block": ["/export/stock"], "writes": ["PUT /products/*"] }]
}
```

- **scopes**: the module reads them with `recordScope(session, resource)`
  (`own` = only records the user owns).
- **actions**: allowed by default; a role that blocks one gets 403 on its
  routes (relative to `/api/<module>`, `:x` = one segment, trailing `*` = rest).
- **fields**: `hidden` empties the `mask` properties in JSON answers on
  `paths` and answers 403 on `block`; `readonly` and `hidden` answer 403 on
  `writes`. Where a value leaves through a contract (analytics, dashboard
  summary) or a save must keep the stored value, the module checks
  `fieldPolicy(session, key)` itself.
- The browser gets the user's restrictions in `/api/console/me`
  (`fieldAccess(key)` and `actionAllowed(key)` in shell.js).

## User guide (Panduan Pengguna)

The guide users download is `apps/web/public/assets/docs/panduan-pengguna-orva.pdf`,
built from `docs/user-guide/panduan-pengguna-orva.html`. When a module's flow or
menus change, update the HTML and rebuild:

```
NODE_PATH=<node_modules with playwright> npm run guide:build
```

The test suite fails when the PDF is older than its HTML source. Download links:
Main Dashboard, the user menu, Settings Center and the login page.
