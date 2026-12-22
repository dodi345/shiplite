# Shiplite Fase 2b: Hubungkan GitHub — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pengguna baru dengan akunnya sendiri memilih repositori di panel, memeriksa tebakan, menggabungkan satu pull request, dan aplikasinya hidup, dengan atau tanpa Cloudflare.

**Architecture:** Engine memegang kunci GitHub App dan berbicara dengan GitHub lewat operasi sempit di socket admin; pengisian secret dan pull request berjalan sebagai pekerjaan. Penebak framework adalah fungsi murni di engine. Mode DNS per domain disimpan di berkas baru. Panel hanya mengirim pilihan pengguna dan menampilkan hasil.

**Tech Stack:** Node 24 ESM + `node --test` (engine, tanpa dependensi npm), TypeScript + Hono + React 19 + react-router 8 + vitest + biome (panel), CSS biasa, bash, systemd, Caddy 2.

**Spec:** `docs/roadmap/2026-12-22-fase-2b-hubungkan-github.md` ("rancangan"; nomor bagian di bawah merujuk ke sana). Rilis ini `v0.5.0`; Java/Kotlin dan .NET (`v0.5.1`) mendapat rencana sendiri.

## Global Constraints

- Satu commit di `main` setelah semua task dan review selesai. Task tidak membuat commit, branch, atau push. Push, tag, dan server produksi hanya dengan izin pemilik.
- Repo publik: tidak ada IP server atau domain pribadi. Test memakai IP RFC 5737 dan `*.example.com`; `node release/check-public.mjs` harus mencetak `check-public: bersih`.
- Engine tanpa dependensi npm, `// @ts-check` + JSDoc. Pustaka yang disalin hanya di `engine/vendor/`, dengan versi, sha256, dan lisensi. Panel: tidak ada dependensi runtime baru. CSP umum tidak dilonggarkan.
- `engine/test/{cli,dns,backup,runtime-install}.test.js` lolos **tanpa mengedit tes yang ada**. Aplikasi yang sudah ada tidak berubah perilaku saat server diperbarui.
- Kunci App, token GitHub, `code`, `state`, dan kunci SSH tidak pernah masuk journald, argumen proses, `job.json`, log pekerjaan, audit, pesan error, atau (selain jalur salin manual) jawaban ke panel.
- Semua permintaan ke GitHub: batas 15 detik, hanya ke `https://api.github.com`, tanpa mengikuti pengalihan ke host lain. Panjang token tidak pernah diasumsikan.
- Penamaan di kode (variabel, komentar, nama berkas, nama tes, rute dan perintah baru): bahasa Inggris. Teks untuk pengguna tetap Indonesia baku.
- Teks panel: Indonesia baku. Gaya netral shadcn; warna hanya dari logo dan status.
- RAM terpakai saat diam < 100 MB; tidak ada layanan baru yang hidup terus.
- Perintah npm hanya skrip di dalam `panel/`, tidak pernah `npx` dari akar repo. Installer, bootstrap, dan e2e tidak pernah dijalankan di laptop, hanya di container.

## Review Focus

1. **Repositori kosong, diarsipkan, diganti nama, atau izinnya dicabut** antara pemilihan dan pembuatan pull request: pesan yang menyebut sebabnya, tidak ada kunci deployment yang tertinggal. (Task 6)
2. **`github-setup` terputus di setiap titik lalu diulang:** tepat satu pull request, secret terbaru cocok dengan kunci di server, dan kunci lama tidak dicabut sebelum secret baru tersimpan. (Task 6)
3. **Isi repositori yang aneh** (`package.json` rusak atau 10 MB, nama berkas berkarakter kontrol, `.env.example` berisi nilai sungguhan): tidak ada galat, dan nilai contohnya tidak pernah ditampilkan. (Task 4)
4. **Domain manual yang kemudian zonanya ditambahkan ke Cloudflare:** tetap manual sampai pengguna mengubahnya, dan record lamanya tidak dihapus. (Task 2)
5. **Tab ditutup, panel di-restart, atau alamat tunnel berubah** saat menunggu pemasangan App atau deployment pertama: halaman yang dibuka lagi melanjutkan dari keadaan sebenarnya. (Task 9, 11)

## Keputusan pelaksana (di luar rancangan, supaya bisa dibantah)

