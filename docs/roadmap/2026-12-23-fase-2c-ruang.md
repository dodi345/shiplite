# Shiplite Fase 2c: Satu server untuk beberapa orang (rancangan teknis)

Status: **disetujui pemilik 2026-12-23** ("yes go ahead"). Arah dan empat keputusan di bagian Permintaan disetujui lebih dahulu
("oke tulis rancangannya"). Isinya dicocokkan dengan kode `v0.5.0-rc.3`. Rilis sasaran: `v0.6.0`, sesudah `v0.5.0` dan sebelum Fase 3.

## Tujuan

Beberapa orang yang saling percaya patungan satu server. Setiap orang memasang aplikasinya sendiri dengan akun GitHub,
Cloudflare, penyimpanan cadangan, dan notifikasinya sendiri, tanpa dapat melihat atau merusak milik yang lain dari panel.

Permintaan pemilik (2026-12-23): "gua ama temen gua beli vps, patungan 3 orang satu server … mereka pasti punya project
masing masing, dan gak mungkin pakai satu akun connector".

Yang sudah disetujui:
1. Pengelola melihat nama, status, dan pemakaian aplikasi anggota, tetapi tidak membuka variabel, log, atau datanya lewat panel.
2. Jatah RAM dan disk bersifat opsional dan mati secara bawaan (keputusan pemilik 2026-12-23, 12.29; semula dibagi rata).
   CPU selalu dibagi rata saat server sibuk.
3. Satu ruang dapat berisi lebih dari satu orang, untuk proyek bersama.
4. Dikerjakan sebelum Fase 3 (cadangan menyeluruh dan pindah server).

**Bukan tujuan v0.6.0:**
- Menyewakan server kepada orang yang tidak dikenal, penagihan, atau pendaftaran sendiri.
- Peran selain pengelola dan anggota, atau izin per aplikasi.
- Lebih dari satu akun GitHub, Cloudflare, atau penyimpanan di dalam satu ruang.
- Batas disk yang benar-benar keras (bagian 6).

**Anti-tujuan:**
- Mempersulit pemilik tunggal. Selama hanya ada satu ruang, kata "ruang" tidak tampil di menu mana pun dan tidak ada langkah
  baru.
- Menjanjikan kerahasiaan terhadap pemegang root. Panel dan dokumentasi menyebut batas itu dengan jelas.

## Keadaan sekarang (hasil pemeriksaan kode)

| Bagian | Keadaan |
|---|---|
| Pengguna panel | Tabel `users` tidak memiliki peran. Setiap akun dapat melakukan semuanya, termasuk menghapus akun lain |
| Pemilik aplikasi | `app.json` tidak mencatat pemilik |
| GitHub, Cloudflare, cadangan | Satu berkas untuk seluruh server: `github.json`, `dns.json`, `backup.json` di `/etc/shiplite` |
| Notifikasi | Satu set saluran di variabel aplikasi `panel`; mengubahnya memulai ulang panel |
| Pekerjaan | Satu pekerjaan pada satu waktu untuk seluruh server. Perintah di tab **Perintah** dapat berjalan 10 menit dan menahan semua orang |
| Variabel dan data aplikasi | Sudah terpisah: `.env` milik root (600), `shared/` hanya untuk pengguna sistem aplikasinya (750) |
| **Kode aplikasi** | **Dapat dibaca aplikasi lain.** `releases/` dapat dibaca semua pengguna sistem, karena Caddy juga membacanya |
| Proses | Aplikasi dapat melihat daftar proses dan argumen aplikasi lain (`ProtectProc` belum dipakai) |
| RAM | Batas per aplikasi ada, tetapi angkanya ditentukan `deploy.json`, jadi oleh pemilik repositori |
| CPU dan disk | Tanpa batas |
| Domain | Hanya domain yang sama persis dengan aplikasi lain yang ditolak |
| `agent-access` | Aplikasi yang diberi akses dapat mengurus semua aplikasi |

Kunci deployment sudah aman untuk dipakai bersama: setiap kunci hanya dapat men-deploy satu aplikasi.

## Pendekatan yang dipertimbangkan

