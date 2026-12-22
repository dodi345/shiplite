<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/shiplite-logo-dark.svg">
    <img src="docs/assets/shiplite-logo.svg" alt="Shiplite" width="320">
  </picture>
</h1>

Deploy banyak app ke **satu VM kecil** tanpa Docker: Caddy (HTTPS otomatis), systemd, dan satu file
`deploy.json` per repo. Build di GitHub Actions, server hanya menjalankan hasilnya. Ada panel web ringan untuk
memantau app, restart, rollback, dan peringatan.

Status: Fase 1b (pasang satu baris, panel lewat tunnel Cloudflare; belum diumumkan).

## Syarat

- Server Ubuntu 24.04 x86_64 dengan IPv4 publik, minimal 1 GB RAM. Shiplite sendiri (Caddy + panel + cloudflared)
  memakai di bawah 100 MB saat diam; diuji otomatis tiap push. Yang dihitung memori terpakai, tanpa file program yang
  bisa dilepas kernel.
- Akses root (atau user dengan sudo yang punya password atau key SSH) ke server. Port 80 dan 443 harus terbuka dari
  internet (firewall penyedia VPS juga), supaya sertifikat HTTPS bisa terbit.
- Domain tidak wajib untuk memasang dan membuka panel. Untuk app, domainnya di Cloudflare.

## Pasang

Di server baru, satu baris:

```bash
curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash
```

Installer mengunduh paket rilis, mencocokkan checksum-nya, lalu menyiapkan server: user harian (sudo), SSH, firewall,
swap, Shiplite, Caddy, cloudflared, dan panel. Lewat `curl … | sudo bash` skripnya datang dari pipa, jadi tidak ada menu
pilihan: dipakai default, atau opsi yang diberikan, mis.
`... | sudo bash -s -- bootstrap --user budi --runtime node:24`. Menu pilihan hanya muncul kalau skripnya diunduh dulu
lalu dijalankan dari terminal: `sudo bash shiplite-install.sh` (tanpa menu: `--yes`).

Di akhir, installer mencetak:

1. **Alamat panel dan kode setup.** Kodenya sekali pakai dan hanya tersimpan sebagai hash.

   ```
   Panel      https://<acak>.trycloudflare.com
   Kode setup ABCD-2345 (berlaku 60 menit)
   Alamat ini bisa berganti. Lihat lagi: sudo shiplite panel-url
   Cadangan   ssh -L 4600:127.0.0.1:4600 budi@203.0.113.10  lalu buka http://localhost:4600
   ```

   Kalau Cloudflare tidak bisa dihubungi saat memasang, panel dibuka di IP server sebagai gantinya:
   `Buka https://203.0.113.10 — kode setup: ABCD-2345 (berlaku 60 menit)`.
2. Perintah tes SSH dari terminal lain, sebelum sesi ini ditutup (login root lewat SSH dimatikan).
3. Apakah server perlu reboot, dan cara mendaftarkan app pertama.

### Setup admin di browser

