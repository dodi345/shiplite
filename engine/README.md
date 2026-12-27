# Shiplite engine

Deploy banyak app ke **satu VM kecil** tanpa Docker dan tanpa dashboard: **Caddy** (HTTPS otomatis) +
**systemd** + satu file **`deploy.json`** per repo. Build selalu di GitHub Actions, jadi RAM server hanya
dipakai aplikasi (Caddy ~15 MB).

Menambah project = tulis `deploy.json`, daftarkan sekali di server, lalu `git push`. Tidak ada config
vhost, unit systemd, atau sertifikat yang ditulis tangan.

```
git push ──► GitHub Actions: build → tar.gz ──SSH (key khusus app)──► server: shiplite-deploy
                                                                          │
   releases/<waktu>-<sha>  ◄── ekstrak, cek deploy.json, sambungkan shared/ ─┘
   current ──► release baru → systemd app@<nama> restart → health check
                           → /etc/caddy/sites/<nama>.caddy → caddy validate → reload
   gagal di langkah mana pun → kembali ke release sebelumnya, job GitHub merah
```

## Isi server

| Lokasi | Isi |
|---|---|
| `/srv/apps/<nama>/releases/` | 3 release terakhir (+ release sebelumnya untuk rollback) |
| `/srv/apps/<nama>/current` | symlink ke release aktif |
| `/srv/apps/<nama>/shared/.env` | env app (root, 600); dibaca systemd, **tidak pernah lewat GitHub** |
| `/srv/apps/<nama>/shared/<folder>` | data yang bertahan antar deploy (mis. `data/` SQLite), milik user `app-<nama>` |
| `/srv/apps/<nama>/state.json` | versi aktif, sebelumnya, riwayat deploy (root, 600; dibaca `shiplite list --json`) |
| `/etc/caddy/sites/<nama>.caddy` | vhost, dibuat otomatis dari `deploy.json` |
| `/run/caddy/admin.sock` | admin API Caddy, hanya untuk user caddy (`systemctl reload caddy`); port 2019 tertutup |
| `/etc/systemd/system/app@.service` | template service semua app yang jalan sebagai service (node, python, php, binary) |
| `/etc/systemd/system/app-worker@.service` | template proses pendamping (`workers`) |
| `/etc/systemd/system/shiplite-tunnel.service` | cloudflared untuk pintu tunnel panel; jalan hanya kalau pintunya terbuka. Port loopback-nya (461 situs Caddy, 462 metrics) di bawah 1024, jadi tidak bisa direbut app |
| `/opt/runtimes/node/<versi>/` | Node untuk app; versi mayor = symlink ke versi lengkap. PHP dan Python dipasang dari apt (bagian 11) |
| `/usr/local/bin/shiplite`, `shiplite-deploy`, `shiplite-deploy-ssh`, `shiplite-agent`, `shiplite-job` | perintah platform (symlink ke `/usr/local/lib/shiplite/bin/`); `app` = alias `shiplite` |
| `/usr/local/lib/shiplite/` | Shiplite terpasang: `bin/`, `lib/`, `vendor/` (pustaka yang disalin, lihat [vendor/README.md](vendor/README.md)), `VERSION` + `COMMIT` (`shiplite version`), bundle panel `panel/` |
| `/var/lib/shiplite/src/<versi>/` | paket rilis yang dibuka installer (sumber `install.sh`) |
| `/etc/shiplite/setup.json` | runtime yang dipilih pemilik (root, 600), dikelola `shiplite runtime` |
| `/etc/shiplite/bootstrap.conf` | pilihan bootstrap terakhir (root, 600), jadi default kalau bootstrap diulang |
| `/var/log/shiplite/setup.log` | log lengkap bootstrap/install (root, 600) |
| `/etc/shiplite/dns.json` | token API Cloudflare + IP server ini (root, 600), dari `shiplite dns-setup` |
| `/etc/shiplite/dns-modes.json` | mode DNS per domain, `auto` atau `manual` (root, 600), dari `shiplite dns-manual` dan `dns-auto` |
| `/etc/shiplite/dns-mode-spaces.json` | hanya ada jika server memiliki beberapa ruang: ruang pemilik mode DNS sebuah domain; tanpa catatan = ruang utama, `null` = tidak ada pemiliknya; `waiting` = pilihan ruang lain untuk domain yang sama (root, 600) |
| `/etc/shiplite/backup.json` | penyimpanan cadangan dan kredensialnya (root, 600), dari `shiplite backup-setup` |
| `/etc/shiplite/backup-kept.json` | hanya ada setelah penyimpanan diputuskan dari panel: kunci publik, `.env` ikut, retensi, endpoint, dan region, tanpa kredensial (root, 600) |
| `/etc/shiplite/databases.json` | daftar database ruang utama beserta alamat dan kata sandinya (root, 600); belum ada = belum ada database |
| `/etc/shiplite/github.json` | GitHub App milik pengguna beserta kuncinya (root, 600), dari panel |
| `/var/lib/shiplite/github-pending.json` | hash `state` yang menunggu GitHub kembali, paling lama satu jam (root, 600) |
| `/etc/shiplite/spaces.json` | daftar ruang: nama, jatah, izin domain, dan keadaan beku (root, 600); belum ada = hanya ruang utama |
| `/etc/shiplite/spaces/<id ruang>/` | sambungan satu ruang: `github.json`, `dns.json`, `backup.json`, `databases.json` (root, 700); ruang utama memakai berkas di atas |
| `/var/lib/shiplite/spaces/<id ruang>/` | catatan satu ruang, misalnya hasil backup terakhirnya (root, 700) |
| `/etc/systemd/system/shiplite-<id ruang>.slice` | batas RAM, CPU, dan proses satu ruang (bagian 12) |

## 1. Server baru (sekali, sebagai root)

Ubuntu 24.04 x86_64, setelah install ulang:

```bash
curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.8.0-rc.2/shiplite-install.sh \
  | sudo bash -s -- --version v0.8.0-rc.2
```

Versinya disebut di dua tempat, di sini dan di perintah lain di dokumen ini: alamat `latest` di GitHub hanya menunjuk rilis
penuh, bukan rilis uji (`-rc.N`), dan rilis penuh terakhir jauh lebih lama.

Tanpa perintah, installer memilih sendiri: `bootstrap` di server baru (atau bootstrap yang terputus, supaya
dilanjutkan), `install` (update) kalau Shiplite sudah terpasang. Lewat `sudo`, user yang menjalankan jadi user harian
(harus sudah punya password atau key SSH). Dari root langsung, pakai `--user <nama>` untuk membuat user harian dan
mematikan login root. Perintah eksplisit tetap bisa: `sudo bash shiplite-install.sh bootstrap --user <nama-user>`.
Di akhir bootstrap, panel sudah terpasang di alamat tunnel `https://<acak>.trycloudflare.com` dan installer mencetak
alamat itu beserta kode setup admin pertama dan jalan cadangan lewat SSH (`sudo shiplite panel-setup-code`). Alamat
tunnel bisa berganti; lihat lagi dengan `sudo shiplite panel-url`. Kalau tunnel tidak bisa dipakai, pintu IP
(`https://<ip-server>`) dibuka sebagai gantinya.

Installer mengunduh paket rilis (`shiplite.tar.gz`) dan `SHA256SUMS` dari rilis yang sama, berhenti kalau checksum
tidak cocok, membuka paket ke `/var/lib/shiplite/src/<versi>/`, lalu menjalankan `bootstrap.sh` dari situ. Opsi
sesudah `bootstrap` diteruskan apa adanya. Rilis tertentu: `--version v0.1.0`; paket yang sudah diunduh:
`--file shiplite.tar.gz` (dengan `SHA256SUMS` di folder yang sama). Server tidak butuh git dan tidak pernah build.

Dari terminal, `bootstrap.sh` menampilkan menu (panah, spasi, enter) untuk **bahasa**, **swap**, dan
**pengamanan**, lalu ringkasan dan `Lanjut? [Y/n]`. Hanya pilihan yang belum diberikan lewat opsi yang
ditanyakan:

```
  Shiplite 0.1.0
  Setup server baru · Ubuntu 24.04 · 1 CPU · 1 GB RAM

  Bahasa untuk app                 ↑↓ pindah · spasi pilih · enter lanjut
  › [ ] Node     24
    [x] PHP      8.6
    [ ] Python   3.12
    [ ] Go       tanpa runtime
  ...
  ── Ringkasan ─────────────────────────────────
    Bahasa      PHP 8.6
    Swap        1G
    SSH         key saja (key root disalin ke admin)
    Keamanan    ufw · fail2ban · update otomatis
    Zona waktu  Asia/Jakarta

  Lanjut? [Y/n]

  ✓ Update sistem                      42s
  ✓ User admin (sudo, key SSH)           1s
  ⠹ Memasang PHP 8.6…
```

Output apt dan installer masuk ke `/var/log/shiplite/setup.log`, tidak ke layar. Langkah gagal
menampilkan 20 baris terakhir log dan path-nya. Tanpa terminal (stdin bukan TTY, mis. cloud-init) atau dengan
`--yes`: **tidak ada pertanyaan** (pakai default, ringkasan tetap dicetak; di terminal, user yang belum punya
password tetap diminta membuatnya). `NO_COLOR` hanya mengganti tampilan jadi teks biasa tanpa warna, animasi, dan
menu pilihan; di terminal, "Lanjut?" tetap ditanyakan.

| Opsi | Nilai | Default | Keterangan |
|---|---|---|---|
| `--user` | nama user | wajib | user harian (sudo). `root` ditolak |
| `--runtime` | `bahasa:versi,...` atau `none` | `node:24,python:3.12` | mis. `node:24,php:8.6`. Go ditulis `go` (tidak memasang apa pun, hanya dicatat) |
| `--swap` | `2G`, `512M`, atau `none` | saran dari RAM | RAM ≤ 1 GB → 1G; lebih → akar RAM dalam GB, dibulatkan (2 GB → 1G, 4 GB → 2G). Dilewati kalau server sudah punya swap |
| `--ssh-password` | `yes` / `no` | `yes` | `no` = login SSH hanya dengan key (dianjurkan untuk produksi) |
| `--firewall` | `yes` / `no` | `yes` | ufw: SSH, 80, 443 |
| `--fail2ban` | `yes` / `no` | `yes` | |
| `--auto-updates` | `yes` / `no` | `yes` | update keamanan otomatis |
| `--timezone` | nama zona atau `keep` | `Asia/Jakarta` | `keep` = tidak diubah |
| `--yes` | | | tanpa pertanyaan; yang tidak diberikan = default |

Langkah yang tidak dipilih tidak disentuh (yang sudah ada tidak dicopot). Contoh otomatis:

```bash
sudo bash shiplite-install.sh bootstrap --user admin --runtime node:24,php:8.6 \
  --swap none --ssh-password no --yes
```

Selalu, apa pun pilihannya:
- update sistem, user sudo, SSH tanpa login root;
- batas log 200 MB;
- `install.sh`: Caddy dari repo resmi, **Node 24 dari NodeSource untuk platform sendiri** (platform ditulis dalam
  Node; terpisah dari runtime app), user `deploy`, perintah `shiplite` (alias `app`).

**Keamanan bootstrap:**
- `--user root` ditolak. User yang sudah ada sebagai akun sistem (UID < 1000, atau shell `nologin`/`false`) juga
  ditolak, sebelum apa pun diubah.
- Key SSH dari `root` dan `ubuntu` disalin ke user **hanya kalau user belum punya key yang bisa dipakai**; key
  yang dicabut pemilik tidak kembali saat bootstrap diulang. Key ber-`command=` (bawaan cloud-init) tidak pernah
  disalin.
- `--ssh-password no` butuh key (key ber-`command=` tidak dihitung). Tanpa key, bootstrap berhenti di
  **pemeriksaan awal**, sebelum update sistem, user, SSH, atau pengamanan disentuh, supaya tidak terkunci.
  Konfigurasi SSH dicek `sshd -t` dulu; gagal = dikembalikan dan SSH tidak di-restart.
- ufw membuka **setiap port yang benar-benar didengarkan sshd** (bukan hanya 22) sebelum diaktifkan.
- Swap hanya dibuat kalau belum ada swap; swap milik orang lain tidak diubah atau dihapus.
- Password sudo hanya diminta lewat terminal (tidak ada opsi password di baris perintah). Tanpa terminal dan
  user belum punya password: berhenti di pemeriksaan awal yang sama.
- Satu-satunya perubahan sebelum pemeriksaan awal: kalau user sudah ada dan belum punya key yang bisa dipakai, key
  dari `root`/`ubuntu` disalin ke user itu (supaya hitungan key benar).

**Sebelum menutup sesi root:** tes `ssh <nama-user>@<ip>` lalu `sudo -v` dari terminal lain.

### Server produksi tanpa bootstrap

Server yang sudah punya user, firewall, dan aturan sendiri cukup memasang platformnya:

```bash
curl -fsSLO https://github.com/dodi345/shiplite/releases/download/v0.8.0-rc.2/shiplite-install.sh
sudo bash shiplite-install.sh --version v0.8.0-rc.2 install --runtime node:24,php:8.6
```

- `--runtime` hanya **menambah** runtime, tidak pernah mencopot. Tanpa `--runtime`, yang dipasang = isi
  `setup.json` (server lama tanpa `setup.json` dianggap `node:24,python:3.12`).
- `install.sh` tidak bertanya apa pun.
- **Butuh server khusus:** platform memegang Caddy, port 80/443, dan `/etc/caddy/Caddyfile`. Kalau ada program
  selain caddy (nginx, Apache) di :80/:443, `install.sh` berhenti dengan pesan jelas dan tidak mengubah apa pun.
  Hidup berdampingan dengan web server lain tidak didukung.

Cloudflare (sekali, opsional; tanpa Cloudflare record DNS dibuat sendiri, lihat **Domain manual** di bagian 10):

1. SSL/TLS: **Full (strict)**.
2. Buat token API Cloudflare, lalu `sudo shiplite dns-setup` (bagian 10). Sejak itu record DNS setiap domain di
   `deploy.json` dibuat otomatis saat deploy; tidak ada record yang diisi tangan.

## 2. Menambah project

Kalau GitHub terhubung di panel (**Sambungan › GitHub**), langkah a sampai d dikerjakan panel: **Aplikasi › Tambah
aplikasi**. Di bawah ini cara manualnya, dari terminal.

**a. Di repo project, tambahkan `deploy.json`.** Contoh ada di `templates/deploy.node.json`,
`templates/deploy.python.json`, `templates/deploy.php.json`, `templates/deploy.binary.json` (Go),
`templates/deploy.rust.json`, `templates/deploy.bun.json`, dan `templates/deploy.static.json`.

**b. Di repo project, tambahkan workflow.** Salin `templates/caller-workflow.yml` ke
`.github/workflows/deploy.yml`, atau tambahkan job-nya ke workflow CI yang sudah ada dengan
`needs: <job-test>`. Ganti `{branch}` di templat dengan branch utama repo (mis. `main`).

Templat memanggil workflow bersama di tag `v0`, yang hanya dipindahkan saat rilis penuh. Repo lama yang memanggil
`@main` tetap berjalan.

**c. Di server, daftarkan app:**

```bash
sudo shiplite runtime add php 8.6  # kalau bahasa/versi app belum terpasang (bagian 11)
sudo shiplite register <nama>      # mencetak DEPLOY_HOST, DEPLOY_HOST_KEY, DEPLOY_SSH_KEY (sekali saja)
sudo shiplite env <nama>           # isi .env di editor (nano)
```

**d. Di GitHub, isi tiga secret** yang dicetak tadi: repo → Settings → Secrets and variables → Actions.
Kalau SSH server tidak memakai port 22, isi juga `DEPLOY_PORT`.

**e. Push ke branch utama.** Kalau Cloudflare terhubung, record DNS domain di `deploy.json` dibuat otomatis saat deploy
(bagian 10). Kalau tidak, buat sendiri record `A` ke IP server.

