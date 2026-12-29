# Berbagi server

Satu server dapat digunakan oleh beberapa orang. Setiap orang atau tim memperoleh **ruang** yang memiliki aplikasi, sambungan
GitHub dan Cloudflare, penyimpanan cadangan, serta notifikasinya sendiri. Ruang lain tidak terlihat dari ruang tersebut.

- **Memulai:** buka **Pengaturan › Pengguna › Pakai server ini bersama**. Isi nama ruang dan nama pengguna untuk anggota
  pertamanya, lalu kirimkan undangan yang ditampilkan. Semua yang sudah ada di server menjadi ruang **Utama**.
- **Peran:** pengelola mengatur server, ruang, anggota, runtime, dan akses panel. Anggota hanya mengelola ruangnya, dan semua
  anggota dalam satu ruang memiliki wewenang yang sama di ruang tersebut.
- **Jatah RAM dan disk bersifat opsional.** Tanpa jatah, semua ruang berbagi RAM dan disk, sehingga satu ruang dapat
  menghabiskannya. CPU dibagi rata saat server sibuk. Jatah dapat diatur saat membuat ruang atau setelahnya, dan dapat dihapus
  kembali.
- **Domain:** domain yang sama dengan milik ruang lain, domain induknya, atau subdomainnya akan ditolak. Untuk domain induk atau
  subdomain, pengelola dapat memberikan izin per domain. Domain yang sama persis tidak pernah dapat digunakan oleh dua ruang.
- **Membekukan ruang** digunakan dalam keadaan darurat. Semua yang berjalan di ruang tersebut langsung dihentikan, sedangkan
  datanya tetap tersimpan. Pembekuan dapat dibatalkan.
- **Menghapus ruang** membuat cadangan terakhir terlebih dahulu, termasuk cadangan databasenya, lalu menghapus database tersebut.
  - Jika ada data yang tidak termasuk dalam cadangan, tidak ada yang dihapus, kecuali jika Anda memilih menghapus tanpa cadangan
    terakhir.
  - Cadangan tersebut berada di folder `spaces/<id ruang lama>/` di penyimpanannya. Untuk menggunakannya lagi, salin terlebih
    dahulu ke folder ruang tujuan, lalu atur penyimpanan ruang tersebut dengan kunci cadangan yang lama.
  - Setelah itu, aplikasi dapat dipulihkan seperti biasa. Database hanya dapat dipulihkan melalui terminal dan selalu menjadi
    database baru ([referensi engine](../engine/README.md) bagian 7).
- **Anggota yang keluar:** keluarkan anggota tersebut dari halaman ruangnya. Jika ia adalah anggota terakhir, bekukan ruangnya,
  pindahkan aplikasinya, atau hapus ruang tersebut beserta datanya.

Padanannya di terminal adalah `sudo shiplite space`, serta opsi `--space <ruang>` pada perintah sambungan dan cadangan
([referensi engine](../engine/README.md) bagian 12).

**Batas kepercayaan.** Gunakan server bersama hanya dengan orang yang saling percaya:

- Pemegang akses root, termasuk pengelola dengan akses SSH, dapat melihat semuanya: data, variabel, kunci GitHub App, token
  Cloudflare, dan kunci penyimpanan semua ruang. Token bot Telegram dan webhook Discord setiap ruang berada di database panel
  yang ikut dicadangkan ke penyimpanan ruang Utama, sehingga pemegang kunci cadangan ruang tersebut juga dapat membacanya.
  Pengelola juga dapat mengatur ulang akun anggota, lalu masuk sebagai anggota tersebut. Jika hal ini tidak dapat diterima,
  gunakan server terpisah.
- Panel yang diretas dapat bertindak sebagai siapa pun, dan celah keamanan pada kernel atau runtime berdampak pada semua ruang.
- Aplikasi dapat menghubungi port aplikasi lain di dalam server, sehingga setiap aplikasi tetap harus memeriksa penggunanya
  sendiri.
- Aplikasi dapat membaca nama, repositori, domain, dan port semua aplikasi di server ini dari berkas sistem, termasuk milik ruang
  lain. Data dan kode suatu aplikasi tidak dapat dibaca oleh aplikasi lain, tetapi isi situs statis memang bersifat publik.
- Semua ruang menggunakan satu alamat IP. Penyalahgunaan oleh satu orang dapat menyebabkan server diblokir bagi semua ruang.
