# Shiplite 0.6.1: beberapa versi PHP — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Aplikasi PHP berjalan dengan PHP 8.3, 8.4, 8.5, atau 8.6, dan panel memilih versinya dari repositori.

**Architecture:** PHP datang dari paket apt `packages.sury.org`, bukan lagi satu binary FrankenPHP. Setiap aplikasi tetap satu unit `app@<nama>`; di dalamnya sebuah skrip kecil menjalankan PHP-FPM milik aplikasi itu dan Caddy di `127.0.0.1:<port>`, dan berhenti jika salah satunya berhenti. Pengenalan repositori memilih versi dari irisan `composer.json`, `composer.lock`, dan tabel dukungan Laravel.

**Tech Stack:** Node 24 ESM + `node --test` (engine, tanpa dependensi npm), bash, systemd 255, apt, PHP-FPM, Caddy 2, TypeScript + React 19 + vitest (panel).

**Spec:** `docs/roadmap/2026-12-23-php-beberapa-versi.md` ("rancangan"). Rilis: `v0.6.1`.

## Global Constraints

- Satu commit di `main` setelah semua task dan review selesai. Task tidak membuat commit, branch, atau push. Push, tag, server produksi, dan repositori aplikasi pemilik hanya dengan izin pemilik.
- Repo publik: tidak ada IP server, domain pribadi, atau nama aplikasi pribadi. Test memakai IP RFC 5737 dan `*.example.test`; `node release/check-public.mjs` harus mencetak `check-public: bersih`.
- Engine tanpa dependensi npm, `// @ts-check` + JSDoc. Panel tanpa dependensi baru.
- Penamaan di kode (variabel, komentar, nama berkas, nama tes): bahasa Inggris. Teks untuk pengguna: Indonesia baku.
- Installer, apt, dan e2e hanya dijalankan di container. Tidak ada tunnel publik dari container percobaan.
- `deploy.yml` tidak diubah. `deploy.json` yang ada tetap berlaku tanpa diedit.
- Aplikasi PHP yang sudah berjalan tidak dimulai ulang oleh pembaruan dan tetap memakai FrankenPHP sampai deployment berikutnya.
- Aplikasi selain PHP tidak berubah sama sekali: tes yang ada untuk node, python, binary, dan static lolos tanpa diedit.

## Review Focus

1. **Rollback ke rilis buatan 0.6.0** sesudah pembaruan: rilis itu tidak memiliki berkas PHP-FPM. Berkasnya harus dibuat saat rilis diaktifkan, bukan hanya saat paket dibuka. (Task 3)
2. **Shiplite dikembalikan ke 0.6.0** saat ada aplikasi dari 0.6.1: aplikasi tetap berjalan, juga sesudah server dimulai ulang. (Task 3, 7)
3. **`composer.lock` lebih besar dari 256 KB** (Laravel biasa: 337 KB): jangan diam-diam dilewati. (Task 4)
4. **apt sedang dipakai atau repositori tidak dapat dihubungi** saat PHP dipasang: pesan yang jelas, tidak ada PHP setengah terpasang yang dianggap siap, dan percobaan berikutnya berhasil. (Task 2)
5. **Proses yatim:** PHP-FPM induk mati, tetapi anaknya masih menjawab 200. Layanan harus tetap dimulai ulang. (Task 1)

## Keputusan pelaksana (di luar rancangan, supaya bisa dibantah)

- Ekstensi: `bcmath bz2 curl gd gmp intl mbstring mysql opcache pgsql readline redis soap sqlite3 xml zip apcu`. Ekstensi lain yang dulu ada di FrankenPHP, misalnya `imagick`, tidak dipasang. Jika `composer.lock` memintanya, panel menyebutnya sebelum pull request dibuat.
- Jumlah proses PHP: `max(2, min(20, floor((memory_MB − 50) / 40)))`, `pm = ondemand`, berhenti sesudah 30 detik tanpa permintaan.
- Unggahan: `upload_max_filesize=20M`, `post_max_size=25M`.
- Berkas dan folder tersembunyi (`/.env`, `/.git`) di folder publik dijawab 404, kecuali `/.well-known/`.
- Shiplite tidak membuat mekanisme mulai ulang sendiri. `needrestart` dipasang bersama PHP jika belum ada.
- Pembaruan keamanan dipastikan hanya jika pembaruan otomatis memang dinyalakan (`APT::Periodic::Unattended-Upgrade "1"`), lewat berkas milik Shiplite. Berkas milik Ubuntu tidak diubah.
- `runtime update php 8.4` = `apt-get install --only-upgrade` untuk paket versi itu, lalu mulai ulang aplikasinya satu per satu dengan pemeriksaan kesehatan yang sudah ada.

