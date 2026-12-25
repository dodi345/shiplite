# Shiplite Fase 4: Database (rancangan teknis)

Status: **disetujui pemilik** pada 2026-12-23: rancangan pukul 19:56, alur Database sebelum Variabel pukul 23:21. Pembuktian
selesai pada 2026-12-24, dan perubahan akibatnya sudah masuk ke bagian 2 sampai 7. Bagian 1 dari urutan kerja dirilis
pada 2026-12-24 (`v0.7.0-rc.1`) dan bagian 2 pada 2026-12-25 (`v0.7.0-rc.3`). Bagian 3 disetujui dan selesai dikerjakan pada
2026-12-25. Isinya dicocokkan dengan kode `v0.6.1`. Rilis sasaran: `v0.7.0`, sesudah `v0.6.1` dan **sebelum** Fase 3
(cadangan menyeluruh dan pindah server).

## Tujuan

Aplikasi yang memerlukan PostgreSQL atau MySQL dapat dipakai dari panel, baik databasenya dibuat Shiplite, sudah ada di server
itu, maupun berada di layanan lain. Semuanya dapat diuji, dicadangkan, dan dipulihkan.

Permintaan pemilik (2026-12-23): "sekarang ini berdasarkan resource resource yang gua pake, tapi kan harus compatible juga kalo
user pake db local vm".

**Bukan tujuan v0.7.0:**
- Redis, MongoDB, dan database lain. Aplikasi tetap dapat memakainya lewat variabel, tanpa dibantu panel.
- Membuka port database ke internet, replika, atau pemulihan ke detik tertentu.
- Penyunting tabel dan SQL di panel. Untuk itu ada jalan aman dari laptop (bagian 8).
- Naik versi utama, misalnya PostgreSQL 16 ke 18.

**Anti-tujuan:**
- Mengubah, memperbarui, atau menghapus layanan database yang tidak dipasang Shiplite.
- Menyarankan database server kepada aplikasi kecil yang cukup dengan SQLite.
- Membuat server 1 GB kehabisan RAM tanpa peringatan.

## Keadaan sekarang (hasil pemeriksaan kode)

| Bagian | Keadaan |
|---|---|
| Akses ke database | Aplikasi boleh menghubungi `127.0.0.1` dan alamat luar. Isolasi 0.6 tidak menghalanginya |
| Urutan menyala | Sejak 0.6, aplikasi menunggu PostgreSQL, MySQL, MariaDB, dan Redis di server yang sama. Sebelumnya aplikasi dapat berhenti mencoba setelah sekitar 25 detik |
| PHP | Ekstensi MySQL, PostgreSQL, dan Redis sudah tersedia |
| Cadangan | Hanya berkas di `shared/` dan variabel. Database server tidak ikut |
| **Ukuran cadangan** | **Arsip dibaca utuh ke memori, paling besar 256 MB.** Tidak cukup untuk database |
| Penyiapan aplikasi | `deploy.json` dapat menjalankan migrasi lewat `release`, tetapi databasenya harus sudah ada sebelum deployment pertama |

## Pendekatan yang dipertimbangkan

**Cara menjalankan database di server**
1. **Paket Ubuntu, satu layanan untuk seluruh server, satu database dan satu pengguna per kebutuhan.** *(Dipilih.)* Hemat RAM,
   dan pembaruan keamanannya datang dari Ubuntu.
2. **Satu layanan per aplikasi.** Pemisahan paling tegas. Ditolak: setiap layanan memakai RAM sendiri.
3. **Container.** Pilihan versi lebih bebas. Ditolak: Shiplite tidak memakai Docker, dan Docker sendiri memakai RAM.

**Database yang sudah ada di server**
1. **Dihubungkan lewat alamat, nama pengguna, dan kata sandi.** *(Dipilih.)* Berlaku sama untuk paket Ubuntu, Docker, dan
   pemasangan sendiri, dan Shiplite tidak memerlukan hak admin.
