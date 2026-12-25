# Shiplite 0.7.0: Database — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Aplikasi yang memerlukan PostgreSQL atau MySQL dipasang, dihubungkan, dicadangkan, dan dipulihkan dari panel maupun terminal.

**Architecture:** Satu layanan PostgreSQL 16 atau MariaDB 10.11 dari paket Ubuntu untuk seluruh server; setiap database memiliki satu pengguna sendiri. Engine menyimpan daftarnya per ruang di `databases.json`. SQL admin dijalankan root lewat soket lokal dan hanya berisi nama yang sudah diperiksa; semua pekerjaan lain (tes, dump, restore, impor) berjalan sebagai pemilik database di unit sementara tanpa hak. Pemulihan selalu ke database baru, lalu variabel aplikasi dialihkan.

**Tech Stack:** Node 24 ESM + `node --test` (engine, tanpa dependensi npm), bash, systemd 255, apt, PostgreSQL 16, MariaDB 10.11, TypeScript + Hono + React 19 + vitest (panel).

**Spec:** `docs/roadmap/2026-12-23-fase-4-database.md` ("rancangan"). Rilis: `v0.7.0`.

## Global Constraints

- Dikerjakan dalam tiga bagian (lihat **Pembagian tiga bagian**). Satu commit di `main` per bagian, setelah semua task dan review bagian itu selesai. Task tidak membuat commit, branch, atau push. Push, tag, server produksi, bucket R2, dan repositori aplikasi pemilik hanya dengan izin pemilik.
- Repo publik: tidak ada IP server, domain pribadi, atau nama aplikasi pribadi. Tes memakai IP RFC 5737 dan `*.example.test`; `node release/check-public.mjs` harus mencetak `check-public: bersih`.
- Engine tanpa dependensi npm, `// @ts-check` + JSDoc. Panel tanpa dependensi baru.
- Kode (variabel, komentar, nama berkas, nama tes) berbahasa Inggris. Teks untuk pengguna berbahasa Indonesia baku.
- apt, systemd, dan layanan database hanya dijalankan di container. Container `juice-shop` bukan milik kita.
- Kata sandi tidak pernah masuk ke argumen perintah, log, `job.json`, jurnal, pesan galat, aktivitas panel, atau penyimpanan peramban.
- Setiap rute dan operasi baru masuk ke `OPERATION_SCOPES`, `scopes.test.ts`, dan `space-scope.test.js`. Milik ruang lain dijawab sama dengan yang tidak ada.
- Tes 0.6 lolos tanpa diedit pada server tanpa database, kecuali daftar operasi, rute, menu, dan format cadangan aplikasi yang memang bertambah. Format berkas `SPB1` beku.
- Aplikasi yang tidak dihubungkan ke database: unit, drop-in, dan variabelnya tidak berubah satu byte pun.
- Pengaturan layanan yang tidak dipasang Shiplite tidak pernah diubah.
- Halaman: gaya panel yang ada (netral, tanpa tombol biru), 1160 px, `.wiz` 720 px untuk langkah; diperiksa di 360, 800, 1280 px, terang dan gelap.

## Review Focus

1. **Tanda `_` di nama database adalah wildcard dalam `GRANT` MariaDB:** izin untuk `toko_2` juga berlaku untuk `tokoX2` milik ruang lain. Harus ditulis `toko\_2`. (Task 2)
2. **Memulihkan aplikasi beserta `.env` lama** mengembalikan alamat database yang sudah diganti atau dihapus. Variabel database harus dipasang lagi menurut `databases.json`. (Task 6)
3. **Proses mati di antara "database baru jadi" dan "variabel dialihkan"**, atau satu dari beberapa aplikasi gagal menyala: semua aplikasi tetap atau kembali ke database lama, dan tidak ada database yatim tanpa catatan. (Task 5)
4. **Dump berakhir di tengah** (koneksi putus, RAM habis) tetapi berkasnya terbentuk: tidak boleh tercatat sebagai cadangan yang berhasil. (Task 6)
5. **Baris data yang mirip perintah** di berkas SQL, misalnya teks artikel berisi `DEFINER=` atau `utf8mb4_0900_ai_ci`, juga di dalam `COPY` dan di `INSERT` yang terbagi beberapa baris: tidak boleh berubah. (Task 7)

## Keputusan pelaksana (di luar rancangan, supaya bisa dibantah)

- Nama database: `^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$`, bukan nama bawaan (`postgres`, `template0`, `template1`, `mysql`, `sys`, `information_schema`, `performance_schema`). Pengguna `u_` + 12 huruf atau angka kecil; kata sandi 32 huruf dan angka, jadi tidak perlu di-escape di alamat maupun `.env`.
- RAM layanan: `shared_buffers` dan `innodb_buffer_pool_size` = RAM server / 32, paling sedikit 32 MB dan paling banyak 256 MB. Angka lain tetap seperti yang diukur.
- Nama tampilan dan nama sebenarnya dipisah: setelah pemulihan, `toko` tetap bernama `toko` di panel walaupun databasenya `toko_2`.
- Database lama disimpan sebagai daftar `previous`, masing-masing 7 hari. Dihapus oleh `backup-run` harian, yang selalu berjalan juga tanpa penyimpanan. Jika database lama tidak berisi tabel, langsung dihapus.
- Variabel dengan nama seperti `DB_CONNECTION` diisi `mysql` untuk MariaDB, kecuali `.env.example` menulis `mariadb`.
- Berkas SQL dari panel ditulis panel ke `shared/uploads/<32 heksa>` miliknya. Engine membukanya dengan `O_NOFOLLOW`, memeriksa pemilik dan jenisnya, lalu menghapusnya. Sisa yang lebih tua dari 24 jam dihapus panel.
- "Tidak dapat dihubungi" untuk database yang dihubungkan diukur dengan membuka port-nya setiap menit, bukan masuk dengan sandi.

