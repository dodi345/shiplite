# Cadangan dan kunci privat

Cadangan dienkripsi di server sebelum dikirim ke penyimpanan. Server hanya memegang **kunci publik**, yang hanya dapat
mengunci. **Kunci privat** dibuat di peramban saat Anda mengatur penyimpanan, ditampilkan sekali, dan tidak pernah
dikirim ke server. Saat memeriksa atau memulihkan, peramban menghitung kunci untuk satu berkas cadangan yang dipilih,
dan hanya kunci berkas itu yang dikirim.

<img src="assets/panel-cadangan.png" alt="Tab Cadangan satu database: hasil cadangan harian, daftar cadangan, tombol Periksa dan Pulihkan" width="720">

- **Melindungi dari:** orang yang mendapat isi bucket atau kunci aksesnya, orang yang mengambil disk server dan ingin
  membuka cadangan lama, isi log, dan perantara di jalur ke panel (termasuk Cloudflare pada akses melalui tunnel dan domain),
  sejauh kunci privatnya.
- **Tidak melindungi dari:** panel yang sudah diretas. Halaman tempat Anda mengetik kunci privat dikirim oleh panel
  itu sendiri, jadi halaman yang diubah penyerang dapat mencurinya. Jika Anda mencurigai panel, pulihkan melalui terminal
  dengan `sudo shiplite backup-restore`.
- **Kunci privat yang hilang tidak dapat diganti.** Cadangan yang dibuat dengan kunci itu tidak dapat dibuka oleh siapa
  pun. Simpan di pengelola kata sandi, jangan di server.

Peramban harus mendukung X25519 di WebCrypto. Jika tidak, panel menampilkan perintah terminal sebagai gantinya.
