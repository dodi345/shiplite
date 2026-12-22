# Shiplite Fase 1: Pasang dan masuk (rancangan teknis)

Status: rancangan, menunggu persetujuan pemilik. Ditulis 2026-12-21. Induk: rancangan "PaaS ringan untuk server kecil"
(`docs/roadmap/2026-12-21-paas-untuk-umum.md` di repo lama `server-platform`, sekarang diarsipkan), bagian Fase 1.
Fase 0 (paket rilis, installer, CI) selesai dan dirilis sebagai `v0.1.0`.

## Tujuan

Orang yang belum pernah melihat Shiplite bisa berangkat dari **VPS kosong sampai login ke dashboard dalam waktu
kurang dari 10 menit, dengan satu perintah, tanpa domain**.

**Bukan tujuan Fase 1:** menambah app dari GUI, domain app dari GUI, GitHub dari GUI (semua Fase 2); backup dan pindah
server dari GUI (Fase 3); server tanpa IPv4 publik; ARM; tampilan berbahasa Inggris (Fase 6); tanda tangan paket
rilis (Fase 6).

**Anti-tujuan** (gagal walaupun secara teknis jalan):
- Pemilik server terkunci dari servernya sendiri (SSH atau panel).
- Panel terbuka ke internet dengan lapisan pengaman yang lebih lemah dari sekarang.
- Pengguna dibiasakan mengklik lewat peringatan sertifikat di browser.
- RAM terpakai Shiplite saat diam melewati 100 MB.

## Keadaan sekarang (hasil pemeriksaan)

- **Installer:** `shiplite-install.sh [--version vX] bootstrap|install --user <nama> [opsi]`. Subperintah dan
  `--user` wajib. Tanpa terminal dipakai default. Untuk user baru tanpa key SSH, password diminta di terminal.
  Bootstrap selalu mematikan login root lewat SSH (`PermitRootLogin no`) dan menolak `--user root`. Langkah-langkahnya
  sudah aman diulang.
- **Panel:** dipasang manual dengan `register panel` → `agent-access panel` → `env-set` (PANEL_ORIGIN,
  CF_ACCESS_TEAM_DOMAIN, CF_ACCESS_AUD) → `panel-deploy --domain`. `register panel` membuat key deploy GitHub yang
  tidak dipakai. Panel **menolak jalan tanpa Cloudflare Access**, kecuali mode development di localhost
  (`panel/src/config.ts`), karena Access-lah yang mencegah orang membuka panel lewat IP server langsung.
- **Login panel sudah ada:** username, password, dan 2FA (TOTP) wajib; sesi lewat cookie; batas percobaan login per
  IP (di memori); audit. Admin dibuat lewat terminal (`panel/src/cli/user.ts`). Request yang mengubah data harus
  punya header Origin yang sama persis dengan **satu** origin (`PANEL_ORIGIN`).
- **Caddy:** config utama `/etc/caddy/Caddyfile` (blok global: `trusted_proxies` Cloudflare) dan satu file per app di
  `/etc/caddy/sites/`.
- **Uji sertifikat IP di VPS nyata (2026-12-21, Caddy 2.11.9, Ubuntu 24.04):**
  - Situs Caddy dengan alamat IP dan `tls { issuer acme { profile shortlived } }` mendapat sertifikat Let's Encrypt
    untuk IP dalam waktu kurang dari 30 detik (http-01). Masa berlakunya 6 hari, dan browser serta `curl` memercayainya.
  - Klien **tidak mengirim SNI** saat membuka alamat IP, jadi Caddy gagal memilih sertifikat (`tlsv1 alert internal
    error`). Ini beres dengan opsi global `default_sni <ip>`.
  - Situs domain lain di server yang sama (di belakang Cloudflare) tidak terganggu.
- **Aturan Let's Encrypt untuk IP** (diumumkan resmi untuk umum 15 Januari 2026):
  - hanya lewat profil `shortlived` (6 hari), dengan validasi http-01 atau tls-alpn-01;
  - batas 50 sertifikat per alamat IPv4 per 7 hari, dan 5 per set nama yang sama;
  - perpanjangan lewat ARI tidak dihitung dalam batas itu.

## Keputusan

### 1. Alamat panel: `https://<IPv4 publik>` dengan sertifikat Let's Encrypt