- Ikatan aplikasi dan repositori memakai **id** repositori, bukan namanya, supaya ganti nama tidak memutusnya.
- Repositori tanpa commit ditolak dengan "Push kode aplikasi dahulu".
- Jika `deploy.json` dan workflow sudah ada, tidak ada pull request. Hanya secret yang diisi, dan panel meminta pengguna menjalankan ulang workflow atau melakukan push.
- Aplikasi lama yang secret-nya diisi manual dihubungkan lewat terminal: `sudo shiplite github-link <aplikasi> <pemilik/repo>`.
- Cloudflare Access tetap diatur di Pengaturan › Akses panel, karena terikat pada pintu panel. Sambungan hanya menampilkan statusnya dan menautkan ke sana. Zona waktu dan jam ringkasan juga tetap di Pengaturan.
- Enkripsi secret diuji di CI dengan vektor yang dibuat `libsodium-wrappers`, bukan dengan memasang pustaka itu di CI,
  supaya engine tetap diuji tanpa npm. Uji 300 pesan acak dan uji di GitHub sungguhan sudah lolos.
- Memutus Cloudflare mengubah domain otomatis menjadi manual. Ini tindakan pengguna, dan tanpa itu domain tersebut akan
  kembali diatur diam-diam saat token lain dipasang.
- Tag `v0` pertama kali dibuat bersama `v0.5.0-rc.1`, karena server rc sudah menulis `@v0` ke repositori pengguna. Sesudah itu hanya rilis penuh yang memindahkannya.

## File Structure

| File | Tanggung jawab |
|---|---|
| `engine/lib/dns-modes.js` (baru) | Baca dan tulis `/etc/shiplite/dns-modes.json`; pemeriksaan catatan domain manual |
| `engine/lib/detect.js` (baru) | Daftar berkas + isi → usulan (murni, tanpa jaringan) |
| `engine/vendor/{tweetnacl,noble-hashes}/` (baru), `engine/lib/sealed-box.js` (baru) | Enkripsi secret GitHub |
| `engine/lib/github.js` (baru) | Klien API GitHub: JWT, token pemasangan, permintaan, terjemahan galat |
| `engine/lib/github-admin.js` (baru) | Sambungan, daftar repositori, periksa, siapkan, status workflow |
| `engine/lib/{agent-admin,jobs,app-admin,keys,registry,render,workers,manifest,dns,dns-admin,system,cli,doctor}.js` | Operasi, pekerjaan, dan integrasi |
| `panel/src/http/{github,connections}.ts` (baru) | Rute panel, halaman formulir GitHub |
| `panel/web/src/pages/{Connections,GithubReturn}.tsx`, `pages/connections/*` (baru) | Sambungan |
| `panel/web/src/pages/new-app/*` | Alur baru Tambah aplikasi |
| `panel/web/src/ui/logos.ts`, `panel/web/public/logos.txt` | Logo framework |
| `.github/workflows/{deploy,ci,release}.yml`, `release/e2e-github.sh`, `release/e2e/github.mjs` (baru) | Build Rust, Bun, pnpm; GitHub tiruan; tag `v0` |

**Urutan dan jalur:** engine Task 1 → 7, panel Task 8 → 12 sesudah Task 5 menetapkan bentuk jawaban. Task 12 boleh kapan saja. Task 13 dan 14 terakhir.

---

### Task 1: `PORT` otomatis

**Files:** Modify `engine/lib/{render,workers,deploy}.js`, `engine/README.md`. Test: `render.test.js`, `deploy.test.js`, `exec-sandbox.test.js`.

**Interfaces — Produces:** drop-in `app@<nama>` memuat `Environment=PORT=<port>`; `appCommandArgs` memuat `--setenv=PORT=<port>`. `envLines` dipakai bersama worker, jadi `PORT` ditambahkan di luar fungsi itu.

- [ ] **Step 1: Tes yang gagal**
```js
it("drop-in app setiap tipe service memuat PORT dari manifest; drop-in worker tidak")
it("release dan exec mendapat PORT; perintah worker tidak")
it("PORT di shared/.env menang atas PORT dari manifest")        // EnvironmentFile sesudah Environment
it("NODE_ENV=production tetap ada untuk semua tipe")
it("cek sehat gagal dan PORT di shared/.env kosong atau berbeda dari deploy.json: pesannya menyebut PORT itu")
```
- [ ] **Step 2:** Jalankan `npm test` di `engine/`; lima tes baru gagal.
- [ ] **Step 3:** Implementasi, lalu semua tes lolos. Nilai `PORT` di `.env` tidak ditolak atau diubah, supaya aplikasi lama yang mengabaikannya tetap dapat di-deploy.
- [ ] **Step 4:** Di container systemd: aplikasi yang hanya membaca `process.env.PORT` sehat tanpa `.env`; aplikasi 0.4 yang sedang berjalan tidak di-restart oleh pembaruan.

