# Shiplite Fase 2c: Ruang — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Beberapa orang yang saling percaya memakai satu server, masing-masing dengan aplikasi, sambungan, jatah, dan notifikasinya sendiri, tanpa dapat melihat milik yang lain dari panel.

**Architecture:** Engine menyimpan daftar ruang dan pemilik setiap aplikasi, dan menolak permintaan yang ruangnya tidak cocok. Sambungan per ruang memakai kode yang ada dengan `paths` yang diganti (`spacePaths`), jadi modul GitHub, DNS, dan cadangan tidak mengenal ruang. Panel menyimpan peran dan keanggotaan, dan setiap rutenya wajib menyebut lingkup. Batas RAM, swap, CPU, dan proses memakai *slice* systemd.

**Tech Stack:** Node 24 ESM + `node --test` (engine, tanpa dependensi npm), TypeScript + Hono + React 19 + react-router 8 + vitest + biome (panel), CSS biasa, bash, systemd 255, Caddy 2.

**Spec:** `docs/roadmap/2026-12-23-fase-2c-ruang.md` ("rancangan"; nomor bagian di bawah merujuk ke sana, termasuk hasil pembuktiannya). Rilis: `v0.6.0`.

## Global Constraints

- Satu commit di `main` setelah semua task dan review selesai. Task tidak membuat commit, branch, atau push. Push, tag, dan server produksi hanya dengan izin pemilik.
- Repo publik: tidak ada IP server atau domain pribadi. Test memakai IP RFC 5737 dan `*.example.com`; `node release/check-public.mjs` harus mencetak `check-public: bersih`.
- Engine tanpa dependensi npm, `// @ts-check` + JSDoc. Panel tanpa dependensi runtime baru. CSP umum tidak dilonggarkan.
- **Server dengan satu ruang berperilaku persis seperti 0.5:** tes yang ada lolos tanpa diedit, kecuali yang memeriksa isi unit systemd atau bentuk permintaan ke agent. Setiap pengecualian dicatat di ledger beserta alasannya.
- Kata "ruang" tidak tampil di panel selama hanya ada satu ruang, kecuali tombol **Pakai server ini bersama**.
- Nama, domain, log, dan pesan galat ruang lain tidak pernah sampai ke anggota. Milik ruang lain dijawab 404, sama seperti yang tidak ada.
- Rahasia tidak pernah masuk journald, argumen proses, `job.json`, log pekerjaan, audit, atau pesan error.
- Penamaan di kode (variabel, komentar, nama berkas, nama tes, rute, perintah): bahasa Inggris. Teks untuk pengguna: Indonesia baku. Istilah tetap: **ruang**, **pengelola server**, **anggota**, **jatah**, **bekukan**, **cairkan**.
- Gaya netral shadcn; warna hanya dari logo dan status. Tidak ada daftar panjang jika semuanya normal.
- RAM terpakai saat diam < 100 MB; tidak ada layanan baru yang hidup terus.
- Perintah npm hanya skrip di dalam `panel/`. Installer, bootstrap, dan e2e hanya dijalankan di container.
- `deploy.yml` tidak diubah.

## Review Focus

1. **Aplikasi dihapus lalu nama yang sama didaftarkan ruang lain:** grafik, riwayat, peringatan, status cadangan, kunci buka variabel, dan log lama tidak terbawa ke pemilik baru. (Task 3, 7)
2. **Keanggotaan dicabut saat orangnya sedang membuka panel** atau menjalankan perintah: permintaan berikutnya ditolak, dan log perintah itu tidak dapat dibaca lagi. (Task 6)
3. **`spaces.json` rusak atau `app.json` menyebut ruang yang tidak ada:** engine menolak dengan pesan jelas; aplikasi itu tidak pernah jatuh ke ruang utama. (Task 2)
4. **Pindah, bekukan, atau hapus yang terputus di tengah** (server mati, pekerjaan dihentikan): diulang sampai selesai, tanpa aplikasi yang berada di dua ruang atau tidak bertuan. (Task 9)
5. **Dua tab dengan ruang berbeda:** menyimpan token Cloudflare di tab A tidak pernah masuk ke ruang tab B. (Task 6, 10)

## Keputusan pelaksana (di luar rancangan, supaya bisa dibantah)

