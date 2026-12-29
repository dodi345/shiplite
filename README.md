<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/shiplite-logo-dark.svg">
    <img src="docs/assets/shiplite-logo.svg" alt="Shiplite" width="320">
  </picture>
</h1>

[![CI](https://github.com/dodi345/shiplite/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/dodi345/shiplite/actions/workflows/ci.yml)
[![Lisensi: MIT](https://img.shields.io/badge/lisensi-MIT-blue.svg)](LICENSE)

**PaaS ringan untuk server kecil milik Anda sendiri.** Hubungkan repositori GitHub, lalu setiap `git push` menjadi aplikasi
yang berjalan dengan HTTPS. Shiplite tidak memerlukan Docker dan dapat berjalan di server dengan RAM 1 GB.

<img src="docs/assets/panel-aplikasi.png" alt="Panel Shiplite: halaman satu aplikasi dengan versi yang berjalan, pemakaian RAM, dan detailnya" width="800">

> **Status: pra-rilis.** Shiplite sudah dapat digunakan, tetapi belum dinyatakan stabil.

## Fitur

- **Deployment dari GitHub.** Bahasa dan framework dikenali otomatis, dan pengaturannya diusulkan melalui pull request.
- **Beberapa aplikasi dalam satu repositori.** Frontend dan backend dikenali di foldernya masing-masing dan dapat berbagi satu
  domain.
- **HTTPS dan domain.** Sertifikat terbit otomatis. Catatan DNS dapat dibuat otomatis melalui Cloudflare.
- **Kembali ke versi sebelumnya.** Versi baru yang gagal akan dibatalkan otomatis, dan versi lama dapat dikembalikan dari panel.
- **Penjelasan kegagalan.** Deployment yang gagal ditampilkan dengan penyebab, langkah perbaikan, dan bukti dari log.
- **Database.** PostgreSQL atau MariaDB dapat dibuat di server, dan database yang sudah ada dapat dihubungkan.
- **Cadangan terenkripsi.** Cadangan dikirim setiap hari ke penyimpanan apa pun yang kompatibel dengan S3.
- **Pemantauan.** Panel menampilkan grafik CPU, RAM, dan disk, serta mengirim peringatan ke Telegram atau Discord.
- **Berbagi server.** Setiap orang atau tim memiliki ruang, sambungan, dan jatahnya sendiri.

**Bahasa yang didukung:** Node.js, PHP, Python, Go, Rust, Bun, dan situs statis.
[Lihat framework dan batasannya](docs/languages.md).

## Cara kerja

```
git push  →  GitHub Actions membangun aplikasi  →  server menjalankan hasilnya
```

Build tidak pernah berjalan di server, sehingga RAM server tersedia untuk aplikasi. Setiap aplikasi berjalan sebagai layanan
systemd dengan pengguna Linux tersendiri, dan diakses melalui Caddy. Saat tidak ada aktivitas, Shiplite menggunakan kurang dari
100 MB RAM.

## Persyaratan

- Server baru dengan Ubuntu 24.04 (x86_64), RAM minimal 1 GB, dan alamat IPv4 publik
- Akses root, serta port 80 dan 443 yang terbuka
- Aplikasi di repositori GitHub

Domain tidak wajib untuk memasang dan membuka panel.

## Memulai

**1. Pasang di server.** Pada akhir proses, installer menampilkan alamat panel dan kode setup.

```bash
curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.9.0-rc.2/shiplite-install.sh \
  | sudo bash -s -- --version v0.9.0-rc.2
```

**2. Buka alamat panel**, masukkan kode setup, lalu buat akun admin.

**3. Tambahkan aplikasi.** Hubungkan GitHub di **Sambungan**, pilih repositori di **Tambah aplikasi**, lalu gabungkan pull
request yang dibuat Shiplite.

Penjelasan lengkap tersedia di [Pemasangan dan pembaruan](docs/installation.md) dan [Aplikasi pertama](docs/applications.md).

## Dokumentasi

| Topik | Isi |
|---|---|
| [Pemasangan dan pembaruan](docs/installation.md) | Opsi pemasangan, akun admin, pemeriksaan server |
| [Akses panel](docs/panel-access.md) | Alamat panel, domain, Cloudflare Access, dan SSH tunnel |
| [Aplikasi](docs/applications.md) | Menambahkan aplikasi, serta tindakan yang dilakukan di panel dan di terminal |
| [Bahasa dan framework](docs/languages.md) | Bahasa dan framework yang didukung, syarat, dan batasannya |
| [Sambungan](docs/connections.md) | GitHub, Cloudflare, penyimpanan, notifikasi, dan domain tanpa Cloudflare |
| [Database](docs/database.md) | Membuat, menghubungkan, mengimpor, dan memulihkan |
| [Cadangan](docs/backup.md) | Enkripsi dan kunci privat |
| [Berbagi server](docs/sharing.md) | Ruang, peran, jatah, dan batas kepercayaan |
| [Keamanan](docs/security.md) | Mengurangi risiko dan memulihkan panel yang diretas |
| [Catatan pembaruan](docs/upgrade-notes.md) | Perubahan di setiap versi |
| [Referensi engine](engine/README.md) | `deploy.json`, semua perintah, dan pemecahan masalah |

## Batasan

- Satu panel mengelola satu server, dan repositori aplikasi harus berada di GitHub.
- Image Docker, WordPress, Java, Ruby, dan .NET belum didukung.

## Pengembangan

Repositori ini berisi [`engine/`](engine/README.md) (program di server), [`panel/`](panel/README.md) (panel web), dan `release/`
(paket rilis beserta pengujiannya). Laporkan masalah atau usulan melalui
[GitHub Issues](https://github.com/dodi345/shiplite/issues).

## Lisensi

[MIT](LICENSE)
