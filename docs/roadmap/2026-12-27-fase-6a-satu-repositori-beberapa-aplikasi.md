# Shiplite Fase 6a: Satu repositori, beberapa aplikasi (rancangan teknis)

Status: **disetujui pemilik 2026-12-27** ("YAP"), dikerjakan 2026-12-27 sampai 2026-12-28. Isinya dicocokkan dengan kode `v0.8.0-rc.2`. Rilis
sasaran: `v0.9.0`. Fase 6b (GitLab) memakai hasil fase ini, tetapi dapat disetujui terpisah.

## Tujuan

Repositori yang berisi frontend dan backend dapat ditambahkan dari panel seperti repositori biasa: Shiplite menemukan setiap
aplikasinya, menjalankannya dengan bahasa masing-masing, dan mengatur alamatnya.

Permintaan pemilik (2026-12-27): "deteksi yang satu repo ada folder backend atau frontend … secara runtime atau jalanin apps nya
juga pasti beda untuk config di web server caddy nya … jangan hanya terpaku satu contoh saja".

**Bukan tujuan:**
- Dockerfile dan Docker Compose.
- Menghapus awalan alamat sebelum diteruskan (`/api/users` menjadi `/users`). Backend menerima alamat lengkap, seperti di
  semua contoh yang diperiksa. Dapat ditambahkan jika ada yang memerlukannya.
- Menerbitkan frontend dan backend pada saat yang persis sama.
- Mengatur worker dan jadwal dari formulir (tetap lewat berkas deployment).
- Repositori yang dipakai bersama oleh dua ruang.

**Anti-tujuan:**
- Menebak pembagian alamat tanpa persetujuan pengguna.
- Mengubah cara kerja repositori yang hanya berisi satu aplikasi.
- Membuat satu aplikasi yang gagal ikut mematikan pasangannya.

## Pola yang ditemukan

Tiga repositori nyata diperiksa, ditambah satu pola yang umum. Keempatnya harus dapat dipakai:

| Pola | Contoh | Proses di server |
|---|---|---|
| **A.** Satu domain, dibagi oleh web server | Next.js + Slim; `/api` ke PHP, sisanya ke Next.js | 2 |
| **B.** Satu domain, frontend meneruskan ke backend | Next.js + Laravel; `rewrites` di `next.config.ts` | 2 |
| **C.** Backend menyajikan hasil build frontend | FastAPI + Vite; `web/dist` disajikan oleh Python | 1 |
| **D.** Dua domain | `toko.com` dan `api.toko.com` | 2, atau 1 jika frontend statis |

Pola B tidak memerlukan bentuk sendiri: setelah Caddy membagi alamatnya, `/api` langsung sampai ke backend dan `rewrites` di
Next.js tidak terpakai lagi. Pengaturannya boleh tetap ada, karena masih berguna saat pengembangan.

## Keadaan sekarang (hasil pemeriksaan kode)

- **Repositori seperti ini ditolak.** `engine/lib/detect.js` mengenali aplikasi di subfolder, lalu berhenti dengan "repositori berisi
  beberapa proyek belum didukung".
- **Penebaknya sudah cukup.** Dijalankan pada setiap folder secara terpisah, penebak yang ada sekarang memberi usulan yang benar
  jenisnya untuk keenam folder dari tiga repositori itu, tanpa diubah: Next.js (dua kali), Laravel, PHP dengan Composer,
  FastAPI, dan React dengan Vite. Yang kurang hanya cara menemukan foldernya.
- **Satu repositori terikat ke satu aplikasi** (`checkRepoFree`), karena nama secret `DEPLOY_SSH_KEY` hanya satu.
- **Workflow bersama** membaca `deploy.json` di akar repositori dan menjalankan build di sana. Antreannya memakai nama
  repositori. GitHub hanya menyimpan satu yang menunggu per antrean dan membatalkan yang lebih lama, jadi tiga aplikasi dalam satu
  repositori dapat kehilangan deployment.
- **Satu domain milik satu aplikasi.** `conflicts()` menolak domain yang sama, dan setiap aplikasi menulis berkas Caddy sendiri. Dua
  berkas dengan domain yang sama membuat Caddy menolak seluruh pengaturannya.
- **Nilai saat build tidak sampai.** `NEXT_PUBLIC_*` dan `VITE_*` hanya ditandai di formulir, karena build berjalan di GitHub.
  Tanpa itu, frontend di pola D tidak mengetahui alamat backend-nya.
