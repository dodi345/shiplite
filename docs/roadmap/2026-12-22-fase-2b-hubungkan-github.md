# Shiplite Fase 2b: Hubungkan GitHub dan akun pengguna (rancangan teknis)

Status: **disetujui pemilik 2026-12-22** ("okey gaskeun kalo gitu"); isinya sudah dicocokkan dengan
kode. Rilis sasaran: `v0.5.0`, setelah
Fase 2a (`v0.4.0`).

## Tujuan

Orang yang baru memasang Shiplite, dengan akunnya sendiri, bisa sampai ke aplikasi yang hidup tanpa menulis
`deploy.json`, tanpa menyalin secret, dan tanpa harus memakai Cloudflare.

Permintaan pemilik (2026-12-22): "ketika mau buat app baru, misal belum ada deploy.json, nanti sistem bisa otomatis
buatin di repositori nya gak? … kalo user belum nambahin credentials cloudflare gimana? Serta credentials yang emang
perlu disiapkan atau dihubungkan sama user, kan gamungkin pake cred gua."

**Bukan tujuan v0.5.0:**
- GitLab, Bitbucket, dan penyedia DNS otomatis selain Cloudflare.
- Build di server, Dockerfile, dan aplikasi di subfolder repositori (monorepo). Panel menjelaskan bahwa itu belum didukung.
- Menggabungkan pull request dari panel.
- Lebih dari satu akun atau organisasi GitHub per server. Repositori di akun lain memakai jalur salin manual.
- Database, worker, dan cron dari GUI (tetap lewat `deploy.json`).
- Ruby dan Elixir. Bahasa lain yang tidak disebut di bagian 3 tetap dapat dipakai sebagai **Program lain**, diisi manual.

**Anti-tujuan:**
- Mewajibkan GitHub App: jalur salin manual dan perintah terminal tetap ada.
- Mengubah branch utama repositori tanpa persetujuan pemiliknya, atau menimpa `deploy.json` yang sudah ada.
- Layanan pusat milik Shiplite. Tidak ada server perantara; setiap server berbicara langsung dengan akun pemiliknya.
- Menjalankan kode dari repositori saat menebak framework.

## Keadaan sekarang (hasil pemeriksaan kode)

- Langkah 2 Tambah aplikasi menampilkan tiga secret, `deploy.json`, dan workflow untuk disalin. Kunci SSH melewati peramban.
- Bawaan formulir hanya per bahasa. Tidak ada tebakan framework, dan repositori tidak dibaca.
- **`PORT` tidak diberikan ke aplikasi.** Aplikasi yang membaca `PORT` memakai port bawaannya sendiri, sehingga deployment
  pertama gagal kecuali pengguna mengisi `PORT` di variabel.
- **Cek sehat bawaan formulir, `/health`** (PHP: `/up`), tidak ada di kebanyakan aplikasi. Bawaan engine `/`, dan status
  200–399 diterima.
- **Tanpa token Cloudflare** deployment berjalan, dan Caddy mengurus sertifikat setelah catatan A dibuat sendiri.
  **Dengan token yang melihat setidaknya satu zona**, domain di luar zona itu membuat deployment ditolak. Jadi satu server tidak dapat
  memakai domain otomatis dan domain di penyedia lain sekaligus.
- Kredensial disimpan per server dan tidak ada di paket rilis: Cloudflare dan S3 di `/etc/shiplite` (hanya root),
  pemberitahuan di variabel aplikasi `panel`. Pengaturannya tersebar di Domain, Cadangan, dan Pengaturan. Sambungan
  Cloudflare dan S3 dapat diganti, tetapi belum dapat diputuskan. Tidak ada panduan membuat tokennya atau urutan mulai untuk pengguna baru.
- Mendaftarkan aplikasi selalu membuat kunci deployment dan mengembalikannya ke panel. Variabel baru dapat diisi setelah itu.
- `start` aplikasi Node harus berbentuk `node <berkas>`. Workflow bersama belum menyiapkan pnpm atau bun, dan templat
  pemanggilnya hanya memantau branch `main` tanpa meneruskan `DEPLOY_PORT`.

