# Shiplite Fase 2a: Semua dari panel (rancangan teknis)

Status: **disetujui pemilik 2026-12-22** ("oke gas"). Rilis sasaran: `v0.4.0`, setelah
Fase 1b (`v0.3.0`). Rilis berikutnya, `v0.5.0` (Fase 2b), menyambungkan GitHub.

## Tujuan

Pemilik mengurus server dari panel tanpa membuka terminal: mendaftarkan app, menghapus, backup, pulih, DNS, runtime,
perintah sekali jalan, dan pengguna. Tampilan panel dirombak: sidebar berisi menu tetap, dan daftar app pindah ke
halaman Aplikasi dalam bentuk tabel.

Permintaan pemilik (2026-12-22): "gua juga mau semua command register app, bisa dilakukan di GUI, dan sidebar panel
juga harus diupdate, contoh sidebar app list, isinya daftar app dalam table, INTINYA REVAMP UI GUI + COMMAND BISA DI
GUI JUGA".

**Bukan tujuan v0.4.0** (masuk v0.5.0 atau sesudahnya):
- Menyambungkan GitHub, memilih repo, mengisi secret otomatis, menebak framework.
- Menyimpan pengaturan app di server. `deploy.json` di repo tetap sumber kebenaran; panel hanya membuatkan contohnya.
- Mengatur worker, cron, redirect `www`, dan proteksi password dari GUI. Tetap lewat `deploy.json`.
- Penyedia DNS selain Cloudflare.
- Peran pengguna. Semua pengguna panel tetap punya akses penuh.

**Anti-tujuan** (gagal walaupun secara teknis jalan):
- Panel bisa menjalankan perintah bebas sebagai root.
- Kunci privat backup sampai ke server atau ke log.
- Laptop yang tertinggal dalam keadaan login cukup untuk menghapus app atau membaca data.
- App lain yang punya `agent-access` ikut mendapat kuasa baru.
- Pekerjaan terputus di tengah karena tab ditutup atau panel di-restart.
- RAM terpakai Shiplite saat diam melewati 100 MB.
- Perintah terminal yang ada sekarang berubah perilaku, kecuali yang disebut di bagian 10.

## Keadaan sekarang (hasil pemeriksaan)

- **Agent** (`engine/lib/agent.js`): 13 operasi, satu proses root per permintaan, satu jawaban, dihentikan setelah
  300 detik (`RuntimeMaxSec`). Komentar di kepala filenya menyatakan sengaja tidak ada register, remove, dan exec.
  Rancangan ini mengubah keputusan itu dengan pagar di bagian 2 dan 3.
- **Izin agent berlaku per grup.** `sudo shiplite agent-access <app>` memasukkan app ke grup `platform-agent`, grup yang
  sama dengan panel. Operasi baru di socket yang sama otomatis terbuka untuk app itu.
- **Logika perintah** banyak berada di fungsi privat `cli.js` yang mencetak teks dan bertanya lewat terminal
  (`register`, `remove`, `dnsSetup`, `dnsSync`, `dnsOrigin`, `backupSetup`, `backupStatus`). Agent tidak bisa memakainya.
- **Mengubah env sama dengan menjalankan kode.** `env-set` menerima nama apa pun, termasuk `NODE_OPTIONS`, untuk app mana
  pun termasuk `panel`. App yang punya `agent-access` hari ini sudah bisa menguasai panel lewat jalan ini. Pembacaan nilai
  tetap tertutup: agent hanya mengembalikan nama variabel.
- **Panel belum mengenal tipe `php` dan `binary`** (`panel/src/agent.ts`): app PHP dan Go tampil, tapi tidak dipantau dan
  tidak punya tombol untuk app service.
- **Bug lama yang jadi penting (dari membaca kode, belum direproduksi):** `remove` menulis ulang `authorized_keys` milik
  user `deploy` tanpa mengembalikan pemiliknya. File menjadi milik root dengan mode 600, sehingga sshd (yang membacanya
  sebagai `deploy`) kemungkinan besar menolak **semua** deploy sampai ada `register` berikutnya.
- **Restart, restore, dan remove tidak mengambil kunci deploy app**, jadi bisa bertabrakan dengan deploy dari GitHub.
  Backup malam dan backup manual juga tidak saling menunggu.

