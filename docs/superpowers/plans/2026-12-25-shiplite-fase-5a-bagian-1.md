# Shiplite 0.8.0 bagian 1: Penjelas masalah untuk deployment — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Setiap deployment yang gagal, di GitHub maupun di server, muncul di panel, notifikasi, dan terminal beserta penyebab dan langkah perbaikannya.

**Architecture:** Engine membersihkan log, mencocokkannya dengan daftar aturan, dan menyimpan nama aturan, nilainya, serta buktinya di `failures.json` per aplikasi. Kegagalan di server dicatat oleh `deploy()`; kegagalan di GitHub ditemukan oleh `builds-watch`, yang dipanggil monitor panel setiap 5 menit. Kalimat dibuat engine saat dibaca; panel hanya mengubah jenis tindakan menjadi tombol.

**Tech Stack:** Node 24 ESM + `node --test` (engine, tanpa dependensi npm), TypeScript + Hono + React 19 + vitest (panel).

**Spec:** `docs/roadmap/2026-12-25-fase-5a-penjelas-masalah.md` ("rancangan"), bagian 1 pada **Urutan kerja**. Rilis: `v0.8.0-rc.1`.

## Global Constraints

- Satu commit di `main` setelah semua task dan review selesai. Task tidak membuat commit, branch, atau push. Push, tag, dan server produksi hanya dengan izin pemilik.
- Repo publik: tanpa IP server, domain pribadi, atau nama aplikasi pribadi. Log contoh dibersihkan dan dibaca manusia; `node release/check-public.mjs` mencetak `check-public: bersih`.
- Engine tanpa dependensi npm, `// @ts-check` + JSDoc. Panel tanpa dependensi baru. Tidak ada layanan, menu, atau izin GitHub baru.
- Kode, komentar, nama berkas, nama tes, serta semua perintah dan opsi `sudo shiplite …` berbahasa Inggris. `periksa` menjadi `check` (nama lama tetap diterima tanpa ditampilkan), dan opsi `db` yang berbahasa Indonesia diganti. Teks untuk pengguna berbahasa Indonesia baku, tanpa kata "mungkin".
- Log adalah teks tak tepercaya: hanya ditampilkan sebagai teks, tidak pernah menjadi perintah atau alamat tombol.
- Rahasia ditutup **sebelum** dicocokkan dan disimpan. Notifikasi tidak pernah memuat baris log.
- Batas: log paling banyak 512 KB terakhir, baris 2.000 karakter, bukti 20 baris, satu catatan 4 KB, 20 catatan per aplikasi.
- Kegagalan mencatat atau menjelaskan tidak pernah mengubah hasil deployment: kesalahannya ditulis ke jurnal, dan galat aslinya tetap dilempar.
- Operasi dan rute baru masuk ke `OPERATION_SCOPES`, `scopes.test.ts`, dan `space-scope.test.js`.
- Tes 0.7 lolos tanpa diedit, kecuali daftar operasi dan rute, serta riwayat yang kini memuat deployment yang ditolak.

## Review Focus

1. **Rahasia di dalam bukti**, juga yang terpotong di batas 2.000 karakter atau yang ditulis di dalam alamat (`mysql://u:sandi@host`): tertutup utuh. (Task 1)
2. **Akibat disangka penyebab:** log memuat "RAM habis" dan sesudahnya "tes gagal", atau kata "error" dari langkah yang berhasil: yang dilaporkan adalah penyebabnya. (Task 2)
3. **Satu kegagalan tercatat dua kali**, oleh server dan oleh GitHub, atau dijalankan ulang (`run_attempt` 2) dengan commit yang sama: satu catatan per percobaan. (Task 4)
4. **Pemutakhiran pertama** pada server dengan build lama yang gagal: tidak ada banjir notifikasi. (Task 4, 5)
5. **Satu ruang dengan GitHub rusak atau dibatasi** tidak menghentikan ruang lain, dan tidak menunda peringatan lain. (Task 4, 5)

## Keputusan pelaksana (di luar rancangan, supaya bisa dibantah)