- Ruang utama ber-`id` `main`; ruang lain satu huruf `s` diikuti 5 huruf atau angka acak, dan tidak pernah dipakai ulang.
- **Permintaan panel menyebut `spaces`:** daftar ruang yang boleh, atau `"*"` untuk urusan server. Dengan `"*"`, engine menolak semua operasi yang membuka satu aplikasi. Jadi larangan bagi pengelola juga ditegakkan engine, bukan hanya panel.
- Permintaan tanpa `spaces` (panel 0.5 saat pembaruan setengah jalan) hanya diterima selama hanya ada ruang utama.
- Aplikasi `panel` memiliki ruang semu `"panel"`, dengan sambungan milik ruang utama. Panel menyertakannya di `spaces` hanya bagi pengelola yang ruang aktifnya ruang utama, jadi tampilan pemilik tunggal tetap sama seperti 0.5.
- Operasi `list` dengan `"*"` mengembalikan ringkasan lengkap dan hanya dipakai pemantau di dalam panel. Yang dikirim ke pengelola untuk ruang lain hanya jawaban `space-list`.
- Batas proses 512 per ruang. Bobot CPU 100 untuk setiap ruang. Swap dibagi menurut perbandingan jatah RAM.
- Aplikasi situs statis di ruang beku dijawab 503 oleh Caddy, begitu juga domain aplikasi lain di ruang itu.
- Kode sekali pakai untuk anggota baru menyimpan peran dan ruangnya di server, bukan di dalam kode.
- Data notifikasi ruang (token bot, webhook) disimpan di basis data panel. Basis data itu ikut dicadangkan ke penyimpanan ruang utama, jadi pengelola secara teknis dapat membacanya. Panduan menyebutnya.
- Ringkasan harian tetap satu, untuk pengelola.
- Perbaikan lebar halaman Panduan (2026-12-23) ikut rilis ini jika belum dirilis lebih dahulu.

## File Structure

| File | Tanggung jawab |
|---|---|
| `engine/lib/spaces.js` (baru) | Baca dan tulis `spaces.json`; ruang sebuah aplikasi; `spacePaths`; pemeriksaan `spaces` permintaan |
| `engine/lib/space-units.js` (baru) | Slice systemd, `20-space.conf`, ukuran jatah, pemakaian RAM, CPU, dan disk |
| `engine/lib/space-domains.js` (baru) | Aturan domain antarruang dan pengecualiannya |
| `engine/lib/space-admin.js` (baru) | Pindahkan, bekukan, cairkan, hapus |
| `engine/systemd/app@.service`, `engine/lib/{render,workers}.js` | Isolasi folder dan proses |
| `engine/lib/{agent,agent-admin,jobs,deploy,app-admin,backup,backup-admin,dns-admin,github-admin,github-setup,doctor,cli,system}.js` | Integrasi |
| `panel/src/http/scopes.ts` (baru) | Lingkup setiap rute dan penegakannya |
| `panel/src/http/spaces.ts` (baru) | Rute ruang, anggota, jatah |
| `panel/src/{store,agent,notify}.ts`, `panel/src/monitor/*` | Peran, keanggotaan, saluran per ruang, tujuan peringatan |
| `panel/web/src/lib/space.ts`, `ui/space-switcher.tsx`, `pages/spaces/*`, `pages/Usage.tsx` (baru) | Ruang aktif, pemilih, halaman pengelola, pemakaian |
| `release/e2e-spaces.sh` (baru), `release/e2e-upgrade.sh`, `.github/workflows/ci.yml` | Uji tiga ruang dan pembaruan |

**Urutan:** Task 1 berdiri sendiri. Task 2 → 5 dan 8, 9 (engine) berurutan. Task 6 sesudah 2; Task 7 sesudah 6. Task 10 → 12 (web) sesudah 6. Task 13 dan 14 terakhir.

---

### Task 1: Isolasi folder dan proses

**Files:** Modify `engine/systemd/app@.service`, `engine/lib/{render,workers}.js`, `engine/README.md`. Test: `render.test.js`, `exec-sandbox.test.js`, `deploy.test.js`.

**Interfaces — Produces:** `isolationLines(app)` di `render.js` untuk drop-in worker (dipakai lagi Task 5). `app@.service` memuat `ProtectProc=invisible`, `TemporaryFileSystem=/srv/apps:ro`, `BindReadOnlyPaths=/srv/apps/%i`. Drop-in worker memuat hal yang sama dengan path aplikasinya. `appCommandArgs` memakai `BindPaths=<folder aplikasi>`, karena `release` dapat menulis ke folder rilisnya.

