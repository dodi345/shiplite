# Shiplite Fase 2a: Semua dari panel — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pemilik mendaftarkan, mengatur, mencadangkan, memulihkan, dan menghapus aplikasi dari panel tanpa membuka terminal, dengan tampilan panel yang baru.

**Architecture:** Logika di `cli.js` dipindah ke modul yang mengembalikan data, dipakai CLI dan agent. Agent mendapat socket kedua (`admin.sock`) khusus panel dengan daftar operasi tetap; kerja panjang jalan di unit systemd sendiri dengan catatan dan log di disk. Panel memeriksa kode 2FA untuk aksi berisiko, dan kunci privat cadangan tidak pernah meninggalkan peramban.

**Tech Stack:** Node 24 ESM + `node --test` (engine, nol dependensi), TypeScript + Hono + React 19 + react-router 8 + vitest + biome (panel), CSS biasa, bash, systemd, Caddy 2.

**Spec:** `docs/roadmap/2026-12-22-fase-2a-semua-dari-panel.md` (disebut "rancangan" di bawah; bagian 1 = peta perintah, 9 = tampilan, 10 = perbaikan engine). Acuan tata letak dan kata: `.superpowers/mockup-0.4/` (tidak ikut repo); kalau berbeda, rancangan yang berlaku.

## Global Constraints

- Satu commit di `main` setelah semua task dan review selesai. Task tidak membuat commit, branch, atau push. Push, tag, dan server produksi hanya dengan izin pemilik.
- Repo publik: tidak ada IP server atau domain pribadi. Test memakai IP RFC 5737 dan `*.example.com`; `node release/check-public.mjs` harus mencetak `check-public: bersih`.
- Engine tanpa dependensi, `// @ts-check` + JSDoc. Panel: tidak ada dependensi runtime baru. CSP tidak dilonggarkan.
- Teks, pertanyaan, dan kode keluar CLI tidak berubah. `engine/test/cli.test.js`, `dns.test.js`, `backup.test.js`, dan `runtime-install.test.js` harus lolos **tanpa mengedit tes yang ada** (menambah tes boleh).
- Teks panel dan pesan operasi agent yang baru: Indonesia baku ("Anda", "dapat", "jika", "aplikasi"). Istilah tetap: Cadangan, Variabel lingkungan, Mulai ulang, Kata sandi, Berkas, Peramban. Dipertahankan: deployment, domain, runtime, log, token, push, secret, commit.
- Nilai rahasia (kunci SSH, kunci berkas cadangan, token, nilai env, isi `.env`) tidak pernah masuk journald, argumen proses, `job.json`, log pekerjaan, audit, atau pesan error.
- Nama app `panel` ditolak oleh `app-register`, `app-rotate-key`, `app-remove`, `app-exec`, `backup-restore`.
- RAM terpakai saat diam (Pss_Anon + Pss_Shmem) Caddy + panel + cloudflared < 100 MB. Tidak ada layanan baru yang hidup terus.
- Perintah verifikasi panjang memakai `timeout`; bagian yang tidak saling bergantung dijalankan bersamaan. Installer, bootstrap, dan e2e tidak pernah dijalankan di laptop.

## Review Focus

1. **Koneksi panel putus saat panel me-restart dirinya** (simpan Discord/Telegram, Mulai ulang `panel`, `runtime-update node`): peramban menunggu, lalu menampilkan hasil sebenarnya; panel berhenti ≤ 3 detik, tidak macet 30 detik. (Task 8, 10, 14)
2. **Kode 2FA ditebak dengan sesi curian sambil me-restart panel berkali-kali:** hitungan gagal tetap ada setelah restart. (Task 8)
3. **App dihapus saat ada proses lain yang menunggu kuncinya** (deploy, restart): yang menunggu gagal dengan pesan jelas, tidak menghidupkan lagi sisa app. (Task 1)
4. **`.env` yang ditempel berisi kutip, `export`, komentar, baris kosong, CRLF, atau nilai multibaris:** yang sah tersimpan persis, yang tidak didukung ditolak dengan nomor baris dan tidak ada yang tersimpan sebagian. (Task 6, 11)
5. **Keluaran perintah sangat panjang, berisi karakter multibyte atau kode warna:** log tetap ≤ 1 MB, tidak ada huruf rusak di batas potongan, halaman tidak macet. (Task 5, 11)

## Keputusan pelaksana (di luar rancangan, supaya bisa dibantah)

- Berkas kunci berisi `{pid, start, kind}` dan dibuat dengan `linkSync` dari berkas sementara. Hari ini berkasnya sempat kosong sesaat dan dianggap sisa proses mati; dengan antrean, celah itu jadi nyata.
- Penulisan `authorized_keys` memakai kunci sendiri, karena mendaftarkan dan menghapus app sekarang bisa bersamaan.
- `backup-setup` menerima `region` opsional (bawaan `auto`). Tanpa ini Backblaze B2 dan AWS menolak tanda tangannya.
- Env app yang belum pernah di-deploy hanya ditulis, tanpa restart, dan dilaporkan berhasil.
- Kata-kata pesan lama yang dipakai bersama CLI (`DeployError`) tidak diubah walau ikut tampil di panel.

## File Structure

| File | Tanggung jawab |
|---|---|
| `engine/lib/lock.js` (baru) | Kunci antarproses: tunggu, tolak, sisa proses mati |
| `engine/lib/app-admin.js` (baru) | Daftar, ganti kunci, hapus app; pesan port; periksa manifest |
| `engine/lib/dns-admin.js`, `engine/lib/backup-admin.js` (baru) | Logika DNS dan cadangan yang mengembalikan data |
| `engine/lib/argv.js` (baru) | Teks perintah → argumen, tanpa shell |
| `engine/lib/jobs.js`, `engine/bin/shiplite-job` (baru) | Catatan, log, dan pelaksana pekerjaan |
| `engine/lib/agent.js`, `engine/lib/agent-admin.js` (baru), `engine/bin/shiplite-agent` | Operasi lama; operasi socket admin |
| `engine/systemd/shiplite-admin.socket`, `shiplite-admin@.service` (baru), `engine/setup/install.sh`, `engine/lib/panel.js` | Socket dan grup `platform-admin` |
| `panel/src/auth/step-up.ts` (baru), `panel/src/store.ts` | Kode 2FA per aksi, bukaan 10 menit |
| `panel/src/http/{apps,jobs,infra,settings}.ts` (baru) | Rute baru, dipasang dari `app.ts` |
| `panel/web/src/ui/*` (baru) | Dialog, tombol, tabel, status, tema, penanda pekerjaan |
| `panel/web/src/lib/{backup-key,dotenv,manifest,ansi}.ts` (baru) | Logika murni peramban, dites vitest |
| `panel/web/src/pages/*` | Satu berkas per halaman |
| `.github/workflows/{deploy,ci}.yml`, `release/e2e-panel.sh`, README, `VERSION` | Judul commit, uji ujung ke ujung, dokumentasi |

