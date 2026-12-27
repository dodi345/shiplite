# Shiplite Fase 6b: Hubungkan GitLab (rancangan teknis)

Status: **disetujui, lalu ditunda pemilik 2026-12-28.** Belum ada kode yang diubah; pembuktian di akun GitLab belum dimulai. Isinya dicocokkan dengan kode `v0.8.0-rc.2` dan dokumentasi GitLab
per 2026-12-27; belum ada yang dicoba di akun GitLab. Rilis sasaran: `v0.10.0`, setelah Fase 6a (`v0.9.0`).

## Tujuan

Repositori di GitLab.com dapat dipakai seperti repositori GitHub: dipilih dari panel, disiapkan lewat satu merge request, di-deploy setiap push,
dan kegagalannya dijelaskan di panel.

Permintaan pemilik (2026-12-27): "sambungkan ke gitlab".

**Bukan tujuan:**
- GitLab yang dipasang sendiri. Alamatnya dapat ditentukan pengguna, sehingga server dapat diarahkan ke jaringan dalam; itu perlu
  dirancang tersendiri. Jalur salin manual tetap dapat dipakai.
- Bitbucket.
- Menggabungkan merge request dari panel.
- Build di server, termasuk memasang GitLab Runner di sana. Server kecil tidak cukup untuk build.

**Anti-tujuan:**
- Meminta token dengan akses ke seluruh akun.
- Mengubah pipeline yang sudah dimiliki pengguna tanpa ia melihatnya.
- Mengubah perilaku sambungan GitHub.

## Keadaan sekarang (hasil pemeriksaan kode)

- **Server hampir siap.** Paket diterima lewat SSH dengan kunci per aplikasi, tanpa bergantung pada GitHub. Hanya nama repositori yang
  dibatasi ke bentuk `pemilik/repo`, sedangkan GitLab mengenal subgrup (`grup/subgrup/repo`).
- **Selebihnya khusus GitHub:** sambungan (`github-admin.js`), penyiapan (`github-setup.js`), pemantau build (`build-watch.js`), workflow bersama,
  dan catatan repositori di `app.json`, yang hanya menyimpan nomor dan nama tanpa asalnya.
- 30 penyebab kegagalan dari Fase 5a membaca log GitHub. Isi pesannya berasal dari npm, Composer, dan alat lain, jadi sebagian besar berlaku juga
  di GitLab; bungkus lognya yang berbeda.

## Perbedaan GitLab yang menentukan rancangan

| Hal | GitHub | GitLab.com |
|---|---|---|
| Akses terbatas untuk paket gratis | GitHub App per repositori | *Fine-grained personal access token*, dapat dibatasi ke proyek tertentu |
| Masa berlaku | tidak berakhir | biasanya paling lama 365 hari |
| Berkas pipeline | satu berkas per workflow | satu `.gitlab-ci.yml` untuk semuanya |
| Rahasia | tidak dapat dibaca kembali | *masked and hidden*, harus satu baris tanpa spasi |
| Mesin build | lengkap dengan banyak bahasa | image kosong yang dipilih sendiri |
| Jatah gratis | lihat paket GitHub | 400 menit per bulan untuk setiap grup atau akun |

## Pendekatan yang dipertimbangkan

**Akses ke GitLab**
1. **Fine-grained personal access token yang ditempel pengguna.** *(Dipilih.)* Tersedia di paket gratis, sudah dinyatakan siap pakai oleh
   GitLab, dan dapat dibatasi ke proyek serta izin tertentu. Kekurangannya: dibuat dengan tangan dan ada masa berlakunya.
2. **Aplikasi OAuth.** Lebih mudah bagi pengguna. Ditolak untuk sekarang: izin terbatasnya masih "for testing, not ready for production use",
   dan tanpa itu aksesnya mencakup semua proyek di akun tersebut. Dipertimbangkan lagi setelah GitLab menyatakannya siap.
3. **Project access token.** Paling sempit. Ditolak: di GitLab.com memerlukan paket berbayar.

