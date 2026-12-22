# Shiplite Fase 1 (Pasang dan masuk) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Dari VPS kosong sampai login ke dashboard dengan satu perintah, tanpa domain: installer satu baris, panel di `https://<IPv4>` dengan sertifikat Let's Encrypt, setup admin di browser, Cloudflare Access opsional, dan `sudo shiplite periksa`.

**Architecture:** Engine menyimpan status pintu panel di `/etc/shiplite/panel.json` lalu menurunkannya menjadi tiga hal: situs Caddy `/etc/caddy/sites/_panel.caddy` (pintu domain dan pintu IP, masing-masing menimpa header `X-Shiplite-Entry`), `default_sni` di `/etc/caddy/global.d/panel.caddy`, dan `doors.json` yang dibaca panel. Panel menentukan pintu dari header itu, membaca ulang `doors.json` saat berubah (tanpa restart), dan hanya mewajibkan Access di pintu domain. Admin pertama dibuat lewat kode setup sekali pakai yang dibuat oleh CLI panel dan dicetak installer.

**Tech Stack:** Node 24 (engine: ESM `// @ts-check`, `node --test`, tanpa dependency; panel: Hono + React + Vite + Vitest, `node:sqlite`, zod), Bash + shellcheck, systemd, Caddy 2.11, GitHub Actions.

**Spec:** `docs/roadmap/2026-12-21-fase-1-pasang-dan-masuk.md`

## Global Constraints

- Engine tetap **tanpa dependency npm**. Panel: satu dependency baru, `qrcode-generator` versi persis `2.0.4` (MIT) sebagai devDependency, hanya dipakai web dan ikut dibundel Vite.
- Ubuntu 24.04 x86_64, IPv4. Server tidak build dan tidak butuh `git`/Docker.
- RAM terpakai Caddy + panel saat diam **< 100 MB** (`release/smoke-test.sh`); tidak boleh naik karena fase ini.
- Repo publik: hanya IP contoh RFC 5737 (`203.0.113.x`, `198.51.100.x`, `192.0.2.x`), domain contoh `example.com`/`.test`, tanpa nilai pribadi pemilik (aturannya di `release/check-public.mjs`). `node release/check-public.mjs` harus bersih.
- Format beku tidak diganti: `"server-platform backup v1"`, `SPB1`, `spb-pub-`, `spb-priv-`; komentar DNS `server-platform:` tetap dikenali.
- Pesan, UI, dan README berbahasa Indonesia.
- Panel tetap hanya mendengar di `127.0.0.1:4600`. `/api/health` selalu terbuka (dipakai health check deploy).
- Nilai pinned: kode setup `XXXX-XXXX` dari alfabet `23456789ABCDEFGHJKLMNPQRSTUVWXYZ`, berlaku **60 menit**, sekali pakai, disimpan sebagai hash; batas kode **5 gagal per IP per 15 menit**, tanpa penguncian global; password minimal **12** karakter; sertifikat dianggap sehat kalau berlaku **> 2 hari**; disk sehat kalau sisa **> 10%**.
- **Commit:** tidak ada commit selama task. Satu commit di `main` setelah semua task dan review akhir selesai; push, tag, dan apa pun di server produksi hanya di gerbang (Task 12) dengan persetujuan pemilik.

## Review Focus

1. Server lama (seperti server pemilik): `panel.json` berisi `{"domain": …}`, `.env` panel berisi `PANEL_ORIGIN` dan `CF_ACCESS_*`, ada `panel.caddy` dan key `deploy-panel`. Setelah update: domain + Access tetap, pintu IP tertutup, tidak ada situs ganda. Ditest di Task 7.
2. IP publik tidak terdeteksi atau berubah saat `panel-deploy`: tidak crash, memakai IP tersimpan atau jatuh ke jalan cadangan; `periksa` menandai IP yang berbeda. Ditest di Task 7 dan Task 9.
3. Header dipalsukan: `X-Shiplite-Entry: domain` dikirim lewat pintu IP, atau request tanpa header langsung ke `127.0.0.1:4600`. Caddy menimpa header di kedua situs; tanpa header diperlakukan seperti pintu IP. Ditest di Task 1, Task 7 (teks situs), Task 11 (ujung ke ujung).
4. Dua browser memakai kode setup admin pertama yang sama: hanya satu admin yang jadi. Ditest di Task 3.
5. Installer dijalankan ulang: setelah terputus (melanjutkan), di server terpasang (menjadi update tanpa menyentuh SSH), dan sebagai root langsung di server yang login root-nya sudah dimatikan (tetap mati). Ditest di Task 10.

---

### Task 1: Panel — pintu masuk dan Access opsional

**Files:**
- Create: `panel/src/doors.ts`, `panel/tests/doors.test.ts`
- Modify: `panel/src/config.ts`, `panel/src/http/app.ts`, `panel/src/index.ts`, `panel/src/monitor/monitor.ts`, `panel/.env.example`, `panel/tests/http.test.ts`, `panel/tests/auth.test.ts`, `panel/tests/monitor.test.ts`

**Interfaces:**
- Consumes: `createAccessVerifier`, `AccessError` dari `panel/src/auth/cf-access.ts`.
- Produces (dipakai Task 2–5 dan ditulis engine di Task 7):

```ts
// panel/src/doors.ts
export type Access = { teamDomain: string; aud: string };
export type Doors = { ip: string | null; ipOpen: boolean; domain: string | null; access: Access | null };
export type Entry = "ip" | "domain" | "local";
export const CLOSED_DOORS: Doors; // { ip: null, ipOpen: false, domain: null, access: null }
export function parseDoors(raw: unknown): Doors; // zod, melempar kalau tidak valid
export function createDoorsReader(file: string, log: (m: string) => void): () => Doors; // baca ulang saat mtimeMs/size berubah; hilang/rusak => CLOSED_DOORS
export function entryOf(header: string | undefined): Entry; // persis "ip" atau "domain", selain itu "local"
export function allowedOrigins(doors: Doors, entry: Entry, port: number, devOrigin: string | null): string[];
export function panelUrl(doors: Doors): string | null; // https://<domain>, kalau tidak ada: https://<ip> bila ipOpen, kalau tidak: null
export function normalizeTeamDomain(text: string): string; // dipindah dari config.ts; "tim" => "tim.cloudflareaccess.com"; melempar Error("team domain Access tidak valid")
```

  `doors.json` (contoh): `{"ip":"203.0.113.10","ipOpen":true,"domain":null,"access":null}`.
  `Config`: hapus `origin` dan `access`; tambah `doorsFile` (env `PANEL_DOORS_FILE`, default `data/doors.json`) dan `devOrigin` (env `PANEL_DEV_ORIGIN`, opsional, harus cocok `^http://(localhost|127\.0\.0\.1):\d+$`). `PANEL_ORIGIN`, `CF_ACCESS_*`, `PANEL_INSECURE_DEV` diabaikan tanpa error. Baris `AGENT_SOCKET: z.string().trim().min(1).default("/run/shiplite/agent.sock")` tetap persis (diuji `engine/test/naming.test.js`).
  `PanelDeps`: `verifyAccess` diganti `doors: () => Doors` dan `accessVerifier: (access: Access) => AccessVerifier` (di `index.ts` di-cache per `teamDomain|aud`). Variabel Hono bertambah `entry: Entry`. Monitor: `origin` diganti `panelUrl: () => string | null`; kalau null, baris tautan dihilangkan.

