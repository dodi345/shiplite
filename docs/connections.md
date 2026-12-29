# Sambungan

Semua sambungan bersifat **opsional** dan diatur di halaman **Sambungan**. Shiplite tidak memiliki akun atau layanan pusat.
Setiap pemilik server menggunakan akunnya sendiri, dan token serta kuncinya disimpan di server miliknya.

| Sambungan | Kegunaan | Tanpa sambungan ini |
|---|---|---|
| GitHub | Mengenali aplikasi, mengisi secret, membuat pull request, dan menampilkan kemajuan build | Secret dan kedua berkas disalin secara manual. Aplikasi yang sudah disiapkan tetap dapat di-deploy |
| Cloudflare DNS | Membuat dan memperbarui catatan DNS domain aplikasi | Catatan DNS dibuat secara manual di penyedia domain mana pun. Tunnel panel tetap berfungsi karena tidak memerlukan akun |
| Penyimpanan cadangan: Cloudflare R2, Backblaze B2, AWS S3, MinIO, atau layanan lain yang kompatibel dengan S3 | Menyimpan cadangan harian yang terenkripsi di luar server, untuk data yang tercantum di `backup` pada `deploy.json` | Aplikasi tetap berjalan, tetapi datanya hanya tersimpan di server tersebut |
| Telegram | Mengirim peringatan, ringkasan harian, dan alamat panel yang berganti. Tekan **Start** di bot Anda sebelum mengirim pesan uji | Peringatan tetap tampil di **Aktivitas** |
| Discord | Sama dengan Telegram, tetapi dikirim ke satu kanal melalui webhook | Sama dengan Telegram. Satu saluran sudah cukup |
| Healthchecks.io | Memberi tahu Anda jika seluruh server tidak berjalan | Peringatan lain tetap berfungsi, tetapi server yang tidak berjalan sama sekali tidak dapat mengirim pemberitahuan |

## Domain tanpa Cloudflare

Domain dapat dikelola di penyedia mana pun. Saat menambahkan aplikasi, pilih **Manual** pada **Catatan DNS**. Jika Cloudflare
tidak terhubung, hanya pilihan tersebut yang tersedia. Kemudian, buat satu catatan untuk setiap domain di penyedia domain Anda:

| Jenis | Nama | Nilai |
|---|---|---|
| `A` | `toko` untuk `toko.example.com`, atau `@` untuk `example.com` | alamat IPv4 server, misalnya `203.0.113.10` |

Hapus catatan `AAAA` dengan nama yang sama jika catatan tersebut mengarah ke server lain. Panel menampilkan catatan yang harus
dibuat dan memeriksanya pada langkah terakhir penambahan aplikasi. Setelah itu, pemeriksaan tersedia di **Domain › Domain
manual** dengan tombol **Periksa**. Sertifikat HTTPS dibuat otomatis setelah deployment pertama selesai dan catatan DNS sudah
benar. Shiplite tidak mengubah catatan manual, sehingga Anda perlu memperbaruinya jika alamat server berganti.

Jika Cloudflare terhubung, mode dipilih untuk setiap domain. Mode tersebut dapat diubah di halaman **Domain**, atau dengan
`sudo shiplite dns-manual <domain>` dan `sudo shiplite dns-auto <domain>`.