## Pembagian tiga bagian

Permintaan pemilik 2026-12-24: dibagi tiga. Setiap bagian dapat dipakai sendiri, menjadi satu commit dan satu rilis kandidat, dan dimulai hanya dengan izin pemilik. Pelaksana hanya mengerjakan langkah milik bagian yang sedang berjalan.

**Keadaan 2026-12-25:** bagian 1 dirilis sebagai `v0.7.0-rc.1`, dan bagian 2 sebagai `v0.7.0-rc.3`; `v0.7.0-rc.2` hanya memuat perbaikan tampilan dan sertifikat. Bagian 3 selesai dikerjakan dan ditinjau di laptop, dan menjadi kandidat `rc.4`. Perbedaan dari rencana ini: cadangan ruang disk saat impor 200 MB (bukan 512 MB), impor dari panel berhenti setelah 60 menit, dan sumber paket PostgreSQL diberi prioritas 1 (bukan 100) agar tidak mengganti paket lain. Bersama bagian 3 juga masuk perbaikan sertifikat domain baru: deployment menunggu DNS siap sebelum meminta sertifikat.

| Task | Bagian 1: aplikasi dengan database berjalan (`rc.1`) | Bagian 2: datanya aman (`rc.3`) | Bagian 3: data lama masuk dan sisanya (`rc.4`) |
|---|---|---|---|
| 1 | | semua | |
| 2 | semua; `databases.json` langsung memuat `previous` dan `pending`, supaya bentuknya tidak berubah | | |
| 3 | Step 1, 2, 4, 5; Step 3 hanya `postgresql-client-16` dan `mariadb-client` dari Ubuntu | | Step 3: alat PostgreSQL 17 dan 18 |
| 4 | semua | | |
| 5 | Step 1, 2, 3, 6, 7; `pending` dan `pruneDatabases` untuk pembuatan yang terputus | Step 4 dan 5: `switchTo`, `usePrevious`, `resetPassword` | |
| 6 | Step 4: variabel database dipasang lagi sesudah `backup-restore`; `db-remove` meminta nama dan persetujuan tanpa cadangan | sisanya, termasuk cadangan terakhir di `db-remove` | |
| 7 | | | semua |
| 8 | pagar di bawah tabel ini | Step 2: menghapus ruang mencadangkan databasenya; Step 3: peringatan cadangan gagal | sisanya |
| 9 | Step 1, 3, 4, 5 tanpa cadangan, reset sandi, dan impor; Step 2 dan 6 | halaman Cadangan, reset sandi, kembali ke database lama; `db backup`, `restore`, `password` | halaman Impor dan unggahan, `db import`, layanan database di Pembagian RAM |
| 10 | Step 1 dan 2 untuk yang sudah ada; Step 3 sampai 6 | cadangan, pemulihan, dan kegagalannya; Step 3 sampai 6 | impor; Step 3 sampai 6 |

**Batas yang disebut panel selama bagian berikutnya belum ada:**
- Bagian 1: database belum dicadangkan. Halaman database, dialog pembuatan, dan `db create` menyebutnya. Aplikasi yang tertaut ke database tidak dapat dipindahkan ke ruang lain. Ruang yang masih memiliki database tidak dapat dihapus. Ruang yang dibekukan tidak dapat membuat database.
- Bagian 2: pemindahan tetap ditolak. PostgreSQL 17 dan 18 di layanan lain dapat dihubungkan, tetapi pencadangannya ditolak dengan menyebut versinya.

**Tinjauan:** tinjauan terpisah per task hanya untuk yang menyangkut keamanan dan data: Task 2, 4, 5 (bagian 1); Task 1, 5, 6 (bagian 2); Task 7, 8 (bagian 3). Task lain ditinjau sekali di akhir bagiannya, bersama tinjauan keamanan. Uji di container dan seluruh tes tetap penuh di setiap bagian.

## File Structure

| File | Tanggung jawab |
|---|---|
| `engine/lib/s3.js`, `engine/lib/backup.js` | Unggah dan unduh bertahap |
| `engine/lib/databases.js` (baru) | `databases.json`: baca, tulis, kunci, tautan aplikasi, variabel terkunci |
| `engine/lib/db-sql.js` (baru) | SQL admin lewat soket lokal: buat, sandi, batas, ukuran, hapus |
| `engine/lib/db-service.js` (baru) | Pasang, lepas, dan keadaan layanan; alat klien |
| `engine/lib/db-run.js`, `engine/lib/db-probe.js` (baru) | Unit sementara tanpa hak; tes koneksi yang berjalan di dalamnya |
| `engine/lib/db-variables.js` (baru) | Mengenali nama variabel dan membuat nilainya |
| `engine/lib/db-admin.js` (baru) | Buat, hubungkan, tautkan, reset sandi, alihkan, hapus |
| `engine/lib/db-dump.js`, `engine/lib/db-convert.js`, `engine/lib/db-backup.js` (baru) | Dump, penyesuaian SQL, cadangan, pemulihan, impor |
| `engine/lib/{agent,agent-admin,jobs,cli,detect,doctor,space-admin,space-freeze,space-units,system}.js` | Integrasi |
| `panel/src/http/databases.ts` (baru), `panel/src/monitor/*` | Rute dan peringatan |
| `panel/web/src/pages/Databases.tsx`, `pages/databases/*`, `pages/new-app/DatabaseStep.tsx`, `lib/env-database.ts` (baru) | Halaman, langkah, dan pemisahan tempelan |
| `release/e2e-database.sh` (baru), `.github/workflows/ci.yml` | Uji dengan layanan sungguhan |

