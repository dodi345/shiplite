# Shiplite Fase 1b: Panel lewat tunnel (rancangan teknis)

Status: **disetujui pemilik 2026-12-22** ("oke gas"; terowongan SSH: opsi (a)). Rencana kerja:
`docs/superpowers/plans/2026-12-22-shiplite-fase-1b-tunnel.md`. Rilis sasaran:
`v0.3.0`, setelah `v0.2.0` (Fase 1) dirilis apa adanya. Induk: Fase 1 "Pasang dan masuk"
(`docs/roadmap/2026-12-21-fase-1-pasang-dan-masuk.md`).

## Tujuan

Server baru: di akhir instalasi pengguna mendapat **alamat panel lewat Cloudflare quick tunnel**
(`https://<acak>.trycloudflare.com`), bukan `https://<IP server>`. Setiap kali tunnel mati atau alamatnya berganti,
**pengguna selalu diberi tahu** lewat jalur yang tidak bergantung pada alamat lama.

Kenapa (pemilik, 2026-12-22): alamat panel tidak memakai IP server. Bacaan saya: halaman login panel tidak lagi ada di
alamat IP yang disapu pemindai internet; alamat tunnel acak dan tidak terdaftar di mana pun.

**Bukan tujuan Fase 1b:**
- Tunnel bernama (akun Cloudflare, hostname tetap). Pengguna yang punya domain memakai pintu domain + Access yang sudah
  ada di Fase 1.
- Memindahkan app (bukan panel) ke tunnel atau menutup port 80/443. App tetap lewat Caddy seperti sekarang.
- Proteksi email bawaan quick tunnel (`--allowed-mail`, cloudflared ≥ 2026.9.2). Dicatat sebagai pilihan nanti
  (lihat Risiko).
- Saluran pemberitahuan baru selain Telegram (email, webhook).

**Anti-tujuan** (gagal walaupun secara teknis jalan):
- Pengguna kehilangan jalan masuk ke panel karena alamat berganti dan tidak ada yang memberi tahu.
- Panel lewat tunnel lebih lemah dari pintu IP Fase 1: password + 2FA, batas percobaan, cookie perangkat tepercaya,
  batas body 64 KB tetap berlaku.
- Lalu lintas tunnel dianggap pintu `local` (SSH tunnel). Pintu `local` punya hitungan jeda sendiri dan cookie tanpa
  `Secure`; kalau tunnel jatuh ke kelas ini, penyerang dari internet mendapat perlakuan jalur SSH.
- RAM terpakai Shiplite saat diam melewati 100 MB.
- Instalasi gagal atau macet karena Cloudflare tidak bisa dihubungi.

## Keadaan sekarang (hasil pemeriksaan)

- **Pintu panel (Fase 1):** `domain` dan `ip`, diatur di `/etc/shiplite/panel.json`
  (`{version:2, ip, ipOpen, domain, access, ipTls}`). Engine menurunkan tiga file: situs Caddy `_panel.caddy`,
  `global.d/panel.caddy` (`default_sni`), dan `doors.json` untuk panel (`engine/lib/panel.js`, `applyPanel`). Setiap blok
  situs menimpa `X-Shiplite-Entry` (`domain`/`ip`) dan `X-Real-IP {client_ip}`, serta membatasi body 64 KB
  (`renderPanelSite`). Panel menganggap header lain atau tanpa header sebagai `local` (`panel/src/http/app.ts`).
- **Server baru:** bootstrap membuka pintu IP, menunggu sertifikat IP (maks 90 detik), lalu mencetak alamat dan kode
  setup (`engine/setup/bootstrap.sh`, `finish`).
- **Pemberitahuan:** panel sudah bisa mengirim Telegram (`panel/src/notify.ts`, `TELEGRAM_BOT_TOKEN`,
  `TELEGRAM_CHAT_ID`), diisi lewat terminal (`panel/src/cli/telegram.ts`). Monitor berjalan di dalam panel
  (`panel/src/monitor/monitor.ts`). Sebelum Telegram diisi, tidak ada saluran pemberitahuan.