2. **Diambil alih penuh.** Ditolak: Shiplite dapat merusak pengaturan yang tidak dikenalnya.

**Tempat menyimpan cadangannya**
1. **Cadangan sendiri per database.** *(Dipilih.)* Satu database dapat dipakai beberapa aplikasi, dan dapat dipulihkan tanpa
   mengembalikan berkas aplikasinya.
2. **Di dalam arsip aplikasi.** Ditolak: data ganda jika dipakai bersama, dan memulihkan salah satunya selalu memulihkan keduanya.

## Keputusan

### 1. Dua jenis database

| | Buat di server ini | Pakai yang sudah ada |
|---|---|---|
| Letak | Server ini | Server ini (paket, Docker, pemasangan sendiri) atau layanan lain (Supabase, Neon, hosting) |
| Yang diisi pengguna | Nama database saja. Pengguna dan kata sandi selalu otomatis | Alamat, port, nama database, pengguna, kata sandi, atau satu alamat lengkap |
| Jenis yang didukung | PostgreSQL, MariaDB | PostgreSQL, MariaDB, MySQL |
| Tes koneksi | ya | ya |
| Cadangan | nyala | Pilihan. Diusulkan nyala jika di server ini, mati jika di layanan lain |
| Pemulihan | ya | Ke database kosong yang disediakan pengguna |
| Reset kata sandi, hapus database | ya | Tidak. **Lepaskan** hanya menghapus catatannya di Shiplite |

- **MariaDB dipasang untuk aplikasi MySQL**, karena RAM-nya jauh lebih kecil dan berjalan dengan Laravel serta sebagian besar aplikasi MySQL.
  Panel menamainya "MariaDB (untuk aplikasi MySQL)". Aplikasi yang harus memakai MySQL asli memakai jalur **Pakai yang sudah ada**.
- Satu database milik satu ruang dan dapat dipakai beberapa aplikasi di ruang itu, misalnya API dan halaman adminnya.
- **Setiap database memiliki satu pengguna sendiri.** Satu pengguna untuk semua database ditolak: satu aplikasi yang bocor akan
  membuka data semua aplikasi.

### 2. Memasang layanan

- Pengelola memasang PostgreSQL atau MariaDB dari menu Database, seperti memasang runtime, **atau langsung saat menambah aplikasi**
  jika layanannya belum ada. Setelah itu anggota setiap ruang dapat membuat database sendiri. Anggota yang bukan pengelola
  melihat bahwa layanan itu belum terpasang dan siapa yang dapat memasangnya.
- Versi mengikuti Ubuntu 24.04: PostgreSQL 16 dan MariaDB 10.11. Unduhannya 91 MB dan 35 MB; ruang disk 353 MB dan 265 MB.
- Sebelum memasang, panel menampilkan RAM yang tersedia dan perkiraan sesudahnya. Jika tersisa kurang dari 200 MB, panel
  memperingatkan dan meminta persetujuan terpisah.
- Pengaturan hemat memori ditulis sebagai satu berkas tambahan, menurut RAM server. Pengguna yang mengubah berkas lain tidak
  tertimpa. Hanya mendengarkan `127.0.0.1`.
- **Jika layanan yang sama sudah ada dari paket Ubuntu**, Shiplite memakainya untuk database baru lewat akses root lokal, dan tidak
  mengubah pengaturannya.
- **Jika MySQL sudah terpasang, MariaDB tidak dapat dipasang**, karena apt akan menghapus MySQL itu. Shiplite selalu memasang dengan
  larangan menghapus paket, dan memakai MySQL yang ada untuk database baru.
- Jika port 5432 atau 3306 dipakai hal lain, misalnya Docker, pemasangan ditolak dan panel mengusulkan jalur **Pakai yang sudah ada**.
- Melepas layanan hanya mungkin jika tidak ada database di dalamnya, dan hanya layanan yang dipasang Shiplite.

