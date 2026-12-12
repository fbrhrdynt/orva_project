// Public company pages for LogiSource Digital: /about (home page for the
// Google consent screen), /privacy and /terms. Plain server-rendered HTML.
import { sendPublic } from '../lib/public-page.mjs';

const CONTACT = 'info@logisourcedigital.web.id';
const UPDATED = '12 Desember 2026';
const nav = (active) => `<nav class="legal-nav">${[['/about', 'Tentang'], ['/privacy', 'Kebijakan Privasi'], ['/terms', 'Syarat Penggunaan']]
  .map(([h, l]) => `<a href="${h}"${h === active ? ' aria-current="page"' : ''}>${l}</a>`).join('')}<a class="btn primary sm" href="/login">Masuk</a></nav>`;
const page = (active, title, body) => ({ title, wide: true, robots: 'index', body: `${nav(active)}<article class="card legal"><div class="card-body">${body}</div></article>` });

const ABOUT = page('/about', 'LogiSource Digital', `
  <p class="legal-kicker">Digital. Reliable. Connected</p>
  <h1>LogiSource Digital</h1>
  <p class="lead">LogiSource Digital membangun aplikasi bisnis dan aplikasi produktivitas yang dapat dipakai dengan satu akun Google.</p>
  <h2>Aplikasi kami</h2>
  <ul class="legal-apps">
    <li><b><a href="https://orva.febro.id">ORVA</a></b> — platform ERP modular: CRM, penjualan, gudang, pembelian, keuangan, SDM & payroll, proyek, aset dan analitik; juga tools seperti QR, PDF, short link dan snippet.</li>
    <li><b><a href="https://cv.febro.id">Lamariva</a></b> — penyusun CV, surat lamaran dan pencatat lamaran kerja.</li>
    <li><b><a href="https://voltlab.febro.id">VoltLab</a></b> — belajar kelistrikan industri dan simulasi wiring.</li>
    <li><b><a href="https://itinerary.febro.id">Itinerary</a></b> — rencana perjalanan, grup dan anggaran per orang.</li>
    <li><b><a href="https://receipt.febro.id">Receipt Generator</a></b> — pembuat nota digital di browser.</li>
  </ul>
  <h2>Masuk dengan Google</h2>
  <p>Aplikasi kami memakai "Masuk dengan Google" hanya untuk mengenali Anda: nama, alamat email dan foto profil. Kami tidak membaca email, kontak, file atau data Google lain. Rinciannya ada di <a href="/privacy">Kebijakan Privasi</a>.</p>
  <h2>Kontak</h2>
  <p>Email: <a href="mailto:${CONTACT}">${CONTACT}</a></p>`);

