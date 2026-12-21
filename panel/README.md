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

1. **Cloudflare Access** di depan `panel.example.com`. Selain itu, panel memverifikasi token Access
   (`Cf-Access-Jwt-Assertion`, RS256: tanda tangan, `aud`, `iss`, `exp`) di **setiap** request. Akses langsung ke IP
   server yang melewati Cloudflare tetap ditolak (403). Tanpa `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD`, panel menolak
   jalan.
2. **Login panel:** password (scrypt) + **2FA TOTP**. Kode 2FA tidak bisa dipakai ulang, dan 5 kali gagal per IP
   dalam 15 menit = diblokir. Akun dibuat lewat CLI di server, tidak lewat web.
3. **Sesi:** token acak di cookie `HttpOnly`, `Secure`, `SameSite=Strict`; database hanya menyimpan hash-nya; berlaku 12 jam.
4. **Request yang mengubah data** wajib `Origin` yang sama dan body JSON. Rollback wajib mengetik nama app.
5. **Panel tidak jalan sebagai root.** Aksi lewat agent Shiplite (socket `/run/shiplite/agent.sock`,
   grup `platform-agent`) yang hanya mengenal: list, status, logs, restart, rollback, env-keys, env-set, env-unset.
   Tidak ada perintah bebas, dan tidak ada operasi yang membaca nilai env.
6. **CSP ketat** (`default-src 'self'`, tanpa inline script/style), `X-Frame-Options: DENY`, `Cache-Control: no-store`
   untuk API.

## Setup di server (sekali)

Panel ikut paket Shiplite dan dipasang dari server, bukan lewat GitHub. Pasang Shiplite dulu (lihat
[../README.md](../README.md)), lalu:

1. **Daftarkan app** dan beri akses agent:
   ```bash
   sudo shiplite register panel
   sudo shiplite agent-access panel
   ```
2. **Cloudflare Zero Trust** (gratis) → Access → Applications → Add → **Self-hosted**:
   - Domain `panel.example.com`.
   - Policy **Allow**, Include → Emails → email kamu. Login: One-time PIN (atau Google).
   - Salin **Application Audience (AUD) Tag** dan nama tim (Settings → Custom Pages / team domain).
3. **Env:** isi tiga nilai, satu per satu (nilai dibaca dari stdin):
   ```bash
   sudo shiplite env-set panel PANEL_ORIGIN              # https://panel.example.com
   sudo shiplite env-set panel CF_ACCESS_TEAM_DOMAIN     # <tim>
   sudo shiplite env-set panel CF_ACCESS_AUD             # <AUD tag>
   ```
4. **Pasang panel:**
   ```bash
   sudo shiplite panel-deploy --domain panel.example.com
   ```
   Perintah yang sama memperbarui panel (domain tersimpan di `/etc/shiplite/panel.json`, jadi `--domain` boleh
   dilewati). Menjalankan `shiplite-install.sh install` juga memasang ulang panel.
5. **Admin + 2FA:**
   ```bash
   sudo shiplite exec panel node dist/cli/user.js --username <nama>
   ```
   Masukkan secret yang dicetak ke aplikasi authenticator, lalu buka `https://panel.example.com`.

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
| Backup off-site | gagal, atau tidak ada yang berhasil > 26 jam | kritis / peringatan |

Setiap masalah dikirim sekali, lalu ada pesan "Pulih" saat beres. Pesan yang gagal terkirim diulang tiap menit
(maks. 24 jam), per kanal. Tanpa kanal, peringatan tetap tercatat di halaman Peringatan. Metrik disimpan 8 hari,
riwayat peringatan 90 hari (di `data/panel.db`).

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
Lokal tanpa server: `PANEL_ORIGIN=http://localhost:5174 PANEL_INSECURE_DEV=true npm run dev` + `npm run dev:web`
(tanpa agent, halaman app akan menampilkan "agent tidak bisa dihubungi").