---

### Task 1: Kunci per app, kunci cadangan, dan `authorized_keys`

**Files:** Create `engine/lib/lock.js`, `engine/test/lock.test.js`. Modify `engine/lib/{deploy,runtime-install,agent,cli,backup,keys,system,panel}.js`. Test: `engine/test/{deploy,agent,runtime-install}.test.js`.

**Interfaces — Produces:**
```js
// lock.js
/** @typedef {"deploy"|"rollback"|"restart"|"env"|"remove"|"restore"|"runtime"|"backup"|"keys"|"job"} LockKind */
export class LockBusyError extends DeployError { /** @type {LockKind} */ holder }
/** Coba tiap 500 ms sampai waitMs habis (0 = sekali). rejectKinds: pemegang jenis ini langsung ditolak.
 * @param {string} file @param {LockKind} kind @param {{ sys: System, waitMs: number, rejectKinds?: LockKind[], busy: (holder: LockKind) => string }} opts
 * @param {() => Promise<T>} fn @returns {Promise<T>} @template T */
export async function withLock(file, kind, opts, fn)
// deploy.js
export async function withAppLock(ctx, name, kind, waitMs, fn)   // cek isRegistered SESUDAH kunci didapat
export async function restartApp(opts)                            // mengambil kunci (60 detik)
export async function restartUnlocked(opts)                       // untuk pemanggil yang sudah memegang kunci
// keys.js
export async function updateAuthorizedKeys(ctx, change)           // change: (text: string) => string; kunci, tulis .tmp 600, chown deploy:deploy, rename
// system.js paths: backupLock = /var/lib/shiplite/backup.lock, keysLock = /var/lib/shiplite/keys.lock
```

Tunggu: restart, env, rollback, remove, restore, runtime-update 60 detik; deploy 600 detik dengan `rejectKinds: ["deploy","rollback"]`; rollback juga menolak dua jenis itu. Lama tunggu dihitung dari jumlah `sys.sleep`, bukan jam server. Pesan: pemegang deploy/rollback → `app sedang di-deploy; coba lagi nanti` (deploy lawan deploy: teks lama `deploy lain untuk app ini sedang berjalan; coba lagi nanti`), lainnya → `app sedang dikerjakan (<jenis>); coba lagi nanti`. Berkas kunci berisi angka saja (0.3) dibaca sebagai deploy. `withLock` tidak membuat folder; pemakai `backupLock` dan `keysLock` membuat `/var/lib/shiplite` (700) lebih dulu. Pemegang dianggap mati kalau pid tidak ada **atau** `start` (kolom 22 `/proc/<pid>/stat`) berbeda.

- [ ] **Step 1: Tes yang gagal**

```js
// lock.test.js
it("yang kedua menunggu sampai yang pertama selesai")                 // urutan: ["a mulai","a selesai","b"]
it("waitMs habis → LockBusyError dengan holder; fn tidak pernah dipanggil")
it("rejectKinds langsung ditolak tanpa sleep")
it("berkas kunci dari pid mati, atau pid sama dengan start berbeda, diambil alih")
it("dua penunggu yang sama-sama melihat sisa proses mati tidak masuk bersamaan")
it("berkas kunci tidak pernah terlihat kosong")                       // isi dibaca saat fs.linkSync selesai → JSON sah
it("folder app hilang saat menunggu → DeployError 'belum terdaftar'")
// deploy.test.js
it("deploy menunggu restart, menolak deploy lain, dan gagal kalau app dihapus selama menunggu")
// agent.test.js
it("env-set saat app sedang di-deploy: error 'app sedang di-deploy', isi .env tidak berubah, tidak ada systemctl restart")
it("remove menulis authorized_keys dengan chown deploy:deploy sebelum rename")   // calls: chown pada .tmp mendahului isi baru; key app lain utuh
// runtime-install.test.js
it("runtime-update tidak mengubah symlink kalau satu app pemakai sedang dikunci")
```

- [ ] **Step 2:** `cd engine && npm test` → tes baru gagal, tes lama lolos.
- [ ] **Step 3:** Implementasi. `updateRuntime` mengambil kunci semua app pemakai (urut nama) sebelum `pointLink`, lalu memakai `restartUnlocked`. `changeEnv` di agent mengambil kunci sebelum membaca `.env`. `env-set`/`env-unset` CLI mengunci hanya selama menulis; `shiplite env` (editor) tidak mengunci. Restore CLI memegang satu kunci dari `restoreBackup` sampai app sehat. `dropLegacyDeployKey` memakai `updateAuthorizedKeys`.
- [ ] **Step 4:** Kunci cadangan: `backup-run` menunggu 30 menit, `backup-now` `waitMs: 0` dengan pesan `pencadangan lain sedang berjalan`.
- [ ] **Step 5:** `npm test` lolos, 0 skipped.

---

### Task 2: `app-admin.js`

**Files:** Create `engine/lib/app-admin.js`, `engine/test/app-admin.test.js`. Modify `engine/lib/{cli,registry}.js`.

**Interfaces — Consumes:** `withAppLock`, `updateAuthorizedKeys` (Task 1). **Produces:**
```js
/** @returns {Promise<{ name: string, privateKey: string, hostKey: string, addresses: string[], port: number | null }>} */
export async function registerApp(ctx, name, opts)      // opts: { rotateKey?: boolean, port?: number }
export async function removeApp(ctx, name, opts)        // opts: { purge: boolean }; kemajuan lewat ctx.sys.log
export function suggestPort(ctx)                        // number
/** @returns {{ problems: string[], port: number | null, runtime: { lang: string, version: string | null, installed: boolean } | null }} */
export function checkManifest(ctx, raw)
export async function deployHost(ctx)                   // string | null: ip di panel.json, atau detectIp
```

- [ ] **Step 1: Tes yang gagal**

```js
it("registerApp menyimpan reserved_port di app.json; port yang dipakai atau dipesan app lain ditolak")
it("suggestPort: terkecil ≥ 4500 yang tidak dipakai manifest aktif, tidak dipesan, dan tidak didengarkan (ss -H -ltn)")  // 4500 aktif, 4501 dipesan, 4502 didengarkan → 4503
it("checkManifest: service tanpa port mendapat usulan port dan tanpa masalah; domain bentrok dan port yang dipesan app lain dilaporkan")
it("checkManifest: runtime yang belum terpasang → installed: false, bukan masalah")
it("mendaftar ulang tanpa purge: current dilepas, state.current dan previous null, history dan .env utuh")
it("mendaftar ulang lalu env-set tidak mencoba me-restart layanan yang tidak ada")
it("removeApp --purge menghapus folder saat kunci dipegang, dan kunci tidak tertinggal")
it("deployHost memakai ip panel.json; kosong → detectIp; gagal deteksi → null")
```

