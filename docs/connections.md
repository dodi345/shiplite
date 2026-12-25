# Sambungan

Semua sambungan **opsional** dan diatur di halaman **Sambungan**. Shiplite tidak memiliki akun atau layanan pusat: setiap
pemilik server memakai akunnya sendiri, dan token serta kuncinya disimpan di servernya sendiri.

| Sambungan | Gunanya | Tanpa sambungan ini |
|---|---|---|
| GitHub | Mengenali aplikasi, mengisi secret, membuat pull request, dan menampilkan kemajuan build | Secret dan kedua berkas disalin sendiri. Aplikasi yang sudah disiapkan tetap dapat di-deploy |
| Cloudflare DNS | Membuat dan memperbarui catatan DNS domain aplikasi | Catatan DNS dibuat sendiri, di penyedia domain mana pun. Tunnel panel tetap berfungsi, karena tidak memakai akun |
| Penyimpanan cadangan: Cloudflare R2, Backblaze B2, AWS S3, MinIO, atau layanan lain yang kompatibel dengan S3 | Menyimpan cadangan harian yang terenkripsi di luar server, untuk data yang tercantum di `backup` pada `deploy.json` | Aplikasi tetap berjalan, tetapi datanya hanya ada di server itu |
| Telegram | Mengirim peringatan, ringkasan harian, dan alamat panel yang berganti. Tekan **Start** di bot Anda sebelum mengirim pesan uji | Peringatan tetap tampil di **Aktivitas** |
| Discord | Sama dengan Telegram, ke satu kanal melalui webhook | Sama dengan Telegram. Satu saluran sudah cukup |
| Healthchecks.io | Memberi tahu Anda jika seluruh server mati | Peringatan lain tetap berfungsi, tetapi server yang mati total tidak dapat mengabarkannya |

## Domain tanpa Cloudflare

Domain boleh berada di penyedia mana pun. Saat menambah aplikasi, pilih **Manual** pada **Catatan DNS**; tanpa Cloudflare,
hanya itu pilihannya. Lalu buat satu catatan untuk setiap domain di penyedia domain Anda:

| Jenis | Nama | Nilai |
|---|---|---|
| `A` | `toko` untuk `toko.example.com`, atau `@` untuk `example.com` | alamat IPv4 server, misalnya `203.0.113.10` |

Hapus catatan `AAAA` dengan nama yang sama jika mengarah ke server lain. Panel menampilkan catatan yang harus dibuat dan
memeriksanya: di langkah terakhir penambahan aplikasi, dan sesudahnya di **Domain › Domain manual** dengan tombol
**Periksa**. Sertifikat HTTPS dibuat otomatis setelah deployment pertama selesai dan catatannya benar. Shiplite tidak
mengubah catatan manual, jadi perbarui sendiri jika alamat server berganti.

Jika Cloudflare terhubung, mode dipilih per domain dan dapat diubah di halaman **Domain**, atau dengan
`sudo shiplite dns-manual <domain>` dan `sudo shiplite dns-auto <domain>`.