**Jalan paket ke server**
1. **GitLab CI membangun lalu mengirim lewat SSH.** *(Dipilih.)* Sama dengan GitHub, jadi server tidak berubah.
2. **Server mengambil kode lalu membangun sendiri.** Ditolak: memerlukan RAM, dan menjalankan kode build di server.

## Keputusan

### 1. Menghubungkan

1. **Sambungan › GitLab › Hubungkan** (kode 2FA). Panel menampilkan langkah membuat token dengan nama persis setiap izin, lalu satu isian token.
2. Engine memeriksa token ke GitLab, lalu menampilkan pemilik, tanggal berakhir, dan proyek yang dapat dibuka. Izin yang kurang disebut namanya.

| Izin | Untuk |
|---|---|
| Project, Repository, Branch, Commit: Read | membaca daftar berkas dan menebak framework |
| Commit: Create | menulis berkas di branch `shiplite/setup` |
| Merge Request: Read, Create, Update | mengusulkan berkas itu |
| Variable: Create, Update, Delete | menyimpan kunci deployment |
| Pipeline dan Job: Read | status dan log build |
| Resource Group: Update | urutan deployment (bagian 3) |
| Personal Access Token: Read | tanggal berakhir dan daftar proyek |

- **Variable: Read sengaja tidak diminta.** Izin itu dapat membuka variabel lain milik proyek. Engine mencoba membuat variabelnya; jika namanya
  sudah ada dan bukan buatan Shiplite, ia menolak dengan aturan yang sama seperti secret di GitHub.
- Token disimpan engine di `/etc/shiplite/gitlab.json` (root, 600), terpisah untuk setiap ruang. **Panel hanya meneruskannya sekali** dan tidak
  menyimpannya, dan nilainya disamarkan di log, audit, serta jawaban.
- **Token lama** (`api` untuk seluruh akun) ditolak dengan penjelasan cara membuat yang terbatas.
- **Masa berlaku:** panel dan notifikasi mengingatkan 14 dan 3 hari sebelumnya. Token yang berakhir **tidak menghentikan deployment**, karena
  kuncinya sudah ada di GitLab. Yang berhenti adalah menambah aplikasi, mengganti kunci, dan status build.
- GitLab dan GitHub dapat terhubung bersamaan, satu sambungan masing-masing per ruang.
- **Putuskan** menghapus token dari server dan memberi tautan untuk mencabutnya di GitLab.

### 2. Merge request

- Berkasnya sama seperti di GitHub: `deploy.json`, atau `.shiplite/<nama>.json` untuk beberapa aplikasi, ditambah pengaturan pipeline. Ditulis
  dengan satu commit baru di `shiplite/setup`, tanpa menimpa riwayat.
- **Jika `.gitlab-ci.yml` belum ada,** Shiplite membuatnya. Isinya hanya memanggil berkas bersama dari repositori Shiplite dengan tag `v0`,
  sama seperti workflow GitHub.
- **Jika `.gitlab-ci.yml` sudah ada,** Shiplite menambahkan `.gitlab/shiplite.yml` dan satu blok `include` di awal berkas itu. Penambahannya
  terlihat di merge request, dan sisanya tidak disentuh. Jika berkas itu sudah memiliki `include` atau bentuknya tidak dikenal, Shiplite tidak
  mengubahnya; panel menampilkan baris yang perlu ditambahkan sendiri.
- Pekerjaan Shiplite tidak mewarisi `default` dan variabel dari pipeline pengguna, dan berjalan **setelah tes yang ada lolos**. Aturan
  `workflow` milik pengguna tetap berlaku; jika aturan itu mencegah pipeline di branch utama, panel menyebutnya.
- Merge request dan commit-nya tercatat atas nama pemilik token, karena begitulah token pribadi bekerja. Panel menyebutnya sebelum mengirim.

### 3. Pipeline

- **Hanya berjalan pada push ke branch utama**, tidak pernah pada merge request. Jadi `build` dari panel tidak berjalan sebelum digabungkan.
- **Kunci deployment** disimpan sebagai `DEPLOY_SSH_KEY` (atau `DEPLOY_SSH_KEY_<NAMA>`), disandikan base64 menjadi satu baris agar dapat ditutup di
  log, dengan pilihan *masked and hidden* dan *protected*. Karena itu branch utama harus dilindungi, dan itu bawaan GitLab. Jika tidak,
  penyiapan berhenti dan menjelaskan caranya.
