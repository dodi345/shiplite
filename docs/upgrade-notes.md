# Catatan pembaruan

Halaman ini memuat hal yang perlu diketahui saat memperbarui dari versi yang disebutkan. Jika Anda melewati beberapa versi, baca
juga bagian di atasnya.

## Dari 0.8

- **Satu repositori dapat berisi beberapa aplikasi**, dan beberapa aplikasi dapat berbagi satu domain:
  [Aplikasi](applications.md#beberapa-aplikasi-dalam-satu-repositori). Aplikasi yang sudah ada tidak berubah: `deploy.json`,
  workflow, dan secret-nya tetap sama, dan tidak ada aplikasi yang dimulai ulang.
- **Kembali ke 0.8** tidak menghentikan aplikasi. Alamat aplikasi tetap dapat dibuka, termasuk di domain bersama. Namun, selama
  menggunakan 0.8, jangan men-deploy atau mengembalikan versi aplikasi mana pun yang berbagi domain. Upaya tersebut akan gagal,
  dan perintah `release` mungkin sudah terlanjur mengubah database. Rinciannya tersedia di
  [referensi engine](../engine/README.md) bagian 8.

## Dari 0.7

- **Penyebab deployment yang gagal kini dijelaskan**, baik di GitHub maupun di server. Penjelasannya tampil di halaman aplikasi, di
  notifikasi, dan melalui `sudo shiplite explain <nama>`. Untuk aplikasi yang terhubung ke GitHub, server menanyakan hasil build
  setiap 5 menit.
- **Perintah terminal dan opsinya kini berbahasa Inggris.** `sudo shiplite periksa` menjadi `sudo shiplite check`, tetapi nama
  lamanya tetap berfungsi. Beberapa opsi `db` berganti nama; lihat `sudo shiplite help`.
- **Log deployment tidak lagi berwarna.** Karakter kendali terminal dari aplikasi dihapus demi keamanan.

## Dari 0.6.1

- **Database dapat dibuat dan dihubungkan dari panel**, dan ikut dicadangkan: [Database](database.md). Layanan database tidak
  dipasang sebelum Anda memintanya, dan tidak ada aplikasi yang dimulai ulang.

## Dari 0.6.0

Di semua server:

- **Pengaturan pembaruan otomatis berubah.** Jika pembaruan otomatis aktif, pembaruan keamanan Ubuntu dan paket PHP kini selalu
  disertakan. Image dari sebagian penyedia VPS tidak menyertakan pembaruan keamanan; pada server tersebut, paket kini mulai
  dipasang secara otomatis. Jika pembaruan otomatis tidak aktif, Shiplite tidak mengaktifkannya, dan `sudo shiplite check`
  menampilkan perintah untuk mengaktifkannya. Cara menonaktifkannya tersedia di [referensi engine](../engine/README.md) bagian 11.
- **Halaman Cadangan menampilkan folder data yang tidak ikut dicadangkan**, yaitu folder yang belum tercantum di `backup` pada
  `deploy.json`. Isi `backup` pada aplikasi yang sudah ada tidak diubah.
- **Database SQLite di dalam folder yang dicadangkan kini disalin dengan aman** meskipun aplikasi sedang menulis data. Database
  yang tidak ikut dicadangkan ditampilkan di halaman Cadangan, dan nama aplikasinya disebutkan di ringkasan harian.
- **Cadangan yang terlalu besar ditolak sebelum disalin,** sehingga tidak lagi memenuhi disk server terlebih dahulu.

Di server yang menggunakan PHP:

- **Aplikasi PHP dapat menggunakan PHP 8.3, 8.4, 8.5, atau 8.6**, termasuk secara berdampingan di satu server. Pasang versi yang
  diperlukan di halaman **Runtime**.
- **Paket PHP kini berasal dari packages.sury.org.** Paket tersebut disertai pustaka `libpcre2-8-0` yang lebih baru daripada versi
  Ubuntu, dan needrestart, yang memulai ulang aplikasi dan layanan lain setelah pembaruan otomatis.
- **Aplikasi yang sudah ada beralih ke PHP-FPM pada deployment atau rollback berikutnya,** bukan saat Shiplite diperbarui. Setelah
  aplikasi terakhir beralih, FrankenPHP dihapus dari server. Periksa dua hal berikut terlebih dahulu:
  - Ekstensi seperti imagick, ldap, memcached, ssh2, tidy, xlswriter, dan yaml tidak tersedia lagi
    ([daftar yang tersedia](../engine/README.md), bagian 3).
  - Baris cron yang Anda buat dan menggunakan `/opt/runtimes/php/8.6/php` perlu diganti menjadi `/usr/bin/php8.6`.

Setelah aplikasi beralih:

- **Kesalahan PHP tidak lagi ditampilkan di halaman.** Halaman yang gagal memberikan respons 500, sehingga deployment yang
  sebelumnya berhasil dapat ditolak. Penyebabnya tersedia di tab **Log**. Sebagian framework menulisnya ke folder data, misalnya
  `storage/logs` di Laravel.
- **Folder data dapat tertutup jika folder publik aplikasi adalah folder utama.** Pengunjung hanya dapat membuka folder yang
  namanya menunjukkan isi untuk pengunjung, misalnya `uploads` atau `foto`; permintaan ke `data` dijawab dengan 404.
  - Aturan ini juga berlaku untuk folder data yang ditautkan dari folder publik, tetapi `public/storage` milik Laravel tetap
    terbuka.
  - `.htaccess` yang menolak semua pengunjung kini ikut menutup folder data, apa pun namanya.
  - Log deployment menampilkan hasilnya. Untuk membuka folder yang tertutup karena namanya, ganti nama folder tersebut, lalu
    pindahkan berkasnya secara manual.
- **Berkas PHP di folder data tidak lagi dijalankan** melalui alamatnya.
- **Di seluruh folder publik, database SQLite, berkas `.sql` dan `.inc`, salinan kode seperti `.php.bak`, dan `deploy.json` tidak
  lagi dapat diunduh.**

**Kembali ke 0.6.0** tidak menghentikan aplikasi yang berjalan, tetapi memiliki batasan berikut:

- **Sebagian aplikasi tidak dicadangkan, tanpa peringatan:** aplikasi yang menggunakan `path_param`, atau yang folder datanya
  bertingkat, menggunakan huruf besar, atau juga tercantum di `package`.
- **Aplikasi PHP yang di-deploy lagi di 0.6.0 kehilangan perlindungan folder datanya.** Aplikasi dengan PHP 8.3 sampai 8.5 tidak
  dapat di-deploy.

Langkah-langkahnya tersedia di [referensi engine](../engine/README.md) bagian 8.

## Dari 0.5

- **Mulai ulang setiap aplikasi satu kali** setelah memperbarui. Aplikasi yang sedang berjalan baru terpisah dari aplikasi lain,
  dan baru dihitung dalam jatah ruangnya, setelah dimulai ulang. `sudo shiplite space list` menampilkan aplikasi yang belum
  dimulai ulang. Pilih **Mulai ulang** di halaman aplikasi tersebut, atau jalankan `sudo shiplite restart <nama>`. Di server yang
  digunakan bersama, halaman **Pemakaian** juga menampilkan aplikasi tersebut beserta tombolnya.
- **Aplikasi hanya dapat melihat foldernya sendiri.** Aplikasi yang membaca folder aplikasi lain di `/srv/apps` akan mengalami
  kesalahan setelah dimulai ulang.
- **Aplikasi dimulai setelah database di server yang sama** saat server dinyalakan: PostgreSQL, MySQL, MariaDB, atau Redis dari
  paket Ubuntu. Hal yang sama berlaku untuk worker.
- **Semua pengguna yang sudah ada menjadi pengelola server** karena wewenang tersebut sudah mereka miliki selama ini. Sebelum
  [berbagi server](sharing.md), periksa daftarnya di **Pengaturan › Pengguna**.
- Selama server tidak digunakan bersama, tampilan panel dan perintah terminal tetap sama.

**Kembali ke 0.5** aman selama hanya ada ruang Utama. Setelah memasang 0.5, jalankan `sudo chmod 755 /srv/apps/*/releases`. Tanpa
perintah tersebut, situs statis baru dapat memberikan respons 403.

Jika ada ruang lain, cara yang paling aman adalah menyalin datanya ke luar server, lalu menghapus ruang tersebut terlebih dahulu.
Membekukan ruang dan menghapus akun anggotanya hanya menutup akses. Versi 0.5 tetap mengirim cadangan malam aplikasi dari semua
ruang, termasuk variabelnya, ke penyimpanan ruang Utama dengan kunci ruang Utama, dan menggunakan token Cloudflare ruang Utama
untuk semua domain. Langkah-langkahnya, termasuk cara menghentikan kedua hal tersebut, tersedia di
[referensi engine](../engine/README.md) bagian 8.

## Dari 0.4

- **Aplikasi yang sudah ada tetap di-deploy seperti biasa**, tanpa mengubah repositori atau secret-nya. Jika ingin menghubungkan
  aplikasi dengan repositorinya, hubungkan GitHub di **Sambungan › GitHub**, lalu jalankan
  `sudo shiplite github-link <nama> <pemilik/repo>`. Setelah itu, **Perbarui sambungan GitHub** di **Pengaturan** aplikasi
  langsung memperbarui secret di GitHub, sehingga tidak ada yang perlu disalin.
- **Variabel `PORT` diisi otomatis** mulai deployment berikutnya, sesuai `port` di `deploy.json`. Nilai `PORT` yang Anda isi secara
  manual tetap diutamakan, termasuk nilai kosong.
- **Semua sambungan kini berada di halaman Sambungan**: GitHub, Cloudflare, penyimpanan cadangan, dan notifikasi. Menu
  **Pengaturan › Notifikasi** dipindahkan ke **Sambungan › Notifikasi**, sedangkan ringkasan harian tetap berada di
  **Pengaturan**.

## Dari 0.3

- **Pemulihan cadangan menunggu pencadangan yang sedang berjalan** paling lama 60 detik, lalu berhenti tanpa mengubah apa pun.
  Tindakan memulai ulang dan mengubah variabel juga menunggu deployment aplikasi yang sama.
- **Cadangan lama yang memuat symlink ke luar foldernya ditolak saat dipulihkan.** Cadangan baru melewati symlink seperti itu dan
  mencatat peringatan.
- **`shiplite register panel` ditolak** jika panel sudah terpasang, karena panel tidak menggunakan kunci deployment. Perbarui panel
  dengan `sudo shiplite panel-deploy`.
- **Perubahan variabel dari panel meminta kode 2FA.** Aplikasi dengan `agent-access` tidak lagi dapat mengubah variabel panel.
- **Pendaftaran ulang nama yang pernah dihapus tanpa `--purge`** menggunakan data dan `.env` lama, dan aplikasinya dianggap belum
  pernah di-deploy.