1. Buka alamat yang tercetak. Sertifikat HTTPS-nya sah (dari Cloudflare, atau Let's Encrypt untuk alamat IP), jadi
   browser tidak menampilkan peringatan.
2. Masukkan kode setup, pilih username dan password (minimal 12 karakter).
3. Pindai QR di aplikasi authenticator (Google Authenticator, Aegis, dll.), lalu masukkan satu kode 2FA untuk membuktikan.
4. Isi Telegram (langkahnya di **Pengaturan → Pintu masuk**), supaya alamat panel yang berganti dikirim ke HP kamu.

Kode hilang atau kedaluwarsa: `sudo shiplite panel-setup-code`. Menambah atau mengatur ulang pengguna:
`sudo shiplite panel-user add <nama>` / `sudo shiplite panel-user reset <nama>`.

### Periksa server

```bash
sudo shiplite periksa
```

Hanya membaca, tidak mengubah apa pun: layanan (Caddy, agent, panel), tunnel panel, sertifikat panel (sehat kalau
berlaku lebih dari 2 hari), port 80/443, firewall, login root SSH, IP publik dibanding `panel.json`, disk (sehat kalau
sisa lebih dari 10%), RAM, dan jam server. Tiap masalah disertai perintah perbaikannya; kode keluar 1 kalau ada baris
`✗`.

## Perbarui

Perintah yang sama dengan memasang. Karena Shiplite sudah terpasang, installer memilih `install` (update) sendiri dan
tidak menyentuh user, SSH, atau firewall:

```bash
curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash
```

App yang sedang jalan tidak di-restart. Update pertama ke 0.3 me-restart Caddy satu kali, jadi semua situs putus
beberapa detik. Panel dipasang ulang dengan pengaturan pintu yang tersimpan (tunnel, domain, Access, pintu IP), dan
alamat tunnel yang sedang hidup tidak berganti. Installer yang terputus di tengah bootstrap: jalankan perintah yang sama
untuk melanjutkan.

cloudflared diperbarui bersama paket sistem: `sudo apt update && sudo apt upgrade`. Update keamanan otomatis bawaan
Ubuntu (unattended-upgrades) tidak mencakup repo Cloudflare. Supaya versi barunya dipakai:
`sudo systemctl restart shiplite-tunnel`. Alamat tunnel berganti setiap kali cloudflared mulai ulang.

## Alamat panel: tunnel Cloudflare

Server baru membuka panel lewat *quick tunnel* Cloudflare, `https://<acak>.trycloudflare.com`: tanpa akun, tanpa domain,
dan halaman login tidak ada di alamat IP server.

- **Alamatnya bisa berganti**, mis. setelah reboot. Alamat saat ini: `sudo shiplite panel-url`, baris `Panel:` di setiap
  login SSH, atau pesan Telegram/Discord (kalau sudah diisi), yang juga memberi tahu kalau tunnel mati dan pulih.
- **HTTPS berakhir di Cloudflare**, lalu diteruskan lewat tunnel terenkripsi ke server. Artinya password dan kode 2FA
  melewati Cloudflare. Kalau itu tidak bisa diterima, pakai pintu IP atau terowongan SSH.
- **Tanpa jaminan uptime.** Cloudflare menyediakan quick tunnel untuk uji coba. Untuk alamat tetap, pasang domain panel
  (bagian berikut).
- **Server harus bisa keluar ke port 7844 (TCP dan UDP)**, port yang dipakai cloudflared. Port masuk tidak perlu dibuka.
- Buka atau tutup: `sudo shiplite panel-tunnel on` / `sudo shiplite panel-tunnel off`, atau dari dashboard.

## Pintu masuk panel: domain dan Cloudflare Access

Panel punya tiga pintu: **tunnel** (bawaan server baru), **IP** (`https://<ip-server>`, cadangan), dan **domain**
(opsional). Semuanya diatur dari dashboard, **Pengaturan → Pintu masuk**:

- **Pasang domain panel.** Dengan DNS otomatis (`sudo shiplite dns-setup`) record dibuat sendiri; tanpa itu halaman
  menampilkan record A yang harus dibuat dan tombol cek.
- **Nyalakan Cloudflare Access.** Buat aplikasi Access (self-hosted) untuk domain panel di Cloudflare Zero Trust, buka
  panel lewat domain itu, lalu isi team domain dan AUD tag. Panel menolak menyimpan kalau request itu sendiri tidak
  membawa token Access yang sah, jadi isian yang salah tidak bisa mengunci kamu. Begitu Access aktif, **pintu IP
  dan tunnel ditutup**; login panel (password + 2FA) tetap berlaku di atasnya.

Padanannya di terminal: `sudo shiplite panel-deploy --domain <domain> --access-team <tim> --access-aud <aud>`
(`--no-access`, `--no-domain`, `--ip <ipv4>` juga ada; lihat [engine/README.md](engine/README.md)).

## Darurat: tidak bisa membuka panel

- **Terowongan SSH selalu bisa dipakai**, apa pun pintu yang terbuka, dan tidak membuka apa pun ke internet. Jalankan di
  laptop, lalu buka `http://localhost:4600` (password dan 2FA tetap wajib):

  ```bash
  ssh -L 4600:127.0.0.1:4600 <user>@<ip-server>
  ```

- **Login tertahan karena orang lain menebak password kamu:** jeda percobaan lewat internet tidak berlaku di terowongan
  SSH, jadi masuk lewat situ.
- **Alamat tunnel tidak bisa dibuka:** alamat yang baru berganti kadang baru terbuka setelah sekitar satu menit. Lihat
  alamat saat ini dengan `sudo shiplite panel-url`. Kalau tunnel mati: `sudo systemctl restart shiplite-tunnel`
  (alamatnya berganti).
- **Access salah diatur atau Cloudflare bermasalah:** `sudo shiplite panel-ip on` membuka pintu IP walau Access aktif.
  Request lewat IP tidak dicek Access, tetapi tetap wajib password dan 2FA, dan dashboard menampilkan peringatan selama
  pintu itu terbuka. `sudo shiplite panel-ip off` menutupnya kembali.
- **Sertifikat IP belum terbit** (port 80 diblokir, atau IP bukan milik server): cek `sudo shiplite periksa`. Sementara
  itu pakai terowongan SSH.

## Menambah app

Tulis `deploy.json` di repo app, `sudo shiplite register <nama>`, lalu panggil workflow
`dodi345/shiplite/.github/workflows/deploy.yml@main` dari repo app (contoh: `engine/templates/caller-workflow.yml`).
Detailnya di [engine/README.md](engine/README.md).

## Dokumentasi

- [engine/README.md](engine/README.md): server, `deploy.json`, perintah, backup, DNS.
- [panel/README.md](panel/README.md): panel web.

## Lisensi

MIT, lihat [LICENSE](LICENSE).
