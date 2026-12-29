# Shiplite engine

Shiplite engine men-deploy banyak aplikasi ke **satu server kecil** tanpa Docker dan tanpa dasbor. Komponennya adalah
**Caddy** (HTTPS otomatis), **systemd**, dan satu berkas **`deploy.json`** di setiap repositori. Build selalu dijalankan di
GitHub Actions, sehingga RAM server hanya digunakan oleh aplikasi (Caddy menggunakan sekitar 15 MB).

Untuk menambahkan aplikasi, tulis `deploy.json`, daftarkan aplikasi satu kali di server, lalu jalankan `git push`. Anda tidak
perlu menulis konfigurasi vhost, unit systemd, atau sertifikat secara manual.

```
git push ──► GitHub Actions: build → tar.gz ──SSH (kunci khusus aplikasi)──► server: shiplite-deploy
                                                                                          │
   releases/<waktu>-<sha>  ◄── ekstrak, periksa deploy.json, hubungkan shared/ ───────────┘
   current ──► rilis baru → systemd app@<nama> dimulai ulang → health check
                          → /etc/caddy/sites/<nama>.caddy → caddy validate → reload
   gagal pada langkah mana pun → kembali ke rilis sebelumnya, job GitHub berstatus gagal
```

## Isi server

| Lokasi | Isi |
|---|---|
| `/srv/apps/<nama>/releases/` | 3 rilis terakhir (ditambah rilis sebelumnya untuk rollback) |
| `/srv/apps/<nama>/current` | symlink ke rilis aktif |
| `/srv/apps/<nama>/shared/.env` | variabel aplikasi (root, 600); dibaca oleh systemd dan **tidak pernah dikirim melalui GitHub** |
| `/srv/apps/<nama>/shared/<folder>` | data yang dipertahankan antardeployment (misalnya `data/` untuk SQLite), milik pengguna `app-<nama>` |
| `/srv/apps/<nama>/state.json` | versi aktif, versi sebelumnya, dan riwayat deployment (root, 600; dibaca oleh `shiplite list --json`) |
| `/etc/caddy/sites/<nama>.caddy` | vhost, dibuat otomatis dari `deploy.json` |
| `/run/caddy/admin.sock` | API admin Caddy, hanya untuk pengguna caddy (`systemctl reload caddy`); port 2019 tertutup |
| `/etc/systemd/system/app@.service` | templat layanan untuk semua aplikasi yang berjalan sebagai layanan (node, python, php, binary) |
| `/etc/systemd/system/app-worker@.service` | templat proses pendamping (`workers`) |
| `/etc/systemd/system/shiplite-tunnel.service` | cloudflared untuk akses panel melalui tunnel; hanya berjalan jika akses tersebut diaktifkan. Port loopback yang digunakannya (461 untuk situs Caddy, 462 untuk metrics) berada di bawah 1024, sehingga tidak dapat diambil oleh aplikasi |
| `/opt/runtimes/node/<versi>/` | Node untuk aplikasi; versi mayor berupa symlink ke versi lengkap. PHP dan Python dipasang dari apt (bagian 11) |
| `/usr/local/bin/shiplite`, `shiplite-deploy`, `shiplite-deploy-ssh`, `shiplite-agent`, `shiplite-job` | perintah platform (symlink ke `/usr/local/lib/shiplite/bin/`); `app` adalah alias `shiplite` |
| `/usr/local/lib/shiplite/` | Shiplite yang terpasang: `bin/`, `lib/`, `vendor/` (pustaka yang disalin, lihat [vendor/README.md](vendor/README.md)), `VERSION` dan `COMMIT` (`shiplite version`), serta bundel panel `panel/` |
| `/var/lib/shiplite/src/<versi>/` | paket rilis yang dibuka oleh installer (sumber `install.sh`) |
| `/etc/shiplite/setup.json` | runtime yang dipilih pemilik (root, 600), dikelola oleh `shiplite runtime` |
| `/etc/shiplite/bootstrap.conf` | pilihan bootstrap terakhir (root, 600), menjadi nilai bawaan jika bootstrap diulang |
| `/var/log/shiplite/setup.log` | log lengkap bootstrap dan pemasangan (root, 600) |
| `/etc/shiplite/dns.json` | token API Cloudflare dan alamat IP server ini (root, 600), dari `shiplite dns-setup` |
| `/etc/shiplite/dns-modes.json` | mode DNS setiap domain, `auto` atau `manual` (root, 600), dari `shiplite dns-manual` dan `dns-auto` |
| `/etc/shiplite/dns-mode-spaces.json` | hanya ada jika server memiliki beberapa ruang: ruang pemilik mode DNS sebuah domain. Tanpa catatan berarti ruang utama, `null` berarti tidak ada pemiliknya, dan `waiting` memuat pilihan ruang lain untuk domain yang sama (root, 600) |
| `/etc/shiplite/backup.json` | penyimpanan cadangan dan kredensialnya (root, 600), dari `shiplite backup-setup` |
| `/etc/shiplite/backup-kept.json` | hanya ada setelah penyimpanan diputuskan dari panel: kunci publik, penyertaan `.env`, retensi, endpoint, dan region, tanpa kredensial (root, 600) |
| `/etc/shiplite/databases.json` | daftar database ruang utama beserta alamat dan kata sandinya (root, 600); jika berkas ini belum ada, belum ada database |
| `/etc/shiplite/github.json` | GitHub App milik pengguna beserta kuncinya (root, 600), dari panel |
| `/var/lib/shiplite/github-pending.json` | hash `state` yang menunggu pengguna kembali dari GitHub, paling lama satu jam (root, 600) |
| `/etc/shiplite/spaces.json` | daftar ruang: nama, jatah, izin domain, dan status pembekuan (root, 600); jika berkas ini belum ada, hanya ada ruang utama |
| `/etc/shiplite/spaces/<id ruang>/` | sambungan satu ruang: `github.json`, `dns.json`, `backup.json`, `databases.json` (root, 700); ruang utama menggunakan berkas di atas |
| `/var/lib/shiplite/spaces/<id ruang>/` | catatan satu ruang, misalnya hasil pencadangan terakhirnya (root, 700) |
| `/etc/systemd/system/shiplite-<id ruang>.slice` | batas RAM, CPU, dan proses satu ruang (bagian 12) |

## 1. Server baru (satu kali, sebagai root)

Jalankan perintah berikut di Ubuntu 24.04 x86_64 yang baru dipasang ulang:

```bash
curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.9.0-rc.2/shiplite-install.sh \
  | sudo bash -s -- --version v0.9.0-rc.2
```

Nomor versi dicantumkan di dua tempat, yaitu pada perintah di atas dan pada perintah lain di dokumen ini, karena alamat
`latest` di GitHub hanya menunjuk ke rilis penuh, bukan rilis uji (`-rc.N`), dan rilis penuh terakhir jauh lebih lama.

Jika dijalankan tanpa perintah, installer memilih secara otomatis: `bootstrap` pada server baru (atau untuk melanjutkan
bootstrap yang terputus), dan `install` (pembaruan) jika Shiplite sudah terpasang.

- **Melalui `sudo`:** pengguna yang menjalankannya menjadi pengguna harian. Pengguna tersebut harus sudah memiliki kata sandi
  atau kunci SSH.
- **Langsung sebagai root:** gunakan `--user <nama>` untuk membuat pengguna harian dan menonaktifkan login root.
- **Dengan perintah eksplisit:** cara ini tetap dapat digunakan, yaitu
  `sudo bash shiplite-install.sh bootstrap --user <nama-user>`.

Pada akhir bootstrap, panel sudah terpasang di alamat tunnel `https://<acak>.trycloudflare.com`. Installer mencetak alamat
tersebut beserta kode setup admin pertama dan akses cadangan melalui SSH (`sudo shiplite panel-setup-code`). Alamat tunnel
dapat berubah. Untuk melihat alamat terbaru, jalankan `sudo shiplite panel-url`. Jika tunnel tidak dapat digunakan, akses
melalui alamat IP (`https://<ip-server>`) dibuka sebagai gantinya.

Installer mengunduh paket rilis (`shiplite.tar.gz`) dan `SHA256SUMS` dari rilis yang sama, lalu berhenti jika checksum tidak
cocok. Setelah itu, installer membuka paket ke `/var/lib/shiplite/src/<versi>/` dan menjalankan `bootstrap.sh` dari folder
tersebut. Opsi setelah `bootstrap` diteruskan tanpa perubahan. Untuk memasang rilis tertentu, gunakan `--version v0.1.0`. Untuk
paket yang sudah diunduh, gunakan `--file shiplite.tar.gz` (dengan `SHA256SUMS` di folder yang sama). Server tidak memerlukan
git dan tidak pernah menjalankan build.

Jika dijalankan dari terminal, `bootstrap.sh` menampilkan menu (tombol panah, spasi, dan enter) untuk **bahasa**, **swap**, dan
**pengamanan**, lalu menampilkan ringkasan dan `Lanjut? [Y/n]`. Hanya pilihan yang belum diberikan melalui opsi yang
ditanyakan:

```
  Shiplite 0.1.0
  Setup server baru · Ubuntu 24.04 · 1 CPU · 1 GB RAM

  Bahasa untuk aplikasi            ↑↓ pindah · spasi pilih · enter lanjut
  › [ ] Node     24
    [x] PHP      8.6
    [ ] Python   3.12
    [ ] Go       tanpa runtime
  ...
  ── Ringkasan ─────────────────────────────────
    Bahasa      PHP 8.6
    Swap        1G
    SSH         kunci SSH saja · root tidak dapat login · kunci disalin ke admin
    Keamanan    ufw · fail2ban · update otomatis
    Zona waktu  Asia/Jakarta

  Lanjut? [Y/n]

  ✓ Update sistem                      42s
  ✓ Pengguna admin (sudo, kunci SSH)     1s
  ⠹ Memasang PHP 8.6…
```

Keluaran apt dan installer dicatat di `/var/log/shiplite/setup.log`, bukan ditampilkan di layar. Jika sebuah langkah gagal,
20 baris terakhir log dan path berkasnya ditampilkan.

Tanpa terminal (stdin bukan TTY, misalnya cloud-init) atau dengan `--yes`, **tidak ada pertanyaan yang diajukan**. Nilai bawaan
digunakan dan ringkasan tetap dicetak. Di terminal, pengguna yang belum memiliki kata sandi tetap diminta membuatnya.
`NO_COLOR` hanya mengubah tampilan menjadi teks biasa tanpa warna, animasi, dan menu pilihan. Di terminal, pertanyaan "Lanjut?"
tetap diajukan.

| Opsi | Nilai | Bawaan | Keterangan |
|---|---|---|---|
| `--user` | nama pengguna | pengguna yang menjalankan `sudo` | pengguna harian (sudo). `root` ditolak. Jika dijalankan langsung sebagai root tanpa opsi ini, pengguna harian tidak dibuat dan login root tidak diubah |
| `--runtime` | `bahasa:versi,...` atau `none` | `node:24,python:3.12` | misalnya `node:24,php:8.6`. Go ditulis `go` (tidak memasang apa pun, hanya dicatat) |
| `--swap` | `2G`, `512M`, atau `none` | disarankan berdasarkan RAM | RAM ≤ 1 GB → 1G; lebih dari itu → akar kuadrat RAM dalam GB, dibulatkan (2 GB → 1G, 4 GB → 2G). Dilewati jika server sudah memiliki swap |
| `--ssh-password` | `yes` / `no` | `yes` | `no` berarti login SSH hanya dapat dilakukan dengan kunci (dianjurkan untuk produksi) |
| `--firewall` | `yes` / `no` | `yes` | ufw: SSH, 80, 443 |
| `--fail2ban` | `yes` / `no` | `yes` | |
| `--auto-updates` | `yes` / `no` | `yes` | pembaruan keamanan otomatis |
| `--timezone` | nama zona atau `keep` | `Asia/Jakarta` | `keep` berarti zona waktu tidak diubah |
| `--yes` | | | tanpa pertanyaan; opsi yang tidak diberikan menggunakan nilai bawaan |

Bagian yang tidak dipilih tidak diubah, dan komponen yang sudah ada tidak dihapus. Contoh pemasangan otomatis:

```bash
sudo bash shiplite-install.sh bootstrap --user admin --runtime node:24,php:8.6 \
  --swap none --ssh-password no --yes
```

Langkah berikut selalu dilakukan, apa pun pilihan Anda:
- pembaruan sistem, pembuatan pengguna sudo, dan SSH tanpa login root;
- pembatasan log hingga 200 MB;
- `install.sh`: Caddy dari repositori resmi, **Node 24 dari NodeSource untuk platform itu sendiri** (platform ditulis dalam
  Node; terpisah dari runtime aplikasi), pengguna `deploy`, dan perintah `shiplite` (alias `app`).

**Keamanan bootstrap:**
- `--user root` ditolak. Pengguna yang sudah ada sebagai akun sistem (UID < 1000, atau shell `nologin`/`false`) juga ditolak
  sebelum ada perubahan apa pun.
- Kunci SSH dari `root` dan `ubuntu` disalin ke pengguna **hanya jika pengguna tersebut belum memiliki kunci yang dapat
  digunakan**. Kunci yang telah dicabut pemilik tidak dikembalikan saat bootstrap diulang. Kunci dengan `command=` (bawaan
  cloud-init) tidak pernah disalin.
- `--ssh-password no` memerlukan kunci (kunci dengan `command=` tidak dihitung). Tanpa kunci, bootstrap berhenti pada
  **pemeriksaan awal**, sebelum mengubah sistem, pengguna, SSH, atau pengamanan, agar Anda tidak kehilangan akses ke server.
  Konfigurasi SSH diperiksa terlebih dahulu dengan `sshd -t`. Jika pemeriksaan gagal, konfigurasi dikembalikan dan SSH tidak
  dimulai ulang.
- ufw membuka **setiap port yang benar-benar didengarkan oleh sshd** (bukan hanya 22) sebelum diaktifkan.
- Swap hanya dibuat jika belum ada. Swap yang tidak dibuat oleh Shiplite tidak diubah atau dihapus.
- Kata sandi sudo hanya diminta melalui terminal (tidak ada opsi kata sandi pada baris perintah). Jika tidak ada terminal dan
  pengguna belum memiliki kata sandi, bootstrap berhenti pada pemeriksaan awal yang sama.
- Hanya ada satu perubahan sebelum pemeriksaan awal: jika pengguna sudah ada dan belum memiliki kunci yang dapat digunakan,
  kunci dari `root`/`ubuntu` disalin ke pengguna tersebut (agar jumlah kunci dihitung dengan benar).

**Sebelum menutup sesi root:** uji `ssh <nama-user>@<ip>`, lalu `sudo -v`, dari terminal lain.

### Server produksi tanpa bootstrap

Pada server yang sudah memiliki pengguna, firewall, dan aturannya sendiri, cukup pasang platformnya:

```bash
curl -fsSLO https://github.com/dodi345/shiplite/releases/download/v0.9.0-rc.2/shiplite-install.sh
sudo bash shiplite-install.sh --version v0.9.0-rc.2 install --runtime node:24,php:8.6
```

- `--runtime` hanya **menambahkan** runtime dan tidak pernah menghapusnya. Tanpa `--runtime`, runtime yang dipasang sesuai
  dengan isi `setup.json` (server lama tanpa `setup.json` dianggap menggunakan `node:24,python:3.12`).
- `install.sh` tidak mengajukan pertanyaan apa pun.
- **Memerlukan server khusus:** platform mengelola Caddy, port 80/443, dan `/etc/caddy/Caddyfile`. Jika ada program selain
  caddy (nginx, Apache) di :80/:443, `install.sh` berhenti dengan pesan yang jelas dan tidak mengubah apa pun. Penggunaan
  bersama web server lain tidak didukung.

Hubungkan Cloudflare satu kali. Langkah ini opsional. Tanpa Cloudflare, Anda membuat catatan DNS secara manual (lihat
**Domain manual** di bagian 10):

1. Atur SSL/TLS ke **Full (strict)**.
2. Buat token API Cloudflare, lalu jalankan `sudo shiplite dns-setup` (bagian 10). Setelah itu, catatan DNS untuk setiap domain
   di `deploy.json` dibuat otomatis saat deployment, dan tidak ada catatan yang perlu diisi secara manual.

## 2. Menambahkan aplikasi

Jika GitHub terhubung di panel (**Sambungan › GitHub**), langkah a sampai d dikerjakan oleh panel melalui **Aplikasi › Tambah
aplikasi**. Berikut cara manualnya melalui terminal.

**a. Tambahkan `deploy.json` di repositori aplikasi.** Contohnya tersedia di `templates/deploy.node.json`,
`templates/deploy.python.json`, `templates/deploy.php.json`, `templates/deploy.binary.json` (Go),
`templates/deploy.rust.json`, `templates/deploy.bun.json`, dan `templates/deploy.static.json`.

**b. Tambahkan workflow di repositori aplikasi.** Salin `templates/caller-workflow.yml` ke
`.github/workflows/deploy.yml`, atau tambahkan job di dalamnya ke workflow CI yang sudah ada dengan
`needs: <job-test>`. Ganti `{branch}` di templat dengan branch utama repositori (misalnya `main`).

Templat tersebut memanggil workflow bersama pada tag `v0`, yang hanya dipindahkan saat rilis penuh. Repositori lama yang
memanggil `@main` tetap berfungsi.

**c. Daftarkan aplikasi di server:**

```bash
sudo shiplite runtime add php 8.6  # jika bahasa atau versi untuk aplikasi belum terpasang (bagian 11)
sudo shiplite register <nama>      # mencetak DEPLOY_HOST, DEPLOY_HOST_KEY, DEPLOY_SSH_KEY (hanya satu kali)
sudo shiplite env <nama>           # mengisi .env di editor (nano)
```

