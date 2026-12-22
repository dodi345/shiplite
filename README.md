<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/shiplite-logo-dark.svg">
    <img src="docs/assets/shiplite-logo.svg" alt="Shiplite" width="320">
  </picture>
</h1>

Deploy banyak app ke **satu VM kecil** tanpa Docker: Caddy (HTTPS otomatis), systemd, dan satu file
`deploy.json` per repo. Build di GitHub Actions, server hanya menjalankan hasilnya. Panel web yang ringan mengurus
pekerjaan sehari-hari: menambah dan menghapus aplikasi, variabel lingkungan, log, perintah sekali jalan, cadangan,
domain, runtime, dan peringatan.

Status: Fase 2a (semua pekerjaan sehari-hari dari panel; belum diumumkan).

## Syarat

- Server Ubuntu 24.04 x86_64 dengan IPv4 publik, minimal 1 GB RAM. Shiplite sendiri (Caddy + panel + cloudflared)
  memakai di bawah 100 MB saat diam; diuji otomatis tiap push. Yang dihitung memori terpakai, tanpa file program yang
  bisa dilepas kernel.
- Akses root (atau user dengan sudo yang punya password atau key SSH) ke server. Port 80 dan 443 harus terbuka dari
  internet (firewall penyedia VPS juga), supaya sertifikat HTTPS bisa terbit.
- Domain tidak wajib untuk memasang dan membuka panel. Untuk aplikasi, domainnya boleh di
  penyedia mana pun; dengan Cloudflare, catatan DNS-nya dapat dibuat otomatis.

## Pasang

Di server baru, satu baris:

```bash
curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash
```

`latest` adalah rilis penuh terbaru. Rilis uji (`-rc.N`) tidak termasuk; sebutkan versinya, dengan perintah di
[engine/README.md](engine/README.md) bagian 8.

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
4. Hubungkan Telegram atau Discord di **Pengaturan › Notifikasi**, supaya alamat panel yang berganti dikirim ke ponsel
   Anda.

Kode hilang atau kedaluwarsa: `sudo shiplite panel-setup-code`. Menambah atau mengatur ulang pengguna:
**Pengaturan › Pengguna**, atau `sudo shiplite panel-user add <nama>` / `sudo shiplite panel-user reset <nama>`.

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

Server yang memakai rilis uji (`-rc.N`) diperbarui dengan menyebut versinya, karena `latest` hanya menunjuk rilis penuh
dan bisa lebih lama daripada yang terpasang: [engine/README.md](engine/README.md) bagian 8. Cara kembali dari 0.4 ke 0.3
ada di bagian yang sama.

App yang sedang jalan tidak di-restart. Update pertama ke 0.3 me-restart Caddy satu kali, jadi semua situs putus
beberapa detik. Panel dipasang ulang dengan pengaturan pintu yang tersimpan (tunnel, domain, Access, pintu IP), dan
alamat tunnel yang sedang hidup tidak berganti. Installer yang terputus di tengah bootstrap: jalankan perintah yang sama
untuk melanjutkan.

cloudflared diperbarui bersama paket sistem: `sudo apt update && sudo apt upgrade`. Update keamanan otomatis bawaan
Ubuntu (unattended-upgrades) tidak mencakup repo Cloudflare. Supaya versi barunya dipakai:
`sudo systemctl restart shiplite-tunnel`. Alamat tunnel berganti setiap kali cloudflared mulai ulang.

### Yang berubah dari 0.3

- **Memulihkan cadangan menunggu pencadangan yang sedang berjalan** paling lama 60 detik, lalu berhenti tanpa mengubah apa
  pun. Restart dan perubahan variabel juga menunggu deployment aplikasi yang sama.
- **Cadangan lama yang memuat symlink ke luar foldernya ditolak saat dipulihkan.** Cadangan baru melewati symlink seperti
  itu dan mencatat peringatan.
- **`shiplite register panel` ditolak** jika panel sudah terpasang, karena panel tidak memakai kunci deployment. Perbarui
  panel dengan `sudo shiplite panel-deploy`.