---

### Task 2: Mode DNS per domain

**Files:** Create `engine/lib/dns-modes.js`, `engine/test/dns-modes.test.js`. Modify `engine/lib/{dns,dns-admin,deploy,panel,system,cli,doctor}.js`.

**Interfaces — Produces:**
```js
// dns-modes.js — berkas {"<domain>": "auto" | "manual"}, root 600, tulis lewat berkas sementara
/** @typedef {"auto" | "manual"} DnsMode */
/** @returns {Record<string, DnsMode>} berkas rusak = DeployError yang menyebut path-nya */
export function readDnsModes(paths)
export function setDnsMode(ctx, domain, mode)            // domain diperiksa dengan aturan manifest
/** @returns {Promise<{ state: "ok"|"missing"|"elsewhere"|"ipv6"|"unknown", a: string[], aaaa: string[], expected: string }>} */
export async function checkManualDomain(ctx, domain)     // resolver publik Cloudflare dan Google, batas 5 detik
// system.js
paths.dnsModes = "/etc/shiplite/dns-modes.json"
```
CLI: `sudo shiplite dns-manual <domain>`, `sudo shiplite dns-auto <domain>`.

- [ ] **Step 1: Tes yang gagal**
```js
it("semua domain app manual: tidak ada satu pun panggilan Cloudflare saat deploy, dns-sync, dan prune")
it("domain campuran: yang otomatis diatur, yang manual tidak dibaca, dibuat, atau dihapus")
it("domain menjadi manual: record lamanya tidak dihapus oleh prune")
it("domain tanpa mode di luar zona ditolak seperti sekarang; pesannya menyebut dns-manual <domain>")
it("domain manual tetap manual setelah token dan zonanya ditambahkan")
it("dns-setup tidak menyentuh dns-modes.json; dns.json tetap hanya token dan IP")
it("dns-origin dan dns-status melewati domain manual; dns-status menandainya 'manual'")
it("domain panel manual tidak memanggil Cloudflare")
it("checkManualDomain: benar, belum ada, ke tempat lain, AAAA salah, resolver diam")
```
- [ ] **Step 2:** Implementasi. Penyaringan ada di `ensureAppDns` dan `pruneAppDns`, bukan di pemanggilnya, supaya tidak ada jalur yang terlewat.
- [ ] **Step 3:** `npm test` lolos, dan `git diff engine/test/dns.test.js` kosong.

---

### Task 3: Rust, Bun, pnpm, dan bahasa aplikasi

**Files:** Modify `engine/lib/{manifest,registry,app-admin}.js`, `.github/workflows/deploy.yml`, `engine/templates/`, `engine/README.md`. Test: `manifest.test.js`, `workflow.test.js`, `app-admin.test.js`.

**Interfaces — Produces:**
```js
// manifest.js, hanya type "binary": rust ^1\.\d{1,3}(\.\d+)?$, bun ^1\.\d{1,3}(\.\d+)?$; paling banyak satu dari go, rust, bun
// registry.js — tambahan di app.json, semuanya opsional
/** @typedef {{ language: Language | null, framework: Framework | null, repo: { id: number, fullName: string } | null }} AppOrigin */
/** @typedef {"node"|"php"|"python"|"go"|"rust"|"bun"|"static"|"other"} Language */
/** @typedef {"next"|"astro"|"nuxt"|"svelte"|"vite"|"react"|"vue"|"express"|"fastify"|"hono"|"nestjs"|"laravel"|"django"|"flask"|"fastapi"|"elysia"} Framework */
export function readAppOrigin(paths, name)               // app lama: language dari manifest (binary + go → "go", selain itu "other")
export function writeAppOrigin(paths, name, patch)
```

