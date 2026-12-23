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
        <h2>Port</h2>
        <p>
          Aplikasi harus menerima koneksi di <code>127.0.0.1</code>, pada port dari variabel{" "}
          <code>PORT</code> yang diisi otomatis oleh Shiplite.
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
          masukkan kunci privat. <strong>Periksa</strong> hanya menguji cadangan.{" "}
          <strong>Pulihkan</strong> mengganti data aplikasi saat ini dengan isi cadangan itu.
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
            Disk melewati jatah: deployment, pemulihan, dan aplikasi baru ditolak. Aplikasi yang
            berjalan tetap dapat menulis ke disk.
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
            <strong>Pindahkan</strong>: aplikasi beserta datanya masuk ke ruang lain.
          </li>
          <li>
            <strong>Hapus ruang</strong>: aplikasi dan datanya dihapus permanen, setelah cadangan
            terakhir dibuat.
          </li>
        </ul>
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
          Buka tab <strong>Deployment</strong> pada halaman aplikasinya dan baca penyebabnya. Jika
          belum ada catatan di sana, build-nya gagal di GitHub: lihat tab <strong>Actions</strong>{" "}
          pada repositori.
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
        <Command>sudo shiplite periksa</Command>
        <h2>Melihat semua aplikasi</h2>
        <Command>sudo shiplite list</Command>
        <h2>Melihat nilai variabel</h2>
        <p>Panel hanya menampilkan namanya. Ganti dengan nama aplikasi Anda.</p>
        <Command>{"sudo shiplite env <nama>"}</Command>
        <h2>Semua perintah</h2>
        <Command>sudo shiplite help</Command>
      </>
    ),
  },
];