**Cara memisahkan**
1. **Ruang: kelompok berisi aplikasi, sambungan, jatah, dan anggota.** *(Dipilih.)* Proyek bersama cukup satu ruang dengan
   dua anggota, dan sambungannya tidak hilang saat satu orang keluar.
2. **Aplikasi langsung milik satu pengguna.** Lebih sederhana. Ditolak: proyek bersama tidak mungkin, dan mengeluarkan
   seseorang berarti memindahkan sambungannya juga.
3. **Satu panel per orang di server yang sama.** Pemisahan paling tegas. Ditolak: setiap panel memakai RAM sendiri, dan Caddy,
   runtime, serta agent tetap satu.

**Tempat menegakkan kepemilikan**
1. **Panel dan engine.** *(Dipilih.)* Panel menentukan ruang dari sesi; engine menolak jika aplikasi bukan milik ruang yang
   disebut. Engine juga harus mengetahuinya, karena deployment, cadangan, dan DNS berjalan tanpa panel.
2. **Hanya panel.** Ditolak: satu rute yang lupa diperiksa langsung membuka aplikasi orang lain.

## Keputusan

### 1. Peran

| | Pengelola server | Anggota |
|---|---|---|
| Aplikasi, variabel, log, perintah, cadangan, sambungan di ruangnya | ya | ya |
| Ruang lain | nama aplikasi, status, domain, pemakaian | tidak terlihat |
| Ruang, anggota, jatah | ya | melihat jatah ruangnya sendiri |
| Akses panel, runtime, versi, kondisi server lengkap | ya | tidak |

- Pengelola juga anggota ruangnya sendiri. Untuk membuka isi ruang lain, ia harus menjadi anggotanya; penambahan itu tercatat
  di Aktivitas ruang tersebut dan dikirim ke saluran notifikasinya.
- Semua anggota satu ruang memiliki kuasa yang sama di ruang itu. Satu orang dapat menjadi anggota beberapa ruang.
- Boleh ada lebih dari satu pengelola. Pengelola terakhir tidak dapat dihapus atau diturunkan.
- **Mengatur ulang akun orang lain:** kodenya terlihat oleh pengelola, jadi secara teknis ia dapat masuk sebagai orang itu.
  Tindakan ini dicatat dan dikirim ke saluran semua ruang orang itu. Jalan pintas ini tidak dapat ditutup selama tidak ada
  email, dan disebut di Panduan.

### 2. Ruang

- Identitas: `id` acak pendek yang tetap (misalnya `s3f9k`) dan nama yang dapat diubah.
- Ruang pertama dibuat otomatis dan berisi semua yang sudah ada. Ruang ini disebut **ruang utama**.
- `app.json` mendapat `space`. Aplikasi tanpa nilai itu milik ruang utama. Aplikasi `panel` tidak masuk ruang mana pun dan
  tetap milik server.
- Keanggotaan dan peran disimpan di basis data panel; daftar ruang, jatah, dan sambungannya disimpan engine.
- **Nama aplikasi tetap unik di seluruh server**, karena menjadi nama pengguna sistem dan folder. Jika nama sudah dipakai
  ruang lain, pesannya hanya "Nama ini sudah dipakai di server".

### 3. Pemeriksaan akses

- **Setiap rute panel wajib menyebut lingkupnya:** `public`, `self`, `space`, `app`, atau `manager`. Rute tanpa lingkup
  ditolak, dan sebuah tes membaca daftar rute lalu gagal jika ada yang belum menyebutnya.
- Aplikasi, pekerjaan, atau domain di luar ruang pengguna dijawab 404, sama seperti yang tidak ada.
- Setiap permintaan ke engine membawa `space`, atau tanda bahwa ini urusan server. Engine membandingkannya dengan `app.json`
  sebelum mengerjakan apa pun.
- Daftar yang sekarang berisi semuanya disaring di panel: aplikasi, domain, sertifikat, cadangan, peringatan, pekerjaan,
  riwayat, dan grafik. Tabel `audit` mendapat kolom `space`; baris lama tanpa ruang hanya untuk pengelola.
- **`agent-access` hanya menjangkau aplikasi di ruang yang sama.** Hari ini agent tidak memeriksa siapa pemanggilnya. systemd
  sudah menyertakan ID pengguna pemanggil pada nama unit agent, jadi engine dapat mengetahui aplikasinya dan ruangnya.