- Situs panel untuk IP di Caddy memakai profil `shortlived` dan `reverse_proxy` ke panel. Opsi global
  `default_sni <ip>` ditulis oleh Shiplite. Caranya (misalnya file yang di-`import` di blok global) ditentukan
  builder, tapi config hasilnya harus lolos `caddy validate`.
- **IP publik** dideteksi dengan fungsi yang sudah ada (`detectPublicIp` di `engine/lib/cloudflare.js`, lewat layanan trace Cloudflare), karena VPS
  di balik NAT tidak melihat IP publiknya di interface. Hasilnya disimpan di `/etc/shiplite/panel.json`. Setiap
  `panel-deploy` mendeteksi ulang, jadi kalau IP berubah cukup jalankan perintah itu lagi.
- **Perpanjangan sertifikat** dikerjakan Caddy otomatis. Memasang ulang tidak menerbitkan sertifikat baru selama
  penyimpanan Caddy masih ada.
- **Kalau penerbitan gagal** (port 80 diblokir firewall provider, atau IP bukan milik server): installer tetap
  selesai, mencetak penyebabnya dan perintah `sudo shiplite periksa`, lalu memberi jalan cadangan lewat terowongan
  SSH (`ssh -L 4600:127.0.0.1:4600 …` lalu buka `http://localhost:4600`). Panel tidak pernah dibuka dengan sertifikat
  buatan sendiri.
- Hanya IPv4. Server tanpa IPv4 publik mendapat pesan jelas dan memakai jalan cadangan.
- **Ditolak:**
  - `<ip>.sslip.io`: bergantung pada layanan pihak ketiga, dan batas penerbitan sertifikatnya mungkin dibagi dengan
    semua penggunanya.
  - Sertifikat buatan sendiri: browser menampilkan peringatan.

### 2. Pintu masuk panel dan Cloudflare Access

- Panel punya dua pintu: **pintu IP** (ada sejak dipasang) dan **pintu domain** (opsional).
- Caddy menimpa header `X-Shiplite-Entry: ip|domain` di tiap situs panel. Panel menentukan pintu dari header itu,
  **bukan dari header Host**. Request dengan `entry=ip` ditolak saat pintu IP tertutup. Panel tetap hanya mendengar
  di `127.0.0.1`.
- **Request tanpa header itu** (terowongan SSH, atau proses lain di server yang langsung ke `127.0.0.1:4600`) dianggap
  lewat pintu IP: ditolak saat pintu IP tertutup. Untuk jalan cadangan, origin `http://localhost:4600` diterima dan
  cookie sesinya tanpa `Secure`, hanya untuk request tanpa header. Jadi terowongan SSH bisa dipakai, termasuk untuk
  `/setup`, selama pintu IP terbuka; kalau tertutup, `panel-ip on` dulu. *(keputusan penulis)*
- **Cloudflare Access opsional.** Kalau diisi (team domain dan AUD):
  - semua request lewat pintu domain wajib membawa token Access yang sah, seperti sekarang;
  - **pintu IP otomatis ditutup**: situs IP dihapus dari Caddy.
- **Darurat:** `sudo shiplite panel-ip on` membuka pintu IP lagi walaupun Access aktif. Request lewat pintu IP tidak
  dicek Access, tetapi tetap wajib password dan 2FA. `panel-ip off` menutupnya kembali. Keduanya tercatat di audit,
  dan dashboard menampilkan peringatan selama pintu IP terbuka sementara Access aktif.
- **Origin yang diterima** untuk request yang mengubah data adalah daftar origin dari pintu yang terbuka
  (`https://<ip>`, `https://<domain>`). Cookie sesi berlaku per host, `Secure`, `HttpOnly`, dan `SameSite=Strict`.
- **Sumber kebenaran pengaturan pintu** adalah `/etc/shiplite/panel.json`: IP, pintu IP buka/tutup, domain, dan
  Access. `panel-deploy` (dan aksi pintu yang setara) adalah satu-satunya yang menulis situs Caddy panel serta
  file pintu `doors.json` yang dibaca panel, dari file itu. Panel membaca ulang `doors.json` saat isinya berubah, jadi
  membuka atau menutup pintu tidak perlu restart panel. Nilai lain di `.env` panel (Telegram, Discord, heartbeat) tetap diatur pengguna.