## File Structure

| File | Tanggung jawab |
|---|---|
| `engine/lib/php.js` (baru) | Daftar paket, isi `php-fpm.conf`, `web.caddy`, `php.ini`, `php-serve`, dan jumlah proses |
| `engine/lib/php-packages.js` (baru) | Repositori, aturan apt, pasang, perbarui, dan hapus satu versi PHP |
| `engine/lib/{runtime,runtime-install,runtime-sources,render,deploy,agent-admin,space-freeze}.js`, `runtimes.txt` | Integrasi; `PHP_BUILDS` dan unduhan FrankenPHP hilang |
| `engine/lib/detect.js`, `engine/lib/github-setup.js` | Memilih versi, alamat kesehatan, peringatan |
| `engine/setup/{install,bootstrap}.sh`, `engine/lib/doctor.js` | Pembaruan keamanan otomatis dan pemeriksaannya |
| `panel/web/src/{lib,pages}` | Peringatan baru, halaman Runtime, panduan |
| `release/{e2e-github,e2e-upgrade}.sh`, `release/e2e/repos/` | Laravel 10, 12, dan 13 sungguhan |

---

### Task 1: Menjalankan PHP-FPM dan Caddy dalam satu layanan

**Files:** Create `engine/lib/php.js`, `engine/test/php.test.js`, `engine/test/php-serve.test.js`.

**Interfaces — Produces:**
- `PHP_EXTENSIONS: string[]`; `phpPackages(version: string): string[]` → `["php8.4-fpm", "php8.4-cli", "php8.4-bcmath", …]`
- `fpmChildren(memory: string): number`
- `renderFpmConfig(manifest: PhpManifest): string`, `renderWebConfig(manifest: PhpManifest, appDir: string): string`, `PHP_INI: string`, `PHP_SERVE: string`
- `phpFiles(manifest, appDir): { name: string, content: string, mode: number }[]` → `php-serve` (0o755), `php-fpm.conf`, `web.caddy`, `php.ini` (0o644)

- [ ] **Step 1: Tes yang gagal** di `php.test.js`: `fpmChildren("300M") === 6`, `("64M") === 2`, `("1G") === 20`; `web.caddy` memuat `bind 127.0.0.1`, `grace_period 20s`, folder `root`, `env HTTPS`, `env REMOTE_ADDR {client_ip}`, dan aturan 404 untuk berkas tersembunyi; `php.ini` memuat `display_errors=0`, `log_errors=1`, `expose_php=0`, `upload_max_filesize=20M`, `post_max_size=25M`; `php-fpm.conf` memuat `clear_env = no`, `catch_workers_output = yes`, dan soket di `/run/app-<nama>/php.sock`.
- [ ] **Step 2: Tes yang gagal** di `php-serve.test.js`, dengan program tiruan sebagai pengganti `php-fpm` dan `caddy`: keduanya dijalankan; salah satu mati → keluar dengan kode bukan 0; `SIGTERM` → Caddy dihentikan dulu, baru FPM (`SIGQUIT`), kode keluar 0; FPM gagal sebelum soketnya ada → keluar 1 tanpa menjalankan Caddy.
- [ ] **Step 3: Implementasi.** `php-serve` adalah bash: jalankan FPM (`-F -O -c php.ini -y php-fpm.conf`), tunggu soket paling lama 5 detik, jalankan Caddy, `wait -n`. `error_log` FPM harus berkas di `/run/app-<nama>/`; `/proc/self/fd/2` dan nilai bawaannya ditolak tanpa hak root.
- [ ] **Step 4:** `node --test engine/test/php.test.js engine/test/php-serve.test.js` lolos; `shellcheck` bersih untuk isi `PHP_SERVE`.