- Aplikasi dapat menghubungi port aplikasi lain di `127.0.0.1`, jadi frontend sudah dapat memanggil backend dari dalam server.

## Pendekatan yang dipertimbangkan

**Bentuk di server**
1. **Setiap folder menjadi aplikasi Shiplite biasa, dan panel mengelompokkannya.** *(Dipilih.)* Variabel, log, batas RAM, database,
   cadangan, dan pengembalian versi langsung berlaku untuk masing-masing. Frontend yang gagal tidak menyentuh backend.
2. **Satu aplikasi dengan beberapa proses.** Terlihat lebih ringkas, tetapi deployment, kesehatan, runtime, dan pengembalian versi harus
   dirancang ulang, dan kesalahan satu bagian membatalkan semuanya. Ditolak.

**Tempat berkas deployment**
1. **`.shiplite/<nama aplikasi>.json` di akar repositori, dengan isian `directory`.** *(Dipilih.)* Semua berkas ada di satu tempat, dan
   bentuk yang sama berlaku untuk folder yang mandiri maupun workspace.
2. **`deploy.json` di setiap folder.** Lebih lazim. Ditolak: build workspace berjalan dari akar repositori dan `node_modules`-nya juga ada
   di sana, sehingga alamat berkas di dalamnya menjadi membingungkan.
3. **Satu `deploy.json` berisi daftar aplikasi.** Ditolak: format berubah untuk semua orang, dan mengubah satu aplikasi memicu
   deployment yang lain.

**Membagi satu domain**
1. **Caddy membagi menurut awalan alamat.** *(Dipilih.)* Berlaku untuk semua framework, tanpa CORS, dan cookie masuk tetap satu.
2. **Mengandalkan frontend untuk meneruskan.** Hanya berlaku untuk framework yang memiliki server, dan setiap permintaan API melewati
   Node. Tetap berjalan jika pengguna menghendakinya, tetapi bukan usulan.

## Keputusan

### 1. Menemukan aplikasi

Engine mencari folder yang memuat berkas proyek (`package.json`, `composer.json`, `go.mod`, `Cargo.toml`, `requirements.txt`,
`pyproject.toml`), paling dalam tiga tingkat. **Yang dibaca isinya, bukan namanya**: `tampilan` dan `mesin` sama baiknya dengan `web`
dan `api`. Folder yang hanya berisi `index.php`, `manage.py`, atau `index.html` juga dihitung, selama tidak ada proyek di sekelilingnya.
Setiap folder diberikan kepada penebak yang ada, seolah-olah folder itu akar repositori.

- **Dianggap aplikasi** hanya jika penebak mengenalinya dan ada yang dapat dijalankan atau disajikan. `packages/ui` tanpa perintah
  `start` tampil sebagai "pustaka" dan tidak dicentang.
- Folder tes, dokumentasi, contoh, `vendor`, dan `node_modules` dilewati, seperti sekarang.
- Paling banyak enam folder diperiksa. Sisanya disebut namanya, dan pengguna dapat memilih folder lain.
- **Peran** ditentukan dari jenisnya: Next.js, Nuxt, SvelteKit, Astro, Vite, dan situs statis adalah frontend; yang lain backend.
  Peran hanya dipakai untuk usulan nama dan alamat.
- **Pola C** dikenali jika akar repositori adalah aplikasi dan satu subfolder adalah frontend statis. Panel bertanya: "Apakah folder
  `web` disajikan oleh aplikasi utama?" Jika ya, hasilnya satu aplikasi dan build frontend digabungkan ke build-nya. Jika tidak,
  dua aplikasi.
- **Repositori dengan `deploy.json` di akar tetap seperti sekarang.** Aplikasi berikutnya dari repositori itu memakai
  `.shiplite/<nama>.json`, dan yang lama tidak perlu dipindahkan.

### 2. Berkas deployment

Isinya sama dengan `deploy.json`, ditambah tiga isian:

```json
{
  "name": "toko-web",
  "type": "node",
  "node": "24",
  "domains": ["toko.example.com"],
  "directory": "apps/web",
  "build": "npm ci && npm run build",
  "build_env": { "NEXT_PUBLIC_SITE_NAME": "Toko" }
}
```

```json
{
  "name": "toko-api",
  "type": "php",
  "php": "8.4",
  "domains": ["toko.example.com"],
  "paths": ["/api", "/storage"],
  "directory": "apps/api",
  "root": "public"
}
```