- Deployment yang ditolak server masuk ke riwayat `state.json` sebagai `failed`, sehingga versi lama pun membacanya. Kegagalan di GitHub hanya ada di `failures.json`, karena tidak pernah menjadi versi.
- Rahasia yang ditutup: nilai `.env` dengan nama yang memuat `PASS`, `SECRET`, `TOKEN`, `KEY`, `CREDENTIAL`, atau `DSN` mulai 4 karakter; nilai lain mulai 8 karakter, kecuali path, domain aplikasi, dan alamat tanpa sandi; sandi database yang ditautkan; bentuk token yang dikenal.
- Token GitHub untuk pemantauan hanya `actions: read`, `contents: read`, `metadata: read`, dan berlaku untuk semua repositori yang diizinkan; satu token per ruang per putaran.
- `Ubah di GitHub` membuka `edit/<branch>/deploy.json` jika branch-nya diketahui dari build, selain itu `blob/HEAD/deploy.json`.
- Halaman aplikasi yang terbuka bertanya setiap 60 detik, dan setiap 15 detik selama build berjalan.

## File Structure

| File | Tanggung jawab |
|---|---|
| `engine/lib/failure-log.js` (baru) | Membersihkan log, mengambil langkah yang gagal, menutup rahasia, memilih bukti |
| `engine/lib/failure-rules.js` (baru) | Daftar penyebab: aturan, kalimat, langkah, jenis tindakan |
| `engine/lib/failures.js` (baru) | `failures.json`: catat, baca, gabungkan dengan riwayat |
| `engine/lib/build-watch.js` (baru) | Build terakhir setiap aplikasi dan log kegagalannya |
| `engine/lib/{deploy,registry,github,github-admin,github-setup,agent,agent-admin,cli}.js` | Integrasi |
| `engine/test/fixtures/failures/{failed,ok,unknown}/` (baru) | Kumpulan log contoh |
| `panel/src/{agent.ts,http/apps.ts,monitor/monitor.ts,monitor/messages.ts}` | Skema, rute, pemantauan, notifikasi |
| `panel/web/src/ui/explanation.tsx`, `lib/failure-action.ts` (baru) | Kartu dan tombolnya |
| `panel/web/src/pages/app/{Overview,Deployments}.tsx`, `pages/app/status.ts`, `pages/new-app/Progress.tsx`, `pages/guide/topics.tsx` | Tempat kartu |
| `release/e2e/github.mjs`, `release/e2e-github.sh` | Uji dari ujung ke ujung |

---

### Task 1: Membersihkan log dan menutup rahasia

**Files:** Create `engine/lib/failure-log.js`, `engine/test/failure-log.test.js`.

**Interfaces — Produces:**
- `cleanLog(text: string): string[]`: tanpa BOM, waktu GitHub, dan warna; baris paling panjang 2.000 karakter
- `failedStepLines(lines: string[]): string[]`: dari `##[group]Run ` terakhir sebelum `##[error]` terakhir sampai baris itu; tanpa keduanya, semua baris
- `secretMasker(input: { env: Record<string, string>, passwords: string[], domains: string[] }): (text: string) => string`: penggantinya `<rahasia>`
- `evidence(lines: string[], at: number | null): string[]`: 3 baris sebelum dan 8 sesudah `at`; `null` = 20 baris terakhir yang memuat `error|fatal|exception|failed|cannot|denied|not found` (tanpa membedakan huruf besar), atau 20 baris terakhir jika tidak ada. Setiap baris paling panjang 300 karakter, seluruhnya 3.000

- [x] **Step 1: Tes yang gagal** untuk `cleanLog` dan `failedStepLines`: log dengan dua langkah berhasil lalu satu gagal hanya menghasilkan langkah ketiga; langkah "Hapus key" sesudahnya tidak ikut; log yang dipotong di tengah langkah tetap menghasilkan baris; `\r\n` dan bilah kemajuan ber-`\r` menjadi baris bersih.
- [x] **Step 2: Tes yang gagal** untuk `secretMasker`: `DB_PASSWORD=abcd` tertutup; `APP_ENV=production` dan `DEBUG=true` tidak; `mysql://u:s4nd1@db/x` menjadi `mysql://u:<rahasia>@db/x`; `ghp_`, `github_pat_`, `AKIA`, `eyJ….….…`, `Bearer …`, dan blok kunci privat tertutup tanpa ada di `.env`; dua nilai yang satu memuat yang lain ditutup dari yang terpanjang; nilai berisi `$&` dan `.*` diperlakukan sebagai teks; rahasia yang melintasi karakter ke-2.000 dan ke-300 tidak menyisakan potongan (penutupan mendahului pemotongan).
- [x] **Step 3: Implementasi**, lalu `node --test engine/test/failure-log.test.js`. Expected: semua lolos.
- [x] **Step 4: Tes beban:** 512 KB dalam satu baris, dan 512 KB berisi `a@a@a@…`, masing-masing selesai di bawah 200 ms.