### 3. Pemisahan

- Setiap database memiliki pengguna sendiri dengan kata sandi acak. Izin bawaan PostgreSQL yang membolehkan semua pengguna masuk ke
  semua database dicabut.
- **PostgreSQL memperlihatkan nama semua database kepada setiap pengguna.** Nama yang diketik pengguna tetap dipakai apa adanya,
  karena aplikasi dan alat database memakainya. Di server yang dipakai bersama, panel menyebutkan hal ini saat membuat database
  PostgreSQL. MariaDB tidak memperlihatkannya. Jika namanya sudah dipakai, ditambahkan akhiran, misalnya `toko_2`, dan panel
  menampilkannya sebelum membuat. Nama penggunanya acak.
- Batas koneksi per database: 15. Server kecil memiliki 40 seluruhnya. Pengelola dapat mengubahnya.
- **Semua pekerjaan SQL dijalankan sebagai pemilik database itu, tidak pernah sebagai admin**: cadangan, pemulihan, dan impor.
  Berkas SQL dapat berisi perintah, dan admin database dapat menjalankan program di server.
- Pada PostgreSQL yang dipasang Shiplite, izin masuk ke database bawaan (`postgres`, `template1`) juga dicabut.
- Program yang berbicara dengan database (tes, cadangan, impor) berjalan sebagai pengguna sementara tanpa hak, di dalam jatah RAM
  ruangnya. Kata sandinya dikirim lewat masukan standar, tidak lewat argumen, berkas, atau pengaturan unit. Dengan begitu tes koneksi tidak membuka akses yang belum dimiliki aplikasi di ruang itu.
- RAM layanan database **tidak dihitung ke jatah ruang**, karena dipakai bersama. Ukuran datanya dihitung ke jatah disk ruang.

### 4. Menyambungkan ke aplikasi

**Database adalah bagian sendiri, sebelum Variabel.** Permintaan pemilik: pilihannya jelas, isiannya terpisah, dan pengguna serta
kata sandi database tidak masuk lewat `.env`.

| Pilihan saat menambah aplikasi | Yang diisi |
|---|---|
| Tidak pakai database | Tidak ada |
| **Buat di server ini** | Nama database. Diisi lebih dahulu dari `DB_DATABASE` atau alamat di `.env.example`, dan dapat diubah |
| **Pakai yang sudah ada** | Database Shiplite di ruang itu, atau alamat, port, nama, pengguna, dan kata sandi, atau satu alamat lengkap |

- Pilihan pertama diusulkan jika repositori tidak menunjukkan database server; Laravel dengan SQLite termasuk di sini. Tombol
  **Tambah database** selalu ada, juga jika Shiplite tidak mengenali apa pun, dan juga untuk database kedua.
- "Pakai yang sudah ada", bukan "eksternal", karena database yang dipasang sendiri di server yang sama juga masuk di sini.
- Database dibuat dan koneksinya dites sebelum pull request dibuat, supaya migrasi di deployment pertama langsung berjalan. Jika
  penambahan aplikasi dibatalkan, database itu tetap ada di menu Database dengan keterangan "belum dipakai".

**Nama variabel**
- Ditebak dengan urutan: `.env.example` (nama seperti `DB_HOST` atau `MYSQL_HOST`, dan nilai seperti `mysql://` atau `postgres://`),
  `url = env("…")` milik Prisma, lalu framework dan pustaka (`mysql2`, `pg`, `PyMySQL`, `psycopg`).
- Bentuknya dua: isian terpisah (`DB_CONNECTION`, `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME`, `DB_PASSWORD`) atau satu alamat
  (`DATABASE_URL`). Jika aplikasi memakai keduanya, keduanya diisi untuk database yang sama.
- Setiap nama dapat diubah. Nama yang tidak ada di `.env.example` diberi peringatan, bukan ditolak.

