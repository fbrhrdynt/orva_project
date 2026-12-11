// Public snippet page: copy button.
const btn = document.querySelector('[data-copy]');
const code = document.querySelector('[data-code]');
btn?.addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(code.textContent); btn.textContent = 'Disalin ✓'; } catch { btn.textContent = 'Salin manual'; }
  setTimeout(() => { btn.textContent = 'Salin'; }, 2000);
});