**Aturan di `app.ts`, berurutan:** (1) `entry` dari header `x-shiplite-entry`. (2) `/api/health` terbuka. (3) Gerbang pintu: `domain` → ditolak 403 kalau `doors.domain` null, lalu wajib token Access sah kalau `doors.access` ada; `ip` dan `local` → ditolak 403 kalau `!doors.ipOpen`, tanpa cek Access. Pesan: `Pintu domain tidak aktif.`, `Akses ditolak (Cloudflare Access).`, `Pintu IP tertutup. Buka dari terminal server: sudo shiplite panel-ip on`. (4) `sameOrigin`: Origin harus ada di `allowedOrigins`: `ip` → `https://<ip>`; `domain` → `https://<domain>`; `local` → `http://localhost:<port>`, `http://127.0.0.1:<port>`, dan `devOrigin` kalau diisi. (5) Cookie sesi `Secure` kecuali `entry === "local"`; tetap `HttpOnly`, `SameSite=Strict`, tanpa atribut Domain. (6) `GET /api/session` → `{ username, cfEmail, entry, doorWarning }`, dengan `doorWarning = "Pintu IP terbuka sementara Cloudflare Access aktif. Tutup dengan: sudo shiplite panel-ip off"` saat `ipOpen && access`, selain itu `null`. (7) Saat `doors()` berbeda dari pembacaan sebelumnya (bukan pembacaan pertama), tulis satu audit `pintu` dengan detail perubahan (mis. `ip: tertutup → terbuka`).

- [ ] **Step 1: Tulis test yang gagal**

```ts
// panel/tests/doors.test.ts
it("file doors hilang atau rusak: semua pintu tertutup");
it("file berubah (mtime/size): dibaca ulang; tidak berubah: tidak dibaca ulang");
it("panelUrl: domain diutamakan; ip hanya kalau ipOpen; tanpa pintu: null");
it("allowedOrigins: ip => [https://203.0.113.10]; domain => [https://panel.example.com]; local => localhost:4600, 127.0.0.1:4600, devOrigin");
// panel/tests/http.test.ts
it("entry=domain dengan Access: tanpa token 403, token sah lolos");
it("entry=domain saat domain belum dipasang: 403 'Pintu domain tidak aktif.'");
it("entry=ip saat pintu IP tertutup: 403 untuk /api/session dan halaman, /api/health tetap 200");
it("tanpa X-Shiplite-Entry diperlakukan seperti pintu IP: ditolak saat tertutup; saat terbuka origin http://localhost:4600 diterima, https://203.0.113.10 ditolak");
it("entry=ip tidak dicek Access walaupun Access aktif, tetap butuh login");
it("X-Shiplite-Entry selain 'ip'/'domain' (mis. 'DOMAIN', 'admin') = local");
it("cookie sesi: Secure lewat ip dan domain, tanpa Secure lewat local; selalu HttpOnly dan SameSite=Strict");
it("GET /api/session memuat entry dan doorWarning saat ipOpen + access");
it("perubahan doors tercatat satu kali di audit 'pintu'");
// panel/tests/auth.test.ts
it("config tanpa CF_ACCESS_* dan tanpa PANEL_ORIGIN diterima");
it("PANEL_DEV_ORIGIN selain http://localhost:<port> atau http://127.0.0.1:<port> ditolak");
```

- [ ] **Step 2: Jalankan, pastikan gagal** — Run: `cd panel && npm test` — Expected: FAIL di test baru (modul `doors` belum ada).
- [ ] **Step 3: Implementasi** sesuai Interfaces dan Aturan di atas. Test lama "lapis 1: Cloudflare Access" diubah memakai `doors` (Access aktif, entry `domain`), bukan dihapus.
- [ ] **Step 4: Verifikasi** — Run: `cd panel && npm test && npm run typecheck && npm run lint` — Expected: semua lolos.

### Task 2: Panel — batas percobaan login

**Files:**
- Create: `panel/src/http/limits.ts`, `panel/tests/limits.test.ts`
- Modify: `panel/src/http/app.ts`, `panel/tests/http.test.ts`

**Interfaces:**
- Produces (dipakai Task 3):

```ts
export function createWindowLimiter(opts: { limit: number; windowMs: number; now: () => number }): {
  blocked(key: string): boolean; fail(key: string): void; reset(key: string): void;
};
export function userDelayMs(failures: number): number; // < 3 => 0; selain itu min(2 ** (failures - 3) * 1000, 30_000)
export function createUserDelay(opts: { now: () => number }): {
  waitMs(username: string): number; fail(username: string): void; reset(username: string): void;
}; // kunci = username huruf kecil; 15 menit tanpa gagal => hitungan kembali 0
```

  Login: limiter IP (5 per 15 menit, pesan lama tetap) dicek dulu, lalu `waitMs(username) > 0` → 429 `Terlalu banyak percobaan untuk user ini. Coba lagi dalam <N> detik.` (N dibulatkan ke atas). Gagal → `fail` di keduanya; sukses → `reset` di keduanya. Semua di memori.

- [ ] **Step 1: Tulis test yang gagal**

```ts
it("userDelayMs: 0,1,2 => 0; 3 => 1000; 4 => 2000; 5 => 4000; 6 => 8000; 7 => 16000; 8 => 30000; 20 => 30000");
it("3 gagal untuk budi dari IP berbeda: percobaan < 1 detik kemudian 429, setelah 1 detik diproses");
it("jeda per username tidak pernah lebih dari 30 detik; login sukses mengosongkan hitungan");
it("15 menit tanpa gagal: hitungan username kembali 0");
it("5 gagal dari satu IP tetap 429 seperti sebelumnya");
```