const PRIVACY = page('/privacy', 'Kebijakan Privasi', `
  <h1>Kebijakan Privasi</h1>
  <p class="muted">Berlaku untuk ORVA, Lamariva, VoltLab, Itinerary dan Receipt Generator yang dikelola LogiSource Digital. Terakhir diperbarui ${UPDATED}.</p>
  <h2>1. Data yang kami terima dari Google</h2>
  <p>Saat Anda memilih "Masuk dengan Google", Google membagikan kepada kami: <b>nama</b>, <b>alamat email</b> (beserta status verifikasinya), <b>foto profil</b> dan <b>ID akun Google</b>. Kami hanya meminta cakupan <code>openid</code>, <code>email</code> dan <code>profile</code>. Kami tidak meminta akses ke Gmail, Drive, Kontak, Kalender atau layanan Google lain.</p>
  <h2>2. Untuk apa data dipakai</h2>
  <ul><li>Membuat dan mengenali akun Anda, serta menghubungkannya dengan akun yang sudah ada dengan email yang sama.</li>
  <li>Menampilkan nama Anda di aplikasi dan mengirim email penting tentang akun (mis. persetujuan demo, perubahan layanan).</li>
  <li>Keamanan dan statistik pemakaian: waktu masuk, perangkat (browser, sistem operasi), alamat IP, untuk mendeteksi penyalahgunaan dan memahami pemakaian layanan.</li></ul>
  <h2>3. Yang tidak kami lakukan</h2>
  <ul><li>Kami tidak menjual atau menyewakan data Anda.</li><li>Kami tidak memakai data dari Google untuk iklan.</li>
  <li>Kami tidak membagikan data kepada pihak ketiga, kecuali penyedia infrastruktur yang menjalankan layanan kami (server dan email) atau bila diwajibkan hukum.</li></ul>
  <p>Penggunaan data dari Google API mematuhi <a href="https://developers.google.com/terms/api-services-user-data-policy" rel="noopener">Google API Services User Data Policy</a>, termasuk ketentuan Limited Use.</p>
  <h2>4. Penyimpanan dan keamanan</h2>
  <p>Data disimpan di server kami di Indonesia, dikirim melalui HTTPS, dan hanya dapat diakses oleh pengelola layanan. Kata sandi (bila ada) disimpan dalam bentuk hash.</p>
  <h2>5. Isi yang Anda buat</h2>
  <p>Data yang Anda masukkan ke aplikasi (mis. CV, rencana perjalanan, nota, data bisnis) tetap milik Anda dan hanya dipakai untuk menjalankan fitur yang Anda gunakan.</p>
  <h2>6. Hak Anda</h2>
  <p>Anda dapat meminta salinan, perbaikan atau penghapusan akun dan data Anda dengan mengirim email ke <a href="mailto:${CONTACT}">${CONTACT}</a>. Anda juga dapat mencabut akses aplikasi kami di <a href="https://myaccount.google.com/permissions" rel="noopener">pengaturan akun Google</a>.</p>
  <h2>7. Perubahan</h2>
  <p>Bila kebijakan ini berubah, tanggal di atas diperbarui dan perubahan penting diberitahukan lewat email atau di aplikasi.</p>`);

const TERMS = page('/terms', 'Syarat Penggunaan', `
  <h1>Syarat Penggunaan</h1>
  <p class="muted">Berlaku untuk layanan LogiSource Digital. Terakhir diperbarui ${UPDATED}.</p>
  <h2>1. Akun</h2><p>Anda bertanggung jawab atas aktivitas di akun Anda. Gunakan akun Google atau email yang Anda miliki sendiri.</p>
  <h2>2. Penggunaan yang wajar</h2><p>Dilarang memakai layanan untuk kegiatan melanggar hukum, menyebarkan malware, spam, penipuan, memalsukan dokumen, atau mengganggu layanan dan pengguna lain. Short link, snippet dan dokumen publik tidak boleh berisi konten yang melanggar hukum.</p>
  <h2>3. Demo dan akses</h2><p>Akses demo ERP diberikan atas persetujuan kami, untuk jangka waktu tertentu, dan dapat diakhiri kapan saja. Data contoh di lingkungan demo dapat direset.</p>
  <h2>4. Isi milik Anda</h2><p>Data yang Anda masukkan tetap milik Anda. Anda memberi kami izin terbatas untuk menyimpan dan memprosesnya agar layanan dapat berjalan.</p>
  <h2>5. Ketersediaan</h2><p>Kami berusaha menjaga layanan tetap tersedia dan aman, namun layanan disediakan "sebagaimana adanya". Kami dapat mengubah, menghentikan sementara atau mengakhiri fitur dengan pemberitahuan yang wajar.</p>
  <h2>6. Penghentian</h2><p>Kami dapat menangguhkan akun yang melanggar syarat ini. Anda dapat berhenti memakai layanan dan meminta penghapusan akun kapan saja.</p>
  <h2>7. Kontak</h2><p><a href="mailto:${CONTACT}">${CONTACT}</a></p>`);

const PAGES = { '/about': ABOUT, '/privacy': PRIVACY, '/terms': TERMS };
export function handleLegalPage(req, res, pathname) {
  const p = PAGES[pathname.replace(/\/$/, '') || '/'];
  if (!p) return false;
  sendPublic(res, 200, p, { 'Cache-Control': 'public, max-age=600' });
  return true;
}
