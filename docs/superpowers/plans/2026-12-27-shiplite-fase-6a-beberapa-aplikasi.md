# Shiplite 0.9.0: Satu repositori, beberapa aplikasi — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Repositori berisi frontend dan backend ditambahkan dari panel sebagai beberapa aplikasi, dengan satu pull request dan, jika diinginkan, satu domain.

**Architecture:** Setiap folder menjadi aplikasi Shiplite biasa yang mencatat repositori yang sama. Berkas deployment per aplikasi ada di `.shiplite/<nama>.json` dengan workflow sendiri; workflow bersama membuang isian khusus build sebelum mengirim. Domain bersama ditulis engine ke satu berkas Caddy per domain, disusun dari manifest aktif semua aplikasi di domain itu.

**Tech Stack:** Node 24 ESM + `node --test` (engine, tanpa dependensi npm), TypeScript + Hono + React 19 + vitest (panel), GitHub Actions, Caddy 2.

**Spec:** `docs/roadmap/2026-12-27-fase-6a-satu-repositori-beberapa-aplikasi.md` ("rancangan"). Rilis: `v0.9.0-rc.1`.

## Global Constraints

- Satu commit di `main` setelah semua task dan review selesai, lalu push. Tidak ada branch. Tag rilis dan server produksi hanya dengan izin pemilik.
- Repo publik: tanpa IP server, domain pribadi, atau nama aplikasi pribadi; `node release/check-public.mjs` mencetak `check-public: bersih`.
- Engine tanpa dependensi npm, `// @ts-check` + JSDoc. Panel tanpa dependensi baru.
- Kode, komentar, nama berkas, dan nama tes berbahasa Inggris. Teks untuk pengguna berbahasa Indonesia baku.
- Repositori satu aplikasi tidak berubah: berkas, nama secret, isi workflow, dan isi situs Caddy-nya sama persis. Tes yang ada lolos tanpa diedit, kecuali yang menguji penolakan yang sengaja dicabut (`monorepo`, satu repositori satu aplikasi) dan bentuk `appsByRepo`.
- `paths`: 1–10 awalan, masing-masing diawali `/`, tanpa `*`, tidak boleh `/`, hanya untuk aplikasi yang memiliki proses.
- Paling banyak enam folder diperiksa, paling dalam dua tingkat.
- Nama `build_env` yang tampak seperti rahasia ditolak, mis. yang memuat `SECRET`, `PASSWORD`, `TOKEN`, atau `PRIVATE`.
- Panel yang dikuasai tidak dapat menulis berkas aplikasi lain, mengambil awalan di domain ruang lain, atau menghapus secret yang masih dipakai.

## Review Focus

1. **Dua deployment bersamaan pada satu domain:** hasil akhirnya memuat keduanya, dan yang gagal tidak menghapus rute pasangannya. (Task 2)
2. **Aplikasi utama dihapus, atau dikembalikan ke versi dengan domain lain**, saat backend masih memakai domain itu: awalan backend tetap menjawab dan DNS-nya tidak dihapus. (Task 2, 3)
3. **Penyiapan aplikasi kedua saat pull request pertama masih terbuka:** berkas aplikasi pertama tidak hilang dari pull request. (Task 5)
4. **Menghapus satu dari dua aplikasi:** `DEPLOY_HOST` tetap ada, dan aplikasi yang tersisa masih dapat di-deploy. (Task 5)
5. **Folder yang namanya memuat spasi atau tanda kutip**, `package.json` rusak di satu folder, dan lebih dari enam folder: yang lain tetap diusulkan. (Task 6)

## Keputusan pelaksana (di luar rancangan, supaya bisa dibantah)

- Penyiapan tetap satu pekerjaan per aplikasi. Pekerjaan berikutnya menambah commit ke pull request yang sama, jadi hasilnya satu pull request dan kegagalan satu aplikasi dapat diulang sendiri.
- Panel memandu aplikasi satu per satu ("Aplikasi 1 dari 2") memakai langkah yang sudah ada, bukan satu formulir panjang.
- Satu aplikasi di subfolder memakai `deploy.json` di akar dengan `directory`; `.shiplite/` dipakai mulai dari dua aplikasi.
- Berkas domain bersama bernama `_shared-<16 heksadesimal dari sha256 domain>.caddy`, karena domain dapat lebih panjang dari batas nama berkas. Domain masuk ke berkas itu jika ada aplikasi dengan `paths` di sana.
- Berbagi domain memerlukan repositori yang sama atau izin root (`domain-share`), karena `paths` di `deploy.json` ditentukan oleh pemegang kunci
  deployment. Ditambahkan sesudah tinjauan keamanan.