- [ ] **Step 2: Jalankan, pastikan gagal** — Run: `cd panel && npm test -- tests/limits.test.ts tests/http.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implementasi.**
- [ ] **Step 4: Verifikasi** — Run: `cd panel && npm test && npm run typecheck && npm run lint` — Expected: lolos.

### Task 3: Panel — kode setup, admin pertama, tambah dan reset user

**Files:**
- Create: `panel/src/auth/setup-code.ts`, `panel/src/cli/setup-code.ts`, `panel/tests/setup.test.ts`
- Delete: `panel/src/cli/user.ts`
- Modify: `panel/src/store.ts`, `panel/src/http/app.ts`, `panel/src/auth/totp.ts` (issuer default `"Shiplite"`), `panel/tests/auth.test.ts`

**Interfaces:**
- Consumes: `createWindowLimiter` (Task 2); `generateSecret`, `verifyTotp`, `otpauthUri`, `hashPassword`, `MIN_PASSWORD_LENGTH`.
- Produces (endpoint dipakai Task 5; CLI dipanggil engine di Task 8):

```ts
// panel/src/auth/setup-code.ts
export const SETUP_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const SETUP_CODE_MINUTES = 60;
export const USERNAME_RE = /^[A-Za-z0-9._-]{3,32}$/;
export function generateSetupCode(): string; // "XXXX-XXXX", crypto.randomInt per huruf (40 bit)
export function normalizeSetupCode(input: string): string | null; // buang spasi dan "-", huruf besar; 8 huruf dari alfabet, selain itu null
// panel/src/store.ts (tabel baru setup_codes: id, code_hash UNIQUE (sha256 hex dari kode ternormalisasi), purpose, username COLLATE NOCASE, pending_secret, expires_at)
export type SetupPurpose = "first" | "add" | "reset";
export type SetupCode = { id: number; purpose: SetupPurpose; username: string | null; pendingSecret: string | null; expiresAt: string };
countUsers(): number;
createSetupCode(purpose: SetupPurpose, username: string | null): { code: string; expiresAt: string }; // hapus kode lama dengan purpose+username sama
findSetupCode(input: string): SetupCode | null; // kedaluwarsa => dihapus, null
setPendingSecret(id: number, secret: string): void;
deleteSetupCode(id: number): void;
deleteSetupCodes(purpose: SetupPurpose): void;
// panel/src/cli/setup-code.ts
export function setupCodeCommand(argv: string[], store: Store): { status: 0 | 1 | 2; stdout: string; stderr: string };
```

  **Endpoint publik** (sebelum middleware sesi, setelah gerbang pintu dan `sameOrigin`), limiter kode sendiri 5 gagal per IP per 15 menit:
  - `GET /api/setup/status` → `{ firstAdmin: boolean }` (`countUsers() === 0`).
  - `POST /api/setup/check` `{ code }` → `{ purpose, username, secret, otpauthUri }`. `pendingSecret` dipakai ulang kalau sudah ada. Kode tidak ada, kedaluwarsa, atau `first` saat admin sudah ada → 400 `Kode setup salah atau sudah kedaluwarsa.` dan dihitung ke limiter; limiter penuh → 429 `Terlalu banyak percobaan kode. Coba lagi nanti.`
  - `POST /api/setup/finish` `{ code, username, password, totp }` → kode diperiksa seperti `check`; tanpa `pendingSecret` → 400 `Mulai dari langkah kode setup.`; username: `first` dari body (`USERNAME_RE`), `add`/`reset` dari kode (body diabaikan); `add` untuk user yang sudah ada → 409 `User sudah ada.`; password < 12 → 400 `Password minimal 12 karakter.`; TOTP salah → 400 `Kode 2FA salah. Cek jam di HP.` (tidak dihitung ke limiter, kode tetap berlaku). Sukses, dalam satu transaksi yang memeriksa ulang `countUsers() === 0` untuk `first`: `upsertUser`, `consumeTotpStep`, hapus kode (`first` → semua kode `first`), buat sesi + cookie seperti login, audit `setup` (target username, detail purpose) → `{ username, cfEmail }`.
  - **CLI:** `node dist/cli/setup-code.js first | add <nama> | reset <nama>`; database dari `DATABASE_PATH` (default `data/panel.db`); sukses mencetak satu baris JSON `{"code":"7KQM-2XPA","expiresAt":"…","username":null}`. Gagal (exit 1, stderr): `sudah ada admin; tambah user: sudo shiplite panel-user add <nama>`, `user <nama> sudah ada; atur ulang: sudo shiplite panel-user reset <nama>`, `user <nama> tidak ada`, `nama user: huruf, angka, titik, garis bawah, atau strip, 3–32 karakter`. Argumen salah: exit 2. File dijalankan langsung kalau `import.meta.url` sama dengan `process.argv[1]`.

- [ ] **Step 1: Tulis test yang gagal** (`panel/tests/setup.test.ts`)

```ts
it("generateSetupCode: format XXXX-XXXX dari alfabet; normalize menerima huruf kecil, spasi, tanpa strip; menolak 0, O, 1, I");
it("status firstAdmin: true tanpa user, false setelah setup");
it("alur first: check => finish dengan TOTP benar => cookie sesi, user ada, kode first lain hangus, audit 'setup'");
it("5 kode salah dari satu IP => 429; IP lain tetap bisa memakai kode yang benar");
it("kode lewat 60 menit ditolak");
it("dua browser memakai kode first yang sama: finish kedua ditolak, hanya satu admin");
it("kode first ditolak setelah admin ada walaupun masih tersimpan");
it("reset: password dan 2FA lama tidak berlaku, sesi lama terhapus; add: username dari kode, body diabaikan");
it("TOTP salah: 400, kode tetap bisa dipakai, tidak dihitung ke limiter");
it("setupCodeCommand: first saat admin ada exit 1; add user yang ada exit 1; reset user tidak ada exit 1; JSON satu baris saat sukses");
```

- [ ] **Step 2: Jalankan, pastikan gagal** — Run: `cd panel && npm test -- tests/setup.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implementasi**, termasuk menghapus `cli/user.ts` dan referensinya.
- [ ] **Step 4: Verifikasi** — Run: `cd panel && npm test && npm run typecheck && npm run lint && npm run build` — Expected: lolos; `dist/cli/setup-code.js` ada.

### Task 4: Panel — API pintu masuk

**Files:**
- Modify: `panel/src/agent.ts`, `panel/src/http/app.ts`, `panel/src/index.ts`, `panel/tests/http.test.ts`

**Interfaces:**
- Consumes: `Doors`, `Entry`, `normalizeTeamDomain` (Task 1); aksi agent `panel-doors`, `panel-domain`, `panel-access`, `panel-ip` (dibuat di Task 8).
- Produces (dipakai Task 5):

```ts
// panel/src/agent.ts
AgentRequest += { domain?: string | null; teamDomain?: string; aud?: string; off?: boolean; open?: boolean };
export const panelDoorsSchema; // zod
export type PanelDoorsView = { ip: string | null; ipOpen: boolean; domain: string | null; access: { teamDomain: string; aud: string } | null; dnsAuto: boolean };
// PanelDeps += resolve4: (domain: string) => Promise<string[]>   (index.ts: dns.promises.resolve4)
```

  Route (wajib sesi; setiap aksi diaudit; galat agent tetap 502 dengan pesannya):
  - `GET /api/doors` → `PanelDoorsView & { entry }` dari aksi `panel-doors`.
  - `POST /api/doors/domain` `{ domain: string | null }` → aksi `panel-domain`; audit `pintu-domain`.
  - `POST /api/doors/access` `{ teamDomain, aud }` → entry harus `domain`, kalau tidak 409 `Nyalakan Access saat membuka panel lewat domainnya.`; team dinormalkan (400 kalau tidak valid); token `cf-access-jwt-assertion` request ini harus lolos `accessVerifier({ teamDomain, aud })`, kalau tidak 409 `Request ini belum lewat Cloudflare Access dengan team dan AUD itu. Buat aplikasi Access untuk domain panel, buka panel lewat Access, lalu coba lagi.`; lalu aksi `panel-access`; audit `pintu-access` detail `nyala`.
  - `DELETE /api/doors/access` → aksi `panel-access` dengan `off: true`; audit detail `mati`.
  - `POST /api/doors/ip` `{ open: boolean }` → buka saat Access aktif: 409 `Access aktif: pintu IP hanya bisa dibuka dari terminal (sudo shiplite panel-ip on).`; tutup saat entry bukan `domain`: 409 `Tutup pintu IP saat membuka panel lewat domain, supaya tidak terkunci.`; lalu aksi `panel-ip`; audit `pintu-ip`.
  - `GET /api/doors/check?domain=<d>` → `{ addresses: string[]; pointsHere: boolean }` (`pointsHere` = alamat memuat `doors().ip`); domain tidak valid → 400.

- [ ] **Step 1: Tulis test yang gagal**