**d. Isi tiga secret di GitHub** dengan nilai yang dicetak pada langkah sebelumnya: buka repositori → Settings → Secrets and
variables → Actions. Jika SSH di server tidak menggunakan port 22, isi juga `DEPLOY_PORT`.

**e. Push ke branch utama.** Jika Cloudflare terhubung, catatan DNS untuk domain di `deploy.json` dibuat otomatis saat
deployment (bagian 10). Jika tidak, buat catatan `A` ke alamat IP server secara manual.

Jika Anda menggunakan **domain baru** (bukan `*.example.com`) melalui Cloudflare:

1. Tambahkan domain tersebut di Cloudflare (ganti nameserver di registrar).
2. Atur **SSL/TLS = Full (strict)**. Deployment ditolak jika pengaturannya masih "Flexible" atau "Off" (redirect loop).
3. Jika token DNS dibatasi per zona, tambahkan zona baru tersebut ke token. Token *All zones* tidak perlu diubah.
4. Tulis domain tersebut di `deploy.json`, lalu push. Catatan `origin.<domain>` dan CNAME untuk domain tersebut dibuat otomatis.
   Selama nameserver belum aktif, deployment menampilkan peringatan dan Caddy terus mencoba menerbitkan sertifikat.

## 3. `deploy.json`

| Field | Tipe | Wajib | Isi |
|---|---|---|---|
| `name` | semua | ✓ | sama dengan nama pada `sudo shiplite register <nama>` (huruf kecil, angka, `-`) |
| `type` | semua | ✓ | `"node"`, `"python"`, `"php"`, `"binary"` (layanan), atau `"static"` (berkas statis) |
| `domains` | semua | ✓ | daftar domain; sertifikat HTTPS dibuat otomatis |
| `redirect_www` | semua | | `true` berarti `www.x` dialihkan ke `x` (keduanya harus ada di `domains`) |
| `node` | semua | node: ✓ | versi mayor Node untuk build di GitHub dan untuk menjalankan aplikasi node (`/opt/runtimes/node/<mayor>/bin/node`), misalnya `"24"`. Harus terpasang (`shiplite runtime`, bagian 11) |
| `python` | python | ✓ | versi Python yang **sama dengan versi di server**, misalnya `"3.12"`. Digunakan untuk build di GitHub dan untuk menjalankan aplikasi (`/usr/bin/python3.12`) |
| `php` | php | ✓ | versi PHP: `"8.3"`, `"8.4"`, `"8.5"`, atau `"8.6"`. Digunakan untuk `composer install` di GitHub dan untuk menjalankan aplikasi. Harus terpasang (bagian 11) |
| `go` | binary | | versi Go, hanya untuk build di GitHub (`setup-go`), misalnya `"1.27"`. Tidak ada runtime di server |
| `rust` | binary | | versi Rust, hanya untuk build di GitHub (`rustup`), misalnya `"1.100"` |
| `bun` | binary | | versi Bun, hanya untuk build di GitHub, misalnya `"1.5"`. Paling banyak satu dari `go`, `rust`, `bun` |
| `build` | semua | | perintah build di GitHub, misalnya `"npm ci && npm run build && npm prune --omit=dev"` |
| `build_env` | semua | | variabel untuk `build`, misalnya `{"VITE_API_URL": "https://api.toko.com"}`. Nilainya dapat dibaca di repositori dan di halaman, sehingga nama yang tampak seperti rahasia ditolak, misalnya yang memuat `SECRET`, `PASSWORD`, `TOKEN`, atau `PRIVATE`, dan `DATABASE_URL` |
| `directory` | semua | | folder aplikasi di repositori, misalnya `"apps/web"`. `build` dijalankan di folder tersebut, dan `package` relatif terhadapnya. Hanya dibaca di GitHub |
| `package` | semua | ✓ | path hasil build yang dikirim ke server (`deploy.json` selalu disertakan) |
| `port` | layanan | ✓ | port aplikasi di `127.0.0.1` (unik di setiap server, 1024–65535) |
| `start` | layanan | ✓ (php: lihat `root`) | node: `["node", "<file>", ...]`; python: `["python", "-m", "<modul>", ...]` atau `["python", "<file>.py", ...]`; php dalam mode start: `["php", "<file>", ...]`; binary: `["./<program>", ...]`. Relatif terhadap folder rilis |
| `root` | php | tepat satu dari `root`/`start` | folder publik, yaitu folder yang berisi `index.php`: misalnya `"public"`, atau `"."` untuk folder utama (mode root) |
| `path_param` | php | | hanya dengan `root`: nama parameter yang berisi alamat yang dikunjungi, misalnya `"url"` (lihat **Aplikasi PHP**) |
| `php_ini` | php | | **folder** di dalam paket yang berisi `*.ini` tambahan, misalnya `"config/php"` |
| `paths` | layanan | | bagian domain yang dijawab oleh aplikasi ini, misalnya `["/api"]`; bagian lainnya dijawab oleh aplikasi lain dengan domain yang sama (lihat **Domain bersama**) |
| `workers` | layanan | | proses pendamping (antrean, jadwal), paling banyak 5: `{ "queue": { "start": [...], "memory": "128M" } }` |
| `release` | layanan | | perintah yang dijalankan satu kali pada setiap deployment sebelum versi baru aktif, misalnya migrasi (batas 10 menit) |
| `health` | layanan | | path health check (bawaan `/`); harus menjawab 2xx/3xx dalam 60 detik |
| `shared` | layanan | | folder data yang dipertahankan antardeployment, misalnya `["data"]` atau `["public/uploads"]` (lihat **Folder data**) |
| `memory` | layanan | | batas RAM systemd, bawaan `"300M"` |
| `required_env` | layanan | | variabel `.env` yang wajib diisi; jika kosong, deployment ditolak sebelum aplikasi dimulai ulang |
| `backup` | layanan | | berkas atau folder di dalam `shared` yang disertakan dalam cadangan di luar server, misalnya `["data/app.db"]`. Snapshot berkas SQLite, termasuk yang berada di dalam folder tersebut, dibuat dengan aman meskipun aplikasi sedang menulis |
| `root` | static | | folder yang berisi `index.html` (bawaan `.`) |
| `spa` | static | | `true` berarti path yang tidak dikenal dijawab dengan `index.html` |
| `clean_urls` | static | | `true` berarti `/card` menyajikan `card.html` (atau `card/index.html`) |
| `not_found` | static | | halaman 404 relatif terhadap `root`: `"404.html"`, atau per awalan `{"/id/": "id/404.html", "/": "404.html"}`. Status tetap 404 |
| `headers` | static | | header untuk semua respons, misalnya CSP dan header keamanan |
| `file_headers` | static | | header untuk path tertentu, misalnya `{"/kartu.vcf": {"Content-Type": "text/vcard; charset=utf-8"}}` |
| `immutable` | static | | pola path yang disimpan di cache selama setahun, misalnya `["/_astro/*"]`. Path lainnya selalu menggunakan `Cache-Control: no-cache` (diperiksa ulang, 304 jika sama), agar pengunjung langsung mendapatkan versi baru |
| `redirects` | static | | daftar `{ "from": "/cv.pdf", "to": "/cv-en.pdf", "status": 301 }`, dievaluasi secara berurutan. Syarat opsional: `"when": { "cookie": "lang=id" }` atau `"when": { "header": "Accept-Language", "prefix": "id" }` |

Semua nilai divalidasi secara ketat (tanpa tanda kutip, kurung kurawal, atau baris baru), sehingga `deploy.json` tidak dapat
menyisipkan konfigurasi Caddy lain. `Cache-Control` diatur oleh platform melalui `immutable`.

**Beberapa aplikasi dalam satu repositori.** Setiap aplikasi memiliki berkas deployment `.shiplite/<nama>.json` dengan field
yang sama, workflow `.github/workflows/deploy-<nama>.yml` yang memanggil `deploy.yml` dengan `app: <nama>`, dan secret
`DEPLOY_SSH_KEY_<NAMA>` (huruf besar, `-` menjadi `_`). `DEPLOY_HOST`, `DEPLOY_HOST_KEY`, dan `DEPLOY_PORT` digunakan bersama.
`paths` di workflow menentukan folder yang perubahannya memicu deployment aplikasi tersebut. Aplikasi di `deploy.json` boleh
ada bersamanya.

**Domain bersama.** Beberapa aplikasi boleh mencantumkan domain yang sama jika paling banyak satu di antaranya tanpa `paths`,
dan tidak ada awalan yang sama atau bertumpuk. `/api` mencakup `/api` dan `/api/…`, tetapi tidak mencakup `/apiary`. Awalan
tidak dihapus sebelum permintaan diteruskan ke aplikasi. Domain hanya boleh digunakan bersama di dalam satu ruang, dan hanya
oleh aplikasi dari repositori GitHub yang sama. Aplikasi lain perlu diizinkan satu kali:
`sudo shiplite domain-share <nama> <domain>`. Alamat yang tidak dimiliki aplikasi mana pun dijawab 404.

Aplikasi yang berjalan sebagai layanan (node, python, php, binary) menggunakan folder rilis sebagai `WorkingDirectory`,
berjalan sebagai pengguna `app-<nama>`, dan menerima variabel dari `shared/.env`. Aplikasi hanya dapat menulis ke `shared/`
(dan `/tmp` pribadinya), dan harus mendengarkan di `127.0.0.1:<port>`. Permintaan dari publik dilayani oleh Caddy. Saat server
dinyalakan, aplikasi dan worker menunggu hingga PostgreSQL, MySQL, MariaDB, atau Redis yang terpasang di server yang sama dari
paket Ubuntu aktif terlebih dahulu.

**Isolasi antaraplikasi.** Di dalam layanan, worker, `release`, dan perintah yang dijalankan satu kali, `/srv/apps` hanya berisi
folder aplikasi itu sendiri, dan proses milik pengguna lain tidak terlihat. Aplikasi yang membaca folder aplikasi lain
mendapatkan galat "tidak ada" (`ENOENT`). Aturan ini berlaku bagi aplikasi dan worker yang sudah berjalan saat keduanya dimulai
ulang.

Isolasi berbasis *mount namespace* saja tidak cukup. Aplikasi dapat membuka `/proc/<pid>/root` milik prosesnya yang lain
(worker, `release`, `exec`) dan membacanya setelah proses tersebut selesai, saat kernel melepas *mount*-nya satu per satu.
Karena itu, isinya juga dilindungi dengan izin berkas:

- Folder `releases/` milik aplikasi bertipe **layanan** menjadi `root:app-<nama>` tanpa hak bagi pengguna lain, sehingga kode
  aplikasi lain tidak dapat dibaca meskipun tampilan sistem berkas host dapat dijangkau.
- Folder **situs statis** tetap dapat dibaca (isinya memang publik dan disajikan oleh Caddy).
- Jika aplikasi berubah dari layanan menjadi situs statis, kode layanan di rilis lama yang masih disimpan untuk rollback juga
  dapat dibaca oleh aplikasi lain, sampai rilis tersebut terhapus oleh deployment berikutnya.

Selain itu, pengguna aplikasi tidak boleh memiliki `systemd --user`. `user@<uid>.service` di-*mask*, sehingga logind menolak
menjalankannya meskipun aplikasi mengaktifkan *linger* melalui bus sistem. Dengan demikian, aplikasi tidak dapat menjalankan
proses di luar isolasinya.

Aplikasi **masih** dapat melakukan hal berikut:

- menghubungi port aplikasi lain di `127.0.0.1` (sehingga setiap aplikasi tetap harus memeriksa penggunanya sendiri);
- membaca nama, domain, dan port semua aplikasi dari berkas sistem (`/etc/caddy/sites`, `/etc/systemd/system`);
- melalui `/proc/<pid>/root` milik prosesnya yang sudah selesai, membaca `app.json` aplikasi lain (nama, repositori GitHub, dan
  ruangnya; tanpa rahasia) serta isi situs statis, tetapi bukan kode layanan, data, atau variabelnya.

Proses yang membuka data aplikasi untuk pencadangan, pemulihan, dan deployment berjalan sebagai pengguna aplikasi tersebut
dengan tampilan sistem berkas yang lebih sempit: root menyiapkan *mount namespace* dengan root sistem berkas tersendiri
(`unshare`, `pivot_root`), lalu melepas haknya (`setpriv`). Di dalamnya hanya terdapat program sistem, `/etc`, folder aplikasi
tersebut, dan folder kerja pencadangannya. Jika tampilan tersebut tidak dapat disiapkan, misalnya di kontainer tanpa hak
*mount*, pekerjaannya gagal dan tidak ada berkas yang dibuka (`sudo shiplite check` melaporkannya).

**Jatah per ruang.** Layanan, worker, `release`, dan perintah yang dijalankan satu kali milik satu ruang berada dalam satu
*slice* systemd, yaitu `shiplite-<id ruang>.slice`.

- **CPU dan proses:** bobot CPU setiap ruang sama, dan satu ruang paling banyak memiliki 512 proses dan *thread* (ruang utama
  tanpa jatah tidak dibatasi selama belum ada ruang lain).
- **RAM dan swap:** jatah hanya ada jika diatur. Jika jatah habis, sistem menghentikan satu aplikasi di ruang tersebut, lalu
  memulainya ulang. Perubahan angka jatah langsung berlaku, tetapi aplikasi masuk ke *slice* hanya setelah dimulai
  ulang. Panel berada di luar semua *slice* tersebut.
- **Disk:** pemakaian disk hanya diukur, yaitu setiap malam, sebelum dan setelah deployment dan pemulihan, serta setelah
  aplikasi dihapus. Jika database buatan Shiplite diimpor, disalin, dipulihkan, atau dihapus, ruangnya juga diukur kembali
  apabila ruang tersebut memiliki jatah atau pernah diukur. Pengukuran setelah deployment dan perubahan database berjalan di
  latar belakang, sehingga GitHub Actions tidak menunggunya.
- **Jika pemakaian disk mencapai 100% dari jatah:** deployment, pemulihan, impor, aplikasi baru, dan database baru ditolak.
  Mulai ulang, rollback, penghapusan, dan perubahan variabel tetap dapat dilakukan.
- **Yang dihitung dalam jatah disk:** folder aplikasi di `/srv/apps` dan database buatan Shiplite di ruang tersebut, termasuk
  database sebelumnya yang masih disimpan. Jika layanan database tidak menjawab, ukuran terakhir yang diketahui digunakan.
  `/tmp` dan `/var/tmp` milik setiap aplikasi serta database di layanan lain tidak dihitung.
- **Batas jatah:** paling kecil 128 MB RAM dan 100 MB disk, dan paling besar sama dengan kapasitas server.

`sudo shiplite space sync` menulis ulang semua *slice* tanpa memulai ulang aplikasi. Hal yang sama dilakukan setiap malam.

**`PORT`.** Aplikasi bertipe layanan menerima variabel `PORT` dengan nilai `port` di `deploy.json`, juga pada perintah `release`
dan `shiplite exec`, sehingga aplikasi yang membaca `PORT` tidak memerlukan `.env`. Alamatnya tetap harus `127.0.0.1` (misalnya
Bun: `hostname: "127.0.0.1"`). Worker dan situs statis tidak menerima `PORT`. Nilai `PORT` di `shared/.env` diutamakan daripada
nilai dari `deploy.json`, termasuk `PORT=` yang kosong. Jika health check kemudian gagal, pesannya menyebutkan hal tersebut.
Aplikasi yang sudah berjalan sejak sebelum 0.5 menerima `PORT` pada deployment berikutnya, sedangkan `shiplite exec`
menerimanya langsung setelah pembaruan.

**Folder data (`shared`).** Kode aplikasi di server hanya dapat dibaca. Semua yang ditulis aplikasi saat berjalan, seperti
unggahan dan berkas SQLite, harus berada di folder `shared`.

- Paling banyak 10 folder, masing-masing paling dalam tiga tingkat: `"data"`, `"public/uploads"`. Nama folder tidak boleh
  mengandung titik, dan satu folder tidak boleh memuat folder lain dalam daftar yang sama.
- Folder tersebut juga boleh ada di `package`, asalkan kosong. Subfolder dan berkas penanda kecil seperti `.gitkeep`,
  `.gitignore`, `.htaccess`, atau `index.html` boleh ada di dalamnya, dan subfoldernya juga dibuat di server. Jika ada berkas
  lain, deployment ditolak dan pesannya menyebutkan berkas tersebut.
- Folder baru di dalam folder `shared` milik versi yang sedang aktif ditolak, misalnya jika `data` diganti menjadi
  `data/uploads`. Tetap gunakan folder luarnya.

**Aplikasi Python.** Server tidak menjalankan pip atau venv. Dependensi dipasang saat build di GitHub ke folder `vendor/` di
dalam paket, dengan versi Python yang sama dengan versi di server:

```json
"build": "python -m pip install --no-cache-dir --target vendor \".[server]\"",
"package": ["vendor"],
"start": ["python", "-m", "gunicorn", "--workers", "2", "--bind", "127.0.0.1:4700", "contoh.wsgi:app"]
```

- Proyek dengan `pyproject.toml` ikut dipasang ke `vendor/` (seperti contoh di atas). Tanpa `pyproject.toml`, gunakan
  `pip install --target vendor -r requirements.txt`, lalu tambahkan folder kode ke `package`.
- Layanan dijalankan dengan `/usr/bin/python<versi>` dan `PYTHONPATH=vendor`, ditambah `PYTHONUNBUFFERED=1`, tanpa berkas `.pyc`,
  dan dengan `MALLOC_ARENA_MAX=2` agar server dengan banyak thread tidak menahan RAM secara berlebihan. Nilai tersebut dapat
  diganti di `.env`. Folder rilis disertakan dalam `sys.path` melalui `-m`.