---

### Task 2: Memasang PHP dari apt

**Files:** Create `engine/lib/php-packages.js`, `engine/test/php-packages.test.js`. Modify `engine/lib/{runtime-sources,runtime-install,runtime,agent-admin,cli}.js`, `engine/lib/runtimes.txt` (`php 8.3 8.4 8.5 8.6`). Test: `runtime-install.test.js`, `runtime.test.js`.

**Interfaces — Consumes:** `phpPackages`. **Produces:** `installPhp(ctx, version): Promise<string>` (versi lengkap, misalnya `8.4.29`), `installedPhp(ctx, version): string | null`, `candidatePhp(ctx, version): string | null`, `upgradePhp(ctx, version)`, `removePhp(ctx, version)`; `phpBinary(paths, version)` → `/usr/bin/php8.4`.

- [ ] **Step 1: Tes yang gagal:** urutan pemasangan adalah kunci (sha256 `7511384559c9ddf1d5ce5f60be429ae9d4e7d01d9480d6f1b7a30c0810cf8b60`) → `shiplite-php.sources` → aturan apt → `systemctl mask php8.4-fpm.service` → `apt-get update` → `apt-get install --no-install-recommends --no-remove`; kunci dengan checksum lain ditolak dan tidak ada berkas yang tertinggal; `apt-get` gagal → `RuntimeError` berisi baris `E:` pertama, dan `installedPhp` tetap `null`.
- [ ] **Step 2: Tes yang gagal:** `installedPhp` hanya mengembalikan versi jika **semua** paket dari `phpPackages` terpasang; `runtime list` menampilkan `8.4.29`; `runtime remove php 8.4` hanya menghapus `php8.4-*`; `runtime update` memulai ulang aplikasi satu per satu; kembali ke versi sebelumnya tidak dijanjikan untuk PHP, dan pesannya menyebut itu.
- [ ] **Step 3: Implementasi.** Aturan apt persis seperti yang dibuktikan:
  ```
  Package: *
  Pin: origin packages.sury.org
  Pin-Priority: 100

  Package: php-common php8.* libpcre2-8-0
  Pin: origin packages.sury.org
  Pin-Priority: 600
  ```
  Semua `apt-get` memakai `DPkg::Lock::Timeout=600`. Jika `/etc/apt/sources.list.d` sudah berisi repositori PHP lain, pemasangan tetap berjalan dan memberi peringatan.
- [ ] **Step 4:** Folder FrankenPHP di `/opt/runtimes/php` dihapus jika tidak ada `10-deploy.conf` dan rilis sebelumnya yang menyebutnya (`removeUnusedFranken(ctx)`, dipanggil sesudah deployment dan oleh installer). Tes: masih dipakai → tetap; tidak dipakai → hilang.
- [ ] **Step 5:** Tes engine terkait lolos.

---

### Task 3: Deployment, rollback, dan aplikasi yang sudah ada

**Files:** Modify `engine/lib/{deploy,render,runtime,space-freeze}.js`. Test: `deploy.test.js`, `render.test.js`, `space-freeze.test.js`.

**Interfaces — Consumes:** `phpFiles`, `phpBinary`. **Produces:** `serviceArgv` untuk PHP mode `root` → `["/bin/bash", "<current>/<platformDir>/php-serve", "/usr/sbin/php-fpm8.4", "<current>/<platformDir>"]`; `writePhpFiles(paths, releaseDir, manifest)`.