## Pendekatan yang dipertimbangkan

**Akses ke GitHub**
1. **GitHub App milik pengguna, dibuat dari panel lewat manifest.** *(Dipilih.)* Pengguna memilih repositori yang boleh
   dibuka, izinnya sempit, dan token kerjanya berlaku satu jam.
2. **Satu GitHub App milik Shiplite.** Lebih mudah bagi pengguna. Ditolak: kunci App itu harus ada di server kami, dan
   semua pengguna bergantung padanya.
3. **Personal access token.** Paling mudah dibuat. Ditolak sebagai jalur utama: sering diberi izin ke semua repositori
   dan kedaluwarsa. Yang tidak ingin GitHub App memakai jalur salin manual.

**Cara `deploy.json` masuk ke repositori**
1. **Pull request.** *(Dipilih.)* Pengguna melihat isinya, branch terlindungi tetap aman, dan `build` di dalamnya baru
   berjalan setelah ia menggabungkannya. Batasnya ada di bagian 2 (workflow yang sudah ada).
2. **Commit langsung ke branch utama.** Satu langkah lebih singkat. Ditolak: langsung memicu deployment dan memberi panel
   kuasa mengubah kode tanpa pemeriksaan.
3. **Pengaturan disimpan di server, tanpa berkas di repositori.** Ditolak untuk rilis ini: dua sumber kebenaran, dan
   workflow membaca `deploy.json` dari repositori.

## Keputusan

### 1. Menghubungkan GitHub

1. **Sambungan › GitHub › Hubungkan** (kode 2FA). Pilih akun pribadi atau nama organisasi.
2. Peramban mengirim manifest ke GitHub. Nama App `Shiplite <nama server> <4 huruf acak>`
   (dipotong sesuai batas panjang GitHub), tidak publik, tanpa webhook.
   Pengguna menekan tombol buat di GitHub.
3. GitHub mengembalikan peramban ke halaman panel dengan kode sekali pakai (batas GitHub: satu jam). Cookie sesi panel
   `SameSite=Strict` tidak ikut pada permintaan itu, jadi halaman tersebut mengirim `code` dan `state` sendiri lewat POST
   dari asal yang sama. Alamat kembali diambil dari pintu panel yang aktif, bukan dari header Host.
4. Pengguna memasang App dan memilih repositori. Panel menanyakan daftar pemasangannya ke GitHub, tidak menunggu GitHub
   memanggil balik, jadi alamat tunnel yang berubah tidak memutus sambungan.

Izin App: Contents, Workflows, Secrets, dan Pull requests (tulis); Actions dan Metadata (baca).

- Kunci App disimpan engine di `/etc/shiplite/github.json` (root, 600) dan ikut aturan rahasia yang sama dengan token
  Cloudflare. **Panel tidak pernah menerimanya**, begitu juga token kerjanya.
- Token kerja dibuat per operasi, dibatasi ke satu repositori dan izin yang diperlukan, dan hanya ada di memori.
- **`state` diperiksa engine, bukan hanya panel.** Engine menyimpan hash-nya (root, 600, berlaku satu jam, sekali pakai),
  karena setiap permintaan ke agent adalah proses baru. `code` dan `state` disamarkan di log.
- **Satu App pada satu waktu, milik akun yang diminta.** Engine menyimpan nama organisasi yang diminta bersama hash itu, dan
  menolak App milik akun lain. Selama sebuah App terhubung, sambungan baru ditolak sampai yang lama diputuskan. Untuk akun
  pribadi namanya tidak ditanyakan, jadi yang diperiksa hanya bahwa pemiliknya bukan organisasi. Pemilik App selalu tampil
  di **Sambungan** dan tercatat di journald.