- [ ] **Step 1: Tes yang gagal**
```js
it("app unit, worker drop-in, release and exec all hide /srv/apps and other users' processes")
it("release and exec keep the app folder writable where file permissions allow it; service and worker get it read-only")
it("the panel's own unit starts with the same rules")
```
- [ ] **Step 2:** Implementasi; `npm test` di `engine/` lolos.
- [ ] **Step 3:** Di container systemd, dengan aplikasi Node, PHP (termasuk Laravel dengan migrasi), Python, Go, Rust, dan Bun: deploy, `release`, perintah, worker, mulai ulang, dan kembali ke versi sebelumnya berhasil. Satu aplikasi yang membaca `/srv/apps/<lain>` mendapat `ENOENT`, dan `/proc` hanya berisi prosesnya sendiri.

---

### Task 2: Daftar ruang dan kepemilikan

**Files:** Create `engine/lib/spaces.js`, `engine/test/spaces.test.js`. Modify `engine/lib/{system,registry,app-admin}.js`.

**Interfaces — Produces:**
```js
export const MAIN_SPACE = "main";
/** @typedef {{ memoryMb: number, diskMb: number }} SpaceLimits */
/** @typedef {{ id: string, name: string, createdAt: string, frozen: boolean, limits: SpaceLimits | null }} Space */
export function readSpaces(paths)                         // Space[]; no file = only main, named "Utama"; broken file = DeployError with its path
export async function createSpace(ctx, { name, limits })  // → Space
export async function updateSpace(ctx, id, patch)         // name, frozen, limits
export const PANEL_SPACE = "panel";                       // not in readSpaces; spacePaths(PANEL_SPACE) = main's paths
/** @returns {string} PANEL_SPACE for the panel app; unknown space = DeployError, never main */
export function spaceOf(paths, app)
/** Same paths, but githubConfig, githubPending, dnsConfig, backupConfig, backupKept and backupState of that space. main = unchanged. */
export function spacePaths(paths, id)
export const inSpace = (ctx, id) => ({ ...ctx, paths: spacePaths(ctx.paths, id) })
// system.js: paths.spaces = /etc/shiplite/spaces.json (root 600), paths.spacesDir = /etc/shiplite/spaces,
//            paths.spacesState = /var/lib/shiplite/spaces, paths.spacesLock
// registry.js: createAppAccount(ctx, name, { …, space }) writes `space` to app.json; readAppOrigin is unchanged
```
Nama ruang: 1–40 karakter tanpa karakter kontrol, unik tanpa membedakan huruf besar. Paling banyak 20 ruang.

- [ ] **Step 1: Tes yang gagal**
```js
it("without spaces.json there is one space, and nothing is written to disk by reading")
it("an app without `space` belongs to main; the panel app belongs to PANEL_SPACE, whatever its app.json says")
it("an unknown space in app.json, or a broken spaces.json, is refused and never becomes main")
it("spacePaths(main) equals paths; another space changes exactly six paths")
it("ids are never reused, also after a space is removed")
it("registering a name used in another space says only that the name is taken on this server")
it("re-registering a removed app's folder from another space is refused unless its data was purged")
it("two concurrent createSpace calls both survive")
```
- [ ] **Step 2:** Implementasi. Berkas ditulis lewat berkas sementara di dalam `spacesLock`. Aplikasi yang dihapus tanpa datanya kehilangan `app.json`, jadi `removeApp` menyimpan ruangnya di `state.json`; folder lama itu tetap milik ruang asalnya.
- [ ] **Step 3:** Tes lolos, termasuk semua tes lama.

---

### Task 3: Pemeriksaan ruang di agent dan pekerjaan

**Files:** Modify `engine/lib/{agent,agent-admin,jobs}.js`, `engine/bin/shiplite-agent`, `engine/systemd/shiplite-agent@.service`. Test: `agent.test.js`, `agent-admin.test.js`, `jobs.test.js`, create `engine/test/space-scope.test.js`.