---

### Task 1: Unggah dan unduh bertahap

**Files:** Modify `engine/lib/{s3,backup}.js`. Test: `backup.test.js`, `backup-admin.test.js`, create `engine/test/s3-stream.test.js`. Modify `release/e2e-s3.sh`.

**Interfaces — Produces:**
- `s3.uploadStream(key: string, source: AsyncIterable<Buffer>): Promise<{ bytes: number }>`, `s3.downloadTo(key: string, file: string): Promise<void>`, `s3.abortUploads(prefix: string, olderThanMs: number): Promise<number>`
- `encryptStream(source, publicKeyText): AsyncIterable<Buffer>` di `backup-crypto.js`, berformat `SPB1` yang sama

- [ ] **Step 1: Tes yang gagal** dengan server HTTP tiruan: isi ≤ 8 MB memakai satu `PUT`; 20 MB menjadi bagian 8 + 8 + 4 MB dengan `Content-MD5`; bagian yang dijawab 500 atau terputus diulang sampai 5 kali dengan jeda bertambah; sesudah 5 kali, unggahan dibatalkan (`Abort`) dan galat pertamanya dilempar; `CompleteMultipartUpload` berstatus 200 dengan isi `<Error>` adalah kegagalan; sumber yang melempar di tengah membatalkan unggahan.
- [ ] **Step 2: Tes yang gagal:** `abortUploads("apps/", 86_400_000)` hanya membatalkan yang lebih tua dari sehari; penyimpanan yang menolak `ListMultipartUploads` dicatat dan tidak menggagalkan pencadangan; `downloadTo` menulis berkas 600 dan menghapusnya jika terputus.
- [ ] **Step 3: Implementasi** dengan `node:http`/`node:https`, bukan `fetch` (`fetch` menyalin setiap bagian dan menghabiskan RAM). `Agent` keep-alive satu koneksi. `signV4` dipakai ulang. Kunci rahasia tetap disembunyikan dari pesan.
- [ ] **Step 4:** `backupApp` dan `openBackup` memakai jalan ini. `MAX_ARCHIVE_BYTES` dan `tooLarge` dihapus; `requireRoom` tetap memeriksa disk. Tes lama tentang batas 256 MB diganti dengan arsip 300 MB yang berhasil.
- [ ] **Step 5: Bukti RAM** di container dengan MinIO dan `MemoryMax=300M`: arsip 1,5 GB terunggah, terunduh, dan terverifikasi. Expected: checksum sama, tanpa `oom-kill`.

---

### Task 2: Daftar database dan SQL admin

**Files:** Create `engine/lib/{databases,db-sql}.js`, `engine/test/{databases,db-sql}.test.js`. Modify `engine/lib/{system,spaces}.js` (`databases`, `databasesLock` di `platformPaths` dan `spacePaths`).

**Interfaces — Produces:**
- `Connection = { engine: "postgres" | "mariadb" | "mysql", host: string, port: number, database: string, user: string, password: string, tls: "off" | "verify" | "unverified", ca: string | null, options: string }`
- `Database = { id: string, name: string, origin: "created" | "connected", connection: Connection, backup: boolean, connectionLimit: number | null, createdAt: string, links: { app: string, variables: { name: string, part: Part, scheme?: string }[] }[], previous: { connection: Connection, until: string }[], pending: Connection | null }`; `Part = "connection" | "host" | "port" | "database" | "user" | "password" | "url"`; `id` = `d` + 8 huruf atau angka kecil
- `readDatabases(paths): Database[]`, `requireDatabase(paths, id): Database`, `updateDatabases(ctx, change: (list: Database[]) => Database[]): Promise<void>`, `databasesOfApp(paths, app): Database[]`, `lockedVariables(paths, app): Map<string, string>` (variabel → id)
- `createDatabase(ctx, engine, wanted: string, limit: number): Promise<Connection>`, `setPassword(ctx, connection, password)`, `setConnectionLimit(ctx, connection, limit)`, `dropDatabase(ctx, connection)`, `databaseStats(ctx, connections): Map<string, { bytes: number, connections: number }>`, `isEmpty(ctx, connection): boolean`

- [ ] **Step 1: Tes yang gagal, catatan:** berkas 600, ditulis lewat berkas sementara; versi yang tidak dikenal atau JSON rusak melempar `DeployError` yang menyebut berkasnya dan tidak menimpanya; dua perubahan bersamaan sama-sama tersimpan; ruang selain `main` memakai `spaces/<id>/databases.json`.
- [ ] **Step 2: Tes yang gagal, SQL** (dicocokkan dengan teks yang dikirim ke masukan standar):

  | Keadaan | Hasil |
  |---|---|
  | PostgreSQL `toko` | `CREATE ROLE` dengan `CONNECTION LIMIT 15`, `CREATE DATABASE "toko" OWNER … TEMPLATE template0 ENCODING 'UTF8'`, `REVOKE CONNECT, TEMPORARY … FROM PUBLIC` |
  | MariaDB `toko_2` | `` GRANT ALL ON `toko\_2`.* `` untuk `'u_…'@'localhost'` dan `'u_…'@'127.0.0.1'`, `MAX_USER_CONNECTIONS 15`, `utf8mb4` |
  | `toko` sudah dipakai siapa pun di server | `toko_2`, lalu `toko_3` |
  | `a"; DROP`, `mysql`, nama 49 huruf | ditolak sebelum ada perintah |
  | Langkah kedua gagal | yang sudah dibuat dihapus lagi; galat pertama yang dilaporkan |