- Versi Python di server diperiksa sebelum aplikasi dimulai ulang. Jika versinya berbeda, deployment ditolak (wheel seperti
  Pillow/numpy hanya cocok untuk versi Python yang digunakan saat pemasangannya). Runner GitHub `ubuntu-24.04` x86_64 sama
  dengan server.
- Lakukan bind ke `127.0.0.1` dengan port yang sama dengan `port`. `sudo shiplite exec <nama> python -m ...` menggunakan Python
  dan `vendor/` yang sama.

**Platform tidak bergantung pada framework.** Platform hanya memperhatikan bahasa (runtime yang dipasang) dan cara menjalankan
aplikasi (`start`). Syaratnya hanya satu: aplikasi mendengarkan HTTP di `127.0.0.1:<port>` dan menjawab `health`. Framework
buatan sendiri berjalan dengan cara yang sama seperti Next.js, Laravel, atau Flask:

- Node/Python dengan `start` yang bebas ditentukan;
- PHP dengan front controller (mode `root`) atau server HTTP sendiri (mode `start`);
- bahasa yang menghasilkan satu berkas program (Go, Rust, Zig, Deno `compile`, Bun `--compile`) melalui tipe `binary`.

Bahasa di luar daftar tersebut (Ruby, Java, dan lain-lain) belum didukung.

**Aplikasi PHP.** Semua proyek PHP dapat digunakan, dengan atau tanpa framework. Setiap aplikasi memiliki PHP-FPM (program yang
menjalankan kode PHP) dan Caddy kecil tersendiri, sedangkan Caddy utama tetap mengelola domain dan sertifikat. Aplikasi yang
belum di-deploy lagi sejak 0.6.0 masih berjalan dengan FrankenPHP sampai deployment atau rollback berikutnya. Contoh untuk
Laravel:

```json
{
  "name": "toko", "type": "php", "php": "8.6", "domains": ["toko.example.com"],
  "build": "composer install --no-dev --optimize-autoloader",
  "package": ["app", "bootstrap", "config", "database", "public", "resources", "routes", "vendor", "artisan", "composer.json"],
  "root": "public", "port": 4800, "health": "/up", "shared": ["storage"], "memory": "256M"
}
```

- **`root` atau `start`, tepat satu.** Dengan `root`, berkas PHP di folder publik dijalankan, berkas lain dikirim tanpa
  perubahan, dan alamat lain dijawab oleh `index.php`. Dengan `start`, misalnya `["php", "server.php"]`, aplikasi merupakan
  server HTTP tersendiri (seperti ReactPHP).
- **`"root": "."`** membuat berkas di `package` dapat dibuka oleh pengunjung, kecuali jenis yang selalu dijawab 404 (dijelaskan
  di bawah). Akan lebih aman jika `index.php` berada di folder `public`.
- **`.htaccess` dan `.user.ini` tidak dibaca.** Secara bawaan, semua alamat sudah dikirim ke `index.php`. Pindahkan aturan lain,
  misalnya pengalihan atau kata sandi, ke kode aplikasi. Folder kode yang ditutup dengan `.htaccess` di hosting lama dapat
  dibuka oleh pengunjung di sini, sehingga pindahkan folder tersebut ke luar folder publik. Pengecualiannya hanya folder
  `shared`: jika `.htaccess` menolak semua orang di folder tersebut, folder itu tetap ditutup. Alamat yang salah satu bagiannya
  diawali titik dijawab 404, kecuali di bawah `/.well-known/`.
- **`path_param`** digunakan untuk aplikasi dengan aturan Apache `RewriteRule ^(.*)$ index.php?url=$1 [QSA]`. Isi
  `"path_param": "url"`, lalu `index.php` menerima alamatnya di `$_GET["url"]`. `REQUEST_URI` tidak berubah.
- **Pengaturan bawaan:** galat tidak ditampilkan kepada pengunjung, tetapi dicatat di log aplikasi. Ukuran unggahan paling besar
  20 MB per berkas dan 25 MB per permintaan. Ubah pengaturan ini melalui `php_ini`, yaitu **folder** di dalam paket. Semua
  `*.ini` di dalamnya dibaca setelah pengaturan bawaan.
- **Sesi** yang disimpan PHP di berkas hilang saat aplikasi dimulai ulang, termasuk pada setiap deployment. Agar pengunjung
  tetap login, simpan sesi di database, Redis, atau folder `shared`.
- **Jumlah permintaan bersamaan** mengikuti `memory`: 6 dengan `300M`, 20 dengan `1G`. Permintaan selebihnya menunggu giliran.
- **`mail()` gagal** karena server tidak memiliki program pengirim surel. Kirim surel melalui SMTP dengan pustaka seperti
  PHPMailer atau fitur bawaan framework.
- **Laravel:** `storage` dimasukkan ke `shared`, dan subfoldernya dibuat saat deployment. `bootstrap/cache` **tidak**
  dimasukkan, karena folder tersebut dibuat oleh `composer install` saat build dan disertakan dalam rilis. Di `build`, Anda
  boleh menggunakan `route:cache` dan `view:cache`. **Jangan** gunakan `config:cache`, karena variabelnya berada di server.
- **Ekstensi** yang selalu tersedia: bcmath, bz2, curl, gd, gmp, intl, mbstring, mysqli, pdo_mysql, pgsql, pdo_pgsql, sqlite3,
  pdo_sqlite, redis, igbinary, apcu, opcache, readline, soap, zip, serta dom, simplexml, xmlreader, xmlwriter, dan xsl.
  Ekstensi yang sudah menjadi bagian dari PHP, seperti exif, fileinfo, pcntl, sockets, dan sodium, juga tersedia. Ekstensi
  lain, misalnya imagick, ldap, memcached, mongodb, dan ionCube, tidak disediakan.
- Database tidak dibuat dari `deploy.json`. MySQL (MariaDB) dan PostgreSQL dibuat melalui halaman **Database** di panel atau
  `sudo shiplite db`; Redis tidak disediakan. WordPress dan aplikasi lain yang mengubah
  kodenya sendiri belum didukung.

Berkas yang dibuat Shiplite untuk aplikasi PHP berada di folder `.shiplite` di setiap rilis: `php-serve` (menjalankan PHP-FPM
dan Caddy), `php-fpm.conf`, `web.caddy`, dan `php.ini`. Dalam mode `start`, hanya ada `php.ini`. Isinya dibuat ulang dari
`deploy.json`, sehingga jangan diubah.

**Folder data yang dapat dibuka pengunjung (PHP).** Aturannya bergantung pada letak folder publik (`root`):

- **Proyek dengan folder publik tersendiri** (`public`, `web`, atau `webroot`): folder data di dalamnya dapat dibuka oleh
  pengunjung, kecuali jika namanya menunjukkan data pribadi, misalnya `backup` atau `private`.
- **Proyek yang folder publiknya adalah folder utama**, atau folder lain seperti `src` atau `htdocs`: folder data ditutup,
  kecuali jika namanya menunjukkan isi untuk pengunjung, misalnya `uploads` atau `foto`. Sebagai contoh, `data` dijawab 404.

Folder data yang ditautkan dari folder publik dinilai berdasarkan nama aslinya, bukan nama tautannya. Karena itu,
`public/storage` di Laravel, yang menunjuk ke `storage/app/public`, dapat dibuka.

Secara terperinci, kata-kata di seluruh jalur folder data diperiksa secara berurutan, misalnya `public/foto_siswa`:

1. **Ditutup** jika salah satu katanya adalah `private`, `protected`, `secret`, `rahasia`, `backup`, `session`, `database`,
   `db`, `log`, atau `storage`, termasuk dengan akhiran `s` seperti `backups`. Pengecualian: `storage` yang diikuti `public`.
2. **Dibuka** jika salah satu katanya adalah `public`, `web`, `webroot`, `static`, `img`, `file`, `files`, atau `berkas`, atau
   jika jalurnya memuat `upload`, `unggah`, `image`, `gambar`, `photo`, `foto`, `picture`, `avatar`, `thumb`, `galeri`,
   `gallery`, `banner`, `video`, `media`, `asset`, `attachment`, `lampiran`, atau `userfiles`.
3. **Ditutup** jika tidak ada yang cocok.

Folder data juga ditutup jika `.htaccess` di dalam paket menolak semua orang (`Require all denied` atau `Deny from all`), baik
di folder itu sendiri maupun di folder di atasnya, sampai folder publik. Berkas `.htaccess` yang terdekat menentukan hasilnya.
Jika di dalamnya ada bagian yang membuka sebagian berkas untuk semua orang, misalnya gambar, `.htaccess` tersebut tidak menutup
folder, dan nama folder yang menentukan.

Log deployment menyebutkan kedua daftar: `Folder data yang dapat dibuka pengunjung: … Ditutup untuk pengunjung: …`. Berkas di
folder yang ditutup dijawab 404. Aplikasi tetap dapat membacanya dan mengirimkannya sendiri setelah memeriksa penggunanya.

Symlink di dalam paket juga dibatasi. Folder publik yang menunjuk ke luar paket ditolak saat deployment, sedangkan rollback ke
versi seperti itu tetap berjalan dengan peringatan di log. Lebih dari 200 jalur ke folder data melalui symlink juga ditolak,
begitu pula symlink yang menuju ratusan ribu berkas.

**Berkas yang selalu dijawab 404 (PHP):**

- **Di seluruh folder publik:**
  - database SQLite (`.sqlite`, `.sqlite3`, `.db`, `.db3`, beserta berkas `-wal`, `-shm`, dan `-journal`) dan cadangan SQL
    (`.sql`), termasuk yang dikompresi;
  - kode PHP yang akan terkirim sebagai teks (`.inc`, `.phps`, `.phtml`);
  - salinan semua berkas tersebut (seperti `config.php.bak`, `config.php~`, `config.php.1`, atau `app.sqlite.old`);
  - `deploy.json`.

  Jika berkasnya tidak ada, alamat tersebut dijawab oleh aplikasi.
- **Di folder data**, termasuk yang dibuka: berkas PHP, yang tidak pernah dijalankan melalui alamatnya. Di folder data, alamat
  berkas PHP, database, dan cadangan SQL dijawab 404 meskipun berkasnya tidak ada.

Meskipun demikian, simpan database dan cadangannya di luar folder publik.

**Aplikasi binary.** Tipe ini digunakan untuk Go, Rust, Zig, atau program apa pun yang dibangun di GitHub
(`templates/deploy.binary.json`):

```json
"build": "CGO_ENABLED=0 go build -o api ./cmd/api",
"package": ["api"],
"start": ["./api", "--port", "4900"]
```

- `start[0]` adalah berkas program di dalam paket. Berkas tersebut harus ada, **dapat dieksekusi oleh semua pengguna**, dan tidak
  boleh menunjuk ke luar folder rilis. Rilis dimiliki oleh root, sehingga pengguna aplikasi hanya mendapatkan izin "lainnya":
  jalankan `chmod 755` di `build` (skrip `#!` juga harus dapat dibaca). Ketentuan yang sama berlaku untuk program `workers` dan
  `release`.
- Tidak ada runtime di server. Arsitektur runner GitHub `ubuntu-24.04` x86_64 sama dengan arsitektur server (hanya x86_64).
- `"go"`, `"rust"`, atau `"bun"` (opsional, paling banyak satu) menyiapkan alat tersebut untuk build di GitHub. Bahasa lainnya
  menggunakan alat bawaan runner atau langkah `build` tersendiri. Server tidak memerlukan satu pun dari alat tersebut.
- Rust: gunakan `templates/deploy.rust.json` dan sesuaikan nama program dengan `Cargo.toml`. `--locked` mengharuskan
  `Cargo.lock` disertakan di repositori. Berkas `rust-toolchain.toml` di repositori diutamakan daripada versi di `deploy.json`.
- Bun: gunakan `templates/deploy.bun.json` dengan `--target=bun-linux-x64-baseline`, karena prosesor VPS murah belum tentu
  memiliki AVX2. Satu program Bun berukuran sekitar 150 MB per rilis.
- `sudo shiplite exec api ./api ...` (atau path lain yang berisi `/`) menjalankan berkas di dalam rilis. Perintah biasa seperti
  `ls` tetap berasal dari sistem.

**pnpm dan Bun sebagai pengelola paket.** Jika repositori memiliki `pnpm-lock.yaml`, workflow menyiapkan pnpm (versi dari
`packageManager` di `package.json`, atau seri 10 jika tidak ditentukan). Jika repositori memiliki `bun.lock`, workflow
menyiapkan Bun (versi dari `bun`, atau 1.x jika tidak ditentukan). Hal ini berlaku untuk semua tipe, dan aplikasi Node tetap
dijalankan dengan Node. Keduanya ditempatkan di akhir `PATH` pada langkah build, sehingga versi yang dipasang oleh `build` tetap
diutamakan. Jika pemasangannya gagal padahal kebutuhannya hanya diperkirakan dari lockfile, workflow menampilkan peringatan dan
build tetap dijalankan.

**`workers` dan `release`.** Keduanya berlaku untuk semua tipe layanan. Contoh untuk Laravel:

```json
"release": ["php", "artisan", "migrate", "--force"],
"workers": {
  "queue":  { "start": ["php", "artisan", "queue:work", "--max-time=3600"], "memory": "128M" },
  "jadwal": { "start": ["php", "artisan", "schedule:work"] }
}
```

- **`workers`:** paling banyak 5 per aplikasi. Nama worker diawali huruf kecil, berisi huruf kecil, angka, atau `-`, dan paling
  panjang 21 karakter. Setiap worker merupakan unit systemd tersendiri (`app-worker@<app>:<nama>`) dengan pengguna, sandbox,
  `.env`, dan folder rilis yang sama dengan aplikasi, tanpa port dan di luar Caddy. Jadwal dijalankan sebagai worker yang terus
  berjalan (`schedule:work`, `node-cron`), bukan sebagai timer.
- **`release`:** dijalankan **satu kali pada setiap deployment** di folder rilis baru, sebagai pengguna aplikasi dengan variabel
  aplikasi, **sebelum** versi baru aktif (versi lama masih melayani permintaan). Batas waktunya 10 menit. Jika perintah gagal
  atau melewati batas waktu, deployment dibatalkan, rilis baru dihapus, serta aplikasi dan worker lama tetap berjalan.
  Keluarannya tersedia di log GitHub Actions.
- **Migrasi tidak ikut dibatalkan oleh rollback.** Perubahan database dari `release` harus tetap kompatibel dengan versi
  sebelumnya.
- **Urutan deployment:** paket → DNS (catatan baru ditunggu, bagian 10) → `release` → penggantian `current`, mulai ulang
  aplikasi, dan health check → mulai ulang worker (setiap worker harus tetap `active` selama 10 detik). Jika worker gagal,
  deployment gagal, lalu aplikasi **dan** worker kembali ke rilis sebelumnya. Worker yang dihapus dari `deploy.json` dihentikan
  saat deployment.
- `rollback`, `restart`, `status`, dan `remove` juga menangani worker. Untuk melihat log worker, jalankan
  `sudo shiplite logs <app> --worker <w>`. `sudo shiplite exec <app> php ...` menggunakan PHP CLI dengan versi yang sama dengan
  aplikasi.
- **PHP CLI** (`"php"` di `start`, worker, `release`, `exec`) adalah `/usr/bin/php<versi>`, misalnya `/usr/bin/php8.4`.
  `PHP_BINARY` berisi path yang sama, karena Laravel dan Symfony menjalankan proses anak melalui `PHP_BINARY`.
- **Baris cron yang Anda buat sendiri** dan menggunakan `/opt/runtimes/php/<versi>/php` (path hingga 0.6.0) tidak lagi berfungsi
  setelah FrankenPHP dihapus. Ganti dengan `/usr/bin/php<versi>`, atau sebaiknya jadikan `workers`, karena worker menggunakan
  pengguna, variabel, dan versi aplikasi tersebut.
- Berkas utama pada `start`, `workers.<n>`, dan `release` diperiksa keberadaannya di dalam paket sebelum proses apa pun
  dijalankan.

## 4. Perintah `shiplite` (di server; `app` tetap berfungsi sebagai alias)