- [ ] **Step 1: Tes yang gagal**
```js
it("binary menerima rust atau bun; dua sekaligus ditolak; type lain menolak keduanya")
it("app.json lama tanpa bidang baru tetap terbaca")
// workflow.test.js: jalankan langkah baca manifest dengan deploy.json contoh
it("deploy.yml menyiapkan Rust, Bun, atau pnpm hanya jika diperlukan; action pihak ketiga dikunci ke sha")
it("templat pemanggil: @v0, branch dari {branch}, dan meneruskan DEPLOY_PORT")
```
- [ ] **Step 2:** Implementasi. pnpm disiapkan jika `pnpm-lock.yaml` ada, Bun jika `bun.lock` ada atau `bun` diisi. Templat `deploy.rust.json` dan `deploy.bun.json` ditambahkan. Build Bun memakai `--target=bun-linux-x64-baseline`, karena VPS murah belum tentu memiliki AVX2.
- [ ] **Step 3:** Semua tes dan `actionlint` lolos. Repositori yang masih memakai `@main` tetap berjalan: `deploy.json` lama menghasilkan langkah yang sama.

---

### Task 4: Penebak framework

**Files:** Create `engine/lib/detect.js`, `engine/test/detect.test.js`.

**Interfaces — Produces:**
```js
/** @typedef {{ path: string, size: number }} RepoFile */
/** Berkas yang perlu dibaca, paling banyak 20, masing-masing ≤ 256 KB. @param {RepoFile[]} tree @returns {string[]} */
export function filesToRead(tree)
/**
 * @param {{ tree: RepoFile[], files: Record<string, string>, catalog: Catalog }} input
 * @returns {{ language: Language, framework: Framework | null, reason: string, manifest: object,
 *   warnings: { code: string, text: string }[], envNames: { name: string, buildTime: boolean }[],
 *   existing: { deployJson: object | null, deployJsonProblems: string[], workflow: boolean } }}
 */
export function detect(input)
```
`manifest` adalah `deploy.json` tanpa `name`, `domains`, dan `port`; `{port}` di `start` diganti saat port sudah dipesan.

- [ ] **Step 1: Tes yang gagal**, satu contoh untuk setiap baris tabel rancangan bagian 4 yang masuk `v0.5.0`, dan:
```js
it("Next.js tanpa output standalone: peringatan yang menyebut next.config; build menyalin public dan .next/static")
it("Astro: statis; dengan @astrojs/node: Node")
it("skrip start 'node server.js' dipakai; 'nest start' tidak, start diminta")
it("pengelola paket mengikuti berkas kunci; tanpa berkas kunci: npm install dan peringatan")
it("versi bahasa di luar katalog server: versi terdekat yang didukung, dengan peringatan")
it("cek sehat '/' jika framework tidak punya alamat khusus")
it(".env.example: hanya nama; VITE_, NEXT_PUBLIC_, PUBLIC_ bertanda buildTime; nilai tidak ada di hasil")
it("deploy.json yang ada menang atas tebakan; yang rusak dilaporkan, bukan melempar")
it("package.json rusak, repositori kosong, 100.000 berkas, nama berkarakter kontrol: hasil 'other', tanpa galat, < 200 ms")
it("aplikasi hanya di subfolder: peringatan monorepo belum didukung")
it("Bun: peringatan ukuran (sekitar 150 MB per rilis, tiga rilis disimpan) dan anjuran hostname 127.0.0.1")
it("usulan batas RAM mengikuti bahasanya; situs statis tidak punya batas")
it("setiap usulan lolos parseManifest setelah name, domains, dan port diisi")
```
- [ ] **Step 2:** Implementasi. Tidak ada `eval`, `import`, atau proses; TOML dan YAML dibaca seperlunya dengan pola baris.
- [ ] **Step 3:** Tes lolos.

---

### Task 5: Sambungan GitHub

**Files:** Create `engine/vendor/`, `engine/lib/{sealed-box,github,github-admin}.js`, `engine/test/{sealed-box,github}.test.js`, `engine/test/fixtures/github.js` (GitHub tiruan). Modify `engine/lib/{agent-admin,system,doctor}.js`, `release/check-package.sh`.