- **Panel tidak memakai SSE** (diperiksa: tidak ada `text/event-stream`/`streamSSE` di `panel/src`).
- **Quick tunnel (dokumentasi Cloudflare, 2026-12):**
  - tanpa akun dan tanpa domain; hostname acak `*.trycloudflare.com`, **berganti setiap kali tunnel dibuat** (restart
    cloudflared = alamat baru);
  - "untuk testing dan pengembangan", tanpa jaminan uptime;
  - maksimal 200 request bersamaan per tunnel (lebih dari itu `429`); tidak mendukung SSE;
  - tidak jalan kalau ada `config.yaml` di folder `.cloudflared` milik user yang menjalankannya.
- **Membaca alamat dari mesin itu sendiri:** server metrics cloudflared punya endpoint `GET /quicktunnel` yang
  mengembalikan `{"hostname":"<host>"}` (`metrics/metrics.go` di repo cloudflared). Dengan `--metrics 127.0.0.1:<port>`
  endpoint ini hanya bisa dibaca dari server itu sendiri.

## Pendekatan yang dipertimbangkan

1. **Quick tunnel jadi pintu utama server baru, pintu IP tetap ada tapi tertutup sebagai cadangan.** *(Dipilih
   pemilik.)* Tidak butuh akun. Kalau tunnel tidak bisa hidup saat instalasi, pintu IP dibuka otomatis supaya
   pengguna tidak terjebak. Kode pintu IP Fase 1 yang sudah diuji tetap dipakai.
2. **Quick tunnel menggantikan pintu IP sepenuhnya.** Kode lebih sedikit, tapi kalau Cloudflare tidak terjangkau dari
   server (jaringan penyedia, gangguan Cloudflare), satu-satunya jalan masuk tinggal SSH tunnel. Ditolak karena
   melanggar anti-tujuan "instalasi gagal karena Cloudflare".
3. **Tunnel bernama dengan akun Cloudflare.** Hostname tetap, tapi butuh akun dan domain di Cloudflare; pengguna yang
   punya keduanya sudah dilayani pintu domain + Access. Ditolak untuk Fase 1b.

## Keputusan

### 1. Pintu ketiga: `tunnel`

- `panel.json` naik ke `version: 3` dengan kolom baru `tunnel: boolean` (default `false`; server lama dimigrasi dengan
  `tunnel: false`). Alamat tunnel **tidak** disimpan: sumber kebenarannya cloudflared (`/quicktunnel`), karena alamat
  bisa berganti kapan saja tanpa engine tahu.
- cloudflared tidak pernah menembak panel langsung. Ia meneruskan ke **situs Caddy khusus yang hanya mendengar di
  loopback** (port tetap `127.0.0.1:461`, plain HTTP), yang menimpa `X-Shiplite-Entry tunnel`, mengisi
  `X-Real-IP` dari `Cf-Connecting-IP`, dan memakai batas body 64 KB yang sama. Situs ini ditulis `renderPanelSite`
  hanya kalau `tunnel: true`. (Proses lain di server yang memanggil port ini bisa memalsukan IP; itu tidak lebih kuat
  dari menembak `127.0.0.1:4600` langsung, yang sudah mungkin hari ini.)
- Panel: `Entry` bertambah `tunnel`. Perlakuannya sama dengan `ip`: hanya dibuka kalau pintunya aktif, Access tidak
  dicek, cookie `Secure`, batas percobaan dan jeda **kelas remote** (bukan `local`). Origin yang diterima untuk pintu
  `tunnel` adalah `https://<hostname saat ini>`; panel membaca hostname dari `/quicktunnel` (disimpan di memori,
  disegarkan saat berubah) karena alamat bisa berganti tanpa `doors.json` ditulis ulang. `doors.json` mendapat
  `tunnel: boolean` dan alamat metrics.