```
sudo shiplite list [--json]          semua aplikasi: status, port, versi, repositori, domain (--json untuk panel
                                     pemantauan)
sudo shiplite status <nama>          detail, health check, dan riwayat deployment
sudo shiplite explain <nama>         mengapa deployment terakhir gagal, di GitHub atau di server: penyebab, langkah
                                     perbaikan, dan bukti dari log. Jika penyebabnya tidak tercatat, yang ditampilkan
                                     adalah pesan dari riwayat. Hanya membaca yang sudah tercatat; kode keluar 0
                                     jika tidak ada masalah, 1 jika ada
sudo shiplite logs <nama> [-f]       log aplikasi
sudo shiplite env <nama> [--keys]    ubah .env (--keys: nama variabel saja, tanpa nilai)
sudo shiplite exec <nama> <cmd...>   jalankan perintah sebagai pengguna Linux milik aplikasi, dengan .env dan folder
                                     release (misalnya perintah admin atau migrasi; jangan menjalankan aplikasi
                                     langsung sebagai root)
sudo shiplite restart <nama>         mulai ulang dan health check (setelah .env diubah), termasuk worker
sudo shiplite logs <nama> --worker <w>   log satu worker
sudo shiplite runtime list|add|update|remove   runtime bahasa per versi (bagian 11)
sudo shiplite rollback <nama>        kembali ke release sebelumnya (aplikasi dan worker)
sudo shiplite env-set <nama> <VAR>   isi atau ganti satu variabel (nilai dari stdin, tidak tampil di layar atau history)
sudo shiplite env-unset <nama> <VAR> hapus satu variabel
sudo shiplite agent-access <nama>    izinkan aplikasi ini menggunakan agent (untuk panel pemantauan)
sudo shiplite panel-deploy [--domain <domain> | --no-domain] [--ip <ipv4>] [--access-team <tim> --access-aud <aud> | --no-access]
                                     pasang atau perbarui panel dari paket terpasang. Tanpa opsi, jalur akses yang
                                     tersimpan di /etc/shiplite/panel.json digunakan dan IP publik dideteksi ulang.
                                     Jika Access aktif, akses melalui alamat IP dan tunnel ditutup. Pada server baru,
                                     panel dibuka di alamat tunnel, atau di alamat IP jika tunnel tidak dapat digunakan
                                     (SHIPLITE_PANEL_TUNNEL=off: langsung melalui alamat IP;
                                     SHIPLITE_PANEL_IP_TLS=internal: sertifikat CA lokal Caddy, hanya untuk pengujian)
sudo shiplite panel-ip on|off        buka atau tutup akses panel melalui alamat IP; `on` tetap dapat digunakan meskipun
                                     Access aktif (akses darurat)
sudo shiplite panel-tunnel on|off    buka atau tutup akses panel melalui tunnel (quick tunnel Cloudflare, alamat dapat
                                     berganti)
sudo shiplite panel-url [--motd]     alamat panel yang terbuka dan akses cadangan melalui SSH (--motd: satu baris saja)
sudo shiplite panel-setup-code       kode setup admin pertama panel (sekali pakai, 60 menit) dan alamat membukanya
sudo shiplite panel-user add <nama> [manager | member <ruang>]   kode setup untuk pengguna panel baru
sudo shiplite panel-user reset <nama>        kode untuk mengatur ulang kata sandi dan 2FA pengguna tersebut
sudo shiplite check                kesehatan server (layanan, sertifikat dan tunnel panel, port, firewall,
                                     IP publik, disk, RAM, pembaruan otomatis); hanya membaca, kode keluar 1
                                     jika ada ✗
sudo shiplite version                versi Shiplite yang terpasang
sudo shiplite register <nama> --rotate-key   kunci deployment baru (kunci lama langsung tidak berlaku)
sudo shiplite remove <nama> [--purge]        hapus aplikasi (--purge: termasuk data)
sudo shiplite backup-setup | backup-now [nama] | backup-status       cadangan di luar server, ke R2 (bagian 7)
sudo shiplite backup-list <nama> | backup-verify <nama> | backup-restore <nama>
sudo shiplite dns-setup [--ip <ipv4>]        token Cloudflare dan IP server ini (bagian 10)
sudo shiplite dns-status                     origin setiap zone dan status catatan DNS setiap domain aplikasi
sudo shiplite dns-sync [nama]                terapkan DNS aplikasi yang sudah di-deploy (ambil alih catatan A lama)
sudo shiplite dns-origin [--force]           alihkan trafik ke server ini (cutover saat pindah server)
sudo shiplite dns-manual <domain>            DNS domain ini Anda atur secara manual; dns-auto <domain> mengembalikannya
sudo shiplite space list | add | rename | limit | freeze | unfreeze | move | remove | sync   ruang (bagian 12)
sudo shiplite db install <postgres|mariadb> [--force] | uninstall <postgres|mariadb>   layanan database
sudo shiplite db tools 17|18|clean           alat pencadangan untuk PostgreSQL 17 atau 18 di layanan lain (bagian 7)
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

- **Setiap aplikasi memiliki satu kunci deployment.** Di `authorized_keys`, kunci tersebut dibatasi dengan
  `restrict,command="shiplite-deploy-ssh <nama>"`, sehingga hanya dapat mengirim `deploy <sha>` untuk aplikasi itu, tanpa
  shell dan tanpa forwarding. Jika kunci bocor, hanya aplikasi itu yang dapat di-deploy ulang, dan `--rotate-key` langsung
  mencabut kunci tersebut.
- **Pengguna `deploy`** tidak memiliki kata sandi dan hanya diizinkan menjalankan `sudo /usr/local/bin/shiplite-deploy`.
- **`shiplite-deploy` memvalidasi `deploy.json` secara ketat** sebelum menulis apa pun ke Caddy atau systemd (domain, port,
  argumen start tanpa karakter khusus), dan menolak domain atau port yang digunakan aplikasi lain. `paths` saja tidak cukup
  untuk menggunakan domain aplikasi lain: kedua aplikasi harus berasal dari repositori yang sama, atau diizinkan oleh root
  (`domain-share`).
- **Paket hanya boleh berisi berkas biasa, folder, dan symlink, dengan nama UTF-8.** Jenis lain (node perangkat, FIFO,
  socket) ditolak sebelum isinya dibaca. Node perangkat, FIFO, dan socket juga ditolak saat rollback ke release lama. Bit
  setuid/setgid dihapus, dan `deploy.json` harus berupa berkas biasa (paling besar 1 MB). Tanpa pembatasan ini, paket dapat
  membawa node perangkat yang membuka akses ke disk server.
- **Layanan aplikasi menggunakan pengamanan systemd:** `ProtectSystem=strict`, `ProtectHome`, `NoNewPrivileges`, dan
  `PrivateDevices` (hanya perangkat semu seperti `/dev/null`, `/dev/urandom`, `/dev/shm`). Layanan tidak memiliki akses ke bus
  sistem (`/run/dbus`) dan hanya dapat menulis ke `shared/`.
- **Aplikasi hanya dapat melihat foldernya sendiri** (`TemporaryFileSystem=/srv/apps`) dan prosesnya sendiri
  (`ProtectProc=invisible`). Hal ini juga berlaku untuk worker, `release`, dan perintah sekali jalan.
- **Perintah sekali jalan** (`release`, `shiplite exec`, Perintah di panel) menggunakan `NoNewPrivileges` dan
  `PrivateDevices`, tanpa `/run/dbus` dan `/run/user`. Karena itu, `sudo`, `crontab`, `loginctl`, dan `systemd-run --user`
  tidak dapat digunakan di sana. Untuk jadwal, gunakan `workers`. `remove` juga menghapus crontab dan linger milik pengguna
  Linux aplikasi yang tertinggal dari versi lama.
- **IP pengunjung tidak dapat dipalsukan.** Caddy hanya memercayai `CF-Connecting-IP`/`X-Forwarded-For` dari rentang
  IP Cloudflare (`caddy/Caddyfile`), lalu mengirim IP asli ke aplikasi node sebagai `X-Real-IP` (selalu ditimpa). Gunakan
  header tersebut untuk membatasi percobaan login.
- **Data rahasia hanya disimpan di `shared/.env` di server.** `shiplite env --keys` dan pesan kesalahan tidak pernah
  menampilkan nilainya.
- **Situs statis tidak dapat menyajikan berkas di luar paketnya.** Caddy mengikuti symlink. Karena itu, deployment situs
  statis ditolak jika paketnya berisi symlink yang rusak atau yang menunjuk ke luar release. Pemeriksaan menggunakan path
  asli, termasuk untuk symlink berantai melalui `..`. Tanpa pemeriksaan ini, paket dapat menyajikan berkas apa pun yang dapat
  dibaca pengguna `caddy`, termasuk kunci privat TLS semua domain.
- **DNS otomatis hanya mengubah catatan DNS miliknya.** Platform hanya mengubah atau menghapus catatan DNS yang kolom
  comment-nya persis `shiplite: origin` atau `shiplite: app <nama>`. Penanda dari masa sebelum nama platform diganti menjadi
  Shiplite juga dikenali dan tidak pernah diganti, agar Anda tetap dapat kembali ke engine lama; penanda baru hanya digunakan
  untuk catatan DNS yang dibuat. Catatan DNS untuk email dan verifikasi (MX, TXT, DKIM) tidak pernah diubah. Satu-satunya
  pengecualian adalah catatan A manual yang isinya sama dengan IP origin: catatan tersebut diambil alih menjadi CNAME (dalam
  satu permintaan batch, tanpa jeda).
- **Token Cloudflare hanya disimpan di server** (`/etc/shiplite/dns.json`, root 600), tidak pernah dikirim melalui GitHub,
  dan disamarkan dalam pesan kesalahan. **Output deployment tidak pernah memuat IP server atau isi catatan DNS**, karena
  output tersebut masuk ke log GitHub Actions. IP hanya ditampilkan oleh `dns-setup`, `dns-status`, dan `dns-origin` di
  terminal server.
- **Hanya server yang menjadi origin aktif yang boleh menghapus catatan DNS.** Setelah pindah server, `remove` atau deployment
  di server lama tidak dapat memutus domain yang sedang dilayani server baru.

## 6. Agent (untuk panel)

Panel ([panel](../panel)) tidak berjalan sebagai root. Tindakannya dilakukan melalui **agent**, yang memiliki dua socket.
Keduanya diaktifkan oleh systemd untuk setiap permintaan, sehingga tidak ada proses yang berjalan saat tidak ada permintaan:

| Socket | Pihak yang diizinkan | Operasi |
|---|---|---|
| `/run/shiplite/agent.sock` (`root:platform-agent`, 660; `shiplite-agent.socket`) | aplikasi yang diberi `sudo shiplite agent-access <nama>` | operasi dasar, tanpa perubahan variabel aplikasi `panel` |
| `/run/shiplite/admin.sock` (`root:platform-admin`, 660; `shiplite-admin.socket`) | hanya panel; `panel-deploy` yang memasukkannya ke grup, `agent-access` tidak pernah | operasi dasar dan operasi admin |

- **Operasi dasar:** `list`, `status`, `logs`, `restart`, `rollback`, `env-keys` (nama variabel saja), `env-set`,
  `env-unset`, dan lima operasi jalur akses panel:
  - `panel-doors`: status jalur akses (IP, domain, Access, tunnel, `dnsAuto`);
  - `panel-domain` (`domain`: teks atau `null`);
  - `panel-access` (`off: true`, atau `teamDomain` dan `aud`);
  - `panel-ip` dan `panel-tunnel` (`open`: true/false).

  Keempat operasi yang mengubah jalur akses dicatat ke journald dengan nama pelakunya dan mengembalikan status jalur akses
  terbaru. Selama Access aktif, penggantian domain ditolak (juga dari terminal), begitu pula pembukaan akses melalui alamat IP
  dan tunnel dari panel. Panel juga tidak dapat menutup jalur akses terakhir. `panel-tunnel` tidak menunggu alamat tunnel.
  `logs` menerima `worker` (nama worker di manifest aktif).
- **Operasi admin** (`lib/agent-admin.js`): `app-register`, `app-rotate-key`, `manifest-check`, `env-set-many`, `checks`,
  `version`, `dns-status`, `dns-setup`, `dns-origin-plan`, `dns-test`, `dns-disconnect`, `domain-mode`, `domain-check`,
  `app-certificates`, `app-build`, `builds-watch`, `github-start`, `github-finish`, `github-status`, `github-repos`,
  `github-inspect`, `github-runs`, `github-disconnect`, `backup-status`, `backup-list`, `backup-header`, `backup-setup`,
  `backup-test`, `backup-disconnect`, `runtime-list`, `job-start`, `job-list`, `job-get`, `job-stop`. Di socket lama,
  jawabannya "operasi tidak dikenal".
  - `app-certificates` memeriksa apakah Caddy sudah memiliki sertifikat untuk setiap domain aplikasi.
  - `app-build` langsung menanyakan build terakhir satu aplikasi ke GitHub. Jika GitHub tidak dapat ditanya, jawabannya adalah
    build yang terakhir tercatat. `refused` berarti GitHub menolak permintaan; panel lalu mengirim `ask: false` selama 60
    detik agar GitHub tidak ditanya lagi.
  - `builds-watch` melakukan hal yang sama untuk semua aplikasi yang terhubung, dan dipanggil oleh pemantau panel setiap 5
    menit.
  - `dns-disconnect` menjadikan semua domain otomatis manual tanpa mengubah catatan DNS.
  - `job-start` memulai pekerjaan panjang (penghapusan aplikasi, penyiapan repositori GitHub, perintah, sinkronisasi DNS,
    pencadangan, pemulihan, runtime) di unit systemd tersendiri. Catatan dan lognya disimpan di `/var/lib/shiplite/jobs`, dan
    log perintah aplikasi dihapus setelah 24 jam.

  Pemutusan DNS atau penyimpanan ditolak selama ada pekerjaan yang menggunakan kredensialnya. Deployment tidak termasuk
  pekerjaan. Karena itu, `dns-disconnect` dapat melewatkan domain baru yang sedang di-deploy untuk pertama kali. Setelah
  deployment selesai, tandai domain tersebut secara manual dengan `sudo shiplite dns-manual <domain>`.
- **Ruang:** setiap permintaan panel menyebutkan ruang yang boleh dijangkaunya (`spaces`: daftar id, atau `"*"` untuk urusan
  server). Aplikasi di luar ruang tersebut dijawab seperti aplikasi yang tidak ada. Permintaan tanpa `spaces` hanya diterima
  selama server memiliki satu ruang. Di `agent.sock`, ruangnya adalah ruang aplikasi pemanggil, yang dikenali dari pengguna
  Linux-nya. Setelah ada ruang kedua, aplikasi tersebut tidak dapat lagi menggunakan operasi `panel-*`.
  Operasinya adalah `space-list`, `space-create`, `space-update`, `space-limits`, `space-domain-allow`,
  `space-domain-disallow` (hanya pengelola), `space-usage`, dan `space-move-plan`. Pekerjaannya adalah `space-freeze`,
  `space-unfreeze`, `space-remove`, dan `app-move`.
- **Batas untuk aplikasi `panel`:** melalui agent, aplikasi ini tidak dapat didaftarkan, diganti kuncinya, dihapus, dijalankan
  perintahnya, atau dipulihkan dari cadangan. Variabelnya hanya dapat diubah melalui socket admin, dan hanya untuk notifikasi
  (`PANEL_ENV_KEYS` di `lib/envfile.js`).
- **Nilai rahasia:** tidak ada operasi yang mengembalikan nilai variabel. Pengecualiannya adalah `db-reveal`, yang menampilkan
  alamat dan kata sandi satu database. Kunci privat deployment hanya dikirim satu kali,
  dalam jawaban `app-register` dan `app-rotate-key`. Untuk aplikasi yang terhubung dengan repositori GitHub, penggantian kunci
  dan pekerjaan `github-setup` menyimpan kunci barunya langsung sebagai secret di repositori tersebut tanpa mengirimkannya ke
  panel.
- **Repositori GitHub** (`lib/github-setup.js`): pekerjaan `github-setup` hanya dapat menambahkan `deploy.json` dan
  `.github/workflows/deploy.yml` melalui satu pull request dari branch `shiplite/setup`, serta mengisi secret `DEPLOY_SSH_KEY`,
  `DEPLOY_HOST`, `DEPLOY_HOST_KEY`, dan `DEPLOY_PORT`. Satu repositori hanya untuk satu aplikasi. Shiplite mencatat secret yang
  disimpannya. Secret lain dengan nama yang sama, termasuk yang ditambahkan pemiliknya setelah aplikasi terhubung, tidak
  ditimpa dan tidak dihapus: `github-setup` dan `app-rotate-key` menolak (khusus `DEPLOY_PORT`, secret tersebut dibiarkan)
  sampai diizinkan dari terminal dengan `sudo shiplite github-link <nama> <pemilik/repo>`. `deploy.json` tidak diusulkan jika
  repositori sudah memiliki workflow yang menggunakan Shiplite dan pemicunya bukan hanya push ke branch utama, karena `build`
  di dalamnya dapat berjalan sebelum pull request digabungkan.
- **Sambungan GitHub** (`lib/github-admin.js`): setiap ruang hanya dapat memiliki satu App. `github-start` dan `github-finish`
  menolak selama App lain masih terhubung, dan `github-finish` menolak App yang bukan milik organisasi yang diminta.
- **`env-set` / `env-unset` dengan `"restart": true`, dan `env-set-many` (beberapa nilai, satu kali mulai ulang):** aplikasi
  langsung dimulai ulang, lalu menjalani health check. Jika gagal, isi `.env` lama dikembalikan persis seperti semula dan
  aplikasi dimulai ulang sekali lagi. Dengan demikian, salah ketik di panel tidak membuat aplikasi berhenti berjalan (termasuk
  untuk variabel panel itu sendiri). Hasilnya tersedia di `restart: { ok, skipped, reverted, error }`. Aplikasi yang belum
  pernah di-deploy tidak dimulai ulang (`ok: true, skipped: true`).
- **`list` / `status`:** untuk setiap aplikasi, jawabannya memuat tipe, versi runtime, bahasa, framework, repositori GitHub,
  nama worker, domain, port, versi aktif dan sebelumnya, hasil deployment terakhir (`lastDeploy`, termasuk yang gagal atau
  mengalami rollback), dan properti systemd (status, RAM, jumlah mulai ulang otomatis). Hanya di socket admin: `failure`
  (penjelasan kegagalan yang belum teratasi, tanpa baris log) dan `build` (build terakhir di GitHub). Di socket yang sama,
  `status` juga memuat `failures`, yaitu semua kegagalan yang tercatat beserta buktinya, dengan urutan terbaru lebih dahulu.
- **Pihak yang diizinkan:** hanya anggota grup yang tercantum di tabel. Aplikasi lain ditolak di tingkat socket.
- **Audit:** setiap perubahan melalui kedua socket dicatat di journald beserta pelakunya, tanpa nilai rahasia:
  `journalctl -t shiplite-agent`. Baris GitHub menyebutkan App (ID, slug, pemilik) dan repositori (ID, nama). Pekerjaan mencatat
  nama repositorinya di `journalctl -t shiplite-job`, dan `github-link` dari terminal dicatat di `journalctl -t shiplite`.

## 7. Cadangan di luar server (Cloudflare R2)

Penyimpanan lain yang kompatibel dengan S3 (misalnya Backblaze B2, AWS S3, MinIO) juga dapat digunakan. Atur penyimpanan
tersebut dari panel (**Sambungan › Penyimpanan cadangan**), karena region-nya dapat diisi di sana. Contoh di bawah ini
menggunakan R2.

Setiap hari pukul **03:00 WIB** (timer `shiplite-backup.timer`), setiap aplikasi yang memiliki `backup` di `deploy.json`
dicadangkan ke R2:

- **Isi:** berkas dan folder di `backup`, `.env` aplikasi, dan manifest (checksum setiap berkas dan versi yang sedang
  berjalan). Semuanya dibaca sebagai pengguna Linux milik aplikasi.
  - Snapshot SQLite dibuat dengan API backup SQLite **sebagai pengguna Linux milik aplikasi**, agar berkas `-wal`/`-shm` tidak
    berubah menjadi milik root, lalu diperiksa dengan `integrity_check`.
  - Symlink yang mengarah ke luar foldernya dilewati, begitu juga berkas yang tidak dapat dibaca pengguna aplikasi. Keduanya
    dicatat sebagai peringatan.
  - Path di `backup` yang melewati symlink yang mengarah ke **luar** folder `shared` ditolak, juga saat pemulihan. Cantumkan
    folder aslinya. Symlink yang tetap berada di dalam `shared` diikuti seperti pada 0.5.
- **SQLite di dalam folder yang tercantum** (`.sqlite`, `.sqlite3`, `.db`, `.db3`) dicari secara otomatis dan dibuatkan
  snapshot dengan cara yang sama, paling banyak 100 database dan 5 menit per aplikasi. Jika pembuatan snapshot gagal, berkasnya
  disalin sebagai berkas biasa dan dicatat sebagai peringatan. Untuk database yang dicantumkan dengan path-nya sendiri,
  kegagalan tersebut membuat pencadangan gagal. Tanpa WAL, aplikasi harus menunggu untuk menulis selama databasenya disalin.
  Database di folder `shared` yang tidak tercantum disebutkan dalam peringatan, kecuali yang berada di folder cache, log, dan
  sesi. Peringatan ditampilkan di halaman Cadangan, dan ringkasan harian menyebutkan aplikasinya.
- **Batas:** arsip diunggah dan diunduh secara bertahap (bagian 8 MB), sehingga ukurannya hanya dibatasi oleh disk server dan
  64 GB per arsip. Pencadangan yang salinannya tidak muat di disk server ditolak sebelum ada data yang disalin. Salinan
  sementaranya memerlukan ruang dua kali ukuran data (untuk database, tiga kali) di `/var/tmp`. Sisa unggahan yang terputus
  dibersihkan pada pencadangan berikutnya jika sudah berumur lebih dari satu hari.
- **Enkripsi:** X25519 + AES-256-GCM. Server hanya menyimpan **kunci publik**. Isi cadangan di R2 tidak dapat dibaca dari
  server maupun oleh siapa pun yang memegang token R2. **Kunci privat** ditampilkan satu kali saat penyiapan dan hanya
  digunakan untuk pemulihan dan pemeriksaan cadangan. Simpan kunci tersebut di pengelola kata sandi. Jika penyiapan dilakukan
  dari panel, kunci privat dibuat dan tetap berada di peramban: agent hanya mengirim 48 byte bagian awal berkas
  (`backup-header`) dan menerima kunci untuk satu berkas tersebut.
- **Hanya satu pencadangan pada satu waktu:** pencadangan malam menunggu pencadangan manual paling lama 30 menit. Pencadangan
  manual ditolak jika ada pencadangan yang sedang berjalan.
- **Retensi:** 14 harian, 8 mingguan, 6 bulanan. Cara penghitungannya seperti `restic --keep-daily/weekly/monthly`: yang
  dihitung adalah hari, minggu, atau bulan yang memiliki cadangan, sehingga cadangan lama tidak terhapus jika pencadangan
  sempat berhenti. Cadangan yang berumur kurang dari 2 hari tidak pernah dihapus. Kegagalan menghapus (misalnya karena
  *bucket lock*) hanya dicatat.
- **Pemantauan:** hasil setiap aplikasi disimpan di `/var/lib/shiplite/backup-state.json` dan dibaca panel melalui agent. Panel
  menampilkan peringatan jika pencadangan gagal atau terlambat. Log: `journalctl -u shiplite-backup`.
- **Ruang:** pencadangan malam memproses semua ruang secara bergantian, masing-masing ke penyimpanan dan dengan kunci publik
  ruang tersebut. Ruang tanpa penyimpanan dilewati. Ruang yang gagal tidak menghentikan ruang lain, tetapi hasil akhirnya tetap
  dinyatakan gagal. Ruang yang paling lama tidak selesai diproses didahulukan, begitu pula aplikasi dan database di dalam satu
  ruang. Dengan demikian, satu aplikasi yang menghabiskan waktu setiap malam tidak menghalangi pencadangan yang lain.
  `backup-now` dan `dns-sync` tanpa nama aplikasi hanya berlaku untuk ruang utama, atau untuk ruang yang disebutkan dengan
  `--space`. Nama objek ruang utama adalah `apps/<app>/…` dan `databases/<id>/…`, sedangkan nama objek ruang lain adalah
  `spaces/<id ruang>/apps/<app>/…` dan `spaces/<id ruang>/databases/<id>/…`, agar dua ruang dengan bucket yang sama tidak
  saling menghapus cadangan.
- **Memulihkan ruang yang sudah dihapus**, atau ruang lain di server baru (id-nya berbeda): salin terlebih dahulu
  `spaces/<id lama>/apps/` dan `spaces/<id lama>/databases/` ke `spaces/<id baru>/` di penyimpanan, lalu atur penyimpanan
  ruang baru tersebut dengan kunci publik yang lama. Setelah itu, aplikasi dipulihkan seperti biasa. Database hanya dapat
  dipulihkan dari terminal, selalu sebagai database baru, dan layanannya harus sudah terpasang:

  ```bash
  sudo shiplite db backups --found --space <ruang>       # ID, jumlah, waktu terbaru, ukuran; namanya terenkripsi
  sudo shiplite db verify <id> latest --key-file <berkas> --space <ruang>      # menampilkan nama dan versinya
  sudo shiplite db restore <id> latest --as <nama baru> --key-file <berkas> --space <ruang>
  sudo shiplite db link <nama baru> <aplikasi> --replace   # variabelnya diisi kembali dan aplikasinya dimulai ulang
  ```

- **PostgreSQL 17 dan 18 di layanan lain** dicadangkan, diperiksa, dan dipulihkan dengan alat sesuai versinya, dari
  repositori resmi apt.postgresql.org. Karena pemasangan ini menambahkan sumber paket di server, hanya pengelola yang dapat
  melakukannya, di halaman Database atau dengan `sudo shiplite db tools 17` atau `18`. Yang berubah hanya paket alat tersebut
  dan pustaka `libpq5`; tidak ada layanan yang dipasang, dan PostgreSQL 16 tetap berasal dari Ubuntu.
  - Jika pembaruan keamanan otomatis aktif, paket tersebut ikut diperbarui (`/etc/apt/apt.conf.d/52shiplite-postgresql`). Untuk
    memperbaruinya saat itu juga, jalankan kembali perintah yang sama.
  - Untuk menghapusnya, jalankan `sudo apt-get remove postgresql-client-17 postgresql-client-18`, lalu
    `sudo shiplite db tools clean`, yang mengembalikan `libpq5` ke versi Ubuntu dan menghapus sumber paketnya. Repositori yang
    sudah Anda tambahkan sendiri digunakan apa adanya dan tidak pernah dihapus.
  - Cadangan dari versi 17 atau 18 tidak dapat dipulihkan ke PostgreSQL yang lebih lama, dan versi di atas 18 ditolak.
- **Mengimpor data yang sudah ada** ke database buatan Shiplite, dari berkas atau langsung dari database di server lain:

  ```bash
  sudo shiplite db import <nama> <berkas>   # .sql, .sql.gz, atau arsip pg_dump --format=custom
  sudo shiplite db copy <nama>              # alamat database sumber diketik tanpa ditampilkan, atau dibaca dari stdin
  ```

  Data dimuat ke database baru, lalu aplikasinya dialihkan ke database tersebut dan dimulai ulang. Jika impor gagal, database
  baru itu dihapus dan aplikasi tetap menggunakan database yang lama. Database sebelumnya disimpan selama 7 hari (langsung
  dihapus jika tidak berisi tabel), dan isinya tidak digabungkan dengan data impor.

  Dari panel, ukuran berkas paling besar 100 MB dan berkas selalu dihapus setelah pekerjaannya selesai. Dari terminal, ukurannya
  tidak dibatasi dan berkas Anda tidak dihapus. Impor dan penyalinan dari panel dihentikan jika belum selesai dalam 60 menit,
  lalu dibersihkan seperti impor lain yang gagal. Dari terminal, waktunya tidak dibatasi. Selama impor dari terminal berjalan,
  pekerjaan lain ditolak; jika ada beberapa ruang, pekerjaan berat di semua ruang ikut ditolak. Karena itu, mulailah impor yang
  besar pada waktu yang sepi.

  Jenis database tidak diubah: ekspor MySQL atau MariaDB hanya dapat diimpor ke MariaDB, dan ekspor PostgreSQL hanya ke
  PostgreSQL. Jenis berkas dikenali dari isinya, bukan dari namanya. Penyesuaian berikut dilakukan secara otomatis: aturan
  urutan huruf MySQL 8 (`utf8mb4_0900_…`) diubah menjadi `utf8mb4_unicode_520_ci` atau `utf8mb4_bin`, sedangkan pemilik, hak
  akses, dan perintah tentang server lama dilewati. Isi baris tidak diubah. Urutan dan perbandingan huruf dapat sedikit berbeda
  dari MySQL 8. Misalnya, kolom yang semula membedakan huruf besar dan kecil atau aksen (`_as_cs`) tidak lagi membedakannya,
  sehingga indeks unik di kolom tersebut dapat menolak dua nilai yang dianggap sama. Impor lalu gagal dengan menyebutkan nomor
  barisnya. Hasil impor menyebutkan jumlah setiap penyesuaian. Berkas MySQL atau MariaDB tanpa `SET NAMES` harus menggunakan
  UTF-8. Nama database lama di dalam view, trigger, dan prosedur hanya disesuaikan untuk berkas dari `mysqldump` dan
  `mariadb-dump`.

  Arsip dan database PostgreSQL 17 atau 18 membutuhkan alat sesuai versinya (`sudo shiplite db tools 17` atau `18`), sedangkan
  berkas `.sql` tidak. Ruang disk yang dibutuhkan kira-kira dua kali isi berkas setelah dibuka, ditambah catatan transaksi
  PostgreSQL paling banyak 1 GB dan 200 MB yang tetap kosong. `db copy` juga menyimpan salinan sementara. Berkas
  impor dijalankan sebagai pengguna database baru tersebut, tanpa hak lain di server. Perintah program klien seperti `\!`,
  `\copy`, dan `source` ditolak.

**Penyiapan (satu kali):** buat bucket R2 (tanpa akses publik) dan API token **Object Read & Write** khusus untuk bucket
tersebut, lalu jalankan:

```bash
sudo shiplite backup-setup        # endpoint/account ID, bucket, Access Key ID, Secret (tidak ditampilkan)
                                  # menguji unggah/daftar/unduh, lalu menampilkan kunci privat SATU KALI