```ts
it("GET /api/doors: data panel-doors + entry");
it("POST /api/doors/domain: payload agent { op: 'panel-domain', domain, actor }, audit 'pintu-domain'; domain null = lepas");
it("POST /api/doors/access lewat entry ip: 409 'Nyalakan Access saat membuka panel lewat domainnya.'");
it("POST /api/doors/access dengan team tidak valid: 400, agent tidak dipanggil");
it("POST /api/doors/access tanpa token atau token hanya sah untuk AUD lain: 409, agent tidak dipanggil");
it("POST /api/doors/access token sah: payload persis { op: 'panel-access', teamDomain: 'tim.cloudflareaccess.com', aud, actor }, audit detail 'nyala'");
it("DELETE /api/doors/access: payload { op: 'panel-access', off: true, actor }, audit detail 'mati'");
it("POST /api/doors/ip open saat Access aktif: 409; close lewat entry ip: 409; close lewat domain: payload { op: 'panel-ip', open: false, actor }");
it("GET /api/doors/check: pointsHere true kalau resolve4 memuat IP panel; domain tidak valid 400");
it("galat agent pada aksi pintu: 502 dengan pesan agent, audit ok=false");
```
- [ ] **Step 2: Jalankan, pastikan gagal** — Run: `cd panel && npm test -- tests/http.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implementasi.**
- [ ] **Step 4: Verifikasi** — Run: `cd panel && npm test && npm run typecheck && npm run lint` — Expected: lolos.

### Task 5: Dashboard — halaman setup dan Pintu masuk

**Files:**
- Create: `panel/web/src/pages/Setup.tsx`, `panel/web/src/pages/Doors.tsx`
- Modify: `panel/web/src/main.tsx`, `panel/web/src/api.ts`, `panel/web/src/pages/Login.tsx`, `panel/web/src/styles.css`, `panel/package.json`, `panel/package-lock.json`

**Interfaces:**
- Consumes: endpoint Task 3 dan Task 4; `Session` bertambah `entry: "ip" | "domain" | "local"` dan `doorWarning: string | null`.
- QR: `import qrcode from "qrcode-generator"`; `const qr = qrcode(0, "M"); qr.addData(otpauthUri); qr.make(); qr.createDataURL(4, 8)` → `<img>` (CSP `img-src 'self' data:` sudah mengizinkan).

  **Perilaku:**
  - `App()`: path `/setup` merender `SetupPage` tanpa sesi. Kalau `/api/session` 401 dan `/api/setup/status` memberi `firstAdmin: true`, `SetupPage` dirender di path mana pun. Setelah setup berhasil: sesi diisi, navigasi ke `/`.
  - `SetupPage` langkah 1: judul `Setup panel`, teks `Masukkan kode setup yang tercetak di terminal server di akhir instalasi. Kode baru: sudo shiplite panel-setup-code`, kolom `Kode setup`, tombol `Lanjut`. Langkah 2: QR, teks `Pindai QR ini dengan aplikasi authenticator, atau ketik kodenya:` + secret dikelompokkan 4 huruf, kolom `Username` (terkunci untuk `add`/`reset`), `Password (minimal 12 karakter)`, `Ulangi password` (dicek di browser), `Kode 2FA dari aplikasi`, tombol `Buat admin dan masuk`. Untuk `reset` judulnya `Atur ulang <username>`.
  - `LoginPage`: kalau `firstAdmin`, tampil Callout info `Belum ada admin. Buka halaman setup dan masukkan kode dari terminal.` dengan tautan `Ke halaman setup`.
  - Shell: Callout `warn` berisi `session.doorWarning` di atas konten kalau tidak null. Menu `Pintu masuk` (route `/settings/doors`, judul topbar `Pintu masuk`).
  - `DoorsPage`, tiga kartu: **Pintu IP** (status, `https://<ip>`, tombol `Buka pintu IP` saat tertutup dan Access mati, `ConfirmButton` `Tutup pintu IP` saat terbuka, ada domain, dan entry `domain`); **Domain panel** (formulir pasang/ganti/lepas; nonaktif dengan penjelasan saat Access aktif; kalau `dnsAuto` false tampil `Buat record A: <domain> → <ip>` dan tombol `Cek` yang memanggil `/api/doors/check`); **Cloudflare Access** (saat mati: tiga langkah singkat dan formulir team domain + AUD, nonaktif dengan Callout `Buka panel lewat https://<domain> dulu.` kalau entry bukan `domain`; saat nyala: `ConfirmButton` `Matikan Access`, dengan keterangan bahwa pintu IP tetap tertutup).

- [ ] **Step 1:** `cd panel && npm install --save-dev --save-exact qrcode-generator@2.0.4`.
- [ ] **Step 2: Implementasi** halaman dan perubahan di atas.
- [ ] **Step 3: Verifikasi otomatis** — Run: `cd panel && npm run typecheck && npm run lint && npm test && npm run build` — Expected: lolos; `dist/web` memuat QR di bundle.
- [ ] **Step 4: Verifikasi manual** — buat `panel/data/doors.json` berisi `{"ip":null,"ipOpen":true,"domain":null,"access":null}`, jalankan `PANEL_DOORS_FILE=data/doors.json PANEL_DEV_ORIGIN=http://localhost:5174 npm run dev` dan `npm run dev:web`, buat kode `npx tsx src/cli/setup-code.ts first`, lalu selesaikan setup di `http://localhost:5174` dengan kode TOTP dari `codeAt` (`npx tsx -e`). Expected: dashboard terbuka; halaman `Pintu masuk` tampil (aksi agent gagal dengan pesan, karena tidak ada agent lokal).

### Task 6: Engine — app internal tanpa domain, deploy tanpa DNS

**Files:**
- Modify: `engine/lib/manifest.js`, `engine/lib/render.js`, `engine/lib/deploy.js`, `engine/test/manifest.test.js`, `engine/test/render.test.js`, `engine/test/deploy.test.js`

**Interfaces:**
- Produces (dipakai Task 7):
  - Manifest: `domains` boleh `[]` untuk tipe yang `isService` (node, python, php, binary) dengan pesan `domains: daftar 0–10 domain`; static tetap `domains: daftar 1–10 domain`.
  - `renderCaddySite(manifest, currentDir): string | null` — `null` kalau `domains` kosong (file situs app dihapus oleh `writeOrRemove`).
  - `deploy(opts)` menerima `dns?: boolean` (default `true`); `false` = tidak memanggil `ensureAppDns` maupun `pruneAppDns`. Log deploy tanpa domain: `(node, tanpa domain)`.

- [ ] **Step 1: Tulis test yang gagal**

```js
it("app node tanpa domain lolos validasi; static tanpa domain ditolak");
it("renderCaddySite null untuk app tanpa domain; deploy menghapus file situs lama app itu");
it("deploy dengan dns:false tidak memanggil Cloudflare sama sekali");
it("shiplite list --json untuk app tanpa domain: domains []");
```

- [ ] **Step 2: Jalankan, pastikan gagal** — Run: `cd engine && npm test` — Expected: FAIL di test baru.
- [ ] **Step 3: Implementasi.**
- [ ] **Step 4: Verifikasi** — Run: `cd engine && npm test` — Expected: lolos.

### Task 7: Engine — status panel, situs pintu, `panel-deploy` baru, `panel-ip`

**Files:**
- Modify: `engine/lib/panel.js` (ditulis ulang), `engine/lib/registry.js` (pembuatan akun app dipindah dari `cli.js`), `engine/lib/cli.js`, `engine/lib/system.js`, `engine/caddy/Caddyfile`, `engine/setup/install.sh`, `panel/deploy.template.json`, `engine/test/helpers.js`, `engine/test/panel.test.js`, `engine/test/caddy-validate.test.js`, `engine/test/cli.test.js`, `engine/test/setup.test.js`

**Interfaces:**
- Consumes: Task 6 (`domains: []`, `dns: false`); `detectPublicIp`; `ensureAppDns`, `pruneAppDns`, `readDnsConfig`, `isIpv4`; `withoutAppKey`; `setEnvValue`, `unsetEnvValue`.
- Produces (dipakai Task 8–10):