- [ ] **Step 1: Tes yang gagal:** drop-in PHP mode `root` memuat `RuntimeDirectory=app-<nama>`, `KillMode=mixed`, dan tidak lagi memuat `XDG_CONFIG_HOME`; `HOME` menunjuk ke folder yang dapat ditulis; mode `start` hanya berganti path `php`.
- [ ] **Step 2: Tes yang gagal:** rollback ke rilis yang hanya memiliki `frankenphp.caddy` membuat keempat berkas PHP lalu mengaktifkannya; pembaruan Shiplite sendiri tidak menyentuh drop-in aplikasi mana pun.
- [ ] **Step 3: Tes yang gagal:** `php_ini` tetap dimuat sesudah `php.ini` Shiplite dan dapat mengubah nilainya; worker, `release`, dan `exec` memakai `/usr/bin/php8.4` serta `PHP_BINARY` yang sama.
- [ ] **Step 4: Implementasi**, dengan `writePhpFiles` dipanggil di langkah yang mengaktifkan rilis. Folder `.frankenphp` yang lama tetap dianggap boleh dibuat ulang.
- [ ] **Step 5:** Tes engine terkait lolos, dan tes untuk jenis aplikasi lain lolos tanpa diedit.

---

### Task 4: Memilih versi PHP dan alamat kesehatan

**Files:** Modify `engine/lib/{detect,github-setup}.js`. Test: `detect.test.js`, `github-setup.test.js`.

**Interfaces — Produces:** `pickPhp(r: Repo, now: Date): { version: string, warnings: Warning[] }`; kode peringatan baru `php-limited`, `php-none`, `php-extension`, `laravel-eol`. `laravel-proxy` dihapus.

- [ ] **Step 1: Tes yang gagal, versi:**

  | Repositori | Hasil |
  |---|---|
  | Laravel 10, `php: ^8.1`, tanpa `composer.lock` | 8.3 |
  | Laravel 11 / 12 / 13 | 8.4 / 8.5 / 8.6 |
  | Bukan Laravel, `^8.1`, pustaka terkunci `~8.0.0 \|\| … \|\| ~8.4.0` | 8.4 |
  | Pustaka terkunci `8.1 - 8.4` | 8.4 |
  | Tidak ada batas | 8.6 |
  | Dua pustaka yang tidak dapat bertemu, atau hanya `^7.4` | `php-none`, menyebut nama pustakanya |

  Hanya `packages` yang dihitung, bukan `packages-dev`, karena build memakai `--no-dev`.
- [ ] **Step 2: Tes yang gagal, lainnya:** `composer.lock` sampai 2 MB dibaca, berkas lain tetap dibatasi 256 KB; `composer.lock` yang rusak diabaikan tanpa menggagalkan pemeriksaan; `ext-imagick` di `composer.lock` → `php-extension`; Laravel 11+ dengan `health: '/up'` → `/up`, selain itu `/`; Laravel 10 dan 11 → `laravel-eol` dengan tanggal berakhirnya, Laravel 12 tidak sebelum 24 Februari 2027.
- [ ] **Step 3: Implementasi.** Tabel Laravel: `10: 8.1–8.3 (2025-02-04)`, `11: 8.2–8.4 (2026-03-12)`, `12: 8.2–8.5 (2027-02-24)`, `13: 8.3–8.6 (2028-03-17)`. Versi mayor dibaca dari `composer.lock`, lalu dari `composer.json`. Laravel yang lebih baru dari tabel hanya mengikuti `composer`. `parseRange` diperluas untuk bentuk `8.1 - 8.4`, dan batas panjangnya dinaikkan dari 100 menjadi 300 karakter: batasan `ezyang/htmlpurifier` lebih panjang dari 100 dan sekarang diabaikan diam-diam.
- [ ] **Step 4:** Tes engine terkait lolos, termasuk batas waktu yang ada untuk repositori besar.

---

### Task 5: Pembaruan keamanan otomatis dan `periksa`

**Files:** Modify `engine/setup/{install,bootstrap}.sh`, `engine/lib/doctor.js`. Test: `doctor.test.js`, tes skrip yang ada.

