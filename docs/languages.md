# Bahasa dan framework

| Bahasa | Diuji otomatis dari awal sampai akhir | Juga dikenali |
|---|---|---|
| Node | Express | Next.js, Nuxt, SvelteKit, Astro dengan `@astrojs/node`, Fastify, Hono, NestJS, server Node lain |
| Situs statis | Astro | Vite, React, Vue, Svelte, HTML biasa, dan hasil ekspor statis Next.js, Nuxt, dan SvelteKit |
| PHP | Laravel 10, 12, dan 13; CodeIgniter 4; PHP tanpa framework | Symfony, CakePHP, Yii, Slim, dan proyek PHP lain yang memiliki `index.php` |
| Python | Flask | Django, FastAPI; untuk Python lain, perintah menjalankannya diisi sendiri |
| Go | `net/http` | program Go lain |
| Rust | axum | program Rust lain |
| Bun | Hono | Elysia |

- **Diuji otomatis** berarti sebuah proyek contoh dikenali, dibangun, dikirim, dan berjalan sehat tanpa mengubah usulan
  Shiplite (`release/e2e-github.sh`, dengan GitHub tiruan). Laravel memerlukan variabel, minimal `APP_KEY`; panel
  menampilkan petunjuknya.
- **Juga dikenali** berarti Shiplite mengusulkan pengaturannya, tetapi tidak ada uji otomatis dari awal sampai akhir.
  Periksa build dan perintah menjalankannya sebelum memilih **Buat aplikasi**.

## PHP

Proyek PHP apa pun, dengan atau tanpa framework. Laravel hanya salah satunya.

**Berjalan**

- Proyek yang memiliki `index.php`, di folder publik atau di folder utama.
- PHP 8.3 sampai 8.6. Versinya diusulkan dari `composer.json` dan `composer.lock`, dan dapat Anda ganti.

**Berjalan dengan syarat**

- **Aplikasi yang menulis berkas**, seperti unggahan atau SQLite: foldernya didaftarkan sebagai folder data. Folder yang
  dikenali diusulkan otomatis, juga untuk cadangan harian, tetapi tanpa cache, log, dan berkas sementara.
- **`index.php` di folder utama:** berkas lain yang dikirim ke server juga dapat dibuka pengunjung, misalnya `.txt` dan
  `.csv`. Kode PHP, berkas tersembunyi, basis data SQLite, dan berkas `.sql` tidak disajikan. Simpan berkas pribadi di luar
  repositori, atau pindahkan `index.php` dan berkas untuk pengunjung ke folder `public`.
- **Aturan di `.htaccess`** tidak dibaca. Mengirim semua alamat ke `index.php` sudah otomatis; aturan lain dipindahkan ke
  kode aplikasi.
- **Mengirim surat** harus melalui SMTP, misalnya dengan PHPMailer. Fungsi `mail()` gagal, karena server tidak memiliki
  program pengirim surat.

**Belum didukung**

- Aplikasi yang mengubah kodenya sendiri, seperti WordPress dan plugin yang dipasang dari peramban.
- PHP 8.2 dan yang lebih lama.
- Ekstensi di luar daftar di [referensi engine](../engine/README.md) bagian 3, misalnya ionCube dan imagick.

## Bahasa lain

**Berjalan**

- Node 22 dan 24, Python 3.12 dan 3.13, Go, Rust, Bun, dan situs statis.

**Berjalan dengan syarat**

- **Aplikasi yang menulis berkas:** sama seperti PHP, foldernya didaftarkan sebagai folder data.
- **Bahasa yang hasil build-nya satu program**, misalnya Zig: pilih **Program lain**, lalu isi sendiri build, berkas yang
  dikirim, dan perintah menjalankannya. Programnya harus berjalan di Linux x86_64 dan menerima koneksi di `127.0.0.1` pada
  port dari variabel `PORT`.

**Belum didukung**

- Java, Ruby, .NET, Elixir, dan Deno, kecuali hasil build-nya satu program seperti di atas.
- Image Docker, dan beberapa proyek dalam satu repositori. Aplikasinya harus berada di folder utama repositori.
