# Database

Aplikasi yang memerlukan PostgreSQL atau MySQL dapat menggunakan database di server ini (PostgreSQL 16 atau MariaDB 10.11 dari
paket Ubuntu) atau database yang sudah tersedia di tempat lain. Buka **Database**, atau pilih database saat menambahkan
aplikasi. Shiplite mengisi variabel aplikasi dan menguji koneksinya. Untuk satu aplikasi dengan data kecil, SQLite biasanya
sudah memadai. Build di GitHub tidak dapat membaca database di server.

Database ikut dicadangkan dengan ketentuan berikut:

- Jika penyimpanan cadangan untuk ruangnya sudah diatur, database yang dibuat oleh Shiplite dan database di server ini yang
  dihubungkan akan dicadangkan setiap hari. Database di layanan lain hanya dicadangkan jika dipilih di tab **Cadangan** pada
  halaman database.
- Pemulihan mengisi database baru, lalu aplikasi dialihkan ke database tersebut. Database sebelumnya disimpan selama 7 hari dan
  dapat digunakan kembali. Untuk database yang dihubungkan, siapkan database kosong sebagai tujuan.
- Kata sandi database yang dibuat oleh Shiplite dapat diganti. Variabel aplikasi yang menggunakannya akan diperbarui, lalu
  aplikasi dimulai ulang.
- Sebelum database yang dibuat oleh Shiplite dihapus, cadangan terakhir dibuat terlebih dahulu, kecuali jika Anda memilih
  menghapus tanpa cadangan. Cadangan tersebut dapat dipulihkan sebagai database baru.
- Ukuran satu berkas cadangan paling besar 64 GB. Untuk PostgreSQL 17 dan 18 di layanan lain, pengelola server memasang alat
  yang diperlukan dari panel atau dengan `sudo shiplite db tools 18`. Versi yang lebih baru belum didukung.
- Saat aplikasi dipindahkan ke ruang lain, databasenya ikut dipindahkan, kecuali jika aplikasi lain juga menggunakannya.
  Cadangan lama tetap berada di penyimpanan ruang asal.

Untuk memasukkan data yang sudah ada, buka tab **Impor** pada halaman database yang dibuat oleh Shiplite. Unggah berkas `.sql`,
`.sql.gz`, atau arsip `pg_dump` (paling besar 100 MB; berkas yang lebih besar diimpor melalui terminal), atau salin langsung dari
database lain. Isi database saat ini akan digantikan, dan isi yang lama disimpan selama 7 hari.

Panel mengirim peringatan jika layanan database berhenti atau kehabisan RAM, jika jumlah koneksi ke suatu database hampir
mencapai batasnya, dan jika database yang dihubungkan tidak merespons.

Perintah berikut tersedia di terminal. Kata sandi dan alamat database tidak pernah ditulis sebagai argumen.

```
sudo shiplite db install <postgres|mariadb>   memasang layanan; db uninstall untuk menghapusnya
sudo shiplite db list                         menampilkan database di satu ruang (--space <ruang>)
sudo shiplite db create <nama>                membuat database di server ini, lalu menguji koneksinya
sudo shiplite db connect <nama>               menghubungkan database yang sudah ada (alamat tidak ditampilkan saat diketik)
sudo shiplite db link <nama> <aplikasi>       mengisi variabel aplikasi; db unlink untuk melepaskannya
sudo shiplite db test <nama>                  menguji koneksi
sudo shiplite db show <nama> [--show-password]   menampilkan rincian dan alamat
sudo shiplite db backup <nama>                mencadangkan sekarang; db backups <nama> untuk menampilkan daftarnya
sudo shiplite db verify <nama> [latest|berkas] --key-file <berkas>    memeriksa cadangan
sudo shiplite db auto-backup <nama> on|off    mengaktifkan atau menonaktifkan cadangan harian
sudo shiplite db restore <nama> [latest|berkas] --key-file <berkas>   memulihkan (--as <nama baru>: database yang sudah dihapus)
sudo shiplite db import <nama> <berkas>       mengganti isi database dengan isi berkas SQL
sudo shiplite db copy <nama>                  mengganti isi database dengan salinan dari database lain (alamatnya ditanyakan)
sudo shiplite db previous <nama> [database]   menggunakan kembali database sebelumnya
sudo shiplite db password <nama>              mengganti kata sandi
sudo shiplite db remove <nama>                membuat cadangan terakhir, lalu menghapus (--without-backup: tanpa cadangan)
```