**Menempel `.env`**
- Baris database tidak masuk ke variabel. Baris lainnya masuk seperti biasa; **tempelan tidak ditolak seluruhnya**, karena satu berkas
  dapat berisi puluhan variabel. Panel menyebut nama baris yang dikeluarkan, tidak pernah nilainya.

| Pilihan database | Baris database di tempelan |
|---|---|
| Buat di server ini | Nama database mengisi isiannya jika masih kosong atau belum diubah. Alamat, pengguna, dan kata sandi dibuang |
| Pakai yang sudah ada | Mengisi alamat, port, nama, pengguna, dan kata sandi, lalu dites |
| Tidak pakai database | Panel menyebut bahwa ada baris database dan meminta pilihannya diperiksa. Alamat lokal mengusulkan "Buat di server ini", alamat lain "Pakai yang sudah ada" |

- Alamat lokal adalah `localhost`, `127.0.0.1`, `::1`, dan nama tanpa titik seperti `mysql` atau `db`, yang biasa dipakai Docker.
- Jika `DB_*` dan `DATABASE_URL` menunjuk database yang berbeda, panel menanyakan yang dipakai. Tambahan di belakang alamat, misalnya
  `?schema=public`, dipertahankan.
- Baris yang salah dikenali dapat dikembalikan dengan **Jadikan variabel biasa**.

**Setelah aplikasi berjalan**
- Variabel milik database terkunci di daftar variabel dengan keterangan "Diatur di Database". Mengubah, menghapus, atau menempelnya
  ditolak, disertai tautan ke halaman database. Engine menolaknya juga, supaya terminal mengikuti aturan yang sama.
- Kata sandi hanya berganti lewat reset. Mengganti database aplikasi dilakukan di halaman database, dengan persetujuan, lalu aplikasi
  dimulai ulang.
- Aplikasi yang sudah berjalan sebelum `v0.7.0` tidak berubah. Variabel databasenya tetap variabel biasa sampai pemiliknya memilih
  **Hubungkan database** di halaman aplikasi.
- **Aplikasi yang memakai database dicoba nyalakan terus**, dengan jeda yang bertambah sampai 1 menit. Dengan aturan 0.6, aplikasi
  yang berhenti karena database mati lebih dari sekitar 25 detik tidak pernah menyala lagi sendiri. Aturan ini hanya untuk aplikasi
  yang dihubungkan ke database lewat Shiplite; aplikasi lain tidak berubah.
- Isi database tidak ikut lewat `.env`. Panel mengarahkannya ke Impor (bagian 7).
- Build berjalan di GitHub, jadi **build tidak dapat membaca database di server ini**. Panduan menyebutnya.

### 5. Tes koneksi

- Dijalankan dari server, dengan urutan: alamat dikenal → port menjawab → sandi diterima → database ada → boleh membuat tabel.
  Hasilnya menyebut langkah yang gagal, penyebab, dan lamanya jawaban.
- Untuk alamat di luar server, tes juga menyebut apakah sambungannya terenkripsi. Bawaannya wajib terenkripsi. Sertifikat yang
  tidak dikenal ditolak, kecuali pengguna mengunggah sertifikat penyedianya atau menyetujui tanpa pemeriksaan.
- Tes tidak pernah menampilkan kata sandi. Hak membuat tabel diuji dengan tabel sementara, yang hilang saat koneksi ditutup.

### 6. Cadangan dan pemulihan

- Ikut jadwal harian, penyimpanan, kunci, dan lama simpan ruangnya. Ruang tanpa penyimpanan diperingatkan, seperti sekarang.
- **Diunggah bertahap** dari disk, tidak lagi lewat memori, sehingga batas 256 MB hilang. Cadangan aplikasi memakai cara yang sama.
  Kode ini juga diperlukan Fase 3.