---

### Task 2: Daftar penyebab dan log contoh

**Files:** Create `engine/lib/failure-rules.js`, `engine/test/failure-rules.test.js`, `engine/test/fixtures/failures/`.

**Interfaces — Consumes:** Task 1. **Produces:**
- `Facts = { step: string | null, error: string | null, ports: number[], port: number | null, oom: boolean, exitCode: number | null }`
- `diagnose(source: "github" | "server", lines: string[], facts: Facts): { rule: string, values: Record<string, string>, at: number | null } | null`
- `describe(rule: string | null, values: Record<string, string>): { title: string, text: string, fix: string, action: Action | null }`; aturan yang tidak dikenal versi ini = kalimat "Penyebabnya belum dikenali"
- `Action = { kind: "edit-manifest" | "open-run" | "variables" | "runtime" | "logs" | "resources" | "github-link" | "domains" | "database" | "disk", value: string | null, manager: boolean }`
- `RULES`: `{ id, source, stage, match, values, title, text, fix, action, needs? }[]`; `needs(facts)` harus benar supaya aturan berlaku

**Urutan:** `stage` 1 sambungan, 2 alat, 3 paket, 4 build, 5 pembungkusan, 6 penolakan server, 7 perintah `release`, 8 saat dinyalakan. Jika beberapa cocok: kehabisan RAM dan disk penuh lebih dahulu, lalu yang barisnya paling awal, lalu `stage` terkecil.

| Stage | Aturan |
|---|---|
| 1 | `ssh-secrets-empty`, `ssh-key-refused`, `ssh-host-key-changed`, `ssh-unreachable` |
| 2 | `manifest-invalid`, `tool-version-missing` (Bun, pnpm, Node, Python, PHP, Go, Rust) |
| 3 | `composer-php-version`, `composer-extension-missing`, `npm-lock-mismatch`, `npm-version-missing`, `npm-peer-conflict`, `package-private`, `python-package-missing`, `python-package-build` |
| 4 | `out-of-memory`, `typescript-error`, `module-not-found`, `tests-failed`, `command-not-found`, `build-timeout`, `disk-full` |
| 5 | `package-path-missing` |
| 6 | `variables-missing`, `runtime-missing`, `domain-or-port-taken`, `manifest-name-other`, `shared-folder-shipped`, `entry-file-missing`, `disk-quota`, `dns-conflict`, `package-too-large` |
| 7 | `release-command-failed`, `migration-failed` |
| 8 | `wrong-port`, `start-out-of-memory`, `start-module-missing`, `start-command-missing`, `start-variable-missing`, `database-refused`, `database-password`, `health-status`, `too-slow`, `worker-stopped` |

- [x] **Step 1: Log contoh.** `failed/<aturan>-<nr>.log`, paling sedikit dua per aturan; baris pertamanya `# expect: {"rule": …, "values": …}`, dan aturan yang memakai `Facts` menambahkan `# facts: {…}`. Sepuluh kegagalan nyata yang sudah dibersihkan ikut di dalamnya. Yang lain dibuat dengan merusak proyek di `release/e2e/repos` dan menjalankan alat aslinya di container. Aturan stage 6 sampai 8 memakai galat yang benar-benar dilempar `deploy()` di tes. Aturan yang tidak dapat diberi dua log dihapus dari daftar, dan laporan menyebutnya.
- [x] **Step 2:** `ok/`: paling sedikit 50 log yang berhasil dari kesebelas proyek contoh, termasuk yang memuat "error", "failed", atau "warning". `unknown/`: paling sedikit 10 kegagalan di luar daftar.
- [x] **Step 3: Tes yang gagal:** setiap `failed` menghasilkan aturan dan nilai yang tertulis; setiap `ok`, dibaca seutuhnya, menghasilkan `null`; setiap `unknown` menghasilkan `null`; setiap aturan memiliki dua log; log gabungan dengan "RAM habis" lalu "tes gagal" menghasilkan `out-of-memory`.
- [x] **Step 4: Tes kalimat:** judul paling panjang 60 karakter; `text` dan `fix` berakhir dengan titik; tidak ada "mungkin", `undefined`, atau `{`; nilai dari log dipotong 120 karakter dan tidak pernah masuk ke `action.value`, kecuali nama variabel, bahasa, dan versi yang lolos `^[A-Za-z0-9_. ,-]{1,120}$`.
- [x] **Step 5: Implementasi.** `wrong-port` hanya jika aplikasi mendengarkan di port lain (`facts.ports`), dan `start-out-of-memory` hanya jika `facts.oom`. Setiap `match` diuji dengan baris 2.000 karakter berulang: seluruh daftar pada 512 KB di bawah 50 ms.

