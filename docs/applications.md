# Aplikasi

## Aplikasi pertama dari panel

Anda memerlukan panel yang sudah dapat dibuka dan repositori GitHub yang berisi aplikasi Anda. Semua langkah dilakukan tanpa
terminal server.

1. **Hubungkan GitHub** (cukup sekali): buka **Sambungan › GitHub**, lalu pilih **Hubungkan GitHub**. Anda membuat *GitHub App*
   milik Anda di akun pribadi atau organisasi, lalu memasangnya pada repositori yang Anda pilih. Kunci App tersebut hanya
   disimpan di server Anda. App tersebut hanya memiliki izin pada repositori yang dipilih, yaitu membaca dan menulis kode,
   workflow, dan pull request, mengisi secret (tanpa dapat membaca nilainya), serta melihat hasil GitHub Actions.
2. Buka **Aplikasi › Tambah aplikasi**, lalu pilih repositori. Shiplite mengenali bahasa dan framework dari berkas di
   dalamnya. Pada tahap ini belum ada yang diubah.
3. **Periksa pengaturan yang dikenali**: nama, domain, dan **Pengaturan lanjutan** (build, berkas yang dikirim, perintah
   untuk menjalankan aplikasi, batas RAM, dan folder data). Untuk domain, pilih catatan DNS otomatis melalui Cloudflare atau
   [manual](connections.md#domain-tanpa-cloudflare). Runtime yang belum terpasang dapat dipasang dari halaman tersebut.
   **Buat aplikasi** meminta kode 2FA.

   <img src="assets/panel-tambah-aplikasi.png" alt="Halaman Tambah aplikasi: jenis aplikasi, nama, domain, dan pengaturan lanjutan" width="720">

4. **Isi variabel** yang dibutuhkan aplikasi. Nama variabel diambil dari berkas contoh seperti `.env.example`, sedangkan
   nilainya langsung disimpan di server tanpa melalui GitHub. Langkah ini tidak tersedia untuk situs statis.
5. **Buat pull request.** Shiplite mengisi secret deployment di repositori, lalu membuat satu pull request yang berisi
   `deploy.json` dan `.github/workflows/deploy.yml`. Berkas yang sudah ada tidak diubah.
6. **Gabungkan pull request itu di GitHub** setelah memeriksa perintah `build` di dalamnya. Build dimulai, dan panel
   menampilkan kemajuannya hingga aplikasi berjalan.

   <img src="assets/panel-aplikasi.png" alt="Halaman satu aplikasi: versi yang berjalan, pemakaian RAM, dan detailnya" width="720">

Setelah itu, setiap push ke branch utama akan men-deploy versi baru. Pengaturan aplikasi diubah di `deploy.json`. Format
lengkapnya (worker, header, pengalihan, dan lainnya) tersedia di [referensi engine](../engine/README.md).

**Server tidak pernah meng-clone repositori atau menjalankan build.** GitHub Actions membangun aplikasi, lalu mengirim
hasilnya ke server melalui SSH dengan kunci khusus untuk setiap aplikasi. Untuk mengenali aplikasi, server hanya membaca
daftar berkas dan beberapa berkas kecil melalui API GitHub.

## Beberapa aplikasi dalam satu repositori

Jika repositori berisi beberapa aplikasi, misalnya Next.js di satu folder dan Laravel di folder lain, **Tambah aplikasi**
menampilkan semuanya. Shiplite mengenali aplikasi dari isi folder, bukan dari namanya, hingga kedalaman tiga tingkat. Pilih
aplikasi yang ingin dijalankan.

- **Setiap aplikasi berdiri sendiri.** Bahasa, versi, variabel, batas RAM, riwayat, dan tombol untuk kembali ke versi
  sebelumnya terpisah. Aplikasi hanya di-deploy jika foldernya atau folder bersama yang digunakannya berubah.
- **Satu domain untuk frontend dan backend.** Backend menangani bagian alamat yang Anda tentukan, misalnya `/api`, sedangkan
  frontend menangani sisanya. Awalan tersebut tidak dihapus, sehingga backend menerima `/api/produk`, bukan `/produk`. Domain
  terpisah juga dapat digunakan. Aplikasi yang tidak terhubung dengan repositori yang sama harus diizinkan terlebih dahulu di
  server: `sudo shiplite domain-share <nama> <domain>`.
- **Frontend statis yang disajikan oleh backend** cukup menjadi satu aplikasi. Panel menanyakan hal ini jika susunan tersebut
  terdeteksi.
- **Variabel diisi per aplikasi.** Alamat backend diusulkan untuk nama variabel yang sesuai: alamat di dalam server untuk
  `API_URL`, dan alamat domain untuk `NEXT_PUBLIC_API_URL` atau `VITE_API_URL`. Variabel dengan alamat domain tersebut dibaca
  saat build, sehingga nilainya tersimpan di berkas deployment di repositori dan **tidak boleh berisi rahasia**.
- **Satu pull request untuk semuanya**, yang berisi `.shiplite/<nama>.json` dan `.github/workflows/deploy-<nama>.yml` untuk
  setiap aplikasi.

Perhatikan bahwa frontend dan backend tidak terbit pada saat yang sama. Jika keduanya berubah sekaligus, backend sebaiknya
tetap menerima permintaan dari frontend versi lama.

## Cara manual, tanpa menghubungkan GitHub

1. Buka **Aplikasi › Tambah aplikasi › Isi manual**. Pilih bahasa, isi nama dan domain, periksa **Pengaturan lanjutan**, lalu
   pilih **Buat aplikasi**.
2. Salin tiga secret (`DEPLOY_SSH_KEY`, `DEPLOY_HOST`, `DEPLOY_HOST_KEY`) ke repositori, lalu simpan `deploy.json` dan
   `.github/workflows/deploy.yml` yang ditampilkan. `DEPLOY_SSH_KEY` hanya ditampilkan sekali dan tidak tersedia lagi setelah
   halaman dimuat ulang. Untuk menggantinya, gunakan **Buat kunci baru**. Jika SSH server tidak menggunakan port 22, buat juga
   secret `DEPLOY_PORT`.
3. Tempelkan isi `.env` jika aplikasi membutuhkannya, lakukan commit, lalu push ke branch `main`. Jika branch utama memiliki
   nama lain, ubah terlebih dahulu di `deploy.yml`. Halaman tersebut menunggu deployment pertama dan menampilkan hasilnya.

## Yang dapat dilakukan di panel

| Halaman | Isi |
|---|---|
| Aplikasi | Status, versi, dan RAM setiap aplikasi; memulai ulang, mengembalikan ke versi sebelumnya, dan menghapus (dengan atau tanpa datanya) |
| Aplikasi › satu aplikasi | Riwayat deployment dengan judul commit, penyebab dan langkah perbaikan deployment yang gagal, variabel lingkungan, log, perintah sekali jalan, dan pembaruan sambungan GitHub |
| Domain | Status DNS dan sertifikat, sinkronisasi DNS, pemeriksaan domain manual, dan pemindahan domain ke server ini |
| Database | Membuat atau menghubungkan PostgreSQL dan MariaDB/MySQL, menghubungkannya ke aplikasi, menguji koneksi, mencadangkan, memulihkan, dan mengimpor data |
| Cadangan | Mencadangkan sekarang, memeriksa, dan memulihkan |
| Aktivitas | Peringatan, proses yang berjalan beserta log-nya, dan riwayat tindakan semua pengguna |
| Kondisi server | CPU, RAM (per aplikasi dan layanan database), disk, grafik tujuh hari, dan hasil `shiplite check`. Masalah langsung ditampilkan, sedangkan hasil lainnya tersedia di **Lihat rincian** |
| Runtime | Memasang dan menghapus versi Node, PHP, dan Python; memperbarui Node dan PHP. Program Go, Rust, dan Bun tidak memerlukan runtime di server |
| Sambungan | Satu tab untuk setiap jenis: repositori (GitHub), domain (Cloudflare), cadangan, dan notifikasi. Setiap sambungan dapat dihubungkan, diuji, dan diputuskan |
| Pengaturan | Akun, akses panel, ringkasan harian, pengguna, dan versi |
| Ruang, Pemakaian | Hanya di server yang digunakan bersama: anggota dan jatah setiap ruang, serta RAM, CPU, dan disk yang digunakannya |
| Panduan | Cara menggunakan panel, disusun per topik (`/guide`) |

Penyebab deployment yang gagal, baik di GitHub maupun di server, dijelaskan di halaman aplikasi beserta buktinya. Padanannya di
terminal adalah `sudo shiplite explain <nama>`.

Tindakan berisiko meminta kode 2FA lagi. Untuk Variabel dan Perintah, satu kode berlaku 10 menit untuk satu aplikasi.
Pekerjaan yang memerlukan waktu lama tetap berjalan meskipun tab ditutup atau panel dimulai ulang, dan hanya satu pekerjaan yang
berjalan pada satu waktu. Di server yang digunakan bersama, perintah aplikasi dari ruang yang berbeda dapat berjalan bersamaan.

## Yang tetap dilakukan di terminal

| Perintah | Alasan |
|---|---|
| Memasang dan memperbarui Shiplite (`shiplite-install.sh`, `panel-deploy`) | Mengganti program yang menjalankan panel itu sendiri |
| Memperbarui Python (`sudo apt update && sudo apt upgrade`) | Python berasal dari paket Ubuntu dan diperbarui bersama sistem operasi |
| `panel-setup-code` | Membuktikan bahwa pembuat admin pertama memang pemilik server |
| Menghubungkan repositori yang sudah memiliki secret deployment (`github-link <nama> <pemilik/repo>`), baik yang diisi secara manual maupun yang tersisa dari aplikasi yang dihapus tanpa secret-nya | Secret tersebut mungkin masih digunakan oleh server lain, sehingga hanya diganti atas izin Anda |
| `agent-access` | Memberi aplikasi lain akses ke agent, sehingga sengaja tidak dapat dilakukan dari panel |
| Memulihkan cadangan panel (`backup-restore panel`) | Panel berhenti selama datanya diganti |
| Mengelola variabel panel di luar notifikasi (`env panel`, `env-set panel`, `env-unset panel`) | Dapat mengubah program yang dijalankan panel |
| Menghapus panel dan menjalankan perintah di dalamnya (`remove panel`, `exec panel`) | Panel tidak boleh mengubah dirinya sendiri |
| Melihat nilai variabel yang tersimpan (`env <nama>`) | Panel hanya menampilkan nama variabel |
| Menjalankan perintah aplikasi yang membaca masukan atau berjalan lebih dari 10 menit (`exec <nama>`) | Perintah di panel tidak dapat menerima masukan dan dihentikan setelah 10 menit |
| Membuka akses panel melalui alamat IP atau tunnel selama Cloudflare Access aktif (`panel-ip on`, `panel-tunnel on`), dan cara akses darurat lainnya | Lihat [Akses panel](panel-access.md) |

`runtime ensure` dan `backup-run` tidak perlu Anda jalankan. Keduanya dijalankan otomatis oleh installer dan jadwal pencadangan
setiap malam. Perintah lain di `sudo shiplite help` memiliki padanan di panel, dan keduanya dapat digunakan bergantian.