### 4. Sambungan per ruang

| Sambungan | Disimpan | Catatan |
|---|---|---|
| GitHub | engine | Satu GitHub App per ruang. Ruang dikenali dari `state` saat kembali dari GitHub |
| Cloudflare DNS | engine | DNS otomatis memakai token ruang pemilik aplikasi. Mode per domain tetap satu daftar |
| Penyimpanan cadangan | engine | Bucket dan **kunci enkripsi sendiri**. Tanpa penyimpanan, ruang itu tidak dicadangkan dan panel memperingatkannya |
| Telegram, Discord | basis data panel | Tersimpan tanpa memulai ulang panel |
| Saluran server, Healthchecks.io, Cloudflare Access | seperti sekarang | Milik server, diatur pengelola |

- **Ruang utama tetap memakai berkas yang sekarang**; ruang lain memakai `/etc/shiplite/spaces/<id>/` (root, 700; berkas
  600). Dengan begitu server yang hanya memiliki satu ruang tidak berubah di disk dan tetap dapat kembali ke 0.5.
- Notifikasi ruang utama tetap memakai saluran server, kecuali diisi sendiri.
- Kunci privat cadangan dibuat di peramban anggota, seperti sekarang. Pengelola tidak dapat membuka cadangan ruang lain.
- Pencadangan harian berjalan bergantian per ruang. Penyimpanan satu ruang yang bermasalah tidak menghentikan yang lain.
- Satu repositori tetap untuk satu aplikasi. Jika repositori yang sama dipakai ruang lain, pesannya tidak menyebut aplikasinya.
- Pesan galat dan `shiplite periksa` menyebut ruangnya, tanpa rahasia.

**Ke mana peringatan dikirim**

| Kejadian | Ruang pemilik | Pengelola |
|---|---|---|
| Aplikasi mati, deployment gagal, sertifikat, cadangan ruang | ya | tidak |
| Jatah ruang hampir habis | ya | ya |
| RAM atau disk server, layanan Shiplite | tidak | ya |
| Alamat panel berganti | ya, semua ruang | ya |

### 5. Domain

- Domain yang sama, induknya, atau anaknya yang sudah dipakai ruang lain ditolak. Contoh: jika `toko.example.com` dipakai
  ruang A, ruang B tidak dapat memakai `toko.example.com`, `example.com`, atau `api.toko.example.com`. `blog.example.com` tetap
  boleh, supaya satu domain dapat dipakai bersama.
- Alasannya: domain yang sudah mengarah ke server ini dapat dilayani aplikasi mana pun, jadi tanpa aturan ini orang lain dapat
  memasang halaman palsu di subdomain Anda.
- Pengecualian diberikan pengelola, per domain. Aturan ini ditegakkan engine saat mendaftarkan dan saat setiap deployment.
- Domain dilepas saat aplikasinya dihapus atau domain itu dikeluarkan dari `deploy.json`.

### 6. Jatah

| | Cara | Jika terlampaui |
|---|---|---|
| RAM dan swap | Batas systemd untuk seluruh aplikasi satu ruang (*slice*), di atas batas per aplikasi. Swap dibagi dengan perbandingan yang sama | Aplikasi terbesar di ruang itu dihentikan sistem, lalu dimulai ulang |
| CPU | Bobot yang sama antarruang | Saat server sibuk dibagi rata; saat longgar boleh dipakai siapa saja |
| Jumlah proses | Batas per ruang | Proses baru di ruang itu ditolak |
| Disk | **Diukur, bukan dikunci.** Dihitung berkala dan sebelum deployment | Mulai 90% diperingatkan; mulai 100% deployment, pemulihan, dan aplikasi baru ditolak |

- **Batas disk tidak keras.** Kuota keras memerlukan perubahan pada partisi utama yang sedang dipakai. Aplikasi yang sudah
  berjalan tetap dapat memenuhi disk, jadi pengelola mendapat peringatan disk server seperti sekarang dan dapat membekukan
  ruang (bagian 8).