sudo shiplite backup-now          # pencadangan pertama
sudo shiplite backup-status
```

Penyimpanan yang memiliki region, seperti AWS S3, memerlukan `--region <region>` (di panel: isian Region). R2 tidak
memerlukannya.

Kredensial disimpan di `/etc/shiplite/backup.json` (root, 600). Untuk mengganti kredensial tanpa mengganti kunci, jalankan
`sudo shiplite backup-setup --keep-key`. Untuk server baru dengan kunci lama, gunakan `--public-key spb-pub-…`. Memutuskan
penyimpanan dari panel hanya menghapus kredensialnya: cadangan di bucket tetap ada, pencadangan malam dilewati tanpa
menimbulkan kesalahan, dan `--keep-key` tetap menggunakan kunci yang sama.

**Pemulihan:**

```bash
sudo shiplite backup-list grammar
sudo shiplite backup-verify grammar                 # buka, periksa checksum dan integrity_check, tanpa mengubah apa pun
sudo shiplite backup-restore grammar [latest|<file>] [--with-env]
```

Pemulihan menghentikan aplikasi, memindahkan berkas lama ke `*.sebelum-restore-<waktu>`, memasang berkas dari cadangan, lalu
menjalankan kembali aplikasi dengan health check. Jika pemulihan gagal di tengah proses (misalnya karena disk penuh atau izin
folder), berkas lama dikembalikan ke tempatnya dan aplikasi dijalankan kembali. Pesan kesalahannya menyebutkan jika ada berkas
yang tidak dapat dikembalikan. Kunci privat diketik (tidak ditampilkan) atau dibaca dengan `--key-file <path>`.

Selama data diganti, pemulihan mengunci proses pencadangan. Jika pencadangan sedang berjalan, pemulihan menunggu paling lama
60 detik, lalu gagal tanpa mengubah apa pun. Cadangan lama yang memuat symlink ke luar foldernya (atau hard link, FIFO, dan
berkas perangkat) ditolak sebelum aplikasi dihentikan. Pemilik dan izin berkas dikembalikan seperti saat dicadangkan.

Cadangan dari masa ketika folder `shared` masih berbeda juga ditolak tanpa mengubah data, jika isinya tidak memiliki tempat di
versi yang aktif. Pesannya menyebutkan berkas tersebut dan urutan perintah untuk memulihkannya.

**Jika server hilang sepenuhnya:**

1. Pasang platform di server baru.
2. Jalankan `sudo shiplite register <nama>`.
3. Jalankan `sudo shiplite backup-setup --public-key …`.
4. Jalankan `sudo shiplite backup-restore <nama> --with-env`.
5. Pulihkan databasenya (langkah **Database** di **Pindah server**, bagian 10).
6. Jalankan deployment ulang (Re-run job di GitHub).

## 8. Memperbarui platform

```bash
curl -fsSLO https://github.com/dodi345/shiplite/releases/download/v0.9.0-rc.2/shiplite-install.sh
sudo bash shiplite-install.sh --version v0.9.0-rc.2 install
sudo shiplite version     # Shiplite <versi> (<commit>)
```

Ganti versi di kedua tempat tersebut dengan versi yang dituju. Di server baru, gunakan `bootstrap` sebagai pengganti
`install`.

Aplikasi yang sedang berjalan tidak terganggu. Jika Anda memperbarui dari 0.3, installer menambahkan grup `platform-admin`,
`shiplite-admin.socket`, dan folder pekerjaan. Panel lama tetap berfungsi melalui `agent.sock` sampai panel dipasang ulang
pada langkah terakhir. `shiplite register panel` ditolak jika panel sudah terpasang, karena panel tidak menggunakan kunci
deployment.

**Setelah memperbarui dari 0.5,** mulai ulang setiap aplikasi satu kali dengan `sudo shiplite restart <nama>`, atau pilih
**Mulai ulang** di halaman aplikasi tersebut di panel. Bagi aplikasi dan worker yang sudah berjalan, isolasi folder dan batas
ruang mulai berlaku setelah dimulai ulang. `sudo shiplite space list` menyebutkan aplikasi yang belum dimulai ulang, termasuk
di server yang tidak dibagi. Di server yang dibagi, halaman **Pemakaian** menampilkan aplikasi tersebut beserta tombolnya.
Saat server dinyalakan, aplikasi dan worker kini dimulai setelah database di server yang sama (PostgreSQL, MySQL, MariaDB,
atau Redis dari paket Ubuntu), jika ada.

**Setelah memperbarui dari 0.6.0,** tidak ada aplikasi yang dimulai ulang, dan `deploy.json` tidak perlu diubah. Perhatikan
hal berikut:

- **Aplikasi PHP beralih ke PHP-FPM pada deployment atau rollback berikutnya.** Setelah aplikasi terakhir beralih, FrankenPHP
  di `/opt/runtimes/php` dihapus. Sebelum itu, periksa ekstensi yang digunakan aplikasi dan baris cron yang Anda buat sendiri
  (bagian 3).
- **Langkah terakhir installer memasang paket PHP 8.6** jika server menggunakannya. Jika langkah ini gagal, misalnya karena
  packages.sury.org tidak dapat dihubungi, installer berhenti dengan galat. Namun, Shiplite sudah terpasang dan aplikasi tetap
  berjalan. Ulangi dengan `sudo shiplite runtime ensure`. Sampai langkah ini berhasil, deployment aplikasi PHP ditolak.
- **Jika pembaruan otomatis aktif, cakupannya bertambah** dengan pembaruan keamanan Ubuntu dan paket PHP (bagian 11).
- **Setelah aplikasi beralih, galat PHP tidak lagi ditampilkan di halaman.** Halaman yang gagal menjawab dengan kode 500,
  sehingga deployment yang sebelumnya berhasil dapat ditolak. Penyebabnya tercantum di `sudo shiplite logs <nama>`.

**Setelah memperbarui dari 0.6.1,** tidak ada aplikasi yang dimulai ulang, dan tidak ada layanan database yang dipasang
sebelum Anda memintanya.

**Cadangan database.** Jika penyimpanan cadangan ruang sudah diatur, pencadangan malam mencakup database buatan Shiplite dan
database di server ini yang dihubungkan, termasuk yang dihubungkan di 0.7.0-rc.2. Database di layanan lain hanya dicadangkan
jika dipilih di panel. Ukuran satu berkas cadangan paling besar 64 GB. PostgreSQL 17 dan 18 di layanan lain memerlukan alat
tersendiri: `sudo shiplite db tools 17` atau `18` (bagian 7).

Pemulihan mengisi database baru, lalu mengalihkan aplikasi ke database tersebut. Database sebelumnya disimpan selama 7 hari.
`db remove` membuat cadangan terakhir terlebih dahulu (kecuali dengan `--without-backup`), dan cadangan itu dapat dipulihkan
dengan `db restore <id> --as <nama baru>`. Aplikasi yang terhubung ke database dapat dipindahkan ke ruang lain bersama
database yang hanya digunakan oleh aplikasi tersebut (bagian 12, "Memindahkan aplikasi").

**Database kini ikut dihitung dalam jatah disk ruang,** termasuk database sebelumnya yang masih disimpan. Pemakaian ruang yang
hampir penuh dapat mencapai 100% setelah pembaruan, dan deployment berikutnya ditolak. Periksa pemakaiannya, lalu tambah
jatahnya jika perlu.

Jika pemulihan gagal pada sebuah trigger yang menulis pesan galatnya sendiri, nilai tanpa tanda kutip dalam pesan itu dapat
muncul di log pekerjaan ruang yang sama.

**Kembali ke 0.7.0-rc.2:** pastikan terlebih dahulu bahwa tidak ada pekerjaan, pencadangan malam, atau perintah `shiplite` di
terminal lain (misalnya `db import`, `db copy`, atau `db restore`) yang sedang berjalan. Perintah berikut tidak boleh
menampilkan apa pun:

```bash
systemctl list-units --no-legend --state=active,activating,deactivating 'shiplite-job-*' shiplite-backup.service; pgrep -af '/usr/local/bin/(shiplite|app) '
```

Sebelum kembali ke versi mana pun yang lebih lama, selesaikan juga pemindahan aplikasi yang terputus dengan menjalankannya
sekali lagi. Versi yang belum mengenal pemindahan database dapat menampilkan database aplikasi itu di kedua ruang. Isinya
tidak terhapus, dan pencadangan malam merapikan keadaan ini setelah Anda kembali ke versi ini.

Di 0.7.0-rc.2, database tidak dicadangkan, dan penghapusan database meninggalkan database sebelumnya di server. Karena itu,
hapus database hanya setelah kembali ke versi ini. Daftar database yang sudah dihapus hilang begitu pencadangan berjalan di
rc.2. Cadangannya tetap ada di penyimpanan. Setelah kembali ke versi ini, `sudo shiplite db backups --found` menampilkannya.

**Kembali ke 0.7.0-rc.3:** periksa pekerjaan yang berjalan dan selesaikan pemindahan yang terputus seperti dijelaskan di atas.
Berbeda dengan rc.2, database tetap dicadangkan di rc.3. Perhatikan hal berikut:

- **Hapus alat PostgreSQL 17 dan 18 sebelum kembali:** jalankan
  `sudo apt-get remove postgresql-client-17 postgresql-client-18`, lalu `sudo shiplite db tools clean`. rc.3 tidak mengenal
  alat tersebut, sehingga pencadangan database versi 17 dan 18 gagal di sana. Tanpa langkah ini, sumber paket, aturan
  prioritas, dan aturan pembaruan otomatisnya juga tertinggal di server.
- Berkas SQL yang sudah diunggah tertinggal di `/srv/apps/panel/shared/uploads`. Anda dapat menghapus isinya secara manual.
- Peringatan tentang layanan, koneksi, dan database yang tidak terjangkau tetap terbuka di panel, karena rc.3 tidak
  mengenalnya.

**Kembali ke 0.7.0-rc.4:** periksa pekerjaan yang berjalan dan selesaikan pemindahan yang terputus seperti dijelaskan di atas.
Aplikasi, database, dan riwayat deployment tidak berubah. Perhatikan hal berikut:

- Penjelasan masalah tidak ditampilkan di rc.4, dan build di GitHub tidak dipantau. Catatannya (`failures.json` di folder
  setiap aplikasi) dibiarkan, dan ditampilkan lagi setelah Anda kembali ke versi ini.
- `sudo shiplite check` bernama `sudo shiplite periksa` di rc.4, dan opsi perintah `db` menggunakan nama lama. Lihat
  `sudo shiplite help` di versi tersebut.

**Kembali ke 0.8.0-rc.2:** periksa pekerjaan yang berjalan seperti dijelaskan di atas. Semua aplikasi tetap berjalan, termasuk
setelah server dinyalakan ulang, dan permintaan ke domain bersama tetap dilayani. Versi 0.8 tidak mengenal `paths` dan
`.shiplite/`. Karena itu, selama menggunakan versi tersebut:

- **Jangan men-deploy, mengembalikan versi, atau memulihkan aplikasi di domain bersama, termasuk aplikasi tanpa `paths`.**
  Aplikasi dengan `paths` langsung ditolak. Aplikasi lain di domain itu baru gagal setelah perintah `release` miliknya
  berjalan (misalnya migrasi) dan aplikasi dimulai ulang. Versi sebelumnya kemudian dikembalikan, tetapi database yang sudah
  berubah tidak dikembalikan. Tunda juga push ke repositorinya.
- Jangan menghapus aplikasi yang berbagi domain. Lakukan penghapusan setelah kembali ke versi ini.

**Kembali dari 0.7.0 ke 0.6.1:** caranya sama dengan langkah di bawah, dengan versi `v0.6.1-rc.1`. Aplikasi beserta
databasenya tetap berjalan, termasuk setelah dimulai ulang, dan daftar database masih ada setelah Anda kembali ke 0.7.0.
Database tidak dicadangkan di 0.6. Jalur ini diuji oleh `release/e2e-upgrade.sh`. Selama menggunakan 0.6.1:

- **Jangan menghapus ruang yang masih memiliki database.** 0.6.1 tidak mengenal daftar database, sehingga catatan dan kata
  sandinya ikut terhapus, sedangkan database dan penggunanya tertinggal di server.
- Variabel yang diisi oleh database tidak terkunci. Setelah Anda kembali ke 0.7.0, pencadangan malam menimpa perubahannya.

**Kembali dari 0.6.1 ke 0.6.0:**

```bash
# 1. Pastikan tidak ada pekerjaan yang berjalan: perintah ini tidak menampilkan apa pun.
systemctl list-units --no-legend 'shiplite-job-*'
# 2. Pasang 0.6.0 dengan menyebutkan versinya.
curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.6.0-rc.1/shiplite-install.sh \
  | sudo bash -s -- --version v0.6.0-rc.1 install
