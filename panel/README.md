# Panel Shiplite

Panel untuk app di Shiplite (engine: [../engine/README.md](../engine/README.md)):

- **Aplikasi:** status tiap aplikasi (RAM/CPU, restart otomatis, health check, versi, waktu dan judul deployment), tambah
  aplikasi dalam tiga langkah, mulai ulang, kembali ke versi sebelumnya, dan hapus.
- **Variabel lingkungan:** hanya nama variabel yang ditampilkan, nilainya tidak pernah. Menyimpan perubahan me-restart
  aplikasi dan menjalankan health check. Kalau restart gagal, nilai lama dikembalikan dan aplikasi di-restart lagi.
- **Log** per aplikasi dan worker, serta **Perintah** sekali jalan sebagai user aplikasi itu (maks. 10 menit, tanpa shell;
  hasilnya bisa memuat nilai variabel, dan log-nya dihapus setelah 24 jam).
- **Domain, Cadangan, dan Runtime:** padanan `dns-*`, `backup-*`, dan `runtime` di terminal.
- **Aktivitas:** peringatan, proses beserta log-nya, dan audit semua login dan aksi.
- **Kondisi server dan riwayat 7 hari** (dicatat tiap menit): grafik CPU, RAM, swap, disk, RAM tiap app, waktu respons
  health check, dan uptime per app, serta hasil `shiplite check`.
- **Peringatan** ke Discord (opsional; Telegram juga bisa) + halaman Peringatan: app mati, crash, deploy gagal/rollback, RAM/disk
  hampir habis, sertifikat HTTPS hampir habis atau bermasalah, agent tidak bisa dihubungi. Ringkasan harian.
- **Heartbeat** ke Healthchecks.io (opsional): kalau seluruh VM mati, Healthchecks.io yang memberi tahu.

Stack: Hono + React (Vite) + SQLite bawaan Node (`node:sqlite`), satu proses Node (~40–60 MB RAM), tanpa library grafik.

## Keamanan

Panel ini mengurus seluruh aplikasi di server, jadi dijaga berlapis. Yang dapat dan tidak dapat dilakukan penyerang yang
menguasai proses panel ada di [../README.md](../README.md), bagian "Jika panel diambil alih".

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
   Aksi berisiko (mendaftarkan dan menghapus aplikasi, kunci deployment baru, variabel, Perintah, token Cloudflare,
   penyimpanan cadangan, pemulihan, pengguna, notifikasi) meminta kode 2FA lagi; untuk Variabel dan Perintah satu kode
   berlaku 10 menit per aplikasi di sesi itu. Lima kode salah dalam 15 menit mengakhiri sesi.
   Body request API maksimal 64 KB. Admin pertama dibuat dengan kode setup sekali pakai dari CLI di server (halaman `/setup` hanya aktif selama belum ada admin).
4. **Sesi:** token acak di cookie `HttpOnly`, `Secure`, `SameSite=Strict`; database hanya menyimpan hash-nya; berlaku 12 jam.
5. **Request yang mengubah data** wajib `Origin` pintu yang dipakai (`https://<alamat tunnel saat ini>`, `https://<ip>`,
   `https://<domain>`, atau `http://localhost:4600` lewat terowongan SSH) dan body JSON. Rollback, penghapusan, dan
   pemulihan wajib mengetik nama app.
6. **Panel tidak jalan sebagai root.** Aksi lewat agent Shiplite (socket `/run/shiplite/admin.sock`, grup
   `platform-admin` yang anggotanya hanya panel) dengan daftar operasi tetap; lihat
   [../engine/README.md](../engine/README.md) bagian 6. Perintah aplikasi dijalankan sebagai user aplikasi itu, tidak
   pernah sebagai root, dan tidak ada operasi yang mengembalikan nilai env.
7. **Kunci privat cadangan tidak pernah dikirim ke server.** Peramban membuatnya dan menghitung kunci per berkas dengan
   WebCrypto (`web/src/lib/backup-key.ts`); lihat [../README.md](../README.md), bagian "Cadangan dan kunci privatnya".
8. **CSP ketat** (`default-src 'self'`, tanpa inline script/style), `X-Frame-Options: DENY`, `Cache-Control: no-store`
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
   user: **Pengaturan › Pengguna**, atau `sudo shiplite panel-user add <nama>` / `sudo shiplite panel-user reset <nama>` (mencetak kode dan alamat `/setup`-nya).
   Di balik layar semuanya memanggil CLI panel: `node dist/cli/setup-code.js first | add <nama> | reset <nama>`.
2. **Domain dan Cloudflare Access (opsional):** dari **Pengaturan › Akses panel**, atau lewat terminal:
   ```bash
   sudo shiplite panel-deploy --domain panel.example.com --access-team <tim> --access-aud <AUD tag>
   ```
   Buat dulu aplikasi Access (Zero Trust → Access → Applications → Self-hosted, domain panel, policy Allow untuk email
   Anda) dan salin **Application Audience (AUD) Tag** serta nama tim. Setelah Access aktif pintu IP dan tunnel ditutup.