- CSP panel (`form-action 'self'`) tidak dilonggarkan. Formulir ke GitHub ada di satu halaman kecil yang dikecualikan dari
  CSP umum dan memakai CSP sendiri, yang hanya mengizinkan `https://github.com`.
- Kode 2FA diminta saat menghubungkan, mendaftarkan aplikasi, membuat pull request, dan memutuskan. Langkah kembali dari
  GitHub memakai persetujuan dari langkah menghubungkan.
- **Putuskan** menghapus kunci dari server dan memberi tautan untuk menghapus App di GitHub. Aplikasi yang sudah ada tetap
  dapat di-deploy, karena secret-nya sudah di repositori.

### 2. Operasi engine

Hanya di socket admin, masing-masing sempit dan tercatat di journald tanpa rahasia:

| Operasi | Isi |
|---|---|
| `github-start`, `github-finish`, `github-status`, `github-disconnect` | sambungan |
| `github-repos` | daftar repositori yang diizinkan |
| `github-inspect {repo}` | tebakan (bagian 4) dan berkas Shiplite yang sudah ada |
| `github-setup {app, repo, manifest}` | pekerjaan: isi secret, buat pull request |
| `github-runs {app}` | status workflow terakhir dan langkah yang gagal |
| `domain-mode {domain, mode}` | otomatis atau manual (bagian 7) |
| `dns-disconnect`, `backup-disconnect` | putuskan Cloudflare atau penyimpanan cadangan |

- `github-setup` hanya dapat menulis **dua berkas** (`deploy.json`, `.github/workflows/deploy.yml`) di branch
  `shiplite/setup`, dan **empat secret** berawalan `DEPLOY_`. Isi workflow berasal dari templat engine, bukan dari panel.
  `deploy.json` harus lolos pemeriksa yang sama dengan deployment.
- **Pendaftaran dipisah dari pembuatan kunci.** Pada jalur GitHub, `app-register` memesan nama dan port tanpa membuat
  kunci. `github-setup` membuat kunci dan langsung mengirimnya terenkripsi, jadi kunci tidak melewati panel atau peramban. `DEPLOY_PORT` diisi jika SSH server tidak memakai port 22.
- **`github-setup` berjalan sebagai pekerjaan** (Fase 2a bagian 4) dengan kunci per aplikasi dan batas 15 detik per panggilan
  ke GitHub, karena panel berhenti menunggu lebih cepat daripada agent. Semua izin diperiksa sebelum ada yang diubah.
- **Pengulangan** membuat kunci baru dan mengirim ulang semua secret, sebab secret di GitHub tidak dapat dibaca kembali.
  Kunci lama baru dicabut setelah secret baru tersimpan. Pull request yang sama dipakai lagi.
- **Satu repositori terikat ke satu aplikasi.** Engine mencatat secret `DEPLOY_*` yang disimpannya sendiri, sebelum
  mengirimnya. Secret lain dengan nama itu tidak ditimpa atau dihapus, juga jika baru ditambahkan setelah ikatan dibuat,
  kecuali root mengizinkannya dengan `github-link`. Tanpa ini, panel yang dikuasai dapat merusak deployment lain.
- **Memindahkan ikatan aplikasi yang terdaftar hanya dari terminal, tetapi ini bukan pembatas bagi panel yang dikuasai.** Panel
  dapat menghapus aplikasi lalu mendaftarkannya lagi dengan repositori lain yang diizinkan untuk App, dan menentukan sendiri
  ikatan aplikasi yang belum terikat. Karena itu setiap pengikatan, pengiriman kunci, dan penghapusan secret tercatat di
  journald dengan ID dan nama repositorinya, `sudo shiplite list` menampilkan repositori setiap aplikasi, dan README meminta
  keduanya diperiksa sebelum kunci diganti.
