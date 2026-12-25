# Berbagi server

Satu server dapat digunakan beberapa orang. Setiap orang atau tim mendapat **ruang**: aplikasi, GitHub, Cloudflare,
penyimpanan cadangan, dan notifikasinya sendiri, tanpa melihat milik ruang lain.

- **Memulai:** **Pengaturan › Pengguna › Pakai server ini bersama**. Isi nama ruang dan nama pengguna anggota pertamanya,
  lalu kirimkan undangan yang tampil. Yang sudah ada di server menjadi ruang **Utama**.
- **Peran:** pengelola mengurus server, ruang, anggota, runtime, dan akses panel. Anggota hanya mengurus ruangnya, dan semua
  anggota satu ruang memiliki kuasa yang sama di sana.
- **Jatah RAM dan disk opsional.** Tanpa jatah, semua ruang berbagi RAM dan disk, jadi satu ruang dapat menghabiskannya. CPU
  dibagi rata saat server sibuk. Jatah diatur saat membuat ruang atau sesudahnya, dan dapat dihapus lagi.
- **Domain:** domain yang sama dengan milik ruang lain, di atasnya, atau di bawahnya ditolak. Untuk yang di atas atau di
  bawahnya, pengelola dapat memberi izin per domain; domain yang sama persis tidak pernah dapat digunakan dua ruang.
- **Membekukan ruang** adalah rem darurat: semua yang berjalan di ruang itu langsung dihentikan, dan datanya tetap. Dapat
  dicairkan lagi.
- **Menghapus ruang** membuat cadangan terakhir lebih dahulu, juga dari databasenya, lalu menghapus database itu. Jika ada
  data yang tidak termasuk di dalamnya, tidak ada yang dihapus, kecuali Anda memilih menghapus tanpa cadangan terakhir.
  Cadangan itu berada di folder `spaces/<id ruang lama>/` di penyimpanannya. Untuk memakainya lagi, salin dahulu ke folder
  ruang tujuan, dan atur penyimpanan ruang itu dengan kunci cadangan yang lama. Aplikasi lalu dapat dipulihkan seperti
  biasa; database hanya melalui terminal, selalu sebagai database baru ([referensi engine](../engine/README.md) bagian 7).
- **Anggota keluar:** keluarkan dari halaman ruangnya. Jika ia anggota terakhir, bekukan ruangnya, pindahkan aplikasinya,
  atau hapus ruang itu beserta datanya.

Padanannya di terminal: `sudo shiplite space`, dan `--space <ruang>` pada perintah sambungan serta cadangan
([referensi engine](../engine/README.md) bagian 12).

**Batas kepercayaan.** Berbagilah hanya dengan orang yang saling percaya:

- Pemegang root, termasuk pengelola dengan akses SSH, dapat melihat semuanya: data, variabel, kunci GitHub App, token
  Cloudflare, dan kunci penyimpanan semua ruang. Token bot Telegram dan webhook Discord setiap ruang berada di database
  panel, yang ikut dicadangkan ke penyimpanan ruang Utama, jadi pemegang kunci cadangannya juga dapat membacanya.
  Pengelola juga dapat mengatur ulang akun anggota, lalu masuk sebagai orang itu. Jika itu tidak dapat diterima, gunakan
  server sendiri.
- Panel yang diambil alih dapat bertindak sebagai siapa pun, dan celah pada kernel atau runtime mengenai semua ruang.
- Aplikasi dapat menghubungi port aplikasi lain di dalam server, jadi setiap aplikasi tetap harus memeriksa penggunanya
  sendiri.
- Aplikasi dapat membaca nama, repositori, domain, dan port semua aplikasi di server ini dari berkas sistem, termasuk milik ruang lain.
  Data dan kode aplikasi lain tidak dapat dibaca aplikasi lain; situs statis memang publik.
- Semua ruang memakai satu alamat IP. Penyalahgunaan oleh satu orang dapat membuat server diblokir untuk semua.