- [ ] **Step 2:** Jalankan, gagal. **Step 3:** Pindahkan isi `register`/`remove` dari `cli.js`; CLI tetap memegang pertanyaan dan teks. `createAppAccount` yang menangani pendaftaran ulang.
- [ ] **Step 4:** `npm test` lolos; `git diff --stat engine/test/cli.test.js` kosong.

---

### Task 3: `dns-admin.js`, data untuk `periksa`, versi, dan runtime

**Files:** Create `engine/lib/dns-admin.js`, `engine/test/dns-admin.test.js`. Modify `engine/lib/{cli,dns,doctor,runtime-install,system}.js`. Test: `engine/test/{doctor,runtime-install}.test.js`.

**Interfaces — Produces:**
```js
// dns-admin.js
export async function testDnsToken(ctx, apiToken)            // { name, status }[]; melempar DeployError
export async function saveDnsConfig(ctx, { apiToken, originIp })
export async function syncDns(ctx, names)                     // boolean; satu baris log per app
/** @returns {Promise<{ moves: OriginMove[], notHere: string[], missingCertificates: string[] }>} */
export async function originPlan(ctx)
export async function moveOrigins(ctx, moves)
// dns.js — dnsStatusLines dibangun dari ini
/** @returns {Promise<{ originIp: string, zones: { name: string, status: string, ssl: string | null, origin: { kind: "missing"|"foreign"|"here"|"elsewhere", ip: string | null }, domains: { domain: string, app: string, state: "ok"|"create"|"fix"|"adopt"|"conflict", reason: string | null }[] }[], outside: { domain: string, app: string }[] }>} */
export async function dnsStatusView(ctx)
// doctor.js — runChecks = checks dari ini, bentuk Check tidak berubah
export async function runNamedChecks(ctx)                     // { name: string, check: Check }[]
export async function versionInfo(ctx)                        // { version: string | null, commit: string | null, latest: string | null }
// runtime-install.js — cache /var/lib/shiplite/node-latest.json, paling sering sekali per 24 jam, gagal jaringan → nilai lama atau null
export async function latestNodeVersions(ctx, majors)         // Record<string, string | null>
```

- [ ] **Step 1:** Tes gagal: `dnsStatusView` untuk kelima status domain, zona di luar akun, dan SSL tidak terbaca (`null`); `originPlan` menyebut app yang belum ada di sini dan sertifikat yang kurang; `testDnsToken` tanpa zona → error; `latestNodeVersions` dua kali dalam 24 jam → satu fetch, dan fetch gagal tidak melempar; token tidak muncul di pesan error mana pun.
- [ ] **Step 2:** Implementasi, CLI memakai modul baru. **Step 3:** `npm test` lolos tanpa mengedit `dns.test.js`, `doctor.test.js`, `cli.test.js`.

---

### Task 4: `backup-admin.js` dan jalur kunci berkas

**Files:** Create `engine/lib/backup-admin.js`, `engine/test/backup-admin.test.js`. Modify `engine/lib/{backup,backup-crypto,s3,cli}.js`.

**Interfaces — Produces:**
```js
// backup-crypto.js
export const HEADER_LENGTH = 48;
export async function decryptFileWithKey(src, dst, fileKey)   // fileKey: Buffer 32 byte; decryptFile memakai fungsi ini
// s3.js
async getRange(key, start, end)                               // Buffer; header Range: bytes=start-end
// backup.js — openBackup, verifyBackup, restoreBackup: argumen kunci menjadi
/** @typedef {string | { fileKey: Buffer }} BackupSecret */
// backup-admin.js
export async function testStorage(ctx, storage)               // storage: { endpoint, bucket, accessKeyId, secretAccessKey, region? }
export async function saveStorage(ctx, storage, publicKey)    // publicKey null = pakai yang lama; memanggil testStorage dulu
/** @returns {{ configured: false } | { configured: true, endpointHost, bucket, publicKey, includeEnv, retention, nextRunAt: string | null, lastRun, apps: { name, planned: boolean, reason: "static"|"no-backup"|null, last: AppBackupResult | null }[] }} */
export function backupOverview(ctx)
export async function backupHeader(ctx, app, key)             // base64 48 byte
export async function restoreAndStart(ctx, app, which, secret, { withEnv })  // memegang kunci app; pesan gagal sama dengan CLI sekarang
```

- [ ] **Step 1: Tes yang gagal**

```js
it("berkas dari encryptFile terbuka dengan kunci yang dihitung WebCrypto dari 48 byte kepalanya")  // crypto.subtle X25519 + HKDF, tanpa parsePrivateKey
it("fileKey salah atau bukan 32 byte → BackupKeyError, tidak ada berkas hasil")
it("fileKey hanya menerima kunci objek persis, bukan 'latest'")
it("backupHeader menolak kunci di luar apps/<app>/ dan berkas < 64 byte")
it("saveStorage dengan tes gagal tidak mengubah config lama; region tersimpan; bawaan 'auto'")
it("mengganti penyimpanan dengan publicKey null memakai kunci lama; tanpa config lama → ditolak")
it("restoreAndStart app yang belum pernah di-deploy memulihkan data tanpa mencoba start")
it("secretAccessKey tidak muncul di backupOverview maupun pesan error")
```

- [ ] **Step 2:** Implementasi. **Step 3:** `npm test` lolos tanpa mengedit `backup.test.js`; fixture emas SPB1 tetap terbuka.

---

### Task 5: Pekerjaan berlog dan perintah sekali jalan

**Files:** Create `engine/lib/jobs.js`, `engine/lib/argv.js`, `engine/bin/shiplite-job`, `engine/test/jobs.test.js`, `engine/test/argv.test.js`. Modify `engine/lib/{workers,system}.js`, `engine/setup/install.sh` (symlink `shiplite-job`), `release/check-package.sh`, `engine/test/{setup,installer}.test.js`.