- Pemulihan setelah deployment gagal menyusun ulang situs dari manifest aktif, bukan mengembalikan teks lama, karena pasangannya dapat berubah di antaranya.

## File Structure

| File | Tanggung jawab |
|---|---|
| `engine/lib/manifest.js` | `directory`, `build_env`, `paths`, aturan bentrok domain |
| `engine/lib/sites.js` (baru) | Menyusun dan menulis berkas Caddy aplikasi dan domain bersama |
| `engine/lib/render.js` | Teks blok Caddy, termasuk blok domain bersama |
| `engine/lib/{deploy,app-admin,space-freeze,dns,space-admin}.js` | Memakai `sites.js`; DNS memperhitungkan pasangan |
| `engine/lib/repo-files.js` (baru) | Nama berkas, workflow, dan secret milik satu aplikasi |
| `engine/lib/{registry,github-setup,build-watch,jobs}.js` | Beberapa aplikasi per repositori |
| `engine/lib/detect-apps.js` (baru) | Folder aplikasi, peran, usulan awalan, workspace |
| `.github/workflows/deploy.yml`, `engine/templates/caller-workflow-app.yml` (baru) | Build per aplikasi |
| `panel/src/agent.ts`, `panel/src/http/{apps,github}.ts` | Skema dan rute |
| `panel/web/src/pages/new-app/{FoundStep,AddressStep}.tsx`, `group.ts` (baru) | Pilihan aplikasi, alamat, dan urutannya |
| `panel/web/src/pages/{NewApp,Apps}.tsx`, `pages/guide/topics.tsx` | Alur, pengelompokan, panduan |
| `release/e2e/repos/monorepo-*` (baru), `release/e2e-github.sh`, `release/e2e-upgrade.sh` | Uji ujung ke ujung |

---

### Task 1: Isian baru di manifest

**Files:** Modify `engine/lib/manifest.js`, `engine/test/manifest.test.js`.

**Interfaces — Produces:**
- `Manifest` mendapat `directory: string | null`, `build_env: Record<string, string>`; `ServiceManifest` mendapat `paths: string[]` (kosong = seluruh domain)
- `covers(prefix: string, path: string): boolean`: `/api` mencakup `/api` dan `/api/x`, tidak `/apix`; tanpa membedakan huruf besar, seperti Caddy
- `conflicts(manifest, others)`: domain yang sama hanya bentrok jika keduanya tanpa `paths`, atau ada awalan yang saling mencakup

- [x] **Step 1: Tes yang gagal** untuk isian: `directory: "apps/web"` diterima; `"/x"`, `"../x"`, `"a b"`, `""`, `"."` ditolak. `build_env: { NEXT_PUBLIC_A: "x" }` diterima; nama tidak sah, `API_SECRET`, `next_private_x`, nilai bukan teks, nilai dengan baris baru, nilai di atas 1.000 karakter, dan lebih dari 50 nama ditolak. `paths: ["/api/"]` menjadi `["/api"]`; `[]`, `["/"]`, `["api"]`, `["/a*"]`, `["/a/../b"]`, 11 awalan, `["/api", "/api/v2"]`, `paths` pada `static`, `paths` tanpa domain, dan `paths` bersama `redirect_www: true` ditolak.
- [x] **Step 2: Tes yang gagal** untuk `conflicts`: utama + `/api` tidak bentrok; dua utama bentrok dengan pesan yang ada sekarang; `/api` dengan `/api/v2` dan `/API` bentrok dengan pesan `alamat <domain>/api sudah dipakai app "<nama>"`; port yang sama tetap bentrok.
- [x] **Step 3: Implementasi**, lalu `node --test test/manifest.test.js`. Expected: semua lolos.

### Task 2: Domain bersama di Caddy

**Files:** Create `engine/lib/sites.js`, `engine/test/sites.test.js`. Modify `engine/lib/{render,deploy,app-admin,space-freeze}.js`, `engine/test/{render,deploy,caddy-validate,space-freeze}.test.js`.

