// Code-side module registry. The database registry (core.modules) decides
// which modules exist and who may use them; this file wires the modules that
// are implemented in this service.
//
// A module exports:
//   key                       module_key in core.modules
//   handleApi(req,res,path)   returns true when it handled the request
//   summary(session)          dashboard KPIs for the Console (optional)
//   search(session, q)        global search results (optional)
//   init()                    register event subscribers (optional)
import * as crm from '../module/mod-crm/api/module.mjs';
import * as sales from '../module/mod-sales/api/module.mjs';
import * as inventory from '../module/mod-inventory/api/module.mjs';
import * as procurement from '../module/mod-procurement/api/module.mjs';
import * as finance from '../module/mod-finance/api/module.mjs';
import * as hr from '../module/mod-hr/api/module.mjs';
import * as projects from '../module/mod-projects/api/module.mjs';
import * as assets from '../module/mod-assets/api/module.mjs';

export const implementedModules = [crm, sales, inventory, procurement, finance, hr, projects, assets];

export function initModules() {
  for (const m of implementedModules) m.init?.();
}

export const moduleByKey = (key) => implementedModules.find((m) => m.key === key);