| Isian | Arti | Dibaca oleh |
|---|---|---|
| `directory` | folder tempat build berjalan dan paket diambil; tidak diisi berarti akar repositori | workflow |
| `build_env` | nilai saat build, tersimpan terbuka di repositori | workflow |
| `paths` | bagian domain yang dilayani; tidak diisi berarti seluruhnya | server |

- `directory` dan `build_env` dibuang sebelum paket dikirim, jadi server tidak perlu mengenalnya. Keduanya juga berlaku di `deploy.json`
  biasa.
- **`build_env` bukan tempat rahasia.** Formulir mengatakannya, dan menolak nama yang tampak seperti rahasia, misalnya yang mengandung
  `SECRET`, `PASSWORD`, `TOKEN`, atau `PRIVATE`. Penolakan itu pengaman terhadap kelalaian, bukan jaminan.
- `paths` hanya untuk aplikasi yang memiliki proses: 1 sampai 10 awalan, masing-masing diawali `/`, tanpa `*`, tidak boleh `/`,
  dan tidak boleh mencakup alamat pemeriksaan sertifikat (`/.well-known/acme-challenge`).

**Workspace** (npm, pnpm, yarn, Turborepo): `directory` tidak diisi, dan perintahnya menyebut folder aplikasinya, misalnya
`npm run build --workspace apps/web`. Paketnya memuat `node_modules` di akar, `packages`, dan folder aplikasinya. Next.js dengan keluaran
standalone hanya memerlukan hasil build-nya.

### 3. Domain bersama

**Aturan:** untuk setiap domain ada paling banyak satu aplikasi tanpa `paths` (aplikasi utama), dan tidak ada dua aplikasi dengan awalan
yang sama atau bertumpuk. Semuanya harus berada di ruang yang sama. Pelanggaran ditolak sebelum versi baru dinyalakan, dengan menyebut
aplikasi dan awalannya.

- **`paths` saja tidak cukup untuk masuk ke domain aplikasi lain.** Kunci satu aplikasi tidak boleh memberi akses ke alamat, pengunjung, dan
  cookie aplikasi lain. Keduanya harus terhubung dengan repositori yang sama, atau diizinkan root sekali dengan
  `sudo shiplite domain-share <nama> <domain>` (ditambahkan sesudah pemeriksaan keamanan, 2026-12-28).
- **Satu berkas Caddy per domain bersama.** Isinya disusun dari semua aplikasi yang memakai domain itu. Awalan `/api` cocok dengan `/api` dan
  `/api/…`, tetapi tidak dengan `/apix`. Alamat diteruskan utuh.
- Menulis ulang dilakukan di bawah satu kunci untuk semua aplikasi, diperiksa Caddy lebih dahulu, dan isi lama dipasang kembali jika
  ditolak. Jadi satu deployment tidak dapat merusak situs pasangannya.
- **Urutan bebas.** Backend yang lebih dahulu hidup langsung menjawab di awalannya; alamat lain dijawab 404 sampai frontend menyusul.
- **Aplikasi utama dihapus:** awalan backend tetap hidup, selebihnya 404. **Backend dihapus:** alamatnya kembali ke aplikasi utama. Panel
  menyebutkannya sebelum penghapusan.
- `redirect_www` hanya diatur di aplikasi utama. Domain `www` mengikuti pembagian yang sama.
- DNS dan sertifikat tetap satu per domain. Pembersihan catatan DNS memeriksa dahulu apakah aplikasi lain masih memakainya.
- **Pindah ruang** untuk aplikasi yang berbagi domain ditolak sampai domainnya dipisah. Membekukan ruang berlaku untuk seluruh domainnya.
- **Awalan bukan pembatas akses.** `/api/../x` diteruskan apa adanya oleh Caddy, jadi backend tetap memeriksa penggunanya sendiri.

**Usulan awalan** berasal dari kode, dan selalu ditampilkan untuk disetujui:

| Sumber | Usulan |
|---|---|
| `rewrites` di `next.config.*`, `server.proxy` di `vite.config.*` | awalan yang tertulis di sana |
| Laravel | `/api`; `/storage`, `/sanctum`, dan `/broadcasting` jika dipakai |
| Folder unggahan publik (`public/uploads`) | `/uploads` |
| Backend lain | `/api` |