**Interfaces — Consumes:** `covers`, `Manifest.paths`. **Produces:**
- `renderSharedSite(domain: string, members: { manifest: Manifest, currentDir: string }[]): string`
- `sharedSiteFile(paths: PlatformPaths, domain: string): string`
- `syncSites(ctx: { paths, sys }, name: string, mode: "live" | "frozen" | "removed", keep?: string | null): void`: menulis situs aplikasi, situs pasangannya, dan berkas domain bersama yang tersentuh; memeriksa sekali; memasang kembali semua isi lama jika ditolak; lalu memuat ulang Caddy. `keep` = isi situs lama untuk aplikasi yang manifestnya tidak terbaca

- [x] **Step 1: Tes yang gagal** untuk `renderSharedSite`: urutan `handle` backend sebelum aplikasi utama; `path /api /api/*`; tanpa aplikasi utama berakhir dengan `respond 404`; aplikasi utama statis membawa `not_found` dan `redirects`; `www` dengan `redirect_www` menjadi pengalihan seluruh domain.
- [x] **Step 2: Tes yang gagal** untuk `syncSites`: backend yang bergabung memindahkan domain dari situs utama ke berkas bersama; domain lain milik aplikasi utama tetap di situsnya; backend dihapus mengembalikan teks situs utama persis seperti semula dan menghapus berkas bersama; Caddy menolak → semua berkas kembali, juga berkas bersama milik versi sebelumnya; domain yang ditinggalkan versi baru ikut dibersihkan; aplikasi tanpa pasangan menghasilkan teks yang sama dengan sebelum fase ini.
- [x] **Step 3: Tes yang gagal** untuk dua `syncSites` bersamaan pada domain yang sama: keduanya ada di hasil akhir (kunci `sites.lock`).
- [x] **Step 4: Implementasi**, lalu ganti `applyCaddy` di `activate`, langkah `caddy` di `restore`, `putSite` di `space-freeze.js`, dan penghapusan situs di `app-admin.js`. `rollback` menolak bentrok domain di dalam ruang dengan pesan `conflicts`.
- [x] **Step 5: Caddy sungguhan** di `caddy-validate.test.js` (dilewati tanpa program `caddy`, seperti tes yang ada): keluaran dengan aplikasi utama Node, statis, dan tanpa aplikasi utama lolos `caddy validate`.
- [x] **Step 6:** `node --test test/{sites,render,deploy,caddy-validate,space-freeze,app-admin}.test.js`. Expected: semua lolos.

### Task 3: DNS, pindah ruang, dan penjelasan

**Files:** Modify `engine/lib/{dns,space-admin,dns-admin}.js` dan tesnya.

- [x] **Step 1: Tes yang gagal:** menghapus atau men-deploy ulang satu aplikasi tidak menghapus catatan DNS domain yang masih dipakai pasangannya; menghapus yang terakhir menghapusnya; pindah ruang untuk aplikasi yang berbagi domain ditolak dengan pesan yang menyebut domain itu harus dipisah dahulu; `dns-status` menampilkan domain bersama sekali untuk setiap aplikasi tanpa meminta catatan ganda.
- [x] **Step 2: Implementasi**, lalu `node --test test/{dns,dns-admin,dns-modes,space-admin,space-domains}.test.js`. Expected: semua lolos.

### Task 4: Workflow per aplikasi

**Files:** Modify `.github/workflows/deploy.yml`, `engine/lib/app-admin.js`, `engine/test/workflow.test.js`. Create `engine/lib/repo-files.js`, `engine/templates/caller-workflow-app.yml`, `engine/test/repo-files.test.js`.

**Interfaces — Produces:**
- `repoFiles(name: string, separate: boolean): { manifest: string, workflow: string, workflowName: string, keySecret: string }`: `false` → `deploy.json`, `.github/workflows/deploy.yml`, `deploy.yml`, `DEPLOY_SSH_KEY`; `true` → `.shiplite/<nama>.json`, `.github/workflows/deploy-<nama>.yml`, `deploy-<nama>.yml`, `DEPLOY_SSH_KEY_<NAMA>`
- `appWorkflow(branch: string, name: string, folders: string[]): string`: `folders` kosong = tanpa `paths`
- Workflow bersama menerima `inputs.app` (teks, bawaan kosong)

