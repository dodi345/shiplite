# Panel Shiplite

Panel untuk app di Shiplite (engine: [../engine/README.md](../engine/README.md)):

- **Dashboard:** RAM, swap, disk, load, uptime, update yang menunggu, tanda perlu reboot, dan status tiap app
  (RAM/CPU, restart otomatis, health check, versi + link commit, waktu deploy).
- **Aksi:** restart, rollback, dan ubah env. Env hanya menampilkan nama variabel, nilainya tidak pernah; menyimpan
  perubahan langsung me-restart app dan menjalankan health check. Kalau restart gagal,
  nilai lama otomatis dikembalikan dan app di-restart lagi (engine sebelum Shiplite: nilai baru tetap tersimpan).
- **Log per app**, dan **audit** semua login dan aksi.
- **Riwayat 7 hari** (dicatat tiap menit): grafik CPU, RAM, swap, disk, RAM tiap app, waktu respons health
  check, dan uptime per app.
- **Peringatan** ke Discord (opsional; Telegram juga bisa) + halaman Peringatan: app mati, crash, deploy gagal/rollback, RAM/disk
  hampir habis, sertifikat HTTPS hampir habis atau bermasalah, agent tidak bisa dihubungi. Ringkasan harian.
- **Heartbeat** ke Healthchecks.io (opsional): kalau seluruh VM mati, Healthchecks.io yang memberi tahu.

Stack: Hono + React (Vite) + SQLite bawaan Node (`node:sqlite`), satu proses Node (~40–60 MB RAM), tanpa library grafik.

## Keamanan

Panel ini bisa merestart app dan mengubah env, jadi dijaga berlapis:

1. **Pintu masuk.** Panel hanya mendengar di `127.0.0.1:4600`; yang membukanya ke internet adalah Caddy, lewat
   **pintu tunnel** (`https://<acak>.trycloudflare.com`, bawaan server baru; cloudflared meneruskan ke situs Caddy di
   loopback), **pintu IP** (`https://<ip-server>`, cadangan), dan **pintu domain** (opsional). Tiap situs Caddy menimpa
   header `X-Shiplite-Entry`, dan panel menentukan pintu dari header itu, bukan dari `Host`, jadi pengunjung tidak
   bisa memalsukannya. Request tanpa header (terowongan SSH, proses lain di server) adalah **pintu lokal** dan selalu
   diterima, apa pun pintu yang terbuka; password, 2FA, dan batas percobaan tetap berlaku. Lewat tunnel, HTTPS
   berakhir di Cloudflare, jadi password dan kode 2FA melewati Cloudflare.
2. **Cloudflare Access** (opsional) di depan pintu domain. Kalau dinyalakan, panel memverifikasi token Access
   (`Cf-Access-Jwt-Assertion`, RS256: tanda tangan, `aud`, `iss`, `exp`) di **setiap** request lewat pintu domain,
   dan **pintu IP dan tunnel ditutup**. Darurat: `sudo shiplite panel-ip on` atau `panel-tunnel on` membukanya lagi
   (tetap wajib password dan 2FA; dashboard menampilkan peringatan).
3. **Login panel:** password (scrypt) + **2FA TOTP**. Kode 2FA tidak bisa dipakai ulang, dan 5 kali gagal per IP
   dalam 15 menit = diblokir (IPv6 dihitung per prefiks /64). Gagal berulang untuk satu username memberi jeda (maks 30
   detik); browser yang pernah berhasil login (cookie perangkat `shiplite_device`, 180 hari) dan terowongan SSH dihitung
   terpisah, jadi penebak password dari internet tidak bisa mengunci pemilik. Browser baru lewat internet tetap ikut jeda.
   Body request API maksimal 64 KB. Admin pertama dibuat dengan kode setup sekali pakai dari CLI di server (halaman `/setup` hanya aktif selama belum ada admin).