---

### Task 3: Setiap kegagalan di server tercatat

**Files:** Create `engine/lib/failures.js`, `engine/test/failures.test.js`. Modify `engine/lib/{deploy,registry}.js`. Test: `deploy.test.js`.

**Interfaces — Consumes:** Task 1, 2. **Produces:**
- `Failure = { id: string, at: string, source: "github" | "server", sha: string, title: string | null, branch: string | null, run: { id: number, attempt: number, url: string } | null, step: string | null, rule: string | null, values: Record<string, string>, evidence: string[], count: number }`
- `Build = { id: number, attempt: number, status: "queued" | "running" | "ok" | "failed" | "cancelled", sha: string, title: string | null, url: string, startedAt: string }`
- `readFailures(paths, name): { build: Build | null, entries: Failure[] }`; berkas yang rusak atau dari versi lebih baru = kosong; catatan sebelum `registeredAt` diabaikan
- `updateFailures(ctx, name, change: (now) => next): Promise<void>` di dalam `withLock` dengan berkas `.failures.lock`
- `recordFailure(ctx, name, input): Promise<void>`: membersihkan, mencocokkan, dan menyimpan; tidak pernah melempar
- `openFailure(paths, name): Failure | null`: yang terbaru, jika tidak ada riwayat `ok` atau `rollback` sesudahnya
- `appPaths()` mendapat `failures` dan `failuresLock`

- [x] **Step 1: Tes yang gagal** di `deploy.test.js`: `.env` belum diisi, bahasa belum terpasang, domain bentrok, `index.html` tidak ada, DNS bentrok, dan disk penuh masing-masing menghasilkan satu riwayat `failed` dan satu catatan; versi yang sedang berjalan tidak berubah; galat yang dilempar sama seperti sebelumnya.
- [x] **Step 2: Tes yang gagal:** kunci aplikasi yang tidak didapat hanya masuk ke `failures.json`, karena `state.json` milik pemegang kunci; `failures.json` yang tidak dapat ditulis tidak mengubah hasil deployment; penyebab yang sama tiga kali berturut-turut menjadi satu catatan dengan `count: 3` dan waktu terbaru; catatan ke-21 menghapus yang tertua; ruang yang dibekukan tidak mencatat isi log.
- [x] **Step 3: Implementasi pencatatan.** `deploy()` memakai `sys.log` yang juga menyimpan 400 baris terakhir di memori. Penolakan sebelum pemasangan menulis riwayat dengan `releaseName(sys.now(), sha)`. Berkas berizin 600.
- [x] **Step 4: Keadaan sebelum dikembalikan.** `startFacts(sys, unit)` dipanggil sebelum `restore()`: `systemctl show -p Result,ExecMainStatus,ControlGroup`, lalu port dari `ss -ltnHp` yang prosesnya berada di cgroup unit itu. Tes dengan jawaban `ss` dari aplikasi lain: port-nya tidak ikut.
- [x] **Step 5:** `restoreBackup` dan pendaftaran ulang tidak menampilkan catatan aplikasi lama. Jalankan seluruh tes engine. Expected: 0 gagal.

---

### Task 4: Build di GitHub

**Files:** Create `engine/lib/build-watch.js`, `engine/test/build-watch.test.js`. Modify `engine/lib/{github,github-admin,github-setup}.js`, `engine/test/fixtures/github.js`. Test: `github.test.js`.

**Interfaces — Consumes:** Task 3. **Produces:**
- `RepoClient.jobLog(path: string): Promise<string | null>` di `github.js`; `null` = log tidak dapat dibuka
- `withInstallationToken(ctx, permissions, fn)` di `github-admin.js`: satu token untuk semua repositori yang diizinkan
- `watchBuilds(ctx): Promise<{ space: string, problem: string | null }[]>` dan `watchBuild(ctx, name): Promise<void>`
- `deploysAt` dan `failedJob(client, repoPath, runId): Promise<{ id: number, step: string | null } | null>` diekspor dari `github-setup.js`