- Ruang disk diperiksa sebelum mulai. Database tetap dapat dipakai selama pencadangan.
- Tabel MariaDB yang bukan InnoDB dapat tidak konsisten; hasil cadangannya memberi peringatan.
- **Pemulihan tidak menimpa.** Isinya dipasang ke database baru, lalu variabel aplikasi diarahkan ke sana. Database lama disimpan 7
  hari dan dapat dipakai kembali dengan satu tombol. Jika pemulihan gagal, aplikasi tidak terpengaruh. Panel menyebut bahwa ruang
  disk terpakai dua kali selama itu.
- Memulihkan aplikasi dan databasenya adalah dua tindakan. Halaman pemulihan aplikasi mengingatkan database yang dipakainya, dengan
  waktu cadangan terdekat.
- PostgreSQL di layanan lain dapat lebih baru daripada 16, dan alat cadangan menolak server yang lebih baru. Dalam keadaan itu saja
  Shiplite memasang alat dari repositori resmi PostgreSQL, tanpa layanannya. Alat selalu dipanggil menurut versi server yang
  dihubungi, karena setelah versi baru terpasang, perintah `pg_dump` biasa berarti versi baru itu.
- Unggahan yang terputus dilanjutkan dari bagian yang gagal. Sisa unggahan dari proses yang mati dibersihkan pada pencadangan
  berikutnya, karena ruangnya tetap dihitung oleh penyedia penyimpanan.

### 7. Membawa data lama masuk

- **Salin dari database lain:** isi alamat database lama, tekan **Tes koneksi**, lalu **Salin**. Berguna untuk pindah dari hosting,
  tanpa mengunduh berkas.
- **Unggah berkas SQL** (`.sql`, `.sql.gz`, atau arsip PostgreSQL), paling besar 100 MB dari panel, karena Cloudflare membatasi
  unggahan pada angka itu. Berkas yang lebih besar lewat terminal: `shiplite db import`.
- Keduanya memasang ke database baru, seperti pemulihan, jadi kegagalan di tengah jalan tidak merusak apa pun.
- Dump MySQL 8 memakai aturan urutan huruf (`utf8mb4_0900_ai_ci`) yang tidak dikenal MariaDB 10.11. Saat impor, Shiplite
  menggantinya dengan `utf8mb4_unicode_520_ci` dan menyebutkannya. Baris pemilik dan hak akses dilewati. Penggantian ini hanya
  menyentuh perintah, tidak pernah baris data, dan bekerja pada byte, supaya kolom biner tetap utuh.
- Arsip dari PostgreSQL yang lebih baru daripada 16 memuat pengaturan yang tidak dikenal versi 16 (`transaction_timeout`); baris itu
  dilewati. Fitur yang hanya ada di versi baru membuat impor gagal dengan pesan dari PostgreSQL, dan database lama tetap dipakai.

### 8. Halaman di panel

- Menu baru **Database**, di antara Domain dan Cadangan: tabel berisi nama, jenis, letak, ukuran, aplikasi, dan cadangan terakhir.
  Halaman kosongnya menjelaskan kapan SQLite sudah cukup.
- Halaman satu database: **Ringkasan** (status, ukuran, jumlah koneksi, aplikasi, Tes koneksi), **Cadangan**, **Impor**, dan
  **Pengaturan** (alamat, reset kata sandi, hapus).
- **Tampilkan alamat** meminta kode 2FA dan tercatat di Aktivitas.
- **Buka dari laptop:** perintah SSH siap salin dan isian untuk TablePlus atau DBeaver. Hanya bagi yang memiliki akses SSH ke server.
- Reset kata sandi (hanya untuk database buatan Shiplite) mengganti variabel di semua aplikasi yang memakainya, lalu memulai ulang aplikasi itu.
- Menghapus meminta nama database diketik, membuat cadangan terakhir, dan ditolak selama masih dipakai aplikasi.
- Halaman aplikasi menampilkan database yang dipakainya. Menghapus aplikasi tidak menghapus databasenya, dan panel menyebutnya.
- **Kondisi server** menampilkan layanan database dan RAM yang dipakainya, dengan warna sendiri di Pembagian RAM.

