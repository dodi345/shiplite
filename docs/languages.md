# Bahasa dan framework

| Bahasa | Diuji otomatis dari awal sampai akhir | Juga dikenali |
|---|---|---|
| Node | Express | Next.js, Nuxt, SvelteKit, Astro dengan `@astrojs/node`, Fastify, Hono, NestJS, dan server Node lain |
| Situs statis | Astro | Vite, React, Vue, Svelte, HTML biasa, dan hasil ekspor statis Next.js, Nuxt, dan SvelteKit |
| PHP | Laravel 10, 12, dan 13; CodeIgniter 4; PHP tanpa framework | Symfony, CakePHP, Yii, Slim, dan proyek PHP lain yang memiliki `index.php` |
| Python | Flask | Django dan FastAPI; untuk aplikasi Python lain, perintah untuk menjalankannya diisi secara manual |
| Go | `net/http` | Program Go lain |
| Rust | axum | Program Rust lain |
| Bun | Hono | Elysia |

- **Diuji otomatis** berarti sebuah proyek contoh dikenali, dibangun, dikirim, dan berjalan sehat tanpa mengubah pengaturan yang
  diusulkan Shiplite (`release/e2e-github.sh`, dengan GitHub tiruan). Laravel memerlukan variabel, minimal `APP_KEY`, dan panel
  menampilkan petunjuknya.
- **Juga dikenali** berarti Shiplite mengusulkan pengaturannya, tetapi tidak ada pengujian otomatis dari awal sampai akhir.
  Periksa perintah build dan perintah untuk menjalankan aplikasi sebelum memilih **Buat aplikasi**.

## PHP

Shiplite mendukung proyek PHP dengan atau tanpa framework. Laravel hanya salah satunya.

**Didukung**

- Proyek yang memiliki `index.php`, baik di folder publik maupun di folder utama.
- PHP 8.3 sampai 8.6. Versinya diusulkan berdasarkan `composer.json` dan `composer.lock`, dan dapat Anda ganti.

**Didukung dengan syarat**

- **Aplikasi yang menulis berkas**, seperti unggahan atau SQLite: foldernya harus didaftarkan sebagai folder data. Folder yang
  dikenali diusulkan otomatis, termasuk untuk cadangan harian, tetapi tanpa cache, log, dan berkas sementara.
- **`index.php` di folder utama:** berkas lain yang dikirim ke server juga dapat dibuka oleh pengunjung, misalnya `.txt` dan
  `.csv`. Kode PHP, berkas tersembunyi, database SQLite, dan berkas `.sql` tidak disajikan. Simpan berkas pribadi di luar
  repositori, atau pindahkan `index.php` dan berkas untuk pengunjung ke folder `public`.
- **Aturan di `.htaccess`** tidak dibaca. Semua alamat sudah otomatis diteruskan ke `index.php`. Aturan lain harus dipindahkan ke
  kode aplikasi.
- **Pengiriman surel** harus melalui SMTP, misalnya dengan PHPMailer. Fungsi `mail()` akan gagal karena server tidak memiliki
  program pengirim surel.

**Belum didukung**

- Aplikasi yang mengubah kodenya sendiri, seperti WordPress dan plugin yang dipasang melalui peramban.
- PHP 8.2 dan versi yang lebih lama.
- Ekstensi di luar daftar di [referensi engine](../engine/README.md) bagian 3, misalnya ionCube dan imagick.

## Bahasa lain

**Didukung**

- Node 22 dan 24, Python 3.12 dan 3.13, Go, Rust, Bun, dan situs statis.

**Didukung dengan syarat**

- **Aplikasi yang menulis berkas:** sama seperti PHP, foldernya harus didaftarkan sebagai folder data.
- **Bahasa yang hasil build-nya berupa satu program**, misalnya Zig: pilih **Program lain**, lalu isi perintah build, berkas yang
  dikirim, dan perintah untuk menjalankannya secara manual. Program tersebut harus dapat berjalan di Linux x86_64 dan menerima
  koneksi di `127.0.0.1` pada port dari variabel `PORT`.

**Belum didukung**

- Java, Ruby, .NET, Elixir, dan Deno, kecuali jika hasil build-nya berupa satu program seperti di atas.
- Image Docker.