- [ ] **Step 1: Tes yang gagal:** installer menulis `/etc/apt/apt.conf.d/52shiplite-upgrades` (`${distro_id}:${distro_codename}-security` dan `deb.sury.org:${distro_codename}`) hanya jika pembaruan otomatis menyala; menjalankannya dua kali tidak mengubah apa pun; `needrestart` dipasang jika belum ada.
- [ ] **Step 2: Tes yang gagal, `periksa`:** pembaruan otomatis mati → perlu perhatian; menyala tetapi tanpa sumber `-security` → perlu perhatian, dengan perintah perbaikannya; lengkap → baik. Aplikasi yang program `php-fpm`-nya sudah diganti di disk (`/proc/<pid>/exe` berakhiran `(deleted)`) → disebut beserta `sudo shiplite restart <nama>`.
- [ ] **Step 3: Implementasi**, lalu tes engine dan shellcheck lolos.

---

### Task 6: Panel dan dokumentasi

**Files:** Modify `panel/web/src/lib/{inspection,runtime-rules,manifest}.ts`, `pages/new-app/{InfoStep,AdvancedSettings}.tsx`, halaman Runtime, `pages/guide/topics.tsx`, `README.md`, `engine/README.md`, `VERSION` (`0.6.1`). Test: tes web terkait.

- [ ] **Step 1: Tes yang gagal:** setiap kode peringatan baru memiliki teks dan bidang yang dituju (`php-limited`, `php-none`, dan `php-extension` ke versi PHP); tidak ada kode mentah yang tampil; versi PHP yang belum terpasang menampilkan tombol pasang seperti Node.
- [ ] **Step 2:** `php-none` tampil sebagai masalah yang harus diselesaikan sebelum pull request dibuat, bukan sekadar catatan. Contoh teks: "contoh/pustaka 2.1.0 hanya mendukung PHP sampai 8.2, sedangkan server mendukung 8.3 sampai 8.6. Perbarui pustaka itu di repositori."
- [ ] **Step 3:** README engine: bagian PHP, daftar ekstensi, pembaruan, dan kalimat "satu versi PHP per server" diganti. Panduan: versi PHP dan arti peringatannya.
- [ ] **Step 4:** vitest, typecheck, dan lint lolos. Pemeriksa tampilan untuk Tambah aplikasi dan Runtime di 360, 800, dan 1280 px, terang dan gelap: 0 masalah.

---

### Task 6c: Proyek PHP apa pun, bukan hanya Laravel (ditambahkan atas permintaan pemilik, 2026-12-23 21:54)

Diperiksa dengan repositori sungguhan: CodeIgniter 3 dan 4, Yii 2, CakePHP, Slim, Symfony, Flight, Laminas, October CMS, dan PHP tanpa framework. Prinsipnya: berjalan tanpa diubah, atau batasnya disebut sebelum pull request dibuat. Bagian yang tidak khusus PHP berlaku untuk semua bahasa.

**Bagian 1, engine. Files:** Modify `engine/lib/{manifest,deploy,php,backup}.js`, `panel/web/src/lib/manifest.ts`. Test: tes terkait.

- [ ] **Folder bersama di dalam folder lain:** `shared` menerima path sampai tiga tingkat, misalnya `public/uploads` atau `web/assets`. Nama tanpa titik di depan, tanpa `..`, tidak saling memuat.
- [ ] **Folder kosong ikut paket:** folder bersama yang di paket hanya berisi berkas penanda (`.gitkeep`, `.gitignore`, `.htaccess`, `index.html`, `README.md`) tidak lagi ditolak. Subfoldernya dibuat di `shared/`, lalu folder di rilis diganti dengan sambungan. Isi lain tetap ditolak seperti sekarang.
- [ ] **Berkas unggahan tidak dijalankan sebagai PHP:** permintaan ke `*.php` di dalam folder bersama yang berada di folder publik dijawab 404.

**Bagian 2, pengenalan. Files:** Modify `engine/lib/{detect,github-setup}.js`, `panel/web/src/lib/inspection.ts`. Test: tes terkait.