**Interfaces — Consumes:** `removeApp`, `syncDns`, `originPlan`, `moveOrigins`, `runBackup`, `verifyBackup`, `restoreAndStart`, `addRuntime`, `updateRuntime`, `removeRuntime`. **Produces:**
```js
// argv.js — spasi, '…', "…", \ ; tanpa variabel dan glob. Kosong atau kutip tidak ditutup → DeployError
export function splitCommand(text)                            // string[]
// jobs.js
/** @typedef {"app-remove"|"app-exec"|"dns-sync"|"dns-origin"|"backup-now"|"backup-verify"|"backup-restore"|"runtime-add"|"runtime-update"|"runtime-remove"} JobType */
/** @typedef {{ id: string, type: JobType, target: string | null, actor: string, startedAt: string, finishedAt: string | null, status: "running"|"ok"|"failed"|"stopped"|"lost", error: string | null }} JobView */
export const JOB_ID_RE = /^\d{14}-[0-9a-f]{6}$/;
export async function startJob(ctx, { type, target, actor, args, secret })   // JobView; secret: Buffer | null
export function listJobs(ctx)                                 // JobView[], terbaru dulu; tanpa args
export function readJob(ctx, id, offset)                      // { job, text, offset, truncated }; text ≤ 64 KB per jawaban
export function stopJob(ctx, id)                              // hanya app-exec yang running
export async function runJob(ctx, id)                         // dipanggil shiplite-job; ctx.stream(cmd, args, onData): Promise<number>
export function pruneJobs(ctx)                                // simpan 50; hapus log app-exec > 24 jam
// workers.js — appRunArgs opts tambahan: unit?: string, memory?: string (MemoryMax), timeoutSec
// system.js paths: jobs = /var/lib/shiplite/jobs (700), jobSecrets = /run/shiplite/jobs (700)
```

Aturan:
- `systemd-run --quiet --collect --unit=shiplite-job-<id> --property=RuntimeMaxSec=<1800, app-exec 660> --property=TimeoutStopSec=60 -- /usr/local/bin/shiplite-job <id>`. Unit perintah app: `shiplite-exec-<id>`, 600 detik, `MemoryMax` = `memory` manifest.
- Kunci `jobs/.lock` memegang urutan "cek yang berjalan → tulis `job.json` → nyalakan unit". Pesan penolakan: `Pekerjaan lain sedang berjalan: <jenis> <target>`.
- `lost` ditetapkan (dan disimpan) kalau status `running`, `startedAt` > 10 detik lalu, dan `systemctl is-active` unitnya bukan `active`/`activating`.
- Log memakai segmen `log.<n>` berukuran 512 KiB, dua terakhir disimpan. `offset` = jumlah byte sejak awal pekerjaan. Potongan tidak berakhir di tengah karakter UTF-8 selama pekerjaan berjalan.
- Rahasia: berkas 600 di `jobSecrets`, dibaca lalu dihapus sebelum kerja dimulai; juga dihapus kalau unit gagal dinyalakan.
- `stopJob` menulis penanda `stop` lalu `systemctl stop shiplite-exec-<id>`; pelaksana melihat penanda itu → status `stopped`.

- [ ] **Step 1: Tes yang gagal**