**Interfaces — Produces:**
```js
// agent.js — every operation declares one scope; the table is the only place that decides
/** "app": req.name must be in one of req.spaces. "space": exactly one space, the handler gets inSpace(ctx, id).
 *  "server": only spaces "*". "any": list-like, the answer is filtered. */
export const OPERATION_SCOPES   // Record<operation, "app" | "space" | "server" | "any">
// answer for something outside the caller's spaces, identical to a missing app:
{ ok: false, code: "not-found", error: "aplikasi tidak ditemukan" }
// jobs.js: JobRecord.space: string | null (null = server); listJobs(ctx, spaces)
// new operation "space-list" ("server"): Space & { apps: { name, status, domains, memory }[] }
```

- [ ] **Step 1: Tes yang gagal**
```js
it("every operation has a scope; an operation without one makes this test fail")
it("matrix: for every app operation, own space passes, another space and '*' get not-found")   // generated from the table
it("space operations need exactly one space and only touch that space's files")
it("list with '*' covers every space and names each app's space; space-list has only name, status, domains and memory")
it("a request without spaces works only while main is the only space")
it("the panel app is reachable only when spaces contains 'panel'; '*' opens no app, the panel included")
it("agent.sock: the caller's space comes from the uid in SHIPLITE_PEER; an unknown uid is refused")
it("jobs of another space are absent from job-list and not-found in job-get and job-stop")
it("app-exec runs next to a backup and next to another space's command; a second one in the same space is refused")
it("a heavy job refused because of another space does not name that app or its type")
it("job-get and exec logs of a removed app are not-found for a new owner of the same name")
```
- [ ] **Step 2:** Implementasi. `shiplite-agent@.service` mendapat `Environment=SHIPLITE_PEER=%i`. `whileIdle` tetap satu untuk pekerjaan berat; `app-exec` memakai kunci per ruang dan tetap memeriksa pekerjaan yang mengubah aplikasi yang sama.
- [ ] **Step 3:** `inSpace` diterapkan di satu tempat, sebelum handler dipanggil. Tes: `grep` di `engine/lib/agent-admin.js` tidak menemukan pembacaan config tanpa ctx ruang.

---

### Task 4: Sambungan, DNS, dan cadangan per ruang

**Files:** Modify `engine/lib/{deploy,dns-admin,dns-modes,app-admin,backup,backup-admin,github-admin,github-setup,panel,doctor,jobs}.js`. Create `engine/lib/space-domains.js`, `engine/test/{space-domains,space-connections}.test.js`.

**Interfaces — Produces:**
```js
/** @returns {string | null} a reason for the user that names no other app or space */
export function domainClash(paths, app, domain)          // same, parent or child of a domain in another space, www. of redirect_www included
export async function allowDomain(ctx, domain, spaceId)  // exception, stored in spaces.json; operation "space-domain-allow" ("server")
```

- [ ] **Step 1: Tes yang gagal**
```js
it("same domain, parent and child of another space are refused; siblings and the own space are allowed")
it("the rule holds in manifest-check, deploy, rollback, domain-mode and domain-check")
it("conflicts with another space's domain or port do not name that app")
it("deploy, dns-sync and prune use the token of the app's space; a space without a token never uses main's")
it("three spaces, three buckets, three keys: every object goes to its own bucket; an unreachable one does not stop the others")
it("the nightly backup reports success and failure per space; app and space results do not mix")
it("github-finish accepts a state only in the space that started it")
it("one repository for two spaces: refused without naming the other app")
it("periksa shows one line per space that has a problem, and no line per healthy space")
```
- [ ] **Step 2:** Implementasi. Domain panel memakai token ruang utama. `backup-run` dari timer berjalan untuk setiap ruang yang memiliki penyimpanan.
- [ ] **Step 3:** Tes lama `dns`, `backup`, dan `github` lolos tanpa diedit.

---

### Task 5: Jatah dan pemakaian

**Files:** Create `engine/lib/space-units.js`, `engine/test/space-units.test.js`. Modify `engine/lib/{deploy,workers,spaces,backup-admin}.js`, `engine/setup/install.sh`.

**Interfaces — Produces:**
```js
/** shiplite-<id>.slice for every space (MemoryMax, MemorySwapMax, CPUWeight=100, TasksMax=512; main without limits = no memory lines),
 *  and app@<app>.service.d/20-space.conf + the same for workers. Idempotent; restarts nothing. */
export async function syncSpaceUnits(ctx)
export function suggestLimits({ memTotalMb, diskTotalMb, spaces })   // reserve 550 MB RAM and 20% disk, then split evenly
/** @returns {{ space, memoryMb, cpuUsec, diskMb, diskAt, limits, pendingRestart: string[] }[]} */
export function readSpaceUsage(ctx)
export async function measureDisk(ctx, id)                            // du, low priority, stored in spacesState
export function checkDiskQuota(ctx, id)                               // DeployError from 100%
```
Operasi: `space-usage` ("any"), `space-limits` ("server"). `appCommandArgs` memakai `--slice=`.