- **Mengubah variabel dari panel meminta kode 2FA.** Aplikasi dengan `agent-access` tidak lagi dapat mengubah variabel
  panel.
- **Mendaftarkan lagi nama yang pernah dihapus tanpa `--purge`** memakai data dan `.env` lama, dan aplikasinya dianggap
  belum pernah di-deploy.

## Alamat panel: tunnel Cloudflare

Server baru membuka panel lewat *quick tunnel* Cloudflare, `https://<acak>.trycloudflare.com`: tanpa akun, tanpa domain,
dan halaman login tidak ada di alamat IP server.

- **Alamatnya bisa berganti**, mis. setelah reboot. Alamat saat ini: `sudo shiplite panel-url`, baris `Panel:` di setiap
  login SSH, atau pesan Telegram/Discord (kalau sudah diisi), yang juga memberi tahu kalau tunnel mati dan pulih.
- **HTTPS berakhir di Cloudflare**, lalu diteruskan lewat tunnel terenkripsi ke server. Artinya password, kode 2FA,
  kunci deployment yang ditampilkan, dan nilai variabel yang diisi di panel melewati Cloudflare (juga lewat pintu
  domain dengan proxy Cloudflare). Kalau itu tidak bisa diterima, pakai pintu IP atau terowongan SSH.
- **Tanpa jaminan uptime.** Cloudflare menyediakan quick tunnel untuk uji coba. Untuk alamat tetap, pasang domain panel
  (bagian berikut).
- **Server harus bisa keluar ke port 7844 (TCP dan UDP)**, port yang dipakai cloudflared. Port masuk tidak perlu dibuka.
- Buka atau tutup: `sudo shiplite panel-tunnel on` / `sudo shiplite panel-tunnel off`, atau dari dashboard.

## Pintu masuk panel: domain dan Cloudflare Access

Panel punya tiga pintu: **tunnel** (bawaan server baru), **IP** (`https://<ip-server>`, cadangan), dan **domain**
(opsional). Semuanya diatur dari dashboard, **Pengaturan › Akses panel**:

- **Pasang domain panel.** Dengan DNS otomatis (`sudo shiplite dns-setup`) record dibuat sendiri; tanpa itu halaman
  menampilkan record A yang harus dibuat dan tombol cek.
- **Nyalakan Cloudflare Access.** Buat aplikasi Access (self-hosted) untuk domain panel di Cloudflare Zero Trust, buka
  panel lewat domain itu, lalu isi team domain dan AUD tag. Panel menolak menyimpan kalau request itu sendiri tidak
  membawa token Access yang sah, jadi isian yang salah tidak bisa mengunci Anda. Begitu Access aktif, **pintu IP
  dan tunnel ditutup**; login panel (password + 2FA) tetap berlaku di atasnya.

Padanannya di terminal: `sudo shiplite panel-deploy --domain <domain> --access-team <tim> --access-aud <aud>`
(`--no-access`, `--no-domain`, `--ip <ipv4>` juga ada; lihat [engine/README.md](engine/README.md)).

## Darurat: tidak bisa membuka panel

- **Terowongan SSH selalu bisa dipakai**, apa pun pintu yang terbuka, dan tidak membuka apa pun ke internet. Jalankan di
  laptop, lalu buka `http://localhost:4600` (password dan 2FA tetap wajib):

  ```bash
  ssh -L 4600:127.0.0.1:4600 <user>@<ip-server>
  ```

- **Login tertahan karena orang lain menebak password Anda:** jeda percobaan lewat internet tidak berlaku di terowongan
  SSH, jadi masuk lewat situ.
- **Alamat tunnel tidak bisa dibuka:** alamat yang baru berganti kadang baru terbuka setelah sekitar satu menit. Lihat
  alamat saat ini dengan `sudo shiplite panel-url`. Kalau tunnel mati: `sudo systemctl restart shiplite-tunnel`
  (alamatnya berganti).
- **Access salah diatur atau Cloudflare bermasalah:** `sudo shiplite panel-ip on` membuka pintu IP walau Access aktif.
  Request lewat IP tidak dicek Access, tetapi tetap wajib password dan 2FA, dan dashboard menampilkan peringatan selama
  pintu itu terbuka. `sudo shiplite panel-ip off` menutupnya kembali.
