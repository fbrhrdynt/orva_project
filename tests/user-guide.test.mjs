// User guide: the PDF built from docs/user-guide is served as a download,
// without login (the Console links it in the Corporate ERP workspace; not on the login page).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { startServer, closePool } from './helpers.mjs';

let server;
before(async () => { server = await startServer(); });
after(async () => { server?.stop(); await closePool(); });

test('user guide: PDF served and linked', async () => {
  const pdf = statSync(new URL('../apps/web/public/assets/docs/panduan-pengguna-orva.pdf', import.meta.url));
  const src = statSync(new URL('../docs/user-guide/panduan-pengguna-orva.html', import.meta.url));
  assert.ok(pdf.mtimeMs >= src.mtimeMs - 1000, 'PDF is older than its HTML source: run npm run guide:build');
  const r = await fetch(`${server.base}/assets/docs/panduan-pengguna-orva.pdf`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/pdf');
  const body = Buffer.from(await r.arrayBuffer());
  assert.equal(body.subarray(0, 5).toString(), '%PDF-');
  assert.ok(body.length > 50000);
  const login = await (await fetch(`${server.base}/login`)).text();
  assert.doesNotMatch(login, /panduan-pengguna-orva\.pdf/);
});