- [ ] **Step 3: Implementasi.** `runuser -u postgres -- psql -XqAt -v ON_ERROR_STOP=1 -h /var/run/postgresql -p <port>` dan `mariadb --no-defaults --protocol=socket -N`. SQL selalu lewat `input`, tidak pernah lewat argumen. PostgreSQL memakai `SET log_statement='none'; SET log_min_error_statement='panic'` sebelum pernyataan yang memuat sandi.
- [ ] **Step 4: Bukti di container** dengan kedua layanan: pengguna `toko_2` ditolak di `tokoX2`; pengguna database A ditolak di database B; sandi tidak ada di log PostgreSQL maupun MariaDB. Kedua tes unit lolos.

---

### Task 3: Memasang layanan dan alat klien

**Files:** Create `engine/lib/db-service.js`, `engine/test/db-service.test.js`. Modify `engine/lib/{php-packages,jobs,agent,agent-admin}.js` (`aptProblem` dan pembantu dpkg dipindah ke `engine/lib/apt.js`).

**Interfaces — Consumes:** `databaseStats`. **Produces:**
- `services(ctx): { engine: "postgres" | "mariadb", state: "absent" | "ours" | "existing" | "blocked", product: "postgres" | "mariadb" | "mysql", version: string | null, port: number | null, running: boolean, memoryMb: number | null, databases: number, problem: string | null }[]`
- `installEstimate(ctx, engine): { availableMb: number, afterMb: number, needsConsent: boolean }`, `installService(ctx, engine, { consent: boolean })`, `removeService(ctx, engine)`
- `clientTools(ctx, engine, serverMajor: number | null): { dir: string } | { missing: string }`, `installTools(ctx, missing: string)`
- Pekerjaan `db-install`, `db-uninstall` (server), `db-tools` (ruang); operasi `db-services` (ruang; angka RAM hanya untuk pengelola)

- [ ] **Step 1: Tes yang gagal, pemasangan:** `apt-get install --no-install-recommends --no-remove` untuk `postgresql` atau `mariadb-server`; berkas pengaturan ditulis sebelum layanan dimulai ulang; `needsConsent` jika RAM tersedia dikurangi 72 MB (PostgreSQL) atau 97 MB (MariaDB) di bawah 200 MB; tanpa `consent` ditolak; port dipakai program lain → `blocked` dengan nama programnya; MySQL terpasang → `existing` dengan `product: "mysql"`, dan pemasangan MariaDB ditolak sebelum apt berjalan; gagal di tengah → tidak dianggap terpasang dan percobaan berikutnya berhasil.
- [ ] **Step 2: Implementasi.** `/etc/postgresql/16/main/conf.d/shiplite.conf`:
  ```
  listen_addresses = 'localhost'
  shared_buffers = <RAM/32, 32–256>MB
  max_connections = 40
  max_parallel_workers_per_gather = 0
  max_worker_processes = 2
  autovacuum_max_workers = 1
  work_mem = 2MB
  maintenance_work_mem = 32MB
  jit = off
  ```
  `/etc/mysql/mariadb.conf.d/90-shiplite.cnf`: `[mariadbd]`, `bind-address=127.0.0.1`, `innodb_buffer_pool_size=<RAM/32, 32–256>M`, `innodb_log_buffer_size=4M`, `key_buffer_size=1M`, `aria_pagecache_buffer_size=4M`, `max_connections=40`, `table_open_cache=200`, `query_cache_size=0`. Berkas ini juga penanda bahwa layanan dipasang Shiplite. Hanya pada PostgreSQL milik Shiplite: `REVOKE CONNECT ON DATABASE postgres, template1 FROM PUBLIC`.
- [ ] **Step 3: Tes yang gagal, alat:** server 16 → `/usr/lib/postgresql/16/bin`; server 17 atau 18 tanpa alatnya → `missing: "postgresql-client-18"`; `installTools` hanya menerima `postgresql-client-16|17|18` dan `mariadb-client`, memeriksa kunci `apt.postgresql.org` (sha256 `0144068502a1eddd2a0280ede10ef607d1ec592ce819940991203941564e8e76`), pin 100 untuk semua paket dan 600 untuk `postgresql-client-17 postgresql-client-18 libpq5`. Server yang lebih baru dari 18 ditolak dengan menyebut versinya. MySQL dan MariaDB memakai `mariadb-dump`.
- [ ] **Step 4:** `removeService` ditolak jika ada database, juga yang tidak tercatat di Shiplite, atau jika layanannya tidak dipasang Shiplite. Data tidak dihapus dengan `purge`.
- [ ] **Step 5: Bukti di container:** pasang, lepas, pasang lagi untuk keduanya; di server dengan MySQL paket tidak ada paket yang terhapus; port tidak terbuka di alamat selain loopback.

---

### Task 4: Menjalankan alat tanpa hak dan tes koneksi

**Files:** Create `engine/lib/{db-run,db-probe}.js`, `engine/test/{db-run,db-probe}.test.js`. Modify `engine/lib/{system,agent,agent-admin}.js`.

**Interfaces — Consumes:** `Connection`, `clientTools`. **Produces:**
- `runClient(ctx, { space: string, connection: Connection, argv: string[], input?: string | AsyncIterable<Buffer>, output?: string, limitSec: number }): Promise<{ status: "ok" | "failed" | "timeout" | "out-of-memory", stdout: string, stderr: string }>`
- `testConnection(ctx, space, connection): Promise<{ steps: { step: "address" | "port" | "login" | "database" | "create-table", ok: boolean, ms: number, problem: string | null }[], server: { product: string, version: string } | null, encrypted: boolean | null }>`
- Operasi `db-test` (ruang): `{ id }` atau `{ connection }`; alat belum ada → `{ missing }`

