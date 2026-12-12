// ORVA sign-in page.
const form = document.getElementById('form');
const button = document.getElementById('submit');
const error = document.getElementById('error');
const pw = document.getElementById('password');

document.getElementById('toggle').addEventListener('click', (e) => {
  const show = pw.type === 'password';
  pw.type = show ? 'text' : 'password';
  e.currentTarget.textContent = show ? 'Sembunyikan' : 'Lihat';
});

function nextUrl() {
  const next = new URLSearchParams(location.search).get('next') || '/';
  // Only same-site relative paths; never redirect to another origin.
  return /^\/(?!\/)[^\s]*$/.test(next) && !next.startsWith('/login') ? next : '/';
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  error.classList.add('hidden');
  if (!form.email.value.trim() || !pw.value) {
    error.textContent = 'Email dan password wajib diisi.';
    error.classList.remove('hidden');
    return;
  }
  button.disabled = true;
  button.textContent = 'Memproses…';
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: form.email.value.trim(), password: pw.value }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Tidak dapat masuk.');
    location.replace(nextUrl());
  } catch (err) {
    error.textContent = err.message;
    error.classList.remove('hidden');
    pw.select();
  } finally {
    button.disabled = false;
    button.textContent = 'Masuk';
  }
});
form.email.focus();

// Google sign-in (shown when configured) and its error messages.
const GOOGLE_ERRORS = {
  google: 'Login Google tidak berhasil. Coba lagi.',
  google_closed: 'Pendaftaran dengan Google belum dibuka.',
  google_disabled: 'Login Google belum diaktifkan.',
  google_disabled_account: 'Akun ini dinonaktifkan. Hubungi administrator.',
};
const errParam = new URLSearchParams(location.search).get('error');
if (GOOGLE_ERRORS[errParam]) { error.textContent = GOOGLE_ERRORS[errParam]; error.classList.remove('hidden'); }
fetch('/api/auth/google/status', { cache: 'no-store' }).then((r) => r.json()).then((s) => {
  if (!s.enabled) return;
  const g = document.getElementById('google');
  g.href = `/api/auth/google/start?next=${encodeURIComponent(nextUrl())}`;
  g.classList.remove('hidden'); document.getElementById('google-sep').classList.remove('hidden');
}).catch(() => {});