Kalau memakai **domain baru** (bukan `*.example.com`) lewat Cloudflare:

1. Tambahkan domain itu di Cloudflare (ganti nameserver di registrar).
2. Set **SSL/TLS = Full (strict)**. Deploy ditolak kalau masih "Flexible" atau "Off" (redirect loop).
3. Kalau token DNS dibatasi per zone, tambahkan zone baru itu ke token. Token *All zones* tidak perlu diubah.
4. Tulis domain itu di `deploy.json`, lalu push. Record `origin.<domain>` dan CNAME-nya dibuat otomatis. Selama
   nameserver belum aktif, deploy memberi peringatan dan Caddy terus mencoba menerbitkan sertifikat.

## 3. `deploy.json`

| Field | Tipe | Wajib | Isi |
|---|---|---|---|
| `name` | semua | ✓ | sama dengan `sudo shiplite register <nama>` (huruf kecil, angka, `-`) |
| `type` | semua | ✓ | `"node"`, `"python"`, `"php"`, `"binary"` (service), atau `"static"` (file statis) |
| `domains` | semua | ✓ | daftar domain; sertifikat HTTPS otomatis |
| `redirect_www` | semua | | `true` = `www.x` dialihkan ke `x` (keduanya harus ada di `domains`) |
| `node` | semua | node: ✓ | versi mayor Node untuk build di GitHub dan menjalankan app node (`/opt/runtimes/node/<mayor>/bin/node`), mis. `"24"`. Harus terpasang (`shiplite runtime`, bagian 11) |
| `python` | python | ✓ | versi Python **sama dengan di server**, mis. `"3.12"`. Dipakai untuk build di GitHub dan menjalankan app (`/usr/bin/python3.12`) |
| `php` | php | ✓ | versi PHP: `"8.3"`, `"8.4"`, `"8.5"`, atau `"8.6"`. Dipakai untuk `composer install` di GitHub dan menjalankan app. Harus terpasang (bagian 11) |
| `go` | binary | | versi Go untuk build di GitHub saja (`setup-go`), mis. `"1.27"`. Tidak ada runtime di server |
| `rust` | binary | | versi Rust untuk build di GitHub saja (`rustup`), mis. `"1.100"` |
| `bun` | binary | | versi Bun untuk build di GitHub saja, mis. `"1.5"`. Paling banyak satu dari `go`, `rust`, `bun` |
| `build` | semua | | perintah build di GitHub, mis. `"npm ci && npm run build && npm prune --omit=dev"` |
| `build_env` | semua | | variabel untuk `build`, mis. `{"VITE_API_URL": "https://api.toko.com"}`. Terbaca di repositori dan di halaman, jadi nama yang tampak seperti rahasia ditolak, mis. yang memuat `SECRET`, `PASSWORD`, `TOKEN`, atau `PRIVATE`, dan `DATABASE_URL` |
| `directory` | semua | | folder aplikasi di repositori, mis. `"apps/web"`. `build` berjalan di sana, dan `package` relatif terhadapnya. Hanya dibaca di GitHub |
| `package` | semua | ✓ | path hasil build yang dikirim ke server (`deploy.json` selalu ikut) |
| `port` | service | ✓ | port app di `127.0.0.1` (unik per server, 1024–65535) |
| `start` | service | ✓ (php: lihat `root`) | node: `["node", "<file>", ...]`; python: `["python", "-m", "<modul>", ...]` atau `["python", "<file>.py", ...]`; php mode start: `["php", "<file>", ...]`; binary: `["./<program>", ...]`. Relatif ke folder release |
| `root` | php | tepat satu dari `root`/`start` | folder publik, yaitu folder berisi `index.php`: mis. `"public"`, atau `"."` untuk folder utama (mode root) |
| `path_param` | php | | hanya dengan `root`: nama parameter yang berisi alamat yang dikunjungi, mis. `"url"` (lihat **App PHP**) |
| `php_ini` | php | | **folder** di paket berisi `*.ini` tambahan, mis. `"config/php"` |
| `paths` | service | | bagian domain yang dijawab app ini, mis. `["/api"]`; sisanya milik app lain dengan domain yang sama (lihat **Domain bersama**) |
| `workers` | service | | proses pendamping (antrian, jadwal), maks 5: `{ "queue": { "start": [...], "memory": "128M" } }` |
| `release` | service | | perintah sekali per deploy sebelum versi baru aktif, mis. migrasi (batas 10 menit) |
| `health` | service | | path health check (default `/`); harus 2xx/3xx dalam 60 detik |
| `shared` | service | | folder data yang bertahan antar deploy, mis. `["data"]` atau `["public/uploads"]` (lihat **Folder data**) |
| `memory` | service | | batas RAM systemd, default `"300M"` |
| `required_env` | service | | variabel `.env` yang wajib terisi; kosong = deploy ditolak sebelum restart |
| `backup` | service | | file/folder di dalam `shared` yang ikut backup off-site, mis. `["data/app.db"]`. File SQLite, juga yang ada di dalam folder itu, disnapshot dengan aman walau app sedang menulis |
| `root` | static | | folder berisi `index.html` (default `.`) |
| `spa` | static | | `true` = path tak dikenal → `index.html` |
| `clean_urls` | static | | `true` = `/card` menyajikan `card.html` (atau `card/index.html`) |
| `not_found` | static | | halaman 404 relatif ke `root`: `"404.html"`, atau per awalan `{"/id/": "id/404.html", "/": "404.html"}`. Status tetap 404 |
| `headers` | static | | header untuk semua respons, mis. CSP dan header keamanan |
| `file_headers` | static | | header untuk path tertentu, mis. `{"/kartu.vcf": {"Content-Type": "text/vcard; charset=utf-8"}}` |
| `immutable` | static | | pola path yang di-cache setahun, mis. `["/_astro/*"]`. Selain itu selalu `Cache-Control: no-cache` (dicek ulang, 304 kalau sama), supaya pengunjung langsung dapat versi baru |
| `redirects` | static | | daftar `{ "from": "/cv.pdf", "to": "/cv-en.pdf", "status": 301 }`, dievaluasi berurutan. Syarat opsional `"when": { "cookie": "lang=id" }` atau `"when": { "header": "Accept-Language", "prefix": "id" }` |

Semua nilai divalidasi ketat (tanpa kutip, kurung kurawal, atau baris baru), jadi `deploy.json` tidak bisa
menyisipkan config Caddy lain. `Cache-Control` diatur platform lewat `immutable`.

**Beberapa app dalam satu repositori.** Setiap app memiliki berkas deployment `.shiplite/<nama>.json` dengan field yang sama,
workflow `.github/workflows/deploy-<nama>.yml` yang memanggil `deploy.yml` dengan `app: <nama>`, dan secret
`DEPLOY_SSH_KEY_<NAMA>` (huruf besar, `-` menjadi `_`). `DEPLOY_HOST`, `DEPLOY_HOST_KEY`, dan `DEPLOY_PORT` dipakai bersama.
`paths` di workflow menentukan perubahan folder mana yang men-deploy app itu. App di `deploy.json` boleh ada bersamanya.

**Domain bersama.** Beberapa app boleh menyebut domain yang sama jika paling banyak satu di antaranya tanpa `paths`, dan tidak ada
awalan yang sama atau bertumpuk. `/api` mencakup `/api` dan `/api/…`, tetapi bukan `/apiary`. Awalan tidak dibuang sebelum permintaan
sampai ke app. Berbagi domain hanya boleh di dalam satu ruang, dan hanya untuk app dari repositori GitHub yang sama. App lain perlu
diizinkan sekali: `sudo shiplite domain-share <nama> <domain>`. Alamat yang tidak dimiliki app mana pun dijawab 404.

App service (node, python, php, binary) berjalan dengan `WorkingDirectory` = folder release, sebagai user `app-<nama>`, dengan env dari
`shared/.env`. App hanya bisa menulis ke `shared/` (dan `/tmp` pribadinya), dan harus listen di
`127.0.0.1:<port>`; Caddy yang melayani publik. Saat server menyala, app dan worker menunggu PostgreSQL, MySQL, MariaDB, atau
Redis yang terpasang di server yang sama dari paket Ubuntu menyala lebih dahulu.

**Isolasi antaraplikasi.** Di dalam service, worker, `release`, dan perintah sekali jalan, `/srv/apps` hanya berisi
folder aplikasi itu sendiri, dan proses milik pengguna lain tidak terlihat. Aplikasi yang membaca folder aplikasi lain
mendapat galat "tidak ada" (`ENOENT`). Aplikasi dan worker yang sudah berjalan mendapatkan aturan ini saat dimulai ulang.

Isolasi berbasis *mount namespace* saja tidak cukup: aplikasi dapat membuka `/proc/<pid>/root` proses lain miliknya
(worker, `release`, `exec`) dan membacanya sesudah proses itu selesai, saat kernel melepas *mount*-nya satu per satu. Karena
itu isinya ditutup juga dengan izin berkas: folder `releases/` aplikasi **service** menjadi `root:app-<nama>` tanpa hak bagi
user lain, jadi kode aplikasi lain tidak terbaca walau pandangan host tercapai. Folder **situs statis** tetap terbaca
(isinya memang publik; Caddy menyajikannya). Jika aplikasi berubah dari service menjadi situs statis, kode service di release
lama yang masih disimpan untuk rollback ikut terbaca oleh aplikasi lain, sampai release itu terhapus oleh deploy berikutnya.
Selain itu user aplikasi tidak boleh memiliki `systemd --user`:
`user@<uid>.service` di-*mask*, jadi walau aplikasi mengaktifkan *linger* lewat bus sistem, logind menolak menyalakannya,
sehingga aplikasi tidak dapat menjalankan proses di luar isolasinya.

Yang **masih** dapat dilakukan aplikasi: menghubungi port aplikasi lain di `127.0.0.1` (jadi aplikasi tetap harus memeriksa
penggunanya sendiri), dan membaca nama, domain, serta port semua aplikasi dari berkas sistem (`/etc/caddy/sites`,
`/etc/systemd/system`). Lewat `/proc/<pid>/root` proses miliknya
yang sudah selesai, aplikasi juga dapat membaca `app.json` aplikasi lain (nama, repositori GitHub, dan ruangnya; tanpa
rahasia) serta isi situs statis, tetapi bukan kode service, data, atau variabelnya.

Proses yang membuka data aplikasi untuk backup, pemulihan, dan deployment berjalan sebagai user aplikasi itu dengan
pandangan yang lebih sempit: root menyiapkan *mount namespace* dengan root sistem berkas sendiri (`unshare`, `pivot_root`),
lalu melepas haknya (`setpriv`). Yang ada di dalamnya hanya program sistem, `/etc`, folder aplikasi itu, dan folder kerja
backup-nya. Jika pandangan itu tidak dapat disiapkan, misalnya di kontainer
tanpa hak *mount*, pekerjaannya gagal dan tidak ada berkas yang dibuka (`sudo shiplite check` menyebutkannya).

**Jatah per ruang.** Service, worker, `release`, dan perintah sekali jalan milik satu ruang berada dalam satu *slice* systemd,
`shiplite-<id ruang>.slice`. Bobot CPU setiap ruang sama, dan satu ruang paling banyak memiliki 512 proses dan *thread*
(ruang utama tanpa jatah tidak dibatasi selama belum ada ruang lain). Jatah
RAM dan swap hanya ada jika diatur; jika habis, sistem menghentikan satu aplikasi di ruang itu, lalu memulainya ulang. Angka
jatah yang diubah langsung berlaku, tetapi aplikasi baru masuk ke *slice* saat dimulai ulang. Panel berada di luar semua
*slice* itu. Disk hanya diukur: setiap malam, sebelum dan sesudah deployment dan pemulihan, serta sesudah aplikasi dihapus.
Database buatan Shiplite yang diimpor, disalin, dipulihkan, atau dihapus juga membuat ruangnya diukur lagi, jika ruang itu
memiliki jatah atau pernah diukur.
Pengukuran sesudah deployment dan perubahan database berjalan di latar belakang, jadi GitHub Action tidak menunggunya. Mulai 100% dari jatah, deployment, pemulihan, impor, aplikasi baru, dan database baru ditolak, sedangkan mulai ulang, rollback, penghapusan, dan perubahan
variabel tetap dapat dilakukan. Yang dihitung adalah folder aplikasi di `/srv/apps` dan database buatan
Shiplite di ruang itu, termasuk database sebelumnya yang masih disimpan. Jika layanan database tidak menjawab, dipakai ukuran
terakhir yang diketahui. `/tmp` dan `/var/tmp` milik setiap aplikasi serta database di layanan lain tidak dihitung. Jatah paling kecil 128 MB RAM dan 100 MB disk, dan paling besar sama dengan kapasitas server.
`sudo shiplite space sync` menulis ulang semua *slice* tanpa memulai ulang aplikasi; hal yang sama dikerjakan setiap malam.

**`PORT`.** App service mendapat env `PORT` = `port` di `deploy.json`, juga di perintah `release` dan
`shiplite exec`, jadi app yang membaca `PORT` tidak perlu `.env`. Alamatnya tetap harus `127.0.0.1` (mis. Bun:
`hostname: "127.0.0.1"`). Worker dan situs statis tidak mendapat `PORT`. `PORT` di `shared/.env` menang atas
nilai dari `deploy.json`, termasuk `PORT=` kosong; kalau health check lalu gagal, pesannya menyebut itu. App yang
sudah jalan sejak sebelum 0.5 mendapat `PORT` di deploy berikutnya; `shiplite exec` langsung sesudah pembaruan.

**Folder data (`shared`).** Kode app di server hanya dapat dibaca. Semua yang ditulis app saat berjalan, seperti unggahan
dan berkas SQLite, harus berada di folder `shared`.

- Paling banyak 10 folder, masing-masing paling dalam tiga tingkat: `"data"`, `"public/uploads"`. Namanya tanpa titik, dan
  satu folder tidak boleh memuat folder lain di daftar yang sama.
- Folder itu boleh juga ada di `package`, asalkan kosong. Subfolder dan berkas penanda kecil seperti `.gitkeep`,
  `.gitignore`, `.htaccess`, atau `index.html` boleh ada di dalamnya; subfoldernya ikut dibuat di server. Jika ada berkas
  lain, deploy ditolak dan pesannya menyebut berkas itu.
- Folder baru di dalam folder `shared` versi yang sedang aktif ditolak, mis. `data` diganti menjadi `data/uploads`. Pakai
  tetap folder luarnya.

**App Python.** Server tidak menjalankan pip atau venv. Dependency dipasang saat build di GitHub ke
folder `vendor/` di paket, dengan Python versi yang sama dengan server:

```json
"build": "python -m pip install --no-cache-dir --target vendor \".[server]\"",
"package": ["vendor"],
"start": ["python", "-m", "gunicorn", "--workers", "2", "--bind", "127.0.0.1:4700", "contoh.wsgi:app"]
```

- Project dengan `pyproject.toml` ikut terpasang ke `vendor/` (seperti di atas). Tanpa `pyproject.toml`:
  `pip install --target vendor -r requirements.txt`, lalu tambahkan folder kode ke `package`.
- Service dijalankan dengan `/usr/bin/python<versi>` dan `PYTHONPATH=vendor` (plus `PYTHONUNBUFFERED=1`, tanpa
  file `.pyc`, dan `MALLOC_ARENA_MAX=2` supaya server ber-thread tidak menimbun RAM; bisa ditimpa di `.env`).
  Folder release ikut di `sys.path` lewat `-m`.
- Versi Python di server dicek sebelum restart; beda versi = deploy ditolak (wheel seperti Pillow/numpy hanya
  cocok untuk versi Python tempat ia dipasang). Runner GitHub `ubuntu-24.04` x86_64 sama dengan server.
- Bind ke `127.0.0.1` dengan port yang sama dengan `port`. `sudo shiplite exec <nama> python -m ...` memakai
  Python dan `vendor/` yang sama.

