// Code-side module registry. Modules are discovered from their manifests
// (apps/module/mod-<key>/module.json, see registry.mjs); the database registry
// (core.modules) decides which modules exist for whom and in which status.
//
// A module's entry file (manifest "entry", default api/module.mjs) exports:
//   key                       module_key, equal to the manifest key
//   handleApi(req,res,path)   returns true when it handled the request
//   summary(session)          dashboard KPIs for the Console (optional)
//   search(session, q)        global search results (optional)
//   init()                    register event subscribers (optional)
//   handlePublic(req,res,path,url) signed-out GET pages outside /api (optional)
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadManifests } from './registry.mjs';
import { registerAccess } from './lib/access.mjs';

export const manifests = loadManifests();
registerAccess(manifests);

export const implementedModules = [];
for (const m of manifests) {
  const mod = await import(pathToFileURL(path.join(m.dir, m.entry)).href);
  if (mod.key !== m.key) throw new Error(`${m.key}: ${m.entry} mengekspor key "${mod.key}", harus "${m.key}"`);
  if (typeof mod.handleApi !== 'function') throw new Error(`${m.key}: ${m.entry} wajib mengekspor handleApi()`);
  implementedModules.push(Object.assign(Object.create(null), mod, { manifest: m }));
}

export function initModules() {
  for (const m of implementedModules) m.init?.();
}

export const moduleByKey = (key) => implementedModules.find((m) => m.key === key);