- **Urutan:** satu `resource_group` per aplikasi, supaya dua deployment tidak bersamaan. Bawaan GitLab tidak menjamin urutannya, jadi engine
  mengubahnya menjadi `oldest_first` setelah deployment pertama. Sebelum itu, beberapa push beruntun dapat terpasang tidak berurutan.
- **Beberapa aplikasi (Fase 6a):** berkas bersama dipanggil sekali untuk setiap aplikasi dengan nama dan folder yang berbeda, dan
  `rules:changes` membatasi pada folder yang berubah.
- **Image build** milik Shiplite berbasis Ubuntu 24.04, sama dengan server, berisi Node, PHP dengan ekstensi yang sama, Composer, Python, dan alat SSH.
  Go, Rust, dan Bun diunduh saat diperlukan. Image dibuat CI Shiplite pada setiap rilis, dan pipeline menyebut digest-nya. Image resmi per
  bahasa tidak cukup, karena Laravel dengan Vite memerlukan PHP dan Node sekaligus.
- Langkah membaca berkas deployment, build, membungkus, dan mengirim **dipindahkan ke satu skrip** yang dipakai GitHub dan GitLab. Tanpa itu,
  keduanya akan berbeda perlahan-lahan.

### 4. Engine

- Catatan repositori di `app.json` mendapat isian `host`. Yang tidak memilikinya berarti GitHub, jadi aplikasi lama tidak berubah.
- `github-setup.js` dan `build-watch.js` dipisah menjadi aturan umum dan bagian khusus penyedia: membaca berkas, menyimpan rahasia, mengusulkan
  berkas, dan membaca build. Aturan umum tetap satu: satu repositori satu ruang, rahasia orang lain tidak ditimpa, dan branch utama
  tidak disentuh.
- Operasi baru di socket admin: `gitlab-connect`, `gitlab-status`, `gitlab-disconnect`, `gitlab-repos`, `gitlab-inspect`. Pekerjaannya:
  `gitlab-setup`. Semuanya tercatat di journald tanpa rahasia.
- Permintaan hanya ke `https://gitlab.com`. Pengalihan ke host lain ditolak, dan token tidak pernah diteruskan ke sana.
- `shiplite-deploy-ssh` menerima subgrup, dan tautan commit mengikuti asalnya.

### 5. Status dan penjelasan kegagalan

- Pemantau lima menit yang ada juga menanyakan pipeline GitLab. Statusnya disamakan: menunggu, berjalan, berhasil, gagal, dibatalkan.
- Log dibersihkan dari penanda bagian dan warna GitLab, lalu diberikan kepada aturan yang sama. Setiap aturan GitHub yang dipakai untuk GitLab harus
  memiliki contoh log GitLab.
- Penyebab baru khusus GitLab: jatah menit habis, akun belum diverifikasi, tidak ada runner, variabel tidak tersedia karena branch tidak
  dilindungi, dan `.gitlab-ci.yml` tidak valid.

### 6. Panel

- **Tambah aplikasi** menampilkan pilihan GitHub atau GitLab hanya jika keduanya terhubung. Jika hanya satu, langkahnya tidak bertambah.
- Kata "pull request" menjadi "merge request" untuk aplikasi GitLab.
- **Jalur salin manual** mendapat pilihan GitLab: isi `.gitlab-ci.yml` dan daftar variabel dengan pengaturannya. Ini juga berlaku untuk GitLab yang
  dipasang sendiri dan untuk orang yang tidak ingin menyimpan token di server.
- Panduan menyebut jatah menit. Contoh perhitungan: build empat menit berarti kira-kira 100 deployment per bulan. Pipeline tes yang sudah ada
  memakai jatah yang sama.

## Dibagi dua

