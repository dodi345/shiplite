# Shiplite Fase 5a: Penjelas masalah (rancangan teknis)

Status: **disetujui pemilik** (2026-12-25). Bagian 1 selesai dikerjakan dan diuji di laptop, belum dirilis; hasilnya ada di bagian "Hasil bagian 1". Bagian 2 dan 3 belum dikerjakan. Isinya dicocokkan dengan kode `v0.7.0-rc.4`. Rilis sasaran: `v0.8.0`.

## Tujuan

Setiap kali sesuatu gagal, pengguna langsung tahu **apa yang terjadi, buktinya, dan langkah berikutnya**, tanpa membuka GitHub,
tanpa SSH, dan tanpa membaca ratusan baris log.

Permintaan pemilik (2026-12-25): "kalo error dia ngasih tau, kalo error di github dia bisa ngasih tau, setiap action yang
mengakibatkan error atau ada error dia bisa ngasih tau, dan yang penting gak over, gak berat, dan berguna untuk platform ini".

**Bukan tujuan:**
- Obrolan bebas, LLM, atau model yang dilatih sendiri.
- Memantau kesalahan di dalam aplikasi yang tetap berjalan, seperti Sentry.
- Memperbaiki sendiri tanpa ditekan pengguna.

**Anti-tujuan:**
- Menebak. Penyebab yang salah lebih buruk daripada "belum dikenali".
- Menambah layanan yang terus berjalan atau memakai RAM saat tidak ada masalah.
- Mengirim log ke pihak lain.
- Menambah halaman atau daftar panjang ketika semuanya normal.

## Keadaan sekarang (hasil pemeriksaan kode)

| Kegagalan | Yang diketahui panel sekarang |
|---|---|
| **Build atau pengiriman gagal di GitHub** | **Tidak ada**, kecuali saat halaman penyiapan aplikasi pertama terbuka, dan itu pun hanya nama langkahnya |
| **Server menolak paket**: variabel belum diisi, bahasa belum terpasang, domain bentrok, `index.html` tidak ada | **Tidak ada.** `prepareRelease` di `engine/lib/deploy.js` gagal sebelum riwayat ditulis, jadi pesannya hanya sampai ke log GitHub |
| Perintah `release` atau pemeriksaan kesehatan gagal | Satu kalimat, misalnya "app@toko crash saat start". 40 baris log yang menjelaskannya hanya dikirim ke GitHub |
| Aplikasi mati atau dimulai ulang | Peringatan "tidak sehat" dengan jawaban HTTP. Penyebabnya harus dicari di log |
| Domain dan sertifikat | Sudah dijelaskan dengan kata-kata |
| Pekerjaan panel (cadangan, database, bahasa) | Pesan engine sudah jelas; jalan ke halaman perbaikannya belum selalu ada |

Panduan panel sendiri mengakuinya: "Jika belum ada catatan di sana, build-nya gagal di GitHub: lihat tab Actions".

**Bukti dari pemakaian nyata.** Semua deployment gagal yang masih tercatat di GitHub untuk aplikasi pemilik diperiksa: ada 8, dan
**tidak satu pun tercatat di panel**. Penyebabnya hanya empat:

| Penyebab | Jumlah |
|---|---|
| Kunci deployment ditolak server | 4 |
| Secret GitHub kosong | 2 |
| Paket Composer tidak cocok dengan versi PHP | 1 |
| Versi Bun yang diminta tidak ada | 1 |

**Percobaan.** Sebelas aturan sederhana dijalankan pada log asli. Kedelapan deployment itu dan dua kegagalan tes dikenali, dan
tidak ada satu pun dari 48 log pekerjaan yang sukses yang salah dituduh. Rata-rata 0,4 milidetik per log. Aturan itu ditulis
setelah log gagalnya dibaca, jadi hasil ini membuktikan caranya, bukan ketepatannya pada kegagalan yang belum pernah dilihat.