- Peringatan dashboard: "pintu tunnel terbuka" kalau `tunnel` aktif dan Access juga aktif, sama seperti pintu IP.

### 2. Terowongan SSH selalu bisa masuk *(keputusan pemilik, 2026-12-22)*

- Request tanpa `X-Shiplite-Entry` (pintu `local`: terowongan SSH `ssh -L 4600:127.0.0.1:4600 …` lalu
  `http://localhost:4600`, atau proses lain di server yang menembak `127.0.0.1:4600`) **selalu diterima**, apa pun
  pintu yang terbuka, termasuk `/setup`. Ini mengubah aturan Fase 1 (dulu: `local` ditolak selama pintu IP tertutup).
- Alasan: jalan darurat tidak boleh membuka apa pun ke internet. Kalau tunnel mati atau alamatnya belum diketahui,
  pengguna masuk lewat SSH, bukan lewat `panel-ip on`.
- Yang tetap berlaku untuk `local`: password + 2FA, batas percobaan (semua request `local` berbagi satu kunci IP, jadi
  5 gagal per 15 menit untuk seluruh jalur lokal), jeda per username kelas `local`, origin `http://localhost:4600`, cookie
  tanpa `Secure` (HTTP lokal). Access tidak dicek (sama seperti Fase 1 untuk jalur ini).
- Harga yang diterima: app di server yang dibobol bisa membuka halaman login panel tanpa Access, tapi tetap terhalang
  password + 2FA dan jeda per username. Batas 5 per 15 menit **tidak** menahannya selama pintu tunnel atau IP terbuka:
  proses lokal bisa memanggil 4600 langsung dengan `X-Shiplite-Entry` dan `X-Real-IP` palsu, jadi tiap percobaan
  terhitung sebagai IP lain (juga di audit). Ia juga bisa menghabiskan batas `local` sehingga jalur SSH tertahan. Pemilik
  tetap punya pintu domain/tunnel dan `sudo shiplite panel-user reset`. *(dikoreksi 2026-12-22 setelah review keamanan)*
- Pesan akhir instalasi dan `panel-url` mencetak perintah terowongan SSH sebagai jalan cadangan.

### 3. Layanan cloudflared

- Paket `cloudflared` dari repo apt resmi Cloudflare (sama seperti Caddy dari repo-nya sendiri), dipasang oleh
  `install.sh` di semua server supaya `panel-tunnel on` selalu bisa dipakai. Paket yang terpasang tapi tidak jalan
  tidak memakan RAM.
- Unit `shiplite-tunnel.service`: `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:461 --metrics
  127.0.0.1:462`, user sistem khusus tanpa `config.yaml`, `Restart=always`, aktif hanya kalau
  `tunnel: true`. Update cloudflared lewat `apt upgrade`, bukan auto-update bawaannya
  (koreksi 2026-12-22: `unattended-upgrades` bawaan Ubuntu tidak mencakup repo Cloudflare).
- Gagal memasang paket cloudflared (repo Cloudflare tidak terjangkau) **tidak menggagalkan instalasi**: langkah itu
  mencetak peringatan, server baru memakai pintu IP seperti Fase 1, dan `periksa` menandainya. *(keputusan penulis)*
- Port 461 dan 462 sengaja di bawah 1024: kernel menolak app yang mencoba memakainya, jadi app tidak bisa memalsukan
  alamat panel (metrics) atau menahan Caddy (situs loopback). Hanya Caddy dan unit tunnel yang punya
  `CAP_NET_BIND_SERVICE`; manifest app memang sudah menolak port di bawah 1024. Asumsi:
  `net.ipv4.ip_unprivileged_port_start` tetap bawaan (1024); server yang menurunkannya ke 462 atau kurang kehilangan
  perlindungan ini, dan `periksa` tidak mengeceknya. *(diubah 2026-12-22 setelah review keamanan; semula 4601/4602)*

### 4. Perintah dan default

- `sudo shiplite panel-tunnel on|off`: menyalakan/mematikan pintu tunnel (situs Caddy + layanan). `on` menunggu
  hostname muncul (maks 60 detik) lalu mencetaknya.
