# Panel Shiplite

Panel untuk mengelola aplikasi di Shiplite (engine: [../engine/README.md](../engine/README.md)):

- **Aplikasi:** status setiap aplikasi (RAM/CPU, mulai ulang otomatis, health check, versi, serta waktu dan judul
  deployment), menambahkan aplikasi dalam tiga langkah, memulai ulang, mengembalikan ke versi sebelumnya, dan menghapus.
- **Variabel lingkungan:** hanya nama variabel yang ditampilkan, sedangkan nilainya tidak pernah ditampilkan. Setelah
  perubahan disimpan, aplikasi dimulai ulang dan health check dijalankan. Jika aplikasi gagal dimulai ulang, nilai lama
  dikembalikan dan aplikasi dimulai ulang sekali lagi.
- **Log** untuk setiap aplikasi dan worker, serta **Perintah** sekali jalan yang dijalankan sebagai pengguna Linux milik
  aplikasi tersebut (paling lama 10 menit, tanpa shell). Hasil perintah dapat memuat nilai variabel, dan log-nya dihapus
  setelah 24 jam.
- **Domain, Cadangan, dan Runtime:** padanan perintah `dns-*`, `backup-*`, dan `runtime` di terminal.
- **Aktivitas:** peringatan, proses beserta log-nya, dan catatan audit untuk semua login dan tindakan.
- **Kondisi server dan riwayat 7 hari** (dicatat setiap menit): grafik CPU, RAM, swap, disk, RAM setiap aplikasi, waktu
  respons health check, dan uptime setiap aplikasi, serta hasil `shiplite check`.
- **Peringatan** ke Discord (opsional; Telegram juga didukung) dan di halaman Peringatan: aplikasi tidak berjalan, aplikasi
  mengalami crash, deployment gagal atau di-rollback, RAM atau disk hampir habis, sertifikat HTTPS bermasalah atau hampir
  kedaluwarsa, dan agent tidak dapat dihubungi. Panel juga mengirim ringkasan harian.
- **Heartbeat** ke Healthchecks.io (opsional): jika seluruh server tidak berjalan, pemberitahuan dikirim oleh
  Healthchecks.io.

Teknologi yang digunakan: Hono, React (Vite), dan SQLite bawaan Node (`node:sqlite`). Panel berjalan sebagai satu proses Node
(sekitar 40–60 MB RAM) tanpa pustaka grafik.

## Keamanan

Panel mengelola seluruh aplikasi di server, sehingga dilindungi dengan beberapa lapisan pengamanan. Hal yang dapat dan tidak
dapat dilakukan oleh penyerang yang menguasai proses panel dijelaskan di [../docs/security.md](../docs/security.md), bagian
"Dampak jika panel diretas".

1. **Jalur akses.** Panel hanya menerima koneksi di `127.0.0.1:4600`. Akses dari internet disediakan oleh Caddy melalui tiga
   jalur:
   - **tunnel** (`https://<acak>.trycloudflare.com`), bawaan server baru; cloudflared meneruskan permintaan ke situs Caddy di
     loopback;
   - **alamat IP** (`https://<ip-server>`), sebagai cadangan;
   - **domain** (opsional).

   Setiap situs Caddy menimpa header `X-Shiplite-Entry`. Panel menentukan jalur akses dari header tersebut, bukan dari `Host`,
   sehingga pengunjung tidak dapat memalsukannya. Permintaan tanpa header tersebut (melalui SSH tunnel atau dari proses lain di
   server) dianggap sebagai **akses lokal** dan selalu diterima, apa pun jalur yang sedang dibuka. Kata sandi, 2FA, dan batas
   percobaan tetap berlaku. Pada akses melalui tunnel, HTTPS berakhir di Cloudflare, sehingga kata sandi dan kode 2FA melewati
   Cloudflare.