- [ ] **Folder publik:** `webroot` (CakePHP) dikenali, dan folder publik selalu didahulukan daripada `index.php` di folder utama. Laravel tanpa `public/index.php` (October CMS) memakai folder yang ada.
- [ ] **Folder yang ditulis aplikasi:** folder yang hanya berisi berkas penanda diusulkan sebagai folder bersama, untuk semua bahasa. Basis data SQLite di dalam repositori disebut (`writable-folder`).
- [ ] **`.htaccess`:** aturan yang hanya mengarahkan ke `index.php` tidak perlu disebut. Aturan lain (`php-htaccess`) disebut karena tidak dibaca. Folder yang dilindungi `.htaccess` di dalam folder publik wajib ditangani lebih dahulu.
- [ ] **Tanpa `composer.json`:** versi PHP tidak dapat diketahui; usulannya disebut sebagai usulan (`php-version-unknown`). Fungsi yang sudah dihapus dari PHP (`mysql_connect`, `ereg`, `each`, `create_function`) disebut jika terlihat di berkas yang dibaca (`php-old-code`).

**Bagian 3, dokumentasi (bersama 6b):** daftar "berjalan, berjalan dengan syarat, belum didukung" untuk PHP dan bahasa lain, termasuk WordPress, `mail()`, ionCube, dan PHP 8.2 ke bawah.

---

### Task 7: Uji ujung ke ujung

**Files:** Modify `release/{e2e-github,e2e-upgrade}.sh`, `release/e2e/runner/*`, `.github/workflows/ci.yml`. Create `release/e2e/repos/{laravel-10,laravel-12}/`.

- [ ] **Step 1: `e2e-github.sh`:** Laravel 10, 12, dan 13 di-deploy dari panel tanpa mengubah versi: 8.3, 8.5, dan 8.6. Setiap halaman diperiksa **judul dan isinya**. Tautan di halaman memakai `https`, dan alamat pengunjung yang diterima aplikasi benar.
- [ ] **Step 2:** Versi Laravel 10 yang sengaja galat di `/` ditolak saat deployment, versi lama tetap menjawab, dan pesan galatnya ada di log, bukan di jawaban.
- [ ] **Step 3: `e2e-upgrade.sh`** dari `v0.6.0-rc.1` (atau `v0.6.0` jika sudah terbit) dengan aplikasi PHP 8.6: prosesnya tidak dimulai ulang; deployment berikutnya memakai PHP-FPM dan FrankenPHP terhapus; rollback ke rilis 0.6.0 berhasil; kembali ke Shiplite 0.6.0 dan mulai ulang layanan: aplikasinya tetap menjawab.
- [ ] **Step 4:** Pembaruan paket PHP otomatis saat aplikasi berjalan (cara dari pembuktian: versi terpasang diturunkan di `/var/lib/dpkg/status`): aplikasi memakai versi baru, dan `periksa` tidak menyebut aplikasi yang tertinggal.
- [ ] **Step 4b:** PHP tanpa framework (beberapa halaman, sesi, formulir, unggahan ke `public/uploads`, SQLite) dan CodeIgniter 4 di-deploy dari panel tanpa mengubah usulan. Berkas `.php` yang diunggah tidak dijalankan. CakePHP, Yii 2, Slim, dan Symfony dibuktikan sekali di container.
- [ ] **Step 5:** RAM diam < 100 MB tanpa aplikasi PHP. Semua e2e lain lolos.

---

### Task 8: Review akhir, commit, gate

- [ ] **Step 1:** Review menyeluruh, dengan perhatian pada Review Focus dan isolasi antaraplikasi. Satu gelombang perbaikan, lalu semua pemeriksaan pada kode akhir.
- [ ] **Step 2:** Satu commit di `main`: `Shiplite 0.6.1: beberapa versi PHP`. Tidak di-push.
- [ ] **Step 3 (Gate A, izin pemilik):** push `main`, CI, tag `v0.6.1-rc.1`.
- [ ] **Step 4 (Gate B, izin pemilik):** cadangkan semua aplikasi, perbarui server, jalankan `periksa`.
- [ ] **Step 5 (izin pemilik):** ubah `deploy.json` aplikasi Laravel 10 milik pemilik (`php` dan `health`), lalu deploy. Halaman yang memerlukan database menunggu Fase 4, atau MariaDB yang dipasang dengan tangan.
- [ ] **Step 6 (izin pemilik):** tag `v0.6.1`.