## Pendekatan yang dipertimbangkan

1. **Daftar penyebab dengan aturan, dicocokkan dengan keadaan server.** *(Dipilih.)* Ringan, gratis, hasilnya selalu sama, dan
   dapat diuji. Kekurangannya: penyebab baru harus ditambahkan.
2. **LLM.** Mengenali lebih banyak, tetapi memerlukan biaya, mengirim log ke luar, dan dapat mengarang. Tidak dikerjakan. Tombol
   **Salin laporan** memungkinkan pengguna bertanya ke mana saja atas kemauannya sendiri.
3. **Melatih model kecil.** Ditolak: memerlukan ribuan contoh berlabel, RAM di server 1 GB, dan alasannya tidak dapat diperiksa.

**Cara mengetahui kegagalan di GitHub**
1. **Bertanya ke GitHub secara berkala.** *(Dipilih.)* Izinnya sudah ada: GitHub App Shiplite dibuat dengan `actions: read`, jadi
   pengguna lama tidak perlu menyetujui apa pun.
2. **Webhook.** Ditolak: GitHub harus dapat menghubungi panel, padahal panel dapat berada di balik tunnel atau Cloudflare Access.
3. **Workflow melapor lewat SSH.** Ditolak sebagai cara utama: penyebab yang paling sering justru SSH-nya sendiri.

## Keputusan

### 1. Tiga bagian dalam setiap penjelasan

```
┌ Deployment gagal ────────────────────────────────  3 menit lalu ┐
│ Versi PHP tidak cocok                                           │
│ Paket nette/schema hanya mendukung PHP 8.1 sampai 8.4,          │
│ sedangkan deploy.json meminta PHP 8.6.                          │
│                                                                 │
│ Yang perlu dilakukan                                            │
│ Ubah "php" menjadi "8.4" di deploy.json, lalu push.             │
│ [ Ubah di GitHub ]   [ Salin laporan ]                          │
│                                                                 │
│ › Lihat bukti (6 baris log)                                     │
│ Versi sebelumnya tetap melayani pengunjung.                     │
└─────────────────────────────────────────────────────────────────┘
```

- **Yang terjadi**, dengan nama dan angka yang sebenarnya.
- **Yang perlu dilakukan**, paling banyak satu tombol utama yang langsung menuju tempat perbaikannya.
- **Bukti**, tertutup sejak awal, paling banyak 20 baris.
- Akibat bagi pengunjung selalu disebut, karena itu pertanyaan pertama setiap orang.

**Jika tidak dikenali**, judulnya "Penyebabnya belum dikenali". Panel menampilkan langkah yang gagal, baris yang tampak penting, dan
tautan ke log lengkap. Panel tidak pernah menulis "mungkin".

### 2. Tempat munculnya

| Tempat | Isi |
|---|---|
| Ringkasan aplikasi dan tab **Deployment** | Kartu lengkap |
| Beranda, di daftar yang perlu diperhatikan | Judul dan tautan |
| Telegram dan Discord | Judul, satu kalimat langkah, dan tautan. **Tidak pernah memuat baris log** |
| Hasil pekerjaan (cadangan, database, bahasa) | Langkah dan tombol di bawah pesan yang sudah ada |
| Terminal | `sudo shiplite explain <nama>` |

Tidak ada menu baru, gelembung obrolan, atau maskot. Penjelasan hilang sendiri setelah deployment berikutnya berhasil atau aplikasinya
kembali sehat. Kegagalan berturut-turut dengan penyebab yang sama menjadi satu kartu: "sudah 3 kali", dan satu notifikasi.

### 3. Cara kerjanya

```
kegagalan → ambil log langkah itu → cocokkan dengan daftar → periksa keadaan server → simpan → tampilkan dan beri tahu
```