**Framework tidak penting bagi platform.** Platform hanya melihat bahasa (runtime yang dipasang) dan cara
menjalankan (`start`); syaratnya satu: app mendengarkan HTTP di `127.0.0.1:<port>` dan menjawab `health`. Framework
buatan sendiri jalan sama seperti Next.js, Laravel, atau Flask: Node/Python dengan `start` bebas, PHP dengan front
controller (mode `root`) atau server HTTP sendiri (mode `start`), dan bahasa yang jadi satu file program (Go, Rust,
Zig, Deno `compile`, Bun `--compile`) lewat tipe `binary`. Bahasa di luar daftar (Ruby, Java, dll.) belum
didukung.

**App PHP.** Proyek PHP apa pun, dengan atau tanpa framework. Setiap app memiliki PHP-FPM (program yang menjalankan kode
PHP) dan Caddy kecil sendiri; Caddy utama tetap memegang domain dan sertifikat. App yang belum di-deploy lagi sejak 0.6.0
masih berjalan dengan FrankenPHP sampai deploy atau rollback berikutnya. Contoh untuk Laravel:

```json
{
  "name": "toko", "type": "php", "php": "8.6", "domains": ["toko.example.com"],
  "build": "composer install --no-dev --optimize-autoloader",
  "package": ["app", "bootstrap", "config", "database", "public", "resources", "routes", "vendor", "artisan", "composer.json"],
  "root": "public", "port": 4800, "health": "/up", "shared": ["storage"], "memory": "256M"
}
```

- **`root` atau `start`, tepat satu.** Dengan `root`, berkas PHP di folder publik dijalankan, berkas lain dikirim apa
  adanya, dan alamat lain dijawab `index.php`. Dengan `start`, mis. `["php", "server.php"]`, app adalah server HTTP
  sendiri (seperti ReactPHP).
- **`"root": "."`** membuat berkas di `package` dapat dibuka pengunjung, kecuali jenis yang selalu dijawab 404 (di bawah).
  Lebih aman jika `index.php` berada di folder `public`.
- **`.htaccess` dan `.user.ini` tidak dibaca.** Mengirim semua alamat ke `index.php` sudah menjadi bawaan. Pindahkan aturan
  lain, misalnya pengalihan atau kata sandi, ke kode app. Folder kode yang di hosting lama ditutup dengan `.htaccess` dapat
  dibuka pengunjung di sini; pindahkan ke luar folder publik. Pengecualiannya hanya folder `shared`: jika `.htaccess`
  menolak semua orang di sana, folder itu tetap ditutup. Alamat yang bagiannya diawali titik dijawab 404, kecuali di bawah
  `/.well-known/`.
- **`path_param`** untuk app yang aturan Apache-nya berbunyi `RewriteRule ^(.*)$ index.php?url=$1 [QSA]`: isi
  `"path_param": "url"`, lalu `index.php` menerima alamatnya di `$_GET["url"]`. `REQUEST_URI` tidak berubah.
- **Pengaturan bawaan:** galat tidak tampil ke pengunjung, tetapi masuk ke log app. Unggahan paling besar 20 MB per berkas
  dan 25 MB per permintaan. Ubah lewat `php_ini`, yaitu **folder** di paket; semua `*.ini` di dalamnya dibaca sesudah
  pengaturan bawaan.
- **Sesi** yang disimpan PHP di berkas hilang saat app dimulai ulang, juga pada setiap deploy. Supaya pengunjung tetap
  masuk, simpan sesi di database, Redis, atau folder `shared`.
- **Permintaan bersamaan** mengikuti `memory`: 6 dengan `300M`, 20 dengan `1G`. Selebihnya menunggu giliran.
- **`mail()` gagal**, karena server tidak memiliki program pengirim surat. Kirim surat lewat SMTP dengan pustaka seperti
  PHPMailer atau bawaan framework.
- **Laravel:** `storage` masuk ke `shared`, dan subfoldernya dibuat saat deploy. `bootstrap/cache` **tidak**: ia dibuat
  `composer install` saat build dan ikut rilis. Di `build` boleh `route:cache` dan `view:cache`; **jangan** `config:cache`,
  karena variabelnya ada di server.
- **Ekstensi** yang selalu ada: bcmath, bz2, curl, gd, gmp, intl, mbstring, mysqli, pdo_mysql, pgsql, pdo_pgsql, sqlite3,
  pdo_sqlite, redis, igbinary, apcu, opcache, readline, soap, zip, serta dom, simplexml, xmlreader, xmlwriter, dan xsl. Yang
  sudah menjadi bagian PHP, seperti exif, fileinfo, pcntl, sockets, dan sodium, juga ada. Ekstensi lain, misalnya imagick,
  ldap, memcached, mongodb, dan ionCube, tidak disediakan.
- Database (MySQL, PostgreSQL, Redis) tidak dipasang atau dibackup platform. WordPress dan app lain yang mengubah kodenya
  sendiri belum didukung.

Berkas yang dibuat Shiplite untuk app itu ada di folder `.shiplite` di setiap rilis: `php-serve` (menjalankan PHP-FPM dan
Caddy), `php-fpm.conf`, `web.caddy`, dan `php.ini`; dalam mode `start` hanya `php.ini`. Isinya dibuat ulang dari
`deploy.json`, jadi jangan diubah.

**Folder data yang dapat dibuka pengunjung (PHP).** Ini bergantung pada letak folder publiknya (`root`):

- **Proyek dengan folder publik sendiri** (`public`, `web`, atau `webroot`): folder data di dalamnya dapat dibuka pengunjung,
  kecuali namanya menunjukkan data pribadi, misalnya `backup` atau `private`.
- **Proyek yang folder publiknya adalah folder utama**, atau folder lain seperti `src` atau `htdocs`: folder data tertutup,
  kecuali namanya menunjukkan isi untuk pengunjung, misalnya `uploads` atau `foto`. Contohnya, `data` dijawab 404.

Folder data yang ditautkan dari folder publik dinilai dari nama aslinya, bukan nama tautannya. Karena itu `public/storage` di
Laravel, yang menunjuk ke `storage/app/public`, dibuka.

Persisnya, kata-kata di seluruh jalur folder data diperiksa berurutan, mis. `public/foto_siswa`:

1. **Ditutup** jika salah satu katanya `private`, `protected`, `secret`, `rahasia`, `backup`, `session`, `database`, `db`,
   `log`, atau `storage`, juga dengan akhiran `s` seperti `backups`. Pengecualian: `storage` yang diikuti `public`.
2. **Dibuka** jika salah satu katanya `public`, `web`, `webroot`, `static`, `img`, `file`, `files`, atau `berkas`, atau jika
   jalurnya memuat `upload`, `unggah`, `image`, `gambar`, `photo`, `foto`, `picture`, `avatar`, `thumb`, `galeri`, `gallery`,
   `banner`, `video`, `media`, `asset`, `attachment`, `lampiran`, atau `userfiles`.
3. **Ditutup** jika tidak ada yang cocok.

Folder data juga ditutup jika `.htaccess` di paket menolak semua orang (`Require all denied` atau `Deny from all`), baik di
folder itu sendiri maupun di folder di atasnya, sampai folder publik. Yang terdekat menentukan. Jika di dalamnya ada bagian
yang membuka sebagian berkas untuk semua orang, misalnya gambar, `.htaccess` itu tidak menutup folder, dan namanya yang
menentukan.

Log deploy menyebut kedua daftar: `Folder data yang dapat dibuka pengunjung: … Ditutup untuk pengunjung: …`. Berkas di folder
yang ditutup dijawab 404; app tetap dapat membacanya dan mengirimkannya sendiri sesudah memeriksa penggunanya.

Batas untuk symlink di paket: folder publik yang menunjuk ke luar paket ditolak saat deploy, sedangkan rollback ke versi
seperti itu tetap berjalan dengan peringatan di log. Lebih dari 200 jalan ke folder data lewat symlink juga ditolak, begitu
pula symlink yang menuju ratusan ribu berkas.

**Berkas yang selalu dijawab 404 (PHP):**

- **Di seluruh folder publik:** basis data SQLite (`.sqlite`, `.sqlite3`, `.db`, `.db3`, beserta `-wal`, `-shm`, dan
  `-journal`-nya) dan cadangan SQL (`.sql`), juga yang dikompres, kode PHP yang akan terkirim sebagai teks (`.inc`, `.phps`,
  `.phtml`), salinan semua itu (seperti `config.php.bak`, `config.php~`, `config.php.1`, atau `app.sqlite.old`), serta
  `deploy.json`. Jika berkasnya tidak ada, alamat itu dijawab app.
- **Di folder data**, juga yang dibuka: berkas PHP, yang tidak pernah dijalankan lewat alamatnya. Di sana alamat berkas PHP,
  basis data, dan cadangan SQL dijawab 404 juga jika berkasnya tidak ada.

Meski begitu, simpan basis data dan cadangannya di luar folder publik.

**App binary.** Go, Rust, Zig, atau program apa pun yang dibangun di GitHub (`templates/deploy.binary.json`):

```json
"build": "CGO_ENABLED=0 go build -o api ./cmd/api",
"package": ["api"],
"start": ["./api", "--port", "4900"]
```

- `start[0]` = file program di paket: harus ada, **executable untuk semua user**, dan tidak boleh menunjuk ke luar
  folder release. Release milik root, jadi user app hanya mendapat izin "lainnya": `chmod 755` di `build` (skrip
  `#!` juga harus bisa dibaca). Sama untuk program `workers` dan `release`.
- Tidak ada runtime di server. Runner GitHub `ubuntu-24.04` x86_64 = arsitektur server (hanya x86_64).
- `"go"`, `"rust"`, atau `"bun"` (opsional, paling banyak satu) menyiapkan alat itu untuk build di GitHub; lainnya
  memakai alat bawaan runner atau langkah `build` sendiri. Server tidak butuh satu pun.
- Rust: `templates/deploy.rust.json`; sesuaikan nama program dengan `Cargo.toml`. `--locked` meminta `Cargo.lock`
  ikut di repo. Berkas `rust-toolchain.toml` di repo
  menang atas versi di `deploy.json`.
- Bun: `templates/deploy.bun.json`. Pakai `--target=bun-linux-x64-baseline`, karena prosesor VPS murah belum tentu
  punya AVX2. Satu program Bun sekitar 150 MB per rilis.
- `sudo shiplite exec api ./api ...` (atau path lain yang berisi `/`) menjalankan file di release; perintah biasa seperti
  `ls` tetap dari sistem.

**pnpm dan Bun sebagai pengelola paket.** Kalau repo punya `pnpm-lock.yaml`, workflow menyiapkan pnpm (versi dari
`packageManager` di `package.json`, selain itu seri 10). Kalau repo punya `bun.lock`, Bun disiapkan (versi dari `bun`,
selain itu 1.x). Berlaku untuk semua tipe; app Node tetap dijalankan dengan Node. Keduanya ditaruh di akhir `PATH`
langkah build, jadi yang dipasang `build` sendiri tetap menang. Kalau pemasangannya gagal padahal hanya ditebak dari
lockfile, workflow memberi peringatan dan build tetap dijalankan.

**`workers` dan `release`.** Berlaku untuk semua tipe service. Contoh Laravel:

```json
"release": ["php", "artisan", "migrate", "--force"],
"workers": {
  "queue":  { "start": ["php", "artisan", "queue:work", "--max-time=3600"], "memory": "128M" },
  "jadwal": { "start": ["php", "artisan", "schedule:work"] }
}
```

- **`workers`:** maks 5 per app; nama diawali huruf kecil, berisi huruf kecil/angka/`-`, maks 21 karakter. Tiap
  worker adalah unit systemd sendiri (`app-worker@<app>:<nama>`) dengan user, sandbox, `.env`, dan folder release
  yang sama dengan app, tanpa port dan di luar Caddy. Jadwal = worker yang terus jalan (`schedule:work`,
  `node-cron`), bukan timer.
- **`release`:** dijalankan **sekali per deploy** di folder release baru, sebagai user app dengan env app,
  **sebelum** versi baru aktif (versi lama masih melayani). Batas 10 menit. Gagal atau lewat batas = deploy
  dibatalkan, release baru dihapus, app dan worker lama tetap jalan; outputnya ada di log GitHub Actions.
- **Migrasi tidak ikut dibatalkan oleh rollback.** Perubahan database dari `release` harus tetap cocok dengan
  versi sebelumnya.
- Urutan deploy: paket → DNS (record baru ditunggu, bagian 10) → `release` → ganti `current` + restart app + health check → restart worker (tiap
  worker harus tetap `active` 10 detik). Worker gagal = deploy gagal dan app **dan** worker kembali ke release
  sebelumnya. Worker yang dihapus dari `deploy.json` dihentikan saat deploy.
- `rollback`, `restart`, `status`, dan `remove` ikut mengurus worker. Log worker: `sudo shiplite logs <app> --worker <w>`.
  `sudo shiplite exec <app> php ...` memakai PHP CLI versi app.
- **PHP CLI** (`"php"` di `start`, worker, `release`, `exec`) = `/usr/bin/php<versi>`, mis. `/usr/bin/php8.4`. `PHP_BINARY`
  berisi path yang sama, karena Laravel dan Symfony menjalankan proses anak lewat `PHP_BINARY`.
- **Baris cron buatan sendiri** yang memakai `/opt/runtimes/php/<versi>/php` (path sampai 0.6.0) berhenti bekerja sesudah
  FrankenPHP dihapus. Ganti dengan `/usr/bin/php<versi>`, atau lebih baik jadikan `workers`: worker memakai pengguna,
  variabel, dan versi app itu.
- Entry file `start`, `workers.<n>`, dan `release` dicek ada di paket sebelum apa pun berjalan.

## 4. Perintah `shiplite` (di server; `app` tetap jalan sebagai alias)

