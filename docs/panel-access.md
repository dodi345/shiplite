# Akses panel

Panel dapat dibuka melalui empat jalur:

| Jalur | Alamat | Keterangan |
|---|---|---|
| **Alamat sementara** | `https://<acak>.trycloudflare.com` | Bawaan server baru, melalui tunnel Cloudflare |
| **Domain** | `https://<domain-panel>` | Opsional, alamat tetap, dapat dilindungi Cloudflare Access |
| **Alamat IP** | `https://<ip-server>` | Cadangan jika tunnel tidak dapat digunakan |
| **SSH tunnel** | `http://localhost:4600` | Selalu tersedia, tanpa membuka akses dari internet |

Kata sandi dan kode 2FA wajib di semua jalur. Untuk melihat alamat saat ini, jalankan `sudo shiplite panel-url`.

## Alamat sementara

Server baru membuka panel melalui *quick tunnel* Cloudflare. Jalur ini tidak memerlukan akun Cloudflare atau domain, dan
halaman login tidak ditampilkan pada alamat IP server.

- **Alamat dapat berubah**, misalnya setelah server dimulai ulang. Alamat terbaru tampil di `sudo shiplite panel-url`, pada
  baris `Panel:` setiap kali Anda login melalui SSH, dan di pesan Telegram atau Discord jika notifikasi sudah diatur. Notifikasi
  juga dikirim saat tunnel terputus dan saat pulih.
- **Alamat baru mungkin belum langsung aktif.** Cloudflare terkadang memerlukan beberapa menit setelah tunnel tersambung.
  Selama itu, peramban menampilkan bahwa alamat tidak ditemukan. Tunggu beberapa saat atau gunakan SSH tunnel. Panel tidak
  perlu dipasang ulang.
- **Data login melewati Cloudflare.** Koneksi HTTPS berakhir di Cloudflare, lalu diteruskan ke server melalui tunnel
  terenkripsi. Dengan demikian, kata sandi, kode 2FA, kunci deployment yang ditampilkan, nilai variabel dan token yang diisi di
  panel, serta kode sekali pakai dari GitHub melewati Cloudflare. Hal yang sama berlaku untuk domain yang menggunakan proxy
  Cloudflare. Jika hal ini tidak dapat diterima, gunakan alamat IP atau SSH tunnel.
- **Ketersediaan tidak dijamin.** Cloudflare menyediakan quick tunnel untuk keperluan uji coba. Untuk alamat tetap, gunakan
  domain panel.
- **Koneksi keluar ke port 7844 (TCP dan UDP) harus diizinkan** karena digunakan oleh cloudflared. Port masuk tidak perlu
  dibuka.

Aktifkan atau nonaktifkan jalur ini dari panel, atau dengan `sudo shiplite panel-tunnel on` dan `sudo shiplite panel-tunnel off`.

## Domain dan Cloudflare Access

Atur keduanya di **Pengaturan › Akses panel**.

- **Domain panel.** Jika Cloudflare sudah dihubungkan di **Sambungan › Cloudflare DNS**, catatan DNS dibuat otomatis. Jika belum,
  halaman tersebut menampilkan catatan A yang harus dibuat beserta tombol untuk memeriksanya.
- **Cloudflare Access.** Buat aplikasi Access (*self-hosted*) untuk domain panel di Cloudflare Zero Trust, buka panel melalui
  domain tersebut, lalu isi *team domain* dan *AUD tag*. Panel hanya menyimpan pengaturan ini jika permintaan Anda membawa
  token Access yang sah, sehingga isian yang salah tidak akan mengunci Anda dari panel.

Setelah Access aktif, **akses melalui alamat IP dan alamat sementara dinonaktifkan**. Kata sandi dan kode 2FA tetap wajib.

Pengaturan yang sama melalui terminal:

```bash
sudo shiplite panel-deploy --domain <domain> --access-team <tim> --access-aud <aud>
```

Opsi `--no-access`, `--no-domain`, dan `--ip <ipv4>` dijelaskan di [referensi engine](../engine/README.md).

## Jika panel tidak dapat dibuka

### Gunakan SSH tunnel

SSH tunnel menghubungkan komputer Anda langsung ke panel melalui koneksi SSH. Cara ini selalu dapat digunakan, termasuk ketika
semua jalur lain dinonaktifkan. Jalankan perintah berikut di komputer Anda, lalu buka `http://localhost:4600`:

```bash
ssh -L 4600:127.0.0.1:4600 <pengguna>@<ip-server>
```

### Penyebab umum

- **Login dijeda karena ada pihak lain yang mencoba menebak kata sandi Anda.** Gunakan SSH tunnel. Jeda untuk percobaan login
  dari internet tidak berlaku di jalur tersebut.
- **Alamat sementara tidak dapat dibuka.** Alamat yang baru berubah dapat memerlukan beberapa menit hingga sekitar 30 menit
  untuk aktif. Periksa alamat saat ini dengan `sudo shiplite panel-url`. Jika tunnel tidak berjalan, jalankan
  `sudo systemctl restart shiplite-tunnel`. Alamatnya akan berubah.
- **Pengaturan Access salah atau Cloudflare mengalami gangguan.** Jalankan `sudo shiplite panel-ip on` untuk membuka akses
  melalui alamat IP meskipun Access aktif. Jalur ini tidak diperiksa oleh Access, tetapi kata sandi dan kode 2FA tetap wajib.
  Panel menampilkan peringatan selama jalur ini terbuka. Setelah selesai, nonaktifkan dengan `sudo shiplite panel-ip off`.
- **Sertifikat untuk alamat IP belum terbit.** Penyebabnya dapat berupa port 80 yang diblokir atau alamat IP yang bukan milik
  server. Periksa dengan `sudo shiplite check`, dan gunakan SSH tunnel untuk sementara.