- Perintah di tab **Perintah** dan perintah `release` ikut dihitung dalam jatah RAM ruangnya.
- **Tanpa jatah secara bawaan.** Semua ruang berbagi RAM dan disk server, jadi satu ruang dapat menghabiskannya. Pengelola
  dapat menyalakan **Batasi RAM dan disk** saat membuat ruang atau sesudahnya. Baru saat itu panel mengusulkan angka, yang
  tidak pernah di bawah pemakaian sekarang. Jatah yang sudah ada tidak pernah berubah sendiri.
- Baris RAM dan disk pada tabel di atas hanya berlaku untuk ruang yang diberi jatah. Baris CPU dan jumlah proses selalu
  berlaku jika server memiliki beberapa ruang.
- Aplikasi yang belum dimulai ulang sejak pembaruan ke 0.6 belum masuk ke batas ruangnya. Panel menyebut aplikasi itu dan
  menawarkan **Mulai ulang**.
- Usulannya, jika jatah dinyalakan: RAM server dikurangi bagian sistem, dibagi jumlah ruang. Bagian sistem pada satu server nyata sekitar 550 MB
  (Ubuntu, Caddy, dan panel, diukur 2026-12-23):

| RAM server | Untuk aplikasi | Per orang, bertiga | Kira-kira |
|---|---|---|---|
| 2 GB | 1,4 GB | 460 MB | 2 aplikasi kecil |
| 4 GB | 3,4 GB | 1,1 GB | 4–6 aplikasi kecil |

- Panel memperingatkan jika jumlah jatah semua ruang melebihi RAM yang tersedia, tetapi tidak melarangnya.

### 7. Isolasi antaraplikasi

- **Aplikasi hanya melihat foldernya sendiri.** Di dalam unitnya, `/srv/apps` diganti folder kosong, lalu hanya folder aplikasi
  itu yang dipasang kembali.
- **Kode dan data juga ditutup dengan izin berkas** (hasil pemeriksaan keamanan): folder `releases/` sebuah service hanya dapat
  dibuka root dan pengguna aplikasinya sendiri. Situs statis tetap dapat dibaca Caddy. Tanpa ini, aplikasi dapat melihat folder
  aplikasi lain lewat `/proc` proses miliknya yang baru selesai. `systemd --user` untuk pengguna aplikasi juga dimatikan.
- **Pencadangan dan pemulihan berjalan dengan pandangan yang sama sempitnya**, jadi symlink di folder data tidak dapat membawa
  berkas aplikasi lain ke dalam cadangan.
- **Proses milik pengguna lain disembunyikan** (`ProtectProc=invisible`).
- Aturan yang sama berlaku untuk worker, perintah `release`, dan perintah sekali jalan.
- Berlaku untuk semua server, juga yang hanya memiliki satu ruang. Aplikasi yang sudah ada mendapatkannya saat dimulai ulang
  berikutnya. Aplikasi yang sengaja membaca folder aplikasi lain akan berhenti berfungsi; catatan rilis menyebutnya.
- **Yang tidak tertutup:** aplikasi dapat menghubungi port aplikasi lain di `127.0.0.1`, dan dapat menduduki port aplikasi lain
  yang sedang mati. systemd di Ubuntu 24.04 dibuat tanpa pembatas port (`-BPF_FRAMEWORK`), jadi hal ini ditulis sebagai batas
  kepercayaan.

### 8. Anggota masuk dan keluar

**Masuk**
1. Pengelola membuka **Ruang › Tambah anggota**: nama pengguna, ruang baru atau yang sudah ada, dan jatah jika
   diinginkan.
2. Panel menampilkan kode sekali pakai. Anggota memilih kata sandi dan 2FA sendiri, lalu melihat **Langkah awal** untuk
   ruangnya.
3. Jika Cloudflare Access aktif, panel mengingatkan bahwa email anggota juga harus diizinkan di Cloudflare.

**Keluar**
1. Jika ruangnya masih memiliki anggota lain, hanya keanggotaannya yang dihapus. Ruang dan aplikasinya tetap. Panel meminta
   anggota yang tersisa memeriksa sambungan, karena akun GitHub atau Cloudflare yang dipakai mungkin milik orang yang keluar.
2. Jika ia anggota terakhir, pengelola memilih: **bekukan**, **pindahkan** aplikasinya ke ruang lain, atau **hapus**.
3. **Bekukan:** aplikasi berhenti, deployment ditolak, data tetap. Dapat dibatalkan. Ini juga jalan darurat jika satu ruang
   mengganggu server, jadi pembekuan hanya menunggu pekerjaan pada ruang yang sama.