- [ ] **Step 1: Tes yang gagal**
```js
it("one space without limits: apps are in shiplite-main.slice, with no memory limit")
it("changing limits rewrites the slice and reloads systemd, without restarting an app")
it("release, exec and workers run in the app's slice")
it("suggestLimits: 1, 2 and 4 GB for 1 to 5 spaces; never below 128 MB, and says so when it does not fit")
it("deploy, restore and register are refused from 100% disk with used and allowed size; rollback and restart are not")
it("an app or worker started before the update is listed in pendingRestart until it is restarted; the worker's 20-space.conf also carries isolationLines")
it("a manifest memory above the space's quota is a warning in the deploy log")
```
- [ ] **Step 2:** Implementasi. `install.sh` memanggil `shiplite space sync` setelah unit dipasang. Penghapusan aplikasi membersihkan `20-space.conf`.
- [ ] **Step 3:** Di container: ulangi pembuktian RAM (250 MB, permintaan 400 MB) dan CPU (1 CPU, tiga program sibuk) lewat perintah yang sebenarnya; tetangga menjawab, dan mendapat sedikitnya 40% CPU.

---

### Task 6: Peran, keanggotaan, dan lingkup rute panel

**Files:** Create `panel/src/http/scopes.ts`, `panel/src/http/spaces.ts`, `panel/tests/{scopes,spaces}.test.ts`. Modify `panel/src/store.ts`, `panel/src/agent.ts`, `panel/src/http/*.ts`, `panel/src/cli/setup-code.ts`, `panel/tests/panel.ts`.

**Interfaces — Produces:**
```ts
type Role = "manager" | "member";
type Scope = "public" | "self" | "space" | "app" | "manager";
// scopes.ts — the only way to add an API route; Hono's own app.get/post is not used for /api/* any more
export function route(app: PanelApp, scope: Scope, method: Method, path: string, handler: Handler): void;
// context: c.get("role"), c.get("spaces"): string[]; c.get("space"): string   (scope "space": header X-Space, must be a membership)
// store: users.role; memberships(user_id, space); setup_grants(code_id, role, space); audit.space; github_states.space
store.setMembership / removeMembership / membershipsOf(userId) / membersOf(space) / countManagers()
```
`GET /api/session` ditambah `{ role, spaces: { id, name, frozen }[], shared: boolean }`. Rute baru, semuanya `manager` dan mencatat audit; yang mengubah meminta kode 2FA:
`GET /api/spaces`, `POST /api/spaces`, `PATCH /api/spaces/:id`, `POST /api/spaces/:id/members`, `DELETE /api/spaces/:id/members/:userId`, `PUT /api/spaces/limits`, `POST /api/spaces/:id/{freeze,unfreeze,remove}`. Lingkup `space`: `GET /api/usage`. Lingkup `app`: `POST /api/apps/:name/move`.

- [ ] **Step 1: Tes yang gagal**
```ts
it("every /api route has a scope, and the access matrix has a row for it")           // reads app.routes
it("matrix: manager, member of the space, member of another space, no session")      // expected status for every route
it("a manager who is not a member gets 404 for variables, logs, commands and backups of that space")
it("X-Space of a space the user is not in: 404; missing with one membership: that one; missing with two: 400")
it("overview, metrics, certificates, alerts, jobs, audit and domains contain nothing of another space")
it("removing a membership closes unlocks and running command logs at the next request")
it("existing users become managers and members of main exactly once; a user added later as member stays a member")
it("the last manager cannot be removed or demoted, also with two requests at the same time")
it("a setup code grants the role and space stored with it, not what the request says")
it("resetting someone else's account is audited in each of their spaces")
it("old audit rows without a space are visible to managers only")
it("a member cannot create users, change doors, runtimes, limits or the panel's variables")
```
- [ ] **Step 2:** Implementasi. Kode `not-found` dari agent menjadi 404. Jawaban yang dipakai bersama (`share.ts`) memakai ruang sebagai bagian kuncinya.
- [ ] **Step 3:** `git grep -nE 'app\.(get|post|put|patch|delete)\("/api' panel/src/http` kosong; tes lolos.

