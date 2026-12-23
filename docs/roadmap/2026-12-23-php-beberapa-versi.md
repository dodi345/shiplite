# Beberapa versi PHP berdampingan (rancangan teknis)

Status: **disetujui pemilik 2026-12-23.** Ditulis 2026-12-23, sesudah aplikasi Laravel 10 pertama gagal di-deploy dari panel.
Rilis sasaran: `v0.6.1`, sebelum Fase 4 (database, `v0.7.0`).

## Tujuan

Aplikasi PHP berjalan dengan versi PHP yang didukungnya, dan panel memilih versi itu tanpa bertanya.

**Bukan tujuan v0.6.1:** PHP 8.2 ke bawah (dukungan keamanan 8.2 berakhir 31 Desember 2026), WordPress, Laravel Octane, dan
ekstensi pilihan pengguna.

## Masalah yang ditemukan

| Temuan | Akibat |
|---|---|
| Shiplite hanya menyediakan PHP 8.6 | Menurut dokumentasi Laravel, hanya Laravel 13 yang mendukungnya. Laravel 10: 8.1–8.3, 11: 8.2–8.4, 12: 8.2–8.5 |
| Versi dipilih dari `composer.json` saja | `^8.1` dianggap cocok dengan 8.6, walaupun `composer.lock` berisi pustaka yang berhenti di 8.4 |
| Laravel 10 di PHP 8.6 | Pemasangan dapat dipaksa dan migrasi lolos, tetapi setiap halaman yang memakai sesi berisi "Server Error" |
| Pesan galat PHP tampil di halaman | PHP berjalan tanpa `php.ini`, jadi `display_errors` menyala. Pengunjung melihat lokasi berkas, dan halaman yang rusak tetap menjawab `200`, sehingga lolos pemeriksaan kesehatan |
| Alamat kesehatan selalu `/up` | Alamat itu baru ada sejak Laravel 11. Di Laravel 10 jawabannya 404 dan deployment dibatalkan |

## Pendekatan yang dipertimbangkan

1. **PHP-FPM dari `packages.sury.org`, untuk semua versi.** *(Dipilih.)* Pengelolanya sama dengan paket PHP resmi Debian dan
   Ubuntu. Semua versi dapat dipasang berdampingan dan mendapat pembaruan keamanan.
2. **PHP-FPM hanya untuk 8.3–8.5, FrankenPHP tetap untuk 8.6.** Perubahannya lebih sedikit, tetapi ada dua cara menjalankan PHP yang
   harus diuji dan dirawat, dan 8.6 tetap berupa unduhan 171 MB.
3. **Membangun FrankenPHP sendiri untuk setiap versi.** Cara menjalankannya tidak berubah, tetapi setiap perbaikan keamanan PHP harus
   kita bangun dan terbitkan sendiri.
4. **Berkas siap pakai dari static-php.dev.** Tertinggal enam rilis (8.4.23, sedangkan yang terbaru 8.4.29).

`ppa:ondrej/php` tidak dipakai: halamannya menyatakan PPA itu dibekukan dan pindah ke `packages.sury.org`.

## Hasil percobaan

Di container Ubuntu 24.04, dengan aplikasi Laravel 10 sungguhan dan MariaDB:

| | PHP 8.6 sekarang (FrankenPHP) | PHP 8.4 (FPM dan Caddy kecil) |
|---|---|---|
| Halaman depan, masuk, daftar | Server Error | normal |
| PDF (mPDF) dan Excel | berjalan | berjalan |
| Unduhan | 171 MB | 7 MB; 24,5 MB untuk 8.3–8.6 sekaligus |
| RAM milik proses, belum ada pengunjung | 35 MB | 17 MB |
| RAM milik proses, sesudah 10 permintaan bersamaan | 54 MB | 83 MB, turun lagi saat sepi |

Di PHP 8.3 bawaan Ubuntu, halaman yang sama juga normal.

## Keputusan

### 1. Versi

- Tersedia: **8.3, 8.4, 8.5, 8.6**. Hanya versi yang dipakai aplikasi yang dipasang, saat aplikasinya ditambahkan.
- Ekstensi yang ikut: bcmath, curl, gd, intl, mbstring, mysql, pgsql, sqlite3, xml, zip, redis, dan opcache.

### 2. Sumber paket

- Kunci repositori diunduh dengan checksum yang dikunci di Shiplite.
- Aturan apt membuat repositori itu hanya dipakai untuk `php-common`, `php8.*`, dan `libpcre2-8-0`. Yang terakhir adalah satu-satunya
  pustaka Ubuntu yang ikut diganti, karena paket PHP itu memerlukan versi yang lebih baru.