**Interfaces — Produces:**
```js
// sealed-box.js
export function sealSecret(value /* string */, publicKeyBase64)  // → base64
// github.js — GithubError.code: "unauthorized"|"forbidden"|"not_found"|"rate_limited"|"network"|"suspended"|"other"
export function createGithub({ fetch, now, apiUrl })             // { app(pem, id), installation(token) }
// github-admin.js
export function startGithub(ctx, { owner, returnUrl })           // → { action, manifest, state, expiresAt }
export async function finishGithub(ctx, { code, state })         // → GithubStatus
export async function githubStatus(ctx)                          // → GithubStatus
export async function listRepos(ctx)                             // → { id, fullName, private, pushedAt, app: string | null }[]
export function disconnectGithub(ctx)                            // → { settingsUrl }
/** @typedef {{ state: "none"|"not-installed"|"ok"|"broken", app: { name, url, owner } | null, repos: number, problem: string | null }} GithubStatus */
paths.githubConfig = "/etc/shiplite/github.json"; paths.githubPending = "/var/lib/shiplite/github-pending.json"
```
Operasi: `github-start`, `github-finish`, `github-status`, `github-repos`, `github-disconnect`.

- [ ] **Step 1: Tes yang gagal**
```js
it("sealSecret cocok dengan vektor yang dibuat libsodium-wrappers, termasuk teks kosong, multibaris, dan UTF-8")
it("berkas di engine/vendor cocok dengan sha256 yang tercatat")
it("state: hanya hash yang disimpan; salah, kedaluwarsa satu jam, dan pemakaian kedua ditolak")
it("dua github-start: hanya state terakhir yang berlaku")
it("returnUrl hanya https, atau http://localhost dan http://127.0.0.1")
it("manifest: tidak publik, tanpa hook_attributes, izin persis enam; nama ≤ 34 huruf")
it("github.json root 600 dan ditulis utuh; kegagalan di tengah tidak merusak sambungan lama")
it("token diminta untuk satu repositori dan hanya izin yang dipakai operasi itu")
it("App dihapus di GitHub, ditangguhkan, atau belum dipasang: status dan pesan yang tepat")
it("lebih dari 100 repositori: semua halaman dibaca, paling banyak 1.000")
it("kunci App, token, code, dan state tidak ada di log, jawaban, atau pesan error; maskSecrets mengenal code dan state")
it("socket lama menolak semua operasi github-*")
```
- [ ] **Step 2:** Salin `tweetnacl` 1.0.3 dan bagian BLAKE2b `@noble/hashes` 2.5.1 beserta lisensinya; catat sha256 di `engine/vendor/README.md`. Vektor uji dibuat sekali di luar repo dan disimpan sebagai data.
- [ ] **Step 3:** Implementasi, lalu semua tes dan `check-package.sh` lolos.

---

### Task 6: Periksa, siapkan, dan ikuti repositori

**Files:** Modify `engine/lib/{github-admin,jobs,agent-admin,app-admin,keys,registry}.js`. Test: `engine/test/{github-setup,app-admin,jobs,agent-admin}.test.js`.

**Interfaces — Produces:**
```js
export async function inspectRepo(ctx, repoId)                   // → hasil detect + { repo, branch, commit }
/** Pekerjaan "github-setup", batas 300 detik. args: { repo: number, manifest: object } */
export async function setupRepo(work, app, args)
/** @returns {Promise<{ pull: { url, state: "open"|"merged"|"closed" } | null,
 *   run: { url, status: "queued"|"running"|"ok"|"failed", step: string | null, commit: string } | null }>} */
export async function repoProgress(ctx, app)
// app-admin.js: registerApp(ctx, name, { port, key: false, origin }) memesan nama dan port tanpa membuat kunci
// keys.js: addAppKey(ctx, name, publicKey) menambah tanpa mencabut; keepOnlyAppKey(ctx, name, publicKey)
```
Operasi: `github-inspect {repo}`, `github-runs {name}`; `job-start github-setup`; `app-register` menerima `key` dan `origin`. CLI: `github-link <aplikasi> <pemilik/repo>`.

Urutan `setupRepo`: periksa izin dan ikatan → `checkManifest` → buat kunci, `addAppKey` → kirim `DEPLOY_SSH_KEY`, `DEPLOY_HOST`, `DEPLOY_HOST_KEY`, `DEPLOY_PORT` (hanya selain 22) → `keepOnlyAppKey` → satu commit berisi berkas yang belum ada → branch `shiplite/setup` → pull request → catat sha commit di `app.json`.