## Pendekatan yang dipertimbangkan

1. **Operasi agent sempit + pekerjaan berlog.** *(Dipilih.)* Tiap tombol memanggil satu operasi dengan argumen yang
   diperiksa. Kode CLI dipecah menjadi fungsi yang mengembalikan data, dipakai CLI dan agent. Kerjanya paling banyak,
   tapi batas kuasa panel tetap bisa dibaca dari satu daftar.
2. **Panel menjalankan perintah CLI lewat sudo dan membaca teksnya.** Lebih cepat dibuat. Ditolak: teks CLI menjadi
   kontrak tersembunyi, pertanyaan interaktif harus ditipu, dan aturan sudo mudah kebablasan.
3. **Terminal web di panel.** Semua perintah langsung tersedia. Ditolak: sama dengan memberi shell root ke siapa pun yang
   menguasai sesi panel, dan bukan GUI yang diminta.

## Keputusan

### 1. Peta perintah

| Perintah terminal | Tempat di panel | Kode 2FA |
|---|---|---|
| `register`, `register --rotate-key` | Tambah aplikasi; app › Pengaturan | ya |
| `remove [--purge]` | Menu app; app › Pengaturan | ya + ketik nama |
| `list`, `status` | Aplikasi; app › Ringkasan | |
| `logs [--worker]` | app › Log (pilihan Aplikasi atau worker) | |
| `restart` | Menu app; halaman app | |
| `rollback` | Menu app; app › Deployment | ketik nama (seperti sekarang) |
| `env`, `env-set`, `env-unset` | app › Variabel, termasuk tempel isi `.env` | ya untuk mengubah, berlaku 10 menit per app |
| `exec` | app › Perintah | ya, berlaku 10 menit per app |
| `dns-status`, `dns-sync` | Domain | |
| `dns-setup` | Domain › Ganti token | ya |
| `dns-origin` | Domain › Pindahkan ke server ini (muncul hanya kalau ada zona di server lain) | ya + ketik PINDAH |
| `backup-status`, `backup-list`, `backup-now` | Cadangan | |
| `backup-verify` | Cadangan › aplikasi › Periksa | kunci privat |
| `backup-restore [--with-env]` | Cadangan › aplikasi › Pulihkan | ya + ketik nama + kunci privat |
| `backup-setup` | Cadangan › Ubah penyimpanan | ya |
| `runtime list/add/update/remove` | Runtime | |
| `periksa` | Kondisi server | |
| `panel-ip`, `panel-tunnel`, `panel-url` | Pengaturan › Akses panel (sudah ada) | seperti sekarang |
| `panel-user add/reset` | Pengaturan › Pengguna | ya |
| `version` | Pengaturan › Versi | |

**Tetap di terminal:** memasang dan memperbarui Shiplite (`install`, `panel-deploy`, `runtime ensure`), kode admin pertama
(`panel-setup-code`), jalan darurat saat panel mati, `backup-run` (dipanggil timer), dan `agent-access`. Yang terakhir
memberi app lain akses ke agent, jadi sengaja tidak bisa dilakukan dari panel. *(keputusan penulis)*

Tambahan di luar CLI, karena halaman Pengaturan tidak lengkap tanpanya: hapus pengguna, dan formulir Telegram/Discord.

### 2. Socket kedua khusus panel

- Operasi lama tetap di `/run/shiplite/agent.sock` (grup `platform-agent`), dengan satu pengetatan: `env-set` dan
  `env-unset` untuk app `panel` ditolak di socket ini.
- Operasi baru hanya ada di `/run/shiplite/admin.sock`, grup baru `platform-admin`, dengan unit
  `shiplite-admin.socket` + `shiplite-admin@.service` yang menjalankan `shiplite-agent --admin`. Mode ini melayani operasi
  lama dan baru. Hanya user app `panel` yang dimasukkan ke grup itu (oleh `panel-deploy`). Panel memakai socket ini
  untuk semua permintaan.
