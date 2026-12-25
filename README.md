<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/shiplite-logo-dark.svg">
    <img src="docs/assets/shiplite-logo.svg" alt="Shiplite" width="320">
  </picture>
</h1>

Deploy banyak app ke **satu VM kecil** tanpa Docker: Caddy (HTTPS otomatis), systemd, dan satu file
`deploy.json` per repo. Build di GitHub Actions, server hanya menjalankan hasilnya. Panel web yang ringan mengurus
pekerjaan sehari-hari: menambah dan menghapus aplikasi, variabel lingkungan, log, perintah sekali jalan, cadangan,
domain, runtime, dan peringatan.

Status: Fase 4 (database: dibuat, dihubungkan, dicadangkan, dan diimpor dari panel; belum diumumkan).

## Syarat

- Server Ubuntu 24.04 x86_64 dengan IPv4 publik, minimal 1 GB RAM. Shiplite sendiri (Caddy + panel + cloudflared)
  memakai di bawah 100 MB saat diam; diuji otomatis tiap push. Yang dihitung memori terpakai, tanpa file program yang
  bisa dilepas kernel.
- Akses root (atau user dengan sudo yang punya password atau key SSH) ke server. Port 80 dan 443 harus terbuka dari
  internet (firewall penyedia VPS juga), supaya sertifikat HTTPS bisa terbit.
- Domain tidak wajib untuk memasang dan membuka panel. Untuk aplikasi, domainnya boleh di
  penyedia mana pun; dengan Cloudflare, catatan DNS-nya dapat dibuat otomatis.
- Aplikasi di repositori GitHub, karena build berjalan di GitHub Actions.

## Pasang

Di server baru, satu baris:

```bash
curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash
```

`latest` adalah rilis penuh terbaru. Rilis uji (`-rc.N`) tidak termasuk; sebutkan versinya, dengan perintah di
[engine/README.md](engine/README.md) bagian 8.

Installer mengunduh paket rilis, mencocokkan checksum-nya, lalu menyiapkan server: user harian (sudo), SSH, firewall,
swap, Shiplite, Caddy, cloudflared, dan panel. Lewat `curl … | sudo bash` skripnya datang dari pipa, jadi tidak ada menu
pilihan: dipakai default, atau opsi yang diberikan, mis.
`... | sudo bash -s -- bootstrap --user budi --runtime node:24`. Menu pilihan hanya muncul kalau skripnya diunduh dulu
lalu dijalankan dari terminal: `sudo bash shiplite-install.sh` (tanpa menu: `--yes`).

Di akhir, installer mencetak:

1. **Alamat panel dan kode setup.** Kodenya sekali pakai dan hanya tersimpan sebagai hash.

   ```
   Panel      https://<acak>.trycloudflare.com
   Kode setup ABCD-2345 (berlaku 60 menit)
   Belum bisa dibuka? Alamat baru kadang baru aktif setelah beberapa menit, paling lama sekitar 30 menit.
   Alamat ini bisa berganti. Lihat lagi: sudo shiplite panel-url
   Cadangan   ssh -L 4600:127.0.0.1:4600 budi@203.0.113.10  lalu buka http://localhost:4600
   ```

   Kalau Cloudflare tidak bisa dihubungi saat memasang, panel dibuka di IP server sebagai gantinya:
   `Buka https://203.0.113.10 — kode setup: ABCD-2345 (berlaku 60 menit)`.
2. Perintah tes SSH dari terminal lain, sebelum sesi ini ditutup (login root lewat SSH dimatikan).
3. Apakah server perlu reboot, dan cara mendaftarkan app pertama.

### Setup admin di browser