```js
/** @typedef {{ ip: string|null, ipOpen: boolean, domain: string|null, access: { teamDomain: string, aud: string }|null, ipTls: "acme"|"internal" }} PanelState */
export const PANEL_NAME = "panel";
export function readPanelState(paths): PanelState | null; // tanpa file: null; {"version":2,…}: divalidasi; {"domain":…} lama: dimigrasi (lihat di bawah); rusak: DeployError
export function normalizeTeamDomain(text): string;        // aturan sama dengan panel; gagal: DeployError("team domain Access tidak valid")
export function renderPanelSite(state, port = 4600): string | null;
export function renderPanelGlobal(state): string | null;  // `default_sni <ip>\n` kalau ipOpen && ip
export function panelDoorsView(paths, state): { ip, ipOpen, domain, access, dnsAuto: boolean };
export async function applyPanel(ctx, next: PanelState): Promise<void>;
export async function panelDeploy(ctx, opts: { domain?: string|null, ip?: string, accessTeam?: string, accessAud?: string, noAccess?: boolean }): Promise<PanelState>;
export async function setPanelIpDoor(ctx, open: boolean, opts?: { fromPanel?: boolean }): Promise<PanelState>;
export async function setPanelDomain(ctx, domain: string|null): Promise<PanelState>;
export async function setPanelAccess(ctx, access: { teamDomain: string, aud: string }|null): Promise<PanelState>;
// registry.js
export function createAppAccount(ctx, name): boolean; // user app-<n>, folder, .env dari template, app.json; true kalau baru dibuat
// ctx = { paths, sys, detectIp?, cloudflare?, fetch?, env? }   (env default process.env)
// system.js paths: caddyGlobalDir "/etc/caddy/global.d", panelSite "/etc/caddy/sites/_panel.caddy", panelGlobal "/etc/caddy/global.d/panel.caddy"
```

  **Teks situs** (persis; contoh domain + IP terbuka, `acme`):

```
# Shiplite: pintu masuk panel, dibuat otomatis oleh `shiplite panel-deploy`. Jangan diedit manual.
panel.example.com {
	encode zstd gzip
	header -Server
	reverse_proxy 127.0.0.1:4600 {
		header_up X-Real-IP {client_ip}
		header_up X-Shiplite-Entry domain
	}
}

https://203.0.113.10 {
	tls {
		issuer acme {
			profile shortlived
		}
	}
	encode zstd gzip
	header -Server
	reverse_proxy 127.0.0.1:4600 {
		header_up X-Real-IP {client_ip}
		header_up X-Shiplite-Entry ip
	}
}
```

  `ipTls: "internal"` mengganti blok `tls { … }` dengan `tls internal`. Blok domain hanya kalau ada domain; blok IP hanya kalau `ipOpen && ip`; tanpa keduanya `null` (file dihapus). Caddyfile: blok global diawali `import global.d/*.caddy` (sudah dibuktikan valid di Caddy 2.11.9, juga saat folder kosong atau tidak ada); `install.sh` `step_caddy_config` membuat `/etc/caddy/global.d`.

  **`applyPanel(ctx, next)`, berurutan:** (1) tolak `access` tanpa `domain` (`Access butuh domain panel`); (2) `ensureAppDns(ctx, "panel", [domain])` kalau ada domain (bentrok = ditolak sebelum menulis apa pun); (3) tulis `_panel.caddy` dan `global.d/panel.caddy`, hapus `sites/panel.caddy` lama; `caddy validate` gagal → kembalikan ketiga file seperti semula dan lempar `DeployError`; `systemctl reload caddy`; (4) tulis `<shared panel>/doors.json` = `{ ip, ipOpen, domain, access }` dengan pemilik `root:app-panel`, mode 0640; (5) tulis `panel.json` = `{ "version": 2, …state }` mode 0600; (6) kalau domain berubah: `pruneAppDns(ctx, "panel", domain ? [domain] : [])`.

  **`panelDeploy(ctx, opts)`:** (1) `prev = readPanelState(paths)`; baru kalau `null`. (2) IP: `opts.ip` (harus IPv4) atau deteksi; deteksi gagal → log `! IP publik tidak terdeteksi (<alasan>); memakai IP tersimpan` dan pakai `prev?.ip ?? null`. (3) `next`: `ipOpen` = `true` untuk server baru, selain itu tetap; `domain` = `opts.domain` kalau diberikan (`null` = lepas), selain itu tetap; `access` tetap; `ipTls` = `"internal"` hanya kalau server baru dan `env.SHIPLITE_PANEL_IP_TLS === "internal"`, selain itu tetap (`"acme"` untuk baru). (4) `--access-team` + `--access-aud` → `access` baru dan `ipOpen = false`; `--no-access` → `access = null`, `ipOpen` tetap. Mengganti domain saat Access aktif tanpa opsi Access di perintah yang sama → `DeployError("matikan Access dulu (--no-access) atau isi Access baru di perintah yang sama")`. (5) Kalau belum terdaftar: `createAppAccount(ctx, "panel")`. Selalu `usermod -aG platform-agent app-panel`. Hapus key `deploy-panel` dari `authorized_keys` deploy kalau ada (log `key deploy panel lama dihapus`). (6) `.env` panel: set `PANEL_DOORS_FILE=<shared panel>/doors.json`, hapus `PANEL_ORIGIN`, `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `PANEL_INSECURE_DEV`. (7) `applyPanel(next)`. (8) Deploy bundle dengan `domains: []` dan `dns: false`. (9) Log `Panel aktif: https://<domain>` dan/atau `Panel aktif: https://<ip>`; kalau `ipOpen` tapi IP tidak diketahui: `! IP publik tidak diketahui: panel hanya bisa dibuka lewat terowongan SSH (ssh -L 4600:127.0.0.1:4600 <user>@<server>, lalu http://localhost:4600)`.

  **Migrasi `{"domain": d}` lama:** `{ ip: null, ipOpen: false, domain: d, access: <dari CF_ACCESS_TEAM_DOMAIN + CF_ACCESS_AUD di .env panel, kalau keduanya ada>, ipTls: "acme" }`; IP diisi oleh langkah (2).

  **`set*`:** semua butuh `prev` (tanpa: `DeployError("panel belum dipasang: sudo shiplite panel-deploy")`) lalu `applyPanel`. `setPanelIpDoor(open)`: buka tanpa IP tersimpan → deteksi; `fromPanel` + buka saat Access aktif → ditolak; `fromPanel` + tutup tanpa domain → ditolak; dari terminal, tutup tanpa domain diizinkan dengan peringatan `! Panel tidak bisa dibuka sampai: sudo shiplite panel-ip on`. `setPanelDomain`: ditolak saat Access aktif; domain dinormalkan huruf kecil dan dicek `DOMAIN_RE`. `setPanelAccess(access)`: butuh domain dan menutup pintu IP; `null` membiarkan pintu IP apa adanya.

  **CLI:** `panel-deploy [--domain <d> | --no-domain] [--ip <ipv4>] [--access-team <team> --access-aud <aud> | --no-access]` (`--access-team`, `--access-aud` masuk `valueFlags`); `panel-ip on|off`; `dns-sync` untuk app `panel` memakai `[readPanelState(paths)?.domain]`, bukan domain manifest. `deploy.template.json`: `required_env: ["PANEL_DOORS_FILE"]`. Baris USAGE diperbarui.

- [ ] **Step 1: Tulis test yang gagal**