```js
it("splitCommand", …)      // `node cli.js "a b" 'c d' e\ f` → ["node","cli.js","a b","c d","e f"]; `sh -c "a | b"` → ["sh","-c","a | b"]; `x "` → error
it("pekerjaan kedua ditolak dengan nama pekerjaan yang berjalan; dua startJob bersamaan hanya satu yang lolos")
it("unit hilang → lost, dan pekerjaan berikutnya boleh mulai")
it("systemd-run gagal → failed, berkas rahasia terhapus")
it("rahasia tidak ada di job.json, argumen systemd-run, log, dan sys.log")
it("keluaran 3 MB: total segmen ≤ 1 MiB, offset lama → truncated: true dan dilanjutkan dari segmen tertua")
it("karakter 4 byte yang terbelah di batas 64 KB dan batas segmen terbaca utuh")
it("app-exec: berhenti lewat stopJob → stopped; kode keluar 3 → failed dengan 'kode keluar 3'; app statis, belum di-deploy, atau 'panel' ditolak")
it("stopJob untuk jenis selain app-exec ditolak")
it("pruneJobs: tersisa 50; log app-exec berumur 25 jam hilang tetapi catatannya tetap ada")
```

- [ ] **Step 2:** Implementasi. Perintah lengkap `app-exec` dicatat ke journald bersama pelakunya; tidak ikut `listJobs`. SIGTERM karena batas waktu → `failed`, `melewati batas waktu`.
- [ ] **Step 3:** `npm test` lolos; shellcheck bersih.

---

### Task 6: Socket admin dan operasinya

**Files:** Create `engine/lib/agent-admin.js`, `engine/systemd/shiplite-admin.socket`, `engine/systemd/shiplite-admin@.service`, `engine/test/agent-admin.test.js`. Modify `engine/lib/{agent,envfile,panel,system,doctor}.js`, `engine/bin/shiplite-agent`, `engine/setup/install.sh`, `release/check-package.sh`, `engine/test/{agent,doctor,naming,panel,setup}.test.js`.

**Interfaces — Consumes:** Task 1–5. **Produces:** `handleRequest(request, { …ctx, admin: boolean })`; `ADMIN_OPERATIONS`; `paths.adminSocket = "/run/shiplite/admin.sock"`; `PANEL_ENV_KEYS`.

| Operasi | Argumen | Jawaban |
|---|---|---|
| `app-register` | `name, port?` | `{name, privateKey, hostKey, host, port}` |
| `app-rotate-key` | `name` | sama |
| `manifest-check` | `manifest` | `checkManifest` |
| `env-set-many` | `name, values` (1–200 nama, total ≤ 32 KB) | `{saved: string[], restart: {ok, skipped?, reverted?, error?}}` |
| `checks` | – | `{name, status, label, fix?}[]` |
| `version` | – | `versionInfo` |
| `dns-status` | – | `{configured: false}` atau `{configured: true, …dnsStatusView}` |
| `dns-setup` | `token, originIp?` | `{zones, originIp}` |
| `dns-origin-plan` | – | `originPlan` |
| `backup-status` | – | `backupOverview` |
| `backup-list` | `name` | `{key, file, at, bytes}[]` |
| `backup-header` | `name, key` | `{header}` |
| `backup-setup` | `storage, publicKey \| null` | `{ok: true}` |
| `runtime-list` | – | `{lang, version, full, apps, latest}[]` + `available` dari `readCatalog` |
| `job-start` | `type, name?, args?, fileKey?` | `JobView` |
| `job-list`, `job-get`, `job-stop` | –; `id, offset?`; `id` | `listJobs`, `readJob`, `JobView` |
| `logs` (kedua socket) | `name, lines?, worker?` | seperti sekarang |

`args` per jenis pekerjaan: `app-remove {purge}`, `app-exec {command}` (≤ 2000 karakter), `dns-origin {force}`, `backup-verify {key}`, `backup-restore {key, withEnv}`, `runtime-* {lang, version}`; `dns-sync` dan `backup-now` memakai `name` opsional. Argumen tak dikenal ditolak.

- [ ] **Step 1: Tes yang gagal**

```js
it("socket lama menolak setiap operasi admin dengan 'operasi tidak dikenal'")            // loop ADMIN_OPERATIONS
it("socket lama menolak env-set dan env-unset untuk panel")
it("socket admin: env panel hanya enam nama PANEL_ENV_KEYS; NODE_OPTIONS dan PANEL_DOORS_FILE ditolak; satu nama terlarang menggagalkan semuanya")
it("lima operasi menolak app 'panel'")
it("env-set-many: satu tulis, satu restart; restart gagal → semua nilai lama kembali; belum di-deploy → restart.skipped true")
it("env-set-many: satu nilai tidak sah → tidak ada yang tertulis, pesan menyebut nama variabelnya")
it("logs worker yang tidak dikenal ditolak; worker yang ada membaca unit worker itu")
it("setiap operasi admin yang mengubah sesuatu mencatat 'oleh <pelaku>'; kunci SSH, token, fileKey, dan nilai env tidak ada di log")
it("'list' lewat socket admin memangkas log app-exec yang lewat 24 jam")                 // monitor panel memanggil list tiap menit
// naming.test.js / setup.test.js
it("unit admin: ListenStream = paths.adminSocket, SocketGroup=platform-admin, SocketMode=0660, MaxConnections=16; ExecStart … --admin; komentar kepala menyebut semua operasi")
it("panel-deploy memasukkan app-panel ke platform-admin; agent-access tidak pernah")
```

- [ ] **Step 2:** Implementasi. `--admin` hanya mengubah `ctx.admin`; `agent.js` memuat `agent-admin.js` hanya dalam mode itu supaya permintaan lama tetap ringan. `install.sh` `step_agent`: grup, dua unit baru, `/var/lib/shiplite/jobs` 700, enable + restart kedua socket. Doctor "Layanan" memeriksa kedua socket; satu tes `doctor.test.js` yang menghitung jumlah layanan ikut disesuaikan.
- [ ] **Step 3:** `npm test` lolos; shellcheck bersih.

---

### Task 7: Judul commit di riwayat deployment

**Files:** Modify `.github/workflows/deploy.yml`, `engine/lib/{deploy,registry}.js`, `engine/test/{deploy,workflow}.test.js`.

**Interfaces — Produces:** `ReleaseRef.title?: string`; berkas `.shiplite-commit` di akar paket (baris pertama = judul).

- [ ] **Step 1:** Tes gagal: judul masuk `state.current.title` dan `history`; > 120 karakter dipotong; karakter kontrol dibuang; paket tanpa berkas itu → tanpa `title`; `.shiplite-commit` berupa symlink diabaikan (tidak dibaca); berkasnya tidak tersisa di folder release (situs statis dengan root `.` tidak menyajikannya); rollback membawa judul versi itu. Workflow: judul lewat berkas, bukan argumen SSH atau interpolasi `${{ }}` di skrip.
- [ ] **Step 2:** Workflow: `git log -1 --format=%s | cut -c1-120 > "$RUNNER_TEMP/meta/.shiplite-commit"`, ditambahkan ke `tar` dengan `-C "$RUNNER_TEMP/meta" .shiplite-commit`. Server 0.3 menerima berkas ini tanpa perubahan.
- [ ] **Step 3:** `npm test`, actionlint, dan shellcheck bersih.

---

### Task 8: Dasar backend panel: agent, tipe app, kode 2FA, berhenti cepat

**Files:** Create `panel/src/auth/step-up.ts`, `panel/tests/step-up.test.ts`. Modify `panel/src/{agent,config,index,store}.ts`, `panel/src/http/app.ts`, `panel/src/monitor/monitor.ts`, `panel/tests/{http,monitor,system-agent}.test.ts`.

**Interfaces — Produces:**
```ts
// agent.ts
export type AppType = "node" | "python" | "php" | "binary" | "static";
export type AgentRequest = { op: string; actor?: string; [arg: string]: unknown };
export function createAgent(socketPath: string, timeoutMs = 300_000): Agent;   // bawaan AGENT_SOCKET = /run/shiplite/admin.sock
// store.ts — tabel code_failures(user_id, at), unlocks(session_hash, app, expires_at), exec_jobs(job_id, session_hash)
addCodeFailure(userId): number            // jumlah dalam 15 menit terakhir
countCodeFailures(userId): number; clearCodeFailures(userId): void
unlock(sessionToken, app): string         // ISO kedaluwarsa, 10 menit
isUnlocked(sessionToken, app): boolean
rememberExecJob(sessionToken, jobId): void; ownsExecJob(sessionToken, jobId): boolean
listUsers(): { id: number; username: string; createdAt: string }[]; deleteUser(id: number): void
// step-up.ts
export type StepUp = { ok: true } | { ok: false; status: 401 | 403 | 429; error: string };
export function createStepUp(deps: { store: Store; now: () => number }): (user: User, sessionToken: string, code: unknown) => StepUp;
```

Aturan kode: salah → 403 `Kode 2FA salah.`; sudah dipakai → 403 `Kode ini sudah digunakan. Tunggu kode berikutnya.` (tidak dihitung gagal); gagal kelima dalam 15 menit → sesi dihapus, 401; masuk lagi dalam jendela itu lalu mengirim kode → 429. Kode benar menghapus hitungan. Pemeriksaan sampai pencatatan tidak boleh berisi `await`. Konteks Hono mendapat `user` dan `sessionToken`.

- [ ] **Step 1: Tes yang gagal**

```ts
it("kode benar sekali; kode yang sama kedua kali ditolak tanpa menambah hitungan")
it("lima salah → sesi dihapus; store dibuka ulang (panel restart) → hitungan tetap ada")
it("bukaan berlaku untuk app dan sesi itu saja, habis setelah 10 menit, dan ikut hilang saat logout")
it("app php dan binary dipantau dan mendapat healthCheck")
it("SIGTERM saat permintaan masih menunggu agent: proses keluar ≤ 3 detik dan database tertutup")   // jalankan dist/index.js atau tsx dengan agent palsu yang diam
```

- [ ] **Step 2:** Implementasi. SIGTERM: `server.close()`, lalu setelah 2 detik `closeAllConnections()`. Tabel baru dibuat dengan `CREATE TABLE IF NOT EXISTS`; entri kedaluwarsa dibuang saat menulis.
- [ ] **Step 3:** `npm test`, `npm run typecheck`, `npm run lint` lolos.

---

### Task 9: Rute panel

**Files:** Create `panel/src/http/{apps,jobs,infra,settings}.ts`, `panel/tests/{apps,jobs,infra,settings}.test.ts`. Modify `panel/src/http/app.ts`, `panel/src/{notify,index}.ts`, `panel/src/monitor/{monitor,messages}.ts`, `panel/src/cli/setup-code.ts` (dipakai ulang), `panel/tests/{http,monitor}.test.ts`.

**Interfaces — Consumes:** Task 6 (operasi), Task 8. **Produces** (semua di balik sesi dan `sameOrigin`; "kode" = `code` di body, "terbuka" = `isUnlocked`):

| Rute | Syarat | Jawaban |
|---|---|---|
| `POST /api/unlock {app, code}` | kode | `{until}` |
| `POST /api/manifest/check {manifest}` | – | `manifest-check` |
| `POST /api/apps {name, port, code}` | kode; membuka app itu | `app-register` |
| `POST /api/apps/:name/key {code}` | kode | `app-rotate-key` |
| `POST /api/apps/:name/remove {confirm, purge, code}` | kode + nama | `{job}` |
| `PUT /api/apps/:name/env {values}`, `DELETE /api/apps/:name/env/:key` | terbuka | `{restart}` |
| `POST /api/apps/:name/exec {command}` | terbuka | `{job}` |
| `GET /api/apps/:name/logs?worker=&lines=` | – | seperti sekarang |
| `GET /api/jobs`, `GET /api/jobs/:id?offset=`, `POST /api/jobs/:id/stop` | isi log `app-exec`: terbuka, atau sesi pemulai selama berjalan | `job-*` |
| `GET /api/dns`, `POST /api/dns/setup {token, originIp, code}`, `POST /api/dns/sync {app?}`, `GET /api/dns/origin`, `POST /api/dns/origin {confirm: "PINDAH", force, code}` | sesuai kolom | |
| `GET /api/backup`, `GET /api/backup/:name`, `GET /api/backup/:name/header?key=`, `POST /api/backup/now {app?}`, `POST /api/backup/:name/verify {key, fileKey}` | – | |
| `POST /api/backup/:name/restore {key, fileKey, withEnv, confirm, code}`, `PUT /api/backup/storage {storage, publicKey, code}` | kode (+ nama) | |
| `GET /api/runtimes`, `POST /api/runtimes {action: "add"\|"update"\|"remove", lang, version}` | – | `{job}` |
| `GET /api/checks`, `GET /api/version` | – | |
| `GET /api/users`, `POST /api/users {username, code}`, `POST /api/users/:id/reset {code}`, `DELETE /api/users/:id {code}` | kode | kode penyiapan `{code, expiresAt}` |
| `GET /api/notifications` → `{telegram, discord, heartbeat, startedAt}`, `POST /api/notifications/test {channel, values}`, `PUT /api/notifications {values, code}` | kode untuk PUT | PUT: 202 `{startedAt}` |

`PUT /api/apps/:name/env/:key` dihapus. Env `panel` lewat rute app ditolak 400 `Ubah di Pengaturan › Notifikasi.`

- [ ] **Step 1: Tes yang gagal**

```ts
it("setiap rute bersyarat kode menolak tanpa kode, dan agent tidak dipanggil")            // loop tabel di atas
it("env dan exec: 423 { error, locked: true } sebelum dibuka; mendaftar app membuka app itu saja")
it("log app-exec: sesi lain 423 dan tidak menerima text; pemulai boleh selama berjalan, tidak setelah selesai dan terkunci; daftar pekerjaan tetap tampil")
it("dua permintaan job-get dengan id dan offset sama dalam 900 ms memanggil agent sekali")
it("audit: perintah exec lengkap tercatat; privateKey, token, secretAccessKey, fileKey, dan nilai env tidak pernah ada di tabel audit")
it("restart, rollback, dan PUT notifikasi untuk panel dicatat di audit sebelum agent dipanggil")
it("PUT /api/notifications menjawab 202 sebelum agent dipanggil; nilai tidak sah ditolak 400 tanpa memanggil agent")
it("pengguna terakhir dan diri sendiri tidak dapat dihapus; menghapus pengguna mengeluarkan sesinya dan menghapus kode penyiapannya")
it("mengganti webhook saat tunnel terbuka: alamat diumumkan sekali ke saluran baru; restart tanpa perubahan tidak mengumumkan ulang")   // sidik jari sha256 saluran di metrics
```

- [ ] **Step 2:** Implementasi; `app.ts` hanya memasang keempat modul rute. **Step 3:** Ubah semua pesan error, notifikasi, dan ringkasan harian panel menjadi baku (Global Constraints), berikut tesnya. **Step 4:** test, typecheck, lint lolos.

---

### Task 10: Rangka tampilan baru

**Files:** Create `panel/web/public/geist.woff2` + `panel/web/public/geist-OFL.txt`, `panel/web/src/ui/{dialog,controls,table,theme,jobs}.tsx`, `panel/web/src/lib/{theme-choice,restart}.ts`, `panel/tests/web/{theme,restart}.test.ts`. Modify `panel/web/src/{main,api,format,icons,styles.css,toast}`, `panel/web/index.html`, `panel/web/src/pages/{Login,Setup}.tsx`, `panel/src/http/static.ts` jika perlu. Delete `panel/web/src/theme.ts`.

**Interfaces — Produces:**
```ts
// ui/dialog.tsx — satu <dialog> per halaman; membuka yang kedua menutup yang pertama
export function Dialog(props: { title: string; children: ReactNode; actions: ReactNode; onClose: () => void; keepOpen?: boolean }): JSX.Element;
export function useConfirm(): (o: { title: string; text: string; action: string; danger?: boolean; typeName?: string; code?: boolean; run: (v: { code: string }) => Promise<void> }) => void;
export function useUnlock(app: string): { unlocked: boolean; ask: () => Promise<boolean> };
// ui/jobs.tsx — penanda di pojok, membuka Aktivitas › Proses
export function useJob(): { start: (request: Promise<{ job: JobView }>, onDone?: (job: JobView) => void) => void; running: JobView | null };
// lib/restart.ts — cek /api/health tiap 1 detik, maks 90 detik, selesai saat startedAt berbeda
export function waitForPanel(startedAt: string): Promise<"restarted" | "timeout">;
// lib/theme-choice.ts — kunci localStorage "panel-theme"; tidak ada nilai = "system"
export type ThemeChoice = "light" | "dark" | "system";
```

Rute: `/` Aplikasi, `/apps/new`, `/apps/:name/:tab?`, `/domains`, `/backups`, `/backups/storage`, `/backups/:name`, `/activity/:tab?`, `/server`, `/runtimes`, `/settings/:tab?`, `/more` (HP). Alihan: `/alerts` → `/activity`, `/audit` → `/activity/history`, `/settings/doors` → `/settings/access`.

- [ ] **Step 1:** Tes gagal: pilihan tema (tersimpan, "Ikuti sistem" menghapus kunci, nilai asing = system, localStorage melempar); `waitForPanel` (koneksi putus lalu kembali dengan `startedAt` baru; tidak pernah kembali → `timeout`; tetap `startedAt` lama → `timeout`).
- [ ] **Step 2:** Token warna, huruf, sidebar, bilah bawah < 860 px, dialog (X, Batal, Esc, klik di luar kecuali sudah ada isian atau `keepOpen`; fokus kembali; dari bawah di HP), Login dan Setup dengan gaya dan kata baru. Tema diterapkan sebelum gambar pertama tanpa skrip inline (CSP).
- [ ] **Step 3:** Pemeriksa peramban di `.superpowers/ui-check/` (tidak ikut repo): panel sungguhan + agent palsu di socket Unix + Chromium. Untuk setiap rute di 360, 800, 1280 px, terang dan gelap: tidak ada error JS, tidak ada pelanggaran CSP, tidak ada geser samping, tidak ada tombol terpotong. Dipakai ulang di Task 11–14. Tes di `panel/tests/web/` diperiksa tipenya lewat `web/tsconfig.json` (butuh tipe DOM) dan boleh mengimpor modul `engine/lib`; `tsconfig.json` utama mengecualikannya.
- [ ] **Step 4:** test, typecheck, lint, build, dan pemeriksa peramban lolos.

---

### Task 11: Halaman Aplikasi dan detail aplikasi

**Files:** Create `panel/web/src/pages/Apps.tsx`, `panel/web/src/pages/app/{Overview,Deployments,Env,Logs,Command,Settings}.tsx`, `panel/web/src/lib/{dotenv,ansi}.ts`, `panel/tests/web/{dotenv,ansi}.test.ts`. Modify `panel/web/src/pages/AppDetail.tsx`. Delete `panel/web/src/pages/Dashboard.tsx` (isinya pindah ke sini dan Task 14).

**Interfaces — Consumes:** Task 9, 10. **Produces:**
```ts
export function parseDotenv(text: string): { values: Record<string, string>; problems: { line: number; message: string }[] };
export function stripAnsi(text: string): string;
```

- [ ] **Step 1: Tes yang gagal**

```ts
it("parseDotenv: komentar, baris kosong, CRLF, 'export ', kutip tunggal/ganda, ' # komentar' hanya di luar kutip, '=' di dalam nilai, nilai kosong")
it("parseDotenv: kutip tidak ditutup/multibaris, nama tidak sah, dan nama ganda dilaporkan dengan nomor baris; $VAR disimpan apa adanya")
it("stripAnsi membuang kode warna dan \\r progres, teks lain utuh")
```

- [ ] **Step 2:** Aplikasi: peringatan hanya kalau ada, empat angka, tabel (di HP daftar) dengan saringan dan pencarian, seluruh baris dapat diklik dan difokus, menu aksi per baris, keadaan kosong yang mengarah ke Tambah aplikasi, "Menunggu deployment" untuk app tanpa deployment.
- [ ] **Step 3:** Detail: enam tab menurut rancangan bagian 9; situs statis tanpa Variabel, Log, Perintah. Judul commit dengan kode versi sebagai cadangan. Log memiliki pilihan Aplikasi atau worker. Tempel `.env` terbuka di dalam tab; ada masalah → tidak dikirim. Keluaran perintah menampilkan paling banyak 5.000 baris terakhir. Perintah memuat peringatan supaya tidak menulis kata sandi. Mulai ulang/versi sebelumnya untuk `panel` memakai `waitForPanel`; tab Variabel `panel` mengarah ke Pengaturan › Notifikasi.
- [ ] **Step 4:** test, typecheck, lint, build; pemeriksa peramban ditambah alur: buka kunci → tambah variabel → hapus variabel → jalankan perintah → hentikan → hapus aplikasi. Semua alur juga dijalankan hanya dengan keyboard.

---

### Task 12: Tambah aplikasi

**Files:** Create `panel/web/src/pages/NewApp.tsx`, `panel/web/src/lib/manifest.ts`, `panel/tests/web/manifest.test.ts`.

**Interfaces — Produces:**
```ts
export type AppForm = { type: AppType; name: string; domain: string; version: string; build: string; package: string[]; start: string; port: number | null; health: string; memory: string; shared: string[]; backup: boolean };
export function defaultsFor(type: AppType): Omit<AppForm, "name" | "domain">;
export function buildManifest(form: AppForm): Record<string, unknown>;
export const WORKFLOW: string;   // sama dengan bagian di bawah komentar engine/templates/caller-workflow.yml
```

- [ ] **Step 1:** Tes gagal: untuk setiap tipe, `buildManifest` dengan isian bawaan + port 4500 lolos `parseManifest` engine (impor langsung dari `../../../engine/lib/manifest.js`); domain kosong → tanpa kolom `domains` yang tidak sah; `backup` hanya terisi kalau ada folder tetap; `WORKFLOW` sama dengan templat engine.
- [ ] **Step 2:** Langkah 1: bahasa, nama, domain; sisanya di "Pengaturan lanjutan"; runtime yang belum ada mendapat tombol pasang. Kirim: `manifest/check` → masalah tampil di isiannya → modal kode → `POST /api/apps`.
- [ ] **Step 3:** Langkah 2: tiga secret, `deploy.json`, workflow, masing-masing dengan Salin. Kunci hanya di state React; memuat ulang menampilkan "Buat kunci baru". `host: null` → pengguna diminta mengisi IP server sendiri.
- [ ] **Step 4:** Langkah 3: tempel `.env`, lalu cek `GET /api/apps/:name` tiap 5 detik sampai deployment pertama muncul (berhasil → halaman app; gagal → pesan errornya dan tautan Deployment).
- [ ] **Step 5:** test, typecheck, lint, build; pemeriksa peramban menjalankan ketiga langkah.

---

### Task 13: Cadangan

**Files:** Create `panel/web/src/pages/{Backups,AppBackups,BackupStorage}.tsx`, `panel/web/src/lib/backup-key.ts`, `panel/tests/web/backup-key.test.ts`.

**Interfaces — Consumes:** `backup-header`, `publicKey` dari `GET /api/backup`. **Produces:**
```ts
export async function supportsX25519(): Promise<boolean>;
export async function generateKeys(): Promise<{ publicKey: string; privateKey: string }>;   // spb-pub-…, spb-priv-…
export async function fileKeyFor(privateKey: string, publicKey: string, headerBase64: string): Promise<string>;   // base64url 32 byte; Error "Kunci privat tidak cocok…"
```

- [ ] **Step 1:** Tes gagal: `generateKeys` diterima `parsePublic`/`parsePrivateKey` engine; berkas dari `encryptFile` terbuka lewat `decryptFileWithKey` dengan hasil `fileKeyFor`; kunci privat lain, kepala tanpa `SPB1`, atau panjang selain 48 byte → error; kunci privat tidak muncul di pesan error.
- [ ] **Step 2:** Tiga halaman menurut rancangan bagian 6 dan 9. Penyimpanan: Endpoint, Bucket, Access Key ID, Secret Access Key, Region (lanjutan, bawaan `auto`). Pertama kali: kunci dibuat di peramban, tombol Simpan aktif hanya setelah "Sudah tersimpan" dicentang. Peramban tanpa X25519 → perintah terminal yang setara, bukan jalur yang mengirim kunci.
- [ ] **Step 3:** test, typecheck, lint, build; pemeriksa peramban: periksa, pulihkan, atur penyimpanan. Rekam semua permintaan jaringan selama alur itu: teks `spb-priv-` tidak pernah ada.

---

### Task 14: Domain, Runtime, Kondisi server, Aktivitas, Pengaturan

**Files:** Create `panel/web/src/pages/{Domains,Runtimes,Server,Activity,More}.tsx`, `panel/web/src/pages/settings/{Access,Notifications,Users,Version}.tsx`, `panel/web/src/lib/check-links.ts`, `panel/tests/web/check-links.test.ts`. Delete `panel/web/src/pages/{Doors,Alerts,Audit}.tsx` setelah isinya pindah.

**Interfaces — Produces:** `checkLink(name: string): { to: string; label: string } | null` (nama dari `runNamedChecks`; "Backup" → `/backups/storage`, "Token DNS" → `/domains`, "Tunnel panel" → `/settings/access`; lainnya null → tampilkan `fix`).

- [ ] **Step 1:** Tes gagal untuk `checkLink`, termasuk nama yang tidak dikenal.
- [ ] **Step 2:** Lima halaman dan empat tab Pengaturan. Kondisi server memuat pembagian RAM per aplikasi, grafik yang ada sekarang, dan hasil `checks`. Konflik DNS dijelaskan di barisnya. "Pindahkan ke server ini" hanya kalau `moves` tidak kosong, menampilkan app dan sertifikat yang kurang. Aktivitas › Proses menampilkan log yang berjalan; log `app-exec` yang terkunci menampilkan tombol buka kunci. Notifikasi: uji kirim sebelum Simpan aktif; Simpan memakai `waitForPanel` lalu membandingkan `GET /api/notifications` (tidak cocok → `Panel tidak dapat dijalankan dengan nilai baru. Nilai lama telah dikembalikan.`). Kode penyiapan pengguna tampil sekali.
- [ ] **Step 3:** Cari sisa kata tidak baku dan istilah lama di `panel/src` dan `panel/web/src` (`kamu`, `nggak`, `bisa`, `kalau`, `app ` di teks pengguna, `Password`, `Browser`, `Pintu masuk`); ubah yang tampil ke pengguna.
- [ ] **Step 4:** test, typecheck, lint, build; pemeriksa peramban lengkap untuk semua rute, kelima susunan layar, dan keempat alamat lama.

---

### Task 15: Uji ujung ke ujung, dokumentasi, versi

**Files:** Modify `release/{e2e-panel,smoke-test,check-package}.sh`, `.github/workflows/ci.yml`, `README.md`, `engine/README.md`, `VERSION` (0.4.0).

- [ ] **Step 1:** Penyimpanan S3 di CI: MinIO dengan HTTPS dari CA lokal Caddy (`normalizeEndpoint` mewajibkan `https://`); `NODE_EXTRA_CA_CERTS` hanya untuk unit agent dan job di runner, lewat drop-in yang dibuat langkah CI.
- [ ] **Step 2:** `e2e-panel.sh` bagian baru, semuanya lewat HTTP panel: daftar dua app → deploy pertama lewat SSH dengan `privateKey` dari jawaban → `env-set-many` → `exec` (`printenv` nama uji) → `exec sleep` lalu hentikan → atur penyimpanan → cadangkan → periksa → pulihkan (kunci berkas dihitung skrip Node dengan WebCrypto) → hapus app pertama → **deploy app kedua tetap berhasil** → riwayat memuat judul commit.
- [ ] **Step 3:** Tambah ke CI: panel di-restart saat pekerjaan berjalan (pekerjaan selesai `ok`); app dengan `agent-access` ditolak membuka `admin.sock`; journald, `job.json`, log, dan tabel audit tidak memuat kunci, token, dan nilai env uji. Update dari 0.3: app biasa tidak di-restart. RAM diam < 100 MB.
- [ ] **Step 4:** README: tangkapan alur panel, daftar yang tetap di terminal, kunci privat cadangan tetap di peramban dan batas perlindungannya, risiko panel yang dibobol. `engine/README.md`: operasi dan dua socket.
- [ ] **Step 5:** Verifikasi penuh bersamaan: engine `npm test`; panel test, typecheck, lint, build; `node --test 'release/*.test.mjs'`; shellcheck; actionlint; build + check-package; check-public; gitleaks. Semua lolos, 0 skipped.

