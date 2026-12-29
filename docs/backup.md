# Cadangan dan kunci privat

Cadangan dienkripsi di server sebelum dikirim ke penyimpanan. Server hanya menyimpan **kunci publik**, yang hanya dapat
digunakan untuk mengenkripsi. **Kunci privat** dibuat di peramban saat Anda mengatur penyimpanan, ditampilkan sekali, dan tidak
pernah dikirim ke server. Saat Anda memeriksa atau memulihkan cadangan, peramban menghitung kunci untuk satu berkas cadangan yang
dipilih, dan hanya kunci berkas tersebut yang dikirim.

<img src="assets/panel-cadangan.png" alt="Tab Cadangan satu database: hasil cadangan harian, daftar cadangan, tombol Periksa dan Pulihkan" width="720">

- **Enkripsi ini melindungi dari** pihak yang memperoleh isi bucket atau kunci aksesnya, pihak yang mengambil disk server dan
  ingin membuka cadangan lama, serta kebocoran melalui isi log. Khusus untuk kunci privat, enkripsi ini juga melindungi dari
  perantara di jalur menuju panel, termasuk Cloudflare pada akses melalui tunnel dan domain.
- **Enkripsi ini tidak melindungi dari** panel yang sudah diretas. Halaman tempat Anda mengetik kunci privat dikirim oleh panel
  itu sendiri, sehingga halaman yang telah diubah penyerang dapat mencuri kunci tersebut. Jika Anda mencurigai panel telah
  diretas, pulihkan cadangan melalui terminal dengan `sudo shiplite backup-restore`.
- **Kunci privat yang hilang tidak dapat diganti.** Cadangan yang dibuat dengan kunci tersebut tidak dapat dibuka oleh siapa
  pun. Simpan kunci privat di pengelola kata sandi, bukan di server.

Peramban harus mendukung X25519 di WebCrypto. Jika tidak, panel menampilkan perintah terminal sebagai gantinya.