- `sudo shiplite panel-url`: mencetak semua alamat panel yang aktif saat ini (domain, tunnel, IP) atau "tidak ada
  pintu terbuka". Hanya membaca.
- **Server baru (bootstrap):** pintu tunnel dibuka, pintu IP tertutup. Kalau hostname tidak muncul dalam 60 detik,
  bootstrap membuka pintu IP (alur Fase 1) dan mencetak satu baris alasannya. Variabel uji
  `SHIPLITE_PANEL_TUNNEL=off` memaksa jalur IP di CI.
- **Access dinyalakan** (dashboard atau `panel-deploy --access-*`): pintu tunnel ditutup otomatis, sama seperti pintu
  IP di Fase 1. Pintu domain + Access tetap jalan utama pemilik yang punya domain.
- **Server lama yang di-update:** `tunnel: false`, tidak ada yang berubah.
- Dashboard "Pintu masuk": status pintu tunnel, alamat saat ini, tombol buka/tutup (lewat agent, op baru
  `panel-tunnel`).

### 5. Memberi tahu pengguna

Setiap jalur di bawah tidak bergantung pada alamat lama:

1. **Akhir instalasi** (terminal):
   ```
   Panel      https://<acak>.trycloudflare.com
   Kode setup XXXX-XXXX (berlaku 60 menit)
   Alamat ini bisa berganti. Lihat lagi: sudo shiplite panel-url
   Cadangan   ssh -L 4600:127.0.0.1:4600 <user>@<ip>  lalu buka http://localhost:4600
   ```
2. **Setiap login SSH:** satu baris (`/etc/update-motd.d/`) berisi alamat panel saat ini, atau
   `! Tunnel panel mati. Cek: sudo shiplite periksa`. Dibaca dari `/quicktunnel` dengan batas waktu pendek supaya login
   SSH tidak tertahan.
3. **Telegram** (kalau sudah diisi), dikirim monitor panel:
   - "Alamat panel berganti: https://…" saat hostname berubah;
   - "Tunnel panel mati sejak HH:MM" setelah tunnel tidak menjawab dua pemeriksaan berturut-turut;
   - "Tunnel panel pulih: https://…" saat kembali.
   Pemberitahuan ini dikirim dari server ke Telegram, jadi tetap sampai walaupun tunnel mati.
   Alamat terakhir yang sudah diumumkan disimpan di database panel, jadi restart dan reboot (panel dan cloudflared
   sama-sama mulai ulang) tetap menghasilkan pesan "berganti" kalau alamatnya beda. Kalau Telegram baru diisi
   belakangan, alamat saat itu dikirim sekali. *(keputusan penulis)*
4. **`sudo shiplite periksa`:** pemeriksaan baru "Tunnel panel jalan: https://…" (✓) atau ✗ dengan saran
   `sudo systemctl restart shiplite-tunnel`.
5. **Setelah setup admin**, halaman Pintu masuk dan pesan akhir setup menyarankan mengisi Telegram supaya pemberitahuan
   alamat sampai ke HP.

Kalau panel sendiri mati, Telegram tidak terkirim (sama seperti alert lain hari ini); baris login SSH dan
`panel-url` tetap jalan karena dibaca langsung dari cloudflared.

### 6. Keamanan

- Lapisan login sama dengan pintu IP (password + 2FA, batas per IP/64, jeda per username kelas remote, perangkat
  tepercaya, body 64 KB, `sameOrigin`).
- HTTPS berakhir di Cloudflare: password dan kode 2FA melewati Cloudflare. Dicatat di README.
- Alamat tunnel acak dan memakai sertifikat wildcard Cloudflare, jadi tidak muncul di log Certificate Transparency.
  Ini mengurangi pemindaian, bukan pengganti login.
- IP pengunjung dari `Cf-Connecting-IP` hanya dipercaya di situs loopback tunnel.

### 7. Uji

