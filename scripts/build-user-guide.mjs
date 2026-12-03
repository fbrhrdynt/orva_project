// Build the downloadable user guide PDF from docs/user-guide/panduan-pengguna-orva.html.
//   npm run guide:build
// Needs Playwright with Chromium (not a runtime dependency of ORVA): set NODE_PATH
// to a node_modules that has `playwright`, or install it globally. The PDF is
// committed and served at /assets/docs/panduan-pengguna-orva.pdf.
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { statSync } from 'node:fs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'docs/user-guide/panduan-pengguna-orva.html');
const target = path.join(root, 'apps/web/public/assets/docs/panduan-pengguna-orva.pdf');
const require = createRequire(path.join(process.env.NODE_PATH || root, 'x.js'));
let chromium;
try { ({ chromium } = require('playwright')); } catch { console.error('✗ Playwright tidak ditemukan. Jalankan dengan NODE_PATH=<folder node_modules yang berisi playwright>.'); process.exit(1); }

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.goto(pathToFileURL(source).href, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  const footer = `<div style="width:100%;font:8pt Arial,sans-serif;color:#5b6b80;padding:0 18mm;display:flex;justify-content:space-between"><span>Panduan Pengguna ORVA</span><span>Halaman <span class="pageNumber"></span> dari <span class="totalPages"></span></span></div>`;
  await page.pdf({ path: target, format: 'A4', printBackground: true, preferCSSPageSize: true, displayHeaderFooter: true, headerTemplate: '<div></div>', footerTemplate: footer,
    tagged: true, outline: true });
  console.log(`✓ ${path.relative(root, target)} (${Math.round(statSync(target).size / 1024)} KB)`);
} finally { await browser.close(); }