- [ ] **Step 1: Tes yang gagal** (GitHub tiruan)
```js
it("jalur lengkap: empat secret, satu commit dua berkas, satu pull request; kunci di secret = kunci di authorized_keys")
it("diputus sesudah setiap panggilan ke GitHub, lalu diulang: satu pull request dan kunci yang cocok; kunci lama berlaku sampai secret baru tersimpan")
it("repositori kosong, diarsipkan, atau tanpa izin: gagal sebelum authorized_keys berubah")
it("DEPLOY_SSH_KEY sudah ada tanpa ikatan ke app ini: ditolak dengan perintah github-link; repositori milik app lain: ditolak")
it("branch berisi commit orang lain: berhenti, tidak ada force-push")
it("deploy.json yang ada tidak ditimpa; kedua berkas ada: tanpa pull request")
it("isi workflow selalu dari templat engine; bidang lain di args ditolak")
it("branch utama 'master' ditulis ke workflow; repositori yang diganti nama tetap ditemukan lewat id")
it("app-rotate-key pada app terikat memperbarui secret; GitHub gagal: kunci lama tetap berlaku")
it("app-remove dengan removeSecrets menghapus empat secret; GitHub gagal tidak menghalangi penghapusan")
it("repoProgress: belum digabungkan, berjalan, gagal beserta nama langkahnya, berhasil")
```
- [ ] **Step 2:** Implementasi. Tidak ada kunci SSH di `job.json` atau log; log menyebut langkah dan alamat pull request.
- [ ] **Step 3:** Semua tes lolos, termasuk `cli.test.js` yang tidak diubah.

---

### Task 7: Operasi pendukung

**Files:** Modify `engine/lib/{agent-admin,agent,dns-admin,backup-admin,doctor}.js`, unit `shiplite-admin@.service` (komentar kepala). Test: `agent-admin.test.js`, `doctor.test.js`, `naming.test.js`.

**Interfaces — Produces:**

| Operasi | Argumen | Jawaban |
|---|---|---|
| `domain-mode` | `domain, mode` | `{domain, mode}` |
| `domain-check` | `domain` | `checkManualDomain` + `{certificate: "ok"\|"waiting"}` |
| `dns-test`, `backup-test` | – | `{ok, problem}` memakai kredensial tersimpan |
| `dns-disconnect` | – | `{ok, affected: string[]}`; domain otomatis menjadi manual, record tidak dihapus |
| `backup-disconnect` | – | `{ok}`; cadangan yang tersimpan tidak dihapus |

`list` dan `status` memuat `language`, `framework`, dan `repo`.

- [ ] **Step 1: Tes yang gagal:** setiap operasi menolak argumen salah; pemutusan mencatat pelakunya; kredensial tidak ada di jawaban; `periksa` menyebut GitHub yang terputus sebagai peringatan, bukan masalah; server tanpa sambungan apa pun menghasilkan 0 masalah.
- [ ] **Step 2:** Implementasi, tes lolos.

---

### Task 8: Rute panel

**Files:** Create `panel/src/http/{github,connections}.ts`, `panel/tests/{github,connections}.test.ts`. Modify `panel/src/{agent,doors}.ts`, `panel/src/http/{app,apps,infra}.ts`.

**Interfaces — Produces:**

| Rute | Kode 2FA |
|---|---|
| `POST /api/github/start {owner?}` → `{page}`; `GET /github/start/:ticket` (halaman formulir) | ya; tiket sekali pakai, 5 menit |
| `POST /api/github/finish {code, state}` | tidak; hanya sesi yang memulai |
| `GET /api/github`, `GET /api/github/repos`, `GET /api/github/repos/:id` | tidak |
| `POST /api/apps/:name/github` (mulai `github-setup`), `GET /api/apps/:name/github` | ya; tidak |
| `GET /api/connections`, `POST /api/connections/:kind/test`, `DELETE /api/connections/:kind` | tidak; tidak; ya |
| `PUT /api/domains/:domain/mode`, `POST /api/domains/:domain/check` | ya; tidak |

- [ ] **Step 1: Tes yang gagal**
```ts
it("halaman formulir memakai CSP sendiri dengan form-action https://github.com; semua halaman lain tetap 'self'")
it("tiket halaman formulir: sekali pakai, hanya untuk sesi pembuatnya")
it("returnUrl dari pintu yang aktif (tunnel, IP, domain, lokal); header Host palsu tidak berpengaruh")
it("GET /github/callback tanpa cookie tetap memuat SPA; code tidak masuk log atau audit")
it("finish dari sesi lain ditolak; tes koneksi dibatasi 10 kali per menit")
it("jawaban sambungan tidak pernah memuat kredensial")
```
- [ ] **Step 2:** Implementasi. Setiap perubahan dicatat di audit dengan kalimat di `audit-words.ts`.
- [ ] **Step 3:** `npm test`, `npm run typecheck`, `npm run lint` lolos.