```
sudo shiplite list [--json]          semua app: status, port, versi, repositori, domain (--json untuk panel monitoring)
sudo shiplite status <nama>          detail + health check + riwayat deploy
sudo shiplite explain <nama>         mengapa deployment terakhir gagal, di GitHub atau di server: penyebab, langkah
                                     perbaikan, dan bukti dari log. Jika penyebabnya tidak tercatat, yang ditampilkan
                                     adalah pesan dari riwayat. Hanya membaca yang sudah tercatat; kode keluar 0
                                     kalau tidak ada masalah, 1 kalau ada
sudo shiplite logs <nama> [-f]       log aplikasi
sudo shiplite env <nama> [--keys]    ubah .env (--keys: nama variabel saja, tanpa nilai)
sudo shiplite exec <nama> <cmd...>   jalankan perintah sebagai user app, dengan .env + folder release
                                     (mis. perintah admin/migrasi; jangan jalankan app sebagai root langsung)
sudo shiplite restart <nama>         restart + health check (setelah .env diubah); worker ikut
sudo shiplite logs <nama> --worker <w>   log satu worker
sudo shiplite runtime list|add|update|remove   runtime bahasa per versi (bagian 11)
sudo shiplite rollback <nama>        kembali ke release sebelumnya (app dan worker)
sudo shiplite env-set <nama> <VAR>   isi/ganti satu variabel (nilai dari stdin, tidak tampil di layar/history)
sudo shiplite env-unset <nama> <VAR> hapus satu variabel
sudo shiplite agent-access <nama>    izinkan app ini memakai agent (untuk panel monitoring)
sudo shiplite panel-deploy [--domain <domain> | --no-domain] [--ip <ipv4>] [--access-team <tim> --access-aud <aud> | --no-access]
                                     pasang/perbarui panel dari paket terpasang; tanpa opsi: pintu tersimpan di
                                     /etc/shiplite/panel.json dipakai, IP publik dideteksi ulang. Access aktif = pintu
                                     IP dan tunnel ditutup. Server baru: panel di alamat tunnel, pintu IP kalau
                                     tunnel tidak bisa dipakai (SHIPLITE_PANEL_TUNNEL=off = langsung pintu IP;
                                     SHIPLITE_PANEL_IP_TLS=internal = sertifikat CA lokal Caddy, hanya untuk uji)
sudo shiplite panel-ip on|off        buka/tutup pintu IP panel; `on` tetap bisa walau Access aktif (darurat)
sudo shiplite panel-tunnel on|off    buka/tutup pintu tunnel panel (quick tunnel Cloudflare, alamat bisa berganti)
sudo shiplite panel-url [--motd]     alamat panel yang terbuka + jalan cadangan SSH (--motd: satu baris saja)
sudo shiplite panel-setup-code       kode setup admin pertama panel (sekali pakai, 60 menit) + alamat membukanya
sudo shiplite panel-user add <nama> [manager | member <ruang>]   kode setup untuk pengguna panel baru
sudo shiplite panel-user reset <nama>        kode untuk mengatur ulang password + 2FA pengguna itu
sudo shiplite check                kesehatan server (layanan, sertifikat dan tunnel panel, port, firewall,
                                     IP publik, disk, RAM, pembaruan otomatis); hanya membaca, kode keluar 1
                                     kalau ada ✗
sudo shiplite version                versi Shiplite yang terpasang
sudo shiplite register <nama> --rotate-key   key deploy baru (key lama langsung tidak berlaku)
sudo shiplite remove <nama> [--purge]        cabut app (--purge: termasuk data)
sudo shiplite backup-setup | backup-now [nama] | backup-status       backup off-site ke R2 (bagian 7)
sudo shiplite backup-list <nama> | backup-verify <nama> | backup-restore <nama>
sudo shiplite dns-setup [--ip <ipv4>]        token Cloudflare + IP server ini (bagian 10)
sudo shiplite dns-status                     origin tiap zone + status record setiap domain app
sudo shiplite dns-sync [nama]                terapkan DNS app yang sudah di-deploy (ambil alih record A lama)
sudo shiplite dns-origin [--force]           pindahkan trafik ke server ini (cutover saat pindah VM)
sudo shiplite dns-manual <domain>            DNS domain ini diatur sendiri; dns-auto <domain> mengembalikannya
sudo shiplite space list | add | rename | limit | freeze | unfreeze | move | remove | sync   ruang (bagian 12)
sudo shiplite db install <postgres|mariadb> [--force] | uninstall <postgres|mariadb>   layanan database
sudo shiplite db tools 17|18|clean           alat cadangan untuk PostgreSQL 17 atau 18 di layanan lain (bagian 7)
sudo shiplite db list | create <nama> [--engine postgres|mariadb] | test <nama> | show <nama> [--show-password]
sudo shiplite db connect <nama> [--tls off|verify|unverified] [--ca <berkas>] [--force]   alamat dari stdin
sudo shiplite db link <nama> <aplikasi> [--url <VARIABEL>] [--db] [--replace] | unlink <nama> <aplikasi> [--keep-variables]
sudo shiplite db backup <nama> | backups <nama> | backups --found | password <nama> | previous <nama> [database] [--until <waktu>]
sudo shiplite db verify <nama> [latest|berkas] [--key-file <berkas>] | auto-backup <nama> on|off
sudo shiplite db restore <nama> [latest|berkas] [--key-file <berkas>] [--as <nama baru>] [--tls …] [--ca <berkas>]
sudo shiplite db import <nama> <berkas> | copy <nama> [--tls …] [--ca <berkas>]   data yang sudah ada (bagian 7)
sudo shiplite db remove <nama> [--without-backup | --forget]   (--forget: yang gagal dihapus, tetap ada di server)
                                                       (--space <ruang> selain pada install, uninstall, dan tools)
```

## 5. Keamanan

- **Satu key deploy per app.** Di `authorized_keys`, key itu dibatasi `restrict,command="shiplite-deploy-ssh <nama>"`, sehingga
  hanya bisa mengirim `deploy <sha>` untuk app itu: tanpa shell, tanpa forwarding. Key bocor = hanya
  app itu yang bisa di-deploy ulang, dan `--rotate-key` langsung mencabutnya.
- **User `deploy`:** tanpa password, dan hanya boleh `sudo /usr/local/bin/shiplite-deploy`.
- **`shiplite-deploy` memvalidasi `deploy.json` secara ketat** sebelum apa pun ditulis ke Caddy atau systemd (domain, port,
  argumen start tanpa karakter khusus), dan menolak domain atau port yang dipakai app lain. `paths` tidak cukup
  untuk masuk ke domain app lain: keduanya harus dari repositori yang sama, atau diizinkan root (`domain-share`).
- **Paket hanya boleh berisi berkas biasa, folder, dan symlink, dengan nama UTF-8.** Yang lain (node perangkat, FIFO,
  socket) ditolak sebelum isinya dibaca; node perangkat, FIFO, dan socket juga saat rollback ke release lama. Bit
  setuid/setgid dibuang, dan `deploy.json` harus berkas biasa (paling besar 1 MB). Tanpa ini, paket bisa membawa node
  perangkat yang membuka disk server.
- **Service app memakai pengamanan systemd:** `ProtectSystem=strict`, `ProtectHome`, `NoNewPrivileges`, `PrivateDevices`
  (hanya perangkat semu seperti `/dev/null`, `/dev/urandom`, `/dev/shm`), tanpa bus sistem (`/run/dbus`), dan tulis hanya
  ke `shared/`.
- **Aplikasi hanya melihat foldernya sendiri** (`TemporaryFileSystem=/srv/apps`) dan prosesnya sendiri
  (`ProtectProc=invisible`), juga di worker, `release`, dan perintah sekali jalan.
- **Perintah sekali jalan** (`release`, `shiplite exec`, Perintah di panel) memakai `NoNewPrivileges` dan
  `PrivateDevices`, tanpa `/run/dbus` dan `/run/user`: `sudo`, `crontab`, `loginctl`, dan `systemd-run --user` tidak bisa
  dipakai di sana. Untuk jadwal, pakai `workers`. `remove` juga menghapus crontab dan linger user app yang tertinggal
  dari versi lama.
- **IP pengunjung tidak bisa dipalsukan.** Caddy hanya memercayai `CF-Connecting-IP`/`X-Forwarded-For` dari rentang
  IP Cloudflare (`caddy/Caddyfile`), lalu mengirim IP asli ke app node sebagai `X-Real-IP` (selalu ditimpa). Pakai
  header itu untuk pembatas percobaan login.
- **Rahasia hanya di `shared/.env` di server.** `shiplite env --keys` dan pesan error tidak pernah menampilkan nilainya.
- **Situs statis tidak bisa menyajikan file di luar paketnya.** Caddy mengikuti symlink, jadi deploy situs
  statis ditolak kalau paketnya berisi symlink yang menunjuk ke luar release (dicek dengan path asli, termasuk
  symlink berantai lewat `..`) atau symlink rusak. Tanpa ini, paket bisa menyajikan file apa pun yang bisa dibaca
  user `caddy`, termasuk private key TLS semua domain.
- **DNS otomatis hanya menyentuh record miliknya.** Platform hanya mengubah atau menghapus record yang
  kolom comment-nya persis `shiplite: origin` atau `shiplite: app <nama>` (penanda dari sebelum ganti nama ke Shiplite
  juga dikenali dan tidak pernah diganti, supaya kembali ke engine lama tetap bisa; penanda baru hanya untuk record
  yang dibuat). Record email dan
  verifikasi (MX, TXT, DKIM) tidak pernah disentuh. Satu-satunya pengecualian: record A manual yang isinya sama
  dengan IP origin diambil alih menjadi CNAME (satu request batch, tanpa jeda).
- **Token Cloudflare hanya di server** (`/etc/shiplite/dns.json`, root 600), tidak pernah lewat GitHub dan
  disamarkan dari pesan error. **Output deploy tidak pernah memuat IP server atau isi record** (output itu masuk
  log GitHub Actions); IP hanya tampil di `dns-setup`, `dns-status`, dan `dns-origin` di terminal server.
- **Hanya server yang menjadi origin aktif yang boleh menghapus record DNS.** `remove` atau deploy di server lama
  setelah pindah VM tidak bisa mematikan domain yang sedang dilayani server baru.

## 6. Agent (untuk panel)

Panel ([panel](../panel)) tidak jalan sebagai root. Aksinya lewat **agent**, yang punya dua socket. Keduanya diaktifkan
systemd per permintaan, jadi tidak ada proses yang jalan saat idle:

| Socket | Siapa | Operasi |
|---|---|---|
| `/run/shiplite/agent.sock` (`root:platform-agent`, 660; `shiplite-agent.socket`) | app yang diberi `sudo shiplite agent-access <nama>` | operasi dasar, tanpa perubahan env app `panel` |
| `/run/shiplite/admin.sock` (`root:platform-admin`, 660; `shiplite-admin.socket`) | hanya panel; `panel-deploy` yang memasukkannya ke grup, `agent-access` tidak pernah | operasi dasar dan operasi admin |

- **Operasi dasar:** `list`, `status`, `logs`, `restart`, `rollback`, `env-keys` (nama variabel saja), `env-set`,
  `env-unset`, lalu lima operasi pintu masuk panel: `panel-doors` (status pintu: IP, domain, Access, tunnel,
  `dnsAuto`), `panel-domain` (`domain`: teks atau `null`), `panel-access` (`off: true`, atau `teamDomain` + `aud`),
  serta `panel-ip` dan `panel-tunnel` (`open`: true/false). Keempat yang mengubah dicatat ke journald dengan nama
  pelakunya dan mengembalikan status pintu terbaru. Aturan pengunci: Access aktif menolak ganti domain (juga dari
  terminal) serta buka pintu IP dan tunnel dari panel, dan panel tidak bisa menutup pintu terakhir. `panel-tunnel`
  tidak menunggu alamat tunnel. `logs` menerima `worker` (nama worker di manifest aktif).
- **Operasi admin** (`lib/agent-admin.js`): `app-register`, `app-rotate-key`, `manifest-check`, `env-set-many`, `checks`,
  `version`, `dns-status`, `dns-setup`, `dns-origin-plan`, `dns-test`, `dns-disconnect`, `domain-mode`, `domain-check`,
  `app-certificates` (apakah Caddy sudah memiliki sertifikat untuk setiap domain app),
  `app-build` (tanyakan build terakhir satu app ke GitHub sekarang; jika GitHub tidak dapat ditanya, jawabannya yang
  terakhir tercatat; `refused` = GitHub menolak, lalu panel mengirim `ask: false` selama 60 detik supaya GitHub tidak
  ditanya lagi), `builds-watch` (hal yang sama untuk semua app terhubung; dipanggil monitor panel setiap 5 menit),
  `github-start`, `github-finish`, `github-status`, `github-repos`, `github-inspect`, `github-runs`,
  `github-disconnect`, `backup-status`, `backup-list`, `backup-header`, `backup-setup`, `backup-test`, `backup-disconnect`, `runtime-list`, `job-start`, `job-list`, `job-get`,
  `job-stop`. Di socket lama jawabannya "operasi tidak dikenal". `dns-disconnect` menjadikan semua domain otomatis manual
  tanpa mengubah record. Memutuskan DNS atau penyimpanan ditolak selama ada pekerjaan yang memakai kredensialnya. Deploy
  bukan pekerjaan: `dns-disconnect` selagi domain baru pertama kali di-deploy dapat melewatkan domain itu; setelah
  deploy selesai, tandai sendiri dengan `sudo shiplite dns-manual <domain>`.
  `job-start` menyalakan pekerjaan panjang (hapus app, penyiapan repositori GitHub, perintah, sinkron DNS, pencadangan,
  pemulihan, runtime)
  di unit systemd sendiri; catatan dan lognya di `/var/lib/shiplite/jobs`, dan log perintah app dibuang setelah 24 jam.
- **Ruang:** setiap permintaan panel menyebut ruang yang boleh dijangkaunya (`spaces`: daftar id, atau `"*"` untuk urusan
  server). App di luar ruang itu dijawab seperti app yang tidak ada. Permintaan tanpa `spaces` hanya diterima selama server
  memiliki satu ruang. Di `agent.sock`, ruangnya adalah ruang app pemanggil, dikenali dari user-nya; begitu ada ruang kedua, app
  itu tidak dapat lagi memakai operasi `panel-*`.
  Operasinya: `space-list`, `space-create`, `space-update`, `space-limits`, `space-domain-allow`, `space-domain-disallow`
  (hanya pengelola), `space-usage`, dan `space-move-plan`. Pekerjaannya: `space-freeze`, `space-unfreeze`, `space-remove`,
  dan `app-move`.
- **Batas untuk app `panel`:** tidak bisa didaftarkan, diganti key-nya, dihapus, dijalankan perintahnya, atau dipulihkan
  dari cadangan lewat agent. Env-nya hanya bisa diubah lewat socket admin, dan hanya untuk notifikasi (`PANEL_ENV_KEYS` di
  `lib/envfile.js`).
- Tidak ada operasi yang mengembalikan nilai env. Private key deploy hanya dikirim sekali, di jawaban `app-register` dan
  `app-rotate-key`. Penggantian key untuk app yang terhubung dengan repositori GitHub, dan pekerjaan `github-setup`,
  menyimpan key barunya langsung sebagai secret di repositori itu tanpa mengirimnya ke panel.
- **Repositori GitHub** (`lib/github-setup.js`): pekerjaan `github-setup` hanya dapat menambah `deploy.json` dan
  `.github/workflows/deploy.yml` lewat satu pull request dari branch `shiplite/setup`, dan mengisi secret `DEPLOY_SSH_KEY`,
  `DEPLOY_HOST`, `DEPLOY_HOST_KEY`, `DEPLOY_PORT`. Satu repositori untuk satu app. Shiplite mencatat secret yang disimpannya
  sendiri. Secret lain dengan nama itu, termasuk yang ditambahkan pemiliknya setelah app terhubung, tidak ditimpa dan tidak
  dihapus: `github-setup` dan `app-rotate-key` menolak (`DEPLOY_PORT` cukup dibiarkan) sampai diizinkan dari terminal dengan
  `sudo shiplite github-link <nama> <pemilik/repo>`. `deploy.json` tidak diusulkan jika repositori itu sudah memiliki
  workflow yang memakai Shiplite dan pemicunya bukan hanya push ke branch utama, karena `build` di dalamnya dapat berjalan
  sebelum pull request digabungkan.
- **Sambungan GitHub** (`lib/github-admin.js`): hanya satu App per ruang. `github-start` dan `github-finish` menolak selama App lain
  masih terhubung, dan `github-finish` menolak App yang bukan milik organisasi yang diminta.
- **`env-set` / `env-unset` dengan `"restart": true`, dan `env-set-many` (beberapa nilai, satu restart):** app langsung di-restart + health check.
  Kalau gagal, isi `.env` lama dipasang kembali persis dan app di-restart lagi, jadi salah ketik dari panel tidak
  membuat app mati (termasuk env panel itu sendiri). Hasilnya di `restart: { ok, skipped, reverted, error }`; app yang
  belum pernah di-deploy tidak di-restart (`ok: true, skipped: true`).
- **`list` / `status`:** per app: tipe, versi runtime, bahasa, framework, repositori GitHub, nama worker, domain, port, versi aktif dan sebelumnya, hasil deploy terakhir
  (`lastDeploy`, termasuk yang gagal/rollback), dan properti systemd (status, RAM, jumlah restart otomatis). Hanya di socket
  admin: `failure` (penjelasan kegagalan yang belum teratasi, tanpa baris log) dan `build` (build terakhir di GitHub);
  `status` juga memuat `failures`, yaitu semua kegagalan yang tercatat beserta buktinya, terbaru lebih dahulu.
- **Siapa yang boleh:** hanya anggota grup di tabel; app lain ditolak di level socket.
- **Audit:** setiap perubahan lewat kedua socket tercatat di journald dengan pelakunya, tanpa nilai rahasia:
  `journalctl -t shiplite-agent`. Baris GitHub menyebut App (ID, slug, pemilik) dan repositori (ID, nama). Pekerjaan mencatat
  nama repositorinya di `journalctl -t shiplite-job`, dan `github-link` dari terminal di `journalctl -t shiplite`.

## 7. Backup off-site (Cloudflare R2)