2. **Cloudflare Access** (opsional) melindungi akses melalui domain. Jika Access diaktifkan, panel memverifikasi token Access
   (`Cf-Access-Jwt-Assertion`, RS256: tanda tangan, `aud`, `iss`, `exp`) pada **setiap** permintaan melalui domain, dan **akses
   melalui alamat IP dan tunnel ditutup**. Dalam keadaan darurat, `sudo shiplite panel-ip on` atau `panel-tunnel on` membuka
   kembali jalur tersebut. Kata sandi dan 2FA tetap wajib, dan dasbor menampilkan peringatan.
3. **Login panel** menggunakan kata sandi (scrypt) dan **2FA TOTP**.
   - Kode 2FA tidak dapat digunakan ulang.
   - Lima kali gagal dari satu alamat IP dalam 15 menit menyebabkan alamat tersebut diblokir (IPv6 dihitung per prefiks /64).
   - Kegagalan berulang untuk satu nama pengguna menimbulkan jeda (paling lama 30 detik). Peramban yang pernah berhasil login
     (cookie perangkat `shiplite_device`, 180 hari) dan SSH tunnel dihitung terpisah, sehingga pihak yang menebak kata sandi
     dari internet tidak dapat mengunci pemilik. Peramban baru yang mengakses melalui internet tetap terkena jeda.
   - Tindakan berisiko (mendaftarkan dan menghapus aplikasi, membuat kunci deployment baru, serta tindakan pada variabel,
     Perintah, token Cloudflare, penyimpanan cadangan, pemulihan, pengguna, dan notifikasi) meminta kode 2FA lagi. Untuk
     Variabel dan Perintah, satu kode berlaku 10 menit untuk setiap aplikasi dalam sesi tersebut. Lima kode salah dalam 15
     menit mengakhiri sesi.
   - Isi permintaan API paling besar 64 KB, kecuali untuk unggahan berkas.
   - Admin pertama dibuat dengan kode setup sekali pakai dari CLI di server. Halaman `/setup` hanya aktif selama belum ada
     admin.
4. **Sesi** menggunakan token acak di cookie `HttpOnly`, `Secure`, `SameSite=Strict`. Database hanya menyimpan hash token
   tersebut. Sesi berlaku selama 12 jam.
5. **Permintaan yang mengubah data** wajib memiliki `Origin` yang sesuai dengan jalur akses yang digunakan
   (`https://<alamat tunnel saat ini>`, `https://<ip>`, `https://<domain>`, atau `http://localhost:4600` melalui SSH tunnel) dan
   isi berformat JSON. Untuk rollback, penghapusan, dan pemulihan, nama aplikasi wajib diketik.
6. **Panel tidak berjalan sebagai root.** Tindakan dijalankan melalui agent Shiplite (socket `/run/shiplite/admin.sock`, grup
   `platform-admin` yang hanya beranggotakan panel) dengan daftar operasi yang tetap; lihat
   [../engine/README.md](../engine/README.md) bagian 6. Perintah aplikasi dijalankan sebagai pengguna Linux milik aplikasi
   tersebut dan tidak pernah sebagai root. Tidak ada operasi yang mengembalikan nilai variabel lingkungan.
7. **Kunci privat cadangan tidak pernah dikirim ke server.** Peramban membuat kunci tersebut dan menghitung kunci untuk setiap
   berkas dengan WebCrypto (`web/src/lib/backup-key.ts`); lihat [../docs/backup.md](../docs/backup.md).
8. **CSP yang ketat** (`default-src 'self'`, tanpa skrip atau gaya inline), `X-Frame-Options: DENY`, dan
   `Cache-Control: no-store` untuk API.

## Penyiapan di server

Panel termasuk dalam paket Shiplite dan dipasang otomatis oleh installer satu baris (lihat [../README.md](../README.md)).
Installer mendaftarkan panel, memberinya akses ke agent, dan membukanya di alamat tunnel (atau `https://<ip-server>` jika tunnel
tidak dapat digunakan). Tidak ada `.env` yang harus diisi untuk mengatur jalur akses.

Pengaturan jalur akses (tunnel, alamat IP, domain, dan Access) disimpan oleh engine di `/etc/shiplite/panel.json`. Dari berkas
tersebut, engine membuat situs Caddy dan `doors.json` yang dibaca oleh panel (`PANEL_DOORS_FILE`; dibaca ulang setiap kali isinya
berubah, tanpa memulai ulang panel). Alamat tunnel tidak disimpan. Panel dan engine membacanya langsung dari cloudflared karena
alamat tersebut dapat berganti.