- **Server lama** yang sudah punya `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, dan `PANEL_ORIGIN` di `.env` panel:
  nilainya dipindahkan ke `panel.json` saat `panel-deploy` versi baru pertama kali jalan. Hasilnya sama seperti
  sekarang: domain dengan Access, pintu IP tertutup.

### 3. Domain panel dan Access dari dashboard

- Halaman **Pengaturan → Pintu masuk** menampilkan status pintu IP, domain, dan Access, beserta formulir:
  - **Pasang domain panel.** Kalau DNS otomatis sudah diatur (`dns-setup`), record dibuat sendiri. Kalau belum,
    halaman menampilkan record A yang harus dibuat dan tombol "cek" sampai domainnya aktif.
  - **Nyalakan Access.** Urutannya: pengguna membuat aplikasi Access untuk domain panel di Cloudflare, membuka panel
    lewat domain itu (sudah melewati Access), lalu mengisi team domain dan AUD. Panel menolak menyimpan kalau request
    itu sendiri tidak membawa token Access yang sah untuk team dan AUD yang diisi. Dengan begitu Access yang salah isi
    tidak bisa mengunci pengguna. *(keputusan penulis)*
  - **Matikan Access.** Pintu IP **tetap tertutup**; panel tidak diam-diam terbuka lagi di IP. Halaman ini punya tombol
    "Buka pintu IP" yang sama dengan `panel-ip on`. *(keputusan penulis)*
  - **Ganti domain panel** ditolak selama Access aktif; matikan Access dulu. *(keputusan penulis)*
- Panel tidak bisa mengubah Caddy sendiri. Formulir ini memanggil aksi agent baru, `panel-domain` dan `panel-access`,
  yang berjalan sebagai root, sempit, dan tercatat di audit. Perintah terminal yang setara juga tersedia:
  `panel-deploy --domain`, `--access-team`, `--access-aud`, dan `--no-access`.

### 4. Setup awal di browser

- **Akhir instalasi** mencetak `Buka https://<ip> — kode setup: XXXX-XXXX (berlaku 60 menit)`.
  - Kodenya acak, minimal 40 bit, dari alfabet tanpa huruf yang mirip.
  - Kode disimpan di database panel hanya sebagai hash, dan sekali pakai.
- **Halaman `/setup`** hanya aktif selama belum ada admin. Alurnya:
  1. isi kode;
  2. isi username dan password (minimal 12 karakter);
  3. scan QR 2FA lalu masukkan satu kode TOTP untuk membuktikan;
  4. langsung masuk ke dashboard.

  Setelah admin pertama dibuat, `/setup` tidak bisa dipakai lagi dan sisa kode dihapus.
- **Batas percobaan kode:** 5 gagal per IP per 15 menit. Tidak ada penguncian global: alamat IP panel muncul di log
  Certificate Transparency beberapa detik setelah sertifikat terbit, jadi aturan "kode hangus setelah N gagal" justru
  memberi penyerang cara memaksa pemilik membuat kode baru terus. Kode 40 bit dengan umur 60 menit dan batas per IP
  sudah cukup. *(keputusan penulis)*
- **Perintah terminal:**
  - `sudo shiplite panel-setup-code`: membuat kode baru (hanya selama belum ada admin).
  - `sudo shiplite panel-user add <nama>`: menambah admin.
  - `sudo shiplite panel-user reset <nama>`: kalau password atau 2FA hilang. Perintah ini mengeluarkan kode sekali pakai
    yang membuka `/setup` khusus user itu untuk memasang password dan 2FA baru.

### 5. Installer satu baris

- **Perintahnya:**
  `curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash`.
  - Tanpa argumen berarti `bootstrap` dengan default dan tanpa menu.
  - Opsi tetap bisa diberikan: `| sudo bash -s -- --user budi --runtime node:24,php:8.6`.
  - Skrip dibungkus fungsi yang baru dipanggil di baris terakhir, supaya unduhan yang terputus tidak menjalankan
    setengah skrip.
