# Shiplite

Deploy banyak app ke **satu VM kecil** tanpa Docker: Caddy (HTTPS otomatis), systemd, dan satu file
`deploy.json` per repo. Build di GitHub Actions, server hanya menjalankan hasilnya. Ada panel web ringan untuk
memantau app, restart, rollback, dan peringatan.

Status: Fase 1 (pasang satu baris, panel di IP server; belum diumumkan).

## Syarat

- Server Ubuntu 24.04 x86_64 dengan IPv4 publik, minimal 1 GB RAM. Shiplite sendiri (Caddy + panel) memakai di bawah
  100 MB saat diam; diuji otomatis tiap push. Yang dihitung memori terpakai, tanpa file program yang bisa dilepas kernel.
- Akses root (atau user dengan sudo yang punya password atau key SSH) ke server. Port 80 dan 443 harus terbuka dari
  internet (firewall penyedia VPS juga), supaya sertifikat HTTPS bisa terbit.
- Domain tidak wajib untuk memasang dan membuka panel. Untuk app, domainnya di Cloudflare.

## Pasang

Di server baru, satu baris:

```bash
curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash
```

Installer mengunduh paket rilis, mencocokkan checksum-nya, lalu menyiapkan server: user harian (sudo), SSH, firewall,
swap, Shiplite, Caddy, dan panel. Lewat `curl … | sudo bash` skripnya datang dari pipa, jadi tidak ada menu pilihan: dipakai
default, atau opsi yang diberikan, mis. `... | sudo bash -s -- bootstrap --user budi --runtime node:24`. Menu pilihan hanya
muncul kalau skripnya diunduh dulu lalu dijalankan dari terminal: `sudo bash shiplite-install.sh` (tanpa menu: `--yes`).

Di akhir, installer mencetak:

1. **Alamat panel dan kode setup**, mis. `Buka https://203.0.113.10 — kode setup: ABCD-2345 (berlaku 60 menit)`.
   Kodenya sekali pakai dan hanya tersimpan sebagai hash.
2. Perintah tes SSH dari terminal lain, sebelum sesi ini ditutup (login root lewat SSH dimatikan).
3. Apakah server perlu reboot, dan cara mendaftarkan app pertama.

### Setup admin di browser

1. Buka alamat yang tercetak (`https://<ip-server>`). Sertifikat HTTPS-nya sah dari Let's Encrypt, jadi browser tidak
   menampilkan peringatan.
2. Masukkan kode setup, pilih username dan password (minimal 12 karakter).
3. Pindai QR di aplikasi authenticator (Google Authenticator, Aegis, dll.), lalu masukkan satu kode 2FA untuk membuktikan.

Kode hilang atau kedaluwarsa: `sudo shiplite panel-setup-code`. Menambah atau mengatur ulang pengguna:
`sudo shiplite panel-user add <nama>` / `sudo shiplite panel-user reset <nama>`.

### Periksa server

```bash
sudo shiplite periksa
```

Hanya membaca, tidak mengubah apa pun: layanan (Caddy, agent, panel), sertifikat panel (sehat kalau berlaku lebih dari
2 hari), port 80/443, firewall, login root SSH, IP publik dibanding `panel.json`, disk (sehat kalau sisa lebih dari
10%), RAM, dan jam server. Tiap masalah disertai perintah perbaikannya; kode keluar 1 kalau ada baris `✗`.

## Perbarui

Perintah yang sama dengan memasang. Karena Shiplite sudah terpasang, installer memilih `install` (update) sendiri dan
tidak menyentuh user, SSH, atau firewall:

```bash
curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash
```

App yang sedang jalan tidak terganggu. Panel dipasang ulang dengan pengaturan pintu yang tersimpan (domain, Access,
pintu IP). Installer yang terputus di tengah bootstrap: jalankan perintah yang sama untuk melanjutkan.

## Pintu masuk panel: domain dan Cloudflare Access

Panel punya dua pintu: **IP** (`https://<ip-server>`, ada sejak dipasang) dan **domain** (opsional). Keduanya diatur dari
dashboard, **Pengaturan → Pintu masuk**:

- **Pasang domain panel.** Dengan DNS otomatis (`sudo shiplite dns-setup`) record dibuat sendiri; tanpa itu halaman
  menampilkan record A yang harus dibuat dan tombol cek.
- **Nyalakan Cloudflare Access.** Buat aplikasi Access (self-hosted) untuk domain panel di Cloudflare Zero Trust, buka
  panel lewat domain itu, lalu isi team domain dan AUD tag. Panel menolak menyimpan kalau request itu sendiri tidak
  membawa token Access yang sah, jadi isian yang salah tidak bisa mengunci kamu. Begitu Access aktif, **pintu IP
  ditutup**; login panel (password + 2FA) tetap berlaku di atasnya.

Padanannya di terminal: `sudo shiplite panel-deploy --domain <domain> --access-team <tim> --access-aud <aud>`
(`--no-access`, `--no-domain`, `--ip <ipv4>` juga ada; lihat [engine/README.md](engine/README.md)).

## Darurat: tidak bisa membuka panel

- **Pintu IP tertutup** (mis. Access salah diatur atau Cloudflare bermasalah): `sudo shiplite panel-ip on` membukanya
  lagi walau Access aktif. Request lewat IP tidak dicek Access, tetapi tetap wajib password dan 2FA, dan dashboard
  menampilkan peringatan selama pintu itu terbuka. `sudo shiplite panel-ip off` menutupnya kembali.
- **Sertifikat IP belum terbit** (port 80 diblokir, atau IP bukan milik server): cek `sudo shiplite periksa`. Sementara
  itu pakai terowongan SSH dari laptop, lalu buka `http://localhost:4600`:

  ```bash
  ssh -L 4600:127.0.0.1:4600 <user>@<ip-server>
  ```

  Terowongan hanya bekerja selama pintu IP terbuka (`panel-ip on` kalau perlu).

## Menambah app

Tulis `deploy.json` di repo app, `sudo shiplite register <nama>`, lalu panggil workflow
`dodi345/shiplite/.github/workflows/deploy.yml@main` dari repo app (contoh: `engine/templates/caller-workflow.yml`).
Detailnya di [engine/README.md](engine/README.md).

## Dokumentasi

- [engine/README.md](engine/README.md): server, `deploy.json`, perintah, backup, DNS.
- [panel/README.md](panel/README.md): panel web.

## Lisensi

MIT, lihat [LICENSE](LICENSE).