---

### Task 7: Notifikasi dan pemantauan per ruang

**Files:** Modify `panel/src/monitor/{monitor,store,messages}.ts`, `panel/src/{notify,store,index}.ts`, `panel/src/http/{settings,connections,app}.ts`. Test: `monitor.test.ts`, `settings.test.ts`.

**Interfaces — Produces:**
```ts
// store: space_channels(space, channel, values_json); saved without a restart. The server's channels stay in the panel's variables.
channelsFor(space: string | null): Channel[]     // null = server; main falls back to the server's channels
// monitor/store: alerts.space, outbox.space, app_samples rows are removed when an app leaves (removed or moved to another owner)
type Audience = "space" | "manager" | "both";    // one table: alert kind → audience, as in the design's section 4
```

- [ ] **Step 1: Tes yang gagal**
```ts
it("audience table: every alert kind has one; a new kind without one fails to compile")
it("an app alert goes only to its space; a server alert only to the server's channels; a new panel address to every space")
it("quota from 90%: the space and the manager; closes below 85%")
it("a space without channels: the alert is still visible in the panel and nothing is sent elsewhere")
it("one space's broken bot token does not delay the others")
it("saving a space's channels does not restart the panel, and the token is never returned")
it("an app removed and registered again by another space starts with empty charts and no open alerts")
it("adding a manager to a space, or resetting a member's account, sends a message to the channels of the spaces concerned")
it("a runtime update tells every space whose apps are restarted, with only its own app names")
```
- [ ] **Step 2:** Implementasi, lalu ukur RAM panel dengan tiga ruang: tambahan di bawah 5 MB.

---

### Task 8: Pindahkan aplikasi

**Files:** Create `engine/lib/space-admin.js`, `engine/test/space-admin.test.js`. Modify `engine/lib/{jobs,agent-admin}.js`.

**Interfaces — Produces:**
```js
/** What will change, shown before the user agrees. */
export async function planMove(ctx, app, to)   // → { repo: "kept" | "unlinked", domains: { domain, mode: "kept" | "manual" }[], backups: "kept-at-old" | "none", diskOk: boolean }
export async function moveApp(ctx, app, to)    // job "app-move"; restarts the app once, into the new slice
```
Operasi `space-move-plan` dan pekerjaan `app-move` memerlukan **kedua** ruang di `spaces`, atau `"*"` jika ruang asalnya beku.

- [ ] **Step 1: Tes yang gagal**
```js
it("data, variables, history and the deployment key stay; the next deployment works")
it("the repository link is kept only when the target's GitHub App can open it; its secrets are not touched")
it("domains become manual when the target's Cloudflare does not have the zone; no record is deleted")
it("the next backup uses the target's storage and key; the old backups stay listed nowhere and are mentioned in the log")
it("refused: full target, frozen target, a domain clash in the target, only one of the two spaces")
it("interrupted at every step, then run again: exactly one owner, and the app runs")
```
- [ ] **Step 2:** Implementasi. `space` di `app.json` ditulis satu kali, sesudah semua pemeriksaan dan sebelum mulai ulang.

---

### Task 9: Bekukan, cairkan, dan hapus ruang

**Files:** Modify `engine/lib/{space-admin,deploy,render,jobs,spaces}.js`. Test: `space-admin.test.js`, `render.test.js`, `deploy.test.js`.

**Interfaces — Produces:** pekerjaan `space-freeze`, `space-unfreeze`, `space-remove` dengan `args: { space, withoutBackup: boolean }`.

- [ ] **Step 1: Tes yang gagal**
```js
it("freeze: services and workers stop and stay stopped after a reboot; sites answer 503; data and backups remain")
it("a frozen space refuses deploy, restart, rollback, exec and register; reading, logs and backup-list still work")
it("unfreeze starts what ran before; an app that fails to start is named and does not stop the others")
it("remove: a last backup first; when it fails or there is no storage, nothing is deleted without withoutBackup")
it("remove deletes apps, connections, stored state, slice and files of that space only")
it("the main space cannot be frozen or removed")
it("interrupted freeze or remove: running it again finishes it")
```
- [ ] **Step 2:** Implementasi. Tanda `frozen` ditulis sebelum layanan pertama dihentikan, supaya deployment yang bersamaan ditolak.