- [x] **Step 1: Tes yang gagal** untuk `jobLog`: `302` ke `https://productionresultssa7.blob.core.windows.net/…` diikuti dengan `HEAD`, lalu `GET` ber-`Range` untuk 512 KB terakhir, tanpa header `authorization`; pengalihan ke host lain, `http`, port lain, atau alamat dengan nama pengguna = `null` tanpa permintaan kedua; pengalihan kedua, `404`, `410`, dan jawaban lebih besar dari batas = `null`; alamat bertanda tangan tidak ada di pesan galat atau jurnal. Hanya jika `SHIPLITE_GITHUB_API` diganti, host API itu sendiri ikut diizinkan.
- [x] **Step 2: Tes yang gagal** untuk `watchBuilds`: dua permintaan per ruang ditambah satu per aplikasi (`/repositories/<id>/actions/workflows/deploy.yml/runs`, `per_page` 5), paling banyak 4 bersamaan; `pull_request` dan fork diabaikan; `deploysAt` hanya ditanyakan untuk build yang belum dikenal; build berjalan disimpan sebagai `running`; tidak ada penulisan berkas jika tidak ada yang berubah.
- [x] **Step 3: Tes yang gagal** untuk pencatatan: build gagal menghasilkan satu catatan `github`; jika server sudah mencatat commit itu sesudah `run_started_at`, catatan server hanya diberi `run`; `run_attempt` 2 yang gagal lagi menaikkan `count`; dibatalkan tidak dicatat sebagai kegagalan; pada pengamatan pertama hanya build terakhir yang dilihat, dan tidak dicatat jika sesudahnya ada versi yang berhasil.
- [x] **Step 4: Tes yang gagal** untuk ketahanan: ruang tanpa GitHub atau yang dibekukan dilewati; `401`, batas permintaan, dan jaringan putus di satu ruang menjadi `problem`, sedangkan ruang lain tetap diperiksa; aplikasi yang dihapus atau dipindah selama putaran tidak ditulis; seluruh putaran berhenti sesudah 60 detik.
- [x] **Step 5: Implementasi**, lalu seluruh tes engine. Expected: 0 gagal.

---

### Task 5: Operasi, terminal, dan notifikasi

**Files:** Modify `engine/lib/{agent,agent-admin,cli}.js`, `panel/src/{agent.ts,http/apps.ts,http/scopes.ts,http/context.ts,monitor/monitor.ts,monitor/messages.ts}`. Test: `agent.test.js`, `space-scope.test.js`, `cli.test.js`, tes panel yang bersangkutan.

**Interfaces — Consumes:** Task 3, 4. **Produces:**
- `Explanation = { id, at, source, sha, title, commitTitle, text, fix, action, evidence, step, run, count }`
- `appSummary()` mendapat `failure: Omit<Explanation, "evidence"> | null` dan `build: Build | null`; `status` mendapat `failures: Explanation[]`
- Operasi `builds-watch` (lingkup `server`) dan `app-build` (lingkup `app`), hanya di soket admin
- `GET /api/apps/:name/build` → `{ build, failure }`
- `sudo shiplite explain <nama>`

- [x] **Step 1: Tes yang gagal** untuk lingkup: anggota ruang lain mendapat "tidak ada" dari `app-build` dan rutenya; `failure` di `list` tidak memuat bukti; soket aplikasi (`agent.sock`) tidak pernah memuat `failure`, `failures`, atau `build`.
- [x] **Step 2: Tes yang gagal** untuk monitor: `builds-watch` dipanggil setiap 5 menit di luar putaran biasa, tidak ditumpuk, dan jawaban yang lambat tidak menunda peringatan lain; engine 0.7 yang menjawab "operasi tidak dikenal" tidak menimbulkan peringatan; kegagalan GitHub menghasilkan satu notifikasi dengan judul, langkah, dan tautan panel; `count` yang naik dengan penyebab yang sama tidak mengirim lagi; pengamatan pertama menjadi patokan tanpa notifikasi; nilai penanda di bukti tidak ada di pesan.
- [x] **Step 3: Implementasi.** `checkDeploy` memakai `failure` jika dikirim engine, dan `lastDeploy` jika tidak. Rute `build` memakai jawaban bersama 10 detik seperti `githubProgress`.
- [x] **Step 4: Terminal.** Keluaran: judul, yang terjadi, langkah, bukti, tautan build. Aplikasi yang sehat: "Tidak ada masalah yang tercatat untuk <nama>." dengan kode 0. Karakter kendali dari log tidak sampai ke terminal.
- [x] **Step 5:** Seluruh tes engine dan panel, `tsc`, dan biome. Expected: 0 gagal.

---

### Task 6: Kartu di panel

