// Public verification page: hash a PDF in the browser and compare it with the
// registered SHA-256 (the file is never uploaded; only the hash is sent to
// count the check).
const card = document.querySelector('[data-doc]');
const drop = document.querySelector('[data-drop]');
const out = document.querySelector('[data-result]');
if (card && drop) {
  const expected = card.dataset.hash;
  const check = async (file) => {
    if (!file) return;
    out.textContent = 'Memeriksa…'; out.style.color = '';
    const buf = await file.arrayBuffer();
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const ok = hash === expected;
    out.textContent = ok ? `✓ ${file.name} cocok dengan dokumen terdaftar.` : `✗ ${file.name} tidak cocok. File ini berbeda dari dokumen yang diterbitkan (mungkin diubah, atau file lain).`;
    out.style.color = ok ? '#217a4f' : '#c4322f';
    fetch(`/api/verification/public/${card.dataset.doc}/check`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sha256: hash }) }).catch(() => {});
  };
  drop.querySelector('[data-file]').addEventListener('change', (e) => check(e.target.files[0]));
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); check(e.dataTransfer.files[0]); });
}