1. **Ambil** hanya log langkah yang gagal, paling banyak 512 KB terakhir.
2. **Bersihkan**: warna, waktu, dan rahasia dibuang (bagian 6).
3. **Cocokkan** dengan daftar. Jika beberapa cocok, dipilih penyebab yang paling awal terjadi menurut urutan tahapnya, bukan akibatnya.
4. **Periksa keadaan server** jika aturan memerlukannya. Contoh: "port salah" hanya disebut jika aplikasi terbukti mendengarkan di
   port lain, dan "RAM habis" hanya jika systemd mencatatnya.
5. **Simpan** nama aturan, nilainya, dan bukti, bukan kalimat jadi, supaya kalimatnya dapat diperbaiki pada versi berikutnya. Paling
   banyak 20 kegagalan per aplikasi, masing-masing paling besar 4 KB, di berkas baru yang diabaikan versi lama.

Pencocokannya berada di engine, sehingga panel dan terminal memberi jawaban yang sama. Panel hanya menentukan tombolnya.

### 4. Kegagalan di GitHub

- Setiap 5 menit server menanyakan build terakhir setiap aplikasi yang terhubung. Waktu push di daftar repositori tidak dipakai
  sebagai tanda, karena build yang dijalankan ulang tidak mengubahnya.
- Satu putaran memerlukan dua permintaan per ruang ditambah satu per aplikasi. Untuk 20 aplikasi, itu 264 per jam dari batas
  GitHub yang paling sedikit 5.000.
- Saat halaman aplikasi terbuka dan build berjalan, jaraknya 15 detik. Halaman itu juga menampilkan **"Sedang dibangun di GitHub"**,
  yang sekarang tidak terlihat.
- Kegagalan yang sama tidak dicatat dua kali: jika server sudah mencatat commit itu, catatan server yang dipakai.
- GitHub menjawab permintaan log dengan pengalihan ke penyimpanan Azure. Klien Shiplite tidak pernah mengikuti pengalihan. Ini satu
  pengecualian: hanya untuk log, hanya `https` ke host yang terdaftar, tanpa token, sekali saja, dan ukurannya dibatasi.
- Aplikasi yang didaftarkan tanpa menghubungkan GitHub tidak dapat dipantau di tahap ini. Panel mengatakannya di tab Deployment dan
  menawarkan **Hubungkan GitHub**.
- Shiplite **tidak menambah izin** untuk menjalankan ulang build. Tombolnya membuka halaman itu di GitHub.

### 5. Daftar penyebab

Sekitar 45 penyebab pada rilis pertama. Dipilih karena pernah terjadi, sudah dikenal dari pesan engine, atau umum pada bahasa yang
didukung.

| Kelompok | Contoh | Tombol |
|---|---|---|
| **Sambungan ke server** | Secret kosong; kunci ditolak; kunci host berubah; server tidak dapat dihubungi | Perbarui sambungan GitHub |
| **Pemasangan paket** | Composer dan versi PHP; `package-lock.json` tidak cocok; paket atau versi tidak ada; paket privat | Ubah di GitHub |
| **Build** | Kesalahan TypeScript dengan nama berkas dan barisnya; tes gagal; RAM habis; berkas di `package` tidak ada; waktu habis | Lihat baris itu |
| **Ditolak server** | Variabel belum diisi; bahasa belum terpasang; domain atau port bentrok; folder data ikut di paket; jatah disk habis | Isi variabel, Pasang PHP 8.3, dan seterusnya |
| **Saat dinyalakan** | Port salah; modul tidak ditemukan; RAM habis; perintah tidak ada; hanya menjawab setelah batas waktu | Buka log atau pengaturan |
| **Database** | Belum ditautkan; sandi salah; tidak dapat dihubungi; migrasi gagal; koneksi habis | Buka database |
| **Saat berjalan** | RAM habis berulang; berhenti dengan kode; tidak dapat menulis ke folder | Buka log |
| **Domain dan HTTPS** | DNS belum mengarah; mode Cloudflare; sertifikat belum terbit | Buka domain |
| **Pekerjaan panel** | Kunci penyimpanan salah; bucket tidak ada; disk penuh; apt sedang dipakai; layanan luar menolak | Buka sambungan |