- **Sertifikat IP belum terbit** (port 80 diblokir, atau IP bukan milik server): cek `sudo shiplite periksa`. Sementara
  itu pakai terowongan SSH.

## Aplikasi pertama dari panel

Yang dibutuhkan: repositori GitHub berisi aplikasi, dan panel yang sudah dapat dibuka. Tidak ada langkah di terminal
server.

1. **Hubungkan Cloudflare** (sekali saja, opsional): **Domain › Hubungkan Cloudflare**, isi token API. Sesudah itu
   catatan DNS setiap aplikasi dibuat sendiri. Tanpa langkah ini, buat catatan A domain aplikasi secara manual.
2. **Aplikasi › Tambah aplikasi.** Pilih bahasa, isi nama dan domain, lalu periksa **Pengaturan lanjutan** (build, berkas
   yang dikirim, perintah menjalankan aplikasi, batas RAM, folder data). Runtime yang belum terpasang dapat dipasang dari
   halaman itu. **Buat aplikasi** meminta kode 2FA.

   <img src="docs/assets/panel-tambah-aplikasi.png" alt="Halaman Tambah aplikasi: pilihan bahasa, nama, dan domain" width="720">

3. **Hubungkan GitHub.** Salin tiga secret (`DEPLOY_SSH_KEY`, `DEPLOY_HOST`, `DEPLOY_HOST_KEY`) ke repositori, lalu
   simpan `deploy.json` dan `.github/workflows/deploy.yml` yang ditampilkan. `DEPLOY_SSH_KEY` hanya ditampilkan sekali
   dan hilang saat halaman dimuat ulang; gantinya **Buat kunci baru**. Jika SSH server tidak memakai port 22, buat juga
   secret `DEPLOY_PORT` dan tambahkan `DEPLOY_PORT: ${{ secrets.DEPLOY_PORT }}` di bagian `secrets` workflow itu.
4. **Variabel dan deployment.** Tempel isi `.env` jika aplikasi membutuhkannya, lakukan commit, lalu push ke branch
   `main`. Halaman menunggu deployment pertama dan menampilkan hasilnya.

   <img src="docs/assets/panel-aplikasi.png" alt="Halaman satu aplikasi: versi yang berjalan, pemakaian RAM, dan detailnya" width="720">

Setelah itu setiap push ke `main` men-deploy versi baru. Bentuk lengkap `deploy.json` (worker, cron, proteksi password,
dan lainnya) ada di [engine/README.md](engine/README.md).

### Yang dapat dilakukan di panel

| Halaman | Isi |
|---|---|
| Aplikasi | Status, versi, dan RAM setiap aplikasi; mulai ulang, kembali ke versi sebelumnya, hapus (dengan atau tanpa datanya) |
| Aplikasi › satu aplikasi | Riwayat deployment dengan judul commit, variabel lingkungan, log, perintah sekali jalan, kunci deployment baru |
| Domain | Status DNS dan sertifikat, sinkronkan DNS, token Cloudflare, pindahkan domain ke server ini |
| Cadangan | Atur penyimpanan S3 (mis. Cloudflare R2), cadangkan sekarang, periksa, pulihkan |
| Aktivitas | Peringatan, proses yang berjalan beserta log-nya, dan riwayat tindakan semua pengguna |
| Kondisi server | RAM, disk, grafik tujuh hari, dan hasil `shiplite periksa` |
| Runtime | Pasang dan hapus versi Node, PHP, dan Python; perbarui Node dan PHP. Go hanya dicatat, karena programnya dibangun di GitHub |
| Pengaturan | Akses panel, notifikasi, pengguna, versi |

Tindakan berisiko meminta kode 2FA lagi. Untuk Variabel dan Perintah, satu kode berlaku 10 menit untuk satu aplikasi.
Pekerjaan panjang tetap berjalan walaupun tab ditutup atau panel dimulai ulang, dan hanya satu pekerjaan berjalan pada
satu waktu.

### Yang tetap di terminal

