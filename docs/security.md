# Keamanan

Panel dapat mengelola seluruh aplikasi di semua ruang. Karena itu, lindungi akses ke panel sebagaimana Anda melindungi akses
ke server. Halaman ini menjelaskan cara mengurangi risiko, dampak jika panel diretas, dan langkah pemulihannya.

## Mengurangi risiko

- **Batasi akses ke panel.** Aktifkan Cloudflare Access pada domain panel, atau nonaktifkan akses melalui internet dan buka
  panel hanya melalui SSH tunnel. Caranya tersedia di [Akses panel](panel-access.md).
- **Batasi izin `agent-access`.** Secara bawaan, aplikasi lain di server tidak memiliki izin untuk mengelola Shiplite.
  Berikan `agent-access` hanya kepada aplikasi yang Anda percayai setara dengan panel.

Aplikasi yang memiliki `agent-access`:

| Dapat | Tidak dapat |
|---|---|
| Membaca log dan mengubah variabel aplikasi lain | Menghapus aplikasi, menjalankan perintah, atau mengatur cadangan |
| Memulai ulang semua aplikasi dan mengembalikannya ke versi sebelumnya | Mengubah variabel panel |
| Mengubah domain, Cloudflare Access, akses melalui alamat IP, dan tunnel milik panel | |

Pada server yang digunakan bersama, izin tersebut hanya berlaku untuk aplikasi di ruang yang sama dan tidak mencakup
pengaturan akses panel.

## Dampak jika panel diretas

Autentikasi dua faktor (2FA) membatasi tindakan berisiko apabila sesi login dicuri atau laptop ditinggalkan dalam keadaan
masuk. Namun, 2FA **tidak** melindungi server dari penyerang yang telah menguasai proses panel, karena kode tersebut
diperiksa oleh panel itu sendiri.

**Penyerang yang menguasai proses panel dapat:**

- menghapus aplikasi beserta datanya;
- mendaftarkan aplikasi baru dan membuat kunci deployment baru, yang tetap berlaku setelah panel dipulihkan;
- membaca data dan variabel semua aplikasi melalui fitur **Perintah**;
- mengubah variabel dan menjalankan kode sebagai pengguna Linux milik setiap aplikasi;
- mengalihkan cadangan berikutnya ke penyimpanan dan kunci milik penyerang;
- memindahkan domain, mengganti token Cloudflare, dan memutuskan sambungan;
- mengganti secret deployment dan membuat pull request di repositori yang dipilih;
- mengambil kunci GitHub App pada saat Anda menghubungkan GitHub;
- mengubah alamat panel, menonaktifkan Cloudflare Access, dan menambahkan pengguna panel;
- menampilkan halaman palsu untuk mencuri kata sandi atau kunci privat.

**Selama tidak ada celah keamanan pada kernel dan agent, penyerang tidak dapat:**

- menjalankan sembarang perintah sebagai root;
- membaca token Cloudflare, kunci penyimpanan, dan kunci GitHub App yang sudah tersimpan;
- membuka cadangan lama tanpa kunci privatnya;
- menghapus catatan aktivitas di journald (`journalctl -t shiplite-agent`).

## Pemulihan setelah panel diretas

Memasang ulang panel saja tidak cukup. Lakukan juga pemeriksaan berikut melalui terminal server.

### 1. Periksa catatan aktivitas

```bash
sudo journalctl -t shiplite-agent -t shiplite-job -t shiplite
```

Catatan ini memuat semua perubahan yang dilakukan melalui panel. Untuk GitHub, catatan ini memuat App yang dihubungkan beserta
pemiliknya, serta ID dan nama repositori yang menerima kunci deployment.

### 2. Periksa kunci deployment

```bash
sudo cat /home/deploy/.ssh/authorized_keys
```

Setiap baris adalah kunci deployment yang masih berlaku, dengan nama aplikasi di akhir baris.

- Hapus aplikasi yang tidak Anda kenal: `sudo shiplite remove <nama>`.
- Ganti kunci aplikasi lainnya: `sudo shiplite register <nama> --rotate-key`, lalu salin kunci baru ke secret
  `DEPLOY_SSH_KEY` di GitHub.