- Layanan `phpX.Y-fpm` bawaan paket dimatikan sebelum pemasangan, karena berjalan dengan pengguna bersama.
- Pembaruan keamanan otomatis mencakup paket PHP dari repositori itu. Sesudahnya `needrestart` dari Ubuntu memulai ulang aplikasi yang
  memakainya. `shiplite periksa` menyebut aplikasi yang masih memakai PHP lama.
- **Ditemukan saat pembuktian:** image Ubuntu dari sebagian penyedia VPS mematikan pembaruan keamanan otomatis, dan Shiplite tidak
  menyadarinya. Jika pembaruan otomatis dinyalakan, Shiplite memastikan pembaruan keamanan termasuk, dan `periksa` memeriksanya.

### 3. Menjalankan aplikasi

- Setiap aplikasi tetap satu layanan `app@<nama>` dengan pengguna, isolasi, port, dan batas RAM yang sama. Di dalamnya ada PHP-FPM
  milik aplikasi itu dan Caddy kecil yang mendengarkan di `127.0.0.1`.
- Jika salah satunya berhenti, layanannya dimulai ulang seluruhnya. Dalam percobaan, proses yang tersisa masih menjawab `200` sesudah
  induk PHP-FPM mati, jadi hal ini harus dijaga dan diuji.
- Jumlah proses PHP dihitung dari batas RAM aplikasi (`memory`), dan berkurang sendiri saat sepi.
- Permintaan yang sedang berjalan diselesaikan dahulu saat aplikasi dihentikan atau dimulai ulang.
- Aplikasi menerima keterangan `https` dan alamat pengunjung yang sebenarnya tanpa pengaturan proksi di kodenya, jadi peringatan
  tentang `trustProxies` tidak diperlukan lagi.
- Worker dan perintah rilis memakai `php` dengan versi yang sama.
- Berkas yang diperlukan untuk menjalankannya disimpan di folder rilis aplikasi, jadi aplikasi tetap berjalan jika Shiplite dikembalikan
  ke 0.6.0.

### 4. Pengaturan PHP

- `display_errors` mati dan `log_errors` menyala: galat masuk ke log aplikasi, bukan ke halaman. Karena itu halaman yang rusak menjawab
  500 dan deployment-nya dibatalkan.
- Unggahan sampai 20 MB (bawaan PHP hanya 2 MB).
- Folder `php_ini` dari `deploy.json` tetap berlaku dan dapat mengubahnya.

### 5. Memilih versi dan alamat kesehatan

- Panel membaca `composer.json`, `composer.lock`, dan versi Laravel, lalu memilih versi tertinggi yang diterima ketiganya. Tanpa
  `composer.lock` diusulkan versi tertinggi kedua yang diterima, karena kecocokan pustaka dengan versi terbaru tidak dapat diperiksa. Untuk
  Laravel dipakai tabel dukungan resminya.
- Jika tidak ada versi yang cocok, panel menyebut pustaka yang membatasinya **sebelum** pull request dibuat.
- Versinya dapat diganti di langkah pengaturan.
- Laravel 11 ke atas memakai `/up` jika rute itu ada di `bootstrap/app.php`. Selain itu dipakai `/`.
- Laravel yang dukungan keamanannya sudah berakhir (10 dan 11) mendapat pemberitahuan, bukan larangan.

### 6. Aplikasi PHP yang sudah berjalan

- Tetap memakai FrankenPHP sampai deployment berikutnya, lalu pindah sendiri. `deploy.json` tidak perlu diubah.
- FrankenPHP dihapus jika tidak ada lagi yang memakainya.
- `deploy.yml` tidak berubah.

### 7. Proyek PHP apa pun

Shiplite tidak terikat pada Laravel. Aplikasi PHP tanpa framework, CodeIgniter, Symfony, Yii, CakePHP, dan Slim berjalan dengan cara yang
sama. Yang tidak dapat berjalan disebut sebelum pull request dibuat, bukan sesudah deployment gagal.

- Kode aplikasi hanya dapat dibaca. Folder yang ditulis aplikasi, misalnya `uploads`, `writable`, atau `public/uploads`, dikenali dan
  diusulkan sebagai folder bersama. Ini berlaku untuk semua bahasa.