- Tetap satu proses per permintaan, jadi tidak ada layanan tambahan yang memakan RAM saat diam.
- Di socket admin, env app `panel` hanya bisa diubah untuk nama di daftar tetap: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`,
  `DISCORD_WEBHOOK_URL`, `HEALTHCHECKS_PING_URL`, `ALERT_TIMEZONE`, `DAILY_SUMMARY_TIME`. Yang lain lewat terminal.
- App bernama `panel` ditolak oleh `app-register`, `app-rotate-key`, `app-remove`, `app-exec`, dan `backup-restore`.

Operasi baru:

| Jenis | Operasi |
|---|---|
| Langsung dijawab | `app-register`, `app-rotate-key`, `manifest-check`, `env-set-many`, `checks`, `version`, `dns-status`, `dns-setup`, `dns-origin-plan`, `backup-status`, `backup-list`, `backup-header`, `backup-setup`, `runtime-list`, `job-start`, `job-list`, `job-get`, `job-stop` |
| Pekerjaan (`job-start`) | `app-remove`, `app-exec`, `dns-sync`, `dns-origin`, `backup-now`, `backup-verify`, `backup-restore`, `runtime-add`, `runtime-update`, `runtime-remove` |

`logs` mendapat argumen opsional `worker`, diperiksa dengan `knownWorkers`. Semua operasi yang mengubah sesuatu dicatat ke
journald dengan pelakunya, tanpa nilai rahasia.

### 3. Kode 2FA untuk aksi berisiko

- Aksi bertanda "ya" di peta mengirim `code` bersama permintaannya. Panel memeriksanya dengan fungsi TOTP yang sama dengan
  login: kode yang sudah terpakai ditolak, dan `totp_last_step` diperbarui.
- Salah kode memakai pembatas sendiri: 5 kali dalam 15 menit per pengguna, lalu sesi itu dikeluarkan. Dicatat di audit.
- **Env dan Perintah** memakai satu bukaan yang sama: satu kode berlaku 10 menit untuk satu app di sesi yang sama
  (disimpan di database panel). Tanpa ini, kode yang hanya sekali pakai memaksa menunggu 30 detik antarperubahan. Mendaftarkan app
  juga membuka app itu, jadi langkah isi env tidak meminta kode lagi. *(keputusan penulis)*
- Mengubah env sekarang meminta kode, padahal di 0.3 tidak. Alasannya di "Keadaan sekarang": tanpa kode, sesi curian bisa
  menjalankan kode lewat env dan melewati pengaman Perintah. Env notifikasi panel juga meminta kode.
- Panel yang memeriksa kode, bukan agent. Agent tidak punya cara bebas untuk memastikannya, karena rahasia 2FA ada di
  database panel. Batas kemampuannya ditulis di Risiko.

### 4. Pekerjaan panjang dengan log

- `job-start` memeriksa argumen, menulis catatan, lalu menyalakan unit sementara lewat `systemd-run`
  (`shiplite-job-<id>`). Pekerjaan tidak ikut mati saat tab ditutup, agent selesai, atau panel di-restart. Ini wajib,
  karena `runtime-update node` me-restart panel sendiri.
- Catatan di `/var/lib/shiplite/jobs/<id>/`: `job.json` (jenis, target, pelaku, mulai, selesai, status) dan `log`. Folder
  milik root, mode 700. Log dibatasi 1 MB (bagian awal dibuang), 50 pekerjaan terakhir disimpan.
- **Satu pekerjaan dalam satu waktu** untuk seluruh server, supaya RAM 1 GB aman dan tidak ada dua perubahan bertabrakan.
  Yang kedua ditolak dengan nama pekerjaan yang sedang jalan.
- Panel mengambil log baru tiap 1 detik lewat `job-get {id, offset}`. Bukan SSE, karena quick tunnel tidak mendukungnya.
- Status: `running`, `ok`, `failed`, `stopped`, `lost`. `lost` dipakai kalau catatan masih `running` tapi unitnya sudah
  tidak ada (misalnya server mati).
- Batas waktu: perintah app 10 menit, restore 2 jam (dihentikan di tengah berarti data setengah pulih), lainnya 30 menit. Hanya `app-exec` yang bisa dihentikan dari panel; menghentikan
  restore atau update di tengah lebih berbahaya daripada menunggunya.
- Daftar pekerjaan menampilkan jenis, target, pelaku, dan status. **Isi log `app-exec` hanya bisa dibaca** selama app itu
  terbuka dengan kode di sesi yang sama, atau oleh sesi yang menjalankannya selama perintah masih jalan.
- Bahan rahasia untuk pekerjaan (kunci file backup) ditulis di `/run/shiplite/jobs/<id>` (tmpfs, mode 600), dibaca sekali
  oleh pekerjaan, lalu dihapus sebelum mulai. Tidak pernah masuk argumen proses, `job.json`, atau log.

### 5. Tambah app

1. **Isi data app.** Nama, bahasa, domain, build, file yang dikirim, perintah jalan, cek sehat, RAM, folder tetap.
   `deploy.json` terbentuk dari isian ini. Port diusulkan server: port kosong terkecil mulai 4500, dan dipesan
   di `app.json` sampai deploy pertama supaya dua app baru tidak mendapat port yang sama. Pilihan "ikut di-backup" mengisi
   kolom `backup`. Sebelum mendaftar,
   `manifest-check` memeriksa hasilnya dengan parser dan pemeriksa bentrok yang sama dengan deploy.
2. **Salin ke GitHub.** Tiga secret, `deploy.json`, dan workflow, masing-masing dengan tombol Salin. Kunci SSH hanya ada di
   jawaban satu permintaan dan di memori halaman itu. Memuat ulang halaman menghilangkannya; jalan keluarnya
   "Buat kunci baru". `DEPLOY_HOST` memakai IP di `panel.json`, atau IPv4 publik server kalau kosong.
3. **Isi env dan push.** Tempel isi `.env` (`env-set-many`, satu kali tulis, satu kali restart kalau app sudah jalan).
   Halaman menunggu deploy pertama dan pindah ke halaman app begitu masuk.

Runtime yang belum terpasang ditandai di formulir, dengan tombol pasang yang menjalankan `runtime-add`.
App yang sudah terdaftar tapi belum pernah di-deploy tampil sebagai "Menunggu deployment".

### 6. Kunci privat backup tetap di browser

- Format backup tidak berubah. Setiap file punya kunci AES sendiri yang diturunkan dari kunci privat dan 32 byte di
  kepala file.
- Saat Periksa atau Pulihkan: browser meminta 48 byte kepala file (`backup-header`), menghitung kunci **untuk file itu
  saja** dengan WebCrypto, lalu mengirim kunci file tersebut. Kunci privatnya tidak pernah meninggalkan browser. Engine
  mendapat jalur baru di `openBackup`: menerima kunci file, selain kunci privat seperti sekarang.
- Kunci yang salah ketahuan di browser, dengan mencocokkan kunci publik di config.
- Saat mengatur backup pertama kali, pasangan kunci dibuat di browser. Pengguna harus menyalin kunci privat dan mencentang
  "sudah tersimpan"; hanya kunci publik yang dikirim. Mengganti penyimpanan memakai kunci lama (`--keep-key`).
- Dibuktikan 2026-12-22: file dari `encryptFile` engine terbuka dengan kunci yang dihitung WebCrypto di Chromium.
  Firefox dan Safari belum dicoba. Browser tanpa X25519 mendapat pesan untuk memakai perintah terminal, bukan jalur yang
  mengirim kunci.
- Ini melindungi dari log, penyadap di jalur, dan Cloudflare sebagai perantara. Ini **tidak** melindungi dari panel yang
  sudah dibobol, karena panel yang mengirim kode halamannya.

### 7. Perintah sekali jalan

- Jalan sebagai user app, di folder versi aktif, dengan env app, tanpa terminal interaktif. Tidak pernah sebagai root.
- Berbeda dari `shiplite exec`, unit perintahnya diberi nama tetap (`shiplite-exec-<id>`), batas waktu 10 menit, dan batas RAM
  sebesar `memory` app. Tombol Hentikan menghentikan unit itu, bukan hanya proses yang menunggunya.
- Teks dipecah menjadi argumen dengan aturan kutip sederhana, tanpa shell. Pipa dan `&&` membutuhkan `sh -c "…"`.
- Perintah lengkap dicatat di audit dan journald. Formulirnya mengingatkan supaya tidak menulis password.
- **Perubahan aturan yang disengaja:** hasil perintah bisa berisi nilai env (misalnya `printenv`). Halaman Env tetap tidak
  pernah menampilkan nilai. Log `app-exec` dihapus setelah 24 jam.

### 8. Pengguna dan notifikasi

- Pengguna tidak lewat agent; datanya di database panel. Tambah dan atur ulang membuat kode setup yang sama dengan
  `panel-user`, ditampilkan sekali, berlaku 60 menit. Pengguna terakhir dan diri sendiri tidak bisa dihapus. Menghapus
  pengguna mengeluarkan semua sesinya.
- Telegram dan Discord diisi lewat `env-set-many` ke app `panel`, dengan pesan tes sebelum disimpan. Panel di-restart, dan
  nilai lama kembali kalau gagal hidup. Setelah saluran berubah, alamat tunnel yang sedang terbuka diumumkan ulang.

### 9. Tampilan

Contoh yang bisa diklik dibuat bersama dokumen ini (halaman privat, data karangan). Isinya acuan tata letak dan kata-kata;
kalau berbeda, dokumen ini yang berlaku. Sumbernya disimpan di `.superpowers/mockup-0.4/` (tidak ikut repo).

Arahan pemilik (2026-12-22): "ini paas", "harus UI friendly, tegas, clean, elegan, layout gak bingun, responsive", "gaya shadcn aja",
kata-kata harus baku, "bisa switch theme", dan "perhitungkan modal dipake dimana aja".
Karena itu app dan deploy menjadi pusat panel, bukan kondisi server.

- **Halaman pertama adalah Aplikasi:** peringatan (hanya kalau ada masalah), empat angka ringkas (app jalan, RAM, disk,
  backup), lalu tabel app dengan logo bahasa, domain, status, deploy terakhir, RAM, dan menu aksi. Ada saringan dan
  pencarian. Seluruh baris bisa diklik.
- **Sidebar:** Aplikasi, Domain, Cadangan, Aktivitas; di bawah judul Server: Kondisi server, Runtime, Pengaturan. Tidak ada
  daftar app. Aktivitas berisi tab Peringatan, Proses (pekerjaan dan log-nya), dan Riwayat (audit).
- **HP dan tablet kecil (di bawah 860 px):** bilah menu di bawah layar (Aplikasi, Domain, Cadangan, Aktivitas, Lainnya), tabel
  menjadi daftar, dialog muncul dari bawah. Tidak ada halaman yang harus digeser ke samping.
- **Halaman app:** judul dengan status, tombol Mulai ulang dan Buka situs, lalu tab Ringkasan, Deployment, Variabel, Log,
  Perintah, Pengaturan. Situs statis tidak punya Variabel, Log, dan Perintah. Ringkasan menampilkan versi yang sedang jalan dan tombol
  kembali ke versi sebelumnya.
- **Tambah aplikasi:** tiga langkah, satu kolom. Langkah pertama hanya bahasa, nama, dan domain; sisanya sudah terisi di
  "Pengaturan lanjutan".
- **Kondisi server:** pembagian RAM per app, grafik yang ada sekarang, dan hasil `periksa`.
- **Judul commit di riwayat deploy.** Hari ini engine hanya menyimpan kode versi. Workflow deploy ikut mengirim judul commit
  (maks 120 karakter) di dalam paket, bukan sebagai argumen SSH, supaya server versi lama tetap menerima deploy. Kalau
  tidak ada, yang tampil kode versinya. *(keputusan penulis)*
- **Gaya shadcn/ui, tema netral:** putih, hitam, dan abu-abu; garis 1 px; sudut 8 sampai 12 px; tombol utama hitam (putih di
  mode gelap). Warna hanya untuk titik status (hijau, kuning, merah) yang selalu disertai teks, dan untuk tombol hapus.
  Biru hanya ada di logo. Ditulis dengan CSS biasa, tanpa memasang shadcn, Tailwind, atau library lain.
- Huruf Geist (lisensi OFL, 29 KB) disertakan di paket panel. CSP tidak dilonggarkan.
- **Bahasa Indonesia baku di seluruh panel**, termasuk halaman lama, pesan kesalahan, dan notifikasi: "Anda", "dapat",
  "jika", "aplikasi". Istilah tetap: Cadangan (backup), Variabel lingkungan (env), Mulai ulang (restart), Kata sandi,
  Berkas, Peramban. Istilah teknis tanpa padanan yang lazim dipertahankan: deployment, domain, runtime, log, token, push,
  secret, commit. Keluaran perintah terminal tidak diubah di versi ini. *(keputusan penulis)*
- Alamat halaman lama (`/apps/:name`, `/settings/doors`, `/alerts`, `/audit`) tetap bisa dibuka.
- **Pilihan tema:** Terang, Gelap, Ikuti sistem (bawaan). Tombolnya di kaki sidebar, dan di bilah atas pada HP. Pilihan
  disimpan di peramban itu saja, memakai kunci `panel-theme` yang sudah ada; tidak ada nilai = Ikuti sistem.
- **Modal hanya untuk satu keputusan singkat**, paling banyak tiga isian termasuk kode 2FA:

| Dipakai untuk | Contoh |
|---|---|
| Konfirmasi yang berakibat | Mulai ulang, kembalikan versi, hapus aplikasi/variabel/runtime/pengguna, perbarui runtime, buat kunci deployment baru, buka alamat sementara, konfirmasi akhir pemulihan |
| Isian pendek | Tambah atau ganti satu variabel, tambah pengguna, Discord, Telegram, token Cloudflare |
| Kode 2FA | Membuka Perintah, menyimpan variabel, menyimpan penyimpanan cadangan |
| Kode yang tampil sekali | Kode penyiapan pengguna |

  Bukan modal: Tambah aplikasi, Cadangan per aplikasi (pilih, periksa, pulihkan), dan Penyimpanan cadangan (halaman
  sendiri); tempel `.env` (terbuka di dalam tab Variabel); log pekerjaan (tab Proses, dengan penanda kecil di pojok selama
  berjalan); penjelasan masalah seperti konflik DNS (langsung di barisnya). Aksi aman seperti Periksa sekarang, Cadangkan
  sekarang, Sinkronkan DNS, dan Pasang runtime berjalan tanpa konfirmasi.
- **Perilaku modal:** satu modal pada satu waktu, tidak pernah bertumpuk. Dapat ditutup dengan tombol X, Batal, Esc, atau klik
  di luar. Klik di luar diabaikan jika sudah ada isian, dan pada kode yang tampil sekali. Fokus kembali ke tombol asalnya.
  Memakai elemen `<dialog>`; di HP muncul dari bawah. Tombol menyebut persis apa yang terjadi.
- `periksa` di panel menampilkan tombol kalau perbaikannya ada di panel, dan perintah terminal kalau tidak.
- Versi Node terbaru dicek ke nodejs.org paling sering sekali sehari, dan hanya saat halaman Runtime atau Tambah aplikasi
  dibuka.

### 10. Perbaikan engine yang ikut

- `authorized_keys` selalu ditulis dengan pemilik `deploy:deploy` sebelum menggantikan file lama, di `register` dan
  `remove`. Dites di CI: hapus satu app, lalu deploy app lain harus tetap berhasil.
- **Kunci per app.** `deploy`, `rollback`, `restart`, `remove`, `restore`, dan perubahan env memakai satu kunci, dan
  **menunggu** kalau sedang dipakai, tidak langsung gagal:
  - Restart dan perubahan env menunggu paling lama 60 detik, lalu gagal dengan pesan "app sedang di-deploy". Env mengambil
    kunci **sebelum** menulis, jadi kunci yang sibuk tidak pernah dianggap nilai yang salah.
  - Deploy dari GitHub menunggu restart atau restore paling lama 10 menit. Dua deploy bersamaan tetap ditolak seperti sekarang.
  - `runtime-update` mengambil kunci semua app pemakai sebelum mengganti versi. Kalau ada yang sibuk, tidak ada yang diubah.
  - Batas tunggu panel ke agent naik dari 120 menjadi 300 detik.
  - Yang terasa di terminal: `restart` saat deploy sedang jalan sekarang menunggu, dan `restore` menunggu backup yang
    sedang jalan (lihat kunci backup).
- **Kunci backup.** Backup malam menunggu backup manual paling lama 30 menit; backup manual langsung ditolak kalau ada yang
  sedang jalan. Restore juga memegang kunci ini selama data diganti, supaya tidak ada backup berisi data setengah pulih;
  kalau backup sedang jalan, restore menunggu paling lama 60 detik lalu gagal tanpa mengubah apa pun.
- **Mendaftar ulang nama yang pernah dihapus tanpa `--purge`:** data dan `.env` lama dipakai lagi, tapi app dianggap belum
  pernah di-deploy (penunjuk versi aktif dilepas). Hari ini app seperti itu tampak aktif padahal layanannya tidak ada.
  Menghapus data yang tertinggal: daftarkan lagi namanya, lalu hapus beserta datanya.
- Panel mengenal tipe `php` dan `binary`: dipantau, dan mendapat tab serta tombol yang sama dengan Node dan Python.
- Logika di `cli.js` dipindah ke modul yang mengembalikan data (`app-admin.js`, `dns-admin.js`, `backup-admin.js`). Teks,
  pertanyaan, dan kode keluar CLI tidak berubah; tes CLI yang ada harus lolos tanpa diedit.

## Update dari 0.3

- Installer menambah grup, socket, dan folder pekerjaan, lalu memperbarui panel. Tidak ada app yang di-restart.
- Panel 0.4 dengan engine 0.3 tidak didukung; keduanya selalu dipasang dari paket yang sama.
- Kembali ke 0.3: pasang paket 0.3. Kolom baru di database panel diabaikan panel lama; socket admin dimatikan dengan
  perintah yang ditulis di catatan rilis.

## Pengujian dan selesai kalau

- Tes unit untuk setiap operasi: argumen salah, app tidak terdaftar, app `panel`, dan socket lama menolak operasi baru.
- Tes kunci: deploy, restart, env, dan restore yang bertabrakan; env tidak dikembalikan karena kunci sibuk.
- Tes bahwa env `panel` di luar daftar tetap ditolak di kedua socket.
- Tes bahwa nilai rahasia (kunci SSH, kunci file, token, nilai env) tidak muncul di journal, `job.json`, log, dan audit.
- Tes pekerjaan: panel di-restart di tengah, server mati di tengah, pekerjaan kedua ditolak, `app-exec` dihentikan.
- CI di VM Ubuntu 24.04 lewat HTTP panel: daftar app, deploy pertama, env, perintah, backup, periksa, pulihkan, hapus app,
  lalu deploy app lain.
- RAM diam di bawah 100 MB, diukur CI seperti sekarang.
- Halaman utama diperiksa di lebar 360, 800, dan 1280 px, terang dan gelap, dan seluruh alur bisa dipakai dengan keyboard.
- **Selesai kalau** pemilik bisa menambah app, mengisi env, melihat deploy pertama, menjalankan perintah, memeriksa backup,
  dan menghapus app tanpa membuka terminal server.

## Risiko

- **Panel yang dibobol jauh lebih berkuasa daripada di 0.3.** Penyerang yang menguasai proses panel bisa menghapus app
  berikut datanya, membaca data dan env semua app lewat perintah, dan mengalihkan backup. Kode 2FA tidak menahannya, karena
  panel sendiri yang memeriksa. Kode 2FA menahan sesi curian dan laptop yang tertinggal. Yang membatasi: tidak ada
  perintah root bebas, jejak di journald yang tidak bisa dihapus panel, dan pintu panel yang sudah dijaga Access.
- **Kunci deploy dan nilai env melewati Cloudflare** kalau panel dibuka lewat domain atau tunnel, sama seperti password
  login sekarang. Yang keberatan bisa memakai jalur SSH.
- **Rilis ini besar.** Urutan kerja dibuat supaya engine selesai dan teruji lebih dulu, lalu tampilan per halaman. Kalau
  harus dipotong, Runtime dan `dns-origin` paling aman ditunda.

## Diserahkan ke pelaksana

Nama file dan komponen, bentuk JSON tiap operasi, pembagian CSS, ikon, dan susunan tes.