- **User harian dan SSH**, dengan aturan utama: tidak pernah mengunci pemilik.
  - Dijalankan lewat `sudo` oleh user biasa (`SUDO_USER`, UID ≥ 1000): user itulah user harian. Karena perintahnya
    sudah jalan lewat `sudo`, user itu terbukti bisa sudo, jadi **password tidak diminta** walaupun user itu tidak punya
    password (image cloud seperti `ubuntu` dengan key dan sudo tanpa password). *(keputusan penulis)*
  - Dijalankan langsung sebagai root tanpa `--user`: **tidak membuat user baru dan tidak mematikan login root**.
    Pengamanan lain (firewall, fail2ban, update otomatis) tetap jalan. `periksa` lalu menyarankan user terpisah.
  - Dengan `--user` untuk user baru: password dibuat lewat `/dev/tty` (tetap bisa walaupun skrip datang dari pipa).
    Kalau tidak ada terminal sama sekali (otomasi), installer berhenti dengan pesan jelas sebelum mengubah apa pun,
    karena user baru tanpa password tidak bisa sudo dan root sudah tidak bisa login. *(keputusan penulis)*
- **Bisa dilanjutkan:** langkah yang sudah selesai dicatat di file status. Menjalankan ulang perintah yang sama
  melanjutkan dari langkah yang belum selesai, dan pesan saat terputus menyebut perintah itu. File status dihapus
  setelah bootstrap selesai.
- **Server yang sudah terpasang:** perintah satu baris tanpa argumen menjalankan **update** (`install`), bukan bootstrap
  ulang: tanpa `apt full-upgrade`, tanpa menulis ulang config SSH, dan tidak pernah menyalakan lagi login root yang
  sudah dimatikan. Inilah perintah update yang ditulis di README. Update memasang ulang panel hanya kalau panel sudah
  terpasang; server tanpa panel tidak tiba-tiba punya panel terbuka di IP. *(keputusan penulis)*
- **Panel ikut terpasang** tanpa langkah tambahan:
  - panel didaftarkan sebagai app internal, **tanpa key deploy GitHub**;
  - agent untuk panel diizinkan;
  - `panel-deploy` membuka pintu IP;
  - kode setup dibuat.
- Target waktu: di bawah 10 menit di VPS 1 vCPU / 1 GB, dihitung dari perintah dijalankan sampai dashboard terbuka.
  Kalau terlewati karena pembaruan sistem (`apt full-upgrade`), **targetnya yang mengalah**, bukan pembaruan keamanan;
  angkanya dicatat di catatan rilis. *(keputusan penulis)*

### 6. `sudo shiplite periksa`

Perintah ini hanya membaca dan tidak mengubah apa pun. Setiap baris ditandai ✓, !, atau ✗, dan tiap masalah disertai
perintah perbaikannya. Kode keluar bukan 0 kalau ada ✗. Yang dicek:
- OS dan arsitektur;
- login root lewat SSH (!);
- port 80/443 di firewall dan yang sedang didengarkan;
- sertifikat pintu panel: ada dan masih berlaku lebih dari 2 hari;
- IP publik masih sama dengan `panel.json`;
- Caddy, agent, dan panel aktif;
- disk kosong lebih dari 10%;
- RAM dan swap;
- jam server tersinkron;
- backup: sudah diatur, dan umur backup terakhir;
- token DNS masih bisa dipakai (kalau diatur);
- versi Shiplite dibanding rilis terbaru (dilewati kalau tidak ada internet).

### 7. Keamanan: panel terbuka ke internet

| Ancaman | Jawaban |
|---|---|
| Tebak password | batas per IP (5 gagal per 15 menit) dan jeda yang makin lama per username (bukan kunci permanen, supaya penyerang tidak bisa mengunci pemilik); 2FA wajib; tanpa password bawaan. Penghitung boleh di memori |
| Orang lain menyelesaikan setup sebelum pemilik | butuh kode yang hanya tercetak di terminal server, berlaku 60 menit, sekali pakai |
| Melewati Access lewat IP | pintu IP tertutup saat Access aktif; pintu ditentukan header yang ditimpa Caddy, bukan Host |
| Proses lain di server memalsukan header ke `127.0.0.1:4600` | `entry=ip` ditolak saat pintu IP tertutup; selebihnya tetap butuh password dan 2FA |
| Pencurian sesi atau CSRF | cookie `Secure`/`HttpOnly`/`SameSite=Strict` per host, daftar origin, body wajib JSON |