**Files:** Create `panel/web/src/ui/explanation.tsx`, `panel/web/src/lib/failure-action.ts` dan tesnya. Modify `api.ts`, `pages/app/{Overview,Deployments,status}`, `pages/new-app/Progress.tsx`, `pages/guide/topics.tsx`, data contoh ui-check.

**Interfaces — Consumes:** Task 5. **Produces:**
- `<Explanation failure={…} app={…} served={boolean} compact?={boolean} />`
- `failureAction(action, app, { manager }): { label: string, to?: string, href?: string, note?: string } | null`
- `failureReport(failure, app): string`

- [x] **Step 1: Tes yang gagal** untuk `failureAction`: setiap `kind` memiliki tujuan yang benar-benar ada di router; `href` hanya berawalan `https://github.com/`; anggota tanpa hak mendapat `note` "Minta pengelola server …" dan bukan tombol.
- [x] **Step 2: Kartu** sesuai gambar di bagian 1 rancangan: judul, yang terjadi, **Yang perlu dilakukan**, paling banyak satu tombol utama, **Salin laporan** di dalam dialog yang menampilkan isinya, bukti dalam `<details>` tertutup, dan keadaan bagi pengunjung. Warna hanya pada tanda status.
- [x] **Step 3: Tempat.** Ringkasan aplikasi menampilkan satu kartu; tab Deployment menggabungkan riwayat dan kegagalan GitHub menurut waktu, dengan kartu lengkap hanya untuk yang terbaru dan yang lain dapat dibuka; Beranda menampilkan judul penyebab; langkah terakhir **Tambah aplikasi** menampilkan kartu yang sama. "Sedang dibangun di GitHub" tampil di Ringkasan dan tab Deployment beserta lamanya. Aplikasi yang belum terikat ke repositori mendapat satu baris penjelasan: tautan **Hubungkan GitHub** jika ruangnya belum terhubung, selain itu perintah `sudo shiplite github-link` untuk pengelola, seperti di `AppDetail.tsx`.
- [x] **Step 4: Penyegaran.** Sekali saat dibuka, setiap 60 detik, setiap 15 detik selama build berjalan, dan berhenti saat tab peramban tidak terlihat.
- [x] **Step 5: Panduan** "Jika ada masalah" tidak lagi meminta pembaca membuka tab Actions; README menyebut `explain`.
- [x] **Step 6: ui-check** pada 360, 800, dan 1280 px, terang dan gelap: penyebab dikenali, belum dikenali, bukti 20 baris dengan baris panjang, `count` 3, sedang dibangun, dan anggota tanpa hak. Expected: 0 masalah, dan gambarnya dilihat.

---

### Task 7: Uji nyata dan penutupan

**Files:** Modify `release/e2e/github.mjs`, `release/e2e-github.sh`, `.github/workflows/ci.yml` bila perlu.

- [x] **Step 1: GitHub tiruan** menyajikan daftar build, pekerjaan, dan log lewat pengalihan ke alamat bertanda tangan yang hanya berlaku satu kali.
- [x] **Step 2: E2E** di container: build yang gagal, secret yang kosong, kunci yang ditolak, variabel yang belum diisi, dan port yang salah masing-masing muncul di API panel dengan penyebab yang benar, paling lambat 6 menit atau setelah `app-build`; versi lama tetap menjawab; deployment berikutnya yang berhasil menghapus kartunya.
- [x] **Step 3: Rahasia:** nilai penanda di `.env`, sandi database, dan log build tidak ditemukan di `failures.json`, jurnal, jawaban API, pesan Telegram tiruan, atau `explain`.
- [x] **Step 4: Beban** di container dengan RAM 1 GB dan 20 aplikasi terdaftar: RAM diam dengan dan tanpa fitur ini sama dalam batas 2 MB; puncak dan lama `builds-watch` dicatat di rancangan.
- [x] **Step 5: Pemutakhiran** dari `v0.7.0-rc.4` dan kembali lagi: riwayat deployment utuh, dan versi lama mengabaikan `failures.json`.
- [x] **Step 6: Tinjauan** oleh dua peninjau baru: satu untuk keamanan (Task 1, 3, 4, 5), satu untuk ketepatan aturan dengan kegagalan yang dibuatnya sendiri, tidak diambil dari log contoh. Hasil peninjau kedua ditulis apa adanya di rancangan.
- [x] **Step 7:** Seluruh tes engine, panel, rilis, dan akar; `tsc`, biome, shellcheck, actionlint, gitleaks, `check-public`. Lalu satu commit di `main`, tanpa push.