---

### Task 16: Review akhir, commit, gate

- [ ] **Step 1:** Review seluruh perubahan (model terkuat) dan review keamanan khusus: pemisahan socket, daftar env `panel`, kode 2FA dan bukaan, akses log `app-exec`, rahasia pekerjaan, unit `shiplite-job`/`shiplite-exec`, `.shiplite-commit`. Satu gelombang perbaikan, satu review ulang.
- [ ] **Step 2:** Satu commit di `main`: `Shiplite 0.4.0: semua dari panel`. Tidak di-push.
- [ ] **Step 3 (Gate A, izin pemilik):** push, CI hijau di kedua jalur, tag `v0.4.0-rc.1`. Push juga mengaktifkan workflow deploy baru untuk semua repo app (`@main`), sebelum server diperbarui; server 0.3 menerimanya.
- [ ] **Step 4 (Gate B, izin pemilik):** periksa pemilik `authorized_keys` di server (baca saja). Update: `… | sudo bash -s -- --version v0.4.0-rc.1 install`. Cek: semua app tidak ter-restart, domain + Access normal, `periksa` 0 masalah, kedua socket aktif. Lalu dari panel: daftar app uji, isi env, deploy, jalankan perintah, periksa satu cadangan sungguhan, hapus app uji, deploy ulang satu app nyata. Pemilik mencoba sendiri di HP.
- [ ] **Step 5 (izin pemilik):** tag `v0.4.0`.

### Kembali ke 0.3 kalau Gate B gagal

1. Pastikan tidak ada pekerjaan berjalan: `systemctl list-units 'shiplite-job-*'` kosong.
2. Matikan socket admin: `sudo systemctl disable --now shiplite-admin.socket`.
3. Pasang paket 0.3: `curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.3.0-rc.1/shiplite-install.sh | sudo bash -s -- --version v0.3.0-rc.1 install`. Installer memasang ulang panel 0.3, yang memakai `agent.sock`; keanggotaan grup `platform-agent` tidak pernah dicabut.
4. Cek: `sudo shiplite version`, `sudo shiplite periksa`, lalu buka panel. Tabel baru di database panel dan folder `/var/lib/shiplite/jobs` diabaikan 0.3. App yang didaftarkan lewat 0.4 tetap berjalan.