| Perintah | Alasan |
|---|---|
| Memasang dan memperbarui Shiplite (`shiplite-install.sh`, `panel-deploy`) | Mengganti program yang menjalankan panel itu sendiri |
| Memperbarui Python (`sudo apt update && sudo apt upgrade`) | Python berasal dari paket Ubuntu dan diperbarui bersama sistem operasi |
| `panel-setup-code` | Membuktikan bahwa pembuat admin pertama memang pemilik server |
| `agent-access` | Memberi aplikasi lain akses ke agent, jadi sengaja tidak dapat dilakukan dari panel |
| Memulihkan cadangan panel (`backup-restore panel`) | Panel berhenti selama datanya diganti |
| Variabel panel di luar notifikasi (`env panel`, `env-set panel`, `env-unset panel`) | Dapat mengubah program yang dijalankan panel |
| Menghapus panel dan menjalankan perintah di dalamnya (`remove panel`, `exec panel`) | Panel tidak boleh mengubah dirinya sendiri |
| Melihat nilai variabel yang tersimpan (`env <nama>`) | Panel hanya menampilkan nama variabel |
| Perintah aplikasi yang membaca masukan atau berjalan lebih dari 10 menit (`exec <nama>`) | Perintah di panel tidak memiliki masukan dan dihentikan setelah 10 menit |
| Membuka alamat IP atau alamat tunnel panel selama Cloudflare Access aktif (`panel-ip on`, `panel-tunnel on`), dan jalan darurat lain | Lihat bagian Darurat di atas |

`runtime ensure` dan `backup-run` tidak perlu dijalankan sendiri: keduanya dipanggil installer dan jadwal cadangan malam.
Perintah lain di `sudo shiplite help` memiliki padanan di panel, dan keduanya dapat dipakai bergantian.

## Cadangan dan kunci privatnya

Cadangan dienkripsi di server sebelum dikirim ke penyimpanan. Server hanya memegang **kunci publik**, yang hanya dapat
mengunci. **Kunci privat** dibuat di peramban saat Anda mengatur penyimpanan, ditampilkan sekali, dan tidak pernah
dikirim ke server. Saat memeriksa atau memulihkan, peramban menghitung kunci untuk satu berkas cadangan yang dipilih,
dan hanya kunci berkas itu yang dikirim.

<img src="docs/assets/panel-cadangan.png" alt="Halaman cadangan satu aplikasi: daftar cadangan, kunci privat, tombol Periksa dan Pulihkan" width="720">

- **Melindungi dari:** orang yang mendapat isi bucket atau kunci aksesnya, orang yang mengambil disk server dan ingin
  membuka cadangan lama, isi log, dan perantara di jalur ke panel (termasuk Cloudflare pada pintu tunnel dan domain),
  sejauh kunci privatnya.
- **Tidak melindungi dari:** panel yang sudah diambil alih. Halaman tempat Anda mengetik kunci privat dikirim oleh panel
  itu sendiri, jadi halaman yang diubah penyerang dapat mencurinya. Jika Anda mencurigai panel, pulihkan lewat terminal
  dengan `sudo shiplite backup-restore`.
- **Kunci privat yang hilang tidak dapat diganti.** Cadangan yang dibuat dengan kunci itu tidak dapat dibuka oleh siapa
  pun. Simpan di pengelola kata sandi, jangan di server.

Peramban harus mendukung X25519 di WebCrypto. Jika tidak, panel menampilkan perintah terminal sebagai gantinya.

## Jika panel diambil alih

Panel dapat mengurus seluruh aplikasi, jadi perlakukan aksesnya seperti akses ke server. Kode 2FA menahan sesi yang
dicuri dan laptop yang tertinggal dalam keadaan masuk. Kode itu **tidak** menahan penyerang yang menguasai proses panel,
karena panel sendiri yang memeriksanya.