4. **Hapus** membuat cadangan terakhir ke penyimpanan ruang itu lebih dahulu. Jika gagal atau tidak ada penyimpanan,
   panel menyebutnya dan meminta persetujuan terpisah. Hal yang sama berlaku jika cadangan itu tidak memuat semua berkas dan
   variabel aplikasinya. Data dihapus permanen.

**Memindahkan aplikasi**
- Anggota yang berada di kedua ruang dapat memindahkannya sendiri. Pengelola hanya dapat memindahkan dari ruang beku.
- Data dan variabel ikut. Deployment tetap berjalan, karena secret-nya sudah ada di repositori. Cadangan berikutnya memakai
  penyimpanan dan kunci ruang tujuan; cadangan lama tetap di penyimpanan lama.
- Ikatan repositori dilepas jika GitHub App ruang tujuan tidak dapat membuka repositori itu. Domain menjadi manual jika token
  Cloudflare ruang tujuan tidak melihat zonanya. `agent-access` aplikasi itu dicabut. Akibat-akibat ini ditampilkan sebelum
  disetujui.

### 9. Pekerjaan

- Perintah dari tab **Perintah** tidak lagi menahan seluruh server: satu perintah per ruang, dan pekerjaan lain tetap jalan.
- Pekerjaan berat (cadangan, pemulihan, runtime, penyiapan repositori, penghapusan) tetap satu pada satu waktu, supaya RAM
  server kecil cukup. Yang menunggu hanya melihat "Server sedang mengerjakan hal lain", tanpa nama aplikasinya.
- Memperbarui runtime memulai ulang aplikasi semua ruang yang memakainya. Pengelola melihat jumlahnya per ruang sebelum
  menyetujui, dan ruang yang terkena mendapat pemberitahuan.

### 10. Panel

| Menu | Anggota | Pengelola |
|---|---|---|
| Aplikasi, Domain, Cadangan, Aktivitas, Sambungan | ruang aktif | ruang aktif |
| Pemakaian (RAM, CPU, disk terhadap jatah) | ruang aktif | ruang aktif |
| Ruang: daftar ruang, anggota, jatah, pemakaian, status aplikasi | – | ya |
| Kondisi server, Runtime, Akses panel, Versi | – | ya |
| Akun, Panduan | ya | ya |

- **Pemilih ruang** ada di bawah logo dan hanya tampil bagi orang yang memiliki lebih dari satu ruang. Setiap permintaan
  menyebut ruangnya sendiri, jadi dua tab dengan ruang berbeda tidak saling mengganggu.
- Alamat halaman aplikasi tidak berubah. Membuka aplikasi di ruang lain yang diikuti memindahkan ruang aktif.
- Menambah aplikasi: hanya runtime yang sudah terpasang yang dapat dipilih anggota. Yang belum ada menampilkan "Minta
  pengelola memasang PHP 8.6".
- Halaman **Ruang** memperlihatkan pemakaian setiap ruang berdampingan, sehingga biaya server mudah dibagi.
- Selama hanya ada satu ruang, menu **Ruang** diganti tombol **Pakai server ini bersama** di Pengaturan › Pengguna.
- Panduan mendapat topik "Berbagi server", termasuk bagian Batas kepercayaan di bawah.

### 11. Terminal

`shiplite space list | add | rename | limit | freeze | unfreeze | remove`, `shiplite space move <aplikasi> <ruang>`, dan
`--space <ruang>` pada perintah yang mengatur sambungan, cadangan, dan pendaftaran. Tanpa `--space` artinya ruang utama, jadi
perintah lama tidak berubah. `shiplite list` mendapat kolom **RUANG** jika ada lebih dari satu.

### 12. Pembaruan dari 0.5 dan jalan kembali

- Semua aplikasi dan sambungan yang ada menjadi ruang utama, tanpa berkas dipindahkan dan tanpa deployment ulang.
- **Semua pengguna yang sudah ada menjadi pengelola dan anggota ruang utama**, karena itu kuasa mereka hari ini. Setelah
  pembaruan, panel meminta pengelola memeriksa daftar itu.