1. **Admin dan 2FA:** installer menampilkan alamat dan kode setup sekali pakai (berlaku 60 menit). Buka alamat tersebut di
   peramban, masukkan kode, pilih nama pengguna dan kata sandi (minimal 12 karakter), pindai kode QR dengan aplikasi
   autentikator, lalu konfirmasi dengan satu kode 2FA. Jika kode hilang atau kedaluwarsa, jalankan:
   ```bash
   sudo shiplite panel-setup-code
   ```
   Perintah tersebut menampilkan alamat dan kode baru. Perintah ini menunggu tunnel paling lama 60 detik, atau sertifikat alamat
   IP paling lama 90 detik.

   Untuk menambahkan atau mengatur ulang pengguna, buka **Pengaturan › Pengguna**, atau jalankan
   `sudo shiplite panel-user add <nama>` / `sudo shiplite panel-user reset <nama>`. Kedua perintah tersebut menampilkan kode
   beserta alamat `/setup`. Semua cara tersebut memanggil CLI panel:
   `node dist/cli/setup-code.js first | add <nama> | reset <nama>`.
2. **Domain dan Cloudflare Access (opsional):** atur di **Pengaturan › Akses panel**, atau melalui terminal:
   ```bash
   sudo shiplite panel-deploy --domain panel.example.com --access-team <tim> --access-aud <AUD tag>
   ```
   Sebelumnya, buat aplikasi Access (Zero Trust → Access → Applications → Self-hosted, dengan domain panel dan policy Allow
   untuk email Anda), lalu salin **Application Audience (AUD) Tag** dan nama tim. Setelah Access aktif, akses melalui alamat IP
   dan tunnel ditutup.
3. **Memperbarui panel:** jalankan `sudo shiplite panel-deploy` (pengaturan jalur akses tetap tersimpan), atau jalankan kembali
   perintah installer satu baris. Keduanya memasang ulang panel dari paket yang terpasang.
4. **Alamat panel saat ini:** jalankan `sudo shiplite panel-url`. Alamat tersebut juga tampil setiap kali Anda login melalui SSH.
   Akses melalui tunnel dibuka dan ditutup dengan `sudo shiplite panel-tunnel on|off`.
5. **Akses darurat:** gunakan SSH tunnel dengan `ssh -L 4600:127.0.0.1:4600 <user>@<ip-server>`, lalu buka
   `http://localhost:4600`. Cara ini selalu dapat digunakan, termasuk ketika semua jalur akses lain ditutup. Sebagai alternatif,
   jalankan `sudo shiplite panel-ip on` untuk membuka akses melalui alamat IP (`off` untuk menutupnya).

## Peringatan

Pemantauan berjalan di proses panel yang sama, setiap menit:

| Kejadian | Aturan | Tingkat |
|---|---|---|
| Aplikasi tidak sehat | health check gagal atau status systemd bukan `active` selama 3 menit berturut-turut (situs statis diperiksa melalui Caddy) | kritis |
| Aplikasi mengalami crash | jumlah mulai ulang otomatis oleh systemd bertambah | peringatan |
| Deployment gagal | kegagalan baru yang dicatat oleh engine, di server atau di GitHub (diperiksa setiap 5 menit), beserta penyebab dan langkah perbaikannya; penyebab yang sama secara berulang hanya dikirim sekali. Jika catatan tersebut tidak ada, hasil deployment terakhir yang digunakan | kritis |
| Rollback | hasil deployment terakhir | peringatan |
| RAM hampir habis | tersedia < 10% selama 5 menit (pulih ≥ 15%) | peringatan |
| Disk hampir penuh | terpakai ≥ 85% (≥ 95% kritis; pulih < 80%) | peringatan |
| Sertifikat | diperiksa setiap 12 jam di Caddy lokal: masa berlaku < 14 hari (< 7 hari kritis) atau terjadi kesalahan (jika belum ada sertifikat: setelah 10 menit); sertifikat yang bermasalah diperiksa lagi setiap 5 menit | peringatan / kritis |
| Agent | tidak dapat dihubungi selama 3 menit | kritis |
| Tunnel panel | terputus pada dua pemeriksaan berturut-turut | kritis |
| Cadangan di luar server | gagal, atau tidak ada yang berhasil selama > 26 jam | kritis / peringatan |