### 9. Ruang

- Aturan 0.6 berlaku: anggota hanya melihat database ruangnya, dan setiap rute serta operasi baru masuk ke matriks akses.
- Pengelola melihat nama, ukuran, dan ruang pemiliknya, tetapi tidak alamat atau isinya.
- **Memindahkan aplikasi** membawa databasenya jika hanya dipakai aplikasi itu. Jika dipakai bersama, pemindahan ditolak dan
  aplikasi lain yang memakainya disebutkan.
- **Menghapus ruang** mencadangkan databasenya lebih dahulu. Aturan 0.6 tetap: jika cadangan terakhir tidak lengkap, penghapusan
  ditolak.

### 10. Peringatan

| Kejadian | Dikirim ke |
|---|---|
| Layanan database mati atau dimulai ulang karena kehabisan RAM | Pengelola; ruang yang memakainya |
| Koneksi satu database hampir habis | Ruang pemilik |
| Cadangan database gagal | Ruang pemilik |
| Database yang dihubungkan tidak dapat dihubungi 5 menit | Ruang pemilik |

`shiplite periksa` memeriksa bahwa layanan berjalan dan port database tidak terbuka ke internet, juga untuk database yang
dipasang sendiri.

### 11. Terminal

`shiplite db install | list | create | connect | link | unlink | test | backup | restore | import | password | remove`, dengan
`--space <ruang>` seperti perintah lain. Setiap tindakan di panel dapat dilakukan dari terminal.

### 12. Penyimpanan rahasia, pembaruan, dan jalan kembali

- Daftar database dan kata sandinya disimpan engine di `databases.json` (root, 600), satu per ruang seperti sambungan lain. Panel
  tidak menyimpan kata sandi.
- Server tanpa database tidak berubah setelah pembaruan, selain satu menu baru.
- Kembali ke 0.6: layanan dan aplikasi tetap berjalan, karena alamatnya ada di variabel. Database berhenti dicadangkan. Catatan
  rilis menyebutnya.

## Pemakaian RAM

Diukur di container Ubuntu 24.04, dengan pengaturan hemat memori di atas:

| | Bawaan, diam | Hemat, diam | Hemat, 15 koneksi |
|---|---|---|---|
| PostgreSQL 16 | 27 MB | 17 MB | 72 MB |
| MariaDB 10.11 | 95 MB | 50 MB | 97 MB |

Angka ini bertambah menurut data yang sering dibaca. Untuk server 1 GB, satu layanan masih wajar; keduanya sekaligus tidak
disarankan, dan panel menyebutnya.

## Yang harus dibuktikan sebelum rencana kerja dikunci

1. RAM kedua layanan dengan pengaturan hemat.
2. Satu aplikasi tidak dapat membuka database aplikasi lain, membaca berkas server, atau menjalankan program lewat database.
3. Cadangan dan pemulihan berjalan sebagai pemilik database, tanpa hak admin, termasuk ekstensi yang umum.
4. MariaDB tidak menghapus MySQL yang sudah ada.
5. Alat MariaDB dapat mencadangkan MySQL 8.
6. Alat PostgreSQL yang lebih baru dapat dipasang tanpa layanannya.
7. Tes dan cadangan dapat berjalan sebagai pengguna sementara di dalam batas ruangnya.
8. Unggahan bertahap ke R2 dan MinIO, termasuk saat terputus, dengan RAM tetap.
9. Setelah server menyala ulang, aplikasi menunggu database dan tidak mati.
10. Pemulihan dan impor dump sungguhan: Laravel dengan MySQL 8, dan Prisma dengan PostgreSQL 17.