| Bagian | Isi | Berguna sendiri |
|---|---|---|
| **1** | skrip bersama, image, pipeline, subgrup, jalur salin manual | Ya: repositori GitLab sudah dapat di-deploy tanpa token |
| **2** | sambungan token, daftar proyek, merge request, status, dan penjelasan kegagalan | Memerlukan bagian 1 |

## Yang harus dibuktikan sebelum rencana kerja dikunci

Memerlukan akun GitLab percobaan dan proyek kosong. Semua fakta GitLab di atas baru berasal dari dokumentasinya.

1. Token dengan izin di atas cukup untuk semua langkah, dan jawabannya untuk izin yang kurang dapat dikenali.
2. Membuat variabel yang namanya sudah ada ditolak dengan jelas tanpa izin membaca variabel.
3. Kunci SSH dalam base64 diterima sebagai *masked and hidden* dan terbaca benar di pekerjaan.
4. Blok `include` di awal `.gitlab-ci.yml` yang sudah ada tidak mengubah pekerjaan lain, dan pekerjaan Shiplite menunggu tesnya. Tahap `.post` tidak
   berjalan jika tidak ada pekerjaan lain, jadi pemilihan tahapnya harus diuji.
5. `resource_group` dapat diatur setelah deployment pertama.
6. Ukuran image, waktu mengunduhnya di runner gratis, dan menit yang terpakai untuk aplikasi kecil. *Diukur di laptop 2026-12-28:* 225 MB
   terkompresi dengan Node 24, Python 3.12, Composer, dan alat kompilasi, tanpa PHP. PHP dipasang saat diperlukan dalam 36 detik, dan Node versi lain
   dalam 9 detik.
7. Nama izin dan tautan pembuatan token di halaman GitLab yang sekarang.

## Pengujian dan selesai kalau

- Server GitLab tiruan untuk CI: token berakhir, izin kurang, proyek dihapus, batas permintaan, dan jawaban terputus di tengah penyiapan.
- Tes bahwa token tidak muncul di journal, log, audit, argumen proses, atau jawaban ke panel, dan tidak dikirim ke host lain.
- Contoh `.gitlab-ci.yml` yang sudah ada: tanpa `include`, dengan `include`, dengan `workflow`, dengan `default`, dan yang rusak.
- Semua tes GitHub yang ada lolos tanpa diubah setelah kodenya dipisah.
- **Selesai kalau** repositori GitLab dengan satu aplikasi, dan repositori GitLab berisi frontend dan backend yang sudah memiliki pipeline tes,
  menjadi aplikasi hidup dari panel dengan satu kali penggabungan di GitLab, dan build yang sengaja dibuat gagal dijelaskan di panel.

## Risiko

| Risiko | Penanganan |
|---|---|
| **Token dapat menulis ke branch utama** jika pemiliknya boleh. Engine tidak melakukannya, tetapi pencuri token dapat | Hanya proyek yang dipilih, disimpan hanya untuk root, dapat dicabut kapan saja |
| Panel yang dikuasai dapat mengambil token saat ditempel | Sama dengan risiko sambungan GitHub; panduan menyebut untuk mencabutnya di GitLab |
| GitLab mengubah nama izin atau API | Pemeriksaan sambungan menyebut izin yang kurang |
| Image bersama yang disusupi mengenai semua pengguna | Dibuat CI, disebut dengan digest, dan hanya berganti saat rilis |
| Pemisahan kode merusak sambungan GitHub | Tes yang ada tidak diubah, dan dirilis lebih dahulu sebagai rilis uji |

## Rujukan

- [Fine-grained personal access token](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens/) dan
  [izin per operasi](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens_rest/)
- [Izin terbatas untuk aplikasi OAuth](https://docs.gitlab.com/integration/oauth_provider/)
- [Project access token](https://docs.gitlab.com/user/project/settings/project_access_tokens/)
- [Variabel CI/CD](https://docs.gitlab.com/ci/variables/), [`include`, `rules`, dan tahap](https://docs.gitlab.com/ci/yaml/),
  [`resource_group`](https://docs.gitlab.com/ci/resource_groups/)
- [Menit build](https://docs.gitlab.com/ci/pipelines/compute_minutes/)