---

### Task 9: Halaman Sambungan dan langkah awal

**Files:** Create `panel/web/src/pages/Connections.tsx`, `pages/GithubReturn.tsx`, `pages/connections/{Github,Guide}.tsx`. Modify `main.tsx`, navigasi, `Domains.tsx`, `BackupStorage.tsx`, `settings/Notifications.tsx`, `Apps.tsx`.

- [ ] **Step 1:** Rute `/connections`, `/connections/{github,cloudflare,storage,notifications}`, `/github/callback`; menu **Sambungan** di kelompok Server. Alamat lama `/backups/storage` dan `/settings/notifications` dialihkan. Formulir dipindah, tidak digandakan.
- [ ] **Step 2:** Setiap baris: logo, status, waktu tes terakhir, **Tes koneksi**, **Ubah**, **Putuskan**. Panduan membuat token menyebut izin persisnya: Cloudflare Zone Read dan DNS Edit untuk zona yang dipilih; R2 Object Read & Write untuk satu bucket.
- [ ] **Step 3:** Langkah awal di halaman Aplikasi yang kosong: GitHub, domain, cadangan, pemberitahuan, aplikasi pertama. Setiap langkah dapat dilewati, statusnya dari keadaan server, dan pilihan menutupnya disimpan di database panel.
- [ ] **Step 4: Alur pemeriksa tampilan:** sambungan kosong; GitHub dari awal sampai terpasang; kembali dengan `state` salah; sesi habis saat kembali; App dihapus di GitHub; putuskan. Lebar 360, 800, 1280, terang dan gelap, 0 masalah.

---

### Task 10: Domain manual di panel

**Files:** Modify `panel/web/src/pages/Domains.tsx`, `lib/dns-words.ts`, `pages/new-app/InfoStep.tsx`. Test: `panel/tests/web/dns-words.test.ts`.

- [ ] **Step 1:** Tes kata untuk setiap `state` dari `checkManualDomain`, dan untuk usulan mode: tanpa Cloudflare → manual; zona ada → otomatis; zona tidak ada → manual.
- [ ] **Step 2:** Kartu domain manual: tabel catatan yang harus dibuat (jenis, nama, nilai, tombol Salin), **Periksa**, status sertifikat, dan **Ubah mode**. Peringatan "deployment akan ditolak" hanya tersisa untuk domain tanpa mode.
- [ ] **Step 3:** Alur pemeriksa: server tanpa Cloudflare, dan domain campuran. 0 masalah.

---

### Task 11: Tambah aplikasi dari repositori

**Files:** Modify `panel/web/src/pages/NewApp.tsx`, `pages/new-app/*`, `lib/manifest.ts`, `pages/AppDetail.tsx`. Create `pages/new-app/{RepoStep,SetupStep,Progress}.tsx`. Test: `panel/tests/web/{manifest,new-app}.test.ts`.

**Interfaces — Consumes:** hasil `inspectRepo`, `repoProgress`. **Produces:** `AppForm` dengan `language: Language` di samping `type`; `formFrom(inspection): AppForm`.

- [ ] **Step 1: Tes yang gagal:** `formFrom` untuk setiap bahasa; `deploy.json` dari formulir sama dengan usulan engine jika tidak ada yang diubah; nama dan port terkunci jika `deploy.json` sudah ada; jumlah batas RAM melebihi RAM server memunculkan peringatan.
- [ ] **Step 2:** Lima langkah menurut rancangan bagian 6. Pilihan bahasa: Node, PHP, Python, Go, Rust, Bun, Situs statis, Program lain. **Isi manual** mempertahankan alur 0.4 sepenuhnya.
- [ ] **Step 3:** Halaman menunggu membaca `repoProgress` setiap 5 detik selama terlihat, dan melanjutkan dengan benar setelah dimuat ulang atau dibuka dari halaman aplikasi yang "Menunggu deployment".
- [ ] **Step 4: Alur pemeriksa:** repositori dikenali; tidak dikenali; `deploy.json` sudah ada; repositori kosong; siapkan gagal di tengah lalu dilanjutkan; build gagal; jawaban hilang; berhasil. Lebar dan tema seperti Task 9.