Penyimpanan lain yang kompatibel dengan S3 (mis. Backblaze B2, AWS S3, MinIO) juga bisa dipakai; aturlah dari panel
(**Sambungan › Penyimpanan cadangan**), karena di sana region-nya dapat diisi. Contoh di bawah memakai R2.

Tiap hari jam **03:00 WIB** (timer `shiplite-backup.timer`), setiap app yang punya `backup` di
`deploy.json` dibackup ke R2:

- **Isi:** file dan folder di `backup` (SQLite disnapshot dengan API backup SQLite **sebagai user app**, supaya file
  `-wal`/`-shm` tidak berubah jadi milik root, lalu dicek `integrity_check`), `.env` app, dan manifest
  (checksum tiap file, versi yang sedang jalan). Dibaca sebagai user app. Symlink yang keluar dari foldernya dilewati,
  begitu juga file yang tidak dapat dibaca user app; keduanya dicatat sebagai peringatan. Path di `backup` yang melewati
  symlink yang **keluar** dari folder `shared` ditolak, juga saat pemulihan; sebutkan folder aslinya. Symlink yang tetap di
  dalam `shared` diikuti seperti pada 0.5.
- **SQLite di dalam folder yang tercantum** (`.sqlite`, `.sqlite3`, `.db`, `.db3`) dicari sendiri dan disnapshot dengan cara
  yang sama, paling banyak 100 basis data dan 5 menit per app. Jika snapshot-nya gagal, berkasnya disalin biasa dan dicatat
  sebagai peringatan; basis data yang tercantum dengan jalurnya sendiri membuat backup gagal. Tanpa WAL, app menunggu untuk
  menulis selama basis datanya disalin. Basis data di folder `shared` yang tidak tercantum disebut di peringatan, kecuali yang
  ada di folder cache, log, dan sesi. Peringatan tampil di halaman Cadangan, dan ringkasan harian menyebut app-nya.
- **Batas:** arsip diunggah dan diunduh bertahap (bagian 8 MB), sehingga ukurannya hanya dibatasi disk server dan 64 GB per
  arsip. Backup yang salinannya tidak muat di disk server ditolak sebelum ada yang disalin. Salinan sementaranya memakai dua
  kali ukuran data (basis data tiga kali) di `/var/tmp`. Sisa unggahan yang terputus dibersihkan pada pencadangan berikutnya,
  jika sudah lebih tua dari sehari.
- **Enkripsi:** X25519 + AES-256-GCM. Server hanya menyimpan **kunci publik**; isi backup di R2 tidak bisa
  dibaca dari server maupun oleh siapa pun yang memegang token R2. **Kunci privat** ditampilkan sekali saat
  setup dan hanya dipakai untuk restore/verify; simpan di password manager. Dari panel, kunci privat dibuat dan tetap
  di peramban: agent hanya mengirim 48 byte kepala file (`backup-header`) dan menerima kunci untuk satu file itu.
- **Satu pencadangan pada satu waktu:** backup malam menunggu backup manual paling lama 30 menit; backup manual ditolak
  kalau ada yang sedang jalan.
- **Retensi:** 14 harian, 8 mingguan, 6 bulanan (seperti `restic --keep-daily/weekly/monthly`: yang dihitung
  hari/minggu/bulan yang punya backup, jadi backup lama tidak terbuang kalau backup sempat berhenti).
  Backup < 2 hari tidak pernah dihapus. Gagal menghapus (mis. *bucket lock*) hanya dicatat.
- **Pantauan:** hasil per app di `/var/lib/shiplite/backup-state.json`, dibaca panel lewat agent
  (peringatan kalau gagal atau terlambat). Log: `journalctl -u shiplite-backup`.
- **Ruang:** backup malam mengerjakan semua ruang bergantian, masing-masing ke penyimpanan dan dengan kunci publiknya
  sendiri. Ruang tanpa penyimpanan dilewati; ruang yang gagal tidak menghentikan yang lain, tetapi hasil akhirnya tetap
  gagal. Yang paling lama tidak selesai dikerjakan lebih dahulu, begitu pula app dan database di dalam satu ruang: satu app
  yang menghabiskan waktu setiap malam tidak menghalangi cadangan yang lain. `backup-now` dan `dns-sync` tanpa nama app hanya untuk
  ruang utama, atau ruang di `--space`. Nama objek ruang utama `apps/<app>/…` dan `databases/<id>/…`, ruang lain
  `spaces/<id ruang>/apps/<app>/…` dan `spaces/<id ruang>/databases/<id>/…`, supaya dua ruang dengan bucket yang sama
  tidak saling menghapus.
- **Memulihkan ruang yang sudah dihapus**, atau ruang lain di server baru (id-nya berbeda): salin dulu
  `spaces/<id lama>/apps/` dan `spaces/<id lama>/databases/` ke `spaces/<id baru>/` di penyimpanan, dan atur penyimpanan
  ruang baru itu dengan kunci publik yang lama. Aplikasi lalu dipulihkan seperti biasa. Database hanya dari terminal,
  selalu sebagai database baru, dan layanannya harus sudah terpasang:

  ```bash
  sudo shiplite db backups --found --space <ruang>       # ID, jumlah, waktu terbaru, ukuran; namanya terenkripsi
  sudo shiplite db verify <id> latest --key-file <berkas> --space <ruang>      # menampilkan nama dan versinya
  sudo shiplite db restore <id> latest --as <nama baru> --key-file <berkas> --space <ruang>
  sudo shiplite db link <nama baru> <aplikasi> --replace   # variabelnya diisi lagi dan aplikasinya dimulai ulang
  ```

- **PostgreSQL 17 dan 18 di layanan lain** dicadangkan, diperiksa, dan dipulihkan dengan alat versinya sendiri, dari
  repositori resmi apt.postgresql.org. Karena menambah sumber paket server, hanya pengelola yang dapat memasangnya, di halaman
  Database atau dengan `sudo shiplite db tools 17` atau `18`. Yang berubah hanya paket alat itu dan pustaka `libpq5`; tidak
  ada layanan yang dipasang, dan PostgreSQL 16 tetap dari Ubuntu. Jika pembaruan keamanan otomatis menyala, paket
  tersebut ikut diperbarui (`/etc/apt/apt.conf.d/52shiplite-postgresql`); perintah yang sama sekali lagi memperbaruinya saat itu
  juga. Untuk melepasnya: `sudo apt-get remove postgresql-client-17 postgresql-client-18`, lalu `sudo shiplite db tools clean`,
  yang mengembalikan `libpq5` ke versi Ubuntu dan menghapus sumber paketnya. Repositori yang sudah Anda tambahkan sendiri
  dipakai apa adanya dan tidak pernah dihapus. Cadangan dari versi 17 atau 18 tidak dapat dipulihkan ke PostgreSQL yang lebih lama, dan versi di atas 18 ditolak.
- **Mengimpor data yang sudah ada** ke database buatan Shiplite, dari berkas atau langsung dari database di server lain:

  ```bash
  sudo shiplite db import <nama> <berkas>   # .sql, .sql.gz, atau arsip pg_dump --format=custom
  sudo shiplite db copy <nama>              # alamat database sumber diketik tanpa tampil, atau dari stdin
  ```

  Isinya dimuat ke database baru, lalu aplikasinya dialihkan dan dimulai ulang. Jika impor gagal, database baru itu dihapus
  dan aplikasi tetap memakai yang lama. Database sebelumnya disimpan 7 hari (langsung dihapus jika tidak berisi tabel), dan
  isinya tidak digabungkan dengan data impor. Dari panel, berkas paling besar 100 MB dan selalu dihapus sesudah pekerjaannya
  selesai; dari terminal ukurannya tidak dibatasi dan berkas Anda tidak dihapus. Impor dan penyalinan dari panel dihentikan
  jika belum selesai dalam 60 menit, lalu dibersihkan seperti impor lain yang gagal; dari terminal waktunya tidak dibatasi.
  Selama impor dari terminal berjalan, pekerjaan lain ditolak; jika ada beberapa ruang, pekerjaan berat di semua ruang ikut
  ditolak. Karena itu, mulailah impor yang besar pada waktu yang sepi.

  Jenis database tidak diubah: ekspor MySQL atau MariaDB hanya ke MariaDB, dan ekspor PostgreSQL hanya ke PostgreSQL. Jenis
  berkas dikenali dari isinya, bukan dari namanya. Yang disesuaikan sendiri: aturan urutan huruf MySQL 8 (`utf8mb4_0900_…`)
  menjadi `utf8mb4_unicode_520_ci` atau `utf8mb4_bin`, sedangkan pemilik, hak akses, dan perintah tentang server lama
  dilewati. Isi baris tidak diubah. Urutan dan perbandingan huruf dapat sedikit berbeda dari MySQL 8: misalnya, kolom yang
  semula membedakan huruf besar dan kecil atau aksen (`_as_cs`) tidak lagi membedakannya, jadi indeks unik di kolom itu dapat
  menolak dua nilai yang dianggap sama. Impor lalu gagal dengan nomor barisnya. Hasil impor menyebutkan jumlah setiap
  penyesuaian. Berkas MySQL atau MariaDB tanpa `SET NAMES` harus memakai UTF-8. Nama database lama di dalam view, trigger, dan
  prosedur hanya disesuaikan untuk berkas dari `mysqldump` dan `mariadb-dump`.

  Arsip dan database PostgreSQL 17 atau 18 membutuhkan alat versinya (`sudo shiplite db tools 17` atau `18`), sedangkan
  berkas `.sql` tidak. Ruang disk yang dibutuhkan kira-kira dua kali isi berkas sesudah dibuka, ditambah catatan transaksi
  PostgreSQL paling banyak 1 GB dan 200 MB yang tetap kosong. `db copy` juga menyimpan salinan sementara. Berkas
  impor dijalankan sebagai pengguna database baru itu, tanpa hak lain di server. Perintah program klien seperti `\!`, `\copy`,
  dan `source` ditolak.

**Setup (sekali):** buat bucket R2 (tanpa akses publik) dan API token **Object Read & Write** khusus bucket
itu, lalu:

```bash
sudo shiplite backup-setup        # endpoint/account ID, bucket, Access Key ID, Secret (tidak tampil)
                                  # → tes unggah/daftar/unduh, lalu kunci privat ditampilkan SEKALI
sudo shiplite backup-now          # backup pertama
sudo shiplite backup-status
```

Penyimpanan yang memiliki region, seperti AWS S3, memerlukan `--region <region>` (di panel: isian Region); R2 tidak.

Kredensial disimpan di `/etc/shiplite/backup.json` (root, 600). Ganti kredensial tanpa ganti kunci:
`sudo shiplite backup-setup --keep-key`. Server baru dengan kunci lama: `--public-key spb-pub-…`.
Memutuskan penyimpanan dari panel hanya menghapus kredensialnya: backup di bucket tetap ada, backup malam dilewati tanpa
galat, dan `--keep-key` tetap memakai kunci yang sama.

**Restore:**

```bash
sudo shiplite backup-list grammar
sudo shiplite backup-verify grammar                 # buka + cek checksum + integrity_check, tanpa mengubah apa pun
sudo shiplite backup-restore grammar [latest|<file>] [--with-env]
```

Restore menghentikan app, memindahkan file lama ke `*.sebelum-restore-<waktu>`, memasang file dari backup,
lalu menjalankan app lagi dengan health check. Kalau gagal di tengah (disk penuh, izin folder, dsb.), file lama
dikembalikan ke tempatnya dan app dinyalakan lagi; pesan errornya menyebut kalau ada yang tidak bisa dikembalikan.
Kunci privat diketik (tidak tampil) atau `--key-file <path>`.
Restore memegang kunci backup selama data diganti: kalau backup sedang jalan, ia menunggu paling lama 60 detik lalu gagal
tanpa mengubah apa pun. Backup lama yang memuat symlink keluar dari foldernya (atau hard link, FIFO, dan file perangkat)
ditolak sebelum app dihentikan. Pemilik dan izin file kembali seperti saat dibackup.
Backup dari waktu folder `shared` masih berbeda juga ditolak tanpa mengubah data, jika isinya tidak memiliki tempat di versi
yang aktif. Pesannya menyebut berkasnya dan urutan perintah untuk memulihkannya.

**VM hilang total:** install platform → `sudo shiplite register <nama>` → `sudo shiplite backup-setup --public-key …`
→ `sudo shiplite backup-restore <nama> --with-env` → pulihkan databasenya (langkah **Database** di **Pindah VM**, bagian 10)
→ deploy ulang (Re-run job di GitHub).

## 8. Memperbarui platform

```bash
curl -fsSLO https://github.com/dodi345/shiplite/releases/download/v0.8.0-rc.2/shiplite-install.sh
sudo bash shiplite-install.sh --version v0.8.0-rc.2 install
sudo shiplite version     # Shiplite <versi> (<commit>)
```

Ganti versinya di dua tempat dengan versi yang dituju. Di server baru, gunakan `bootstrap` sebagai pengganti `install`.

App yang sedang jalan tidak terganggu. Dari 0.3, installer menambah grup `platform-admin`, `shiplite-admin.socket`, dan
folder pekerjaan; panel lama tetap bekerja lewat `agent.sock` sampai panel dipasang ulang di langkah terakhir.
`shiplite register panel` ditolak kalau panel sudah terpasang; panel tidak memakai key deploy.

**Sesudah memperbarui dari 0.5,** mulai ulang setiap app satu kali: `sudo shiplite restart <nama>`, atau **Mulai ulang** di
halaman app-nya di panel. App dan worker yang sudah berjalan baru mendapat isolasi folder dan batas ruangnya saat itu.
`sudo shiplite space list` menyebut app yang belum, juga di server yang tidak dibagi. Di server yang dibagi, halaman
**Pemakaian** menampilkannya beserta tombolnya. Saat server menyala, app dan worker kini dimulai sesudah database di server
yang sama (PostgreSQL, MySQL, MariaDB, atau Redis dari paket Ubuntu), kalau ada.

**Sesudah memperbarui dari 0.6.0** tidak ada app yang di-restart, dan `deploy.json` tidak perlu diubah. Yang perlu diketahui:

- **App PHP pindah ke PHP-FPM pada deploy atau rollback berikutnya.** Sesudah app terakhir pindah, FrankenPHP di
  `/opt/runtimes/php` dihapus. Periksa dahulu ekstensi yang dipakai app dan baris cron buatan sendiri (bagian 3).
- **Langkah terakhir installer memasang paket PHP 8.6** jika server memakainya. Jika gagal, misalnya karena
  packages.sury.org tidak dapat dihubungi, installer keluar dengan galat, tetapi Shiplite sudah terpasang dan app tetap
  berjalan. Ulangi dengan `sudo shiplite runtime ensure`; sampai berhasil, deploy app PHP ditolak.
- **Jika pembaruan otomatis menyala, isinya bertambah:** pembaruan keamanan Ubuntu dan paket PHP (bagian 11).
- **Sejak pindah, galat PHP tidak lagi tampil di halaman.** Halaman yang gagal menjawab 500, jadi deploy yang dahulu lolos
  dapat ditolak. Penyebabnya ada di `sudo shiplite logs <nama>`.

**Sesudah memperbarui dari 0.6.1** tidak ada app yang di-restart, dan tidak ada layanan database yang dipasang sebelum Anda
memintanya.

**Cadangan database.** Jika penyimpanan cadangan ruangnya sudah diatur, backup malam memuat database buatan Shiplite dan
database di server ini yang dihubungkan, juga yang dihubungkan di 0.7.0-rc.2. Database di layanan lain hanya jika dipilih di
panel. Satu berkas cadangan paling besar 64 GB. PostgreSQL 17 dan 18 di layanan lain memerlukan
alatnya: `sudo shiplite db tools 17` atau `18` (bagian 7). Memulihkan mengisi database baru lalu mengalihkan aplikasinya; database sebelumnya disimpan 7 hari.
`db remove` membuat cadangan terakhir lebih dahulu (kecuali `--without-backup`), dan hasilnya dapat dipulihkan dengan
`db restore <id> --as <nama baru>`. Aplikasi yang terhubung ke database dapat dipindahkan
ke ruang lain bersama database yang hanya dipakainya (bagian 12, "Memindahkan app").
**Database kini ikut dihitung dalam jatah disk ruang,** termasuk database sebelumnya yang masih disimpan. Ruang yang hampir
penuh dapat mencapai 100% sesudah pembaruan, dan deployment berikutnya ditolak. Periksa pemakaiannya, lalu tambah jatahnya
jika perlu.
Jika pemulihan gagal di sebuah trigger yang menulis pesan galatnya sendiri, nilai tanpa tanda kutip di pesan itu dapat muncul
di log pekerjaan ruang yang sama.