3. **Memperbarui panel:** `sudo shiplite panel-deploy` (pengaturan pintu tersimpan), atau jalankan lagi perintah
   installer satu baris; keduanya memasang ulang panel dari paket terpasang.
4. **Alamat panel saat ini:** `sudo shiplite panel-url` (juga tampil di setiap login SSH). Pintu tunnel dibuka dan ditutup
   dengan `sudo shiplite panel-tunnel on|off`.
5. **Darurat:** terowongan SSH, `ssh -L 4600:127.0.0.1:4600 <user>@<ip-server>`, lalu buka `http://localhost:4600`.
   Selalu bisa dipakai, juga saat semua pintu tertutup. Atau `sudo shiplite panel-ip on` untuk membuka pintu IP (`off`
   menutupnya).

## Peringatan

Monitor jalan di proses panel yang sama, tiap menit:

| Kejadian | Aturan | Tingkat |
|---|---|---|
| App tidak sehat | health check gagal / systemd bukan `active` 3 menit berturut-turut (statis: lewat Caddy) | kritis |
| App crash | jumlah restart otomatis systemd bertambah | peringatan |
| Deploy gagal | kegagalan baru yang dicatat engine, di server atau di GitHub (dilihat tiap 5 menit), dengan penyebab dan langkah perbaikannya; penyebab yang sama berulang dikirim sekali. Tanpa catatan itu: hasil deploy terakhir | kritis |
| Rollback | hasil deploy terakhir | peringatan |
| RAM hampir habis | tersedia < 10% selama 5 menit (pulih ≥ 15%) | peringatan |
| Disk hampir penuh | terpakai ≥ 85% (≥ 95% kritis; pulih < 80%) | peringatan |
| Sertifikat | dicek tiap 12 jam di Caddy lokal: < 14 hari (< 7 kritis) atau error (belum ada sertifikat: setelah 10 menit); yang bermasalah dicek lagi tiap 5 menit | peringatan / kritis |
| Agent | tidak bisa dihubungi 3 menit | kritis |
| Tunnel panel | terputus dua pemeriksaan berturut-turut | kritis |
| Backup off-site | gagal, atau tidak ada yang berhasil > 26 jam | kritis / peringatan |

Setiap masalah dikirim sekali, lalu ada pesan "Pulih" saat beres. Pesan yang gagal terkirim diulang tiap menit (maks. 24
jam), per kanal. Alamat tunnel dikirim saat kanal pertama kali diisi dan setiap kali berganti. Tanpa kanal, peringatan
tetap tercatat di halaman Peringatan. Metrik disimpan 8 hari, riwayat peringatan 90 hari (di `data/panel.db`).

Semua saluran diatur di **Sambungan › Notifikasi**, dan ringkasan harian di **Pengaturan › Ringkasan harian** (meminta kode
2FA). Panel dimulai ulang untuk menerapkannya; kalau gagal hidup dengan nilai baru, nilai lama dikembalikan dan kegagalannya
ditampilkan di halaman itu.

- **Discord:** Edit Channel → Integrations → Webhooks → New Webhook → Copy Webhook URL. URL ini rahasia. Pesan dikirim
  tanpa mention (`@everyone` tidak pernah aktif) dan tanpa pratinjau link.
- **Telegram** (bisa bersamaan dengan Discord): buat bot di @BotFather, kirim `/start` ke bot itu, lalu isi token dan chat
  ID. Chat ID akun sendiri ditampilkan @userinfobot. Untuk grup: masukkan bot ke grup, kirim `/start@<nama bot>` di grup
  itu, simpan tokennya dengan `sudo shiplite env-set panel TELEGRAM_BOT_TOKEN`, lalu jalankan
  `sudo shiplite exec panel node dist/cli/telegram.js chats`. Chat ID grup diawali tanda minus.
- **Heartbeat:** buat check di [Healthchecks.io](https://healthchecks.io) dengan period **5 menit** dan grace **10 menit**,
  lalu isi Ping URL-nya. Notifikasinya datang dari Healthchecks.io sendiri, jadi tetap sampai walau seluruh VM mati.
- **Ringkasan harian:** jam dan zona waktu (bawaan pukul 08.00, `Asia/Jakarta`).

Lewat terminal: `sudo shiplite env-set panel <NAMA>`, lalu `sudo shiplite restart panel`, dengan `DISCORD_WEBHOOK_URL`,
`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `HEALTHCHECKS_PING_URL`, `ALERT_TIMEZONE`, atau `DAILY_SUMMARY_TIME` (`off` =
mati). Hanya enam nama ini yang dapat diubah dari panel.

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