- Berkas `.php` di folder unggahan tidak dijalankan.
- `.htaccess` milik Apache tidak dibaca. Pengalihan ke `index.php` sudah berlaku tanpa berkas itu; aturan lain disebut.
- Belum didukung: WordPress dan aplikasi lain yang mengubah kodenya sendiri, PHP 8.2 ke bawah, dan ekstensi di luar daftar.

## Hasil pembuktian (2026-12-23)

Di container Ubuntu 24.04 dengan systemd, memakai unit `app@.service` dari 0.6:

| Yang dibuktikan | Hasil |
|---|---|
| Dua proses dalam satu layanan | Induk PHP-FPM atau Caddy dimatikan paksa: layanan pulih sendiri dalam sekitar 6 detik |
| Berhenti dengan rapi | Permintaan 4 detik yang sedang berjalan selesai dengan 200 saat aplikasi dimulai ulang |
| Isolasi 0.6 | PHP berjalan tanpa hak root, tidak melihat aplikasi lain, dan tidak dapat menulis ke kodenya |
| Galat | Halaman yang galat menjawab 500; pesannya hanya ada di journald |
| Aturan apt | Dari 70 paket, hanya `libpcre2-8-0` milik Ubuntu yang diganti. git, grep, dan Caddy tetap berjalan |
| Pembaruan otomatis | Paket PHP diperbarui dan aplikasi dimulai ulang sendiri; 1 dari 177 permintaan gagal |
| Dua versi bersamaan | Aplikasi PHP 8.3 dan 8.4 berjalan berdampingan |
| Unggahan | 15 MB diterima, 22 MB ditolak |

## Selesai kalau

- Aplikasi Laravel 10, 12, dan 13 di-deploy dari panel tanpa mengubah versi dengan tangan, dan halamannya diperiksa isinya, bukan hanya
  angka jawabannya.
- Aplikasi yang sengaja dibuat galat tidak lolos deployment, dan galatnya hanya ada di log.
- Pembaruan dari `v0.6.0` dengan aplikasi PHP 8.6 yang sedang berjalan, dan jalan kembalinya, lolos uji.
- Aplikasi yang memicu rancangan ini berjalan di server pemilik, sesudah databasenya tersedia.

## Risiko

| Risiko | Penanganan |
|---|---|
| `libpcre2-8-0` dipakai banyak program Ubuntu, dan pembaruannya kini datang dari repositori itu | Diuji bersama git, grep, dan Caddy, dan termasuk dalam pembaruan otomatis |
| Repositori pihak ketiga berpindah lagi atau tidak dapat dihubungi | Alamat dan kuncinya ada di satu tempat. Aplikasi yang sudah berjalan tidak terpengaruh. Uji rilis memasang dari sana |
| Aplikasi lama bergantung pada fungsi khusus FrankenPHP | Dicari saat repositori dibaca, dan disebut sebagai peringatan |
| Aplikasi ramai memerlukan RAM lebih besar daripada sekarang | Jumlah proses dibatasi oleh `memory`, dan kelebihan permintaan mengantre |

## 8. Yang berubah saat pengerjaan

- **Repositori PHP tetap terpasang** selama masih ada paket darinya, misalnya `libpcre2-8-0` setelah versi PHP terakhir dihapus. Tanpa sumber itu, pustaka tersebut tidak mendapat pembaruan keamanan. Versinya tidak diturunkan, karena program lain dapat terganggu.
- **Tanpa `composer.lock`, versi yang diusulkan adalah yang tertinggi kedua.** Kecocokan pustaka tidak dapat diperiksa, dan sebagian belum mendukung versi terbaru.
- **Folder data boleh bertingkat**, dan satu aturan menentukan mana yang dapat dibuka pengunjung (`engine/README.md` bagian 3). Kode PHP di dalamnya tidak pernah dijalankan. Basis data SQLite, cadangan SQL, dan salinan kode PHP tidak pernah disajikan.
- **Aturan apt mencakup semua paket PCRE2** (`libpcre2-*`), bukan hanya `libpcre2-8-0`. Di server yang memiliki `libpcre2-dev`, PHP tidak dapat dipasang jika hanya satu paketnya yang diganti. Paket yang belum terpasang tidak ditambahkan.
- **Field baru `path_param`** untuk aplikasi PHP lama yang membaca alamat dari `index.php?url=…`.
- **Folder data yang diusulkan ikut diusulkan untuk cadangan harian**, tanpa cache dan log. Basis data SQLite di dalamnya disalin dengan aman walaupun aplikasi sedang menulis.