**Kembali ke 0.7.0-rc.2:** pastikan dahulu tidak ada pekerjaan, backup malam, atau perintah `shiplite` di terminal lain
(misalnya `db import`, `db copy`, atau `db restore`) yang sedang berjalan. Perintah ini tidak boleh menampilkan apa pun:

```bash
systemctl list-units --no-legend --state=active,activating,deactivating 'shiplite-job-*' shiplite-backup.service; pgrep -af '/usr/local/bin/(shiplite|app) '
```

Selesaikan juga pemindahan aplikasi yang terputus dengan menjalankannya sekali lagi, sebelum kembali ke versi mana pun yang
lebih lama: versi yang belum mengenal pemindahan database dapat menampilkan database aplikasi itu di kedua ruang. Isinya tidak
terhapus, dan backup malam merapikannya sesudah kembali ke versi ini.

Di sana database tidak dicadangkan, dan menghapus database meninggalkan database sebelumnya di server. Hapus database hanya
sesudah kembali ke versi ini. Daftar database yang sudah dihapus hilang begitu backup berjalan di rc.2. Cadangannya tetap ada
di penyimpanan; sesudah kembali ke versi ini, `sudo shiplite db backups --found` menampilkannya.

**Kembali ke 0.7.0-rc.3:** periksa pekerjaan yang berjalan dan selesaikan pemindahan yang terputus seperti di atas. Berbeda
dengan rc.2, di sana database tetap dicadangkan. Yang perlu diketahui:

- **Lepas alat PostgreSQL 17 dan 18 sebelum kembali:** `sudo apt-get remove postgresql-client-17 postgresql-client-18`, lalu
  `sudo shiplite db tools clean`. rc.3 tidak mengenal alat itu: cadangan database versi 17 dan 18 gagal di sana, dan tanpa
  langkah ini sumber paket, aturan prioritas, dan aturan pembaruan otomatisnya tertinggal di server.
- Berkas SQL yang sudah diunggah tertinggal di `/srv/apps/panel/shared/uploads`. Isinya boleh dihapus sendiri.
- Peringatan tentang layanan, koneksi, dan database yang tidak terjangkau tetap terbuka di panel, karena rc.3 tidak
  mengenalnya.

**Kembali ke 0.7.0-rc.4:** periksa pekerjaan yang berjalan dan selesaikan pemindahan yang terputus seperti di atas. Aplikasi,
database, dan riwayat deployment tidak berubah. Yang perlu diketahui:

- Penjelasan masalah tidak ditampilkan di sana, dan build di GitHub tidak dipantau. Catatannya (`failures.json` di folder setiap
  aplikasi) dibiarkan, dan ditampilkan lagi sesudah kembali ke versi ini.
- `sudo shiplite check` bernama `sudo shiplite periksa` di rc.4, dan pilihan perintah `db` memakai nama lama. Lihat
  `sudo shiplite help` di versi itu.

**Kembali ke 0.8.0-rc.2:** periksa pekerjaan yang berjalan seperti di atas. Semua app tetap berjalan, juga sesudah server dinyalakan
ulang, dan domain bersama tetap dijawab. 0.8 tidak mengenal `paths` dan `.shiplite/`, jadi selama di sana:

- **Jangan deploy, kembalikan versi, atau pulihkan app di domain bersama, termasuk app tanpa `paths`.** App dengan `paths` langsung
  ditolak. App lain di domain itu baru gagal setelah perintah `release`-nya berjalan (mis. migrasi) dan app-nya dimulai ulang; versi
  sebelumnya lalu dikembalikan, tetapi database yang sudah berubah tidak. Tunda juga push ke repositorinya.
- Jangan hapus app yang berbagi domain. Lakukan sesudah kembali ke versi ini.

**Kembali dari 0.7.0 ke 0.6.1** caranya sama dengan langkah di bawah, dengan versi `v0.6.1-rc.1`. App beserta databasenya
tetap berjalan, juga sesudah dimulai ulang, dan daftar database masih ada setelah kembali ke 0.7.0. Database tidak
dicadangkan di 0.6. Jalur ini diuji oleh
`release/e2e-upgrade.sh`. Selama memakai 0.6.1:

- **Jangan hapus ruang yang masih memiliki database.** 0.6.1 tidak mengenal daftarnya, jadi catatan dan kata sandinya ikut
  terhapus, sedangkan database dan penggunanya tertinggal di server.
- Variabel yang diisi database tidak terkunci. Sesudah kembali ke 0.7.0, backup malam menimpa perubahannya.

**Kembali dari 0.6.1 ke 0.6.0:**

```bash
# 1. Tidak boleh ada pekerjaan yang berjalan: perintah ini tidak menampilkan apa pun.
systemctl list-units --no-legend 'shiplite-job-*'
# 2. Pasang 0.6.0 dengan menyebut versinya.
curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.6.0-rc.1/shiplite-install.sh \
  | sudo bash -s -- --version v0.6.0-rc.1 install
# 3. Periksa.
sudo shiplite version
sudo shiplite check
```

App yang sudah memakai PHP-FPM tetap berjalan, juga sesudah dimulai ulang. Jalur 0.6.0 → 0.6.1 → 0.6.0 diuji oleh
`release/e2e-upgrade.sh`. Selama memakai 0.6.0:

- **App yang memakai `path_param`, atau folder `shared` yang bertingkat, berhuruf besar, atau juga ada di `package`, tidak
  ikut backup malam, tanpa peringatan.** 0.6.0 tidak dapat membaca `deploy.json`-nya. Deploy dan `restart` app itu juga
  ditolak.
- Deploy app dengan PHP 8.3, 8.4, atau 8.5 ditolak, karena 0.6.0 hanya mengenal PHP 8.6.
- App PHP 8.6 yang di-deploy kembali memakai FrankenPHP. Aturan folder data di bagian 3 tidak berlaku: berkas data di folder
  publik dapat dibuka siapa saja, dan berkas PHP yang diunggah ke sana dijalankan.

**Kembali dari 0.6 ke 0.5:**

Di setiap server, juga dengan satu ruang, jalankan ini sesudah memasang 0.5:

```bash
sudo chmod 755 /srv/apps/*/releases
```

0.6 menutup folder `releases/` milik service dan app yang belum pernah di-deploy, dan 0.5 tidak membukanya lagi. Tanpa
perintah itu, app tersebut menjawab 403 jika di-deploy sebagai situs statis di 0.5. Situs statis yang sudah berjalan tidak
terpengaruh. Memasang 0.6 lagi menutup folder service kembali.

Batas untuk app PHP dan folder `shared` di atas juga berlaku di 0.5.

Dengan satu ruang, hanya itu yang perlu dilakukan. Jika ada ruang lain, 0.5 tidak mengenalnya, dan setiap akun panel memiliki
kuasa penuh atas semua app. Yang paling aman: minta anggotanya menyalin datanya, lalu hapus ruang itu sebelum kembali
(`sudo shiplite space remove <ruang>`). Jika ruang itu harus tetap ada, bekukan (langkah 2) dan hapus akun anggotanya
(langkah 3). **Kedua langkah itu tidak mencegah hal berikut:**

- **Backup malam 0.5 mengirim data app semua ruang, juga yang beku, ke penyimpanan ruang utama, terenkripsi dengan kunci ruang
  utama.** Isinya juga variabel setiap app (`.env`), kecuali backup `.env` dimatikan. Pemegang kunci itu dapat membukanya.
  Untuk mencegahnya, simpan `backup.json` di tempat lain sebelum memasang 0.5
  (langkah 4): tanpa berkas itu 0.5 melewati semua backup, termasuk milik ruang utama.
- **0.5 memakai token Cloudflare ruang utama untuk domain semua ruang,** saat deploy, sinkron DNS, dan penghapusan app. Tanpa
  `dns.json` (langkah 4), 0.5 tidak mengubah DNS sama sekali; record yang sudah ada tetap berlaku.

Yang juga perlu diketahui:

- **Ruang beku:** app-nya tetap berhenti di 0.5, tetapi restart, rollback, atau deploy dari GitHub, yang diterima lagi oleh
  0.5, menjalankannya kembali. Sesudah 0.6 terpasang lagi, bekukan ruang itu sekali lagi.
- **App ruang lain yang dihapus di 0.5 tanpa `--purge`:** sisa datanya dianggap milik ruang utama sesudah 0.6 terpasang lagi.
  Hapus dengan `--purge`, atau tunggu sampai kembali ke 0.6.
- **Pesan notifikasi ruang lain yang belum terkirim** (paling lama 24 jam) dikirim 0.5 ke saluran server.
- **Akun yang dibuat di 0.5** tidak memiliki akses di 0.6 sampai pengelola memberinya. Jika server tidak pernah memiliki
  ruang kedua, akun itu menjadi pengelola.

```bash
# 1. Tidak boleh ada pekerjaan yang berjalan: perintah ini tidak menampilkan apa pun. Kalau ada yang tampil, tunggu
#    sampai selesai; perintah aplikasi dapat dihentikan dari panel (Aktivitas > Proses).
systemctl list-units --no-legend 'shiplite-job-*'
# 2. Hanya kalau ada ruang selain utama: bekukan satu per satu.
sudo shiplite space list
sudo shiplite space freeze <ruang>
# 3. Hanya kalau ada ruang selain utama: keluarkan anggotanya dari halaman ruangnya di panel, lalu hapus akunnya
#    (Pengaturan > Pengguna). Akun anggota terakhir sebuah ruang tidak dapat dihapus sebelum ia dikeluarkan.
# 4. Hanya kalau ada ruang selain utama dan akibat di atas tidak diterima: hentikan backup dan DNS otomatis semua ruang.
sudo mv /etc/shiplite/backup.json /etc/shiplite/backup.json.simpan
sudo mv /etc/shiplite/dns.json /etc/shiplite/dns.json.simpan
# 5. Pasang 0.5. Versinya disebut, karena `latest` tidak menunjuk ke rilis ini.
curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.5.0-rc.3/shiplite-install.sh \
  | sudo bash -s -- --version v0.5.0-rc.3 install
# 6. Periksa, lalu masuk ke panel.
sudo shiplite version
sudo shiplite check
```

App tidak di-restart. Daftar ruang, sambungan, dan jatahnya tetap tersimpan dan berlaku lagi sesudah 0.6 terpasang. Kalau
langkah 4 dijalankan, kembalikan kedua berkas itu ke nama semula sesudah 0.6 terpasang. Batas RAM
yang sudah terpasang tetap berlaku di 0.5. Jalur 0.5 → 0.6 → 0.5 → 0.6, dengan satu ruang dan dengan ruang beku, diuji oleh
`release/e2e-upgrade.sh`, kecuali langkah 4.

**Kembali dari 0.5 ke 0.4:**

Aplikasi yang sedang berjalan tidak terganggu. Yang dapat berubah atau gagal adalah **deploy berikutnya** di 0.4. Periksa
tiga hal ini sebelum kembali:

- **Domain manual.** Ini hanya berlaku kalau token Cloudflare tersimpan (`/etc/shiplite/dns.json` ada). Versi 0.4 tidak
  mengenal domain manual, jadi semua domain diatur otomatis. Kalau record `A` buatan Anda mengarah ke server ini, deploy
  berikutnya menggantinya dengan record `CNAME` yang lewat proxy Cloudflare. Kalau record itu mengarah ke alamat lain, atau
  domainnya tidak ada di akun Cloudflare Anda, deploy ditolak. Lihat domain manual Anda dengan
  `sudo cat /etc/shiplite/dns-modes.json`. Kalau ada, simpan dahulu token itu di tempat lain (langkah 2). Tanpa token, 0.4
  tidak mengubah DNS sama sekali: record yang sudah ada tetap berlaku, tetapi domain baru tidak dibuatkan record.
- **Aplikasi yang membaca `PORT`,** misalnya hasil contoh Express, Go, dan Rust. Versi 0.4 tidak memberikan `PORT`, jadi
  aplikasi memakai port bawaannya sendiri dan deploy berikutnya gagal saat pemeriksaan kesehatan; versi yang sedang berjalan
  dipertahankan. Tulis port-nya di variabel aplikasi sebelum kembali: `sudo shiplite env <nama>`, lalu tambahkan baris
  `PORT=<port>`. Nomor port ada di `sudo shiplite list`. Baris itu boleh tetap ada sesudah Anda memakai 0.5 lagi.
- **Aplikasi Rust atau Bun.** Versi 0.4 menolak deploy berikutnya, karena `deploy.json`-nya memuat `rust` atau `bun`.

```bash
# 1. Tidak boleh ada pekerjaan yang berjalan: perintah ini tidak menampilkan apa pun. Kalau ada yang tampil, tunggu
#    sampai selesai; perintah aplikasi dapat dihentikan dari panel (Aktivitas > Proses).
systemctl list-units --no-legend 'shiplite-job-*'
# 2. Hanya kalau ada domain manual dan token Cloudflare tersimpan: 0.4 tidak boleh menemukan token itu.
sudo mv /etc/shiplite/dns.json /etc/shiplite/dns.json.simpan
# 3. Pasang 0.4. Versinya disebut, karena `latest` tidak menunjuk ke rilis ini.
curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.4.0-rc.1/shiplite-install.sh \
  | sudo bash -s -- --version v0.4.0-rc.1 install
# 4. Periksa, lalu masuk ke panel.
sudo shiplite version
sudo shiplite check
```

App tidak di-restart. Sambungan GitHub (`github.json`) tidak dipakai 0.4, tetapi tetap tersimpan dan berlaku lagi sesudah
kembali ke 0.5. Kalau langkah 2 dijalankan, kembalikan tokennya sesudah 0.5 terpasang lagi:
`sudo mv /etc/shiplite/dns.json.simpan /etc/shiplite/dns.json`.

**Kembali dari 0.4 ke 0.3:**

```bash
# 1. Tidak boleh ada pekerjaan yang berjalan: perintah ini tidak menampilkan apa pun. Kalau ada yang tampil, tunggu
#    sampai selesai; perintah aplikasi dapat dihentikan dari panel (Aktivitas > Proses).
systemctl list-units --no-legend 'shiplite-job-*'
# 2. Matikan socket admin; 0.3 tidak mengenalnya.
sudo systemctl disable --now shiplite-admin.socket
# 3. Pasang 0.3. Versinya disebut, karena `latest` tidak menunjuk ke rilis ini.
curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.3.0-rc.1/shiplite-install.sh \
  | sudo bash -s -- --version v0.3.0-rc.1 install
# 4. Buang catatan pekerjaan 0.4: 0.3 tidak memakainya, dan log perintah app bisa memuat nilai variabel.
sudo rm -rf /var/lib/shiplite/jobs
# 5. Periksa, lalu masuk ke panel.
sudo shiplite version
sudo shiplite check
```

App tidak di-restart, app yang didaftarkan lewat 0.4 tetap berjalan, dan akun panel tetap berlaku. Untuk kembali ke 0.4,
pasang dengan menyebut versinya, seperti contoh `v0.4.0-rc.1` di atas (ganti dengan versi yang dituju).

Template systemd dan config utama Caddy diperbarui, lalu Caddy
di-reload. cloudflared tidak di-restart, jadi alamat tunnel panel tidak berganti; ia diperbarui bersama paket sistem
(`sudo apt update && sudo apt upgrade`), karena unattended-upgrades bawaan Ubuntu tidak mencakup repo Cloudflare.
`install.sh` **tidak bertanya apa pun**: ia membaca `setup.json` dan memastikan runtime di dalamnya
terpasang (server lama tanpa `setup.json` dianggap `node:24,python:3.12`, dan file dibuat).