# 3. Periksa hasilnya.
sudo shiplite version
sudo shiplite check
```

Aplikasi yang sudah menggunakan PHP-FPM tetap berjalan, termasuk setelah dimulai ulang. Jalur 0.6.0 → 0.6.1 → 0.6.0 diuji oleh
`release/e2e-upgrade.sh`. Selama menggunakan 0.6.0:

- **Aplikasi yang menggunakan `path_param`, atau folder `shared` yang bertingkat, berhuruf besar, atau juga ada di `package`,
  tidak ikut dalam pencadangan malam, tanpa peringatan.** 0.6.0 tidak dapat membaca `deploy.json` milik aplikasi tersebut.
  Deployment dan `restart` aplikasi itu juga ditolak.
- Deployment aplikasi dengan PHP 8.3, 8.4, atau 8.5 ditolak, karena 0.6.0 hanya mengenal PHP 8.6.
- Aplikasi PHP 8.6 kembali menggunakan FrankenPHP setelah di-deploy. Aturan folder data di bagian 3 tidak berlaku: berkas
  data di folder publik dapat dibuka oleh siapa saja, dan berkas PHP yang diunggah ke sana dijalankan.

**Kembali dari 0.6 ke 0.5:**

Di setiap server, termasuk server dengan satu ruang, jalankan perintah berikut setelah memasang 0.5:

```bash
sudo chmod 755 /srv/apps/*/releases
```

0.6 menutup folder `releases/` milik aplikasi yang berjalan sebagai layanan dan aplikasi yang belum pernah di-deploy,
sedangkan 0.5 tidak membukanya lagi. Tanpa perintah tersebut, aplikasi itu menjawab dengan kode 403 jika di-deploy sebagai
situs statis di 0.5. Situs statis yang sudah berjalan tidak terpengaruh. Jika 0.6 dipasang lagi, folder milik layanan ditutup
kembali.

Batasan untuk aplikasi PHP dan folder `shared` di atas juga berlaku di 0.5.

Jika server hanya memiliki satu ruang, tidak ada langkah lain yang perlu dilakukan. Jika ada ruang lain, 0.5 tidak
mengenalnya, dan setiap akun panel memiliki wewenang penuh atas semua aplikasi. Cara yang paling aman adalah meminta
anggotanya menyalin datanya, lalu menghapus ruang tersebut sebelum kembali (`sudo shiplite space remove <ruang>`). Jika ruang
itu harus dipertahankan, bekukan ruang tersebut (langkah 2) dan hapus akun anggotanya (langkah 3). **Kedua langkah itu tidak
mencegah hal berikut:**

- **Pencadangan malam 0.5 mengirim data aplikasi dari semua ruang, termasuk ruang yang dibekukan, ke penyimpanan ruang utama,
  terenkripsi dengan kunci ruang utama.** Isinya juga mencakup variabel setiap aplikasi (`.env`), kecuali jika pencadangan
  `.env` dinonaktifkan. Pemegang kunci tersebut dapat membukanya. Untuk mencegahnya, simpan `backup.json` di tempat lain
  sebelum memasang 0.5 (langkah 4). Tanpa berkas itu, 0.5 melewati semua pencadangan, termasuk milik ruang utama.
- **0.5 menggunakan token Cloudflare ruang utama untuk domain semua ruang,** yaitu saat deployment, sinkronisasi DNS, dan
  penghapusan aplikasi. Tanpa `dns.json` (langkah 4), 0.5 tidak mengubah DNS sama sekali. Catatan DNS yang sudah ada tetap
  berlaku.

Perhatikan juga hal berikut:

- **Ruang yang dibekukan:** aplikasinya tetap berhenti di 0.5. Namun, 0.5 kembali menerima perintah mulai ulang, rollback, dan
  deployment dari GitHub, dan ketiganya menjalankan aplikasi itu kembali. Setelah 0.6 terpasang lagi, bekukan ruang tersebut
  sekali lagi.
- **Aplikasi ruang lain yang dihapus di 0.5 tanpa `--purge`:** sisa datanya dianggap milik ruang utama setelah 0.6 terpasang
  lagi. Hapus dengan `--purge`, atau tunggu sampai Anda kembali ke 0.6.
- **Pesan notifikasi ruang lain yang belum terkirim** (paling lama 24 jam) dikirim oleh 0.5 ke saluran server.
- **Akun yang dibuat di 0.5** tidak memiliki akses di 0.6 sampai pengelola memberikannya. Jika server tidak pernah memiliki
  ruang kedua, akun tersebut menjadi pengelola.

```bash
# 1. Pastikan tidak ada pekerjaan yang berjalan: perintah ini tidak menampilkan apa pun. Jika ada yang tampil, tunggu
#    sampai selesai. Perintah aplikasi dapat dihentikan dari panel (Aktivitas > Proses).
systemctl list-units --no-legend 'shiplite-job-*'
# 2. Hanya jika ada ruang selain ruang utama: bekukan ruang tersebut satu per satu.
sudo shiplite space list
sudo shiplite space freeze <ruang>
# 3. Hanya jika ada ruang selain ruang utama: keluarkan anggotanya melalui halaman ruang tersebut di panel, lalu hapus
#    akunnya (Pengaturan > Pengguna). Akun anggota terakhir sebuah ruang tidak dapat dihapus sebelum dikeluarkan.
# 4. Hanya jika ada ruang selain ruang utama dan akibat di atas tidak dapat diterima: hentikan pencadangan dan DNS
#    otomatis semua ruang.
sudo mv /etc/shiplite/backup.json /etc/shiplite/backup.json.simpan
sudo mv /etc/shiplite/dns.json /etc/shiplite/dns.json.simpan
# 5. Pasang 0.5. Versinya disebutkan karena `latest` tidak menunjuk ke rilis ini.
curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.5.0-rc.3/shiplite-install.sh \
  | sudo bash -s -- --version v0.5.0-rc.3 install
# 6. Periksa hasilnya, lalu masuk ke panel.
sudo shiplite version
sudo shiplite check
```

Aplikasi tidak dimulai ulang. Daftar ruang, sambungan, dan jatahnya tetap tersimpan dan berlaku lagi setelah 0.6 terpasang.
Jika langkah 4 dijalankan, kembalikan kedua berkas tersebut ke nama semula setelah 0.6 terpasang. Batas RAM yang sudah
terpasang tetap berlaku di 0.5. Jalur 0.5 → 0.6 → 0.5 → 0.6, dengan satu ruang dan dengan ruang yang dibekukan, diuji oleh
`release/e2e-upgrade.sh`, kecuali langkah 4.

**Kembali dari 0.5 ke 0.4:**

Aplikasi yang sedang berjalan tidak terganggu. Yang dapat berubah atau gagal adalah **deployment berikutnya** di 0.4. Periksa
tiga hal berikut sebelum kembali:

- **Domain manual.** Hal ini hanya berlaku jika token Cloudflare tersimpan (`/etc/shiplite/dns.json` ada). Versi 0.4 tidak
  mengenal domain manual, sehingga semua domain diatur otomatis. Jika catatan `A` buatan Anda mengarah ke server ini,
  deployment berikutnya menggantinya dengan catatan `CNAME` yang melalui proxy Cloudflare. Jika catatan tersebut mengarah ke
  alamat lain, atau domainnya tidak ada di akun Cloudflare Anda, deployment ditolak. Lihat domain manual Anda dengan
  `sudo cat /etc/shiplite/dns-modes.json`. Jika ada, simpan token tersebut di tempat lain terlebih dahulu (langkah 2). Tanpa
  token, 0.4 tidak mengubah DNS sama sekali: catatan yang sudah ada tetap berlaku, tetapi catatan untuk domain baru tidak
  dibuat.
- **Aplikasi yang membaca `PORT`,** misalnya hasil contoh Express, Go, dan Rust. Versi 0.4 tidak memberikan `PORT`, sehingga
  aplikasi menggunakan port bawaannya sendiri dan deployment berikutnya gagal saat health check. Versi yang sedang berjalan
  dipertahankan. Sebelum kembali, tulis port tersebut di variabel aplikasi: jalankan `sudo shiplite env <nama>`, lalu
  tambahkan baris `PORT=<port>`. Nomor port tercantum di `sudo shiplite list`. Baris tersebut boleh dipertahankan setelah
  Anda menggunakan 0.5 lagi.
- **Aplikasi Rust atau Bun.** Versi 0.4 menolak deployment berikutnya, karena `deploy.json` aplikasi tersebut memuat `rust`
  atau `bun`.

```bash
# 1. Pastikan tidak ada pekerjaan yang berjalan: perintah ini tidak menampilkan apa pun. Jika ada yang tampil, tunggu
#    sampai selesai. Perintah aplikasi dapat dihentikan dari panel (Aktivitas > Proses).
systemctl list-units --no-legend 'shiplite-job-*'
# 2. Hanya jika ada domain manual dan token Cloudflare tersimpan: 0.4 tidak boleh menemukan token tersebut.
sudo mv /etc/shiplite/dns.json /etc/shiplite/dns.json.simpan
# 3. Pasang 0.4. Versinya disebutkan karena `latest` tidak menunjuk ke rilis ini.
curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.4.0-rc.1/shiplite-install.sh \
  | sudo bash -s -- --version v0.4.0-rc.1 install
# 4. Periksa hasilnya, lalu masuk ke panel.
sudo shiplite version
sudo shiplite check
```

Aplikasi tidak dimulai ulang. Sambungan GitHub (`github.json`) tidak digunakan oleh 0.4, tetapi tetap tersimpan dan berlaku
lagi setelah Anda kembali ke 0.5. Jika langkah 2 dijalankan, kembalikan tokennya setelah 0.5 terpasang lagi:
`sudo mv /etc/shiplite/dns.json.simpan /etc/shiplite/dns.json`.

**Kembali dari 0.4 ke 0.3:**

```bash
# 1. Pastikan tidak ada pekerjaan yang berjalan: perintah ini tidak menampilkan apa pun. Jika ada yang tampil, tunggu
#    sampai selesai. Perintah aplikasi dapat dihentikan dari panel (Aktivitas > Proses).
systemctl list-units --no-legend 'shiplite-job-*'
# 2. Nonaktifkan socket admin, karena 0.3 tidak mengenalnya.
sudo systemctl disable --now shiplite-admin.socket
# 3. Pasang 0.3. Versinya disebutkan karena `latest` tidak menunjuk ke rilis ini.
curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.3.0-rc.1/shiplite-install.sh \
  | sudo bash -s -- --version v0.3.0-rc.1 install
# 4. Hapus catatan pekerjaan 0.4: 0.3 tidak menggunakannya, dan log perintah aplikasi dapat memuat nilai variabel.
sudo rm -rf /var/lib/shiplite/jobs
# 5. Periksa hasilnya, lalu masuk ke panel.
sudo shiplite version
sudo shiplite check
```

Aplikasi tidak dimulai ulang, aplikasi yang didaftarkan melalui 0.4 tetap berjalan, dan akun panel tetap berlaku. Untuk
kembali ke 0.4, lakukan pemasangan dengan menyebutkan versinya, seperti contoh `v0.4.0-rc.1` di atas (ganti dengan versi yang
dituju).

Setiap pembaruan juga memperbarui template systemd dan konfigurasi utama Caddy, lalu memuat ulang Caddy. cloudflared tidak
dimulai ulang, sehingga alamat tunnel panel tidak berubah. cloudflared diperbarui bersama paket sistem
(`sudo apt update && sudo apt upgrade`), karena unattended-upgrades bawaan Ubuntu tidak mencakup repositori Cloudflare.
`install.sh` **tidak mengajukan pertanyaan apa pun**. Skrip ini membaca `setup.json` dan memastikan runtime di dalamnya
terpasang. Server lama tanpa `setup.json` dianggap `node:24,python:3.12`, dan berkas tersebut dibuat.

- Aplikasi Node lama tetap menggunakan `/usr/bin/node` sampai deployment berikutnya. Deployment tersebut mengalihkannya ke
  `/opt/runtimes/node/<mayor>/bin/node`. Aplikasi Python dan situs statis tidak berubah.
- Pembaruan PHP berasal dari apt, tidak lagi disertakan bersama Shiplite (bagian 11).

**Memantau database.** Selama ada database, panel memeriksa keadaannya setiap menit:

- apakah layanan berjalan;
- RAM yang digunakan;
- berapa kali prosesnya dihentikan karena RAM habis atau dimulai ulang secara otomatis (dari jurnal systemd, sejak server
  dinyalakan);
- jumlah koneksi ke database buatan Shiplite;
- apakah port database yang dihubungkan terbuka. Port tersebut hanya dibuka lalu ditutup, tanpa login.

`sudo shiplite check` juga menyebutkan layanan yang tidak berjalan, serta port 3306, 5432, dan 33060 yang mendengarkan di
semua alamat atau di alamat publik, beserta cara menutupnya. Pemeriksaan ini mencakup database yang Anda pasang sendiri atau
yang berasal dari Docker. Firewall tidak ikut diperiksa, sehingga baris tersebut juga muncul jika firewall sudah menutup
portnya. Port di alamat jaringan pribadi disebut sebagai "perlu perhatian", karena banyak penyedia server meneruskan IP
publik ke alamat itu. Alamat bridge Docker tidak disebutkan.

PostgreSQL yang dipasang oleh Shiplite tetap berjalan jika salah satu prosesnya dihentikan karena RAM habis, dan dimulai
kembali jika seluruh layanannya berhenti (`/etc/systemd/system/postgresql@16-main.service.d/10-shiplite.conf`, ditulis ulang
pada setiap pembaruan Shiplite). Untuk MariaDB, paketnya sudah mengatur agar layanan dimulai kembali. Layanan yang Anda
pasang sendiri tidak diubah.

## 9. Pemecahan masalah

| Gejala | Penyebab dan solusi |
|---|---|
| Job deployment: `env belum diisi: X` | Jalankan `sudo shiplite env <nama>`, isi `X`, lalu jalankan ulang job |
| Job deployment: `crash saat start` | Lihat log yang ditampilkan di job, atau `sudo shiplite logs <nama>`. Versi lama tetap berjalan |
| Job deployment: `tidak menjawab dalam 60 detik` | Aplikasi tidak mendengarkan di port pada `deploy.json`, atau belum siap sampai batas waktu |
| Job deployment: `menjawab HTTP 404, bukan 200 sampai 399` (atau kode lain) | Aplikasi berjalan, tetapi path `health` pada `deploy.json` menjawab dengan kesalahan. Untuk kode 5xx, periksa `sudo shiplite logs <nama>` |
| Job deployment: `berhenti tanpa kesalahan sebelum sehat` | Program pada `start` selesai dan keluar dengan kode 0. Jalankan server yang terus berjalan, bukan skrip |
| Peramban: galat 525 (Cloudflare) sesaat setelah deployment pertama | Sertifikat sedang disiapkan. Tunggu sekitar satu menit. Jika galat tetap muncul, lihat baris berikut |
| Peramban: galat 525 atau 526 (Cloudflare) | Sertifikat belum terbit. Periksa `journalctl -u caddy` dan `sudo shiplite dns-status`. Setelah pindah server, salin penyimpanan sertifikat Caddy dari server lama (bagian 10) |
| Job deployment: `DNS ditolak: … SSL/TLS masih Flexible` | Ubah SSL/TLS zone tersebut menjadi **Full (strict)** di Cloudflare, lalu jalankan ulang job |
| Job deployment: `DNS ditolak: … zone belum ada di akun Cloudflare` | Tambahkan domainnya di Cloudflare dan ganti nameserver. Periksa juga apakah token mencakup zone tersebut |
| Job deployment: `DNS ditolak: … sudah memiliki record … yang tidak dibuat platform` | Hapus catatan DNS tersebut di Cloudflare (atau ubah menjadi CNAME ke `origin.<zone>`), lalu jalankan ulang job. **Di server pengganti saat pindah server, jangan menghapusnya**. Jalankan `dns-setup` dan `dns-sync` di server lama terlebih dahulu (bagian 10) |
| Job deployment: `[dns] ⚠ token Cloudflare tidak melihat zone apa pun` | Izin token berubah. Perbaiki token (bagian 10), lalu jalankan `sudo shiplite dns-setup` dan `sudo shiplite dns-sync` |
| Job deployment: `[dns] ⚠ Cloudflare tidak dapat dihubungi …` | Aplikasi tetap di-deploy, tetapi DNS belum diperiksa. Jalankan `sudo shiplite dns-sync <nama>` |
| Job deployment: `[dns] ⚠ origin.<zone> mengarah ke server lain` | Hal ini wajar di server pengganti sebelum trafik dialihkan. Untuk mengalihkan trafik, jalankan `sudo shiplite dns-origin` |
| Peramban: "too many redirects" | SSL/TLS domain di Cloudflare masih Flexible. Ubah menjadi **Full (strict)** |
| `Permission denied (publickey)` di job | Secret `DEPLOY_SSH_KEY` salah atau kunci deployment sudah diganti |
| `Host key verification failed` di job | Server telah dipasang ulang. Jalankan `sudo shiplite register <nama> --rotate-key`, lalu perbarui ketiga secret |
| Pencadangan: `Penyimpanan menolak … SignatureDoesNotMatch` | Secret Access Key salah. Jalankan `sudo shiplite backup-setup --keep-key` |
| Pencadangan: `Penyimpanan menolak … AccessDenied` | Token (misalnya token R2) tidak memiliki izin *Object Read & Write* untuk bucket tersebut |
| Job deployment: `backup: field tidak dikenal` | Platform di server masih versi lama. Perbarui platform terlebih dahulu (bagian 8) |
| Job deployment: `type: harus "node", "python", "php", "binary", atau "static"` | Server menggunakan platform sebelum Shiplite yang belum mengenal tipe tersebut. Perbarui platform terlebih dahulu (bagian 8) |
| Job deployment: `server belum memiliki <Bahasa> <versi>. Jalankan: sudo shiplite runtime add …` | Jalankan perintah tersebut di server, lalu jalankan ulang job. Deployment tidak memasang runtime secara otomatis |
| Job deployment: `folder "<x>" ada di paket, padahal itu folder shared (data)` | Repositori atau hasil build berisi berkas di folder data. Hapus berkas yang disebutkan dari repositori, atau keluarkan foldernya dari `shared` jika aplikasi tidak menulis ke sana |
| Gambar atau berkas unggahan menjawab dengan kode 404 (PHP) | Foldernya ditutup karena namanya tidak menunjukkan bahwa isinya ditujukan untuk pengunjung. Log deployment menyebutkan folder tersebut. Tampilkan berkasnya melalui kode aplikasi, atau ganti nama foldernya, misalnya menjadi `uploads`, lalu pindahkan isi folder lama secara manual (bagian 3) |
| Alamat dengan folder yang namanya mengandung `.php` tidak berfungsi (PHP) | Ini adalah batasan yang diketahui. Ganti nama folder tersebut |
| Unggahan dijawab dengan kode 411 (PHP) | Pengirim tidak menyebutkan ukuran kiriman, dan isinya lebih dari 1 MB. Kirim dengan header `Content-Length` |
| Halaman PHP menjawab dengan kode 500 | Galatnya tidak ditampilkan kepada pengunjung. Lihat `sudo shiplite logs <nama>` |
| Job deployment: `paket hanya boleh berisi berkas biasa, folder, dan symlink` | Ada device node, FIFO, socket, atau nama berkas yang bukan UTF-8 di folder yang disebutkan dalam `package`. Hapus atau ganti namanya pada langkah build |
| Job deployment: `deploy.json di paket harus berkas biasa …` | `deploy.json` di repositori berupa symlink atau berukuran lebih dari 1 MB. Ganti dengan berkas biasa |
| Job deployment: `file start/workers.<n>/release "<file>" tidak ada di paket` | Berkas tersebut tidak tercakup dalam `package` di `deploy.json`. Tambahkan, lalu lakukan push |
| Job deployment: `file … "<file>" tidak dapat dijalankan (bukan file executable …)` | Untuk aplikasi binary, program harus dapat dieksekusi (`chmod +x` saat build) dan tidak menunjuk ke luar paket |
| Job deployment: `perintah release gagal (kode N); versi lama tetap berjalan` | Lihat keluaran perintah `release` di log job. Versi lama tetap berjalan. Perbaiki penyebabnya, lalu jalankan ulang job |
| `install.sh`: `port 80/443 dipakai …` | Ada program selain Caddy (nginx, Apache) di :80/:443. Platform memerlukan server khusus. Hentikan program tersebut atau gunakan server lain |
| `shiplite runtime ensure`: `! … tercatat tetapi tidak terpasang dan tidak didukung lagi; dilewati` | Ada entri lama di `setup.json`. Hapus dengan `sudo shiplite runtime remove <bahasa> <versi>` |

## 10. DNS Cloudflare otomatis

Setiap deployment memastikan bahwa domain di `deploy.json` memiliki catatan DNS di Cloudflare. IP server hanya tercantum di
**satu catatan per zone**:

```
lajur.example.com    CNAME → origin.example.com   proxied, comment "shiplite: app lajur"
example.com          CNAME → origin.example.com   (CNAME di apex diperbolehkan; Cloudflare meratakannya)
origin.example.com   A     → <IP server>                proxied, comment "shiplite: origin"
```

**Pemasangan (satu kali per server):**

1. Di Cloudflare, buka My Profile → API Tokens → Create Token (Custom). Berikan izin `Zone → Zone: Read`, `Zone → DNS: Edit`,
   dan `Zone → Zone Settings: Read`. Pada Zone Resources, pilih hanya zone domain yang digunakan oleh aplikasi Anda. Domain
   baru perlu ditambahkan ke token ini. *All zones from an account* juga dapat digunakan, tetapi token tersebut kemudian
   dapat mengubah DNS semua domain di akun itu.
2. Jalankan `sudo shiplite dns-setup`, tempelkan token (tidak ditampilkan), lalu konfirmasikan IP publik yang terdeteksi (atau
   gunakan `--ip <ipv4>`). Tidak ada catatan DNS yang diubah pada langkah ini.
3. Jalankan `sudo shiplite dns-sync`. Catatan A lama yang dibuat secara manual untuk aplikasi platform diubah menjadi CNAME ke
   origin dan selanjutnya dikelola oleh platform. Periksa hasilnya dengan `sudo shiplite dns-status`.

Untuk subdomain yang **bukan aplikasi platform** tetapi dilayani oleh server ini, ubah catatannya satu kali secara manual
menjadi CNAME ke `origin.<zone>` tanpa comment. Platform tidak mengubahnya, tetapi subdomain tersebut ikut pindah saat trafik
dialihkan ke server lain.

**Saat deployment:**

- Jika terjadi bentrokan (catatan pada nama itu dibuat oleh pihak lain, SSL Flexible/Off, atau zone tidak ada), deployment
  **ditolak** sebelum aplikasi diubah.
- Jika Cloudflare tidak dapat dihubungi, deployment **tetap berjalan** dengan peringatan. Ulangi pengaturan DNS dengan
  `sudo shiplite dns-sync <nama>`.
- Catatan DNS untuk domain yang dihapus dari `deploy.json` dihapus setelah deployment berhasil.
- Rollback tidak menghubungi Cloudflare.

**Domain baru:** Caddy meminta sertifikat begitu mengenal sebuah domain. Jika saat itu catatan DNS-nya belum dikenal,
permintaan tersebut gagal dan baru diulang setelah satu menit. Karena itu, deployment yang membuat atau mengubah catatan DNS
menunggu sampai server nama zone di Cloudflare menjawab catatan tersebut, paling lama 30 detik (hampir satu menit jika server
itu tidak menjawab). Selama itu, versi lama tetap melayani. Beberapa domain baru ditunggu secara bersamaan. Domain panel yang
baru juga ditunggu, dan jalur akses yang lama tetap terbuka selama itu. Server nama tersebut dihubungi langsung melalui
port 53. Jika port itu ditutup, proses berjalan tanpa menunggu. Resolver publik tidak digunakan, karena menyimpan jawaban "belum
ada". Setelah deployment selesai, sertifikat pertama biasanya siap dalam beberapa detik. Sampai saat itu, Cloudflare
menampilkan galat 525.

Catatan wildcard (`*.<zone>`) juga menjawab untuk domain yang belum dibuat. Jawaban wildcard *DNS only* dikenali dari
alamatnya dan tidak dianggap sebagai catatan baru. Jawaban wildcard *Proxied* sama persis dengan jawaban catatan baru,
sehingga deployment hanya menunggu 5 detik. Jika Cloudflare lebih lambat, sertifikat dapat terbit beberapa menit kemudian.

**Domain manual:** gunakan `sudo shiplite dns-manual <domain>` untuk domain yang DNS-nya diatur di tempat lain. Buat sendiri
catatan `A` ke IP server ini. Catatan domain tersebut tidak pernah dibaca, dibuat, atau dihapus di Cloudflare, termasuk
setelah zone-nya ditambahkan. Aplikasi yang semua domainnya manual tidak menghubungi Cloudflare, kecuali untuk menghapus
catatan domain otomatis yang baru saja dihapus dari aplikasi dan saat aplikasi dihapus. Mode tetap tersimpan setelah aplikasi
dihapus. Ubah dengan `dns-auto <domain>`.

**Pindah server:**

0. **Mulai dari server lama.** Jalankan `sudo shiplite dns-setup` dan `sudo shiplite dns-sync`, lalu pastikan semua hasil
   `sudo shiplite dns-status` adalah `ok`. Jika langkah ini dilewati, deployment di server baru ditolak karena catatan A
   lama. **Jangan** menghapus catatan tersebut dari server baru: origin akan dibuat dengan IP baru, dan trafik berpindah
   sebelum data dipulihkan.
1. Di server baru, pasang platform, lalu jalankan `sudo shiplite dns-setup` (IP baru). Jika ada domain manual, tandai
   **sebelum deployment pertama**: jalankan `sudo shiplite dns-manual <domain>` untuk setiap domain, atau salin
   `/etc/shiplite/dns-modes.json` dari server lama (root, 600). Tanpa langkah itu, domain tersebut dianggap otomatis.
   Kemudian daftarkan dan deploy semua aplikasi, lalu pulihkan datanya. Deployment pada tahap ini **tidak** memindahkan
   trafik (origin tidak diubah, dan peringatan "server lain" ditampilkan).
2. **Database** buatan Shiplite tidak termasuk dalam data aplikasi. Jika server lama masih berjalan, hentikan terlebih dahulu
   aplikasi yang menulis ke database tersebut, lalu buat cadangan terakhir di sana: `sudo shiplite db backup <nama>`. Di
   server baru, penyimpanan cadangan harus sudah diatur dengan kunci lama
   (`sudo shiplite backup-setup --public-key spb-pub-…`, ditambah `--region <region>` untuk penyimpanan seperti AWS S3).
   Kemudian jalankan:

   ```bash
   sudo shiplite db backups --found                                    # ID, jumlah, waktu terbaru, dan ukuran
   sudo shiplite db install <postgres|mariadb>                         # layanan yang digunakan di server lama
   sudo shiplite db verify <id> latest --key-file <berkas>             # menampilkan nama, jenis, dan versinya
   sudo shiplite db restore <id> --as <nama> --key-file <berkas>       # selalu menjadi database baru
   sudo shiplite db link <nama> <aplikasi> --replace                     # mengisi ulang variabel dan memulai ulang aplikasi
   ```

   `--found` menampilkan cadangan database yang tidak dikenal oleh server ini, termasuk milik ruang yang sudah dihapus. Nama
   database hanya ada di dalam berkas yang terenkripsi, sehingga daftar tersebut hanya memuat ID. Untuk memilih cadangan yang
   lebih lama, lihat `sudo shiplite db backups <id>` dan tulis nama berkasnya setelah ID. Untuk ruang selain ruang utama,
   salin terlebih dahulu `spaces/<id lama>/databases/` ke `spaces/<id baru>/databases/` di penyimpanan, lalu tambahkan
   `--space <ruang>`. Database hasil pemulihan mendapat ID dan folder cadangan baru. Folder lama tidak diubah atau dihapus
   oleh Shiplite. Panel tidak menampilkan cadangan ini. Database di layanan lain (`db connect`) cukup dihubungkan lagi.
3. Salin penyimpanan sertifikat Caddy dari server lama (`/var/lib/caddy/.local/share/caddy`, milik pengguna `caddy`). Sebelum
   trafik dialihkan, server baru tidak dapat menerbitkan sertifikat sendiri, karena challenge dijawab oleh server lama.
4. Alihkan trafik (cutover): jalankan `sudo shiplite dns-origin` di server baru, lalu ketik `PINDAH`. Perintah ini ditolak
   jika sertifikat domain aplikasi belum ada, atau jika zone tersebut memiliki domain aplikasi yang belum di-deploy di server
   ini (gunakan `--force` untuk tetap melanjutkan). Untuk membatalkan pemindahan, jalankan `sudo shiplite dns-origin` di
   server lama.
5. Domain manual dengan catatan DNS sendiri tidak ikut pindah. Ubah catatan `A` domain tersebut ke IP server baru di penyedia
   DNS-nya.

## 11. Runtime bahasa

Satu server dapat menjalankan aplikasi dengan berbagai bahasa **dan versi** sekaligus, misalnya PHP 8.3 dan 8.6 secara
berdampingan. Node tersedia di `/opt/runtimes/node/<versi>/`, sedangkan PHP dan Python dipasang sebagai paket apt. Pilihan
pemilik tercatat di `/etc/shiplite/setup.json`, dan `list` menunjukkan runtime yang benar-benar terpasang.

```
sudo shiplite runtime list                    bahasa, versi lengkap, aplikasi yang menggunakannya (termasuk rilis sebelumnya)
sudo shiplite runtime add <bahasa> <versi>    memasang dan mencatat di setup.json, misalnya add php 8.6
sudo shiplite runtime update <bahasa> <versi> memasang patch terbaru dan memulai ulang aplikasi yang menggunakannya satu per satu (Node, PHP)
sudo shiplite runtime remove <bahasa> <versi> ditolak jika digunakan oleh rilis aktif atau sebelumnya
```

| Bahasa | Versi | Sumber |
|---|---|---|
| Node | 22, 24 | tarball resmi nodejs.org, diperiksa dengan `SHASUMS256.txt` |
| Python | 3.12, 3.13 | 3.12 dari Ubuntu; 3.13 dari PPA resmi Canonical `ppa:canonical-python-maintainers/python-backports` |
| PHP | 8.3, 8.4, 8.5, 8.6 | paket apt dari [packages.sury.org](https://packages.sury.org/php/), dari pemelihara paket PHP di Debian |
| Go | | tidak memerlukan runtime; hanya dicatat, program dibangun di GitHub |

- Checksum sha256 unduhan Node diperiksa sebelum digunakan. Jika pemeriksaan gagal, tidak ada berkas yang tersisa dan
  `setup.json` tidak berubah.
- Node disimpan di folder versi lengkap (`node/24.24.0/`) dengan symlink versi mayor (`node/24`), sehingga pembaruan dan
  pengembalian ke versi lama hanya mengganti symlink. Jika `update` gagal (aplikasi tidak sehat), symlink dikembalikan dan
  aplikasi yang sudah telanjur dialihkan dimulai ulang sekali lagi. Perintah tersebut kemudian berhenti dengan galat.
- **Kembali ke versi Node sebelumnya setelah `update` berhasil:** `update` menyimpan satu folder versi sebelumnya. Arahkan
  symlink ke folder tersebut (nama relatif, seperti yang dibuat oleh platform), lalu mulai ulang setiap aplikasi yang
  menggunakannya (`sudo shiplite runtime list`):

  ```bash
  ls -l /opt/runtimes/node/                       # 24 -> 24.24.0, folder sebelumnya misalnya 24.23.1
  sudo ln -sfn 24.23.1 /opt/runtimes/node/24
  sudo shiplite restart <nama>                    # dengan health check; worker ikut dimulai ulang
  ```

  `install.sh` tidak memindahkan symlink. `runtime update` berikutnya mengarahkannya lagi ke patch terbaru.
- Deployment **tidak memasang runtime secara otomatis**. Jika runtime belum ada, pesannya mencantumkan perintah
  `shiplite runtime add`.
- `setup.json` mencatat pilihan pemilik. Entri yang tercatat tetapi sudah tidak didukung dilewati dengan peringatan `!`
  beserta cara menghapusnya (`sudo shiplite runtime remove …`). `install.sh` tidak ikut gagal.
- **Memasang PHP:** `sudo shiplite runtime add php 8.4` memasang PHP-FPM, perintah `php8.4`, dan semua ekstensi di bagian 3.
  Shiplite menambahkan sumber paketnya beserta kuncinya, dan membatasinya: hanya paket PHP dan pustaka PCRE2 (`libpcre2-*`)
  yang menggantikan paket Ubuntu. needrestart ikut dipasang untuk memulai ulang aplikasi dan layanan lain setelah pembaruan
  otomatis.
- **Memperbarui PHP saat ini juga:** jalankan `sudo shiplite runtime update php 8.4`. Aplikasi yang masih menggunakan PHP
  lama dimulai ulang satu per satu dengan health check, dan aplikasi yang gagal disebutkan di akhir. Paket PHP tidak dapat
  dikembalikan ke versi sebelumnya.
- **Menghapus PHP:** `sudo shiplite runtime remove php 8.4` hanya menghapus paket versi tersebut. Setelah versi PHP yang
  terakhir dihapus, sumber paketnya tetap ada selama masih ada paket yang berasal dari sana, dan perintah itu menyebutkannya.
  `libpcre2-8-0` tidak dikembalikan ke versi Ubuntu, sehingga pembaruan keamanannya tetap berasal dari sumber tersebut.
- **PHP yang Anda pasang sendiri di server** (`php8.*`) diperbarui dari sumber yang sama. `libapache2-mod-php` dapat terhapus
  oleh pembaruan tersebut.
- **Pembaruan keamanan otomatis** menggunakan unattended-upgrades dari Ubuntu. Jika fitur ini sudah aktif, installer
  memastikan dua hal termasuk di dalamnya: pembaruan keamanan Ubuntu, yang tidak disertakan dalam image sebagian penyedia
  VPS, dan paket PHP. Pengaturannya ada di `/etc/apt/apt.conf.d/52shiplite-upgrades`. Berkas milik Ubuntu tidak diubah. Di
  server tersebut, paket dapat mulai terpasang secara otomatis setelah Shiplite diperbarui.
  - **Memeriksa:** jalankan `sudo shiplite check`. Jika tertulis `Pembaruan keamanan otomatis mati`, atau pembaruan keamanan
    tidak termasuk, jalankan perintah pada baris `perbaiki:`. Untuk `App <nama> masih memakai PHP lama`, jalankan
    `sudo shiplite restart <nama>`.
  - **Menonaktifkan:** jalankan perintah berikut. Installer tidak mengaktifkannya lagi. Setelah itu, pembaruan keamanan
    menjadi tanggung jawab Anda.

    ```bash
    echo 'APT::Periodic::Unattended-Upgrade "0";' | sudo tee /etc/apt/apt.conf.d/99tanpa-pembaruan-otomatis
    ```

    Untuk mengaktifkannya lagi, hapus berkas tersebut terlebih dahulu. Selama berkas itu ada, perintah pada baris `perbaiki:`
    tidak berpengaruh.

    ```bash
    sudo rm /etc/apt/apt.conf.d/99tanpa-pembaruan-otomatis
    ```
- **Python 3.13 dari PPA Canonical:** hapus PPA tersebut sebelum meningkatkan rilis Ubuntu (saran Canonical).
- Node milik platform (NodeSource, `/usr/bin/node`) terpisah dari runtime aplikasi dan selalu terpasang.

## 12. Ruang: beberapa orang di satu server

Setiap ruang memiliki aplikasi, sambungan GitHub, token Cloudflare, dan penyimpanan cadangan sendiri. Server baru hanya
memiliki **ruang utama**. Nama aplikasi tetap unik di seluruh server. `<ruang>` di bawah ini adalah nama atau ID ruang.

```
sudo shiplite space list                         ruang, pemakaian, jatah, aplikasi, dan aplikasi yang perlu dimulai ulang
sudo shiplite space add "Toko Budi"              ruang baru, tanpa jatah
sudo shiplite panel-user add budi member <ruang>   kode untuk anggota baru (panel mengenal ruang baru dalam satu menit)
sudo shiplite space rename <ruang> <nama>
sudo shiplite space limit <ruang> --ram <MB> --disk <MB>   keduanya wajib; --no-limit menghapus batasnya
sudo shiplite space freeze | unfreeze <ruang>
sudo shiplite space move <nama app> <ruang>
sudo shiplite space remove <ruang> [--without-backup]
sudo shiplite space domain allow | disallow <ruang> <domain>
```

`--space <ruang>` berlaku untuk `register`, `github-link`, `dns-*`, dan `backup-*`. Tanpa opsi tersebut, perintah yang
menyebutkan aplikasi menggunakan ruang aplikasi itu, dan perintah lain menggunakan ruang utama. Hanya `backup-run` (jadwal
malam) yang memproses semua ruang. `shiplite list` menampilkan kolom **RUANG** jika ada beberapa ruang.

- **Jatah** bersifat opsional. Cara kerjanya dijelaskan di bagian 3 (Jatah per ruang).
- **Membekukan** adalah tindakan darurat: semua yang berjalan di ruang tersebut langsung dihentikan, termasuk perintah dan
  deployment yang sedang berjalan. Yang harus selesai terlebih dahulu hanya pekerjaan lain pada ruang yang sama (membekukan,
  mencairkan, menghapus) dan pemindahan aplikasi dari atau ke ruang itu. Penghapusan ruang lain tidak ditunggu. Setelah ruang
  dibekukan, aplikasinya tidak dimulai saat boot, situsnya menjawab dengan kode 503, dan permintaan baru untuk deployment,
  mulai ulang, perintah, serta pemulihan ditolak. Data dipertahankan, dan pencadangan malam tetap berjalan. Ruang utama tidak
  dapat dibekukan atau dihapus.
  - Aplikasi yang sedang diproses oleh pekerjaan lain sudah berhenti, tetapi langkah terakhir pembekuannya menunggu paling
    lama 10 menit. Jika perintah melaporkan bahwa pembekuan belum selesai, bekukan sekali lagi.
  - Pencadangan yang sedang berjalan diselesaikan. Pemulihan yang sudah mulai mengganti data juga diselesaikan, tetapi
    aplikasinya tidak dijalankan.
  - Deployment yang terhenti dikembalikan ke versi sebelumnya. Log deployment juga memuat penyebab aslinya. Perintah
    `release` yang terhenti dapat meninggalkan database aplikasi dalam keadaan yang baru berubah sebagian.
  - Aplikasi yang ruangnya tidak dapat ditentukan (`app.json` rusak) ikut berhenti jika berjalan di ruang itu. Log menyebutkan
    namanya. Perbaiki, lalu mulai ulang aplikasi tersebut secara manual, karena pencairan tidak menjalankannya.
- **Mencairkan** menjalankan kembali semua yang sebelumnya berjalan, dengan layanan dan worker dari versi yang aktif.
  Pencairan ditolak selama pemindahan aplikasi keluar dari ruang tersebut belum selesai. Jalankan pemindahan itu sekali lagi
  terlebih dahulu.
- **Memindahkan aplikasi** membawa data, variabel, dan kunci deployment, lalu memulai ulang aplikasi tersebut satu kali.
  Cadangan lama tetap berada di penyimpanan lama, sedangkan pencadangan berikutnya menggunakan penyimpanan dan kunci ruang
  tujuan. Jika GitHub App ruang tujuan tidak dapat membuka repositorinya, hubungan dengan repositori itu dilepas. Jika token
  Cloudflare ruang tujuan tidak dapat melihat zone-nya, domainnya menjadi manual. Izin untuk menggunakan agent
  (`agent-access`) dicabut. Berikan lagi jika memang diperlukan. Akibat pemindahan ditampilkan sebelum Anda menyetujuinya.
  - **Database** yang hanya digunakan oleh aplikasi tersebut ikut pindah: isi, kata sandi, batas koneksi, pilihan cadangan,
    dan database sebelumnya tidak berubah. Pemindahan ditolak jika database itu juga digunakan oleh aplikasi lain (namanya
    disebutkan), atau sedang dibuat, dihapus, dipulihkan, atau diganti. Jika nama tampilannya sudah digunakan di ruang
    tujuan, nama tersebut diberi angka, misalnya `toko_2`. Nama database di servernya tidak berubah. Ukurannya dihitung dalam
    jatah disk ruang tujuan.
  - **Cadangan database** yang lama tetap berada di penyimpanan ruang asal, di `databases/<id>/` (ruang utama) atau
    `spaces/<id ruang asal>/databases/<id>/`, dan tidak ditampilkan di ruang mana pun. Cadangan tersebut ditampilkan lagi
    jika aplikasi dipindahkan kembali. Cadangan pertama di ruang tujuan dibuat pada malam berikutnya, jika penyimpanannya
    sudah diatur.
  - Pemindahan yang terputus tidak menggandakan atau menghilangkan database. Jalankan pemindahan yang sama sekali lagi,
    termasuk sebelum memasang versi yang lebih lama.
  - Aplikasi yang dilepas dari sebuah database tetapi masih menyimpan kata sandinya di variabel tetap dapat menggunakan
    database itu setelah pindah. Selama keadaan itu berlangsung, database tersebut tidak dihapus dari ruang asal, meskipun
    masa simpannya sudah habis, dan permintaan untuk menghapus database atau ruang asalnya ditolak. Nama aplikasinya hanya
    tercantum di log sistem: `journalctl -t shiplite`.
- **Menghapus ruang** membekukan ruang tersebut, membuat cadangan terakhir, lalu menghapus aplikasi beserta datanya,
  sambungan, dan log pekerjaannya. Berbeda dengan pembekuan, penghapusan ditolak selama pekerjaan panel lain berjalan,
  kecuali perintah aplikasi dan pembekuan di ruang lain. Berkas cadangan di bucket, repositori, GitHub App, catatan DNS yang
  tidak dibuat oleh Shiplite, dan akun panel tidak dihapus.
  - **Cadangan terakhir** harus memuat semua berkas di `shared/` dan variabel setiap aplikasi. Jika pencadangan gagal atau
    ada yang tidak termasuk, tidak ada yang dihapus dan ruang tersebut tetap beku. Yang sering tidak termasuk adalah folder
    yang tidak disebutkan di `backup`, salinan `*.sebelum-restore-*` dari pemulihan, dan variabel jika pencadangan `.env`
    dinonaktifkan. Lengkapi `backup` atau hapus salinan tersebut, atau gunakan `--without-backup`.

    Berkas yang dibuat ulang secara otomatis tidak dihitung, yaitu `.frankenphp` dari aplikasi PHP sebelum 0.6.1, serta
    cache, sesi, dan log di `storage/` jika versi yang aktif memiliki berkas `artisan` (Laravel). Database SQLite di folder
    itu tetap dihitung sebagai data. Aplikasi tanpa versi aktif tidak mendapat pengecualian.
  - **Variabel** tidak dapat diubah selama penghapusan berjalan, agar cadangan terakhir tetap lengkap.
  - **Catatan DNS** yang tidak dapat dihapus, atau yang dibiarkan karena zone-nya mengarah ke server lain, disebutkan per
    aplikasi di log. Hapus catatan tersebut secara manual di Cloudflare jika tidak digunakan oleh server lain.
  - **Jika penghapusan terputus,** jalankan sekali lagi. Pesannya di panel menyebutkan apakah penghapusan sudah dimulai.
  - **Secret `DEPLOY_*`** dapat tertinggal di repositori jika penghapusan dihentikan tepat setelah sebuah aplikasi terhapus.
    Kuncinya sudah tidak berlaku. Hapus secret tersebut secara manual di GitHub.
- **Batas waktu dari panel:** 3 jam untuk menghapus ruang, atau 12 jam jika ruang tersebut memiliki database; 30 menit untuk
  membekukan, mencairkan, dan memindahkan aplikasi. Dari terminal, tidak ada batas waktu.
- **Domain** yang sama dengan milik ruang lain, induknya, atau subdomainnya ditolak saat didaftarkan dan saat deployment.
  Tanpa aturan ini, orang lain dapat memasang halaman palsu di subdomain Anda. Dua subdomain yang setingkat
  (`toko.example.com` dan `blog.example.com`) tetap diperbolehkan. Pengelola dapat mengizinkan domain di atas atau di bawah
  domain ruang lain melalui halaman ruang tersebut atau dengan `space domain allow`. Domain yang sama persis tidak dapat
  digunakan oleh dua ruang. Akhiran umum seperti `co.id`, `web.id`, dan `co.uk` tidak dapat menjadi domain aplikasi, termasuk
  di server yang tidak dibagi. Daftarnya hanya memuat akhiran yang lazim.
- **Satu database hanya dapat tercatat satu kali di server ini,** termasuk database di layanan lain (`db connect`). Jika
  penolakannya tidak terduga, pengelola server mencari catatan tersebut di ruang lain (`db list --space <ruang>`) dan
  mengeluarkannya dari daftar dengan `db remove <nama> --space <ruang>`. Database di layanan lain itu sendiri tidak dihapus.
- **Mode DNS** disimpan per ruang, paling banyak 500 domain di setiap ruang. Jika beberapa ruang memilih mode untuk domain
  yang sama, yang berlaku adalah pilihan ruang yang melayani domain tersebut.
- **Galat `caddy validate`** di log aplikasi hanya memuat baris tentang situs aplikasi itu. Pesan selengkapnya ada di
  `journalctl -t shiplite`.

**Batasan:** root dapat melihat semua ruang; aplikasi dapat menghubungi port aplikasi lain di `127.0.0.1`; jatah disk diukur,
tetapi tidak dikunci; dan semua ruang menggunakan satu alamat IP. Penjelasan selengkapnya tersedia di
[Berbagi server](../docs/sharing.md).

`space freeze`, `unfreeze`, `move`, dan `remove` yang dijalankan dari terminal juga ditampilkan di daftar proses panel milik
pengelola, dan menahan pekerjaan lain seperti jika dijalankan dari panel. `freeze` hanya menahan pekerjaan lain pada ruang
yang sama dan pemindahan aplikasi dari atau ke ruang tersebut.

## Pengembangan

```bash
npm test     # node --test: manifest, render, deployment/rollback di folder sementara, CLI, pencadangan
             # (enkripsi, retensi, snapshot SQLite yang sebenarnya, pemulihan, SigV4 dicocokkan dengan botocore),
             # validasi Caddyfile dan situs statis yang benar-benar disajikan oleh image caddy:2 (jika Docker tersedia)
```

Engine tidak memiliki dependensi npm. Kode server berada di `lib/` (ESM + JSDoc), perintah di `bin/`, dan skrip penyiapan di
`setup/`.
