# Akses panel

## Alamat panel: tunnel Cloudflare

Server baru membuka panel melalui *quick tunnel* Cloudflare, `https://<acak>.trycloudflare.com`: tanpa akun, tanpa domain,
dan halaman login tidak ada di alamat IP server.

- **Alamatnya dapat berganti**, misalnya setelah reboot. Alamat saat ini: `sudo shiplite panel-url`, baris `Panel:` di setiap
  login SSH, atau pesan Telegram/Discord (jika sudah diisi), yang juga memberi tahu jika tunnel mati dan pulih.
- **Alamat baru dapat terlambat aktif.** Cloudflare kadang baru mengumumkannya beberapa menit setelah tunnel tersambung;
  sampai saat itu browser menampilkan bahwa alamatnya tidak ditemukan. Tunggu, atau gunakan terowongan SSH (baris
  `Cadangan`). Tidak perlu memasang ulang.
- **HTTPS berakhir di Cloudflare**, lalu diteruskan melalui tunnel terenkripsi ke server. Artinya kata sandi, kode 2FA,
  kunci deployment yang ditampilkan, nilai variabel dan token yang diisi di panel, serta kode sekali pakai dari GitHub
  saat menghubungkannya melewati Cloudflare (juga melalui pintu domain dengan proxy Cloudflare). Jika itu tidak dapat
  diterima, gunakan pintu IP atau terowongan SSH.
- **Tanpa jaminan uptime.** Cloudflare menyediakan quick tunnel untuk uji coba. Untuk alamat tetap, pasang domain panel
  (bagian berikut).
- **Server harus dapat terhubung keluar ke port 7844 (TCP dan UDP)**, port yang digunakan cloudflared. Port masuk tidak perlu dibuka.
- Buka atau tutup: `sudo shiplite panel-tunnel on` / `sudo shiplite panel-tunnel off`, atau dari panel.

## Pintu masuk panel: domain dan Cloudflare Access

Panel memiliki tiga pintu: **tunnel** (bawaan server baru), **IP** (`https://<ip-server>`, cadangan), dan **domain**
(opsional). Semuanya diatur dari panel, **Pengaturan › Akses panel**:

- **Pasang domain panel.** Dengan Cloudflare terhubung (**Sambungan › Cloudflare DNS**) catatan dibuat sendiri; tanpa itu halaman
  menampilkan catatan A yang harus dibuat dan tombol periksa.
- **Nyalakan Cloudflare Access.** Buat aplikasi Access (self-hosted) untuk domain panel di Cloudflare Zero Trust, buka
  panel melalui domain itu, lalu isi team domain dan AUD tag. Panel menolak menyimpan jika permintaan itu sendiri tidak
  membawa token Access yang sah, jadi isian yang salah tidak dapat mengunci Anda. Begitu Access aktif, **pintu IP
  dan tunnel ditutup**; login panel (kata sandi + 2FA) tetap berlaku di atasnya.

Padanannya di terminal: `sudo shiplite panel-deploy --domain <domain> --access-team <tim> --access-aud <aud>`
(`--no-access`, `--no-domain`, `--ip <ipv4>` juga ada; lihat [referensi engine](../engine/README.md)).

## Darurat: panel tidak dapat dibuka

- **Terowongan SSH selalu dapat digunakan**, apa pun pintu yang terbuka, dan tidak membuka apa pun ke internet. Jalankan di
  laptop, lalu buka `http://localhost:4600` (kata sandi dan 2FA tetap wajib):

  ```bash
  ssh -L 4600:127.0.0.1:4600 <user>@<ip-server>
  ```

- **Login tertahan karena orang lain menebak kata sandi Anda:** jeda percobaan melalui internet tidak berlaku di terowongan
  SSH, jadi masuklah melalui terowongan itu.
- **Alamat tunnel tidak dapat dibuka:** alamat yang baru berganti kadang baru aktif setelah beberapa menit, paling lama
  sekitar 30 menit. Lihat alamat saat ini dengan `sudo shiplite panel-url`. Jika tunnel mati: `sudo systemctl restart shiplite-tunnel`
  (alamatnya berganti).
- **Access salah diatur atau Cloudflare bermasalah:** `sudo shiplite panel-ip on` membuka pintu IP meskipun Access aktif.
  Permintaan melalui IP tidak diperiksa Access, tetapi tetap wajib kata sandi dan 2FA, dan panel menampilkan peringatan selama
  pintu itu terbuka. `sudo shiplite panel-ip off` menutupnya kembali.
- **Sertifikat IP belum terbit** (port 80 diblokir, atau IP bukan milik server): periksa `sudo shiplite check`. Sementara
  itu gunakan terowongan SSH.