---

### Task 10: Pemilih ruang, menu, dan halaman anggota

**Files:** Create `panel/web/src/lib/space.ts`, `ui/space-switcher.tsx`, `pages/Usage.tsx`, `panel/tests/web/space.test.ts`. Modify `api.ts`, `main.tsx`, `ui/shell.tsx`, `pages/{Apps,NewApp,Activity,More,Settings}.tsx`, `styles.css`, `.superpowers/ui-check/*`.

**Interfaces — Consumes:** `GET /api/session` dan rute Task 6. **Produces:** `menuFor(session): MenuItem[]`; setiap permintaan API membawa `X-Space` dari ruang aktif tab itu (`sessionStorage`, cadangan `localStorage`).

- [ ] **Step 1: Tes yang gagal**
```ts
it("menuFor: one space looks exactly like 0.5; a member has no Server group; a manager also has Ruang")
it("two tabs keep their own active space; a space the user lost falls back to the first one")
it("opening an app of another own space switches to that space")
it("usage words: below 90% neutral, from 90% a warning, from 100% what is refused and what to do")
```
- [ ] **Step 2:** Pemilih ruang di bawah logo, hanya untuk dua ruang atau lebih. Halaman **Pemakaian** menampilkan RAM, CPU, dan disk terhadap jatah, serta aplikasi yang perlu dimulai ulang. Runtime yang belum terpasang menampilkan "Minta pengelola memasang …" bagi anggota. Ruang beku menampilkan satu pemberitahuan di semua halaman.
- [ ] **Step 3: Alur pemeriksa** di 360, 800, dan 1280 px, terang dan gelap: pemilik tunggal, anggota satu ruang, anggota dua ruang, ruang beku, jatah penuh. 0 masalah.

---

### Task 11: Halaman Ruang untuk pengelola

**Files:** Create `panel/web/src/pages/spaces/{Spaces,Space,ShareServer,MemberDialogs,RemoveSpace}.tsx`, `panel/web/src/lib/space-words.ts`, `panel/tests/web/space-words.test.ts`. Modify `pages/settings/Users.tsx`, `main.tsx`.

- [ ] **Step 1: Tes yang gagal** untuk kata dan perhitungan: usulan jatah, jumlah jatah melebihi RAM server, akibat setiap pilihan keluar, dan ringkasan pemakaian.
- [ ] **Step 2: Mulai berbagi.** Pengaturan › Pengguna › **Pakai server ini bersama**: batas kepercayaan dalam tiga kalimat, nama ruang baru, nama pengguna, usulan jatah, lalu kode sekali pakai. Jika Access aktif, email anggota diingatkan.
- [ ] **Step 3: `/spaces`:** satu baris per ruang berisi anggota, pemakaian terhadap jatah, dan status. `/spaces/:id`: aplikasi (nama, status, domain, pemakaian, tanpa tautan ke isinya), anggota, jatah, pengecualian domain, bekukan, hapus. Halaman Runtime menyebut jumlah aplikasi per ruang yang akan dimulai ulang sebelum pembaruan disetujui.
- [ ] **Step 4: Anggota keluar:** masih ada anggota lain → hapus keanggotaan dan ingatkan soal sambungan; anggota terakhir → bekukan, pindahkan, atau hapus. Menghapus meminta nama ruang diketik.
- [ ] **Step 5: Alur pemeriksa:** berbagi pertama kali, tambah anggota ke ruang yang ada, jatah melebihi RAM, keluar dengan ketiga pilihan, hapus tanpa penyimpanan cadangan. 0 masalah.

---

### Task 12: Sambungan, cadangan, dan pindahkan di panel

**Files:** Modify `pages/{Connections,Domains,Backups,AppDetail}.tsx`, `pages/connections/Notifications.tsx`, `pages/app/Settings.tsx`, `lib/{audit-words,job-start,dns-words}.ts`. Test: tes web terkait.

- [ ] **Step 1:** **Sambungan** dan **Langkah awal** menampilkan milik ruang aktif; langkah yang dilewati disimpan per ruang. Tab Notifikasi: ruang selain utama menyimpan tanpa memulai ulang panel; saluran server, Healthchecks.io, dan Access hanya tampil bagi pengelola di ruang utama.
- [ ] **Step 2:** Pengaturan aplikasi › **Pindahkan ke ruang lain** (hanya jika memiliki dua ruang), dengan akibat dari `planMove` sebelum disetujui.
- [ ] **Step 3:** Kata untuk semua aksi audit dan pekerjaan baru; tes memastikan tidak ada yang tampil sebagai kode mentah.
- [ ] **Step 4: Alur pemeriksa:** Langkah awal di ruang baru, simpan notifikasi ruang, pindahkan dengan ikatan repositori yang lepas. 0 masalah.