- Kembali ke 0.5 aman selama hanya ada ruang utama, dengan satu langkah sesudahnya: izin folder `releases/` dibuka kembali
  (perintahnya ada di `engine/README.md`). Setelah ada ruang kedua, 0.5 memberi semua pengguna kuasa penuh lagi,
  mencadangkan aplikasi semua ruang ke penyimpanan ruang utama dengan kunci ruang utama, dan memakai token Cloudflare ruang
  utama untuk semua domain. **Ini tidak dapat dicegah
  secara otomatis**, karena yang berjalan saat turun versi adalah installer 0.5, yang tidak mengenal ruang. Panduannya
  meminta pengelola membekukan ruang lain dan menghapus akun anggotanya lebih dahulu.

## Batas kepercayaan (ditampilkan di Panduan dan README)

- **Pemegang root dapat melihat semuanya:** variabel, data, dan token semua ruang. Jika itu tidak dapat diterima, gunakan
  server sendiri.
- Panel yang dikuasai penyerang dapat bertindak sebagai siapa pun, jadi pemisahan ruang tidak menahannya.
- Aplikasi dapat menghubungi port aplikasi lain di dalam server, jadi aplikasi tetap harus memeriksa penggunanya sendiri.
- Aplikasi dapat membaca nama, repositori, domain, dan port semua aplikasi di server, tetapi bukan kode service, data, atau
  variabelnya.
- Semua ruang memakai satu alamat IP. Penyalahgunaan oleh satu orang dapat membuat server diblokir untuk semua.
- Celah pada kernel atau runtime mengenai semua ruang.

## Pengaruh ke Fase 3

- Cadangan menjadi milik ruang, jadi **satu kunci tidak lagi memulihkan seluruh server**. Pengelola memulihkan server, daftar
  ruang, dan ruangnya sendiri; setiap ruang lain dipulihkan dengan kunci anggotanya.
- Pindah server yang direncanakan, saat server lama masih hidup, tidak memerlukan kunci siapa pun, karena disalin langsung.
- Ini alasan fase ini didahulukan: format cadangan menyeluruh harus mengetahui ruang sejak awal.

## Yang harus dibuktikan sebelum rencana kerja dikunci

1. `/srv/apps` kosong ditambah pemasangan ulang satu folder berfungsi untuk service, worker, `release`, dan perintah sekali
   jalan, pada ketujuh bahasa, termasuk saat `current` berpindah versi.
2. `ProtectProc=invisible` tidak mengganggu Node, PHP, Python, dan Bun.
3. Batas RAM ruang menghentikan aplikasi di ruang itu saja, termasuk saat swap terpakai, dan aplikasi lain tetap menjawab.
4. Bobot CPU membagi rata pada server 1 dan 2 CPU saat satu ruang memakai semuanya.
5. Mengukur disk setiap ruang tidak membebani server kecil.
6. Unit yang sedang berjalan dapat dimasukkan ke batas ruangnya. Jika perlu dimulai ulang, kapan itu dilakukan.
7. Pembaruan dari 0.5 dan kembali ke 0.5 dengan satu ruang, serta dengan ruang kedua yang sudah dibekukan.
8. RAM panel dan agent dengan tiga ruang tetap di bawah janji 100 MB.

**Hasil 2026-12-23** (container Ubuntu 24.04 dengan systemd 255 dan `v0.5.0-rc.3`, 2 CPU, swap aktif):
- Nomor 1 dan 2 terbukti untuk Node, PHP, Python, Go, Rust, Bun, worker, `release`, dan perintah sekali jalan, juga saat versi
  berganti. **Sebelumnya** satu aplikasi dapat membaca kode aplikasi lain dan melihat 14 proses pengguna lain. **Sesudahnya**
  hanya foldernya sendiri dan 0 proses lain. Situs statis tidak terpengaruh, karena tidak memiliki proses.
- Nomor 3 terbukti: ruang dengan jatah 250 MB yang meminta 400 MB kehilangan aplikasi itu saja, lalu aplikasinya dimulai ulang.
  Aplikasi lain di ruang yang sama dan aplikasi ruang lain tidak berhenti, dan waktu jawab tetangganya tidak berubah
  (p95 1,1 ms). Dengan 171 MB swap terpakai, hasilnya sama. Swap di VPS lebih lambat daripada di laptop, jadi swap juga dijatah.