- App node lama tetap memakai `/usr/bin/node` sampai deploy berikutnya; deploy itu memindahkannya ke
  `/opt/runtimes/node/<mayor>/bin/node`. App python dan static tidak berubah.
- Pembaruan PHP datang dari apt, tidak lagi bersama Shiplite (bagian 11).

**Memantau database.** Selama ada database, panel menanyakan keadaannya setiap menit: apakah layanan berjalan, RAM yang
dipakai, berapa kali prosesnya dihentikan karena RAM habis atau dimulai ulang sendiri (dari jurnal systemd, sejak server
menyala), jumlah koneksi database buatan Shiplite, dan apakah port database yang dihubungkan terbuka. Port itu hanya dibuka
lalu ditutup, tanpa masuk. `sudo shiplite check` juga menyebut layanan yang tidak berjalan, serta port 3306, 5432, dan 33060
yang mendengarkan di semua alamat atau di alamat publik, termasuk milik database yang Anda pasang sendiri atau dari Docker,
beserta cara menutupnya. Firewall tidak ikut diperiksa, jadi baris itu juga muncul jika firewall sudah menutup portnya. Port di alamat jaringan pribadi disebut sebagai "perlu perhatian", karena banyak penyedia server
meneruskan IP publik ke alamat itu; alamat jembatan Docker tidak disebut.

PostgreSQL yang dipasang Shiplite tetap berjalan jika satu prosesnya dihentikan karena RAM habis, dan dimulai lagi jika seluruh
layanannya mati (`/etc/systemd/system/postgresql@16-main.service.d/10-shiplite.conf`, ditulis
ulang setiap pembaruan Shiplite). MariaDB sudah dimulai lagi oleh paketnya. Layanan yang Anda pasang sendiri tidak diubah.

## 9. Troubleshooting

| Gejala | Penyebab / solusi |
|---|---|
| Job deploy: `env belum diisi: X` | `sudo shiplite env <nama>`, isi `X`, lalu Re-run job |
| Job deploy: `crash saat start` | Lihat log yang dicetak di job, atau `sudo shiplite logs <nama>`. Versi lama tetap jalan |
| Job deploy: `tidak menjawab dalam 60 detik` | Aplikasi tidak mendengarkan di port pada `deploy.json`, atau belum siap sampai batas waktu |
| Job deploy: `menjawab HTTP 404, bukan 200 sampai 399` (atau kode lain) | Aplikasi berjalan, tetapi path `health` pada `deploy.json` menjawab dengan kesalahan. Kode 5xx: periksa `sudo shiplite logs <nama>` |
| Job deploy: `berhenti tanpa kesalahan sebelum sehat` | Program pada `start` selesai dan keluar dengan kode 0. Jalankan server yang terus berjalan, bukan skrip |
| Browser: error 525 (Cloudflare) sesaat setelah deploy pertama | Sertifikat sedang disiapkan; tunggu sekitar satu menit. Jika tetap demikian, lihat baris berikut |
| Browser: error 525 atau 526 (Cloudflare) | Sertifikat belum terbit. Cek `journalctl -u caddy` dan `sudo shiplite dns-status`. Setelah pindah VM: salin storage sertifikat Caddy dari server lama (bagian 10) |
| Job deploy: `DNS ditolak: … SSL/TLS masih Flexible` | Ubah SSL/TLS zone itu ke **Full (strict)** di Cloudflare, lalu Re-run job |
| Job deploy: `DNS ditolak: … zone belum ada di akun Cloudflare` | Tambahkan domainnya di Cloudflare dan ganti nameserver; cek juga token mencakup zone itu |
| Job deploy: `DNS ditolak: … sudah punya record … yang tidak dibuat platform` | Hapus record itu di Cloudflare (atau ubah jadi CNAME ke `origin.<zone>`), lalu Re-run job. **Di server pengganti saat pindah VM: jangan dihapus**; jalankan `dns-setup` + `dns-sync` di server lama dulu (bagian 10) |
| Job deploy: `[dns] ⚠ token Cloudflare tidak melihat zone apa pun` | Izin token berubah. Perbaiki token (bagian 10), lalu `sudo shiplite dns-setup` dan `sudo shiplite dns-sync` |
| Job deploy: `[dns] ⚠ Cloudflare tidak bisa dihubungi …` | App tetap ter-deploy; DNS belum dicek. Jalankan `sudo shiplite dns-sync <nama>` |
| Job deploy: `[dns] ⚠ origin.<zone> mengarah ke server lain` | Wajar di server pengganti sebelum cutover. Pindahkan trafik: `sudo shiplite dns-origin` |
| Browser: "too many redirects" | SSL/TLS domain di Cloudflare masih Flexible; ubah ke **Full (strict)** |
| `Permission denied (publickey)` di job | Secret `DEPLOY_SSH_KEY` salah atau key sudah di-rotate |
| `Host key verification failed` di job | Server di-install ulang: `sudo shiplite register <nama> --rotate-key` lalu perbarui ketiga secret |
| Backup: `Penyimpanan menolak … SignatureDoesNotMatch` | Secret Access Key salah; `sudo shiplite backup-setup --keep-key` |
| Backup: `Penyimpanan menolak … AccessDenied` | Token (mis. token R2) bukan *Object Read & Write* untuk bucket itu |
| Job deploy: `backup: field tidak dikenal` | Platform di server masih versi lama; perbarui platform dulu (bagian 8) |
| Job deploy: `type: harus "node", "python", "php", "binary", atau "static"` | Server memakai platform sebelum Shiplite (belum mengenal tipe itu); perbarui platform dulu (bagian 8) |
| Job deploy: `server belum punya <Bahasa> <versi>. Jalankan: sudo shiplite runtime add …` | Jalankan perintah itu di server, lalu Re-run job. Deploy tidak memasang runtime sendiri |
| Job deploy: `folder "<x>" ada di paket, padahal itu folder shared (data)` | Repositori atau hasil build berisi berkas di folder data. Hapus berkas yang disebut dari repositori, atau keluarkan foldernya dari `shared` jika app tidak menulis ke sana |
| Gambar atau berkas unggahan menjawab 404 (PHP) | Foldernya ditutup karena namanya tidak menunjukkan isinya untuk pengunjung; log deploy menyebutnya. Tampilkan berkasnya lewat kode app, atau ganti nama foldernya, mis. menjadi `uploads`, lalu pindahkan sendiri isi folder lama (bagian 3) |
| Alamat dengan folder yang namanya mengandung `.php` tidak berfungsi (PHP) | Batas yang diketahui: ganti nama folder itu |
| Unggahan dijawab 411 (PHP) | Pengirimnya tidak menyebut ukuran kiriman, dan isinya lebih dari 1 MB. Kirim dengan header `Content-Length` |
| Halaman PHP menjawab 500 | Galatnya tidak ditampilkan ke pengunjung. Lihat `sudo shiplite logs <nama>` |
| Job deploy: `paket hanya boleh berisi berkas biasa, folder, dan symlink` | Ada node perangkat, FIFO, socket, atau nama berkas yang bukan UTF-8 di folder yang disebut `package`; hapus atau ganti namanya di langkah build |
| Job deploy: `deploy.json di paket harus berkas biasa …` | `deploy.json` di repo berupa symlink atau lebih dari 1 MB; ganti dengan berkas biasa |
| Job deploy: `file start/workers.<n>/release "<file>" tidak ada di paket` | File itu tidak ikut `package` di `deploy.json`; tambahkan lalu push |
| Job deploy: `file … "<file>" tidak bisa dijalankan (bukan file executable …)` | App binary: program harus executable (`chmod +x` di build) dan tidak menunjuk ke luar paket |
| Job deploy: `perintah release gagal (kode N); versi lama tetap jalan` | Lihat output perintah `release` di log job; versi lama tetap jalan. Perbaiki lalu Re-run |
| `install.sh`: `port 80/443 dipakai …` | Ada program selain caddy (nginx, Apache) di :80/:443. Platform butuh server khusus; hentikan program itu atau pakai server lain |
| `shiplite runtime ensure`: `! … tercatat tapi tidak terpasang dan tidak didukung lagi; dilewati` | Entri lama di `setup.json`. Hapus: `sudo shiplite runtime remove <bahasa> <versi>` |
| Job deploy: `deploy.json minta Python 3.x, server …` | Samakan `python` di deploy.json dengan `python3 --version` di server |

## 10. DNS Cloudflare otomatis

Setiap deploy memastikan domain di `deploy.json` punya record di Cloudflare. IP server hanya ada di **satu record
per zone**:

```
lajur.example.com    CNAME → origin.example.com   proxied, comment "shiplite: app lajur"
example.com          CNAME → origin.example.com   (CNAME di apex boleh; Cloudflare meratakannya)
origin.example.com   A     → <IP server>                proxied, comment "shiplite: origin"
```

**Pemasangan (sekali per server):**

1. Cloudflare → My Profile → API Tokens → Create Token (Custom). Izin: `Zone → Zone: Read`,
   `Zone → DNS: Edit`, `Zone → Zone Settings: Read`. Zone Resources: pilih zone domain yang
   dipakai aplikasi Anda saja. Domain baru perlu ditambahkan ke token ini. *All zones from an account* juga bisa, tetapi
   token itu lalu dapat mengubah DNS semua domain di akun tersebut.
2. `sudo shiplite dns-setup`: tempel token (tidak tampil), lalu konfirmasi IP publik yang terdeteksi (atau
   `--ip <ipv4>`). Tidak ada record yang diubah di langkah ini.
3. `sudo shiplite dns-sync`: record A lama yang diisi tangan untuk app platform diambil alih menjadi CNAME ke origin.
   Cek hasilnya dengan `sudo shiplite dns-status`.

Subdomain yang **bukan app platform** tapi dilayani server ini: ubah sekali secara manual menjadi CNAME ke
`origin.<zone>` tanpa comment. Platform tidak menyentuhnya, tapi subdomain itu ikut pindah saat cutover.

**Saat deploy:** bentrok (record buatan orang lain di nama itu, SSL Flexible/Off, zone tidak ada) → deploy
**ditolak** sebelum app disentuh. Cloudflare tidak bisa dihubungi → deploy **tetap jalan** dengan peringatan;
ulangi dengan `sudo shiplite dns-sync <nama>`. Domain yang dibuang dari `deploy.json` dihapus record-nya setelah
deploy berhasil. Rollback tidak memanggil Cloudflare.

**Domain baru:** Caddy meminta sertifikat begitu mengenal sebuah domain. Jika saat itu record-nya belum dikenal,
permintaannya gagal dan baru diulang setelah satu menit. Karena itu, deploy yang membuat atau mengubah record menunggu
sampai server nama zone di Cloudflare menjawabnya, paling lama 30 detik (hampir satu menit jika server itu tidak
menjawab); versi lama tetap melayani. Beberapa domain baru ditunggu bersamaan. Domain panel yang baru juga ditunggu;
pintu yang lama tetap terbuka selama itu. Server itu ditanyai langsung lewat port 53; jika port itu ditutup, proses
berjalan tanpa menunggu. Resolver publik tidak ditanyai, karena mengingat jawaban "belum ada". Setelah deploy selesai,
sertifikat pertama biasanya siap dalam beberapa detik; sampai saat itu Cloudflare menampilkan error 525.

Record wildcard (`*.<zone>`) menjawab juga untuk domain yang belum dibuat. Jawaban wildcard *DNS only* dikenali dari
alamatnya dan tidak dianggap sebagai record baru. Jawaban wildcard *Proxied* sama persis dengan jawaban record baru, jadi
deploy hanya menunggu 5 detik; jika Cloudflare lebih lambat, sertifikat dapat terbit beberapa menit kemudian.

**Domain manual:** `sudo shiplite dns-manual <domain>` untuk domain yang DNS-nya diatur di tempat lain. Buat sendiri
record `A` ke IP server ini. Domain itu tidak pernah dibaca, dibuat, atau dihapus di Cloudflare, juga setelah zone-nya
ditambahkan. App yang semua domainnya manual tidak memanggil Cloudflare, kecuali untuk menghapus record domain otomatis
yang baru dibuang dan saat app dihapus. Mode tetap tersimpan setelah app dihapus; ubah dengan `dns-auto <domain>`.

**Pindah VM:**

0. **Server lama dulu:** `sudo shiplite dns-setup` + `sudo shiplite dns-sync`, lalu pastikan `sudo shiplite dns-status` semuanya
   `ok`. Kalau langkah ini dilewati, deploy di server baru ditolak karena record A lama. **Jangan** menghapus
   record itu dari server baru: origin akan dibuat dengan IP baru dan trafik pindah sebelum data dipulihkan.
1. Server baru: pasang platform, `sudo shiplite dns-setup` (IP baru). Kalau ada domain manual, tandai **sebelum deploy
   pertama**: `sudo shiplite dns-manual <domain>` untuk tiap domain, atau salin `/etc/shiplite/dns-modes.json` dari server
   lama (root, 600). Tanpa itu domain tersebut dianggap otomatis. Lalu register + deploy semua app, pulihkan data.
   Deploy di sini **tidak** memindahkan trafik (origin tidak diubah; muncul peringatan "server lain").
2. **Database** buatan Shiplite tidak ikut dalam data aplikasi. Kalau server lama masih hidup, hentikan dahulu aplikasi yang
   menulis ke database itu, lalu buat cadangan terakhir di sana: `sudo shiplite db backup <nama>`. Di server baru,
   penyimpanan cadangannya harus sudah diatur dengan kunci lama (`sudo shiplite backup-setup --public-key spb-pub-…`,
   ditambah `--region <region>` untuk penyimpanan seperti AWS S3), lalu:

   ```bash
   sudo shiplite db backups --found                                    # ID, jumlah, waktu terbaru, dan ukuran
   sudo shiplite db install <postgres|mariadb>                         # layanan yang dipakai di server lama
   sudo shiplite db verify <id> latest --key-file <berkas>             # menyebut nama, jenis, dan versinya
   sudo shiplite db restore <id> --as <nama> --key-file <berkas>       # selalu menjadi database baru
   sudo shiplite db link <nama> <aplikasi> --replace                     # isi ulang variabel, mulai ulang aplikasi
   ```

   `--found` menampilkan cadangan database yang tidak dikenal server ini, juga milik ruang yang sudah dihapus. Nama database
   hanya ada di dalam berkas yang terenkripsi, jadi daftar itu hanya memuat ID. Untuk memilih cadangan yang lebih lama, lihat
   `sudo shiplite db backups <id>` dan tulis nama berkasnya sesudah ID. Untuk ruang selain ruang utama, salin dahulu
   `spaces/<id lama>/databases/` ke `spaces/<id baru>/databases/` di penyimpanan dan tambahkan `--space <ruang>`. Database
   hasil pemulihan mendapat ID dan folder cadangan baru; folder lama tidak diubah atau dihapus oleh Shiplite. Panel tidak
   menampilkan cadangan ini. Database di layanan lain (`db connect`) cukup dihubungkan lagi.
3. Salin storage sertifikat Caddy dari server lama (`/var/lib/caddy/.local/share/caddy`, milik user `caddy`).
   Sebelum cutover server baru tidak bisa menerbitkan sertifikat sendiri, karena challenge dijawab server lama.
4. Cutover: `sudo shiplite dns-origin` di server baru, ketik `PINDAH`. Perintah ini menolak kalau sertifikat domain
   app belum ada, atau kalau zone itu punya domain app yang belum di-deploy di server ini (`--force` untuk tetap
   lanjut). Batal pindah: jalankan `sudo shiplite dns-origin` di server lama.
5. Domain manual dengan record sendiri tidak ikut pindah: ubah record `A`-nya ke IP server baru di penyedia DNS-nya.

## 11. Runtime bahasa