- [ ] **Step 1: Tes yang gagal, `runClient`:** argumen `systemd-run` memuat `--wait --pipe --collect`, `--slice` ruangnya bila ada, `DynamicUser=yes`, `NoNewPrivileges`, `PrivateDevices`, `PrivateTmp`, `ProtectSystem=strict`, `ProtectHome`, `ProtectProc=invisible`, `TemporaryFileSystem=/srv/apps:ro`, `InaccessiblePaths` untuk `/run/dbus /run/user /run/shiplite /run/postgresql /run/mysqld /etc/shiplite /var/lib/shiplite`, `RestrictSUIDSGID`, `CapabilityBoundingSet=` kosong, `LimitCORE=0`, `RuntimeMaxSec`; sandi hanya ada di baris pertama masukan; sandi berisi baris baru ditolak; keluaran ke berkas 600 milik root.
- [ ] **Step 2: Tes yang gagal, `testConnection`:** langkah yang gagal menghentikan langkah sesudahnya; setiap sebab memiliki kalimat baku, misalnya "Nama pengguna atau kata sandi ditolak."; teks asli dari server ditampilkan sesudahnya tanpa sandi; seluruh tes berhenti dalam 20 detik; alamat luar dengan `tls: "verify"` memakai `sslmode=verify-full` atau `--ssl-verify-server-cert`; sertifikat pengguna dipasang dengan `BindReadOnlyPaths`.
- [ ] **Step 3: Implementasi.** `System` mendapat `pipe(cmd, args, { source, output }): Promise<{ status, stderr }>` berbasis `spawn`; `stdout` dan `stderr` yang disimpan paling banyak 64 KB. `db-probe.js` dijalankan `/usr/bin/node` di unit yang sama untuk alamat dan port, lalu memanggil `psql` atau `mariadb`. Hak membuat tabel diuji dengan `CREATE TEMPORARY TABLE` dan, untuk PostgreSQL, `has_schema_privilege(current_schema(), 'CREATE')`.
- [ ] **Step 4: Bukti di container:** SQL jahat dari pembuktian nomor 7 (`\!`, `\copy … to program`, `system`, `load_file`, `create role … superuser`) lewat `runClient` tidak membaca `/etc/shiplite` atau `/etc/shadow` dan tidak membuat admin; sandi tidak ada di `ps`, `systemctl show`, atau `journalctl`.

---

### Task 5: Membuat, menghubungkan, dan mengalihkan

**Files:** Create `engine/lib/{db-variables,db-admin}.js`, `engine/test/{db-variables,db-admin}.test.js`, `engine/test/fixtures/database-variables.json`. Modify `engine/lib/{detect,agent,agent-admin,jobs,cli,deploy,workers}.js`.

**Interfaces — Consumes:** Task 2–4. **Produces:**
- `suggestDatabase(r: Repo): { engine: "postgres" | "mysql" | null, name: string | null, variables: { name, part, scheme? }[], evidence: string | null }` → kolom `database` pada jawaban `github-inspect`
- `variableValues(connection, variables): Record<string, string>`
- `createFor(ctx, { engine, name, app?, variables? })`, `connectExisting(ctx, { name, connection, backup, app?, variables? })`, `link(ctx, id, app, variables)`, `unlink(ctx, id, app, { keepValues: boolean })`, `switchTo(ctx, id, next: Connection, { keepDays: number })`, `usePrevious(ctx, id, index)`, `resetPassword(ctx, id)`, `forget(ctx, id)`, `pruneDatabases(ctx)`
- Operasi ruang: `db-list`, `db-get`, `db-create`, `db-connect`, `db-link`, `db-unlink`, `db-update`, `db-reveal`, `db-forget`; operasi server: `db-overview`, `db-limit`; pekerjaan `db-password`, `db-switch`

- [ ] **Step 1: Tes yang gagal, pengenalan,** dari `database-variables.json`: `.env.example` Laravel, Prisma, Django (`DATABASE_URL`), PHP tanpa framework (`MYSQL_HOST`, `MYSQL_USER`), dan `mysql2` tanpa `.env.example`; Laravel dengan `DB_CONNECTION=sqlite` → `engine: null`; `MAIL_PASSWORD`, `REDIS_URL`, `APP_KEY`, `DB_FOREIGN_KEYS`, dan `MONGODB_URI` tidak dikenali. Nilai dari `.env.example` tidak ikut keluar, selain nama database, jenis, dan awalan alamat.
- [ ] **Step 2: Tes yang gagal, variabel:** alamat memakai awalan yang dipakai repositori (`postgres://`, `mysql+pymysql://`) dan mempertahankan `?schema=public`; sandi database luar yang memuat `@ / # %` di-encode di alamat dan apa adanya di `DB_PASSWORD`.
- [ ] **Step 3: Tes yang gagal, terkunci:** `env-set`, `env-unset`, `env-set-many`, dan `shiplite env` menolak variabel terkunci dengan menyebut nama databasenya; menautkan ke variabel yang sudah berisi nilai lain meminta `replace: true`; variabel milik database lain ditolak.
- [ ] **Step 4: Tes yang gagal, `switchTo`:** kunci semua aplikasi diambil menurut abjad; `pending` ditulis sebelum database baru dibuat; semua `.env` ditulis, lalu aplikasi dimulai ulang satu per satu; aplikasi kedua gagal → semua `.env` lama kembali, semua dimulai ulang, database baru dihapus; aplikasi yang belum pernah di-deploy atau ruang yang dibekukan tidak dimulai ulang; proses mati di setiap titik → `pruneDatabases` menghapus `pending` yang tidak dipakai dan menyamakan `.env` dengan catatan.
- [ ] **Step 5: Tes yang gagal, `resetPassword`:** hanya untuk `created`; aplikasi gagal menyala → sandi lama berlaku lagi.
- [ ] **Step 6: Implementasi**, termasuk drop-in `30-database.conf` untuk `app@<nama>` dan setiap worker selama aplikasi tertaut, dihapus saat tautan terakhir dilepas:
  ```
  [Unit]
  StartLimitIntervalSec=0

  [Service]
  Restart=always
  RestartSec=2
  RestartSteps=5
  RestartMaxDelaySec=60
  ```
  Deployment yang aplikasinya terus berhenti tetap dinyatakan gagal oleh pemeriksaan kesehatan, dan sesudah deployment pertama yang gagal unitnya dihentikan.
