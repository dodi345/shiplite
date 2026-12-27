import type { ReactNode } from "react";
import { Link } from "react-router";
import { useSession } from "../../session";
import { CopyButton } from "../../ui/copy";

// The usage guide. Names of pages and buttons are the ones on screen: change them here too when a label changes.

export type Topic = { id: string; title: string; text: string; body: ReactNode };

const Command = ({ children }: { children: string }) => (
  <div className="command">
    <code>{children}</code>
    <CopyButton what="Perintah" value={children} />
  </div>
);

/** A page about the server. For a member it is only a name; `shared` = there is no such page with one space. */
function ManagerLink({
  to,
  shared = false,
  children,
}: {
  to: string;
  shared?: boolean;
  children: ReactNode;
}) {
  const { session } = useSession();
  const opens = session.role === "manager" && (session.shared || !shared);
  return opens ? <Link to={to}>{children}</Link> : children;
}

export const TOPICS: Topic[] = [
  {
    id: "start",
    title: "Mulai dari sini",
    text: "Cara kerja Shiplite dan akun yang perlu dihubungkan.",
    body: (
      <>
        <h2>Cara kerjanya</h2>
        <p>
          Kode aplikasi berada di GitHub. Setiap kali Anda melakukan push ke branch utama, GitHub
          membangun aplikasinya, lalu mengirim hasilnya ke server ini. Server tidak pernah
          menjalankan build, jadi server kecil pun cukup.
        </p>
        <h2>Akun yang dapat dihubungkan</h2>
        <p>
          Semuanya opsional, memakai akun Anda sendiri, dan diatur di{" "}
          <Link to="/connections">Sambungan</Link>.
        </p>
        <ul>
          <li>
            <Link to="/connections/github">GitHub</Link>: aplikasi disiapkan dari panel, tanpa
            menyalin apa pun. Hubungkan ini lebih dahulu.
          </li>
          <li>
            <Link to="/connections/cloudflare">Cloudflare DNS</Link>: catatan DNS domain aplikasi
            dibuat otomatis. Tanpa ini, catatannya Anda buat sendiri.
          </li>
          <li>
            <Link to="/connections/storage">Penyimpanan cadangan</Link>: data aplikasi disalin ke
            luar server setiap hari.
          </li>
          <li>
            <Link to="/connections/notifications">Notifikasi</Link>: peringatan dikirim ke Telegram
            atau Discord.
          </li>
        </ul>
        <h2>Kode 2FA</h2>
        <p>
          Tindakan berisiko meminta kode dari aplikasi autentikator, walaupun Anda sudah masuk. Ini
          melindungi server jika perangkat Anda tertinggal dalam keadaan masuk.
        </p>
      </>
    ),
  },
  {
    id: "add-app",
    title: "Menambahkan aplikasi",
    text: "Dari repositori GitHub sampai aplikasinya dapat dibuka.",
    body: (
      <>
        <h2>Dari GitHub</h2>
        <ol className="numbered">
          <li>
            Hubungkan <Link to="/connections/github">GitHub</Link>, lalu pilih repositori yang boleh
            digunakan. Cukup sekali.
          </li>
          <li>
            Buka <Link to="/apps/new">Tambah aplikasi</Link>, lalu pilih repositorinya. Shiplite
            mengenali bahasa dan framework-nya.
          </li>
          <li>
            Periksa nama, domain, dan <strong>Pengaturan lanjutan</strong>, lalu pilih{" "}
            <strong>Buat aplikasi</strong>.
          </li>
          <li>Isi variabel yang dibutuhkan aplikasi, jika ada.</li>
          <li>
            Pilih <strong>Buat pull request</strong>. Isinya <code>deploy.json</code> dan{" "}
            <code>.github/workflows/deploy.yml</code>; berkas lain tidak diubah.
          </li>
          <li>
            Gabungkan (<em>merge</em>) pull request itu di GitHub. Panel menampilkan kemajuannya
            sampai aplikasi berjalan.
          </li>
        </ol>
        <p>Setelah itu, setiap push ke branch utama memasang versi baru secara otomatis.</p>
        <p>
          Jika repositori berisi beberapa aplikasi, misalnya frontend dan backend, baca{" "}
          <Link to="/guide/several-apps">Frontend dan backend dalam satu repositori</Link>.
        </p>
        <h2>Tanpa menghubungkan GitHub</h2>
        <p>
          Di halaman yang sama, pilih <strong>Isi manual</strong>. Panel menampilkan secret dan dua
          berkas yang perlu Anda salin sendiri ke repositori.
        </p>
        <h2>Bahasa yang didukung</h2>
        <p>
          Node, PHP, Python, Go, Rust, Bun, dan situs statis dikenali otomatis. Untuk bahasa lain,
          pilih <strong>Program lain</strong>, lalu isi perintah build dan perintah menjalankannya.
          Hasil build harus dapat langsung dijalankan di Linux x86_64. Image Docker tidak didukung.
        </p>
        <p>
          Versi PHP, dan folder yang ditulis aplikasi dalam bahasa apa pun, dijelaskan di{" "}
          <Link to="/guide/php">PHP dan folder data</Link>.
        </p>
        <h2>Port</h2>
        <p>
          Aplikasi harus menerima koneksi di <code>127.0.0.1</code>, pada port dari variabel{" "}
          <code>PORT</code> yang diisi otomatis oleh Shiplite.
        </p>
      </>
    ),
  },
  {
    id: "several-apps",
    title: "Frontend dan backend dalam satu repositori",
    text: "Beberapa folder aplikasi, satu domain, dan satu pull request.",
    body: (
      <>
        <p>
          Setiap folder menjadi aplikasi sendiri, dengan variabel, log, database, dan deployment
          masing-masing. Bahasanya boleh berbeda, misalnya Next.js dengan Laravel, atau React dengan
          FastAPI.
        </p>
        <h2>Menambahkannya</h2>
        <ol className="numbered">
          <li>
            Pilih repositorinya di <Link to="/apps/new">Tambah aplikasi</Link>, lalu centang
            aplikasi yang ingin dijalankan. Folder yang hanya berisi pustaka tidak perlu dicentang.
          </li>
          <li>Pilih satu domain untuk semuanya, atau domain sendiri-sendiri.</li>
          <li>
            Siapkan aplikasinya satu per satu. Berkas untuk semuanya masuk ke satu pull request.
          </li>
          <li>Gabungkan pull request itu di GitHub setelah aplikasi terakhir disiapkan.</li>
        </ol>
        <p>
          Berkasnya adalah <code>.shiplite/nama-aplikasi.json</code> dan{" "}
          <code>.github/workflows/deploy-nama-aplikasi.yml</code>. Push yang hanya mengubah frontend
          tidak men-deploy backend, dan sebaliknya.
        </p>
        <h2>Satu domain</h2>
        <p>
          Backend menjawab bagian tertentu, misalnya <code>/api</code>, dan frontend menjawab
          selebihnya. Alamat diteruskan utuh, jadi rute di backend juga harus diawali{" "}
          <code>/api</code>. Bagiannya diubah melalui <code>paths</code> di berkas deployment.
        </p>
        <p>
          Pembagian ini bukan pembatas akses. Backend tetap harus memeriksa sendiri siapa yang boleh
          memanggilnya.
        </p>
        <h2>Domain sendiri-sendiri</h2>
        <p>
          Peramban hanya mengizinkan frontend memanggil domain lain jika backend menyetujuinya
          (CORS). Atur di kode backend. Contoh untuk Laravel, di <code>config/cors.php</code>:
        </p>
        <pre className="log-wrap">{`'paths' => ['api/*', 'sanctum/csrf-cookie'],
'allowed_origins' => ['https://toko.example.com'],
'supports_credentials' => true,`}</pre>
        <p>Contoh untuk Express:</p>
        <pre className="log-wrap">{`app.use(cors({ origin: "https://toko.example.com", credentials: true }));`}</pre>
        <h2>Alamat backend untuk frontend</h2>
        <p>
          Kode yang berjalan di peramban memakai alamat publik, misalnya{" "}
          <code>NEXT_PUBLIC_API_URL</code> atau <code>VITE_API_URL</code>. Isi di{" "}
          <strong>Nilai saat build</strong>; nilainya tersimpan terbuka di repositori. Kode yang
          berjalan di server dapat memanggil backend langsung di{" "}
          <code>http://127.0.0.1:port-backend</code> melalui variabel biasa.
        </p>
        <h2>Yang perlu diketahui</h2>
        <ul>
          <li>
            Frontend dan backend tidak terbit pada saat yang sama. Saat mengubah bentuk data, buat
            backend menerima bentuk lama dan baru untuk sementara.
          </li>
          <li>
            Jika build frontend memanggil API, build itu gagal selama backend belum berjalan.
            Jalankan ulang build-nya di tab Actions setelah backend hidup.
          </li>
          <li>Pengembalian versi hanya berlaku untuk satu aplikasi.</li>
          <li>
            Setiap aplikasi memakai RAM sendiri, kecuali situs statis seperti hasil build Vite.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: "php",
    title: "PHP dan folder data",
    text: "Memilih versi PHP, arti peringatannya, dan folder yang ditulis aplikasi.",
    body: (
      <>
        <h2>Proyek yang didukung</h2>
        <p>
          Proyek PHP apa pun, dengan atau tanpa framework. Yang belum didukung: WordPress, serta PHP
          8.2 dan yang lebih lama. Kirim surat lewat SMTP, karena fungsi <code>mail()</code> tidak
          berfungsi.
        </p>
        <h2>Versi PHP</h2>
        <p>
          Shiplite mengusulkan versi terbaru yang cocok dengan <code>composer.json</code>,{" "}
          <code>composer.lock</code>, dan versi Laravel. Tanpa <code>composer.lock</code>, versi
          pustaka dapat berubah pada setiap build dan kecocokannya tidak dapat diperiksa, jadi versi
          kedua terbaru yang diusulkan.
        </p>
        <p>
          Versinya dapat diganti pada isian <strong>Versi</strong> di{" "}
          <strong>Pengaturan lanjutan</strong>. Versi yang belum ada di server dipasang lebih dahulu
          oleh pengelola di halaman <ManagerLink to="/runtimes">Runtime</ManagerLink>.
        </p>
        <h2>Mode pengembangan harus mati</h2>
        <p>
          Pustaka untuk pengembangan tidak dipasang di server, jadi aplikasi dalam mode pengembangan
          dapat gagal atau menampilkan rincian galat. Isi{" "}
          <Link to="/guide/variables">variabel</Link> <code>DEBUG=false</code> pada CakePHP, atau{" "}
          <code>CI_ENV=production</code> pada CodeIgniter 3. Pada Yii 2, ubah dua baris di{" "}
          <code>web/index.php</code> sesuai peringatannya.
        </p>
        <p>
          Jika aplikasi sudah memiliki data, isi <code>APP_KEY</code> (Laravel) atau{" "}
          <code>SECURITY_SALT</code> (CakePHP) dengan nilai yang dipakai sekarang.
        </p>
        <p>
          Galat ada di tab <strong>Log</strong> atau, pada sebagian framework, di folder data:
          Laravel di <code>storage/logs</code> (kecuali <code>LOG_CHANNEL=stderr</code>), CakePHP di{" "}
          <code>logs</code>, CodeIgniter 4 di <code>writable/logs</code>, dan Yii 2 di{" "}
          <code>runtime/logs</code>.
        </p>
        <h2>Arti peringatan</h2>
        <p>
          Yang berjudul <strong>Perlu Anda perhatikan</strong> sebaiknya diselesaikan sebelum
          deployment:
        </p>
        <ul>
          <li>
            <strong>Tidak ada versi PHP di server yang memenuhi …</strong> Perbarui pustakanya
            dengan <code>composer update</code>, atau tingkatkan versi Laravel.
          </li>
          <li>
            <strong>Kode memanggil fungsi yang sudah dihapus dari PHP.</strong> Ganti fungsinya
            dengan yang disebut di peringatan.
          </li>
          <li>
            <strong>Folder … ditutup dengan .htaccess.</strong> Selain kode PHP, isinya terbuka di
            sini. Pindahkan ke luar folder publik, yaitu folder yang berisi <code>index.php</code>.
          </li>
          <li>
            <strong>Berkas … dapat dibuka dari internet.</strong> Hapus yang bersifat pribadi dari
            repositori.
          </li>
        </ul>
        <p>Selebihnya adalah saran, misalnya:</p>
        <ul>
          <li>
            <strong>Memerlukan ekstensi PHP yang tidak tersedia.</strong> Bagian aplikasi yang
            memakainya tidak akan berjalan.
          </li>
          <li>
            <strong>.htaccess berisi aturan yang tidak dibaca di server.</strong> Pindahkan yang
            masih diperlukan ke kode aplikasi.
          </li>
        </ul>
        <h2>Folder yang ditulis aplikasi</h2>
        <p>
          Aplikasi tidak dapat mengubah kodenya di server, dan kode itu diganti pada setiap
          deployment. Karena itu, folder untuk unggahan atau basis data SQLite perlu didaftarkan
          pada isian <strong>Folder data yang tetap ada setelah deployment</strong>. Peringatan
          menyebutnya folder bersama.
        </p>
        <p>
          Di repositori, folder itu harus kosong; <code>.gitkeep</code> boleh ada. Jika folder itu{" "}
          <strong>berisi berkas dari repositori</strong>, hapus atau pindahkan berkasnya lebih
          dahulu.
        </p>
        <h2>Folder data yang dapat dibuka pengunjung</h2>
        <p>Pada aplikasi PHP, ini bergantung pada letak folder publiknya:</p>
        <ul>
          <li>
            <strong>Proyek dengan folder publik sendiri</strong> (<code>public</code>,{" "}
            <code>web</code>, atau <code>webroot</code>): folder data di dalamnya dapat dibuka
            pengunjung, kecuali namanya menunjukkan data pribadi, misalnya <code>backup</code> atau{" "}
            <code>private</code>.
          </li>
          <li>
            <strong>Proyek yang folder publiknya adalah folder utama</strong>, atau folder lain
            seperti <code>htdocs</code>: folder data tertutup, kecuali namanya menunjukkan isi untuk
            pengunjung, misalnya <code>uploads</code> atau <code>foto</code>. Contohnya,{" "}
            <code>data</code> dijawab 404.
          </li>
        </ul>
        <p>
          Jika <code>index.php</code> berada di folder utama, berkas lain yang dikirim ke server
          juga dapat dibuka pengunjung, misalnya <code>.txt</code> dan <code>.csv</code>. Kode PHP,
          berkas tersembunyi, basis data SQLite, dan berkas <code>.sql</code> tidak disajikan.
          Memindahkan <code>index.php</code> dan berkas untuk pengunjung ke folder{" "}
          <code>public</code> menutup semuanya.
        </p>
        <p>
          Folder yang ditautkan dari folder publik dinilai dari nama aslinya. Log deployment di
          GitHub menyebut hasilnya. Jika gambar tidak tampil karena foldernya ditutup, ganti
          namanya, lalu pindahkan isinya.
        </p>
        <p>
          Berkas PHP di folder data tidak pernah dijalankan lewat alamatnya. Basis data SQLite yang
          namanya berakhiran <code>.sqlite</code> atau <code>.db</code> tidak pernah dikirim ke
          pengunjung, tetapi tetap simpan di luar folder publik.
        </p>
      </>
    ),
  },
  {
    id: "variables",
    title: "Variabel dan kata sandi",
    text: "Mengisi nilai .env tanpa menyimpannya di GitHub.",
    body: (
      <>
        <h2>Mengisi dan mengubah</h2>
        <p>
          Buka <Link to="/">Aplikasi</Link>, pilih aplikasinya, lalu buka tab{" "}
          <strong>Variabel</strong>. Tambahkan satu per satu dengan <strong>Tambah variabel</strong>
          , atau sekaligus dengan <strong>Tempel .env</strong>. Satu kode 2FA membuka akses
          perubahan selama 10 menit.
        </p>
        <h2>Yang perlu diketahui</h2>
        <ul>
          <li>
            Nilainya disimpan di server dan tidak pernah ditampilkan lagi. Yang tampil hanya nama.
          </li>
          <li>Aplikasi yang sedang berjalan dimulai ulang agar memakai nilai baru.</li>
          <li>
            Situs statis tidak memiliki tab ini, karena nilainya ikut terkirim ke peramban
            pengunjung saat build.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: "database",
    title: "Database",
    text: "Memilih SQLite, PostgreSQL, atau MariaDB, dan menghubungkannya ke aplikasi.",
    body: (
      <>
        <h2>Kapan SQLite cukup</h2>
        <p>
          Jika hanya satu aplikasi yang memakai datanya dan aplikasinya mendukung SQLite, pakai
          SQLite. Datanya berupa satu berkas, tidak memerlukan layanan tambahan, dan ikut
          dicadangkan jika berada di folder data. Pilih PostgreSQL atau MariaDB jika aplikasi
          memerlukannya, atau beberapa aplikasi memakai data yang sama.
        </p>
        <h2>Membuat database di server ini</h2>
        <p>
          Buka <Link to="/databases">Database</Link>, lalu pilih <strong>Buat database</strong>.
          Anda cukup mengisi namanya; pengguna dan kata sandi dibuat otomatis. Database juga dapat
          dibuat saat menambahkan aplikasi. Jika PostgreSQL atau MariaDB belum terpasang, pengelola
          server memasangnya lebih dahulu. MariaDB dipakai untuk aplikasi MySQL.
        </p>
        <h2>Memakai database yang sudah ada</h2>
        <p>
          Pilih <strong>Pakai yang sudah ada</strong>, lalu isi alamatnya, baik database di server
          ini maupun di layanan lain, termasuk MySQL. Shiplite mengetes koneksinya dari server dan
          menyebut langkah yang gagal. Pilih juga apakah isinya ikut dicadangkan, dengan{" "}
          <strong>Cadangkan isinya setiap hari</strong>.
        </p>
        <h2>Menempel berkas .env</h2>
        <p>
          Baris database tidak masuk ke variabel aplikasi; baris lainnya masuk seperti biasa. Saat
          membuat database, hanya namanya yang dipakai. Saat memakai yang sudah ada, alamat,
          pengguna, dan kata sandinya diisikan lalu dites. Jika ada baris yang salah dikenali, pilih{" "}
          <strong>Jadikan variabel biasa</strong>.
        </p>
        <p>
          Variabel milik database diatur di halaman database dan tidak dapat diubah di daftar
          variabel. Untuk aplikasi yang sudah berjalan, pilih <strong>Hubungkan database</strong> di
          halaman aplikasinya.
        </p>
        <h2>Setelah gangguan</h2>
        <p>
          Jika database mati, misalnya saat server dimulai ulang, aplikasi yang memakainya terus
          dicoba dinyalakan dengan jeda yang bertambah sampai satu menit. Anda tidak perlu
          menyalakannya sendiri setelah database hidup kembali.
        </p>
        <h2>Membuka dari laptop</h2>
        <p>
          Database hanya dapat dihubungi dari server ini. Buka database, pilih{" "}
          <strong>Pengaturan</strong>, lalu ikuti <strong>Buka dari laptop</strong>: jalankan
          perintah SSH yang tampil, kemudian hubungkan TablePlus, DBeaver, atau sejenisnya ke
          127.0.0.1. Cara ini memerlukan akses SSH ke server.
        </p>
        <h2>Cadangan database</h2>
        <p>
          Jika <Link to="/connections/storage">penyimpanan cadangan</Link> sudah dihubungkan,
          database buatan Shiplite selalu dicadangkan setiap hari. Database yang dihubungkan
          mengikuti pilihan Anda: sejak awal aktif untuk database di server ini, juga yang
          dihubungkan sebelumnya mulai versi ini, dan tidak aktif untuk database di layanan lain.
          Pilihan itu dapat diubah di tab <strong>Cadangan</strong> pada halaman database, dengan{" "}
          <strong>Cadangkan setiap hari</strong> atau <strong>Hentikan</strong>. Cara memulihkannya
          ada di <Link to="/guide/backups">Cadangan dan pemulihan</Link>.
        </p>
        <h2>Mengimpor data</h2>
        <p>
          Buka tab <strong>Impor</strong> pada halaman database buatan Shiplite, lalu pilih{" "}
          <strong>Unggah berkas SQL</strong> atau <strong>Salin dari database lain</strong>. Isi
          yang sekarang digantikan, tidak digabung; yang lama disimpan 7 hari di{" "}
          <strong>Pengaturan</strong>. Berkas di atas 100 MB diimpor dari terminal server:
        </p>
        <Command>{"sudo shiplite db import <nama> <berkas>"}</Command>
        <p>
          PostgreSQL 17 dan 18 di layanan lain memerlukan alat tambahan. Panel menawarkannya kepada
          pengelola server saat diperlukan.
        </p>
        <h2>Mengganti kata sandi</h2>
        <p>
          Untuk database buatan Shiplite, buka <strong>Pengaturan</strong> pada halaman database,
          lalu pilih <strong>Ganti kata sandi</strong>. Variabel aplikasinya diisi ulang dan
          aplikasinya dimulai ulang. Program di luar Shiplite perlu diberi kata sandi yang baru.
        </p>
        <h2>Batas saat ini</h2>
        <ul>
          <li>
            PostgreSQL yang lebih baru dari versi 18 di layanan lain belum dapat dicadangkan atau
            disalin.
          </li>
          <li>Build berjalan di GitHub, jadi build tidak dapat membaca database di server ini.</li>
          <li>Redis dan MongoDB diisi sebagai variabel biasa.</li>
          <li>
            Pengaturan database yang ditulis di dalam kode, atau PHP tanpa framework yang tidak
            memiliki <code>.env.example</code> maupun <code>composer.json</code>, tidak dikenali.
            Tambahkan database itu sendiri dengan <strong>Tambah database</strong>.
          </li>
          <li>
            Shiplite tidak memasang MySQL. Yang dipasang adalah MariaDB; MySQL yang sudah ada tetap
            dapat dipakai.
          </li>
          <li>
            Pengguna yang dibuat Shiplite di PostgreSQL yang sudah ada di server sebelumnya juga
            dapat masuk ke database lain di sana yang aksesnya belum dibatasi. Tabelnya tetap
            tertutup, kecuali yang dibuka untuk semua pengguna.
          </li>
          <li>Ukuran database buatan Shiplite dihitung ke jatah disk ruang.</li>
          <li>
            Database ikut pindah ruang bersama aplikasinya, kecuali jika aplikasi lain di ruang itu
            juga memakainya.
          </li>
        </ul>
        <h2>Dari terminal</h2>
        <Command>sudo shiplite db list</Command>
        <p>
          Semua perintah database tercantum di bantuan, termasuk <code>db backup</code>,{" "}
          <code>db verify</code>, <code>db restore</code>, dan <code>db auto-backup</code> untuk
          cadangan harian.
        </p>
        <Command>sudo shiplite help</Command>
      </>
    ),
  },
  {
    id: "domains",
    title: "Domain dan HTTPS",
    text: "Mengarahkan domain ke server, dengan atau tanpa Cloudflare.",
    body: (
      <>
        <h2>Otomatis melalui Cloudflare</h2>
        <p>
          Hubungkan <Link to="/connections/cloudflare">Cloudflare DNS</Link>. Saat menambahkan
          aplikasi, pilih mode otomatis, dan catatan DNS-nya dibuat serta diperbarui oleh Shiplite.
        </p>
        <h2>Manual, di penyedia domain mana pun</h2>
        <p>
          Buat satu catatan <code>A</code> untuk setiap domain, dengan alamat IP server sebagai
          nilainya. Catatan yang harus dibuat ditampilkan di <Link to="/domains">Domain</Link>,
          bagian <strong>Domain manual</strong>. Pilih <strong>Periksa</strong> di sana setelah
          catatannya dibuat.
        </p>
        <h2>Sertifikat HTTPS</h2>
        <p>
          Dibuat dan diperpanjang otomatis setelah aplikasi berjalan dan domainnya mengarah ke
          server ini. Perubahan DNS dapat memerlukan beberapa menit sampai berlaku.
        </p>
        <p>
          Untuk domain baru, panel menampilkan <strong>Menyiapkan sertifikat HTTPS</strong> setelah
          deployment. Sampai selesai, peramban dapat menampilkan galat keamanan; itu wajar. Buka
          situsnya setelah panel menampilkan <strong>Siap dibuka</strong>.
        </p>
        <h2>Menambah atau mengganti domain</h2>
        <p>
          Ubah <code>domains</code> di <code>deploy.json</code> pada repositori, lalu lakukan push.
        </p>
        <p>
          Di server yang dipakai bersama, domain yang berada di atas atau di bawah domain orang lain
          memerlukan izin pengelola server.
        </p>
      </>
    ),
  },
  {
    id: "deployments",
    title: "Deployment dan versi sebelumnya",
    text: "Memasang versi baru, dan kembali jika bermasalah.",
    body: (
      <>
        <h2>Memasang versi baru</h2>
        <p>
          Lakukan push ke branch utama. Hasil setiap deployment tercatat di tab{" "}
          <strong>Deployment</strong> pada halaman aplikasinya. Jika versi baru gagal dijalankan,
          versi lama tetap dipakai.
        </p>
        <h2>Kembali ke versi sebelumnya</h2>
        <p>
          Di tab <strong>Ringkasan</strong>, pilih <strong>Kembalikan versi sebelumnya</strong>.
          Hanya program yang dikembalikan; isi database tidak ikut berubah.
        </p>
        <h2>Mengubah pengaturan aplikasi</h2>
        <p>
          Perintah menjalankan aplikasi, batas RAM, domain, dan pengaturan lain berada di{" "}
          <code>deploy.json</code> pada repositori. Perubahannya berlaku setelah push berikutnya.
        </p>
        <h2>Menjalankan perintah</h2>
        <p>
          Tab <strong>Perintah</strong> digunakan untuk migrasi, seeder, dan tugas sejenis. Perintah
          dihentikan setelah 10 menit.
        </p>
      </>
    ),
  },
  {
    id: "backups",
    title: "Cadangan dan pemulihan",
    text: "Menyimpan data di luar server, dan mengembalikannya.",
    body: (
      <>
        <h2>Mengaktifkan</h2>
        <ol className="numbered">
          <li>
            Hubungkan <Link to="/connections/storage">penyimpanan cadangan</Link>, misalnya
            Cloudflare R2 atau layanan lain yang kompatibel dengan S3.
          </li>
          <li>
            Pilih <strong>Buat kunci</strong>, lalu simpan kunci privatnya di pengelola kata sandi.
          </li>
          <li>
            Pastikan folder data aplikasi tercantum di <code>backup</code> pada{" "}
            <code>deploy.json</code>. Data yang tidak tercantum tidak dicadangkan.
          </li>
        </ol>
        <p>
          Saat aplikasi ditambahkan, folder data yang dikenali sudah diusulkan untuk dicadangkan;
          cache, log, dan berkas sementara tidak ikut. Halaman <Link to="/backups">Cadangan</Link>{" "}
          menyebut folder data yang belum tercantum.
        </p>
        <p>
          Basis data SQLite di dalam folder yang tercantum disalin dengan aman, juga saat aplikasi
          sedang menulis. Yang berada di luarnya tidak ikut, dan hasil pencadangan menyebutkannya.
        </p>
        <p>
          Satu berkas cadangan paling besar 64 GB. Jika pencadangan gagal, panel memperingatkan
          Anda.
        </p>
        <p>
          <strong>Kunci privat yang hilang tidak dapat diganti.</strong> Tanpa kunci itu, cadangan
          tidak dapat dibuka oleh siapa pun.
        </p>
        <h2>Jadwal</h2>
        <p>
          Cadangan dibuat setiap hari sekitar pukul 03.00 WIB (20.00 UTC). Untuk membuatnya
          sekarang, pilih <strong>Cadangkan</strong> di halaman <Link to="/backups">Cadangan</Link>.
        </p>
        <h2>Memeriksa dan memulihkan</h2>
        <p>
          Buka <Link to="/backups">Cadangan</Link>, pilih aplikasinya, pilih satu cadangan, lalu
          pilih <strong>Periksa</strong> atau <strong>Pulihkan</strong> dan masukkan kunci privat.{" "}
          <strong>Periksa</strong> hanya menguji cadangan. <strong>Pulihkan</strong> mengganti data
          aplikasi saat ini dengan isi cadangan itu.
        </p>
        <h2>Database</h2>
        <p>
          Database dicadangkan pada jadwal yang sama; yang di layanan lain hanya jika dipilih. Buka
          database, pilih tab <strong>Cadangan</strong>, pilih satu cadangan, pilih{" "}
          <strong>Pulihkan</strong>, lalu masukkan kunci privat. Isinya dipasang ke database baru,
          kemudian aplikasinya dialihkan ke sana dan dimulai ulang. Data yang ditulis sesudah
          cadangan itu dibuat tidak ada di database baru. Untuk database yang dihubungkan, siapkan
          database kosong sebagai tujuan.
        </p>
        <p>
          Database sebelumnya disimpan 7 hari. Untuk kembali, buka <strong>Pengaturan</strong> pada
          halaman database, lalu pilih <strong>Pakai kembali</strong>.
        </p>
        <p>
          Saat database buatan Shiplite dihapus, cadangan terakhir dibuat lebih dahulu, kecuali Anda
          memilih menghapus tanpa cadangan. Cadangan itu tetap ada di halaman{" "}
          <Link to="/backups">Cadangan</Link>, dan dapat dipulihkan sebagai database baru. Database
          yang dihubungkan hanya dikeluarkan dari daftar, tanpa cadangan terakhir.
        </p>
      </>
    ),
  },
  {
    id: "notifications",
    title: "Notifikasi",
    text: "Mendapat kabar jika ada yang bermasalah.",
    body: (
      <>
        <h2>Telegram</h2>
        <ol className="numbered">
          <li>
            Buat bot melalui <strong>@BotFather</strong> di Telegram, lalu salin tokennya.
          </li>
          <li>
            Buka bot Anda, lalu tekan <strong>Start</strong>. Tanpa langkah ini, bot tidak dapat
            mengirim pesan kepada Anda.
          </li>
          <li>
            Isi token dan chat ID di{" "}
            <Link to="/connections/notifications">Sambungan › Notifikasi</Link>, lalu kirim pesan
            uji.
          </li>
        </ol>
        <h2>Discord</h2>
        <p>
          Buat webhook di pengaturan kanal Discord Anda, lalu tempel alamatnya di halaman yang sama.
          Satu saluran sudah cukup.
        </p>
        <h2>Kapan peringatan dikirim</h2>
        <ul>
          <li>Aplikasi tidak menjawab selama 3 menit.</li>
          <li>RAM yang tersedia kurang dari 10% selama 5 menit.</li>
          <li>Disk terpakai 85% atau lebih.</li>
          <li>Sertifikat HTTPS bermasalah atau berakhir dalam 14 hari.</li>
          <li>Layanan PostgreSQL atau MariaDB berhenti atau kehabisan RAM.</li>
          <li>Database memakai 80% dari batas koneksinya selama 5 menit.</li>
          <li>Database yang dihubungkan tidak menjawab selama 5 menit.</li>
          <li>Di server yang dipakai bersama: pemakaian ruang mencapai 90% dari jatahnya.</li>
        </ul>
        <p>
          Di server yang dipakai bersama, peringatan RAM dan disk server hanya dikirim kepada
          pengelola server.
        </p>
        <p>
          Semua peringatan juga tampil di <Link to="/activity">Aktivitas</Link>. Waktu ringkasan
          harian diatur di <ManagerLink to="/settings/summary">Pengaturan</ManagerLink>.
        </p>
        <h2>Jika seluruh server mati</h2>
        <p>
          Server yang mati tidak dapat mengirim peringatan. Hubungkan{" "}
          <strong>Healthchecks.io</strong> agar layanan itu yang memberi tahu Anda. Di server yang
          dipakai bersama, layanan ini dihubungkan oleh pengelola server.
        </p>
      </>
    ),
  },
  {
    id: "access",
    title: "Pengguna dan akses panel",
    text: "Menambah pengguna, mengganti kata sandi, dan mengamankan panel.",
    body: (
      <>
        <h2>Menambah pengguna</h2>
        <p>
          Buka <ManagerLink to="/settings/users">Pengaturan › Pengguna</ManagerLink>, lalu pilih{" "}
          <strong>Tambah pengguna</strong>. Berikan kode yang tampil kepada orang itu untuk membuat
          kata sandi dan 2FA-nya sendiri. Pengguna yang ditambahkan dengan cara ini memiliki akses
          penuh.
        </p>
        <p>
          Agar seseorang hanya dapat mengurus aplikasinya sendiri, gunakan{" "}
          <Link to="/guide/sharing">Berbagi server</Link>. Setelah itu, pengguna ditambahkan dari
          halaman ruangnya.
        </p>
        <h2>Mengganti kata sandi atau 2FA</h2>
        <p>
          Di halaman yang sama, pilih <strong>Atur ulang</strong>, lalu gunakan kode yang tampil. Di
          server yang dipakai bersama, mintalah kode itu kepada pengelola server.
        </p>
        <h2>Alamat panel</h2>
        <p>
          Alamat sementara dari Cloudflare dapat berganti, misalnya setelah server dimulai ulang.
          Untuk alamat tetap, pasang domain di{" "}
          <ManagerLink to="/settings/access">Pengaturan › Akses panel</ManagerLink>. Cloudflare
          Access dapat ditambahkan di sana sebagai lapisan masuk pertama.
        </p>
      </>
    ),
  },
  {
    id: "sharing",
    title: "Berbagi server",
    text: "Memakai satu server bersama orang lain, masing-masing di ruangnya sendiri.",
    body: (
      <>
        <h2>Memulai</h2>
        <p>
          Ruang berisi aplikasi, sambungan, dan cadangan satu orang atau satu tim. Anggota hanya
          melihat ruangnya sendiri. Yang sudah ada di server menjadi ruang Utama. Ruang, anggota,
          dan jatahnya diatur oleh pengelola server.
        </p>
        <ol className="numbered">
          <li>
            Buka <ManagerLink to="/settings/users">Pengaturan › Pengguna</ManagerLink>, lalu pilih{" "}
            <strong>
              <ManagerLink to="/spaces/share">Pakai server ini bersama</ManagerLink>
            </strong>
            .
          </li>
          <li>Isi nama ruang dan nama pengguna anggota pertamanya.</li>
          <li>Kirimkan pesan undangan yang tampil. Kodenya hanya ditampilkan satu kali.</li>
        </ol>
        <p>
          Setelah itu, ruang berikutnya dibuat dari halaman{" "}
          <ManagerLink to="/spaces" shared>
            Ruang
          </ManagerLink>
          . Setiap ruang menghubungkan GitHub, Cloudflare, dan penyimpanan cadangannya sendiri.
        </p>
        <h2>Menambah anggota</h2>
        <p>
          Buka ruangnya, lalu pilih <strong>Tambah anggota</strong>. Semua anggota memiliki kuasa
          yang sama di ruang itu. Pengelola server juga mengurus ruang, runtime, dan akses panel.
        </p>
        <h2>Membatasi RAM dan disk</h2>
        <p>
          Ruang baru tanpa batas, jadi satu ruang dapat menghabiskan RAM dan disk server. Jika
          perlu, nyalakan <strong>Batasi RAM dan disk</strong> saat membuat ruang, atau pilih{" "}
          <strong>Atur jatah</strong> di halaman ruangnya.
        </p>
        <ul>
          <li>
            RAM melewati jatah: aplikasi terbesar di ruang itu dihentikan, lalu dimulai ulang.
          </li>
          <li>
            Disk melewati jatah: deployment, pemulihan, impor, serta aplikasi dan database baru
            ditolak. Aplikasi yang berjalan tetap dapat menulis ke disk.
          </li>
        </ul>
        <h2>Saat anggota keluar</h2>
        <p>
          Pilih <strong>Keluarkan</strong> di halaman ruangnya. Anggota yang tersisa perlu mengganti
          kunci sambungan yang diketahui orang itu. Jika ia anggota terakhir, tentukan juga yang
          terjadi dengan ruangnya:
        </p>
        <ul>
          <li>
            <strong>Bekukan</strong>: semua yang berjalan di ruang itu langsung berhenti, termasuk
            deployment, dan datanya tetap. Dapat dibatalkan dengan <strong>Cairkan</strong>.
          </li>
          <li>
            <strong>Pindahkan</strong>: aplikasi beserta data dan databasenya masuk ke ruang lain.
          </li>
          <li>
            <strong>Hapus ruang</strong>: aplikasi, database, dan datanya dihapus permanen, setelah
            cadangan terakhir dibuat.
          </li>
        </ul>
        <p>
          Cadangan ruang yang sudah dihapus tetap ada di penyimpanannya. Untuk memakainya lagi,
          salin foldernya di penyimpanan ke folder ruang tujuan, dan atur penyimpanan ruang tujuan
          dengan kunci cadangan yang lama. Aplikasi lalu dapat dipulihkan seperti biasa. Database
          hanya dapat dipulihkan melalui terminal, selalu sebagai database baru;{" "}
          <code>sudo shiplite db backups --found</code> menampilkan yang ditemukan.
        </p>
        <p>
          Jika cadangan terakhir gagal atau ada data yang tidak termasuk di dalamnya, tidak ada yang
          dihapus dan ruangnya tetap beku. Lengkapi pengaturan cadangannya, lalu hapus sekali lagi,
          atau pilih menghapus tanpa cadangan terakhir.
        </p>
        <h2>Batas kepercayaan</h2>
        <p>Berbagilah hanya dengan orang yang saling percaya.</p>
        <ul>
          <li>
            Pengelola server secara teknis dapat membuka semua data, variabel, dan token sambungan:
            GitHub, Cloudflare, dan penyimpanan cadangan. Ia juga dapat mengatur ulang akun anggota.
            Jika itu tidak dapat diterima, gunakan server sendiri.
          </li>
          <li>
            Token bot Telegram dan webhook Discord setiap ruang tersimpan di database panel, yang
            ikut dicadangkan ke penyimpanan ruang Utama. Pengelola juga dapat membacanya.
          </li>
          <li>Jika panel atau sistem server ditembus, semua ruang terkena.</li>
          <li>
            Aplikasi dapat menghubungi port aplikasi lain di dalam server, jadi setiap aplikasi
            tetap harus memeriksa penggunanya sendiri.
          </li>
          <li>
            Aplikasi dapat membaca nama, domain, dan port semua aplikasi di server ini dari berkas
            sistem, termasuk milik ruang lain.
          </li>
          <li>
            Semua ruang memakai satu alamat IP. Penyalahgunaan oleh satu orang dapat membuat server
            diblokir untuk semua.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: "troubleshooting",
    title: "Jika ada masalah",
    text: "Aplikasi gagal, situs tidak terbuka, atau panel tidak dapat diakses.",
    body: (
      <>
        <h2>Deployment gagal</h2>
        <p>
          Buka halaman aplikasinya. Kartu <strong>Deployment gagal</strong> menjelaskan penyebabnya,
          langkah perbaikannya, dan buktinya, juga jika build-nya gagal di GitHub. Kegagalan
          sebelumnya tersimpan di tab <strong>Deployment</strong>.
        </p>
        <p>
          Aplikasi yang belum terhubung dengan repositorinya hanya menampilkan penolakan dari
          server. Cara menghubungkannya tertulis di tab <strong>Deployment</strong>.
        </p>
        <h2>Aplikasi mati atau terus dimulai ulang</h2>
        <p>
          Lihat tab <strong>Log</strong>. Penyebab yang sering terjadi: variabel belum diisi, batas
          RAM terlalu kecil, atau aplikasi memakai port selain <code>PORT</code>. Jika versi
          sebelumnya baik, <Link to="/guide/deployments">kembalikan versi sebelumnya</Link>.
        </p>
        <h2>Situs tidak dapat dibuka</h2>
        <p>
          Periksa status DNS dan sertifikatnya di <Link to="/domains">Domain</Link>, lalu keadaan
          server di <ManagerLink to="/server">Kondisi server</ManagerLink>.
        </p>
        <h2>Panel tidak dapat dibuka</h2>
        <p>Lihat alamat panel saat ini dari terminal server:</p>
        <Command>sudo shiplite panel-url</Command>
        <p>
          Jika tetap tidak dapat dibuka, jalankan perintah berikut di komputer Anda, lalu buka{" "}
          <code>http://localhost:4600</code>. Ganti pengguna dan alamat IP-nya. Cara ini selalu
          dapat digunakan.
        </p>
        <Command>{"ssh -L 4600:127.0.0.1:4600 <pengguna>@<ip-server>"}</Command>
      </>
    ),
  },
  {
    id: "terminal",
    title: "Perintah terminal",
    text: "Yang dilakukan di server, bukan di panel.",
    body: (
      <>
        <p>Perintah ini memerlukan akses SSH ke server.</p>
        <h2>Memperbarui Shiplite</h2>
        <p>
          Perintahnya tampil di <ManagerLink to="/settings/version">Pengaturan › Versi</ManagerLink>{" "}
          jika ada versi baru. Aplikasi yang sedang berjalan tidak dihentikan.
        </p>
        <h2>Memeriksa server</h2>
        <p>
          Hasilnya sama dengan halaman <ManagerLink to="/server">Kondisi server</ManagerLink>.
        </p>
        <Command>sudo shiplite check</Command>
        <h2>Melihat semua aplikasi</h2>
        <Command>sudo shiplite list</Command>
        <h2>Melihat nilai variabel</h2>
        <p>Panel hanya menampilkan namanya. Ganti dengan nama aplikasi Anda.</p>
        <Command>{"sudo shiplite env <nama>"}</Command>
        <h2>Mengetahui penyebab deployment gagal</h2>
        <Command>{"sudo shiplite explain <nama>"}</Command>
        <h2>Semua perintah</h2>
        <Command>sudo shiplite help</Command>
      </>
    ),
  },
];