- **`build` dari panel tidak boleh berjalan sebelum digabungkan.** Workflow yang sudah ada di repositori ikut terbawa ke branch
  `shiplite/setup`. Jika `deploy.json` belum ada dan sebuah workflow di branch utama sudah memakai Shiplite, `github-setup`
  hanya melanjutkan jika pemicunya sama dengan templat: push ke branch utama saja. Selain itu ia menolak sebelum ada yang
  diubah. Perbandingannya teks, bukan pengurai YAML, jadi penulisan yang tidak dikenal juga ditolak. **Batasnya:** yang dibaca
  paling banyak sepuluh berkas workflow (`deploy.yml` lebih dahulu), masing-masing paling besar 256 KB. Workflow yang
  menjalankan perintah dari `deploy.json` tanpa memanggil workflow Shiplite, atau memanggilnya lewat repositori lain, tidak
  dikenali. Pemeriksaan ini juga hanya berlaku pada saat penyiapan; workflow yang diubah sesudahnya tidak diperiksa.
- **Pull request tidak berubah diam-diam.** Setiap perubahan menjadi commit baru tanpa force-push, dan engine berhenti jika
  commit terakhir di branch itu bukan buatannya.
- Templat workflow memakai branch utama repositori dan meneruskan `DEPLOY_PORT`.
- **Ganti kunci deployment** memperbarui secret otomatis. **Hapus aplikasi** menawarkan penghapusan secret di repositori.
- Mengisi secret memerlukan enkripsi libsodium sealed box, yang tidak ada di Node (tidak ada XSalsa20, dan BLAKE2b hanya 64
  byte). Engine tetap tanpa dependensi npm: pustaka kecil yang sudah diaudit disalin ke repositori dengan versi, checksum,
  dan lisensinya, lalu diuji terhadap `libsodium-wrappers` di CI.

### 3. Bahasa yang didukung

Permintaan pemilik (2026-12-22): "harus mendukung … yang emang sering dipake". Yang membedakan bahasa bukan banyaknya,
melainkan **cara menjalankannya di server**. Hanya ada tiga cara, dan ketiganya sudah ada di engine:

| Cara | Bahasa | Di server |
|---|---|---|
| Runtime di server | JavaScript/TypeScript (Node), PHP, Python | dipasang sekali, dipakai bersama |
| Program jadi (`type: "binary"`) | Go, Rust, Bun, Java/Kotlin, C# (.NET) | tidak ada yang dipasang |
| Situs statis | HTML, Astro, Vite, React, Vue | tidak ada proses |

- **Formulir menampilkan bahasa, engine menyimpan cara menjalankannya.** Sekarang keduanya disamakan, sehingga "Go" berarti
  semua program. Bahasa aplikasi disimpan terpisah di `app.json` untuk nama dan logo; `type` di `deploy.json` tidak
  bertambah.
- Untuk build di GitHub, `deploy.json` tipe `binary` mendapat pilihan versi `rust`, `bun`, `java`, dan `dotnet` di samping
  `go`, paling banyak satu. Workflow menyiapkan alatnya.
- **Rust** menghasilkan satu program. **Bun** memakai `bun build --compile`; framework yang tidak mendukungnya memakai Node.
- **Java/Kotlin** membawa JRE kecil buatan `jlink` di dalam paketnya, dan **.NET** diterbitkan *self-contained*. Server
  tidak perlu memasang keduanya, dan dua aplikasi dapat memakai versi berbeda. Konsekuensinya, perbaikan keamanan JRE atau
  .NET baru masuk saat aplikasi di-deploy ulang.
- `PORT` tidak dibaca semua framework. Usulan perintah menyebut port-nya langsung jika perlu, misalnya
  `--server.port={port}` untuk Spring Boot dan `--urls http://127.0.0.1:{port}` untuk ASP.NET Core.
- Java dan .NET memakai RAM jauh lebih banyak daripada Go atau Rust. Usulan batas RAM mengikuti bahasanya, dan formulir
  memperingatkan jika jumlah batas RAM semua aplikasi melebihi RAM server.