- [ ] **Step 7:** Menghapus aplikasi melepas tautannya dan menyebut database yang tersisa. Tes engine terkait lolos.

---

### Task 6: Cadangan dan pemulihan database

**Files:** Create `engine/lib/{db-dump,db-backup}.js`, `engine/test/{db-dump,db-backup}.test.js`. Modify `engine/lib/{backup,backup-admin,jobs,agent,agent-admin}.js`, `engine/systemd/shiplite-backup.service`.

**Interfaces — Consumes:** `uploadStream`, `downloadTo`, `encryptStream`, `runClient`, `clientTools`, `switchTo`. **Produces:**
- `dumpDatabase(ctx, space, connection, file): Promise<{ bytes: number, tables: number, warnings: string[] }>`, `loadDatabase(ctx, space, connection, file, format: "pg-archive" | "sql")`
- `backupDatabase(ctx, id)`, `verifyDatabaseBackup(ctx, id, key, secret)`, `restoreDatabase(ctx, id, key, secret, target: Connection | null)`; kunci objek `databases/<id>/<waktu>.tar.gz.spb`
- Pekerjaan `db-backup`, `db-verify`, `db-restore`, `db-remove`; operasi `db-backup-list`, `db-backup-header`

- [ ] **Step 1: Tes yang gagal, dump:** PostgreSQL `pg_dump -Fc --no-owner --no-acl`; MariaDB dan MySQL `mariadb-dump --single-transaction --quick --routines --triggers --events --no-tablespaces --hex-blob`; alat dipanggil dengan alamat lengkap menurut versi server; perbedaan ukuran atau kode keluar bukan 0 → gagal; dump MariaDB tanpa baris terakhir `-- Dump completed` → gagal; arsip PostgreSQL diperiksa dengan `pg_restore --list`; tabel MyISAM → peringatan yang menyebut namanya.
- [ ] **Step 2: Tes yang gagal, cadangan:** berisi `manifest.json` (jenis, versi, nama, ukuran, sha256 dump) dan dump-nya; ruang disk kurang dari ukuran database × 1,2 ditolak dengan angkanya; satu database gagal tidak menghentikan yang lain; masa simpan memakai `planRetention` ruangnya; cadangan malam mencakup aplikasi dan database, juga untuk ruang yang hanya memiliki database; `backup-state.json` tetap terbaca oleh 0.6 (kolom baru `databases`).
- [ ] **Step 3: Tes yang gagal, pemulihan:** sha256 salah atau kunci salah → tidak ada database yang dibuat; `created` → database baru, `loadDatabase`, lalu `switchTo` dengan 7 hari; `connected` → `target` wajib kosong, dan tabel yang ada membuatnya ditolak; `loadDatabase` berjalan dalam satu transaksi di PostgreSQL; gagal di tengah → database baru dihapus dan `.env` tidak disentuh.
- [ ] **Step 4: Tes yang gagal:** `backup-restore` aplikasi dengan `withEnv` memasang lagi variabel dari `variableValues`; `db-remove` meminta nama, membuat cadangan terakhir, ditolak selama tertaut, dan berhenti jika cadangan terakhir gagal kecuali diminta `withoutBackup`.
- [ ] **Step 5: Implementasi.** Rahasia pekerjaan di `jobs.js` menjadi `{ fileKey?: Buffer, connection?: Connection }`, tetap hanya di tmpfs dan dihapus saat dibaca; tes: `job.json` dan log pekerjaan tidak memuatnya. `backup-run` memanggil `abortUploads` dan `pruneDatabases` lebih dahulu. Batas waktu unit menjadi 3 jam. Nama kunci objek tidak memuat nama database.
- [ ] **Step 6: Bukti di container 1 GB:** database 1 GB untuk PostgreSQL dan MariaDB dicadangkan lalu dipulihkan selama ditulisi. Expected: jumlah baris dan checksum sama, tanpa `oom-kill`.

---

### Task 7: Impor

**Files:** Create `engine/lib/db-convert.js`, `engine/test/db-convert.test.js`. Modify `engine/lib/{db-backup,jobs}.js`.

**Interfaces — Consumes:** `loadDatabase`, `dumpDatabase`, `switchTo`. **Produces:** `convertMysql(): Transform`, `convertPostgres(): Transform` (keduanya memiliki `changes: { collations: number, owners: number, skipped: number }`), `importFile(ctx, id, file)`, `copyFrom(ctx, id, source: Connection)`; pekerjaan `db-import` dengan argumen `{ upload }` atau rahasia `{ connection }`.

