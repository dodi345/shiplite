# Catatan pembaruan

Yang perlu diketahui saat memperbarui dari versi yang disebut. Jika melompati beberapa versi, baca juga bagian di atasnya.

## Dari 0.8

- **Satu repositori dapat berisi beberapa aplikasi**, dan aplikasi dapat berbagi satu domain:
  [Aplikasi](applications.md#beberapa-aplikasi-dalam-satu-repositori). Aplikasi yang sudah ada tidak berubah: `deploy.json`,
  workflow, dan secret-nya tetap, dan tidak ada yang dimulai ulang.
- **Kembali ke 0.8** tidak menghentikan aplikasi. Alamatnya tetap dijawab, juga di domain bersama. Namun, selama di sana jangan
  men-deploy atau mengembalikan versi aplikasi mana pun yang berbagi domain: upayanya gagal, dan perintah `release` dapat
  terlanjur mengubah database.
  Rinciannya di [referensi engine](../engine/README.md) bagian 8.

## Dari 0.7

- **Deployment yang gagal kini dijelaskan**, di GitHub maupun di server: di halaman aplikasi, di notifikasi, dan dengan
  `sudo shiplite explain <nama>`. Untuk aplikasi yang terhubung ke GitHub, server menanyakan hasil build setiap 5 menit.
- **Perintah terminal dan opsinya berbahasa Inggris.** `sudo shiplite periksa` menjadi `sudo shiplite check`; nama lamanya tetap
  berfungsi. Beberapa opsi `db` berganti nama; lihat `sudo shiplite help`.
- **Log deployment tidak lagi berwarna.** Karakter kendali terminal dari aplikasi dibuang demi keamanan.

## Dari 0.6.1

- **Database dapat dibuat dan dihubungkan dari panel**, dan ikut dicadangkan: [Database](database.md). Tidak ada layanan database
  yang dipasang sebelum Anda memintanya, dan tidak ada aplikasi yang dimulai ulang.

## Dari 0.6.0

Di semua server:

- **Pengaturan pembaruan otomatis berubah.** Jika pembaruan otomatis menyala, pembaruan keamanan Ubuntu dan paket PHP
  mulai sekarang selalu termasuk. Image sebagian penyedia VPS tidak menyertakan pembaruan keamanan; di sana, paket kini mulai
  terpasang sendiri. Jika pembaruan otomatis mati, Shiplite membiarkannya mati, dan `sudo shiplite check` menampilkan
  perintah untuk menyalakannya. Cara mematikannya: [referensi engine](../engine/README.md) bagian 11.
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
    ([daftar yang tersedia](../engine/README.md), bagian 3).
  - Baris cron buatan sendiri yang memakai `/opt/runtimes/php/8.6/php` perlu diganti menjadi `/usr/bin/php8.6`.

Sejak aplikasinya pindah:

- **Galat PHP tidak lagi tampil di halaman.** Halaman yang gagal menjawab 500, jadi deployment yang dahulu lolos dapat
  ditolak. Penyebabnya ada di tab **Log**; sebagian framework menulisnya ke folder data, misalnya `storage/logs` di Laravel.
- **Folder data dapat tertutup jika folder publik aplikasinya adalah folder utama.** Pengunjung hanya dapat membuka folder
  yang namanya menunjukkan isi untuk pengunjung, misalnya `uploads` atau `foto`; `data` dijawab 404. Aturan ini juga berlaku
  untuk folder data yang ditautkan dari folder publik, tetapi `public/storage` milik Laravel tetap terbuka. `.htaccess` yang
  menolak semua orang kini ikut menutup folder data, apa pun namanya. Log deployment menyebut hasilnya. Untuk membuka folder
  yang tertutup karena namanya, ganti nama itu, lalu pindahkan sendiri berkasnya.
- **Berkas PHP di folder data tidak lagi dijalankan** melalui alamatnya.
- **Di seluruh folder publik, basis data SQLite, berkas `.sql` dan `.inc`, salinan kode seperti `.php.bak`, dan `deploy.json`
  tidak lagi dapat diunduh.**

**Kembali ke 0.6.0** tidak menghentikan aplikasi yang berjalan, tetapi ada batasnya:

- **Sebagian aplikasi tidak dicadangkan, tanpa peringatan:** yang memakai `path_param`, atau yang folder datanya bertingkat,
  berhuruf besar, atau juga ada di `package`.
- **Aplikasi PHP yang di-deploy lagi di 0.6.0 kehilangan perlindungan folder datanya.** Aplikasi dengan PHP 8.3 sampai 8.5
  tidak dapat di-deploy.

Langkahnya ada di [referensi engine](../engine/README.md) bagian 8.

## Dari 0.5

- **Mulai ulang setiap aplikasi satu kali** setelah memperbarui. Aplikasi yang sedang berjalan baru terpisah dari aplikasi
  lain, dan baru dihitung dalam jatah ruangnya, setelah dimulai ulang. `sudo shiplite space list` menyebut aplikasi yang
  belum; pilih **Mulai ulang** di halaman aplikasinya, atau jalankan `sudo shiplite restart <nama>`. Di server yang dibagi,
  halaman **Pemakaian** juga menampilkan aplikasi itu beserta tombolnya.
- **Aplikasi hanya melihat foldernya sendiri.** Aplikasi yang membaca folder aplikasi lain di `/srv/apps` mendapat galat
  setelah dimulai ulang.
- **Aplikasi dimulai sesudah database di server yang sama** saat server menyala: PostgreSQL, MySQL, MariaDB, atau Redis dari
  paket Ubuntu. Hal yang sama berlaku untuk worker.
- **Semua pengguna yang sudah ada menjadi pengelola server**, karena itu kuasa mereka selama ini. Sebelum
  [berbagi server](sharing.md), periksa daftarnya di **Pengaturan › Pengguna**.
- Selama server tidak dibagi, tampilan panel dan perintah terminal tetap sama.

**Kembali ke 0.5** aman selama hanya ada ruang Utama. Sesudah memasang 0.5, jalankan
`sudo chmod 755 /srv/apps/*/releases`; tanpa itu, situs statis baru dapat menjawab 403. Jika ada ruang lain, yang paling
aman adalah menyalin datanya ke luar server dan menghapus ruang itu lebih dahulu. Membekukannya dan menghapus akun
anggotanya hanya menutup akses: 0.5 tetap mengirim cadangan malam aplikasi semua ruang, termasuk variabelnya, ke penyimpanan ruang Utama dengan kunci ruang
Utama, dan memakai token Cloudflare ruang Utama untuk semua domain. Langkahnya, termasuk cara menghentikan keduanya, ada
di [referensi engine](../engine/README.md) bagian 8.

## Dari 0.4

- **Aplikasi yang sudah ada tetap di-deploy seperti biasa**, tanpa mengubah repositori atau secret-nya. Jika ingin, hubungkan
  dengan repositorinya: hubungkan GitHub di **Sambungan › GitHub**, lalu jalankan
  `sudo shiplite github-link <nama> <pemilik/repo>`. Setelah itu, **Perbarui sambungan GitHub** di **Pengaturan** aplikasi
  langsung memperbarui secret di GitHub, jadi tidak ada yang perlu disalin.
- **Variabel `PORT` diisi otomatis** mulai deployment berikutnya, sesuai `port` di `deploy.json`. Nilai `PORT` yang Anda isi
  sendiri tetap didahulukan, termasuk yang kosong.
- **Semua sambungan ada di halaman Sambungan**: GitHub, Cloudflare, penyimpanan cadangan, dan notifikasi. Menu
  **Pengaturan › Notifikasi** pindah ke **Sambungan › Notifikasi**; ringkasan harian tetap di **Pengaturan**.

## Dari 0.3

- **Memulihkan cadangan menunggu pencadangan yang sedang berjalan** paling lama 60 detik, lalu berhenti tanpa mengubah apa
  pun. Mulai ulang dan perubahan variabel juga menunggu deployment aplikasi yang sama.
- **Cadangan lama yang memuat symlink ke luar foldernya ditolak saat dipulihkan.** Cadangan baru melewati symlink seperti
  itu dan mencatat peringatan.
- **`shiplite register panel` ditolak** jika panel sudah terpasang, karena panel tidak memakai kunci deployment. Perbarui
  panel dengan `sudo shiplite panel-deploy`.
- **Mengubah variabel dari panel meminta kode 2FA.** Aplikasi dengan `agent-access` tidak lagi dapat mengubah variabel
  panel.
- **Mendaftarkan lagi nama yang pernah dihapus tanpa `--purge`** memakai data dan `.env` lama, dan aplikasinya dianggap
  belum pernah di-deploy.