- Engine: render situs tunnel (teks persis + validasi Caddy di Docker), migrasi `panel.json` v2→v3, `panel-tunnel`,
  `panel-url`, port cadangan, pemeriksaan `periksa` baru, fallback bootstrap ke pintu IP.
- Panel: pintu `local` diterima saat semua pintu tertutup (termasuk `/setup`), dan tetap kena batas percobaan.
- Panel: pintu `tunnel` (gate, origin dari hostname yang berubah, kelas remote untuk jeda, cookie `Secure`), monitor
  mengirim tiga pesan Telegram (berganti, mati setelah 2 kali, pulih) dengan `/quicktunnel` palsu.
- CI `install-test`: instalasi satu baris dengan tunnel sungguhan dari runner GitHub, login e2e lewat alamat tunnel,
  dan uji RAM dengan cloudflared berjalan. Kalau Cloudflare menolak membuat tunnel, ulang sekali; gagal lagi = job
  gagal dengan pesan jelas. Jalur IP tetap diuji dengan `SHIPLITE_PANEL_TUNNEL=off`.
- Gate B di server pemilik: `panel-tunnel on` → login lewat alamat tunnel → `systemctl restart shiplite-tunnel` →
  Telegram "alamat berganti" sampai → `panel-tunnel off`.

## Urutan kerja

1. Spike: ukur RAM cloudflared quick tunnel saat diam (runner GitHub atau server pemilik dengan izin), cek
   `/quicktunnel` dan perilaku restart. Kalau RAM membuat total > 100 MB, berhenti dan bawa ke pemilik.
2. Engine: `panel.json` v3, situs loopback, unit + paket cloudflared, `panel-tunnel`, `panel-url`, port cadangan.
3. Panel: pintu `tunnel`, hostname dari `/quicktunnel`, dashboard Pintu masuk, monitor + Telegram.
4. Bootstrap: tunnel default + fallback IP + pesan akhir; baris login SSH; `periksa`.
5. CI, README, versi `0.3.0`.

## Butuh dari pemilik

- Persetujuan dokumen ini.
- Izin Gate B di server produksi (sama seperti Fase 1).
- Telegram di server produksi sudah terisi untuk uji pemberitahuan (cek saat Gate B).

## Selesai kalau

- Instalasi satu baris di runner CI mencetak alamat tunnel dan login e2e lewat alamat itu berhasil.
- Restart cloudflared menghasilkan alamat baru, dan Telegram + baris login SSH + `panel-url` menunjukkan alamat baru.
- RAM terpakai saat diam (Caddy + panel + cloudflared) < 100 MB di CI.
- Tidak ada temuan Critical/Important terbuka dari review akhir dan review keamanan.

## Risiko

- **Quick tunnel resminya untuk testing.** Cloudflare bisa mengubah atau membatasinya. Mitigasi: pintu IP tetap ada
  (`panel-ip on`) dan SSH tunnel selalu jalan; Shiplite tidak pernah bergantung pada tunnel sebagai satu-satunya jalan.
- **Alamat sering berganti** (reboot, update cloudflared). Mitigasi: empat jalur pemberitahuan di atas.
- **Pemberitahuan sebelum Telegram diisi** hanya lewat SSH. Diterima: pengguna Shiplite selalu punya SSH.
- **RAM.** Diukur di spike sebelum kode lain ditulis.
- **Pilihan nanti:** `--allowed-mail` (PIN ke email sebelum halaman login) sebagai lapisan tambahan; mengubah daftar
  email membuat tunnel baru (alamat berganti).

## Diserahkan ke pembangun

Nomor port metrics, nama user sistem cloudflared, teks persis pesan (bahasa Indonesia, gaya Fase 1), interval monitor
memeriksa `/quicktunnel` (mengikuti interval monitor yang ada), cara panel menyegarkan hostname (polling ringan atau
saat request tunnel datang dengan Host yang belum dikenal; Host tidak boleh dipercaya tanpa dicocokkan ke
`/quicktunnel`).
