# Database

Aplikasi yang memerlukan PostgreSQL atau MySQL dapat memakai database di server ini (PostgreSQL 16 atau MariaDB 10.11 dari
paket Ubuntu) atau database yang sudah ada di tempat lain. Buka **Database**, atau pilih database saat menambahkan
aplikasi: Shiplite mengisi variabel aplikasinya dan mengetes koneksinya. Untuk satu aplikasi dengan data kecil, SQLite
biasanya sudah cukup. Build di GitHub tidak dapat membaca database di server.

Database ikut dicadangkan:

- Jika penyimpanan cadangan ruangnya sudah diatur, database buatan Shiplite dan database di server ini yang dihubungkan
  dicadangkan setiap hari. Database di layanan lain hanya jika
  dipilih di tab **Cadangan** pada halaman database.
- Memulihkan mengisi database baru, lalu aplikasinya dialihkan ke sana. Database sebelumnya disimpan 7 hari dan dapat
  digunakan kembali. Untuk database yang dihubungkan, siapkan database kosong sebagai tujuan.
- Kata sandi database buatan Shiplite dapat diganti; aplikasinya diisi ulang dan dimulai ulang.
- Menghapus database buatan Shiplite membuat cadangan terakhir lebih dahulu, kecuali dipilih tanpa cadangan. Cadangan itu
  dapat dipulihkan sebagai database baru.
- Satu berkas cadangan paling besar 64 GB. Untuk PostgreSQL 17 dan 18 di layanan lain, pengelola
  server memasang alatnya dari panel atau dengan `sudo shiplite db tools 18`. Versi yang lebih baru belum didukung.
- Saat aplikasi dipindahkan ke ruang lain, databasenya ikut pindah, kecuali jika aplikasi lain juga memakainya. Cadangan
  lama tetap di penyimpanan ruang asal.

Data yang sudah ada dimasukkan di tab **Impor** pada halaman database buatan Shiplite: unggah berkas `.sql`, `.sql.gz`, atau
arsip `pg_dump` (paling besar 100 MB; berkas yang lebih besar melalui terminal), atau salin langsung dari database lain. Isi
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