1. Buka alamat yang tercetak. Sertifikat HTTPS-nya sah (dari Cloudflare, atau Let's Encrypt untuk alamat IP), jadi
   browser tidak menampilkan peringatan.
2. Masukkan kode setup, pilih username dan password (minimal 12 karakter).
3. Pindai QR di aplikasi authenticator (Google Authenticator, Aegis, dll.), lalu masukkan satu kode 2FA untuk membuktikan.
4. Hubungkan Telegram atau Discord di **Sambungan › Notifikasi**, supaya alamat panel yang berganti dikirim ke ponsel
   Anda.

Kode hilang atau kedaluwarsa: `sudo shiplite panel-setup-code`. Menambah atau mengatur ulang pengguna:
**Pengaturan › Pengguna**, atau `sudo shiplite panel-user add <nama>` / `sudo shiplite panel-user reset <nama>`. Pengguna
yang hanya mengurus aplikasinya sendiri: [Berbagi server](#berbagi-server).

### Periksa server

```bash
sudo shiplite check
```

Hanya membaca, tidak mengubah apa pun: layanan (Caddy, agent, panel), tunnel panel, sertifikat panel (sehat kalau
berlaku lebih dari 2 hari), port 80/443, firewall, login root SSH, IP publik dibanding `panel.json`, disk (sehat kalau
sisa lebih dari 10%), RAM, jam server, dan pembaruan keamanan otomatis. Tiap masalah disertai perintah perbaikannya; kode
keluar 1 kalau ada baris `✗`.

## Perbarui

Perintah yang sama dengan memasang. Karena Shiplite sudah terpasang, installer memilih `install` (update) sendiri dan
tidak menyentuh user, SSH, atau firewall:

```bash
curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash
```

Server yang memakai rilis uji (`-rc.N`) diperbarui dengan menyebut versinya, karena `latest` hanya menunjuk rilis penuh
dan bisa lebih lama daripada yang terpasang: [engine/README.md](engine/README.md) bagian 8. Cara kembali ke versi
sebelumnya ada di bagian yang sama.

App yang sedang jalan tidak di-restart. Update pertama ke 0.3 me-restart Caddy satu kali, jadi semua situs putus
beberapa detik. Panel dipasang ulang dengan pengaturan pintu yang tersimpan (tunnel, domain, Access, pintu IP), dan
alamat tunnel yang sedang hidup tidak berganti. Installer yang terputus di tengah bootstrap: jalankan perintah yang sama
untuk melanjutkan.

cloudflared diperbarui bersama paket sistem: `sudo apt update && sudo apt upgrade`. Update keamanan otomatis bawaan
Ubuntu (unattended-upgrades) tidak mencakup repo Cloudflare. Supaya versi barunya dipakai:
`sudo systemctl restart shiplite-tunnel`. Alamat tunnel berganti setiap kali cloudflared mulai ulang.

### Yang berubah dari 0.6

Di semua server:

- **Pengaturan pembaruan otomatis berubah.** Jika pembaruan otomatis menyala, pembaruan keamanan Ubuntu dan paket PHP
  mulai sekarang selalu termasuk. Image sebagian penyedia VPS tidak menyertakan pembaruan keamanan; di sana, paket kini mulai
  terpasang sendiri. Jika pembaruan otomatis mati, Shiplite membiarkannya mati, dan `sudo shiplite check` menampilkan
  perintah untuk menyalakannya. Cara mematikannya: [engine/README.md](engine/README.md) bagian 11.
- **Halaman Cadangan menyebut folder data yang tidak ikut dicadangkan**, yaitu yang belum tercantum di `backup` pada
  `deploy.json`. Isi `backup` aplikasi yang sudah ada tidak diubah.
- **Basis data SQLite di dalam folder yang dicadangkan kini disalin dengan aman** walaupun aplikasi sedang menulis. Basis data
  yang tidak ikut dicadangkan disebut di halaman Cadangan, dan ringkasan harian menyebut aplikasinya.
- **Cadangan yang terlalu besar ditolak sebelum disalin,** jadi tidak lagi memenuhi disk server lebih dahulu.

Di server yang memakai PHP:

- **Aplikasi PHP dapat memakai PHP 8.3, 8.4, 8.5, atau 8.6**, juga berdampingan di satu server. Pasang versinya di halaman
  **Runtime**.
- **Paket PHP kini berasal dari packages.sury.org.** Bersamanya terpasang pustaka `libpcre2-8-0` yang lebih baru daripada
  milik Ubuntu, dan needrestart, yang memulai ulang aplikasi dan layanan lain setelah pembaruan otomatis.
- **Aplikasi yang sudah ada pindah ke PHP-FPM pada deployment atau rollback berikutnya,** bukan saat Shiplite diperbarui.
  Setelah aplikasi terakhir pindah, FrankenPHP dihapus dari server. Periksa dua hal lebih dahulu:
  - Ekstensi seperti imagick, ldap, memcached, ssh2, tidy, xlswriter, dan yaml tidak tersedia lagi
    ([daftar yang tersedia](engine/README.md), bagian 3).
  - Baris cron buatan sendiri yang memakai `/opt/runtimes/php/8.6/php` perlu diganti menjadi `/usr/bin/php8.6`.

Sejak aplikasinya pindah:

- **Galat PHP tidak lagi tampil di halaman.** Halaman yang gagal menjawab 500, jadi deployment yang dahulu lolos dapat
  ditolak. Penyebabnya ada di tab **Log**; sebagian framework menulisnya ke folder data, misalnya `storage/logs` di Laravel.
- **Folder data dapat tertutup jika folder publik aplikasinya adalah folder utama.** Pengunjung hanya dapat membuka folder
  yang namanya menunjukkan isi untuk pengunjung, misalnya `uploads` atau `foto`; `data` dijawab 404. Aturan ini juga berlaku
  untuk folder data yang ditautkan dari folder publik, tetapi `public/storage` milik Laravel tetap terbuka. `.htaccess` yang
  menolak semua orang kini ikut menutup folder data, apa pun namanya. Log deployment menyebut hasilnya. Untuk membuka folder
  yang tertutup karena namanya, ganti nama itu, lalu pindahkan sendiri berkasnya.
- **Berkas PHP di folder data tidak lagi dijalankan** lewat alamatnya.
- **Di seluruh folder publik, basis data SQLite, berkas `.sql` dan `.inc`, salinan kode seperti `.php.bak`, dan `deploy.json`
  tidak lagi dapat diunduh.**

**Kembali ke 0.6.0** tidak menghentikan aplikasi yang berjalan, tetapi ada batasnya:

- **Sebagian aplikasi tidak dicadangkan, tanpa peringatan:** yang memakai `path_param`, atau yang folder datanya bertingkat,
  berhuruf besar, atau juga ada di `package`.
- **Aplikasi PHP yang di-deploy lagi di 0.6.0 kehilangan perlindungan folder datanya.** Aplikasi dengan PHP 8.3 sampai 8.5
  tidak dapat di-deploy.

Langkahnya ada di [engine/README.md](engine/README.md) bagian 8.

### Yang berubah dari 0.5

- **Mulai ulang setiap aplikasi satu kali** setelah memperbarui. Aplikasi yang sedang berjalan baru terpisah dari aplikasi
  lain, dan baru dihitung dalam jatah ruangnya, setelah dimulai ulang. `sudo shiplite space list` menyebut aplikasi yang
  belum; pilih **Mulai ulang** di halaman aplikasinya, atau jalankan `sudo shiplite restart <nama>`. Di server yang dibagi,
  halaman **Pemakaian** juga menampilkan aplikasi itu beserta tombolnya.
- **Aplikasi hanya melihat foldernya sendiri.** Aplikasi yang membaca folder aplikasi lain di `/srv/apps` mendapat galat
  setelah dimulai ulang.
- **Aplikasi dimulai sesudah database di server yang sama** saat server menyala: PostgreSQL, MySQL, MariaDB, atau Redis dari
  paket Ubuntu. Hal yang sama berlaku untuk worker.
- **Semua pengguna yang sudah ada menjadi pengelola server**, karena itu kuasa mereka selama ini. Sebelum
  [berbagi server](#berbagi-server), periksa daftarnya di **Pengaturan › Pengguna**.
- Selama server tidak dibagi, tampilan panel dan perintah terminal tetap sama.

### Yang berubah dari 0.4

- **Aplikasi yang sudah ada tetap di-deploy seperti biasa**, tanpa mengubah repositori atau secret-nya. Jika ingin, hubungkan
  dengan repositorinya: hubungkan GitHub di **Sambungan › GitHub**, lalu jalankan
  `sudo shiplite github-link <nama> <pemilik/repo>`. Setelah itu, **Perbarui sambungan GitHub** di **Pengaturan** aplikasi
  langsung memperbarui secret di GitHub, jadi tidak ada yang perlu disalin.
- **Variabel `PORT` diisi otomatis** mulai deployment berikutnya, sesuai `port` di `deploy.json`. Nilai `PORT` yang Anda isi
  sendiri tetap didahulukan, termasuk yang kosong.
- **Semua sambungan ada di halaman Sambungan**: GitHub, Cloudflare, penyimpanan cadangan, dan notifikasi. Menu
  **Pengaturan › Notifikasi** pindah ke **Sambungan › Notifikasi**; ringkasan harian tetap di **Pengaturan**.

### Yang berubah dari 0.3

- **Memulihkan cadangan menunggu pencadangan yang sedang berjalan** paling lama 60 detik, lalu berhenti tanpa mengubah apa
  pun. Restart dan perubahan variabel juga menunggu deployment aplikasi yang sama.
- **Cadangan lama yang memuat symlink ke luar foldernya ditolak saat dipulihkan.** Cadangan baru melewati symlink seperti
  itu dan mencatat peringatan.
- **`shiplite register panel` ditolak** jika panel sudah terpasang, karena panel tidak memakai kunci deployment. Perbarui
  panel dengan `sudo shiplite panel-deploy`.
- **Mengubah variabel dari panel meminta kode 2FA.** Aplikasi dengan `agent-access` tidak lagi dapat mengubah variabel
  panel.
- **Mendaftarkan lagi nama yang pernah dihapus tanpa `--purge`** memakai data dan `.env` lama, dan aplikasinya dianggap
  belum pernah di-deploy.

## Alamat panel: tunnel Cloudflare

Server baru membuka panel lewat *quick tunnel* Cloudflare, `https://<acak>.trycloudflare.com`: tanpa akun, tanpa domain,
dan halaman login tidak ada di alamat IP server.

- **Alamatnya bisa berganti**, mis. setelah reboot. Alamat saat ini: `sudo shiplite panel-url`, baris `Panel:` di setiap
  login SSH, atau pesan Telegram/Discord (kalau sudah diisi), yang juga memberi tahu kalau tunnel mati dan pulih.
- **Alamat baru bisa terlambat aktif.** Cloudflare kadang baru mengumumkannya beberapa menit setelah tunnel tersambung;
  sampai saat itu browser menampilkan bahwa alamatnya tidak ditemukan. Tunggu, atau pakai terowongan SSH (baris
  `Cadangan`). Tidak perlu memasang ulang.
- **HTTPS berakhir di Cloudflare**, lalu diteruskan lewat tunnel terenkripsi ke server. Artinya password, kode 2FA,
  kunci deployment yang ditampilkan, nilai variabel dan token yang diisi di panel, serta kode sekali pakai dari GitHub
  saat menghubungkannya melewati Cloudflare (juga lewat pintu domain dengan proxy Cloudflare). Kalau itu tidak bisa
  diterima, pakai pintu IP atau terowongan SSH.
- **Tanpa jaminan uptime.** Cloudflare menyediakan quick tunnel untuk uji coba. Untuk alamat tetap, pasang domain panel
  (bagian berikut).
- **Server harus bisa keluar ke port 7844 (TCP dan UDP)**, port yang dipakai cloudflared. Port masuk tidak perlu dibuka.
- Buka atau tutup: `sudo shiplite panel-tunnel on` / `sudo shiplite panel-tunnel off`, atau dari dashboard.

## Pintu masuk panel: domain dan Cloudflare Access

Panel punya tiga pintu: **tunnel** (bawaan server baru), **IP** (`https://<ip-server>`, cadangan), dan **domain**
(opsional). Semuanya diatur dari dashboard, **Pengaturan › Akses panel**:

- **Pasang domain panel.** Dengan Cloudflare terhubung (**Sambungan › Cloudflare DNS**) record dibuat sendiri; tanpa itu halaman
  menampilkan record A yang harus dibuat dan tombol cek.
- **Nyalakan Cloudflare Access.** Buat aplikasi Access (self-hosted) untuk domain panel di Cloudflare Zero Trust, buka
  panel lewat domain itu, lalu isi team domain dan AUD tag. Panel menolak menyimpan kalau request itu sendiri tidak
  membawa token Access yang sah, jadi isian yang salah tidak bisa mengunci Anda. Begitu Access aktif, **pintu IP
  dan tunnel ditutup**; login panel (password + 2FA) tetap berlaku di atasnya.

Padanannya di terminal: `sudo shiplite panel-deploy --domain <domain> --access-team <tim> --access-aud <aud>`
(`--no-access`, `--no-domain`, `--ip <ipv4>` juga ada; lihat [engine/README.md](engine/README.md)).

## Darurat: tidak bisa membuka panel

- **Terowongan SSH selalu bisa dipakai**, apa pun pintu yang terbuka, dan tidak membuka apa pun ke internet. Jalankan di
  laptop, lalu buka `http://localhost:4600` (password dan 2FA tetap wajib):

  ```bash
  ssh -L 4600:127.0.0.1:4600 <user>@<ip-server>
  ```

- **Login tertahan karena orang lain menebak password Anda:** jeda percobaan lewat internet tidak berlaku di terowongan
  SSH, jadi masuk lewat situ.
- **Alamat tunnel tidak bisa dibuka:** alamat yang baru berganti kadang baru aktif setelah beberapa menit, paling lama
  sekitar 30 menit. Lihat alamat saat ini dengan `sudo shiplite panel-url`. Kalau tunnel mati: `sudo systemctl restart shiplite-tunnel`
  (alamatnya berganti).
- **Access salah diatur atau Cloudflare bermasalah:** `sudo shiplite panel-ip on` membuka pintu IP walau Access aktif.
  Request lewat IP tidak dicek Access, tetapi tetap wajib password dan 2FA, dan dashboard menampilkan peringatan selama
  pintu itu terbuka. `sudo shiplite panel-ip off` menutupnya kembali.
- **Sertifikat IP belum terbit** (port 80 diblokir, atau IP bukan milik server): cek `sudo shiplite check`. Sementara
  itu pakai terowongan SSH.

## Aplikasi pertama dari panel

Yang dibutuhkan: panel yang sudah dapat dibuka, dan repositori GitHub berisi aplikasi Anda. Tidak ada langkah di terminal
server.

1. **Hubungkan GitHub** (sekali saja): buka **Sambungan › GitHub**, lalu pilih **Hubungkan GitHub**. Anda membuat *GitHub
   App* milik Anda sendiri, di akun pribadi atau organisasi Anda, lalu memasangnya di repositori yang Anda pilih. Kuncinya
   hanya disimpan di server Anda. Di repositori yang dipilih, dan hanya di sana, App itu dapat membaca dan menulis kode,
   workflow, dan pull request, mengisi secret (tanpa dapat membaca nilainya), dan melihat hasil GitHub Actions.
2. **Aplikasi › Tambah aplikasi**, lalu pilih repositorinya. Shiplite mengenali bahasa dan framework dari berkas di
   dalamnya. Belum ada yang diubah.
3. **Periksa pengaturan yang dikenali**: nama, domain, dan **Pengaturan lanjutan** (build, berkas yang dikirim, perintah
   menjalankan aplikasi, batas RAM, folder data). Untuk domain, pilih catatan DNS otomatis melalui Cloudflare atau
   [manual](#domain-tanpa-cloudflare). Runtime yang belum terpasang dapat dipasang dari halaman itu. **Buat aplikasi**
   meminta kode 2FA.

   <img src="docs/assets/panel-tambah-aplikasi.png" alt="Halaman Tambah aplikasi: jenis aplikasi, nama, domain, dan pengaturan lanjutan" width="720">

4. **Isi variabel** yang dibutuhkan aplikasi. Namanya diambil dari berkas contoh seperti `.env.example`; nilainya langsung
   disimpan di server, tidak lewat GitHub. Situs statis tidak memiliki langkah ini.
5. **Buat pull request.** Shiplite mengisi secret deployment di repositori, lalu membuat satu pull request berisi
   `deploy.json` dan `.github/workflows/deploy.yml`. Berkas yang sudah ada tidak diubah.
6. **Gabungkan pull request itu di GitHub**, setelah memeriksa perintah `build` di dalamnya. Build dimulai, dan panel
   menampilkan kemajuannya sampai aplikasi berjalan.

   <img src="docs/assets/panel-aplikasi.png" alt="Halaman satu aplikasi: versi yang berjalan, pemakaian RAM, dan detailnya" width="720">

Setelah itu setiap push ke branch utama men-deploy versi baru, dan pengaturan aplikasi diubah di `deploy.json`. Bentuk
lengkapnya (worker, header, pengalihan, dan lainnya) ada di [engine/README.md](engine/README.md).

**Server tidak pernah meng-clone repositori atau menjalankan build.** GitHub Actions membangun aplikasi, lalu mengirim
hasilnya ke server lewat SSH dengan kunci khusus untuk setiap aplikasi. Untuk mengenali aplikasi, server hanya membaca
daftar berkas dan beberapa berkas kecil lewat API GitHub.

### Cara manual, tanpa menghubungkan GitHub

1. **Aplikasi › Tambah aplikasi › Isi manual.** Pilih bahasa, isi nama dan domain, periksa **Pengaturan lanjutan**, lalu
   pilih **Buat aplikasi**.
2. Salin tiga secret (`DEPLOY_SSH_KEY`, `DEPLOY_HOST`, `DEPLOY_HOST_KEY`) ke repositori, lalu simpan `deploy.json` dan
   `.github/workflows/deploy.yml` yang ditampilkan. `DEPLOY_SSH_KEY` hanya ditampilkan sekali dan hilang saat halaman dimuat
   ulang; gantinya **Buat kunci baru**. Jika SSH server tidak memakai port 22, buat juga secret `DEPLOY_PORT`.
3. Tempel isi `.env` jika aplikasi membutuhkannya, lakukan commit, lalu push ke branch `main` (jika branch utamanya bernama
   lain, ubah dahulu di `deploy.yml`). Halaman menunggu deployment pertama dan menampilkan hasilnya.

### Yang dapat dilakukan di panel

| Halaman | Isi |
|---|---|
| Aplikasi | Status, versi, dan RAM setiap aplikasi; mulai ulang, kembali ke versi sebelumnya, hapus (dengan atau tanpa datanya) |
| Aplikasi › satu aplikasi | Riwayat deployment dengan judul commit, penyebab dan langkah perbaikan deployment yang gagal, variabel lingkungan, log, perintah sekali jalan, memperbarui sambungan GitHub |
| Domain | Status DNS dan sertifikat, sinkronkan DNS, pemeriksaan domain manual, pindahkan domain ke server ini |
| Database | Buat atau hubungkan PostgreSQL dan MariaDB/MySQL, hubungkan ke aplikasi, tes koneksi, cadangkan dan pulihkan, impor data |
| Cadangan | Cadangkan sekarang, periksa, pulihkan |
| Aktivitas | Peringatan, proses yang berjalan beserta log-nya, dan riwayat tindakan semua pengguna |
| Kondisi server | CPU, RAM (per aplikasi dan layanan database), disk, grafik tujuh hari, dan hasil `shiplite check`: yang bermasalah langsung tampil, sisanya di **Lihat rincian** |
| Runtime | Pasang dan hapus versi Node, PHP, dan Python; perbarui Node dan PHP. Program Go, Rust, dan Bun tidak memerlukan runtime di server |
| Sambungan | Satu tab untuk setiap jenis: repositori (GitHub), domain (Cloudflare), cadangan, dan notifikasi. Hubungkan, tes, putuskan |
| Pengaturan | Akun, akses panel, ringkasan harian, pengguna, versi |
| Ruang, Pemakaian | Hanya di server yang dibagi: anggota dan jatah setiap ruang, serta RAM, CPU, dan disk yang dipakainya |
| Panduan | Cara menggunakan panel, per topik (`/guide`) |

Deployment yang gagal, di GitHub maupun di server, dijelaskan di halaman aplikasinya beserta buktinya. Padanannya di
terminal: `sudo shiplite explain <nama>`.

Tindakan berisiko meminta kode 2FA lagi. Untuk Variabel dan Perintah, satu kode berlaku 10 menit untuk satu aplikasi.
Pekerjaan panjang tetap berjalan walaupun tab ditutup atau panel dimulai ulang, dan hanya satu pekerjaan berjalan pada
satu waktu. Di server yang dibagi, perintah aplikasi dari ruang yang berbeda dapat berjalan bersamaan.

### Yang tetap di terminal

| Perintah | Alasan |
|---|---|
| Memasang dan memperbarui Shiplite (`shiplite-install.sh`, `panel-deploy`) | Mengganti program yang menjalankan panel itu sendiri |
| Memperbarui Python (`sudo apt update && sudo apt upgrade`) | Python berasal dari paket Ubuntu dan diperbarui bersama sistem operasi |
| `panel-setup-code` | Membuktikan bahwa pembuat admin pertama memang pemilik server |
| Menghubungkan repositori yang sudah memiliki secret deployment (`github-link <nama> <pemilik/repo>`): diisi sendiri, atau tersisa dari aplikasi yang dihapus tanpa secret-nya | Secret itu mungkin masih dipakai server lain, jadi hanya diganti atas izin Anda |
| `agent-access` | Memberi aplikasi lain akses ke agent, jadi sengaja tidak dapat dilakukan dari panel |
| Memulihkan cadangan panel (`backup-restore panel`) | Panel berhenti selama datanya diganti |
| Variabel panel di luar notifikasi (`env panel`, `env-set panel`, `env-unset panel`) | Dapat mengubah program yang dijalankan panel |
| Menghapus panel dan menjalankan perintah di dalamnya (`remove panel`, `exec panel`) | Panel tidak boleh mengubah dirinya sendiri |
| Melihat nilai variabel yang tersimpan (`env <nama>`) | Panel hanya menampilkan nama variabel |
| Perintah aplikasi yang membaca masukan atau berjalan lebih dari 10 menit (`exec <nama>`) | Perintah di panel tidak memiliki masukan dan dihentikan setelah 10 menit |
| Membuka alamat IP atau alamat tunnel panel selama Cloudflare Access aktif (`panel-ip on`, `panel-tunnel on`), dan jalan darurat lain | Lihat bagian Darurat di atas |

`runtime ensure` dan `backup-run` tidak perlu dijalankan sendiri: keduanya dipanggil installer dan jadwal cadangan malam.
Perintah lain di `sudo shiplite help` memiliki padanan di panel, dan keduanya dapat dipakai bergantian.

## Sambungan

Semua sambungan **opsional** dan diatur di halaman **Sambungan**. Shiplite tidak memiliki akun atau layanan pusat: setiap
pemilik server memakai akunnya sendiri, dan token serta kuncinya disimpan di servernya sendiri.

| Sambungan | Gunanya | Tanpa sambungan ini |
|---|---|---|
| GitHub | Mengenali aplikasi, mengisi secret, membuat pull request, dan menampilkan kemajuan build | Secret dan kedua berkas disalin sendiri. Aplikasi yang sudah disiapkan tetap dapat di-deploy |
| Cloudflare DNS | Membuat dan memperbarui catatan DNS domain aplikasi | Catatan DNS dibuat sendiri, di penyedia domain mana pun. Tunnel panel tetap berfungsi, karena tidak memakai akun |
| Penyimpanan cadangan: Cloudflare R2, Backblaze B2, AWS S3, MinIO, atau layanan lain yang kompatibel dengan S3 | Menyimpan cadangan harian yang terenkripsi di luar server, untuk data yang tercantum di `backup` pada `deploy.json` | Aplikasi tetap berjalan, tetapi datanya hanya ada di server itu |
| Telegram | Mengirim peringatan, ringkasan harian, dan alamat panel yang berganti. Tekan **Start** di bot Anda sebelum mengirim pesan uji | Peringatan tetap tampil di **Aktivitas** |
| Discord | Sama dengan Telegram, ke satu kanal lewat webhook | Sama dengan Telegram. Satu saluran sudah cukup |
| Healthchecks.io | Memberi tahu Anda jika seluruh server mati | Peringatan lain tetap berfungsi, tetapi server yang mati total tidak dapat mengabarkannya |

### Domain tanpa Cloudflare

Domain boleh berada di penyedia mana pun. Saat menambah aplikasi, pilih **Manual** pada **Catatan DNS**; tanpa Cloudflare,
hanya itu pilihannya. Lalu buat satu catatan untuk setiap domain di penyedia domain Anda:

| Jenis | Nama | Nilai |
|---|---|---|
| `A` | `toko` untuk `toko.example.com`, atau `@` untuk `example.com` | alamat IPv4 server, mis. `203.0.113.10` |

Hapus catatan `AAAA` dengan nama yang sama jika mengarah ke server lain. Panel menampilkan catatan yang harus dibuat dan
memeriksanya: di langkah terakhir penambahan aplikasi, dan sesudahnya di **Domain › Domain manual** dengan tombol
**Periksa**. Sertifikat HTTPS dibuat otomatis setelah deployment pertama selesai dan catatannya benar. Shiplite tidak
mengubah catatan manual, jadi perbarui sendiri jika alamat server berganti.

Jika Cloudflare terhubung, mode dipilih per domain dan dapat diubah di halaman **Domain**, atau dengan
`sudo shiplite dns-manual <domain>` dan `sudo shiplite dns-auto <domain>`.

## Berbagi server

Satu server dapat dipakai beberapa orang. Setiap orang atau tim mendapat **ruang**: aplikasi, GitHub, Cloudflare,
penyimpanan cadangan, dan notifikasinya sendiri, tanpa melihat milik ruang lain.

- **Memulai:** **Pengaturan › Pengguna › Pakai server ini bersama**. Isi nama ruang dan nama pengguna anggota pertamanya,
  lalu kirimkan undangan yang tampil. Yang sudah ada di server menjadi ruang **Utama**.
- **Peran:** pengelola mengurus server, ruang, anggota, runtime, dan akses panel. Anggota hanya mengurus ruangnya, dan semua
  anggota satu ruang memiliki kuasa yang sama di sana.
- **Jatah RAM dan disk opsional.** Tanpa jatah, semua ruang berbagi RAM dan disk, jadi satu ruang dapat menghabiskannya. CPU
  dibagi rata saat server sibuk. Jatah diatur saat membuat ruang atau sesudahnya, dan dapat dihapus lagi.
- **Domain:** domain yang sama dengan milik ruang lain, di atasnya, atau di bawahnya ditolak. Untuk yang di atas atau di
  bawahnya, pengelola dapat memberi izin per domain; domain yang sama persis tidak pernah dapat dipakai dua ruang.
- **Membekukan ruang** adalah rem darurat: semua yang berjalan di ruang itu langsung dihentikan, dan datanya tetap. Dapat
  dicairkan lagi.
- **Menghapus ruang** membuat cadangan terakhir lebih dahulu, juga dari databasenya, lalu menghapus database itu. Jika ada
  data yang tidak termasuk di dalamnya, tidak ada yang dihapus, kecuali Anda memilih menghapus tanpa cadangan terakhir.
  Cadangan itu berada di folder `spaces/<id ruang lama>/` di penyimpanannya. Untuk memakainya lagi, salin dahulu ke folder
  ruang tujuan, dan atur penyimpanan ruang itu dengan kunci cadangan yang lama. Aplikasi lalu dapat dipulihkan seperti
  biasa; database hanya melalui terminal, selalu sebagai database baru ([engine/README.md](engine/README.md) bagian 7).
- **Anggota keluar:** keluarkan dari halaman ruangnya. Jika ia anggota terakhir, bekukan ruangnya, pindahkan aplikasinya,
  atau hapus ruang itu beserta datanya.

Padanannya di terminal: `sudo shiplite space`, dan `--space <ruang>` pada perintah sambungan serta cadangan
([engine/README.md](engine/README.md) bagian 12).

**Batas kepercayaan.** Berbagilah hanya dengan orang yang saling percaya:

- Pemegang root, termasuk pengelola dengan akses SSH, dapat melihat semuanya: data, variabel, kunci GitHub App, token
  Cloudflare, dan kunci penyimpanan semua ruang. Token bot Telegram dan webhook Discord setiap ruang berada di database
  panel, yang ikut dicadangkan ke penyimpanan ruang Utama, jadi pemegang kunci cadangannya juga dapat membacanya.
  Pengelola juga dapat mengatur ulang akun anggota, lalu masuk sebagai orang itu. Jika itu tidak dapat diterima, gunakan
  server sendiri.
- Panel yang diambil alih dapat bertindak sebagai siapa pun, dan celah pada kernel atau runtime mengenai semua ruang.
- Aplikasi dapat menghubungi port aplikasi lain di dalam server, jadi setiap aplikasi tetap harus memeriksa penggunanya
  sendiri.
- Aplikasi dapat membaca nama, repositori, domain, dan port semua aplikasi di server ini dari berkas sistem, termasuk milik ruang lain.
  Data dan kode aplikasi lain tidak dapat dibaca aplikasi lain; situs statis memang publik.
- Semua ruang memakai satu alamat IP. Penyalahgunaan oleh satu orang dapat membuat server diblokir untuk semua.

**Kembali ke 0.5** aman selama hanya ada ruang Utama. Sesudah memasang 0.5, jalankan
`sudo chmod 755 /srv/apps/*/releases`; tanpa itu, situs statis baru dapat menjawab 403. Jika ada ruang lain, yang paling
aman adalah menyalin datanya ke luar server dan menghapus ruang itu lebih dahulu. Membekukannya dan menghapus akun
anggotanya hanya menutup akses: 0.5 tetap mengirim cadangan malam aplikasi semua ruang, termasuk variabelnya, ke penyimpanan ruang Utama dengan kunci ruang
Utama, dan memakai token Cloudflare ruang Utama untuk semua domain. Langkahnya, termasuk cara menghentikan keduanya, ada
di [engine/README.md](engine/README.md) bagian 8.

## Bahasa dan framework

| Bahasa | Diuji otomatis dari awal sampai akhir | Juga dikenali |
|---|---|---|
| Node | Express | Next.js, Nuxt, SvelteKit, Astro dengan `@astrojs/node`, Fastify, Hono, NestJS, server Node lain |
| Situs statis | Astro | Vite, React, Vue, Svelte, HTML biasa, dan hasil ekspor statis Next.js, Nuxt, dan SvelteKit |
| PHP | Laravel 10, 12, dan 13; CodeIgniter 4; PHP tanpa framework | Symfony, CakePHP, Yii, Slim, dan proyek PHP lain yang memiliki `index.php` |
| Python | Flask | Django, FastAPI; untuk Python lain, perintah menjalankannya diisi sendiri |
| Go | `net/http` | program Go lain |
| Rust | axum | program Rust lain |
| Bun | Hono | Elysia |

- **Diuji otomatis** berarti sebuah proyek contoh dikenali, dibangun, dikirim, dan berjalan sehat tanpa mengubah usulan
  Shiplite (`release/e2e-github.sh`, dengan GitHub tiruan). Laravel memerlukan variabel, minimal `APP_KEY`; panel
  menampilkan petunjuknya.
- **Juga dikenali** berarti Shiplite mengusulkan pengaturannya, tetapi tidak ada uji otomatis dari awal sampai akhir.
  Periksa build dan perintah menjalankannya sebelum memilih **Buat aplikasi**.

### PHP

Proyek PHP apa pun, dengan atau tanpa framework. Laravel hanya salah satunya.

**Berjalan**

- Proyek yang memiliki `index.php`, di folder publik atau di folder utama.
- PHP 8.3 sampai 8.6. Versinya diusulkan dari `composer.json` dan `composer.lock`, dan dapat Anda ganti.

**Berjalan dengan syarat**

- **Aplikasi yang menulis berkas**, seperti unggahan atau SQLite: foldernya didaftarkan sebagai folder data. Folder yang
  dikenali diusulkan otomatis, juga untuk cadangan harian, tetapi tanpa cache, log, dan berkas sementara.
- **`index.php` di folder utama:** berkas lain yang dikirim ke server juga dapat dibuka pengunjung, misalnya `.txt` dan
  `.csv`. Kode PHP, berkas tersembunyi, basis data SQLite, dan berkas `.sql` tidak disajikan. Simpan berkas pribadi di luar
  repositori, atau pindahkan `index.php` dan berkas untuk pengunjung ke folder `public`.
- **Aturan di `.htaccess`** tidak dibaca. Mengirim semua alamat ke `index.php` sudah otomatis; aturan lain dipindahkan ke
  kode aplikasi.
- **Mengirim surat** harus lewat SMTP, misalnya dengan PHPMailer. Fungsi `mail()` gagal, karena server tidak memiliki
  program pengirim surat.

**Belum didukung**

- Aplikasi yang mengubah kodenya sendiri, seperti WordPress dan plugin yang dipasang dari peramban.
- PHP 8.2 dan yang lebih lama.
- Ekstensi di luar daftar di [engine/README.md](engine/README.md) bagian 3, misalnya ionCube dan imagick.

### Bahasa lain

**Berjalan**

- Node 22 dan 24, Python 3.12 dan 3.13, Go, Rust, Bun, dan situs statis.

**Berjalan dengan syarat**

- **Aplikasi yang menulis berkas:** sama seperti PHP, foldernya didaftarkan sebagai folder data.
- **Bahasa yang hasil build-nya satu program**, misalnya Zig: pilih **Program lain**, lalu isi sendiri build, berkas yang
  dikirim, dan perintah menjalankannya. Programnya harus berjalan di Linux x86_64 dan menerima koneksi di `127.0.0.1` pada
  port dari variabel `PORT`.

**Belum didukung**

- Java, Ruby, .NET, Elixir, dan Deno, kecuali hasil build-nya satu program seperti di atas.
- Image Docker, dan beberapa proyek dalam satu repositori. Aplikasinya harus berada di folder utama repositori.

## Database

Aplikasi yang memerlukan PostgreSQL atau MySQL dapat memakai database di server ini (PostgreSQL 16 atau MariaDB 10.11 dari
paket Ubuntu) atau database yang sudah ada di tempat lain. Buka **Database**, atau pilih database saat menambahkan
aplikasi: Shiplite mengisi variabel aplikasinya dan mengetes koneksinya. Untuk satu aplikasi dengan data kecil, SQLite
biasanya sudah cukup. Build di GitHub tidak dapat membaca database di server.

Database ikut dicadangkan:

- Jika penyimpanan cadangan ruangnya sudah diatur, database buatan Shiplite dan database di server ini yang dihubungkan
  dicadangkan setiap hari; yang dihubungkan sebelumnya pun ikut mulai versi ini. Database di layanan lain hanya jika
  dipilih di tab **Cadangan** pada halaman database.
- Memulihkan mengisi database baru, lalu aplikasinya dialihkan ke sana. Database sebelumnya disimpan 7 hari dan dapat
  dipakai kembali. Untuk database yang dihubungkan, siapkan database kosong sebagai tujuan.
- Kata sandi database buatan Shiplite dapat diganti; aplikasinya diisi ulang dan dimulai ulang.
- Menghapus database buatan Shiplite membuat cadangan terakhir lebih dahulu, kecuali dipilih tanpa cadangan. Cadangan itu
  dapat dipulihkan sebagai database baru.
- Satu berkas cadangan paling besar 64 GB. Untuk PostgreSQL 17 dan 18 di layanan lain, pengelola
  server memasang alatnya dari panel atau dengan `sudo shiplite db tools 18`. Versi yang lebih baru belum didukung.
- Saat aplikasi dipindahkan ke ruang lain, databasenya ikut pindah, kecuali jika aplikasi lain juga memakainya. Cadangan
  lama tetap di penyimpanan ruang asal.
- **Di 0.7.0-rc.2 dan 0.6, database tidak dicadangkan.** Menghapus database di 0.7.0-rc.2 juga meninggalkan database
  sebelumnya di server.

Data yang sudah ada dimasukkan di tab **Impor** pada halaman database buatan Shiplite: unggah berkas `.sql`, `.sql.gz`, atau
arsip `pg_dump` (paling besar 100 MB; berkas yang lebih besar lewat terminal), atau salin langsung dari database lain. Isi
yang sekarang digantikan, dan yang lama disimpan 7 hari.

Panel mengirim peringatan jika layanan database berhenti atau kehabisan RAM, jika koneksi satu database hampir mencapai
batasnya, dan jika database yang dihubungkan tidak menjawab.

Dari terminal (kata sandi dan alamat database tidak pernah ditulis sebagai argumen):

```
sudo shiplite db install <postgres|mariadb>   pasang layanan; db uninstall untuk melepasnya
sudo shiplite db list                         database di satu ruang (--space <ruang>)
sudo shiplite db create <nama>                buat database di server ini, lalu tes koneksinya
sudo shiplite db connect <nama>               pakai database yang sudah ada (alamat diketik tanpa tampil)
sudo shiplite db link <nama> <aplikasi>       isi variabel aplikasi; db unlink untuk melepasnya
sudo shiplite db test <nama>                  tes koneksi
sudo shiplite db show <nama> [--show-password]   rincian dan alamat
sudo shiplite db backup <nama>                cadangkan sekarang; db backups <nama> untuk daftarnya
sudo shiplite db verify <nama> [latest|berkas] --key-file <berkas>    periksa cadangan
sudo shiplite db auto-backup <nama> on|off    cadangan harian
sudo shiplite db restore <nama> [latest|berkas] --key-file <berkas>   pulihkan (--as <nama baru>: yang sudah dihapus)
sudo shiplite db import <nama> <berkas>       ganti isinya dengan isi berkas SQL
sudo shiplite db copy <nama>                  ganti isinya dengan salinan dari database lain (alamatnya ditanyakan)
sudo shiplite db previous <nama> [database]   pakai kembali database sebelumnya
sudo shiplite db password <nama>              ganti kata sandi
sudo shiplite db remove <nama>                cadangan terakhir, lalu hapus (--without-backup: tanpa cadangan)
```

## Cadangan dan kunci privatnya

Cadangan dienkripsi di server sebelum dikirim ke penyimpanan. Server hanya memegang **kunci publik**, yang hanya dapat
mengunci. **Kunci privat** dibuat di peramban saat Anda mengatur penyimpanan, ditampilkan sekali, dan tidak pernah
dikirim ke server. Saat memeriksa atau memulihkan, peramban menghitung kunci untuk satu berkas cadangan yang dipilih,
dan hanya kunci berkas itu yang dikirim.

<img src="docs/assets/panel-cadangan.png" alt="Tab Cadangan satu database: hasil cadangan harian, daftar cadangan, tombol Periksa dan Pulihkan" width="720">

- **Melindungi dari:** orang yang mendapat isi bucket atau kunci aksesnya, orang yang mengambil disk server dan ingin
  membuka cadangan lama, isi log, dan perantara di jalur ke panel (termasuk Cloudflare pada pintu tunnel dan domain),
  sejauh kunci privatnya.
- **Tidak melindungi dari:** panel yang sudah diambil alih. Halaman tempat Anda mengetik kunci privat dikirim oleh panel
  itu sendiri, jadi halaman yang diubah penyerang dapat mencurinya. Jika Anda mencurigai panel, pulihkan lewat terminal
  dengan `sudo shiplite backup-restore`.
- **Kunci privat yang hilang tidak dapat diganti.** Cadangan yang dibuat dengan kunci itu tidak dapat dibuka oleh siapa
  pun. Simpan di pengelola kata sandi, jangan di server.

Peramban harus mendukung X25519 di WebCrypto. Jika tidak, panel menampilkan perintah terminal sebagai gantinya.

## Jika panel diambil alih

Panel dapat mengurus seluruh aplikasi, di semua ruang, jadi perlakukan aksesnya seperti akses ke server. Kode 2FA menahan sesi yang
dicuri dan laptop yang tertinggal dalam keadaan masuk. Kode itu **tidak** menahan penyerang yang menguasai proses panel,
karena panel sendiri yang memeriksanya.

| Penyerang yang menguasai proses panel | |
|---|---|
| **Dapat** | menghapus aplikasi beserta datanya; mendaftarkan aplikasi baru dan membuat kunci deployment baru, yang tetap berlaku setelah panel dipulihkan; membaca data dan variabel semua aplikasi lewat Perintah; mengubah variabel dan menjalankan kode sebagai user setiap aplikasi; mengalihkan cadangan berikutnya ke penyimpanan dan kunci miliknya; memindahkan domain; mengganti token Cloudflare; memutus sambungan; mengganti secret deployment dan membuat pull request di repositori yang dipilih; mengambil kunci GitHub App saat Anda menghubungkan GitHub; mengubah alamat panel dan mematikan Cloudflare Access; menambah pengguna panel; mengirim halaman palsu yang mencuri kata sandi atau kunci privat |
| **Tidak dapat, selama kernel dan agent tidak punya celah** | menjalankan perintah bebas sebagai root; membaca token Cloudflare, kunci penyimpanan, dan kunci GitHub App yang sudah tersimpan; membuka cadangan lama tanpa kunci privatnya; menghapus jejak di journald (`journalctl -t shiplite-agent`) |

Yang mengurangi risikonya: pasang Cloudflare Access di depan domain panel, atau tutup semua pintu dan buka panel hanya
lewat terowongan SSH. Aplikasi lain di server tidak mendapat kuasa panel. Kecuali yang Anda beri `agent-access`: aplikasi
itu tidak dapat memakai operasi admin (menghapus aplikasi, menjalankan perintah, mengatur cadangan) atau mengubah variabel
panel, tetapi dapat membaca log dan mengubah variabel aplikasi lain, memulai ulang dan mengembalikan versi semua aplikasi,
serta mengubah domain, Access, pintu IP, dan tunnel panel. Di server yang dibagi, aplikasi itu hanya menjangkau aplikasi
di ruangnya sendiri dan tidak dapat mengubah akses panel. Beri `agent-access` hanya ke aplikasi yang Anda percayai seperti panel itu
sendiri.

**Setelah kejadian**, memasang ulang panel saja belum cukup. Periksa juga dari terminal server:

- `sudo journalctl -t shiplite-agent -t shiplite-job -t shiplite`: semua perubahan yang dilakukan lewat panel. Untuk
  GitHub, catatannya menyebut App yang dihubungkan beserta pemiliknya, dan ID serta nama repositori yang menerima kunci
  deployment.
- `sudo cat /home/deploy/.ssh/authorized_keys`: setiap baris adalah kunci deployment yang masih berlaku, dengan nama
  aplikasinya di ujung baris. Hapus aplikasi yang tidak Anda kenal (`sudo shiplite remove <nama>`) dan ganti kunci yang
  lain (`sudo shiplite register <nama> --rotate-key`, lalu tempelkan ke secret `DEPLOY_SSH_KEY` di GitHub).
- **Kunci GitHub App**, jika GitHub pernah dihubungkan: anggap sudah diketahui. Panel tidak dapat membaca kunci yang sudah
  tersimpan. Namun, saat GitHub dihubungkan, kode sekali pakai dari GitHub melewati panel, dan siapa pun yang memegang kode
  itu dapat menukarnya dengan kunci App. Penyerang juga dapat memutus sambungan supaya Anda menghubungkannya lagi. Dengan
  kunci itu ia dapat menulis ke semua repositori yang dipilih, dari mana pun. Memutus sambungan di panel saja tidak
  mencabutnya:
  1. Hapus setiap App Shiplite di GitHub: **Settings › Developer settings › GitHub Apps**, pilih App-nya, lalu
     **Advanced › Delete GitHub App**. Untuk organisasi, mulai dari **Settings** organisasi itu.
  2. Di repositori yang dipilih, periksa commit, workflow, dan pull request yang tidak Anda kenal, lalu ganti semua secret
     lain di sana.
  3. Setelah panel dipasang ulang, putuskan sambungan lama di **Sambungan › GitHub**, lalu hubungkan lagi.
  4. Jalankan `sudo shiplite list` dan periksa kolom **REPOSITORI** untuk setiap aplikasi. Kunci baru dikirim ke repositori
     itu, dan penyerang dapat mengarahkannya ke repositori lain. Jika tidak sesuai, perbaiki dahulu dengan
     `sudo shiplite github-link <nama> <pemilik/repo>`.
  5. Setelah semuanya benar, pilih **Perbarui sambungan GitHub** di tab **Pengaturan** halaman setiap aplikasi;
     `DEPLOY_SSH_KEY` di GitHub ikut diperbarui.
- `sudo ls -l /var/spool/cron/crontabs`: Shiplite tidak pernah membuat crontab. Berkas bernama `app-<nama>` berarti
  sebuah aplikasi memasang jadwalnya sendiri, yang tetap berjalan setelah aplikasi itu di-deploy ulang. Lihat isinya, lalu
  hapus dengan `sudo crontab -r -u app-<nama>`.
- `sudo ls -l /var/lib/systemd/linger`: berkas bernama `app-<nama>` berarti sebuah aplikasi menyalakan layanan pengguna
  (`systemd --user`) miliknya sendiri, dan proses di dalamnya tetap berjalan setelah aplikasi itu di-deploy ulang.
  Matikan dengan `sudo loginctl disable-linger app-<nama>`, lalu `sudo loginctl terminate-user app-<nama>`.
- `sudo shiplite env <nama> --keys` untuk setiap aplikasi, termasuk `panel`: variabel yang tidak Anda kenal, terutama
  `NODE_OPTIONS` dan `LD_PRELOAD`, dapat memuat kode lain setiap kali aplikasi dimulai. Hapus dengan
  `sudo shiplite env-unset <nama> <VARIABEL>`.
- `sudo shiplite panel-url` dan `sudo shiplite backup-status`: alamat panel serta tujuan cadangan masih milik Anda.
- Semua sesi dan perangkat tepercaya: jalankan `sudo shiplite panel-user reset <nama>` untuk setiap pengguna panel, lalu
  selesaikan penyiapan ulangnya, karena sesi dan perangkat tepercaya pengguna itu baru berakhir saat itu. Hapus pengguna
  yang tidak Anda kenal di **Pengaturan › Pengguna**.
- Pengguna panel, token Cloudflare, kunci penyimpanan, token bot Telegram, webhook Discord, dan semua nilai variabel
  aplikasi: anggap sudah diketahui, lalu ganti.

## Dokumentasi

- [engine/README.md](engine/README.md): server, `deploy.json`, perintah, backup, DNS.
- [panel/README.md](panel/README.md): panel web.

## Lisensi

MIT, lihat [LICENSE](LICENSE).