**Dibagi dua rilis:** `v0.5.0` memuat Node, PHP, Python, Go, situs statis, Rust, dan Bun. `v0.5.1` menambah Java/Kotlin dan
.NET, karena cara pengemasannya perlu dibuktikan lebih dahulu. Ruby menyusul jika ada yang membutuhkan: ia memerlukan
runtime baru di server dan gem yang dikompilasi.

### 4. Menebak framework

Engine membaca daftar berkas repositori dan beberapa berkas kecil (masing-masing paling besar 256 KB) lewat API GitHub.
Tidak ada yang diunduh ke disk atau dijalankan. Penebaknya fungsi murni: daftar berkas dan isinya masuk, usulan keluar.

| Tanda | Usulan |
|---|---|
| `next` di `package.json` | Node; keluaran standalone jika proyeknya memakai itu, selain itu `next start` tanpa perlu mengubah proyek, dengan saran standalone supaya paketnya lebih kecil |
| `astro` | situs statis `dist`; Node jika adapter Node dipakai |
| `nuxt`, `@sveltejs/kit` | Node; situs statis jika memakai adapter statis |
| `vite` tanpa server | situs statis `dist` |
| `express`, `fastify`, `hono`, `@nestjs/core` | Node; skrip `start` dipakai hanya jika berbentuk `node <berkas>`, selain itu diminta |
| `laravel/framework` di `composer.json` | PHP, `/up`, folder `storage`, tawaran migrasi |
| `composer.json` atau `index.php` lain | PHP, folder publik yang ditemukan |
| `django`, `flask`, `fastapi` | Python dengan gunicorn atau uvicorn |
| `go.mod` | Go |
| `Cargo.toml` | Rust, nama program dari berkas itu |
| `bun.lock` dengan `elysia`, atau `hono` untuk Bun | Bun |
| `pom.xml`, `build.gradle` (`v0.5.1`) | Java/Kotlin; Spring Boot dikenali |
| `*.csproj` (`v0.5.1`) | .NET |
| `index.html` tanpa alat build | situs statis tanpa build |
| Tidak dikenali | formulir seperti sekarang, dengan bahasa yang paling mungkin |