- Audit mencatat: setup, login berhasil dan gagal, reset user, `panel-ip on`/`off`, serta perubahan domain dan Access.
- Review akhir Fase 1 menyertakan **tinjauan keamanan khusus** atas login, setup, dan pintu masuk panel.

### 8. Uji

- **CI (tiap push):**
  - runner dipasang dengan perintah satu baris tanpa argumen;
  - situs IP memakai penerbit internal Caddy lewat celah uji, karena runner tidak bisa dihubungi dari internet;
  - alur setup diuji ujung ke ujung lewat HTTPS ke runner sendiri: kode → admin → TOTP → login → dashboard;
  - pintu IP ditutup saat Access diisi, lalu dibuka dengan `panel-ip on`;
  - `periksa` jalan;
  - waktu pemasangan dicatat;
  - batas RAM tetap berlaku.
- **VPS nyata:** tidak ada VPS uji terpisah (keputusan pemilik). Penerbitan sertifikat Let's Encrypt untuk IP sudah
  terbukti di server pemilik (lihat "Keadaan sekarang"). Pemasangan dari nol diuji di CI; waktu sampai dashboard di
  VPS 1 vCPU / 1 GB diukur saat penguji memasang di VPS mereka sendiri.
- **Server pemilik:** di-update ke rilis kandidat setelah CI hijau dan dengan persetujuan pemilik. Hasil yang
  diharapkan: panel tetap di domainnya dengan Access, dan pintu IP tertutup. Di sana juga diuji `panel-ip on`/`off`
  (sertifikat IP terbit, panel terbuka lewat IP dengan password dan 2FA, lalu tertutup lagi) dan `periksa`.

## Urutan kerja

1. Panel: pintu dari header, daftar origin, Access opsional, setup awal dan kode, reset user. Diuji dengan unit test.
2. Engine:
   - `panel.json` baru dan pemindahan nilai dari `.env` lama;
   - situs Caddy untuk IP dan `default_sni`;
   - `panel-ip`, `panel-setup-code`, `panel-user`;
   - aksi agent `panel-domain` dan `panel-access`;
   - `register` untuk app internal tanpa key deploy.
3. Halaman Pengaturan → Pintu masuk di dashboard.
4. Installer: tanpa argumen, aturan root dan `SUDO_USER`, file status untuk melanjutkan, panel ikut terpasang.
5. `periksa`.
6. CI: uji pasang satu baris dan alur setup lewat HTTPS.
7. README: cara pasang satu baris.
8. Review akhir dengan tinjauan keamanan, lalu rilis kandidat `v0.2.0-rc.1`.
9. Uji di VPS nyata, update server pemilik, lalu `v0.2.0`.

## Butuh dari pemilik

- Persetujuan rancangan ini.
- Persetujuan sebelum server produksi di-update.
- Tiga penguji yang belum pernah melihat Shiplite, dengan VPS mereka sendiri, untuk syarat "Selesai kalau". Boleh
  dicari menjelang `v0.2.0` final.

## Selesai kalau

- Dari VPS kosong sampai dashboard: satu perintah, di bawah 10 menit, tanpa domain, sertifikat dipercaya browser.
- Tiga orang yang belum pernah melihat Shiplite sampai ke dashboard tanpa bertanya.
- Server pemilik di-update tanpa perubahan perilaku: domain dan Access tetap, pintu IP tertutup.
- CI hijau, RAM terpakai saat diam di bawah 100 MB, dan tinjauan keamanan tanpa temuan Critical atau Important yang
  terbuka.

## Risiko

- **Aturan Let's Encrypt untuk IP masih baru**, dan perilaku Caddy untuk IP punya riwayat bug (IPv6 baru beres April
  2026). Mitigasi: `periksa` mengecek sertifikat, uji VPS nyata sebelum tiap rilis, dan jalan cadangan lewat
  terowongan SSH.
- **Provider memblokir port 80**, sehingga sertifikat tidak terbit. Mitigasi: pesan jelas dan jalan cadangan yang
  sama.
- **Panel terbuka ke internet tanpa Access.** Mitigasi: bagian 7 dan tinjauan keamanan khusus.
- **`curl … | sudo bash`** memercayai GitHub dan HTTPS. Isi paket tetap dicocokkan dengan checksum; tanda tangan
  paket menyusul di Fase 6.
