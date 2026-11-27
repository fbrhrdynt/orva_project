#!/usr/bin/env node
// Syntax-check every server module and browser script (no execution).
import { readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full);
    else if (/\.(mjs|js)$/.test(name)) files.push(full);
  }
})(path.join(root, 'apps'));
files.push(...['scripts', 'tests'].flatMap((d) => readdirSync(path.join(root, d)).filter((f) => f.endsWith('.mjs')).map((f) => path.join(root, d, f))));

let failed = 0;
for (const f of files) {
  try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); } catch (e) { failed++; console.error(`✗ ${path.relative(root, f)}\n${e.stderr}`); }
}
console.log(`${files.length - failed}/${files.length} files OK`);
process.exitCode = failed ? 1 : 0;