---

### Task 13: Terminal, dokumentasi, uji ujung ke ujung

**Files:** Modify `engine/lib/{cli,doctor}.js`, `README.md`, `engine/README.md`, `panel/web/src/pages/guide/topics.tsx`, `VERSION` (`0.6.0`), `.github/workflows/ci.yml`, `release/{e2e-upgrade,e2e-apps}.sh`. Create `release/e2e-spaces.sh`. Test: `cli.test.js`, `guide.test.ts`.

- [ ] **Step 1: CLI**, dengan tes: `space list | add | rename | limit | freeze | unfreeze | remove | move | sync`, dan `--space <nama atau id>` pada `register`, `dns-*`, `backup-*`, `github-*`. Tanpa `--space` = ruang utama. `list` mendapat kolom **RUANG** hanya jika ada lebih dari satu.
- [ ] **Step 2: `e2e-spaces.sh`** di server dengan tiga ruang dan tiga orang, masing-masing dengan GitHub tiruan, Cloudflare tiruan, dan bucket MinIO sendiri:
  1. setiap orang men-deploy aplikasinya dari panel; kredensial yang terpakai hanya miliknya;
  2. setiap orang mencoba setiap rute terhadap aplikasi orang lain: 404, tanpa nama aplikasi itu di jawaban;
  3. dari dalam aplikasi: kode, variabel, data, dan proses aplikasi lain tidak terbaca;
  4. satu ruang menghabiskan RAM dan CPU; dua lainnya tetap menjawab;
  5. bekukan, mulai ulang server tiruan (`daemon-reexec` dan target), cairkan, pindahkan, keluar, hapus;
  6. pemindaian rahasia seperti langkah 19 `e2e-apps.sh`; RAM diam < 100 MB.
- [ ] **Step 3: `e2e-upgrade.sh`** dari `v0.5.0` (atau rilis uji 0.5 terakhir jika itu belum ada): aplikasi tidak dimulai ulang, semua pengguna menjadi pengelola, sambungan tetap; kembali ke 0.5 dengan satu ruang dan dengan ruang kedua yang beku; perbarui lagi.
- [ ] **Step 4: Panduan** "Berbagi server" (memulai, menambah anggota, jatah, anggota keluar, batas kepercayaan). README: bagian yang sama, dan langkah kembali ke 0.5.

---

### Task 14: Review akhir, commit, gate

- [ ] **Step 1:** Review menyeluruh dan **review keamanan terpisah** untuk pemisahan ruang: anggota yang berniat jahat dengan sesi sah, aplikasi yang berniat jahat, dan panel yang salah menyebut ruang. Satu gelombang perbaikan, lalu semua pemeriksaan pada kode akhir.
- [ ] **Step 2:** Satu commit di `main`: `Shiplite 0.6.0: satu server untuk beberapa orang`. Tidak di-push.
- [ ] **Step 3 (Gate A, izin pemilik):** push `main`, CI, tag `v0.6.0-rc.1`.
- [ ] **Step 4 (Gate B, izin pemilik):** cadangkan semua aplikasi, perbarui server, lalu mulai ulang setiap aplikasi satu per satu supaya isolasinya berlaku. Pemilik membuat ruang kedua dengan akun GitHub lain, men-deploy satu aplikasi, dan memeriksa bahwa akun anggota tidak melihat aplikasi pemilik. Tampilan diperiksa dari HP.
- [ ] **Step 5 (izin pemilik):** tag `v0.6.0`.

### Kembali ke 0.5 jika Gate B gagal

1. Pastikan tidak ada pekerjaan berjalan.
2. Jika ada ruang selain utama: bekukan, lalu hapus akun anggotanya. Di 0.5 setiap akun memiliki kuasa penuh.
3. Pasang paket 0.5. Data ruang diabaikan dan tetap ada; batas RAM yang sudah terpasang tetap berlaku.
4. Jangan men-deploy aplikasi dari ruang yang dibekukan: 0.5 akan menyalakannya lagi.