- [x] **Step 1: Tes yang gagal** untuk `repoFiles` dan `appWorkflow`: branch dengan `'` dan `[`; folder dengan karakter pola di-escape; `toko-web` → `DEPLOY_SSH_KEY_TOKO_WEB`; hasilnya YAML yang sah.
- [x] **Step 2: Tes yang gagal** di `workflow.test.js`, yang menjalankan langkah `run` sungguhan: dengan `app`, berkas dibaca dari `.shiplite/<app>.json` dan nama yang tidak cocok ditolak; `directory` memindahkan build, pencarian berkas kunci, dan paket ke folder itu; `build_env` sampai ke build dan tidak menimpa `PATH` atau `GITHUB_*`; `deploy.json` di dalam paket tidak memuat `directory` dan `build_env`; tanpa `app` hasilnya sama dengan sekarang; `app` berisi `../x` ditolak.
- [x] **Step 3: Implementasi.** Antrean: `shiplite-deploy-${{ github.repository }}-${{ inputs.app }}`. Lalu `node --test test/{workflow,repo-files}.test.js` dan `actionlint`. Expected: semua lolos tanpa catatan.

### Task 5: Beberapa aplikasi per repositori

**Files:** Modify `engine/lib/{registry,app-admin,github-setup,github-admin,build-watch,jobs,agent-admin,cli}.js` dan tesnya.

**Interfaces — Consumes:** `repoFiles`, `appWorkflow`. **Produces:**
- `AppRepo` mendapat `separate: boolean` (tidak ada di `app.json` = `false`)
- `appsByRepo(paths): Map<number, string[]>`
- `app-register` menerima `repo: { id, separate }`; `github-repos` mengembalikan `apps: string[]`

- [x] **Step 1: Tes yang gagal** untuk pendaftaran: dua aplikasi `separate` di satu ruang diterima; ruang lain ditolak tanpa menyebut nama; aplikasi kedua yang tidak `separate` ditolak; yang lama tetap `deploy.json`.
- [x] **Step 2: Tes yang gagal** untuk penyiapan: aplikasi kedua menambah commit ke pull request yang terbuka, dan ketiga berkas yang sudah ada di sana tetap ada; branch dengan commit dari aplikasi pasangan dikenal sebagai milik Shiplite; `deploy.json` milik pengguna di akar tidak disentuh; berkas untuk nama yang tidak terdaftar di repositori itu tidak pernah ditulis; workflow `separate` dengan `paths` lolos `checkBuildWaits`, dan yang juga berjalan pada `pull_request` ditolak.
- [x] **Step 3: Tes yang gagal** untuk secret: `DEPLOY_HOST` yang disimpan pasangannya dianggap milik Shiplite; menghapus satu aplikasi hanya menghapus kuncinya; menghapus yang terakhir menghapus semuanya; mengganti kunci satu aplikasi tidak menyentuh kunci pasangannya.
- [x] **Step 4: Tes yang gagal** untuk `repoProgress` dan `build-watch`: build dibaca dari workflow aplikasinya sendiri; kegagalan satu aplikasi tidak tercatat pada pasangannya.
- [x] **Step 5: Implementasi**, lalu `node --test test/{github-setup,build-watch,app-admin,agent-admin,jobs,cli,space-scope}.test.js`. Expected: semua lolos.

### Task 6: Menemukan aplikasi

**Files:** Create `engine/lib/detect-apps.js`, `engine/test/detect-monorepo.test.js`. Modify `engine/lib/{detect,github-setup}.js`.

**Interfaces — Produces:**
- `appFolders(tree: RepoFile[]): { folders: string[], more: string[] }`: paling banyak enam, urut dari yang terdekat ke akar lalu abjad
- `inTree(tree: RepoFile[], folder: string): RepoFile[]`: awalan dibuang
- `foundApps(input: { root: RepoInput, folders: { folder: string, input: RepoInput }[] }): FoundApp[]`, dengan `FoundApp = Detection & { directory: string, name: string, role: "frontend" | "backend" | "library", paths: string[] }`
- `github-inspect` mendapat `apps: FoundApp[]`, `more: string[]`, dan `servedBy: string | null` (folder frontend statis di dalam aplikasi akar, pola C)

