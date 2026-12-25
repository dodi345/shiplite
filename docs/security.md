# Jika panel diambil alih

Panel dapat mengurus seluruh aplikasi, di semua ruang, jadi perlakukan aksesnya seperti akses ke server. Kode 2FA menahan sesi yang
dicuri dan laptop yang tertinggal dalam keadaan masuk. Kode itu **tidak** menahan penyerang yang menguasai proses panel,
karena panel sendiri yang memeriksanya.

| Penyerang yang menguasai proses panel | |
|---|---|
| **Dapat** | menghapus aplikasi beserta datanya; mendaftarkan aplikasi baru dan membuat kunci deployment baru, yang tetap berlaku setelah panel dipulihkan; membaca data dan variabel semua aplikasi melalui Perintah; mengubah variabel dan menjalankan kode sebagai user setiap aplikasi; mengalihkan cadangan berikutnya ke penyimpanan dan kunci miliknya; memindahkan domain; mengganti token Cloudflare; memutus sambungan; mengganti secret deployment dan membuat pull request di repositori yang dipilih; mengambil kunci GitHub App saat Anda menghubungkan GitHub; mengubah alamat panel dan mematikan Cloudflare Access; menambah pengguna panel; mengirim halaman palsu yang mencuri kata sandi atau kunci privat |
| **Tidak dapat, selama kernel dan agent tidak punya celah** | menjalankan perintah bebas sebagai root; membaca token Cloudflare, kunci penyimpanan, dan kunci GitHub App yang sudah tersimpan; membuka cadangan lama tanpa kunci privatnya; menghapus jejak di journald (`journalctl -t shiplite-agent`) |

Yang mengurangi risikonya: pasang Cloudflare Access di depan domain panel, atau tutup semua pintu dan buka panel hanya
melalui terowongan SSH. Aplikasi lain di server tidak mendapat kuasa panel. Kecuali yang Anda beri `agent-access`: aplikasi
itu tidak dapat memakai operasi admin (menghapus aplikasi, menjalankan perintah, mengatur cadangan) atau mengubah variabel
panel, tetapi dapat membaca log dan mengubah variabel aplikasi lain, memulai ulang dan mengembalikan versi semua aplikasi,
serta mengubah domain, Access, pintu IP, dan tunnel panel. Di server yang dibagi, aplikasi itu hanya menjangkau aplikasi
di ruangnya sendiri dan tidak dapat mengubah akses panel. Beri `agent-access` hanya ke aplikasi yang Anda percayai seperti panel itu
sendiri.

**Setelah kejadian**, memasang ulang panel saja belum cukup. Periksa juga dari terminal server:

- `sudo journalctl -t shiplite-agent -t shiplite-job -t shiplite`: semua perubahan yang dilakukan melalui panel. Untuk
  GitHub, catatannya menyebut App yang dihubungkan beserta pemiliknya, dan ID serta nama repositori yang menerima kunci
  deployment.
- `sudo cat /home/deploy/.ssh/authorized_keys`: setiap baris adalah kunci deployment yang masih berlaku, dengan nama
  aplikasinya di ujung baris. Hapus aplikasi yang tidak Anda kenal (`sudo shiplite remove <nama>`) dan ganti kunci yang
  lain (`sudo shiplite register <nama> --rotate-key`, lalu tempelkan ke secret `DEPLOY_SSH_KEY` di GitHub).
- **Kunci GitHub App**, jika GitHub pernah dihubungkan: anggap sudah diketahui. Panel tidak dapat membaca kunci yang sudah
  tersimpan. Namun, saat GitHub dihubungkan, kode sekali pakai dari GitHub melewati panel, dan siapa pun yang memegang kode
  itu dapat menukarnya dengan kunci App. Penyerang juga dapat memutus sambungan supaya Anda menghubungkannya lagi. Dengan
  kunci itu ia dapat menulis ke semua repositori yang dipilih, dari mana pun. Memutus sambungan di panel saja tidak
  mencabutnya:
  1. Hapus setiap App Shiplite di GitHub: **Settings › Developer settings › GitHub Apps**, pilih App-nya, lalu
     **Advanced › Delete GitHub App**. Untuk organisasi, mulai dari **Settings** organisasi itu.
  2. Di repositori yang dipilih, periksa commit, workflow, dan pull request yang tidak Anda kenal, lalu ganti semua secret
     lain di sana.
  3. Setelah panel dipasang ulang, putuskan sambungan lama di **Sambungan › GitHub**, lalu hubungkan lagi.
  4. Jalankan `sudo shiplite list` dan periksa kolom **REPOSITORI** untuk setiap aplikasi. Kunci baru dikirim ke repositori
     itu, dan penyerang dapat mengarahkannya ke repositori lain. Jika tidak sesuai, perbaiki dahulu dengan
     `sudo shiplite github-link <nama> <pemilik/repo>`.
  5. Setelah semuanya benar, pilih **Perbarui sambungan GitHub** di tab **Pengaturan** halaman setiap aplikasi;
     `DEPLOY_SSH_KEY` di GitHub ikut diperbarui.
- `sudo ls -l /var/spool/cron/crontabs`: Shiplite tidak pernah membuat crontab. Berkas bernama `app-<nama>` berarti
  sebuah aplikasi memasang jadwalnya sendiri, yang tetap berjalan setelah aplikasi itu di-deploy ulang. Lihat isinya, lalu
  hapus dengan `sudo crontab -r -u app-<nama>`.
- `sudo ls -l /var/lib/systemd/linger`: berkas bernama `app-<nama>` berarti sebuah aplikasi menyalakan layanan pengguna
  (`systemd --user`) miliknya sendiri, dan proses di dalamnya tetap berjalan setelah aplikasi itu di-deploy ulang.
  Matikan dengan `sudo loginctl disable-linger app-<nama>`, lalu `sudo loginctl terminate-user app-<nama>`.
- `sudo shiplite env <nama> --keys` untuk setiap aplikasi, termasuk `panel`: variabel yang tidak Anda kenal, terutama
  `NODE_OPTIONS` dan `LD_PRELOAD`, dapat memuat kode lain setiap kali aplikasi dimulai. Hapus dengan
  `sudo shiplite env-unset <nama> <VARIABEL>`.
- `sudo shiplite panel-url` dan `sudo shiplite backup-status`: alamat panel serta tujuan cadangan masih milik Anda.
- Semua sesi dan perangkat tepercaya: jalankan `sudo shiplite panel-user reset <nama>` untuk setiap pengguna panel, lalu
  selesaikan penyiapan ulangnya, karena sesi dan perangkat tepercaya pengguna itu baru berakhir saat itu. Hapus pengguna
  yang tidak Anda kenal di **Pengaturan › Pengguna**.
- Pengguna panel, token Cloudflare, kunci penyimpanan, token bot Telegram, webhook Discord, dan semua nilai variabel
  aplikasi: anggap sudah diketahui, lalu ganti.