**Hasil 2026-12-23** (container Ubuntu 24.04):
- Nomor 1 terbukti; angkanya ada di tabel di atas. MySQL 8 memakai 380 MB saat diam dengan pengaturan bawaan, empat kali
  MariaDB. Ini alasan utama memilih MariaDB.
- Nomor 2 terbukti untuk keduanya. **Tanpa pencabutan izin, pengguna PostgreSQL dapat masuk ke database aplikasi lain**; setelah
  dicabut, ditolak. Nama database lain tetap terlihat di PostgreSQL, tetapi isi query-nya tidak. Membaca berkas server dan
  menjalankan program ditolak. Koneksi ke-16 dan seterusnya ditolak.
- Nomor 3 terbukti: 1 juta baris (157 MB di PostgreSQL) menjadi berkas 23 MB dalam 4 detik, dan pulih utuh ke database milik
  pengguna lain. MariaDB 17 detik di laptop yang sedang sibuk. Ekstensi `pgcrypto` dapat dipasang pemilik database sendiri.
- Nomor 4: **tanpa larangan, apt menghapus 4 paket MySQL**. Dengan larangan, pemasangan berhenti sebelum mengubah apa pun.
- Nomor 5 terbukti dengan MySQL 8.0 dan cara masuk bawaannya. Alatnya perlu diminta melewati *tablespace*, karena pemilik database
  tidak memiliki hak itu.
- Nomor 6 sebagian: alat PostgreSQL 17 dan 18 tersedia untuk Ubuntu 24.04 di repositori resminya.

**Hasil 2026-12-24** (container Ubuntu 24.04 dengan systemd, MySQL 8.4, PostgreSQL 17 dan 18, MinIO):
- Nomor 6 terbukti. `postgresql-client-18` terpasang dari `apt.postgresql.org` tanpa menghapus paket, dan layanan PostgreSQL 16 tidak
  berubah; hanya pustaka `libpq5` yang ikut naik. `pg_dump` 16 menolak server 18, dan `pg_restore` 16 tidak dapat membaca arsip 18.
  Arsip 18 masuk ke server 16 lewat `pg_restore` 18 yang menulis SQL, dengan baris `transaction_timeout` dibuang, lalu `psql`.
- Nomor 7 terbukti: `systemd-run` dengan pengguna sementara di dalam slice ruangnya, tambahan waktu sekitar 40 ms. SQL jahat
  (perintah shell dari `psql` dan `mariadb`, `COPY … TO PROGRAM`, membuat admin, membaca berkas) ditolak atau hanya berjalan sebagai
  pengguna sementara itu. Kata sandi tidak ada di daftar proses, unit, atau jurnal. Kehabisan RAM dan batas waktu terbaca sebagai
  sebabnya, dan layanan database tetap berjalan.
- Nomor 8 terbukti dengan MinIO: 1,5 GB dalam bagian 8 MB memakai paling banyak 154 MB RAM, tidak bertambah menurut ukuran.
  Penyimpanan yang mati 6 detik dilewati dengan mencoba lagi, dan isinya sama. `fetch` bawaan Node tidak dapat dipakai untuk
  mengunggah bagian: RAM-nya habis. **R2 sungguhan belum dicoba**; dikerjakan sebelum rilis, dengan izin pemilik. Menurut
  dokumentasinya, semua bagian selain yang terakhir harus sama besar, paling banyak 10.000 bagian (sekitar 78 GB).
- Nomor 9 terbukti: database yang terlambat 20 detik setelah server menyala ditunggu semua aplikasi tanpa mulai ulang. **Temuan:**
  database yang mati 50 detik selagi aplikasi berjalan membuat aplikasi berhenti untuk seterusnya. Dengan aturan di bagian 4,
  aplikasi itu pulih sendiri.