Tombol yang hanya boleh ditekan pengelola server tidak ditampilkan kepada anggota. Sebagai gantinya disebut siapa yang dapat melakukannya.

### 6. Keamanan

- Log aplikasi dan build adalah teks tak tepercaya. Isinya hanya ditampilkan sebagai teks, dan tidak pernah menjadi perintah, tautan,
  atau alamat tombol.
- Rahasia ditutup sebelum disimpan: semua nilai di `.env` aplikasi itu, sandi di dalam alamat, serta bentuk token dan kunci yang
  dikenal. Nilai yang terlalu pendek, misalnya `true`, tidak ditutup, supaya buktinya tetap terbaca.
- Penjelasan mengikuti hak ruang: anggota hanya melihat aplikasi di ruangnya.
- **Salin laporan** memakai teks yang sudah ditutup. Panel menampilkan isinya sebelum disalin.
- Tidak ada data yang dikirim ke pembuat Shiplite.

### 7. Apakah perlu dataset?

**Tidak ada dataset untuk melatih**, karena tidak ada model. Yang diperlukan dua hal, keduanya di repositori:

1. **Daftar penyebab**: aturan, kalimat, dan langkahnya. Satu penyebab satu entri, sehingga orang lain mudah menambahkannya.
2. **Kumpulan log contoh** untuk menguji daftar itu:
   - **Gagal**: paling sedikit dua log per penyebab. Sebagian dari kegagalan nyata yang sudah dibersihkan, sebagian dibuat dengan
     sengaja merusak sebelas proyek contoh yang sudah dipakai tes Shiplite.
   - **Berhasil**: paling sedikit 50 log. Tidak satu pun boleh menghasilkan penyebab.
   - **Asing**: kegagalan yang sengaja tidak ada di daftar. Hasilnya harus "belum dikenali".

Setiap perubahan aturan harus lulus semua contoh. Log yang masuk repositori publik diperiksa manusia dan `check-public`, tanpa nama
aplikasi, alamat IP, atau data pribadi.

Daftar itu berkembang lewat **Salin laporan**: pengguna dapat menempelkannya di issue GitHub Shiplite jika mau.

### 8. Beban

| Hal | Batas |
|---|---|
| Saat tidak ada kegagalan | Hanya pertanyaan ke GitHub: satu proses dengan puncak 90 MB selama sekitar 2 detik setiap 5 menit (0,2 detik prosesor), lalu selesai |
| Saat ada kegagalan | Di bawah 50 milidetik prosesor untuk mencocokkan |
| RAM tetap | 0 MB tambahan; janji di bawah 100 MB tidak berubah |
| Disk | Paling banyak 80 KB per aplikasi |
| Paket baru | Tidak ada |

Tanpa sambungan GitHub, atau di ruang yang dibekukan, pertanyaan ke GitHub tidak dijalankan. Setiap aturan diuji dengan baris yang
sangat panjang, supaya log yang aneh tidak dapat membuat prosesor sibuk.

### 9. Pencarian (Ctrl+K)

Kotak pencarian di bilah atas untuk halaman, tindakan, aplikasi, domain, dan database. "ubah env toko" membuka Variabel milik `toko`;
"ssl", "https", dan "sertifikat" menemukan halaman yang sama. Berjalan sepenuhnya di browser dengan daftar padanan kata. Tindakan yang
berbahaya hanya **dibuka**, tidak dijalankan. Jika tidak ada hasil, topik Panduan yang paling dekat ditampilkan.

### 10. Saran

Hanya di Ringkasan, paling banyak tiga, dapat ditutup, dan tidak pernah menjadi notifikasi:
- Database SQLite aplikasi tidak ikut dicadangkan.
- Database tidak dipakai aplikasi mana pun selama 7 hari.
- Aplikasi memakai lebih dari 90 % batas RAM-nya selama beberapa hari.
- Disk akan penuh dalam dua minggu menurut pemakaian terakhir.