- Nomor 4 terbukti: pada 1 CPU, aplikasi yang sendirian di ruangnya mendapat 53% saat ruang lain menjalankan tiga program sibuk.
- Nomor 5 terbukti: menghitung 43.000 berkas di server nyata memakan 1 detik.
- Nomor 6: **unit baru masuk ke batas ruangnya setelah dimulai ulang**, tidak cukup dengan memuat ulang systemd. Angka batas
  ruang sendiri dapat diubah tanpa memulai ulang aplikasi.
- Nomor 7: 0.5 berjalan normal dengan data yang ditinggalkan 0.6 (isi `app.json`, batas ruang, berkas ruang), dan deployment
  berikutnya tidak menghapus data itu. Pembaruan sungguhan diuji di CI.
- Nomor 8 baru dapat diukur setelah fiturnya ada. Tidak ada layanan baru yang hidup terus.
- Tambahan: antarmuka admin Caddy sudah tertutup bagi aplikasi, dan agent dapat mengenali pemanggilnya dari nama unitnya.

## Pengujian dan selesai kalau

- **Matriks akses:** setiap rute dan setiap operasi engine dicoba oleh pengelola, anggota ruang itu, anggota ruang lain, dan
  tanpa sesi. Rute baru tanpa baris di matriks membuat tes gagal.
- Tes engine tanpa panel: permintaan dengan `space` yang salah ditolak untuk setiap operasi yang menyebut aplikasi.
- Tes bahwa nama, domain, log, dan pesan galat ruang lain tidak muncul di jawaban, pekerjaan, riwayat, atau notifikasi anggota.
- Tes di container: satu aplikasi mencoba membaca kode, variabel, data, dan proses aplikasi lain; satu ruang menghabiskan RAM
  dan CPU sementara ruang lain tetap menjawab.
- Tiga ruang dengan GitHub, Cloudflare, dan penyimpanan tiruan yang berbeda: deployment, DNS, dan cadangan masing-masing hanya
  memakai kredensialnya sendiri. Kredensial yang salah di satu ruang tidak mengganggu yang lain.
- Alur masuk, keluar, bekukan, pindahkan, dan hapus, termasuk saat cadangan terakhir gagal.
- Server dengan satu ruang: tes 0.5 yang ada lolos tanpa diubah, dan tampilannya sama kecuali satu tombol baru.
- Tinjauan keamanan terpisah untuk pemeriksaan akses di panel dan engine.
- Halaman baru diperiksa di 360, 800, dan 1280 px, terang dan gelap.
- **Selesai kalau** tiga orang dengan akun GitHub masing-masing menjalankan aplikasinya di satu server dari panel saja, tidak
  ada yang dapat melihat milik yang lain, dan satu di antaranya dapat keluar tanpa mengganggu dua lainnya.

## Risiko

- **Satu pemeriksaan yang terlewat membocorkan data orang lain.** Ini risiko terbesar. Dikurangi dengan lingkup wajib per rute,
  pemeriksaan kedua di engine, dan matriks akses.
- **Perubahannya menyentuh hampir semua halaman dan operasi.** Dikerjakan bertahap di laptop: setiap tahap harus lolos tes 0.5
  sebelum tahap berikutnya.
- **Isolasi folder dapat mematikan aplikasi yang bergantung pada folder lain.** Dicoba dahulu pada aplikasi contoh, dan
  aplikasi yang ada baru terkena saat dimulai ulang.
- **Anggota kehilangan kunci cadangannya.** Pengelola tidak dapat menolong. Panel meminta konfirmasi seperti sekarang.

## Urutan kerja

1. Pembuktian di atas. 2. Isolasi folder dan proses (berguna juga untuk satu pemilik). 3. Ruang dan kepemilikan di engine.
4. Peran, lingkup rute, dan matriks akses di panel. 5. Sambungan, cadangan, dan DNS per ruang. 6. Jatah dan pemakaian.
7. Notifikasi dan pekerjaan per ruang. 8. Halaman Ruang, pemilih ruang, alur masuk dan keluar. 9. Terminal, Panduan, README.
10. Uji ujung ke ujung, tinjauan keamanan, pembaruan dari 0.5.
