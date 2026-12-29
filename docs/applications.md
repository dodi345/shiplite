# Aplikasi

## Aplikasi pertama dari panel

Yang dibutuhkan: panel yang sudah dapat dibuka, dan repositori GitHub berisi aplikasi Anda. Tidak ada langkah di terminal
server.

1. **Hubungkan GitHub** (sekali saja): buka **Sambungan › GitHub**, lalu pilih **Hubungkan GitHub**. Anda membuat *GitHub
   App* milik Anda sendiri, di akun pribadi atau organisasi Anda, lalu memasangnya di repositori yang Anda pilih. Kuncinya
   hanya disimpan di server Anda. Di repositori yang dipilih, dan hanya di sana, App itu dapat membaca dan menulis kode,
   workflow, dan pull request, mengisi secret (tanpa dapat membaca nilainya), dan melihat hasil GitHub Actions.
2. **Aplikasi › Tambah aplikasi**, lalu pilih repositorinya. Shiplite mengenali bahasa dan framework dari berkas di
   dalamnya. Belum ada yang diubah.
3. **Periksa pengaturan yang dikenali**: nama, domain, dan **Pengaturan lanjutan** (build, berkas yang dikirim, perintah
   menjalankan aplikasi, batas RAM, folder data). Untuk domain, pilih catatan DNS otomatis melalui Cloudflare atau
   [manual](connections.md#domain-tanpa-cloudflare). Runtime yang belum terpasang dapat dipasang dari halaman itu. **Buat aplikasi**
   meminta kode 2FA.

   <img src="assets/panel-tambah-aplikasi.png" alt="Halaman Tambah aplikasi: jenis aplikasi, nama, domain, dan pengaturan lanjutan" width="720">

4. **Isi variabel** yang dibutuhkan aplikasi. Namanya diambil dari berkas contoh seperti `.env.example`; nilainya langsung
   disimpan di server, tidak melalui GitHub. Situs statis tidak memiliki langkah ini.
5. **Buat pull request.** Shiplite mengisi secret deployment di repositori, lalu membuat satu pull request berisi
   `deploy.json` dan `.github/workflows/deploy.yml`. Berkas yang sudah ada tidak diubah.
6. **Gabungkan pull request itu di GitHub**, setelah memeriksa perintah `build` di dalamnya. Build dimulai, dan panel
   menampilkan kemajuannya sampai aplikasi berjalan.

   <img src="assets/panel-aplikasi.png" alt="Halaman satu aplikasi: versi yang berjalan, pemakaian RAM, dan detailnya" width="720">

Setelah itu setiap push ke branch utama men-deploy versi baru, dan pengaturan aplikasi diubah di `deploy.json`. Bentuk
lengkapnya (worker, header, pengalihan, dan lainnya) ada di [referensi engine](../engine/README.md).

**Server tidak pernah meng-clone repositori atau menjalankan build.** GitHub Actions membangun aplikasi, lalu mengirim
hasilnya ke server melalui SSH dengan kunci khusus untuk setiap aplikasi. Untuk mengenali aplikasi, server hanya membaca
daftar berkas dan beberapa berkas kecil melalui API GitHub.

## Beberapa aplikasi dalam satu repositori

Jika repositori berisi beberapa aplikasi, misalnya Next.js di satu folder dan Laravel di folder lain, **Tambah aplikasi**
menampilkan semuanya. Yang dikenali adalah isi folder, bukan namanya, paling dalam tiga tingkat. Centang yang ingin dijalankan.

- **Setiap aplikasi berdiri sendiri**: bahasa, versi, variabel, batas RAM, riwayat, dan tombol kembali ke versi sebelumnya
  terpisah. Aplikasi hanya di-deploy jika foldernya berubah, atau folder bersama yang dipakainya.
- **Satu domain untuk frontend dan backend.** Backend menjawab bagian alamat yang Anda tentukan, misalnya `/api`; frontend menjawab
  sisanya. Awalan itu tidak dibuang, jadi backend menerima `/api/produk`, bukan `/produk`. Domain terpisah juga dapat dipakai. Aplikasi yang tidak
  terhubung dengan repositori yang sama perlu diizinkan dahulu di server: `sudo shiplite domain-share <nama> <domain>`.
- **Frontend statis yang disajikan oleh backend** cukup menjadi satu aplikasi. Panel menanyakannya jika susunan itu terlihat.
- **Variabel diisi per aplikasi.** Alamat backend diusulkan untuk nama yang cocok: alamat di dalam server untuk `API_URL`, alamat
  domain untuk `NEXT_PUBLIC_API_URL` atau `VITE_API_URL`. Variabel yang terakhir dibaca saat build, jadi nilainya tersimpan di
  berkas deployment di repositori dan **tidak boleh berisi rahasia**.
- **Satu pull request untuk semuanya**, berisi `.shiplite/<nama>.json` dan `.github/workflows/deploy-<nama>.yml` per aplikasi.

Yang perlu diketahui: frontend dan backend tidak terbit pada saat yang sama. Jika keduanya berubah sekaligus, backend sebaiknya
tetap menerima permintaan dari frontend versi lama.

## Cara manual, tanpa menghubungkan GitHub

1. **Aplikasi › Tambah aplikasi › Isi manual.** Pilih bahasa, isi nama dan domain, periksa **Pengaturan lanjutan**, lalu
   pilih **Buat aplikasi**.
2. Salin tiga secret (`DEPLOY_SSH_KEY`, `DEPLOY_HOST`, `DEPLOY_HOST_KEY`) ke repositori, lalu simpan `deploy.json` dan
   `.github/workflows/deploy.yml` yang ditampilkan. `DEPLOY_SSH_KEY` hanya ditampilkan sekali dan hilang saat halaman dimuat
   ulang; gantinya **Buat kunci baru**. Jika SSH server tidak memakai port 22, buat juga secret `DEPLOY_PORT`.
3. Tempel isi `.env` jika aplikasi membutuhkannya, lakukan commit, lalu push ke branch `main` (jika branch utamanya bernama
   lain, ubah dahulu di `deploy.yml`). Halaman menunggu deployment pertama dan menampilkan hasilnya.

## Yang dapat dilakukan di panel

| Halaman | Isi |
|---|---|
| Aplikasi | Status, versi, dan RAM setiap aplikasi; mulai ulang, kembali ke versi sebelumnya, hapus (dengan atau tanpa datanya) |
| Aplikasi › satu aplikasi | Riwayat deployment dengan judul commit, penyebab dan langkah perbaikan deployment yang gagal, variabel lingkungan, log, perintah sekali jalan, memperbarui sambungan GitHub |
| Domain | Status DNS dan sertifikat, sinkronkan DNS, pemeriksaan domain manual, pindahkan domain ke server ini |
| Database | Buat atau hubungkan PostgreSQL dan MariaDB/MySQL, hubungkan ke aplikasi, tes koneksi, cadangkan dan pulihkan, impor data |
| Cadangan | Cadangkan sekarang, periksa, pulihkan |
| Aktivitas | Peringatan, proses yang berjalan beserta log-nya, dan riwayat tindakan semua pengguna |
| Kondisi server | CPU, RAM (per aplikasi dan layanan database), disk, grafik tujuh hari, dan hasil `shiplite check`: yang bermasalah langsung tampil, sisanya di **Lihat rincian** |
| Runtime | Pasang dan hapus versi Node, PHP, dan Python; perbarui Node dan PHP. Program Go, Rust, dan Bun tidak memerlukan runtime di server |
| Sambungan | Satu tab untuk setiap jenis: repositori (GitHub), domain (Cloudflare), cadangan, dan notifikasi. Hubungkan, tes, putuskan |
| Pengaturan | Akun, akses panel, ringkasan harian, pengguna, versi |
| Ruang, Pemakaian | Hanya di server yang dibagi: anggota dan jatah setiap ruang, serta RAM, CPU, dan disk yang dipakainya |
| Panduan | Cara menggunakan panel, per topik (`/guide`) |

Deployment yang gagal, di GitHub maupun di server, dijelaskan di halaman aplikasinya beserta buktinya. Padanannya di
terminal: `sudo shiplite explain <nama>`.

Tindakan berisiko meminta kode 2FA lagi. Untuk Variabel dan Perintah, satu kode berlaku 10 menit untuk satu aplikasi.
Pekerjaan panjang tetap berjalan walaupun tab ditutup atau panel dimulai ulang, dan hanya satu pekerjaan berjalan pada
satu waktu. Di server yang dibagi, perintah aplikasi dari ruang yang berbeda dapat berjalan bersamaan.

## Yang tetap di terminal

| Perintah | Alasan |
|---|---|
| Memasang dan memperbarui Shiplite (`shiplite-install.sh`, `panel-deploy`) | Mengganti program yang menjalankan panel itu sendiri |
| Memperbarui Python (`sudo apt update && sudo apt upgrade`) | Python berasal dari paket Ubuntu dan diperbarui bersama sistem operasi |
| `panel-setup-code` | Membuktikan bahwa pembuat admin pertama memang pemilik server |
| Menghubungkan repositori yang sudah memiliki secret deployment (`github-link <nama> <pemilik/repo>`): diisi sendiri, atau tersisa dari aplikasi yang dihapus tanpa secret-nya | Secret itu mungkin masih digunakan server lain, jadi hanya diganti atas izin Anda |
| `agent-access` | Memberi aplikasi lain akses ke agent, jadi sengaja tidak dapat dilakukan dari panel |
| Memulihkan cadangan panel (`backup-restore panel`) | Panel berhenti selama datanya diganti |
| Variabel panel di luar notifikasi (`env panel`, `env-set panel`, `env-unset panel`) | Dapat mengubah program yang dijalankan panel |
| Menghapus panel dan menjalankan perintah di dalamnya (`remove panel`, `exec panel`) | Panel tidak boleh mengubah dirinya sendiri |
| Melihat nilai variabel yang tersimpan (`env <nama>`) | Panel hanya menampilkan nama variabel |
| Perintah aplikasi yang membaca masukan atau berjalan lebih dari 10 menit (`exec <nama>`) | Perintah di panel tidak memiliki masukan dan dihentikan setelah 10 menit |
| Membuka alamat IP atau alamat tunnel panel selama Cloudflare Access aktif (`panel-ip on`, `panel-tunnel on`), dan cara akses darurat lainnya | Lihat [Akses panel](panel-access.md) |

`runtime ensure` dan `backup-run` tidak perlu dijalankan sendiri: keduanya dipanggil installer dan jadwal cadangan malam.
Perintah lain di `sudo shiplite help` memiliki padanan di panel, dan keduanya dapat digunakan bergantian.