```js
it("server baru: panel-deploy tanpa opsi => terdaftar tanpa key deploy, anggota platform-agent, IP terdeteksi, pintu IP terbuka, doors.json 0640 root:app-panel, _panel.caddy + default_sni, panel.json version 2");
it("deteksi IP gagal: memakai IP tersimpan dan memberi peringatan; tanpa IP tersimpan: tanpa situs IP, pesan terowongan SSH");
it("server lama ({domain} + .env CF_ACCESS_* dan PANEL_ORIGIN + sites/panel.caddy + key deploy-panel) => domain + Access, pintu IP tertutup, env lama hilang, PANEL_DOORS_FILE terisi, panel.caddy dan key deploy-panel hilang");
it("--access-team/--access-aud tanpa domain ditolak; dengan domain: pintu IP tertutup");
it("--no-access: Access mati, pintu IP tetap tertutup");
it("--domain baru saat Access aktif tanpa opsi Access ditolak, tidak ada file yang berubah");
it("caddy validate gagal: _panel.caddy, global.d/panel.caddy, dan panel.caddy kembali seperti semula; panel.json tidak berubah");
it("renderPanelSite: teks persis untuk domain+ip, hanya ip, hanya domain, tls internal; null tanpa pintu");
it("panel-ip on/off: situs IP dan default_sni muncul/hilang, doors.json ikut; panel-ip sebelum panel-deploy ditolak");
it("dns-sync untuk panel memakai domain dari panel.json");
it("install.sh step_caddy_config membuat /etc/caddy/global.d");
// caddy-validate.test.js (Docker, self-skip tanpa Docker)
it("Caddyfile dengan global.d kosong valid");
it("situs panel domain + IP shortlived + default_sni valid");
```

- [ ] **Step 2: Jalankan, pastikan gagal** — Run: `cd engine && npm test` — Expected: FAIL di test baru.
- [ ] **Step 3: Implementasi.**
- [ ] **Step 4: Verifikasi** — Run: `cd engine && npm test` — Expected: lolos, termasuk `caddy-validate.test.js` dengan Docker (bukan dilewati).

### Task 8: Engine — kode setup, user panel, aksi agent pintu

**Files:**
- Modify: `engine/lib/cli.js`, `engine/lib/agent.js`, `engine/README.md`, `panel/README.md`, `engine/test/cli.test.js`, `engine/test/agent.test.js`, `engine/test/panel.test.js`

**Interfaces:**
- Consumes: Task 3 (CLI panel `setup-code.js`), Task 7 (`readPanelState`, `set*`, `panelDoorsView`), `execArgs` dari `cli.js`.
- Produces:
  - `CliContext.panelCli?: (args: string[]) => { status: number, stdout: string, stderr: string }`; default `spawnSync("systemd-run", execArgs(paths, "panel", ["node", "dist/cli/setup-code.js", ...args], false), { encoding: "utf8" })`. Panel belum ter-deploy → `DeployError("panel belum dipasang: sudo shiplite panel-deploy")`; exit ≠ 0 → `DeployError(<stderr>)`.
  - `CliContext.certWaitMs?: number` (default 90 000; tes memakai 0).
  - `sudo shiplite panel-setup-code`: kalau pintu IP terbuka dengan IP, tunggu sampai `certWaitMs` (cek tiap 3 detik lewat `sys.sleep`) sampai ada `<caddyCertificates>/*/<ip>/<ip>.crt`; lalu `panelCli(["first"])`. Keluaran (persis):
    - sertifikat IP ada: `Buka https://<ip> — kode setup: <kode> (berlaku 60 menit)`
    - pintu IP tertutup, ada domain: `Buka https://<domain> — kode setup: <kode> (berlaku 60 menit)`
    - pintu IP terbuka tapi sertifikat atau IP tidak ada: `Kode setup: <kode> (berlaku 60 menit)`, lalu `! Panel belum bisa dibuka lewat https://<ip> (sertifikat belum terbit). Cek: sudo shiplite periksa` dan `  Jalan cadangan: ssh -L 4600:127.0.0.1:4600 <user>@<ip-server>, lalu buka http://localhost:4600`
  - `sudo shiplite panel-user add|reset <nama>` → `Kode untuk <nama>: <kode> (berlaku 60 menit). Buka <url>/setup` (`url` = pintu domain kalau ada, selain itu pintu IP); `reset` menambah `Password dan 2FA lama <nama> tidak berlaku lagi setelah kode dipakai.`
  - Agent: `OPERATIONS` ditambah `"panel-doors", "panel-domain", "panel-access", "panel-ip"` (urutan itu, di akhir); tiga terakhir masuk `MUTATING`. `panel-doors` → `panelDoorsView`. `panel-domain`: `req.domain` string atau `null`. `panel-access`: `req.off === true`, atau `teamDomain` + `aud` (aud cocok `^[A-Za-z0-9_-]{8,128}$`). `panel-ip`: `req.open` boolean → `setPanelIpDoor(ctx, open, { fromPanel: true })`. Semua mengembalikan `panelDoorsView` terbaru. Input salah → `AgentError` dengan pesan yang jelas.

- [ ] **Step 1: Tulis test yang gagal**

```js
it("panel-setup-code: sertifikat IP ada => 'Buka https://203.0.113.10 — kode setup: 7KQM-2XPA (berlaku 60 menit)'");
it("panel-setup-code: sertifikat tidak ada setelah menunggu => baris kode + peringatan + jalan cadangan");
it("panel-setup-code: pintu IP tertutup, ada domain => URL domain");
it("panel-setup-code: CLI panel exit 1 => pesan stderr diteruskan, exit 1");
it("panel-user add/reset: argumen ke panelCli dan teks keluaran persis");
it("agent: OPERATIONS persis 12 nama berurutan");
it("agent panel-ip open saat Access aktif ditolak; tutup tanpa domain ditolak");
it("agent panel-domain saat Access aktif ditolak; panel-access tanpa aud ditolak");
it("agent panel-doors memuat dnsAuto");
```

- [ ] **Step 2: Jalankan, pastikan gagal** — Run: `cd engine && npm test` — Expected: FAIL di test baru.
- [ ] **Step 3: Implementasi**, termasuk daftar aksi di `engine/README.md` dan `panel/README.md`.
- [ ] **Step 4: Verifikasi** — Run: `cd engine && npm test` — Expected: lolos.

### Task 9: `sudo shiplite periksa`

**Files:**
- Create: `engine/lib/doctor.js`, `engine/test/doctor.test.js`
- Modify: `engine/lib/cli.js`

**Interfaces:**
- Consumes: `readPanelState` (Task 7), `readDnsConfig`, `detectPublicIp`, klien Cloudflare yang ada.
- Produces:

```js
/** @typedef {{ status: "ok"|"warn"|"fail"|"skip", label: string, fix?: string }} Check */
export async function runChecks(ctx /* { paths, sys, fetch?, detectIp?, cloudflare? } */): Promise<Check[]>;
export function formatChecks(checks: Check[]): string;
```

  Hanya membaca: perintah yang boleh dijalankan `sshd -T`, `ss -H -ltn`, `ufw status`, `systemctl is-active`, `df -P /`, `timedatectl show -p NTPSynchronized --value`, `uname -m`. File dibaca relatif `paths.root` (`etc/os-release`, `proc/meminfo`, file Shiplite). Exit 1 kalau ada `fail`, selain itu 0.

  | Cek | ✓ kalau | Selain itu | Perbaikan |
  |---|---|---|---|
  | OS | Ubuntu 24.04 dan x86_64 | ✗ | – |
  | Login root SSH | `permitrootlogin no` | ! | `curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh \| sudo bash -s -- bootstrap --user <nama>` |
  | Port 80 dan 443 | keduanya didengarkan | ✗ | `sudo systemctl restart caddy` |
  | Firewall | ufw mati, atau aktif dengan 80 dan 443 diizinkan | ! | `sudo ufw allow 80,443/tcp` |
  | Layanan | `caddy`, `shiplite-agent.socket`, dan `app@panel` (kalau panel terpasang) aktif | ✗ per layanan | `sudo systemctl restart <unit>`; panel: `sudo shiplite panel-deploy` |
  | Sertifikat pintu panel | tiap pintu terbuka punya sertifikat yang berlaku > 2 hari | ✗ | IP: `pastikan port 80 terbuka dari internet, lalu: sudo systemctl reload caddy`; domain: `pastikan DNS domain mengarah ke server` |
  | IP publik | sama dengan `panel.json` | ✗ (beda), – (tidak bisa dicek) | `sudo shiplite panel-deploy` |
  | Disk | sisa > 10% | ✗ | `sudo du -xh / --max-depth=2 \| sort -h \| tail` |
  | RAM dan swap | MemAvailable ≥ 100 MB, dan ada swap atau RAM ≥ 2 GB | ! | `sudo fallocate -l 1G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile` |
  | Jam server | NTP tersinkron | ! | `sudo timedatectl set-ntp true` |
  | Backup | diatur dan backup terakhir berhasil < 48 jam | ! | belum diatur: `sudo shiplite backup-setup`; lama: `sudo shiplite backup-now` |
  | Token DNS | tidak diatur: –; diatur: token masih melihat zone | ✗ | `sudo shiplite dns-setup` |
  | Versi | rilis terbaru di GitHub tidak lebih baru dari `VERSION` | ! (ada yang baru), – (tidak bisa dicek) | `curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh \| sudo bash` |

  Format keluaran (persis): judul `Periksa server`, satu baris per cek `  ✓ …` / `  ! …` / `  ✗ …` / `  – …`, perbaikan di baris berikutnya `      perbaiki: <perintah>`, lalu baris kosong dan `<a> baik · <b> perlu perhatian · <c> masalah`.

- [ ] **Step 1: Tulis test yang gagal** — per baris tabel: satu kasus lolos dan satu tidak (fakeSystem `runHook` + file di root sementara); `formatChecks` persis; exit 1 hanya kalau ada ✗; `fake.calls` hanya berisi perintah dari daftar baca-saja; tanpa internet versi dan IP menjadi `–`, bukan ✗.
- [ ] **Step 2: Jalankan, pastikan gagal** — Run: `cd engine && node --test --disable-warning=ExperimentalWarning test/doctor.test.js` — Expected: FAIL.
- [ ] **Step 3: Implementasi** + perintah `periksa` di `cli.js` dan USAGE.
- [ ] **Step 4: Verifikasi** — Run: `cd engine && npm test` — Expected: lolos.

### Task 10: Installer satu baris

**Files:**
- Modify: `release/shiplite-install.sh`, `engine/setup/bootstrap.sh`, `engine/setup/lib/choices.sh`, `engine/test/installer.test.js`, `engine/test/setup.test.js`

**Interfaces:**
- Consumes: CLI `shiplite panel-deploy`, `shiplite panel-setup-code` (Task 7, 8); env `SHIPLITE_PANEL_IP_TLS` diteruskan apa adanya.
- Produces:
  - **`shiplite-install.sh`:** seluruh isi di dalam fungsi `main`, baris terakhir `main "$@"`. Opsi sendiri: `--version`, `--file`, `-h`. Kata pertama selain opsi itu: `bootstrap`/`install` = perintah; kata lain yang tidak diawali `-` → exit 2; selain itu perintah default dan **semua sisa argumen diteruskan** ke skrip setup (yang memvalidasinya). Default: `bootstrap` kalau `$ROOT/var/lib/shiplite/bootstrap.state` ada atau `$ROOT/usr/local/lib/shiplite/VERSION` tidak ada; selain itu `install`. Mencetak `Perintah: bootstrap (server baru)` atau `Perintah: install (update Shiplite yang sudah terpasang)`.
  - **`bootstrap.sh` user harian:** `--user X` seperti sekarang (root tetap ditolak). Tanpa `--user`: `SUDO_USER` yang bukan root, UID ≥ 1000, dan punya shell login → user harian, `USER_FROM_SUDO=1`. Root langsung → `ROOT_MODE=1`: tanpa langkah user, password, dan salin key.
  - **Terminal:** `IS_TTY` tetap dari `[[ -t 0 ]]`; menu dan pertanyaan `Lanjut?` hanya kalau `IS_TTY=1`. `HAS_TTY` = `/dev/tty` bisa dibuka (seam `SP_HAS_TTY`). `set_password` memakai `passwd "$USER_NAME" </dev/tty` dan dilewati untuk `USER_FROM_SUDO`.
  - **`sp_preflight user has_tty passwd_status key_count ssh_password user_from_sudo root_mode`:** root mode + `ssh_password no` tanpa key root → berhenti; `user_from_sudo` + status bukan `P` + tanpa key → berhenti: `user <u> tidak punya password maupun key SSH: setelah login root dimatikan kamu tidak bisa masuk lagi. Tambahkan key SSH atau buat password dulu (sudo passwd <u>)`; user lain + status bukan `P` + `has_tty=0` → berhenti: `user <u> belum punya password dan tidak ada terminal untuk membuatnya: jalankan dari terminal, atau buat password dulu (sudo passwd <u>)`; aturan `--ssh-password no` tanpa key tetap.
  - **`step_ssh` di root mode:** tidak menulis `PermitRootLogin`, kecuali `$SSHD_CONF` lama sudah punya baris itu, yang kemudian disalin apa adanya.
  - **File status** `SP_BOOTSTRAP_STATE` (default `/var/lib/shiplite/bootstrap.state`): nama fungsi langkah yang selesai ditambahkan per baris (termasuk `install` dan `panel`); langkah yang tercatat dilewati dengan label `<label> (sudah)`; file dihapus setelah semua selesai; gagal atau terputus mencetak `Terputus. Jalankan lagi perintah yang sama untuk melanjutkan.`
  - **Setelah `install.sh`:** langkah `Panel` = `shiplite panel-deploy`; gagal → peringatan `! Panel gagal dipasang: <baris terakhir>. Ulangi: sudo shiplite panel-deploy`, bootstrap tetap selesai.
  - **Penutup `ui_done`:** keluaran `shiplite panel-setup-code` (kalau panel terpasang) sebagai langkah 1; uji SSH dari terminal lain hanya kalau ada user harian; root mode: `Saran: buat user harian dan matikan login root: curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash -s -- bootstrap --user <nama>`; baris reboot dan `Daftarkan app` tetap. Dry-run mencantumkan `shiplite panel-deploy` dan `shiplite panel-setup-code` di rencana.

- [ ] **Step 1: Tulis test yang gagal**