- Nomor 10 terbukti. Laravel 12 dari MySQL 8.4 (emoji, JSON, kolom biner, *foreign key*, *view*, *trigger*) dan Prisma 6 dari
  PostgreSQL 17 (tiga ekstensi, enum, array, biner) pindah dengan checksum yang sama, dan migrasinya menyatakan tidak ada yang
  tertinggal. Tanpa penyesuaian di bagian 7, keduanya gagal.

## Pengujian dan selesai kalau

- Matriks akses 0.6 mencakup semua rute dan operasi database.
- Tes di container dengan layanan sungguhan: pasang, buat, sambungkan, cadangkan, pulihkan, impor, reset kata sandi, hapus, untuk
  PostgreSQL dan MariaDB; database di Docker dan MySQL paket lewat jalur **Pakai yang sudah ada**.
- Berkas SQL jahat: perintah shell, permintaan hak admin, dan akses ke database lain tidak berhasil.
- Gagal di tengah pemulihan, disk penuh, layanan mati, dan sandi salah: aplikasi tetap memakai database lama, dan pesannya jelas.
- Tempelan `.env` dari Laravel, Prisma, Django, dan PHP tanpa framework: baris database dikenali, baris lain utuh, dan variabel yang
  mirip (`MAIL_PASSWORD`, `REDIS_URL`) tidak ikut dikeluarkan. Mengubah variabel yang terkunci ditolak di panel dan di terminal.
- Kata sandi tidak muncul di log, daftar proses, riwayat pekerjaan, notifikasi, atau pesan galat.
- Database 1 GB dicadangkan dan dipulihkan di server 1 GB tanpa kehabisan RAM.
- Tes 0.6 lolos tanpa diubah pada server tanpa database. Halaman baru diperiksa di 360, 800, dan 1280 px, terang dan gelap.
- **Selesai kalau** aplikasi Laravel dengan MariaDB dan aplikasi Node dengan PostgreSQL dipasang dari panel saja, database yang sudah
  ada di VM dapat dihubungkan, dan ketiganya pulih dari cadangan.

## Risiko

- **RAM.** Database dapat membuat server kecil kehabisan RAM dan mematikan aplikasi lain. Dikurangi dengan pengaturan hemat,
  peringatan sebelum memasang, dan batas koneksi.
- **Satu layanan dipakai bersama.** Query berat satu aplikasi memperlambat yang lain. Panel menampilkan jumlah koneksi; pemisahan
  penuh memerlukan server lain.
- **R2 sungguhan berperilaku lain daripada MinIO.** Unggahan 1 GB dicoba di R2 sebelum rilis.
- **Database aplikasi lama tidak cocok dengan MariaDB.** Jalur **Pakai yang sudah ada** tetap menerima MySQL asli.
- **Pemulihan memerlukan ruang disk dua kali.** Diperiksa lebih dahulu dan ditolak dengan angka yang jelas.

## Pengaruh ke fase lain

- Fase 3 (pindah server) tinggal memasukkan daftar database ke cadangan menyeluruh; unggahan bertahap sudah tersedia.
- Fase 5 (operasi harian) mendapat naik versi utama database.

## Urutan kerja

Tiga bagian (permintaan pemilik 2026-12-24), masing-masing dapat dipakai sendiri dan menjadi satu rilis kandidat:

1. **Aplikasi dengan database berjalan:** memasang layanan, membuat dan menghubungkan database, tes koneksi, langkah Database di
   Tambah aplikasi, pemisahan tempelan `.env`, dan aplikasi yang pulih sendiri setelah database mati.
2. **Datanya aman:** unggahan bertahap, cadangan harian, pemulihan, kembali ke database lama, dan reset kata sandi.
3. **Data lama masuk dan sisanya:** impor, pemindahan antar-ruang, peringatan, `periksa`, dan alat PostgreSQL 17 dan 18.

Sejak bagian 2, database dicadangkan setiap hari. Uji ujung ke ujung, tinjauan keamanan, dan uji
pembaruan dilakukan di setiap bagian. Rinciannya ada di rencana kerja.