| Penyerang yang menguasai proses panel | |
|---|---|
| **Dapat** | menghapus aplikasi beserta datanya; mendaftarkan aplikasi baru dan membuat kunci deployment baru, yang tetap berlaku setelah panel dipulihkan; membaca data dan variabel semua aplikasi lewat Perintah; mengubah variabel dan menjalankan kode sebagai user setiap aplikasi; mengalihkan cadangan berikutnya ke penyimpanan dan kunci miliknya; memindahkan domain; mengganti token Cloudflare; mengubah alamat panel dan mematikan Cloudflare Access; menambah pengguna panel; mengirim halaman palsu yang mencuri kata sandi atau kunci privat |
| **Tidak dapat, selama kernel dan agent tidak punya celah** | menjalankan perintah bebas sebagai root; membaca token Cloudflare dan kunci penyimpanan yang tersimpan; membuka cadangan lama tanpa kunci privatnya; menghapus jejak di journald (`journalctl -t shiplite-agent`) |

Yang mengurangi risikonya: pasang Cloudflare Access di depan domain panel, atau tutup semua pintu dan buka panel hanya
lewat terowongan SSH. Aplikasi lain di server tidak mendapat kuasa panel. Kecuali yang Anda beri `agent-access`: aplikasi
itu tidak dapat memakai operasi admin (menghapus aplikasi, menjalankan perintah, mengatur cadangan) atau mengubah variabel
panel, tetapi dapat membaca log dan mengubah variabel aplikasi lain, memulai ulang dan mengembalikan versi semua aplikasi,
serta mengubah domain, Access, pintu IP, dan tunnel panel. Beri `agent-access` hanya ke aplikasi yang Anda percayai seperti panel itu
sendiri.

**Setelah kejadian**, memasang ulang panel saja belum cukup. Periksa juga dari terminal server:

- `sudo journalctl -t shiplite-agent`: semua perubahan yang dilakukan lewat panel.
- `sudo cat /home/deploy/.ssh/authorized_keys`: setiap baris adalah kunci deployment yang masih berlaku, dengan nama
  aplikasinya di ujung baris. Hapus aplikasi yang tidak Anda kenal (`sudo shiplite remove <nama>`) dan ganti kunci yang
  lain (`sudo shiplite register <nama> --rotate-key`).
- `sudo ls -l /var/spool/cron/crontabs`: Shiplite tidak pernah membuat crontab. Berkas bernama `app-<nama>` berarti
  sebuah aplikasi memasang jadwalnya sendiri, yang tetap berjalan setelah aplikasi itu di-deploy ulang. Lihat isinya, lalu
  hapus dengan `sudo crontab -r -u app-<nama>`.
- `sudo ls -l /var/lib/systemd/linger`: berkas bernama `app-<nama>` berarti sebuah aplikasi menyalakan layanan pengguna
  (`systemd --user`) miliknya sendiri, dan proses di dalamnya tetap berjalan setelah aplikasi itu di-deploy ulang.
  Matikan dengan `sudo loginctl disable-linger app-<nama>`, lalu `sudo loginctl terminate-user app-<nama>`.
- `sudo shiplite env <nama> --keys` untuk setiap aplikasi, termasuk `panel`: variabel yang tidak Anda kenal, terutama
  `NODE_OPTIONS` dan `LD_PRELOAD`, dapat memuat kode lain setiap kali aplikasi dimulai. Hapus dengan
  `sudo shiplite env-unset <nama> <VARIABEL>`.
- `sudo shiplite panel-url` dan `sudo shiplite backup-status`: alamat panel serta tujuan cadangan masih milik Anda.
- Semua sesi dan perangkat tepercaya: jalankan `sudo shiplite panel-user reset <nama>` untuk setiap pengguna panel, lalu
  selesaikan penyiapan ulangnya, karena sesi dan perangkat tepercaya pengguna itu baru berakhir saat itu. Hapus pengguna
  yang tidak Anda kenal di **Pengaturan › Pengguna**.
- Pengguna panel, token Cloudflare, kunci penyimpanan, dan semua nilai variabel aplikasi: anggap sudah diketahui, lalu
  ganti.

## Dokumentasi

- [engine/README.md](engine/README.md): server, `deploy.json`, perintah, backup, DNS.
- [panel/README.md](panel/README.md): panel web.

## Lisensi

MIT, lihat [LICENSE](LICENSE).