---

### Task 12: Logo framework

**Files:** Modify `panel/web/src/ui/{logos.ts,controls.tsx}`, `panel/web/public/logos.txt`. Test: `panel/tests/web/logos.test.ts`.

- [ ] **Step 1:** Baca aturan merek setiap logo di rancangan bagian 10 dan catat hasilnya di `logos.txt`. Yang tidak mengizinkan pemakaian ini tidak dimasukkan.
- [ ] **Step 2:** `LangMark` menerima `{ framework, language, type }`, dengan urutan framework → bahasa → tipe. Tes: setiap `Framework` dari engine punya logo atau jatuh ke bahasanya. Logo hitam (Next.js, Astro) mengikuti warna teks supaya terbaca di tema gelap.

---

### Task 13: Uji ujung ke ujung, dokumentasi, versi

**Files:** Create `release/e2e-github.sh`, `release/e2e/github.mjs`. Modify `release/e2e-{apps,upgrade}.sh`, `.github/workflows/{ci,release}.yml`, `README.md`, `engine/README.md`, `VERSION` (`0.5.0`).

- [ ] **Step 1:** GitHub tiruan membuka secret dengan kunci privatnya, "menggabungkan" pull request, menjalankan build, lalu men-deploy lewat SSH dengan kunci dari secret itu. Alamat API diganti hanya lewat variabel root di unit agent, dan ditolak di paket rilis tanpa variabel uji.
- [ ] **Step 2:** `e2e-github.sh` di server **tanpa token Cloudflare**: enam repositori contoh (Astro, Express, Laravel, Flask, Go, Rust) dan satu Bun, tanpa `deploy.json`, sampai aplikasi sehat. Contoh Bun memakai target baseline; contoh Rust memakai TLS. Pemindaian rahasia seperti langkah 19 `e2e-apps.sh`, ditambah kunci App, token, `code`, dan `state`.
- [ ] **Step 3:** `e2e-upgrade.sh` dari `v0.4.0`: aplikasi yang ada tidak di-restart dan tidak berubah; kembali ke 0.4; perbarui lagi, dan sambungan GitHub masih ada.
- [ ] **Step 4:** CI: server baru tidak memiliki sambungan; paket rilis tidak memuat `github.json` atau kredensial. `release.yml` memindahkan `v0` hanya pada rilis penuh.
- [ ] **Step 5:** README: mulai cepat memakai GitHub, tabel sambungan, domain tanpa Cloudflare, bahasa yang didukung, bagian "Setelah kejadian" ditambah kunci App. Gambar README diperbarui.

---

### Task 14: Review akhir, commit, gate

- [ ] **Step 1:** Review menyeluruh dan review keamanan (panel dianggap dikuasai), satu gelombang perbaikan, lalu semua pemeriksaan pada kode akhir.
- [ ] **Step 2:** Satu commit di `main`: `Shiplite 0.5.0: hubungkan GitHub`. Tidak di-push.
- [ ] **Step 3 (Gate A, izin pemilik):** push `main`, CI, tag `v0.5.0-rc.1`, dan tag `v0`.
- [ ] **Step 4 (Gate B, izin pemilik):** perbarui server. Pemilik menghubungkan GitHub-nya, menambah satu aplikasi dari repositori tanpa `deploy.json` (build di runner GitHub sungguhan), dan mendaftarkan geolocation dengan domain manual. Kembali dari GitHub diuji lewat domain dengan Access (juga saat sesi Access habis), alamat IP, dan tunnel. Tampilan diperiksa dari HP.
- [ ] **Step 5 (izin pemilik):** tag `v0.5.0`.

### Kembali ke 0.4 jika Gate B gagal

1. Pastikan tidak ada pekerjaan berjalan.
2. Aplikasi yang dibuat di 0.5 dan membaca `PORT`: tambahkan `PORT` di variabelnya.
3. Domain manual di luar zona Cloudflare: 0.4 menolak deployment berikutnya, tetapi aplikasi yang berjalan tidak terganggu.
4. Pasang paket 0.4. `github.json` dan `dns-modes.json` diabaikan dan tetap ada.