## Urutan kerja

| Bagian | Isi | Rilis |
|---|---|---|
| **1. Deployment** | Semua kegagalan tercatat, pemantauan GitHub, status "Sedang dibangun", daftar penyebab untuk sambungan, paket, build, penolakan server, dan saat dinyalakan, kumpulan log contoh, kartu, notifikasi, terminal | `v0.8.0-rc.1` |
| **2. Aplikasi yang berjalan** | RAM habis, berhenti mendadak, database, domain, dan pekerjaan panel | `v0.8.0-rc.2` |
| **3. Pencarian dan saran** | Bagian 9 dan 10 | `v0.8.0-rc.3` |

Setiap bagian berguna sendiri, dan pekerjaan dapat berhenti setelah bagian mana pun. Dikerjakan **sebelum** Fase 3: bagian 1 kecil dan
langsung terasa setiap hari. Jika Fase 3 lebih mendesak, bagian 2 dan 3 dapat menunggu.

## Yang sudah dibuktikan (2026-12-25)

Diukur di server 2 GB yang sedang dipakai, dengan GitHub App sungguhan dan hanya membaca:

| Pertanyaan | Hasil |
|---|---|
| Dapatkah GitHub App dengan `actions: read` membuka log repositori privat? | Ya. Log kegagalan sungguhan terbuka dan dikenali |
| Ke mana pengalihannya? | 44 dari 44 log: `https://productionresultssa<angka>.blob.core.windows.net`. Bagian akhir log dapat diambil tanpa mengunduh seluruhnya |
| Apakah waktu push dapat menjadi tanda? | Tidak dipakai; lihat bagian 4 |
| Berapa bebannya? | 3 aplikasi: 1,9 detik, 0,2 detik prosesor, puncak 89 MB, lalu kembali ke nol |

Belum dibuktikan: jawaban GitHub untuk log yang sudah dihapus. Semua jawaban selain pengalihan ke host di atas diperlakukan sama:
kegagalannya tetap dicatat dengan nama langkahnya, tanpa penyebab. RAM di server 1 GB diukur pada bagian 1.

## Hasil bagian 1 (2026-12-25)

**Isi:** 64 penyebab, 30 di antaranya untuk kegagalan di GitHub. Diuji dengan 417 log contoh: 305 kegagalan yang dikenali, 58 log yang
berhasil, dan 54 kegagalan asing.

**Ketepatan pada kegagalan yang belum pernah dilihat.** Dua penguji membuat kegagalan sungguhan tanpa membaca aturannya, dan menulis
penyebabnya lebih dahulu:

| | Uji pertama | Uji kedua |
|---|---|---|
| Kegagalan | 106 | 45 |
| Penyebab benar dan langkahnya membantu | 36 (34 %) | 30 (67 %) |
| Penyebab benar, langkahnya tidak membantu | 6 | 1 |
| Hanya akibatnya yang disebut | 0 | 3 |
| Belum dikenali, tetapi baris yang penting ditampilkan | 60 | 10 |
| Belum dikenali, baris yang penting tidak ditampilkan | 3 | 1 |
| **Penyebab salah** | 1 | 0 |
| Log yang berhasil tetapi dituduh | 0 dari 13 | 0 dari 12 |

- Uji pertama dilakukan sebelum perbaikan. Aturannya lalu dilengkapi dengan kegagalan itu, jadi angkanya tidak dapat dipakai lagi untuk
  versi sekarang. **Angka yang berlaku adalah uji kedua: kira-kira dua dari tiga.** Kasusnya dipilih oleh satu penguji, jadi itu
  perkiraan, bukan statistik.
- Pada uji kedua, satu kasus semula dinilai salah. Lognya menunjukkan bahwa catatan pengujinya yang keliru, dan hal itu baru diketahui
  setelah jawaban Shiplite dibaca. Akibatnya, sandi database yang ditolak tidak ikut terukur.