- [x] **Step 1: Tes yang gagal** untuk keempat pola, dengan pohon berkas buatan: Next.js + PHP dengan Composer (`/api`, `/uploads`), Next.js dengan `rewrites` + Laravel (`/api`, `/storage`), FastAPI di akar + Vite di `web`, dan dua Node dalam workspace.
- [x] **Step 2: Tes yang gagal** untuk masukan aneh sesuai Review Focus 5, `packages/ui` tanpa `start` menjadi `library`, dan `src/app/api` di frontend menghasilkan peringatan `path-hides-page`.
- [x] **Step 3: Tes yang gagal** untuk workspace npm dan pnpm: `build`, `package`, dan `start` berlaku dari akar repositori, juga untuk Next.js dengan keluaran standalone; Laravel di dalam repositori workspace tetap memakai `directory`.
- [x] **Step 4: Implementasi**, lalu `node --test test/detect*.test.js`. Expected: semua lolos.
- [x] **Step 5: Tiga repositori nyata di laptop** (hanya dibaca, namanya tidak ditulis di repo): keenam aplikasi diusulkan.

### Task 7: Panel

**Files:** seperti di File Structure, beserta tesnya.

**Interfaces — Consumes:** bentuk `github-inspect`, `github-repos`, dan `app-register` dari Task 5 dan 6. **Produces:** `AppInfo` mendapat `repo` dan `paths`; `group.ts`: `startGroup`, `readGroup`, `nextInGroup`, `endGroup` di `sessionStorage` milik akun yang masuk.

- [x] **Step 1: Skema dan rute**, dengan tes lebih dahulu; bidang baru wajib sah dan jawaban engine 0.8 (tanpa `apps`) tetap diterima.
- [x] **Step 2: Langkah "Aplikasi yang ditemukan" dan "Alamat"**: daftar dengan logo, folder, dan alasan; pustaka tidak dicentang; satu domain (bawaan) atau domain sendiri-sendiri; awalan dapat diubah dan diperiksa dengan aturan yang sama seperti engine; jumlah batas RAM terhadap RAM server; pertanyaan pola C.
- [x] **Step 3: Urutan aplikasi**: "Aplikasi 1 dari 2", formulir terisi dari usulan, tombol setelah penyiapan membuka aplikasi berikutnya, dan ajakan menggabungkan pull request baru muncul setelah yang terakhir. Menutup peramban di tengah jalan tidak menghilangkan aplikasi yang sudah terdaftar.
- [x] **Step 4: Formulir:** `directory`, `build_env`, dan `paths` di pengaturan lanjutan; tawaran `http://127.0.0.1:<port>` untuk variabel seperti `API_URL`.
- [x] **Step 5: Halaman Aplikasi** dikelompokkan menurut repositori; alamat backend `domain/api`; tautan ke pasangan di halaman aplikasi; penghapusan menyebut akibatnya bagi pasangan. **Panduan** mendapat bagian baru, termasuk contoh CORS.
- [x] **Step 6:** `npm run lint`, `typecheck`, `test`, dan `build` dijalankan bersamaan. Expected: semua lolos. Lalu halaman baru dilihat di 360, 800, dan 1280 px, terang dan gelap.

### Task 8: Uji ujung ke ujung dan tinjauan

- [x] **Step 1: Empat repositori contoh** di `release/e2e/repos/`, satu untuk setiap pola, dan langkah baru di `e2e-github.sh`: satu penggabungan menghidupkan kedua aplikasi; mengubah frontend tidak men-deploy backend; tiga push beruntun ke tiga aplikasi tidak membatalkan satu pun; masuk dengan cookie dan CSRF di Laravel; pengembalian versi, penghapusan, dan pembekuan; RAM diam Next.js + Laravel dicatat.
- [x] **Step 2: `e2e-upgrade.sh`** dari `v0.8.0-rc.2`: naik, buat domain bersama, kembali ke 0.8 (aplikasi tetap menjawab), naik lagi, lalu deploy berhasil.
- [x] **Step 3: README, catatan rilis, dan versi `0.9.0-rc.1`**, termasuk batas jalan kembali.
- [x] **Step 4: Review menyeluruh** oleh peninjau baru dan tinjauan keamanan; temuan penting diperbaiki dengan tes lebih dahulu.
- [ ] **Step 5:** Semua pemeriksaan CI secara lokal, satu commit di `main`, push, lalu CI di GitHub hijau.