Satu server bisa menjalankan app berbagai bahasa **dan versi** sekaligus, mis. PHP 8.3 dan 8.6 berdampingan. Node ada di
`/opt/runtimes/node/<versi>/`; PHP dan Python dipasang sebagai paket apt. Pilihan pemilik tercatat di
`/etc/shiplite/setup.json`; `list` menunjukkan mana yang benar-benar terpasang.

```
sudo shiplite runtime list                    bahasa, versi lengkap, app pemakai (termasuk release sebelumnya)
sudo shiplite runtime add <bahasa> <versi>    pasang + catat di setup.json, mis. add php 8.6
sudo shiplite runtime update <bahasa> <versi> patch terbaru + restart app pemakai satu per satu (Node, PHP)
sudo shiplite runtime remove <bahasa> <versi> ditolak kalau dipakai release aktif atau sebelumnya
```

| Bahasa | Versi | Sumber |
|---|---|---|
| Node | 22, 24 | tarball resmi nodejs.org, dicek dengan `SHASUMS256.txt` |
| Python | 3.12, 3.13 | 3.12 dari Ubuntu; 3.13 dari PPA resmi Canonical `ppa:canonical-python-maintainers/python-backports` |
| PHP | 8.3, 8.4, 8.5, 8.6 | paket apt dari [packages.sury.org](https://packages.sury.org/php/), dari pemelihara paket PHP di Debian |
| Go | | tidak ada runtime; hanya dicatat, program dibangun di GitHub |

- Unduhan Node dicek sha256 sebelum dipakai; gagal cek = tidak ada file tersisa dan `setup.json` tidak berubah.
- Node disimpan di folder versi lengkap (`node/24.24.0/`) dengan symlink mayor (`node/24`), jadi update dan
  kembali ke versi lama hanya mengganti symlink. `update` yang gagal (app tidak sehat) mengembalikan symlink dan
  me-restart ulang app yang sudah terlanjur dipindah, lalu keluar dengan error.
- **Kembali ke versi Node sebelumnya setelah `update` berhasil:** `update` menyimpan satu folder versi sebelumnya.
  Arahkan symlink ke folder itu (nama relatif, seperti yang dibuat platform), lalu restart tiap app pemakainya
  (`sudo shiplite runtime list`):

  ```bash
  ls -l /opt/runtimes/node/                       # 24 -> 24.24.0, folder sebelumnya mis. 24.23.1
  sudo ln -sfn 24.23.1 /opt/runtimes/node/24
  sudo shiplite restart <nama>                    # health check; worker ikut di-restart
  ```

  `install.sh` tidak memindah symlink; `runtime update` berikutnya memindahkannya lagi ke patch terbaru.
- Deploy **tidak memasang runtime sendiri**; kalau belum ada, pesannya memberi perintah `shiplite runtime add`.
- `setup.json` mencatat pilihan pemilik. Entri yang tercatat tapi sudah tidak didukung dilewati dengan
  peringatan `!` beserta cara menghapusnya (`sudo shiplite runtime remove …`); `install.sh` tidak ikut gagal.
- **Memasang PHP:** `sudo shiplite runtime add php 8.4` memasang PHP-FPM, perintah `php8.4`, dan semua ekstensi di bagian 3.
  Shiplite menambahkan sumber paketnya beserta kuncinya, dan membatasinya: hanya paket PHP dan pustaka PCRE2 (`libpcre2-*`)
  yang menggantikan paket Ubuntu. needrestart ikut dipasang; ia memulai ulang app dan layanan lain setelah pembaruan otomatis.
- **Memperbarui PHP sekarang juga:** `sudo shiplite runtime update php 8.4`. App yang masih memakai PHP lama dimulai ulang
  satu per satu dengan health check, dan yang gagal disebut di akhir. Paket PHP tidak dapat dikembalikan ke versi sebelumnya.
- **Menghapus PHP:** `sudo shiplite runtime remove php 8.4` hanya menghapus paket versi itu. Sesudah versi PHP yang terakhir
  dihapus, sumber paketnya tetap ada selama masih ada paket dari sana, dan perintah itu menyebutkannya. `libpcre2-8-0` tidak
  dikembalikan ke versi Ubuntu, jadi pembaruan keamanannya tetap datang dari sumber itu.
- **PHP yang Anda pasang sendiri di server** (`php8.*`) diperbarui dari sumber yang sama. `libapache2-mod-php` dapat terhapus
  oleh pembaruan itu.
- **Pembaruan keamanan otomatis** memakai unattended-upgrades dari Ubuntu. Jika sudah menyala, installer memastikan dua hal
  termasuk di dalamnya: pembaruan keamanan Ubuntu, yang tidak disertakan image sebagian penyedia VPS, dan paket PHP. Isinya
  ada di `/etc/apt/apt.conf.d/52shiplite-upgrades`; berkas milik Ubuntu tidak diubah. Di server itu, paket dapat mulai
  terpasang sendiri sesudah Shiplite diperbarui.
  - **Memeriksa:** `sudo shiplite check`. Jika tertulis `Pembaruan keamanan otomatis mati`, atau pembaruan keamanan tidak
    termasuk, jalankan perintah di baris `perbaiki:`. Untuk `App <nama> masih memakai PHP lama`:
    `sudo shiplite restart <nama>`.
  - **Mematikan:** jalankan perintah ini. Installer tidak menyalakannya lagi. Pembaruan keamanan lalu menjadi tugas Anda.

    ```bash
    echo 'APT::Periodic::Unattended-Upgrade "0";' | sudo tee /etc/apt/apt.conf.d/99tanpa-pembaruan-otomatis
    ```

    Untuk menyalakannya lagi, hapus berkas itu lebih dahulu. Selama berkas itu ada, perintah di baris `perbaiki:` tidak
    berpengaruh.

    ```bash
    sudo rm /etc/apt/apt.conf.d/99tanpa-pembaruan-otomatis
    ```
- **Python 3.13 dari PPA Canonical:** hapus PPA itu sebelum upgrade rilis Ubuntu (saran Canonical).
- Node milik platform (NodeSource, `/usr/bin/node`) terpisah dari runtime app dan selalu terpasang.

## 12. Ruang: beberapa orang di satu server

Setiap ruang memiliki app, sambungan GitHub, token Cloudflare, dan penyimpanan cadangan sendiri. Server baru hanya memiliki
**ruang utama**. Nama app tetap unik di seluruh server. `<ruang>` di bawah ini adalah nama atau id-nya.

```
sudo shiplite space list                         ruang, pemakaian, jatah, app, dan app yang perlu dimulai ulang
sudo shiplite space add "Toko Budi"              ruang baru, tanpa jatah
sudo shiplite panel-user add budi member <ruang>   kode untuk anggota baru (panel mengenal ruang baru dalam satu menit)
sudo shiplite space rename <ruang> <nama>
sudo shiplite space limit <ruang> --ram <MB> --disk <MB>   keduanya wajib; --no-limit menghapus batasnya
sudo shiplite space freeze | unfreeze <ruang>
sudo shiplite space move <nama app> <ruang>
sudo shiplite space remove <ruang> [--without-backup]
sudo shiplite space domain allow | disallow <ruang> <domain>
```

`--space <ruang>` berlaku untuk `register`, `github-link`, `dns-*`, dan `backup-*`. Tanpa opsi itu, perintah yang menyebut
app memakai ruang app tersebut, dan yang lain memakai ruang utama; hanya `backup-run` (jadwal malam) yang mengerjakan semua
ruang. `shiplite list` mendapat kolom **RUANG** jika ada beberapa ruang.

- **Jatah** opsional. Cara kerjanya ada di bagian 3 (Jatah per ruang).
- **Membekukan** adalah rem darurat: semua yang berjalan di ruang itu langsung dihentikan, termasuk perintah dan deploy yang
  sedang berjalan. Yang harus selesai lebih dahulu hanya pekerjaan lain pada ruang yang sama (bekukan, cairkan, hapus) dan
  pemindahan app dari atau ke ruang itu; penghapusan ruang lain tidak ditunggu. Sesudah itu app-nya tidak menyala saat boot,
  situsnya menjawab 503, dan deploy, restart, perintah, serta pemulihan baru ditolak. Data tetap, dan backup malam tetap
  berjalan. Ruang utama tidak dapat dibekukan atau dihapus.
  - App yang sedang dikerjakan hal lain sudah berhenti, tetapi langkah terakhirnya menunggu paling lama 10 menit. Jika
    perintahnya melaporkan belum selesai, bekukan sekali lagi.
  - Backup yang sedang berjalan diselesaikan. Pemulihan yang sudah mulai mengganti data juga diselesaikan, tetapi app-nya
    tidak dijalankan.
  - Deploy yang terhenti dikembalikan ke versi sebelumnya; log deploy juga memuat penyebab aslinya. Perintah `release` yang
    terhenti dapat meninggalkan database app dalam keadaan setengah berubah.
  - App yang ruangnya tidak dapat ditentukan (`app.json` rusak) ikut berhenti jika berjalan di ruang itu. Log menyebut
    namanya; perbaiki, lalu mulai ulang sendiri, karena pencairan tidak menjalankannya.
- **Mencairkan** menjalankan lagi yang tadinya berjalan, dengan service dan worker dari versi yang aktif. Ditolak selama
  pemindahan app keluar dari ruang itu belum selesai; jalankan dahulu pemindahan itu sekali lagi.
- **Memindahkan app** membawa data, variabel, dan key deploy, lalu memulai ulang app itu satu kali. Backup lama tetap di
  penyimpanan lama; backup berikutnya memakai penyimpanan dan kunci ruang tujuan. Jika GitHub App ruang tujuan tidak dapat
  membuka repositorinya, hubungannya dilepas. Jika token Cloudflare ruang tujuan tidak melihat zone-nya, domainnya menjadi
  manual. Izin memakai agent (`agent-access`) dicabut; berikan lagi jika memang diperlukan. Akibatnya ditampilkan sebelum Anda menyetujui.
  - **Database** yang hanya dipakai app itu ikut pindah: isi, kata sandi, batas koneksi, pilihan cadangan, dan database
    sebelumnya tidak berubah. Pemindahan ditolak jika database itu juga dipakai app lain (namanya disebut), atau sedang
    dibuat, dihapus, dipulihkan, atau diganti. Jika nama tampilannya sudah dipakai di ruang tujuan, nama itu diberi angka,
    misalnya `toko_2`; nama database di servernya tetap. Ukurannya dihitung dalam jatah disk ruang tujuan.
  - **Cadangan database** yang lama tetap di penyimpanan ruang asal, di `databases/<id>/` (ruang utama) atau
    `spaces/<id ruang asal>/databases/<id>/`, dan tidak tampil di ruang mana pun. Cadangan itu tampil lagi jika app
    dipindahkan kembali. Cadangan pertama di ruang tujuan dibuat pada malam berikutnya, jika penyimpanannya sudah diatur.
  - Pemindahan yang terputus tidak menggandakan atau menghilangkan database. Jalankan pemindahan yang sama sekali lagi, juga
    sebelum memasang versi yang lebih lama.
  - App yang dilepas dari sebuah database tetapi masih menyimpan kata sandinya di variabel tetap dapat memakainya sesudah
    pindah. Selama itu database tersebut, juga yang masa simpannya habis, tidak dihapus dari ruang asal, dan menghapus database
    atau ruang asalnya ditolak. Nama app-nya hanya ada di log sistem: `journalctl -t shiplite`.
- **Menghapus ruang** membekukannya, membuat backup terakhir, lalu menghapus app beserta datanya, sambungan, dan log
  pekerjaannya. Berbeda dengan membekukan, penghapusan ditolak selama pekerjaan panel lain berjalan, kecuali perintah app dan
  pembekuan di ruang lain. Berkas backup di bucket, repositori, GitHub App, record DNS yang tidak dibuat Shiplite, dan akun
  panel tidak dihapus.
  - **Backup terakhir** harus memuat semua berkas di `shared/` dan variabel setiap app. Jika backup gagal atau ada yang tidak
    termasuk, tidak ada yang dihapus dan ruang itu tetap beku. Yang sering tidak termasuk: folder yang tidak disebut di
    `backup`, salinan `*.sebelum-restore-*` dari pemulihan, dan variabel jika backup `.env` dimatikan. Lengkapi `backup` atau
    hapus salinan itu, atau pakai `--without-backup`. Yang dibuat ulang sendiri tidak dihitung: `.frankenphp` dari app PHP
    sebelum 0.6.1, serta cache, sesi, dan log di `storage/` jika versi yang aktif memiliki berkas `artisan` (Laravel).
    Database SQLite di folder itu tetap dihitung sebagai data. App tanpa versi aktif tidak mendapat pengecualian.
  - **Variabel** tidak dapat diubah selama penghapusan berjalan, supaya backup terakhir tetap lengkap.
  - **Record DNS** yang tidak dapat dihapus, atau yang dibiarkan karena zone-nya mengarah ke server lain, disebut per app di
    log. Hapus sendiri di Cloudflare jika tidak dipakai server lain.
  - **Jika terputus,** jalankan sekali lagi. Pesannya di panel menyebut apakah penghapusan sudah dimulai.
  - **Secret `DEPLOY_*`** dapat tertinggal di repositori jika penghapusan dimatikan tepat setelah sebuah app terhapus. Kuncinya
    sudah tidak berlaku; hapus sendiri di GitHub.
- **Batas waktu dari panel:** menghapus ruang 3 jam, atau 12 jam jika ruang itu memiliki database; membekukan, mencairkan,
  dan memindahkan app 30 menit. Dari terminal tidak ada batas waktu.
- **Domain** yang sama dengan milik ruang lain, induknya, atau anaknya ditolak saat didaftarkan dan saat deploy: tanpa aturan
  ini, orang lain dapat memasang halaman palsu di subdomain Anda. Sesama subdomain (`toko.example.com` dan
  `blog.example.com`) tetap boleh. Pengelola dapat mengizinkan domain di atas atau di bawah domain ruang lain, di halaman
  ruangnya atau dengan `space domain allow`. Domain yang sama persis tidak dapat dipakai dua ruang. Akhiran umum seperti
  `co.id`, `web.id`, dan `co.uk` tidak dapat menjadi domain app, juga di server yang tidak dibagi. Daftarnya hanya memuat
  yang lazim.
- **Satu database hanya dapat tercatat sekali di server ini,** juga database di layanan lain (`db connect`). Jika penolakannya
  tidak terduga, pengelola server mencari catatan itu di ruang lain (`db list --space <ruang>`) dan mengeluarkannya
  dari daftar dengan `db remove <nama> --space <ruang>`; database di layanan lain itu sendiri tidak dihapus.
- **Mode DNS** disimpan per ruang, paling banyak 500 domain di setiap ruang. Jika beberapa ruang memilih mode untuk domain
  yang sama, yang berlaku adalah pilihan ruang yang melayaninya.
- **Galat `caddy validate`** di log app hanya memuat baris tentang situs app itu; selengkapnya di `journalctl -t shiplite`.

**Batasnya:** root melihat semua ruang; app dapat menghubungi port app lain di `127.0.0.1`; jatah disk diukur, bukan dikunci;
dan semua ruang memakai satu alamat IP. Selengkapnya di [Berbagi server](../docs/sharing.md).

`space freeze`, `unfreeze`, `move`, dan `remove` dari terminal juga tampil di daftar proses panel milik pengelola, dan menahan
pekerjaan lain seperti jika dijalankan dari panel. `freeze` hanya menahan pekerjaan lain pada ruang yang sama dan pemindahan
app dari atau ke ruang itu.

## Pengembangan

```bash
npm test     # node --test: manifest, render, deploy/rollback di folder sementara, CLI, backup
             # (enkripsi, retensi, snapshot SQLite sungguhan, restore, SigV4 dicocokkan dengan botocore),
             # validasi Caddyfile + situs statis yang benar-benar disajikan image caddy:2 (kalau Docker ada)
```

Tanpa dependency npm. Kode server di `lib/` (ESM + JSDoc), perintah di `bin/`, skrip setup di `setup/`.