- Yang belum dikenali, untuk bagian 2: variabel yang belum diisi dengan kalimat buatan aplikasi sendiri, host database yang tidak ada,
  port bentrok di Go, `import` di luar modul, Prisma Client yang belum dibuat, versi Node yang terlalu lama, paket npm yang harus
  dikompilasi, Tailwind 4 di PostCSS, `window is not defined`, Laravel yang memerlukan database saat build, dan kesalahan Laravel yang
  hanya ada di `storage/logs/laravel.log`.

**Yang berbeda dari rancangan:**
- Puncak RAM satu putaran di server 1 GB lebih tinggi daripada perkiraan 90 MB; lihat tabel di bawah. RAM saat diam tidak bertambah.
- `.env` yang lebih besar dari 512 KB tidak dibaca untuk penjelasan. Kegagalannya tetap dicatat, tanpa penyebab dan tanpa bukti, karena
  rahasianya tidak dapat ditutup dengan pasti.
- Karakter kendali terminal dibuang dari log deployment dan dari keluaran `shiplite`, sehingga warna yang ditulis aplikasi ikut hilang.
- Semua perintah `sudo shiplite` dan pilihannya kini berbahasa Inggris (`check`, `explain`); keluarannya tetap berbahasa Indonesia.

**Beban**, diukur di container dengan RAM 1 GB, 1,5 prosesor, dan 20 aplikasi. GitHub-nya tiruan di komputer yang sama, jadi waktunya
belum termasuk jaringan:

| Hal | Puncak RAM | Lama |
|---|---|---|
| Putaran tanpa kabar baru, setiap 5 menit | 107 MB | 0,2 detik |
| 20 kegagalan sekaligus, log 1 MB per kegagalan | 172 MB | 1,0 detik |
| Pembanding: permintaan yang tidak melakukan apa pun | 80 MB | 0,15 detik |

Prosesnya selesai setelah setiap putaran. Saat diam, panel memakai rata-rata 38,4 MB dengan pemantauan dan 37,9 MB tanpa pemantauan;
selisih 0,5 MB itu lebih kecil daripada perbedaan antara dua kali menyalakan panel yang sama. Seluruh layanan memakai 61 sampai 63 MB
pada lima dari enam pengukuran. Satu pengukuran, dengan pemantauan, menunjukkan 88 MB. Dugaannya, sebuah proses engine sedang bekerja
saat itu, tetapi hal itu tidak terbukti untuk pengukuran tersebut.

## Selesai jika

- Semua log contoh menghasilkan penyebab yang benar, dan semua log yang berhasil tidak menghasilkan apa pun.
- Kedelapan kegagalan nyata di atas, jika terjadi lagi, muncul di panel paling lambat 6 menit setelah build-nya gagal, lengkap dengan
  tombolnya.
- Setiap penolakan server tercatat di tab Deployment.
- Tidak ada rahasia di penjelasan, notifikasi, laporan, atau berkas simpanannya, diperiksa dengan nilai penanda.
- Anggota satu ruang tidak melihat penjelasan milik ruang lain.
- RAM saat diam tidak bertambah, diukur di server 1 GB.
- Kembali ke `v0.7.0` tidak merusak riwayat deployment.

## Risiko

| Risiko | Penanganan |
|---|---|
| Kalimat kesalahan alat lain berubah | Hasilnya "belum dikenali", bukan salah; ditambahkan pada rilis berikutnya |
| Penyebab salah | Log yang berhasil dan asing ikut diuji; aturan yang ragu tidak dimasukkan |
| Rahasia ikut tersimpan | Ditutup sebelum disimpan, bukti pendek, notifikasi tanpa log |
| Daftar menjadi beban perawatan | Dimulai dari yang nyata terjadi; penyebab tanpa log contoh tidak boleh masuk |