Setiap masalah dikirim sekali, lalu pesan "Pulih" dikirim setelah masalah tersebut selesai. Pesan yang gagal terkirim dicoba
kembali setiap menit (paling lama 24 jam) untuk setiap saluran. Alamat tunnel dikirim saat saluran pertama kali diatur dan setiap
kali alamat tersebut berganti. Jika tidak ada saluran, peringatan tetap tercatat di halaman Peringatan. Metrik disimpan selama 8
hari dan riwayat peringatan selama 90 hari (di `data/panel.db`).

Semua saluran diatur di **Sambungan › Notifikasi**, sedangkan ringkasan harian diatur di **Pengaturan › Ringkasan harian**.
Keduanya meminta kode 2FA. Panel dimulai ulang untuk menerapkan perubahan. Jika panel gagal berjalan dengan nilai baru, nilai lama
dikembalikan dan kegagalannya ditampilkan di halaman tersebut.

- **Discord:** buka Edit Channel → Integrations → Webhooks → New Webhook → Copy Webhook URL. URL ini bersifat rahasia. Pesan
  dikirim tanpa mention (`@everyone` tidak pernah aktif) dan tanpa pratinjau tautan.
- **Telegram** (dapat digunakan bersamaan dengan Discord): buat bot di @BotFather, kirim `/start` ke bot tersebut, lalu isi token
  dan chat ID. Chat ID akun Anda ditampilkan oleh @userinfobot. Untuk grup, masukkan bot ke grup, kirim `/start@<nama bot>` di
  grup tersebut, simpan token dengan `sudo shiplite env-set panel TELEGRAM_BOT_TOKEN`, lalu jalankan
  `sudo shiplite exec panel node dist/cli/telegram.js chats`. Chat ID grup diawali tanda minus.
- **Heartbeat:** buat check di [Healthchecks.io](https://healthchecks.io) dengan period **5 menit** dan grace **10 menit**, lalu
  isi Ping URL-nya. Notifikasi dikirim langsung oleh Healthchecks.io, sehingga tetap diterima meskipun seluruh server tidak
  berjalan.
- **Ringkasan harian:** atur jam dan zona waktu (bawaan pukul 08.00, `Asia/Jakarta`).

Melalui terminal, jalankan `sudo shiplite env-set panel <NAMA>`, lalu `sudo shiplite restart panel`. Nama yang dapat digunakan
adalah `DISCORD_WEBHOOK_URL`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `HEALTHCHECKS_PING_URL`, `ALERT_TIMEZONE`, atau
`DAILY_SUMMARY_TIME` (`off` untuk menonaktifkan). Hanya enam nama tersebut yang dapat diubah dari panel.

## Pengembangan

```bash
npm install
npm test            # pengujian unit dan API (dengan agent tiruan), termasuk pengujian otorisasi
npm run typecheck
npm run lint
npm run build
```

Di komputer lokal tanpa server, Caddy tidak tersedia. Oleh karena itu, permintaan masuk sebagai akses lokal (tanpa header
`X-Shiplite-Entry`), yang selalu diterima. Izinkan origin server pengembangan Vite dengan `PANEL_DEV_ORIGIN`:

```bash
PANEL_DEV_ORIGIN=http://localhost:5174 npm run dev     # API di 127.0.0.1:4600, database di data/ (tidak disimpan di git)
npm run dev:web                                        # Vite di localhost:5174
```

Buat kode setup admin lokal dengan `npx tsx src/cli/setup-code.ts first` (satu baris JSON), lalu buka
`http://localhost:5174/setup`. Tanpa agent, halaman aplikasi menampilkan "agent tidak dapat dihubungi".