Awalan yang juga ada sebagai folder halaman di frontend (`src/app/api` di Next.js) diperingatkan, karena halaman itu tidak akan terbuka lagi.

### 4. GitHub

- **Satu workflow per aplikasi:** `.github/workflows/deploy-<nama>.yml`. Pemicunya push ke branch utama yang mengubah `directory`, berkas
  deployment, atau workflow itu sendiri. Untuk workspace ditambah `packages` dan berkas kunci di akar. Mengubah frontend tidak
  men-deploy backend.
- Workflow bersama mendapat masukan `app`. Tanpa masukan itu ia membaca `deploy.json` seperti sekarang.
- **Antrean memakai nama aplikasi**, bukan nama repositori.
- **Secret:** kunci menjadi `DEPLOY_SSH_KEY_<NAMA>`, misalnya `DEPLOY_SSH_KEY_TOKO_WEB`. Alamat server, kunci host, dan port dipakai
  bersama, dan baru dihapus bersama aplikasi terakhir dari repositori itu. Setiap kunci tetap hanya dapat men-deploy satu aplikasi.
- **Satu pull request** berisi semua berkas untuk aplikasi yang dicentang. Yang boleh ditulis engine bertambah menjadi
  `.shiplite/<nama>.json` dan `.github/workflows/deploy-<nama>.yml`, hanya untuk nama aplikasi yang terdaftar di repositori itu.
- `checkRepoFree` berubah: satu repositori boleh dipakai beberapa aplikasi di ruang yang sama. Dua ruang tetap ditolak.
- Pemantau build (Fase 5a) mencari workflow menurut nama berkas aplikasinya, dan tetap membaca repositori itu sekali per putaran.

### 5. Tambah aplikasi

1. **Pilih repositori.** Jika hanya ada satu aplikasi, langkahnya tidak berubah.
2. **Aplikasi yang ditemukan.** Daftar pendek dengan logo, folder, dan alasan tebakannya. Pengguna mencentang yang ingin dipasang.
3. **Alamat.** Dua pilihan dengan gambar kecil: **satu domain** (disarankan) atau **domain sendiri-sendiri**. Awalan backend dapat diubah.
4. **Pengaturan setiap aplikasi**, satu bagian per aplikasi dan yang sudah lengkap tertutup.
5. **Variabel dan database** per aplikasi. Untuk frontend, panel menawarkan alamat backend dari dalam server
   (`http://127.0.0.1:<port>`) jika namanya terlihat cocok, seperti `API_URL`. Untuk pola D, `NEXT_PUBLIC_API_URL` atau `VITE_API_URL`
   ditawarkan sebagai `build_env`.
6. **Satu pull request**, lalu kemajuan setiap aplikasi ditampilkan berdampingan.

Jika satu aplikasi gagal didaftarkan, yang lain tidak dibatalkan. Tombol yang sama melanjutkan yang belum selesai.

Di halaman **Aplikasi**, aplikasi dari repositori yang sama tampil dalam satu kelompok dengan nama repositorinya. Baris backend menampilkan
alamat lengkapnya, misalnya `toko.example.com/api`. Halaman setiap aplikasi menautkan ke pasangannya.

### 6. RAM

Dua proses memerlukan RAM dua proses. Usulan batasnya sekarang 400 MB untuk Next.js dan 300 MB untuk PHP. Langkah alamat menampilkan jumlah
batas RAM semua aplikasi terhadap RAM server, dengan peringatan yang sudah ada jika terlampaui. Frontend statis tidak memakai proses, dan
panel menyebutkannya pada Vite.

## Batas yang disebut terus terang di panel

- **Frontend dan backend tidak terbit bersamaan.** Perubahan yang harus serentak memerlukan backend yang menerima bentuk lama dan baru.
- **Build frontend yang memanggil API** gagal jika backend belum hidup. Panel menyarankan menjalankan ulang build setelah backend hidup.
- **Pengembalian versi** hanya untuk satu aplikasi. Pasangannya tetap pada versinya.
- **Domain sendiri-sendiri** memerlukan CORS di backend. Shiplite tidak dapat mengaturnya; panduan memberi contohnya.

## Yang sudah dibuktikan (2026-12-27)

- Penebak yang ada, dijalankan pada setiap folder dari tiga repositori nyata, mengenali keenam aplikasinya. Dua hal masih harus diperiksa
  tangan seperti pada repositori biasa: Next.js tanpa keluaran standalone, dan aturan `.htaccess` di backend PHP.
