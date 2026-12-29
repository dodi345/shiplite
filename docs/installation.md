# Pemasangan dan pembaruan

## Persyaratan

- **Server** dengan Ubuntu 24.04 (x86_64), alamat IPv4 publik, dan RAM minimal 1 GB. Gunakan server baru karena installer
  mengatur SSH, firewall, serta port 80 dan 443. Shiplite (Caddy, panel, dan cloudflared) menggunakan kurang dari 100 MB memori
  saat tidak ada aktivitas. Angka tersebut adalah memori terpakai, tidak termasuk berkas program yang dapat dilepaskan oleh
  kernel.
- **Akses root**, atau pengguna sudo yang memiliki kata sandi atau kunci SSH.
- **Port 80 dan 443** yang terbuka dari internet, termasuk di firewall penyedia VPS, agar sertifikat HTTPS dapat terbit.
- **Aplikasi di repositori GitHub**, karena build berjalan di GitHub Actions.
- **Domain** tidak wajib untuk memasang dan membuka panel. Untuk aplikasi, domain dapat dikelola di penyedia mana pun.

## Pemasangan

```bash
curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.9.0-rc.2/shiplite-install.sh \
  | sudo bash -s -- --version v0.9.0-rc.2
```

Versi ditulis dua kali, yaitu untuk skrip dan untuk paket yang diunduh oleh skrip tersebut. Alamat `releases/latest` belum
digunakan karena hanya menunjuk ke rilis penuh, sedangkan rilis penuh terakhir jauh lebih lama daripada versi ini.

Installer mengunduh paket rilis, mencocokkan checksum-nya, lalu menyiapkan pengguna harian (sudo), SSH, firewall, swap, Caddy,
cloudflared, dan panel.

**Opsi.** Tulis `bootstrap` beserta opsinya setelah versi, misalnya:

```bash
curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.9.0-rc.2/shiplite-install.sh \
  | sudo bash -s -- --version v0.9.0-rc.2 bootstrap --user budi --runtime node:24
```

Menu pilihan hanya muncul jika skrip diunduh terlebih dahulu, lalu dijalankan dari terminal dengan
`sudo bash shiplite-install.sh --version v0.9.0-rc.2`. Untuk melewati menu, tambahkan `bootstrap --yes`.

Pada akhir pemasangan, installer menampilkan:

1. **Alamat panel dan kode setup.** Kode tersebut hanya dapat digunakan sekali dan hanya disimpan sebagai hash.

   ```
   Panel      https://<acak>.trycloudflare.com
   Kode setup ABCD-2345 (berlaku 60 menit)
   Belum dapat dibuka? Alamat baru terkadang memerlukan beberapa menit hingga sekitar 30 menit untuk aktif.
   Alamat ini dapat berubah. Lihat alamat terbaru: sudo shiplite panel-url
   Cadangan   ssh -L 4600:127.0.0.1:4600 budi@203.0.113.10  lalu buka http://localhost:4600
   ```

   Jika Cloudflare tidak dapat dihubungi saat pemasangan, panel dibuka melalui alamat IP server sebagai gantinya:
   `Buka https://203.0.113.10 — kode setup: ABCD-2345 (berlaku 60 menit)`.
2. Perintah untuk menguji koneksi SSH dari terminal lain. Lakukan pengujian ini sebelum menutup sesi yang sedang berjalan,
   karena login root melalui SSH dinonaktifkan.
3. Keterangan apakah server perlu dimulai ulang, dan cara mendaftarkan aplikasi pertama.

## Penyiapan admin di peramban

1. Buka alamat yang ditampilkan. Sertifikat HTTPS-nya sah (dari Cloudflare, atau dari Let's Encrypt untuk alamat IP), sehingga
   peramban tidak menampilkan peringatan.
2. Masukkan kode setup, lalu pilih nama pengguna dan kata sandi (minimal 12 karakter).
3. Pindai kode QR dengan aplikasi autentikator (Google Authenticator, Aegis, dan sejenisnya), lalu masukkan satu kode 2FA untuk
   konfirmasi.
4. Hubungkan Telegram atau Discord di **Sambungan › Notifikasi** agar alamat panel yang berganti dikirim ke ponsel Anda.

Jika kode hilang atau kedaluwarsa, jalankan `sudo shiplite panel-setup-code`. Untuk menambahkan atau mengatur ulang pengguna,
buka **Pengaturan › Pengguna**, atau jalankan `sudo shiplite panel-user add <nama>` / `sudo shiplite panel-user reset <nama>`.
Untuk pengguna yang hanya mengelola aplikasinya sendiri, lihat [Berbagi server](sharing.md).

## Pemeriksaan server

```bash
sudo shiplite check
```

Perintah ini hanya membaca dan tidak mengubah apa pun. Hal yang diperiksa:

- layanan (Caddy, agent, dan panel) serta tunnel panel;
- sertifikat panel (sehat jika masih berlaku lebih dari 2 hari);
- port 80/443, firewall, dan login root melalui SSH;
- kesesuaian alamat IP publik dengan `panel.json`;
- disk (sehat jika sisa ruang lebih dari 10%), RAM, dan jam server;
- pembaruan keamanan otomatis.

Setiap masalah disertai perintah perbaikannya. Kode keluar bernilai 1 jika terdapat baris `✗`.

## Pembaruan

Jalankan perintah pemasangan dengan versi yang dituju. Karena Shiplite sudah terpasang, installer hanya memperbarui Shiplite dan
tidak mengubah pengguna, SSH, atau firewall. Baca [catatan pembaruan](upgrade-notes.md) terlebih dahulu. Cara kembali ke versi
sebelumnya tersedia di [referensi engine](../engine/README.md) bagian 8.

Aplikasi yang sedang berjalan tidak dimulai ulang. Namun, pembaruan pertama ke 0.3 memulai ulang Caddy satu kali, sehingga semua
situs terputus selama beberapa detik. Panel dipasang ulang dengan pengaturan akses yang tersimpan (tunnel, domain, Access, dan
alamat IP), dan alamat tunnel yang sedang aktif tidak berganti. Jika installer terputus di tengah proses bootstrap, jalankan
kembali perintah yang sama untuk melanjutkan.

cloudflared diperbarui bersama paket sistem dengan `sudo apt update && sudo apt upgrade`. Pembaruan keamanan otomatis bawaan
Ubuntu (unattended-upgrades) tidak mencakup repositori paket Cloudflare. Agar versi barunya digunakan, jalankan
`sudo systemctl restart shiplite-tunnel`. Alamat tunnel berganti setiap kali cloudflared dimulai ulang.