- Pengelola paket mengikuti berkas kunci (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`). Workflow
  bersama ditambah penyiapan pnpm dan bun untuk build; menjalankan aplikasi tetap dengan Node. Versi bahasa
  mengikuti `engines`, `.nvmrc`, `composer.json`, `.python-version`, atau `go.mod` jika didukung server.
- Setiap tebakan menyebut alasannya ("Astro, dari package.json") dan semua isiannya dapat diubah.
- **Cek sehat** memakai alamat yang diketahui dari framework-nya. Jika tidak diketahui, `/`, bukan `/health`.
- `deploy.json` yang sudah ada dibaca dan dipakai apa adanya. Yang bermasalah ditampilkan beserta sebabnya; pull request
  hanya menambah berkas yang belum ada.
- Nama variabel dari `.env.example` ditampilkan sebagai isian kosong di langkah variabel. Nilai contohnya tidak dipakai.
  Nama yang dipakai saat build (`VITE_*`, `NEXT_PUBLIC_*`, `PUBLIC_*`) ditandai dan tidak diminta: build berjalan di GitHub,
  jadi nilai di server tidak sampai ke sana.
- Framework yang dikenali disimpan di `app.json` dan menentukan logo aplikasi. Aplikasi lama tetap memakai logo bahasa.

### 5. `PORT` diberikan otomatis

Service, `release`, dan perintah sekali jalan mendapat `PORT` dari `deploy.json`. Nilai di variabel aplikasi menang, jadi
aplikasi yang sekarang memakai `PORT` sendiri tidak berubah. `NODE_ENV=production` sudah diberikan hari ini dan tetap.

- **Worker tidak mendapat `PORT`.** Worker yang ikut membuka server HTTP akan berebut port dengan aplikasinya.
- Aplikasi yang sudah ada mendapat `PORT` pada deployment berikutnya, bukan saat server diperbarui.

### 6. Tambah aplikasi

1. **Pilih repositori** (jika GitHub terhubung) atau **Isi manual**.
2. **Periksa tebakan:** framework, build, perintah, domain, RAM. Runtime yang belum ada dapat dipasang di sini. Di akhir
   langkah ini aplikasi didaftarkan. Nama dan port dari `deploy.json` yang sudah ada tidak dapat diubah di formulir.
3. **Variabel**, dengan daftar dari `.env.example`. Diisi sebelum deployment pertama.
4. **Buat pull request.** Panel menampilkan isi kedua berkas lebih dahulu, lalu tautan ke pull request.
5. **Menunggu.** Panel menampilkan: pull request belum digabungkan, build berjalan, build gagal (nama langkah dan tautan),
   lalu aplikasi hidup. Halaman boleh ditutup.

Jika salah satu bagian `github-setup` gagal, panel menyebut bagian yang sudah selesai, dan tombol yang sama melanjutkannya.

### 7. Domain manual

- Setiap domain bermode **otomatis** (Cloudflare) atau **manual**. Pilihannya disimpan di berkas baru
  `/etc/shiplite/dns-modes.json`. Format `dns.json` tidak berubah: engine sekarang menolak berkas itu tanpa token, dan
  menulis ulang isinya saat token diganti.
- **Panel mengusulkan mode dan selalu menyimpannya:** otomatis jika zonanya ada di akun Cloudflare yang terhubung, selain
  itu manual. Mode tidak pernah berubah sendiri ketika token ditambahkan kemudian.
- Terminal: `shiplite dns-manual <domain>` dan `shiplite dns-auto <domain>`. Domain tanpa mode diperlakukan persis seperti
  sekarang, termasuk ditolak jika di luar zona, supaya salah ketik ketahuan. Pesannya menyebut perintah itu.
- Domain manual tidak pernah dibaca, dibuat, atau dihapus di Cloudflare, juga oleh `dns-sync`, `dns-status`, `dns-origin`,
  dan pembersihan setelah deployment. Aplikasi yang semua domainnya manual tidak memanggil Cloudflare sama sekali. Aturan
  yang sama berlaku untuk domain panel.
- Untuk domain manual, panel menampilkan catatan yang harus dibuat (`A`, nama, IP server) dan tombol **Periksa**: mengarah
  ke server ini, belum ada, mengarah ke tempat lain (wajar jika memakai CDN), atau ada catatan `AAAA` yang salah.
- Setelah DNS benar, status sertifikat ditampilkan. Aplikasi tanpa domain tetap boleh,
  kecuali situs statis, yang memang memerlukannya.

### 8. Halaman Sambungan dan langkah awal

Halaman **Sambungan** di kelompok Server menjadi satu-satunya tempat mengatur akun luar:

| Sambungan | Diperlukan untuk | Tanpa itu |
|---|---|---|
| GitHub | mengisi repositori otomatis | salin secret dan berkas sendiri |
| Cloudflare DNS | catatan DNS otomatis | domain manual |
| Penyimpanan S3 | cadangan | tidak ada cadangan, dengan peringatan |
| Discord, Telegram, Healthchecks | pemberitahuan | hanya terlihat di panel |
| Cloudflare Access | lapisan masuk tambahan | password dan 2FA |

- Setiap baris berisi status, waktu tes terakhir, **Tes koneksi**, **Ubah**, dan **Putuskan**. Panduan membuat tokennya
  menyebut izin persisnya. Kredensial yang tersimpan tidak pernah ditampilkan kembali.
- Domain, Cadangan, dan Pengaturan menautkan ke halaman ini; formulirnya dipindah, bukan digandakan.
- **Langkah awal:** setelah akun pertama dibuat, halaman Aplikasi yang masih kosong menampilkan daftar singkat (GitHub,
  domain, cadangan, pemberitahuan, aplikasi pertama). Setiap langkah dapat dilewati, dan daftarnya dapat ditutup.
- CI memastikan server yang baru dipasang tidak memiliki sambungan apa pun, dan paket rilis tidak memuat kredensial.

### 9. Versi workflow bersama

Workflow pengguna sekarang memanggil `deploy.yml@main`, jadi kesalahan di `main` langsung mengenai semua orang. Mulai 0.5
templatnya memakai tag `v0`, yang hanya dipindahkan saat rilis penuh. Repositori lama dengan `@main` tetap berjalan.

### 10. Logo

Logo bahasa sudah dikerjakan untuk 0.4. Rilis ini menambah Astro, Next.js, Nuxt, Svelte, Vite, React, Vue, Laravel, Django,
Flask, FastAPI, Express, NestJS, Bun, dan Rust (0.5.1: Java, Spring, .NET) jika aturan mereknya mengizinkan. Semuanya disimpan di panel; lisensi dicatat di
`panel/web/public/logos.txt`. Yang tidak boleh atau tidak dikenali memakai logo bahasa.

## Yang harus dibuktikan sebelum rencana kerja dikunci

1. Manifest tanpa `hook_attributes` diterima GitHub. Dokumentasinya tidak menyatakan tegas webhook boleh ditiadakan.
2. Pengalihan kembali berfungsi untuk keempat pintu panel: tunnel, alamat IP, domain dengan Access (juga ketika sesi Access
   habis di tengah jalan), dan `http://localhost` lewat SSH.
3. Token pemasangan dengan izin Workflows dapat membuat `.github/workflows/deploy.yml` lewat API.
4. Secret hasil enkripsi pustaka yang disalin terbaca benar di workflow.
5. Program Rust dan Bun hasil build GitHub berjalan sebagai `app@` dengan pengamanan 0.4.
6. Sebelum `v0.5.1`: JRE `jlink` dan .NET self-contained berjalan dari folder paket, menghormati batas RAM systemd, dan RAM
   diamnya diukur di server 1 GB.
7. Batas panjang nama App, dan bahwa App yang tidak publik hanya dapat dipasang di akun pemiliknya.

**Hasil 2026-12-22** (GitHub App dan repositori percobaan di akun pemilik, dari `http://localhost`):
- Nomor 1 terbukti: manifest tanpa `hook_attributes` diterima, dan App tidak memiliki webhook.
- Nomor 2 terbukti untuk `localhost`. Permintaan kembali bertanda `sec-fetch-site: cross-site`, jadi cookie `Strict` memang
  tidak ikut. Pintu lain diuji saat halamannya dibuat.
- Nomor 3 terbukti: dengan izin Workflows berkasnya dibuat, tanpa izin itu GitHub menjawab 403.
- Nomor 4 terbukti: secret beberapa baris terbaca sama persis di workflow. Dipakai `tweetnacl` 1.0.3 dan BLAKE2b dari
  `@noble/hashes` 2.5.1; 300 pesan acak juga dapat dibuka `libsodium-wrappers`.
- Nomor 5 terbukti di container Ubuntu 24.04 dengan 0.4.0-rc.1, tanpa mengubah pengamanannya: deploy, `release`, perintah
  sekali jalan, restart, dan kembali ke versi sebelumnya berhasil. Satu-satunya yang kurang adalah `PORT`. RAM diam program
  kecil: Rust 0,2 MB, Bun 2,1 MB. Bun berukuran sekitar 150 MB per rilis (Rust 1,4 MB), jadi formulir memperingatkannya.
  Programnya dibuat di image resmi Rust dan Bun, belum di runner GitHub; itu diuji di Gate B.
- Nilai `PORT` kosong di variabel juga menang atas `PORT` otomatis. Pesan cek sehat yang gagal akan menyebutnya.
- Nomor 6 dikerjakan sebelum `v0.5.1`. Dari nomor 7, nama App 17 huruf diterima; batas panjangnya belum diuji.
- Token pemasangan sekarang sepanjang 390 huruf, jadi panjangnya tidak boleh dianggap tetap.

## Pengujian dan selesai kalau

- Tes unit penebak dengan contoh repositori untuk setiap baris tabel, termasuk `package.json` rusak dan repositori kosong.
- Server GitHub tiruan untuk CI: token kedaluwarsa, izin dicabut, repositori dihapus, batas permintaan, jawaban terputus di
  tengah `github-setup`, dan pengulangannya.
- Tes dengan panel yang dikuasai: tidak dapat menulis berkas atau secret lain, menimpa secret aplikasi lain, memakai `state`
  dua kali, atau mengubah pull request yang sudah diubah orang lain. Tes bahwa kunci App, token, serta kunci SSH
  tidak muncul di journal, log, audit, argumen proses, atau jawaban ke panel.
- Tes domain campuran: satu otomatis, satu manual, satu tanpa domain. Domain manual tidak pernah menyentuh Cloudflare.
- Pembaruan dari 0.4 tanpa mengubah perilaku aplikasi yang ada, dan jalan kembali ke 0.4. Di 0.4 `PORT` tidak diberikan dan
  mode domain tidak dikenal, jadi catatan rilis menyebut aplikasi mana yang perlu `PORT` di variabelnya sebelum deployment
  berikutnya. `github.json` dan `dns-modes.json` tetap di disk.
- `engine/test/dns.test.js` yang ada tidak diubah.
- RAM terpakai saat diam di bawah 100 MB. Halaman baru diperiksa di 360, 800, dan 1280 px, terang dan gelap.
- **Selesai kalau** enam repositori contoh (Astro, Express, Laravel, Flask, Go, Rust) tanpa `deploy.json` menjadi
  aplikasi hidup dari panel saja, ditambah satu tombol gabungkan di GitHub, di server yang tidak memiliki token Cloudflare.

## Risiko

- **Server sekarang memegang akses tulis ke repositori yang dipilih.** Penyerang yang menguasai root dapat memakai kunci App.
  Yang membatasi: hanya repositori yang dipilih, dan akses dapat dicabut di GitHub kapan saja. Penyerang yang hanya
  menguasai panel dapat membuat pull request dengan `build` berbahaya, karena itu penggabungan tetap di GitHub (dengan batas
  untuk workflow yang sudah ada, bagian 2). Ia juga dapat mengikat aplikasi ke repositori lain yang dipilih, dan masih dapat
  mengganti kunci deployment dan menerimanya, seperti di 0.4.
- **Saat menghubungkan, panel yang sudah dikuasai dapat mengambil kunci App.** Kode dari GitHub melewati peramban dan panel, dan
  siapa pun yang memegang kode itu dapat menukarnya dengan kunci. Penyerang juga dapat memutus sambungan supaya pemilik
  menghubungkannya lagi. Engine tidak dapat mencegahnya dalam alur ini. Karena itu dokumentasi menyebut: jika panel diduga
  dikuasai, hapus App-nya di GitHub; memutus dari panel saja tidak cukup.
- **Organisasi dapat melarang** App atau workflow dari luar. Panel menampilkan sebabnya dan menawarkan jalur manual.
- **Tebakan salah.** Semua isian dapat diubah, dan deployment yang gagal tidak mengganti versi yang sedang berjalan.
- **Tag `v0` yang dipindahkan** tetap mengenai semua pengguna sekaligus, tetapi hanya setelah rilis penuh lolos uji.

## Urutan kerja

1. Pembuktian di atas. 2. `PORT` dan domain manual (berguna walau GitHub ditunda). 3. Sambungan GitHub di engine.
4. Bahasa dan penebak framework. 5. Halaman Sambungan dan langkah awal. 6. Tambah aplikasi yang baru dan logo framework.
7. Uji ujung ke ujung, dokumentasi, tinjauan keamanan. 8. Java/Kotlin dan .NET sebagai `v0.5.1`.