- Di Caddy 2.11.9 (container), satu domain dibagi ke dua server: `/api`, `/api/`, dan `/api/v1/health` ke backend; `/apix`, `/uploadsx`,
  dan `/x?y=/api` ke frontend. Penulisan `/API/v1`, `//api/v1`, dan `/%61pi/v1` juga sampai ke backend.
- Frontend statis dan backend dalam satu domain: 404 dari backend tidak berubah menjadi halaman 404 atau `index.html` milik frontend,
  dan backend yang mati menjawab 502 tanpa mengganggu frontend.
- Dua berkas Caddy dengan domain yang sama memang ditolak ("ambiguous site definition").

## Hasil pembuktian yang tersisa (2026-12-28)

1. **Workspace.** npm: tiga aplikasi dari satu repositori dibangun, dikirim, dan berjalan di server uji. pnpm: Next.js dan Express dibangun,
   dipaketkan, dan dijalankan di folder lain dengan usulan Shiplite, termasuk symlink-nya. Paket pnpm besar (133 MB per aplikasi pada contoh
   itu), karena `node_modules` di akar memuat pustaka semua aplikasi. Untuk Next.js, keluaran standalone menghindarinya.
2. **Satu penggabungan menjalankan workflow setiap aplikasi**, termasuk yang baru ditambahkan di sana. Dibuktikan dengan GitHub tiruan dan mesin
   build sungguhan, belum di GitHub sendiri.
3. **Masuk di Laravel** (cookie sesi, CSRF, alamat https) melalui domain bersama berhasil. WebSocket tidak diuji khusus: Caddy
   meneruskannya dengan arahan yang sama seperti pada situs satu aplikasi.
4. **RAM diam** menurut systemd: Next.js 50 MB dan Laravel 40 MB, sesudah beberapa permintaan. Itu bukan angka saat ramai.
5. **Pembaruan dari 0.8 dan jalan kembali** diuji di `release/e2e-upgrade.sh`. Aplikasi yang berbagi domain tetap menjawab di 0.8, tetapi tidak
   dapat di-deploy sampai server diperbarui lagi; `docs/upgrade-notes.md` menyebutkannya.
6. **Pembekuan ruang** yang berisi domain bersama baru diuji dengan tes unit, belum di server uji.

## Pengujian dan selesai kalau

- Tes unit pencari folder: keempat pola, workspace, pustaka tanpa aplikasi, folder bersarang, lebih dari enam folder, `package.json` rusak.
- Tes domain bersama di Caddy sungguhan: urutan deployment dibalik, pengembalian versi, penghapusan salah satu, pembekuan ruang, dan dua
  deployment yang bersamaan.
- Tes dengan panel yang dikuasai: tidak dapat menulis berkas untuk aplikasi lain, mengambil awalan di domain milik ruang lain, atau menghapus
  secret yang masih dipakai.
- Semua tes repositori satu aplikasi yang ada lolos tanpa diubah.
- Halaman baru diperiksa di 360, 800, dan 1280 px, terang dan gelap.
- **Selesai kalau** empat repositori contoh, satu untuk setiap pola, menjadi aplikasi hidup dari panel dengan satu kali penggabungan di GitHub,
  dan mengubah frontend saja tidak men-deploy backend.

## Risiko

| Risiko | Penanganan |
|---|---|
| Pengaturan domain bersama yang salah mematikan dua aplikasi sekaligus | Diperiksa Caddy sebelum dipakai, isi lama dipasang kembali |
| Awalan yang salah menutup halaman frontend | Diusulkan dari kode, selalu disetujui, dan diperingatkan jika bertumpuk |
| Rahasia tertulis di `build_env` | Peringatan, dan penolakan nama yang mencurigakan |
| Lebih banyak kunci di satu repositori | Setiap kunci hanya untuk satu aplikasi; workflow di repositori itu memang dapat membaca semuanya |
| RAM server kecil | Jumlahnya ditampilkan sebelum aplikasi didaftarkan |

## Urutan kerja

1. Pembuktian di atas. 2. `directory`, `build_env`, dan workflow per aplikasi. 3. `paths` dan domain bersama di engine. 4. Beberapa aplikasi per
repositori: secret, pull request, pemantau build. 5. Pencari folder. 6. Tambah aplikasi dan pengelompokan di panel. 7. Uji ujung ke ujung,
panduan, dan tinjauan keamanan.
