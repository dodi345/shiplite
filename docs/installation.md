# Pemasangan dan pembaruan

## Persyaratan

- **Server** Ubuntu 24.04 (x86_64) dengan IPv4 publik dan RAM minimal 1 GB. Gunakan server baru: installer mengatur SSH,
  firewall, dan port 80 serta 443. Shiplite sendiri (Caddy, panel, dan cloudflared) memakai kurang dari 100 MB saat diam. Yang
  dihitung adalah memori terpakai, tanpa berkas program yang dapat dilepas kernel.
- **Akses root**, atau pengguna sudo yang memiliki kata sandi atau kunci SSH.
- **Port 80 dan 443** terbuka dari internet, juga di firewall penyedia VPS, supaya sertifikat HTTPS dapat terbit.
- **Aplikasi di repositori GitHub**, karena build berjalan di GitHub Actions.
- **Domain** tidak wajib untuk memasang dan membuka panel. Untuk aplikasi, domain boleh berada di penyedia mana pun.

## Memasang

```bash
curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.9.0-rc.2/shiplite-install.sh \
  | sudo bash -s -- --version v0.9.0-rc.2
```

Versinya disebut dua kali: untuk skrip dan untuk paket yang diunduhnya. Alamat `releases/latest` belum digunakan, karena hanya
menunjuk rilis penuh, dan rilis penuh terakhir jauh lebih lama daripada versi ini.

Installer mengunduh paket rilis, mencocokkan checksum-nya, lalu menyiapkan pengguna harian (sudo), SSH, firewall, swap, Caddy,
cloudflared, dan panel.

**Opsi.** Tulis `bootstrap` dan opsinya sesudah versi, misalnya:

```bash
curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.9.0-rc.2/shiplite-install.sh \
  | sudo bash -s -- --version v0.9.0-rc.2 bootstrap --user budi --runtime node:24
```

Menu pilihan hanya muncul jika skripnya diunduh lebih dahulu, lalu dijalankan dari terminal dengan
`sudo bash shiplite-install.sh --version v0.9.0-rc.2`. Untuk melewati menu, tambahkan `bootstrap --yes`.

Di akhir, installer mencetak:

1. **Alamat panel dan kode setup.** Kodenya sekali pakai dan hanya tersimpan sebagai hash.

   ```
   Panel      https://<acak>.trycloudflare.com
   Kode setup ABCD-2345 (berlaku 60 menit)
   Belum bisa dibuka? Alamat baru kadang baru aktif setelah beberapa menit, paling lama sekitar 30 menit.
   Alamat ini bisa berganti. Lihat lagi: sudo shiplite panel-url
   Cadangan   ssh -L 4600:127.0.0.1:4600 budi@203.0.113.10  lalu buka http://localhost:4600
   ```

   Jika Cloudflare tidak dapat dihubungi saat memasang, panel dibuka di IP server sebagai gantinya:
   `Buka https://203.0.113.10 — kode setup: ABCD-2345 (berlaku 60 menit)`.
2. Perintah tes SSH dari terminal lain, sebelum sesi ini ditutup (login root melalui SSH dimatikan).
3. Apakah server perlu reboot, dan cara mendaftarkan aplikasi pertama.

## Setup admin di browser

1. Buka alamat yang tercetak. Sertifikat HTTPS-nya sah (dari Cloudflare, atau Let's Encrypt untuk alamat IP), jadi
   browser tidak menampilkan peringatan.
2. Masukkan kode setup, pilih nama pengguna dan kata sandi (minimal 12 karakter).
3. Pindai QR di aplikasi authenticator (Google Authenticator, Aegis, dan sejenisnya), lalu masukkan satu kode 2FA untuk membuktikan.
4. Hubungkan Telegram atau Discord di **Sambungan › Notifikasi**, supaya alamat panel yang berganti dikirim ke ponsel
   Anda.

Kode hilang atau kedaluwarsa: `sudo shiplite panel-setup-code`. Menambah atau mengatur ulang pengguna:
**Pengaturan › Pengguna**, atau `sudo shiplite panel-user add <nama>` / `sudo shiplite panel-user reset <nama>`. Pengguna
yang hanya mengurus aplikasinya sendiri: [Berbagi server](sharing.md).

## Periksa server

```bash
sudo shiplite check
```

Hanya membaca, tidak mengubah apa pun: layanan (Caddy, agent, panel), tunnel panel, sertifikat panel (sehat jika
berlaku lebih dari 2 hari), port 80/443, firewall, login root SSH, IP publik dibanding `panel.json`, disk (sehat jika
sisa lebih dari 10%), RAM, jam server, dan pembaruan keamanan otomatis. Setiap masalah disertai perintah perbaikannya; kode
keluar 1 jika ada baris `✗`.

## Memperbarui

Jalankan perintah pemasangan dengan versi yang dituju. Karena Shiplite sudah terpasang, installer hanya memperbarui, dan tidak
menyentuh pengguna, SSH, atau firewall. Baca [catatan pembaruan](upgrade-notes.md) lebih dahulu. Cara kembali ke versi
sebelumnya ada di [referensi engine](../engine/README.md) bagian 8.

Aplikasi yang sedang berjalan tidak dimulai ulang. Pembaruan pertama ke 0.3 memulai ulang Caddy satu kali, jadi semua situs putus
beberapa detik. Panel dipasang ulang dengan pengaturan akses yang tersimpan (tunnel, domain, Access, dan alamat IP), dan
alamat tunnel yang sedang hidup tidak berganti. Installer yang terputus di tengah bootstrap: jalankan perintah yang sama
untuk melanjutkan.

cloudflared diperbarui bersama paket sistem: `sudo apt update && sudo apt upgrade`. Pembaruan keamanan otomatis bawaan
Ubuntu (unattended-upgrades) tidak mencakup repo Cloudflare. Supaya versi barunya digunakan:
`sudo systemctl restart shiplite-tunnel`. Alamat tunnel berganti setiap kali cloudflared mulai ulang.