```js
// installer.test.js
it("tanpa perintah di server baru => bootstrap, argumen diteruskan");
it("tanpa perintah di server terpasang (ada usr/local/lib/shiplite/VERSION) => install");
it("bootstrap.state ada => bootstrap walaupun VERSION ada");
it("--user budi tanpa perintah diteruskan ke bootstrap");
it("kata 'upgrade' => exit 2");
it("skrip terpotong di tengah tidak menjalankan apa pun");
it("lewat pipa (cat installer | bash -s -- --file …) sama dengan bash installer --file …");
// setup.test.js
it("SUDO_USER=budi tanpa --user: user harian budi, password tidak diminta walau status NP (punya key)");
it("SUDO_USER tanpa password dan tanpa key: berhenti sebelum mengubah apa pun");
it("--user baru dengan SP_HAS_TTY=0: berhenti dengan pesan; SP_HAS_TTY=1: lolos");
it("stdin bukan terminal: tidak ada menu dan tidak ada 'Lanjut?'");
it("root langsung tanpa --user: tidak ada langkah user; rencana menyebut login root tidak diubah");
it("step_ssh root mode: 'PermitRootLogin no' lama dipertahankan; tanpa baris lama tidak ditulis");
it("file status: langkah tercatat dilewati dengan '(sudah)'; file dihapus setelah selesai");
it("dry-run memuat shiplite panel-deploy dan shiplite panel-setup-code");
```

- [ ] **Step 2: Jalankan, pastikan gagal** — Run: `cd engine && node --test --disable-warning=ExperimentalWarning test/installer.test.js test/setup.test.js` — Expected: FAIL di test baru.
- [ ] **Step 3: Implementasi.**
- [ ] **Step 4: Verifikasi** — Run: `cd engine && npm test && shellcheck engine/setup/*.sh engine/setup/lib/*.sh release/*.sh` (dari akar repo untuk shellcheck) — Expected: lolos, shellcheck tanpa temuan.

### Task 11: CI ujung ke ujung, README, versi

**Files:**
- Create: `release/e2e-panel.sh`
- Modify: `.github/workflows/ci.yml`, `README.md`, `panel/README.md`, `engine/README.md`, `VERSION` (`0.2.0`)

**Interfaces:**
- Consumes: semua task sebelumnya.
- **`release/e2e-panel.sh`** (`set -euo pipefail`, dijalankan dari checkout di runner setelah bootstrap):
  1. `IP` dari `sudo jq -r .ip /etc/shiplite/panel.json`; `CA=/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt`; semua request pintu IP lewat `curl -sS --cacert <salinan CA> --connect-to "$IP:443:127.0.0.1:443" https://$IP…`.
  2. Tunggu `/api/health` lewat pintu IP (maks 60 detik).
  3. `CODE` dari `sudo shiplite panel-setup-code` (regex `[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}`).
  4. `POST /api/setup/check` → secret; TOTP dari `node --input-type=module -e` yang mengimpor `codeAt` dari `/usr/local/lib/shiplite/panel/dist/auth/totp.js`; `POST /api/setup/finish` dengan header Origin `https://$IP` dan cookie jar.
  5. `GET /api/overview` dengan cookie → 200. `GET /api/session` dengan header palsu `X-Shiplite-Entry: domain` → `entry` tetap `"ip"`.
  6. `sudo shiplite panel-deploy --domain panel.example.test --access-team uji-ci --access-aud aud-uji-ci-bukan-rahasia` → request pintu IP gagal (situs IP hilang); `curl http://127.0.0.1:4600/api/session` → 403.
  7. `sudo shiplite panel-ip on` → `/api/overview` lewat IP dengan cookie lama → 200; `/api/session` memuat `doorWarning`. `sudo shiplite panel-ip off` → pintu IP gagal lagi.
  8. `sudo shiplite periksa`: kode keluar 0 atau 1, keluaran memuat baris `✓` untuk layanan Caddy.
- **`ci.yml` job `install-test`** (`timeout-minutes: 45`): bangun dan periksa paket (tetap) → siapkan runner (tetap) → **Pasang satu baris**: `cat release-out/shiplite-install.sh | sudo SHIPLITE_PANEL_IP_TLS=internal bash -s -- --file "$PACKAGE" | tee install-1.txt`, catat durasi ke `$GITHUB_STEP_SUMMARY` (`Waktu pasang: <n> detik`), pastikan `install-1.txt` memuat `kode setup:` → `bash release/e2e-panel.sh` → uji asap (tetap, gerbang RAM) → app biasa (tetap) → **Install kedua kali**: `cat release-out/shiplite-install.sh | sudo bash -s -- --file "$PACKAGE"`, keluaran memuat `install (update` → panel sehat: aktif, sha = `COMMIT`, `panel.json` `.domain == "panel.example.test"` dan `.ipOpen == false`, `deployed_at` berubah, health, versi → sisanya tetap. Langkah manual lama (`register panel`, `agent-access panel`, `env-set PANEL_ORIGIN/CF_ACCESS_*`) dihapus. Diagnosis ditambah `sudo shiplite periksa || true` dan `sudo cat /etc/caddy/sites/_panel.caddy`.
- **README:** bagian Pasang = perintah satu baris, apa yang tercetak di akhir, setup di browser, `sudo shiplite periksa`, update = perintah yang sama, darurat (`panel-ip on`, terowongan SSH), Access dan domain dari Pengaturan → Pintu masuk; langkah panel manual lama dihapus. `panel/README.md`: pengembangan lokal dengan `PANEL_DOORS_FILE` + `PANEL_DEV_ORIGIN`, CLI `setup-code`. `engine/README.md`: perintah baru.

- [ ] **Step 1:** Tulis `release/e2e-panel.sh` dan ubah `ci.yml`.
- [ ] **Step 2: Verifikasi lokal** — Run: `shellcheck release/*.sh && node --test 'release/*.test.mjs' && node release/check-public.mjs && cd engine && npm test && cd ../panel && npm test && npm run lint && npm run typecheck && npm run build && cd .. && bash release/build.sh && bash release/check-package.sh release-out/shiplite.tar.gz` — Expected: semua lolos; `check-public: bersih`. Job `install-test` sendiri baru terbukti di Gerbang A.
- [ ] **Step 3:** README dan `VERSION`, lalu ulangi `node release/check-public.mjs` — Expected: bersih.

### Task 12: Review akhir, commit, gerbang rilis

- [ ] **Step 1: Review akhir seluruh perubahan** (model paling mampu) **plus tinjauan keamanan khusus** atas: gerbang pintu dan origin (Task 1), batas percobaan (Task 2), setup (Task 3), aksi pintu (Task 4, 8), teks situs Caddy dan `applyPanel` (Task 7), aturan SSH dan root di installer (Task 10). Temuan Critical/Important diperbaiki dengan test dulu.
- [ ] **Step 2: Satu commit** di `main` (pesan: `Shiplite 0.2.0: pasang satu baris dan masuk lewat IP`), tanpa push.
- [ ] **Step 3: GERBANG A — minta persetujuan pemilik** untuk push `main`, memperbaiki sampai CI hijau (termasuk `install-test` ujung ke ujung; catat waktu pasang dan angka RAM), lalu tag `v0.2.0-rc.1`.
- [ ] **Step 4: GERBANG B — minta persetujuan pemilik** untuk update server produksi: `curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.2.0-rc.1/shiplite-install.sh | sudo bash -s -- --version v0.2.0-rc.1`. Cek: semua app dan domain normal; panel lewat domainnya dengan Access seperti sebelumnya; `https://<ip>` tertutup; `sudo shiplite panel-ip on` → sertifikat IP terbit, login lewat IP dengan password + 2FA berhasil, dashboard menampilkan peringatan → `sudo shiplite panel-ip off`; `sudo shiplite periksa` tanpa ✗. Gagal → `panel-ip off` dan pasang ulang `v0.1.0` dengan perintah yang sama (`--version v0.1.0`).
- [ ] **Step 5:** Dengan persetujuan pemilik: tag `v0.2.0`. Tiga penguji dari pemilik (menjelang atau sesudah rilis) mengukur waktu dari perintah sampai dashboard di VPS mereka.