### 3. Ganti kunci GitHub App

Lakukan langkah ini jika GitHub pernah dihubungkan, dan anggap kunci GitHub App telah bocor. Panel memang tidak dapat membaca
kunci yang sudah tersimpan. Namun, saat GitHub dihubungkan, kode sekali pakai dari GitHub dikirim melalui panel dan dapat
ditukarkan dengan kunci App. Penyerang juga dapat memutuskan sambungan agar Anda menghubungkannya kembali.

Dengan kunci tersebut, penyerang dapat mengubah isi semua repositori yang dipilih dari mana pun. Memutuskan sambungan di panel
tidak mencabut kunci tersebut, sehingga lakukan langkah berikut:

1. Hapus setiap App Shiplite di GitHub: buka **Settings › Developer settings › GitHub Apps**, pilih App, lalu pilih
   **Advanced › Delete GitHub App**. Untuk organisasi, mulai dari halaman **Settings** organisasi tersebut.
2. Pada repositori yang dipilih, periksa commit, workflow, dan pull request yang tidak Anda kenal, lalu ganti semua secret
   lainnya.
3. Setelah panel dipasang ulang, putuskan sambungan lama di **Sambungan › GitHub**, lalu hubungkan kembali.
4. Jalankan `sudo shiplite list` dan periksa kolom **REPOSITORI** untuk setiap aplikasi. Kunci baru akan dikirim ke
   repositori tersebut, dan penyerang mungkin telah menggantinya dengan repositori lain. Jika tidak sesuai, perbaiki terlebih
   dahulu dengan `sudo shiplite github-link <nama> <pemilik/repo>`.
5. Setelah semuanya sesuai, buka tab **Pengaturan** pada halaman setiap aplikasi, lalu pilih **Perbarui sambungan GitHub**.
   Secret `DEPLOY_SSH_KEY` di GitHub akan ikut diperbarui.

### 4. Periksa proses yang dipasang oleh aplikasi

Jadwal dan layanan berikut tetap berjalan meskipun aplikasi di-deploy ulang.

- **Crontab:** jalankan `sudo ls -l /var/spool/cron/crontabs`. Shiplite tidak pernah membuat crontab, sehingga berkas
  `app-<nama>` menandakan bahwa aplikasi tersebut memasang jadwalnya sendiri. Periksa isinya, lalu hapus dengan
  `sudo crontab -r -u app-<nama>`.
- **Layanan pengguna:** jalankan `sudo ls -l /var/lib/systemd/linger`. Berkas `app-<nama>` menandakan bahwa aplikasi tersebut
  mengaktifkan layanan `systemd --user` miliknya sendiri. Nonaktifkan dengan `sudo loginctl disable-linger app-<nama>`, lalu
  `sudo loginctl terminate-user app-<nama>`.

### 5. Periksa variabel aplikasi

Jalankan `sudo shiplite env <nama> --keys` untuk setiap aplikasi, termasuk `panel`. Perhatikan variabel yang tidak Anda kenal,
terutama `NODE_OPTIONS` dan `LD_PRELOAD`, karena keduanya dapat memuat kode lain setiap kali aplikasi dimulai. Hapus dengan
`sudo shiplite env-unset <nama> <VARIABEL>`.

### 6. Periksa alamat panel dan tujuan cadangan

Jalankan `sudo shiplite panel-url` dan `sudo shiplite backup-status`. Pastikan alamat panel dan tujuan cadangan masih milik
Anda.

### 7. Atur ulang pengguna panel

- Hapus pengguna yang tidak Anda kenal di **Pengaturan › Pengguna**.
- Jalankan `sudo shiplite panel-user reset <nama>` untuk setiap pengguna lainnya, lalu selesaikan penyiapan ulang akunnya. Sesi
  dan perangkat tepercaya pengguna tersebut baru berakhir setelah penyiapan ulang selesai.

### 8. Ganti semua kredensial

Anggap semua kredensial berikut telah bocor, lalu ganti: token Cloudflare, kunci penyimpanan, token bot Telegram, webhook
Discord, dan semua nilai variabel aplikasi.