- [ ] **Step 1: Tes yang gagal, MySQL:** `GTID_PURGED`, `SQL_LOG_BIN`, `CREATE DATABASE`, `USE` dibuang; `utf8mb4_0900_bin` → `utf8mb4_bin`; `utf8mb4_*0900_*` lain → `utf8mb4_unicode_520_ci`; `DEFINER=…@…` dihapus; semuanya hanya di luar string dan di luar `INSERT`/`REPLACE`, juga jika datanya terbagi beberapa baris atau potongan 64 KB terpotong di tengah kata; byte `0x80`–`0xFF` keluar persis sama.
- [ ] **Step 2: Tes yang gagal, PostgreSQL:** `SET transaction_timeout`, `ALTER … OWNER TO`, `GRANT`, `REVOKE`, `\connect`, `CREATE DATABASE` dibuang di luar `COPY … FROM stdin;` sampai `\.`, dan di luar *dollar quoting*; di dalamnya tidak ada yang berubah. Perintah lain yang diawali `\` menggagalkan impor.
- [ ] **Step 3: Tes yang gagal, jenis berkas:** dikenali dari isinya (`PGDMP`, gzip, teks), bukan dari akhirannya; `.zip`, dump MySQL untuk PostgreSQL, dan sebaliknya ditolak dengan sebabnya; gzip dibuka mengalir dan berhenti jika disk tersisa kurang dari 512 MB.
- [ ] **Step 4: Implementasi.** Arsip PostgreSQL 17 dan 18: `pg_restore` versi itu dengan `-f -`, lalu `convertPostgres`, lalu `psql -X -1 -v ON_ERROR_STOP=1`. Kegagalan melaporkan baris galat pertama beserta nomor barisnya. Hasil impor menyebut jumlah tabel dan apa saja yang disesuaikan.
- [ ] **Step 5: Bukti di container:** ulangi pembuktian nomor 10 (Laravel dari MySQL 8.4, Prisma dari PostgreSQL 17) lewat `importFile` dan `copyFrom`. Expected: checksum sama; `artisan migrate` dan `prisma migrate deploy` tidak memiliki pekerjaan tersisa.

---

### Task 8: Ruang, pemindahan, dan peringatan

**Files:** Modify `engine/lib/{space-admin,space-freeze,space-units,doctor,agent-admin}.js`, `panel/src/monitor/{monitor,messages,store}.ts`. Test: `space-admin.test.js`, `space-freeze.test.js`, `space-units.test.js`, `space-scope.test.js`, `doctor.test.js`, `monitor.test.ts`, `space-alerts.test.ts`.

**Interfaces — Consumes:** `services`, `databaseStats`, `readDatabases`. **Produces:** operasi `db-health` (`any`): `{ services: { engine, running, memoryMb, oomKills, restarts }[], databases: { id, space, name, reachable: boolean, connections: number | null, limit: number | null }[] }`; jenis peringatan `db-service` (`both`), `db-connections`, `db-backup`, `db-unreachable` (`space`).

- [ ] **Step 1: Tes yang gagal, pindah:** database yang hanya dipakai aplikasi itu ikut, termasuk `previous`; dipakai bersama → ditolak dengan nama aplikasi lain di ruang yang sama; ukurannya dihitung ke jatah disk tujuan; pemindahan yang terputus dan diulang tidak menggandakan atau menghilangkan catatan. Rencana pindah menyebut database yang ikut dan bahwa cadangannya tetap di penyimpanan ruang asal.
- [ ] **Step 2: Tes yang gagal, ruang:** ukuran database masuk ke jatah disk ruang; menghapus ruang mencadangkan setiap database, dan ditolak jika salah satunya gagal; ruang dibekukan → buat, impor, dan pulihkan ditolak, cadangan malam tetap berjalan.
- [ ] **Step 3: Tes yang gagal, peringatan:** layanan mati atau `oomKills` bertambah → pengelola dan ruang yang memakainya; koneksi ≥ 80% dari batas selama 5 menit; database yang dihubungkan tidak terjangkau selama 5 menit; cadangan gagal; masing-masing pulih sendiri. Pesan untuk ruang tidak menyebut ruang atau database lain.
- [ ] **Step 4: Tes yang gagal, `periksa`:** layanan yang dipakai berjalan; port 3306, 5432, dan 33060 yang mendengarkan di alamat umum → gagal dengan perbaikannya, juga untuk pemasangan sendiri dan Docker; server tanpa database tidak mendapat baris baru.
- [ ] **Step 5: Implementasi.** `db-health` tanpa database selesai tanpa menjalankan perintah apa pun. RAM dan `oom_kill` dibaca dari cgroup layanannya.

---

### Task 9: Panel dan terminal

**Files:** Create `panel/src/http/databases.ts`, `panel/web/src/pages/Databases.tsx`, `panel/web/src/pages/databases/{Database,Overview,Backups,Import,Settings,Create,Connect}.tsx`, `panel/web/src/pages/new-app/DatabaseStep.tsx`, `panel/web/src/lib/env-database.ts`, `panel/tests/databases.test.ts`, `panel/tests/web/env-database.test.ts`. Modify `panel/src/http/{app,scopes,jobs}.ts`, `panel/web/src/{api.ts,main.tsx,icons.tsx}`, `lib/{space,audit-words,job-result}.ts`, `pages/{NewApp,Server,AppDetail}.tsx`, `pages/new-app/{draft.ts,VariablesStep.tsx,DeployStep.tsx}`, `pages/app/{Env,Overview}.tsx`, `pages/guide/topics.tsx`, `engine/lib/cli.js`, `README.md`, `engine/README.md`.

**Interfaces — Consumes:** semua operasi dan pekerjaan di atas. **Produces:** `splitDatabase(values: Record<string, string>, known: DatabaseVariable[]): { database: { variables, connection: Partial<Connection>, local: boolean, conflict: boolean } | null, rest: Record<string, string> }`; perintah `shiplite db install | list | create | connect | link | unlink | test | backup | restore | import | password | remove`.

- [ ] **Step 1: Tes yang gagal, rute:** anggota tidak dapat memasang layanan atau mengubah batas; `db-reveal`, reset sandi, hapus, pulihkan, dan impor meminta kode 2FA; sandi tidak ada di aktivitas; `POST /api/databases/uploads` menerima `application/octet-stream` sampai 100 MB, mengalir ke disk, memeriksa `Origin`, dan 413 di atasnya; rute lain tetap menolak selain JSON dan tetap memakai batas lamanya.
- [ ] **Step 2: Tes yang gagal, `splitDatabase`,** dengan `database-variables.json` yang sama seperti engine: ketiga baris tabel "Menempel `.env`" di rancangan; `DB_*` dan `DATABASE_URL` yang berbeda → `conflict`; `rest` memuat semua baris lain tanpa berubah.
- [ ] **Step 3: Langkah Database** antara pemeriksaan dan variabel (`?step=database`), dan bagian yang sama di langkah ketiga untuk penyiapan manual. Tiga pilihan sebagai kartu; usulan dari `inspection.database`. Tempelan `.env` tersedia di sini juga; sisanya diteruskan ke Variabel di memori saja, tidak pernah ke `draft`. Layanan belum ada: pengelola memasangnya di tempat dengan angka RAM; anggota melihat siapa yang dapat memasangnya. Tombol lanjut baru aktif setelah tes koneksi berhasil atau pengguna memilih melanjutkan tanpa itu.
- [ ] **Step 4: Halaman** menurut rancangan bagian 8. Dialog hanya untuk buat, hapus, reset sandi, dan tampilkan alamat. Yang mudah terlewat: **Hubungkan database** untuk aplikasi dari sebelum 0.7, **Jadikan variabel biasa** pada hasil tempelan, keterangan "belum dipakai", **Buka dari laptop**, **Lepaskan** untuk yang dihubungkan, peringatan nama terlihat di PostgreSQL pada server bersama, dan pengingat database beserta waktu cadangan terdekat di halaman pemulihan aplikasi. Pemulihan memakai kunci di peramban seperti cadangan aplikasi (`lib/backup-key.ts`). Daftar variabel aplikasi menampilkan kunci dan tautan "Diatur di Database". Pembagian RAM mendapat warna layanan database yang lolos pemeriksa warna di kedua tema.
- [ ] **Step 5: Terminal:** sandi hanya diminta lewat masukan tersembunyi atau standar; `db import <nama> <berkas>` tanpa batas 100 MB; keluaran `db list` tanpa sandi; `--space` seperti perintah lain. Panduan memuat topik "Database" beserta batasnya: build di GitHub tidak dapat membaca database server, Redis dan MongoDB lewat variabel biasa, dan kapan SQLite cukup.
- [ ] **Step 6:** `biome`, `tsc`, `vitest`, dan `vite build` bersih; ui-check semua halaman baru di 360, 800, dan 1280 px, terang dan gelap, dilihat satu per satu.

---

### Task 10: Uji ujung ke ujung dan rilis

**Files:** Create `release/e2e-database.sh`, `release/e2e/repos/{laravel-mysql,node-postgres}`. Modify `release/{e2e-upgrade,smoke-test}.sh`, `.github/workflows/ci.yml`, `docs/roadmap/2026-12-23-fase-4-database.md` (status).

- [ ] **Step 1: `e2e-database.sh`** di container, lewat rute panel: pasang kedua layanan; Laravel dengan MariaDB dan Node dengan PostgreSQL dari penambahan aplikasi sampai menjawab; cadangkan ke MinIO, rusak datanya, pulihkan, kembali ke database lama; impor dump MySQL 8.4; reset sandi; hapus. Database di Docker dan MySQL paket lewat "Pakai yang sudah ada".
- [ ] **Step 2: Kegagalan:** layanan dimatikan 50 detik → aplikasi pulih sendiri; disk penuh saat dump; penyimpanan mati saat unggah; `kill -9` pekerjaan saat `switchTo`; sandi salah. Expected: aplikasi menjawab dengan data lama, pesan menyebut sebabnya, tidak ada database tanpa catatan.
- [ ] **Step 3: Rahasia:** sesudah semua langkah, sandi dan nilai rahasia tidak ditemukan di jurnal, `/var/lib/shiplite/jobs`, database panel, atau keluaran skrip.
- [ ] **Step 4: Pembaruan:** 0.6.1 → 0.7.0 tanpa database: unit, `.env`, dan proses aplikasi tidak berubah. 0.7.0 dengan database → 0.6.1: aplikasi dan layanan tetap berjalan, juga sesudah mulai ulang; kembali ke 0.7.0: daftar database utuh.
- [ ] **Step 5:** Job CI `database-test` berjalan sejajar dengan yang lain dan memakai cache MinIO. Seluruh tes engine (biasa dan sebagai root), panel, `shellcheck`, dan `check-public` lolos.
- [ ] **Step 6: Tinjauan keamanan** menyeluruh dengan Review Focus di atas; lalu satu commit di `main`.
- [ ] **Step 7: Gerbang pemilik, masing-masing dengan izin sendiri.** Setiap bagian: push `main` dan rilis `v0.7.0-rc.<bagian>` jika CI hijau, lalu pembaruan server produksi. Sesudah bagian 1: memasang MariaDB di server dan menghidupkan aplikasi Laravel pemilik. Sebelum rilis bagian 2: uji unggahan 1 GB ke R2 dari server, di awalan `uji-unggahan/` yang dihapus sesudahnya.