4. **Sesi:** token acak di cookie `HttpOnly`, `Secure`, `SameSite=Strict`; database hanya menyimpan hash-nya; berlaku 12 jam.
5. **Request yang mengubah data** wajib `Origin` pintu yang dipakai (`https://<alamat tunnel saat ini>`, `https://<ip>`,
   `https://<domain>`, atau `http://localhost:4600` lewat terowongan SSH) dan body JSON. Rollback wajib mengetik nama
   app.
6. **Panel tidak jalan sebagai root.** Aksi lewat agent Shiplite (socket `/run/shiplite/agent.sock`,
   grup `platform-agent`) yang hanya mengenal: list, status, logs, restart, rollback, env-keys, env-set, env-unset, panel-doors, panel-domain, panel-access, panel-ip, panel-tunnel.
   Tidak ada perintah bebas, dan tidak ada operasi yang membaca nilai env.
7. **CSP ketat** (`default-src 'self'`, tanpa inline script/style), `X-Frame-Options: DENY`, `Cache-Control: no-store`
   untuk API.

## Setup di server

Panel ikut paket Shiplite dan dipasang otomatis oleh installer satu baris (lihat [../README.md](../README.md)): panel
terdaftar, diberi akses agent, dan dibuka di alamat tunnel (atau `https://<ip-server>` kalau tunnel tidak bisa dipakai).
Tidak ada `.env` yang harus diisi untuk pintu masuk. Pengaturan pintu (tunnel, IP, domain, Access) disimpan engine di
`/etc/shiplite/panel.json`, lalu diturunkan ke situs Caddy dan ke `doors.json` yang dibaca panel (`PANEL_DOORS_FILE`;
dibaca ulang tiap isinya berubah, tanpa restart). Alamat tunnel tidak disimpan: panel dan engine membacanya langsung
dari cloudflared, karena alamat itu bisa berganti.

1. **Admin + 2FA:** installer mencetak alamat dan kode setup sekali pakai (berlaku 60 menit). Buka alamat itu di
   browser, masukkan kode, pilih username dan password (min. 12 karakter), pindai QR di aplikasi authenticator, dan
   konfirmasi satu kode 2FA. Kode hilang atau kedaluwarsa:
   ```bash
   sudo shiplite panel-setup-code
   ```
   (mencetak alamat dan kodenya; menunggu tunnel sampai 60 detik, atau sertifikat IP sampai 90 detik). Tambah atau atur ulang
   user: `sudo shiplite panel-user add <nama>` / `sudo shiplite panel-user reset <nama>` (mencetak kode dan alamat `/setup`-nya).
   Di balik layar semuanya memanggil CLI panel: `node dist/cli/setup-code.js first | add <nama> | reset <nama>`.
2. **Domain dan Cloudflare Access (opsional):** dari **Pengaturan → Pintu masuk** di dashboard, atau lewat terminal:
   ```bash
   sudo shiplite panel-deploy --domain panel.example.com --access-team <tim> --access-aud <AUD tag>
   ```
   Buat dulu aplikasi Access (Zero Trust → Access → Applications → Self-hosted, domain panel, policy Allow untuk email
   kamu) dan salin **Application Audience (AUD) Tag** serta nama tim. Setelah Access aktif pintu IP dan tunnel ditutup.
3. **Memperbarui panel:** `sudo shiplite panel-deploy` (pengaturan pintu tersimpan), atau jalankan lagi perintah
   installer satu baris; keduanya memasang ulang panel dari paket terpasang.
4. **Alamat panel saat ini:** `sudo shiplite panel-url` (juga tampil di setiap login SSH). Pintu tunnel dibuka dan ditutup
   dengan `sudo shiplite panel-tunnel on|off`.
5. **Darurat:** terowongan SSH, `ssh -L 4600:127.0.0.1:4600 <user>@<ip-server>`, lalu buka `http://localhost:4600`.
   Selalu bisa dipakai, juga saat semua pintu tertutup. Atau `sudo shiplite panel-ip on` untuk membuka pintu IP (`off`
   menutupnya).

## Peringatan (fase 2)

Monitor jalan di proses panel yang sama, tiap menit:

| Kejadian | Aturan | Tingkat |
|---|---|---|
| App tidak sehat | health check gagal / systemd bukan `active` 3 menit berturut-turut (statis: lewat Caddy) | kritis |
| App crash | jumlah restart otomatis systemd bertambah | peringatan |
| Deploy gagal / rollback | hasil deploy terakhir | kritis / peringatan |
| RAM hampir habis | tersedia < 10% selama 5 menit (pulih ≥ 15%) | peringatan |
| Disk hampir penuh | terpakai ≥ 85% (≥ 95% kritis; pulih < 80%) | peringatan |
| Sertifikat | dicek tiap 12 jam di Caddy lokal: < 14 hari (< 7 kritis) atau error | peringatan / kritis |
| Agent | tidak bisa dihubungi 3 menit | kritis |
| Tunnel panel | terputus dua pemeriksaan berturut-turut | kritis |
| Backup off-site | gagal, atau tidak ada yang berhasil > 26 jam | kritis / peringatan |

Setiap masalah dikirim sekali, lalu ada pesan "Pulih" saat beres. Pesan yang gagal terkirim diulang tiap menit (maks. 24
jam), per kanal. Alamat tunnel dikirim saat kanal pertama kali diisi dan setiap kali berganti. Tanpa kanal, peringatan
tetap tercatat di halaman Peringatan. Metrik disimpan 8 hari, riwayat peringatan 90 hari (di `data/panel.db`).

**Discord:**
1. Di Discord: **Edit Channel** (mis. `#server-alert`) → **Integrations** → **Webhooks** → **New Webhook** →
   **Copy Webhook URL**. URL ini rahasia (berisi token webhook).
2. `sudo shiplite env-set panel DISCORD_WEBHOOK_URL` (nilai: URL webhook), lalu `sudo shiplite restart panel`.
3. Tes: tombol **Kirim pesan tes** di kartu Discord (halaman Peringatan).

Pesan Discord dikirim tanpa mention (`@everyone` tidak pernah aktif) dan tanpa pratinjau link.

**Telegram (opsional, bisa bersamaan dengan Discord):** buat bot di @BotFather, kirim `/start` ke bot itu,
isi `TELEGRAM_BOT_TOKEN` (`env-set`), cari chat ID dengan `sudo shiplite exec panel node dist/cli/telegram.js chats`, isi
`TELEGRAM_CHAT_ID`, lalu restart panel. Kartu Telegram di halaman Peringatan hanya tampil kalau env ini diisi.

**Heartbeat (opsional):** buat akun [Healthchecks.io](https://healthchecks.io) (gratis), buat check dengan
period **5 menit** dan grace **10 menit**, lalu isi `HEALTHCHECKS_PING_URL` (URL ping) dengan `sudo shiplite env-set panel HEALTHCHECKS_PING_URL`
dan restart panel. Atur notifikasinya di Healthchecks.io (Integrations → Discord/email); notifikasi itu datang
dari Healthchecks.io sendiri, jadi tetap sampai walau seluruh VM mati.

**Lainnya:** `ALERT_TIMEZONE` (default `Asia/Jakarta`), `DAILY_SUMMARY_TIME` (default `08:00`, `off` = mati).

## Pengembangan

```bash
npm install
npm test            # unit + API (agent palsu), termasuk test otorisasi
npm run typecheck
npm run lint
npm run build
```

Lokal tanpa server tidak ada Caddy, jadi request datang lewat pintu lokal (tanpa header `X-Shiplite-Entry`), yang selalu
diterima. Izinkan origin dev server Vite dengan `PANEL_DEV_ORIGIN`:

```bash
PANEL_DEV_ORIGIN=http://localhost:5174 npm run dev     # API di 127.0.0.1:4600, database di data/ (tidak masuk git)
npm run dev:web                                        # Vite di localhost:5174
```

Buat kode setup admin lokal dengan `npx tsx src/cli/setup-code.ts first` (satu baris JSON), lalu buka
`http://localhost:5174/setup`. Tanpa agent, halaman app akan menampilkan "agent tidak bisa dihubungi".
