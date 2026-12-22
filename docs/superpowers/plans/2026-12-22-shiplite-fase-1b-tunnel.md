# Shiplite Fase 1b: Panel lewat tunnel — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Catatan 2026-12-22:** port tunnel pindah dari 4601/4602 ke **461/462** (di bawah 1024, supaya kernel menolak app yang mencoba memakainya) di perbaikan akhir. `RESERVED_PORTS` dan pemeriksaan port bentrok dihapus karena tidak diperlukan lagi. Teks task di bawah dibiarkan seperti saat dikerjakan.

**Goal:** Server baru berakhir dengan alamat panel `https://<acak>.trycloudflare.com`, dan pengguna selalu diberi tahu kalau alamat itu berganti atau mati.

**Architecture:** cloudflared (quick tunnel, unit systemd sendiri) → situs Caddy khusus loopback yang menandai `X-Shiplite-Entry: tunnel` → panel. Alamat tunnel tidak disimpan engine; engine dan panel membacanya langsung dari server metrics cloudflared. Pintu IP Fase 1 tetap ada sebagai cadangan, dan terowongan SSH (`local`) selalu diterima.

**Tech Stack:** Node 24 ESM + `node --test` (engine, nol dependensi), TypeScript + Hono + React 19 + vitest (panel), bash, Caddy 2, systemd, cloudflared.

**Spec:** `docs/roadmap/2026-12-22-fase-1b-panel-lewat-tunnel.md` (induk: `docs/roadmap/2026-12-21-fase-1-pasang-dan-masuk.md`)

## Global Constraints

- Satu commit di `main` setelah semua task dan review selesai. Task tidak membuat commit, branch, atau push. Push, tag, dan server produksi hanya dengan izin pemilik.
- Repo publik: tidak ada IP server atau domain pribadi. Test memakai IP RFC 5737 dan `*.example.com`; `node release/check-public.mjs` harus mencetak `check-public: bersih`.
- Engine tanpa dependensi, `// @ts-check` + JSDoc. Panel: tidak ada dependensi runtime baru.
- Teks untuk pengguna berbahasa Indonesia, gaya pesan Fase 1. Teks lama tidak diubah kecuali disebut di sini.
- Port: panel `4600`, situs loopback tunnel `461`, metrics cloudflared `462`. Ketiganya hanya di `127.0.0.1`.
- RAM terpakai (Pss_Anon + Pss_Shmem) Caddy + panel + cloudflared < 100 MB.
- Pintu `tunnel` tidak lebih lemah dari pintu `ip`: password + 2FA, batas per IP (/64), jeda kelas remote, perangkat tepercaya, body 64 KB, `sameOrigin`, cookie `Secure`.
- Semua `apt-get` memakai `-o DPkg::Lock::Timeout=600`. shellcheck (image `koalaman/shellcheck:stable`) bersih.
- Perintah verifikasi panjang dijalankan dengan `timeout`. Installer, bootstrap, dan e2e tidak pernah dijalankan di laptop.

## Hasil spike (2026-12-22, cloudflared 2026.12.2 di Docker) — sudah selesai

- Memori terpakai saat diam: RssAnon ± 16,5 MB (RSS 40 MB). Fase 1 di CI: 37–48 MB, jadi perkiraan total 55–65 MB. Lanjut.
- `GET /quicktunnel` → `{"hostname":"…"}`, dan **tetap menjawab hostname walau tunnel putus**. Yang menunjukkan hidup adalah `GET /ready`: `200` tersambung, `503` putus. Jadi "tunnel hidup" = `/ready` 200 **dan** hostname valid.
- Jaringan putus sekitar satu menit lalu kembali: tersambung lagi dengan hostname yang **sama**. Proses baru = hostname baru.
- `X-Shiplite-Entry` kiriman pengunjung diteruskan cloudflared apa adanya, jadi wajib ditimpa Caddy.
- `Cf-Connecting-IP` palsu ditolak Cloudflare (403); yang sampai ke origin adalah IP asli pengunjung.
- DNS alamat baru muncul ± 2 detik setelah tunnel tersambung (satu pengukuran), jadi uji e2e menunggu `/api/health` 200, bukan langsung menembak.
- `--config /dev/null` membuat quick tunnel jalan walau server punya `config.yml` cloudflared sendiri.

## Review Focus

1. **Server lama di-update** (`panel.json` v2, Access aktif): tidak ada pintu yang berubah, cloudflared tidak jalan, `periksa` tetap 0 masalah. (Task 2, Task 3)
2. **App mencoba memakai port 461/462:** ditolak kernel (`EACCES`), juga saat tunnel mati dan lewat `shiplite exec`; manifest dengan port di bawah 1024 ditolak saat deploy. App lama di 4601/4602 tidak terpengaruh. (perbaikan akhir)
3. **Update Shiplite atau `panel-deploy` ulang saat tunnel hidup:** alamat tidak berganti, karena cloudflared tidak di-restart. (Task 2)
4. **Pengguna menutup pintu yang sedang dipakainya dari dashboard:** ditolak, supaya jawaban tidak putus di tengah dan ia tidak terkunci. (Task 6)
5. **Cloudflare tidak terjangkau** saat instalasi, saat login SSH, atau saat `panel-url`: selalu selesai dalam batas waktu dan memberi jalan lain, tidak menggantung. (Task 2, 3, 4)

## File Structure

| File | Tanggung jawab |
|---|---|
| `engine/lib/tunnel.js` (baru) | Port, nama unit, baca status cloudflared, nyala/mati layanan |
| `engine/systemd/shiplite-tunnel.service` (baru) | Unit cloudflared |
| `engine/lib/panel.js` | State v3, situs loopback, urutan terapkan, default dan fallback server baru |
| `engine/lib/{cli,agent,doctor,manifest}.js` | Perintah, op agent, cek, port cadangan |
| `engine/setup/{install,bootstrap}.sh`, `engine/setup/motd/60-shiplite-panel` (baru) | Paket cloudflared, unit, baris login SSH, pesan akhir |
| `panel/src/tunnel.ts` (baru) | Pembaca status tunnel dengan cache |
| `panel/src/{doors,config,index}.ts`, `panel/src/http/app.ts` | Pintu `tunnel`, `local` selalu diterima, API |
| `panel/src/monitor/{monitor,messages}.ts` | Pesan alamat berganti, mati, pulih |
| `panel/web/src/**` | Kartu tunnel di Pintu masuk, ajakan mengisi Telegram |
| `release/*.sh`, `.github/workflows/ci.yml`, README, `VERSION` | Uji ujung ke ujung, RAM, dokumentasi |

---

### Task 1: Modul tunnel di engine

**Files:** Create `engine/lib/tunnel.js`, `engine/systemd/shiplite-tunnel.service`, `engine/test/tunnel.test.js`. Modify `engine/lib/system.js`, `engine/lib/manifest.js`, `engine/test/manifest.test.js`.

**Interfaces — Produces:**
```js
// tunnel.js
export const TUNNEL_PORT = 4601;
export const TUNNEL_METRICS_PORT = 4602;
export const TUNNEL_METRICS_URL = "http://127.0.0.1:4602";
export const TUNNEL_UNIT = "shiplite-tunnel.service";
/** @typedef {{ host: string | null, ready: boolean }} TunnelStatus */
/** @param {typeof fetch} [fetchFn] @param {number} [timeoutMs] default 2000 @returns {Promise<TunnelStatus>} tidak pernah melempar */
export async function readTunnel(fetchFn, timeoutMs)
/** Tunggu ready + host, cek tiap 2 detik lewat sys.sleep. @returns {Promise<string | null>} host, null = habis waktu */
export async function waitTunnel({ sys, fetch }, limitMs = 60_000)
export function tunnelInstalled(paths)   // boolean: paths.cloudflaredBin ada
export function startTunnel(sys)         // systemctl enable --now TUNNEL_UNIT (must)
export function stopTunnel(paths, sys)   // systemctl disable --now; tidak apa-apa kalau file unit tidak ada
// system.js: paths.cloudflaredBin = at("usr","bin","cloudflared")
// manifest.js
export const RESERVED_PORTS = new Map([[4601, "tunnel panel"], [4602, "tunnel panel"]]);
```

- [ ] **Step 1: Test yang gagal** di `tunnel.test.js`, dengan `fetch` palsu:
  - `/ready` 200 + hostname valid → `{host:"abc-def.trycloudflare.com", ready:true}`.
  - `/ready` 503 + hostname → `{host:"abc-def.trycloudflare.com", ready:false}`.
  - fetch melempar, JSON rusak, hostname `""`, dan hostname `evil.example.com` → `{host:null, ready:false}`. Hostname wajib cocok `/^[a-z0-9-]+\.trycloudflare\.com$/`.
  - `waitTunnel` mengembalikan host begitu siap; dengan `limitMs: 6000` dan tidak pernah siap → `null` setelah total `sleep` 6000 ms.
  - `stopTunnel` tanpa file unit di `paths.systemdDir` tidak menjalankan `systemctl`.
  - Isi unit memuat persis `ExecStart=/usr/bin/cloudflared tunnel --config /dev/null --no-autoupdate --url http://127.0.0.1:4601 --metrics 127.0.0.1:4602`, `DynamicUser=yes`, `Restart=always`, `RestartSec=15`, `StartLimitIntervalSec=0`.
- [ ] **Step 2: Test manifest:** `conflicts()` untuk app dengan port 4601 memuat `port 4601 dicadangkan untuk tunnel panel`; port 4600 dan 4603 tidak kena aturan ini.
- [ ] **Step 3:** `cd engine && node --test test/tunnel.test.js test/manifest.test.js` → FAIL (modul belum ada).
- [ ] **Step 4:** Implementasikan. Unit juga memakai `After=network-online.target`, `Wants=network-online.target`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`, `MemoryMax=128M`, `WantedBy=multi-user.target`.
- [ ] **Step 5:** Perintah yang sama → PASS. Cek unit: `docker run --rm -v "$PWD/systemd:/u:ro" ubuntu:24.04 bash -c "apt-get update -qq && apt-get install -yqq systemd >/dev/null && systemd-analyze verify /u/shiplite-tunnel.service"`; satu-satunya keluhan yang boleh ada adalah `/usr/bin/cloudflared` tidak ditemukan.

---

### Task 2: State v3, situs loopback, default server baru

**Files:** Modify `engine/lib/panel.js`, `engine/lib/system.js` (komentar format), `engine/test/panel.test.js`, `engine/test/caddy-validate.test.js`.

**Interfaces**
- Consumes: Task 1.
- Produces:
```js
/** PanelState mendapat kolom: tunnel: boolean */
export async function setPanelTunnel(ctx, open, opts = {})  // opts.fromPanel; → Promise<PanelState>
// ctx mendapat tunnelWaitMs?: number (default 60000; test: 0)
// doors.json: { ip, ipOpen, domain, access, tunnel, tunnelMetrics: "http://127.0.0.1:4602" }
// panelDoorsView(...) mendapat tunnel: boolean
```

- [ ] **Step 1: Test state.** v2 → sama + `tunnel:false`; `{"domain":…}` lama → `tunnel:false`; `applyPanel` menulis `version: 3`; v3 dengan `tunnel` bukan boolean → pesan "rusak" yang sudah ada.
- [ ] **Step 2: Test render.** `tunnel:true` menambah blok ini, byte per byte, di akhir file (dipisah satu baris kosong dari blok lain):
```
http://:4601 {
	bind 127.0.0.1
	encode zstd gzip
	header -Server
	request_body {
		max_size 64KB
	}
	reverse_proxy 127.0.0.1:4600 {
		header_up X-Real-IP {header.Cf-Connecting-IP}
		header_up X-Shiplite-Entry tunnel
	}
}
```
  Validasi Caddy di Docker: hanya tunnel, dan domain + tunnel + IP sekaligus.
- [ ] **Step 3: Test urutan `applyPanel`.** Menutup: `disable --now` dijalankan sebelum situs Caddy ditulis. Membuka: `enable --now` dijalankan setelah `panel.json` ditulis. Tidak berubah dan `tunnel:true`: hanya `enable --now`, tidak pernah `restart`. `tunnel:false` di server tanpa file unit: tidak ada `systemctl` untuk tunnel.
- [ ] **Step 4: Test `setPanelTunnel`.**
  - `open` tanpa cloudflared → DeployError `cloudflared belum terpasang; jalankan installer lagi: ` + perintah satu baris yang sama dengan `INSTALL` di `doctor.js`.
  - Ada app terdaftar dengan manifest aktif di port 4601 atau 4602 → DeployError `port 4601 dipakai app "x"; ganti port app itu dulu`, tidak ada file yang berubah.
  - `enable --now` gagal → state kembali `tunnel:false` (Caddy dan `panel.json` ikut kembali), lalu DeployError.
  - `fromPanel` + `open` saat Access aktif → ditolak: `Access aktif: pintu tunnel hanya bisa dibuka dari terminal (sudo shiplite panel-tunnel on)`.
  - `fromPanel` + tutup tanpa domain dan pintu IP tertutup → ditolak: `pintu tunnel tidak bisa ditutup dari panel selama belum ada pintu lain`.
- [ ] **Step 5: Test aturan lain.** `setPanelAccess(nyala)` dan `panelDeploy` dengan Access baru → `tunnel:false`. `setPanelIpDoor(false, {fromPanel:true})` boleh kalau `tunnel` terbuka walau tanpa domain. `setPanelDomain(null)` boleh kalau `ipOpen` **atau** `tunnel`.
- [ ] **Step 6: Test `panelDeploy`.** "Pasang pertama" = `readActiveManifest(paths, "panel") === null` sebelum deploy.
  - `prev === null`, cloudflared ada → `{tunnel:true, ipOpen:false}`.
  - `prev === null` dengan `SHIPLITE_PANEL_TUNNEL=off`, tanpa cloudflared, atau port bentrok → `{tunnel:false, ipOpen:true}` (Fase 1).
  - Pasang pertama dan `waitTunnel` habis waktu, atau `startTunnel` gagal → `{tunnel:false, ipOpen:true}` dan log `! Tunnel panel tidak hidup; pintu IP dibuka sebagai gantinya.`
  - Panel sudah pernah aktif dan tunnel tidak hidup → pintu IP **tidak** dibuka; log `! Tunnel panel mati. Cek: sudo shiplite periksa`.
  - Berhasil → log `Panel aktif: https://<host>`.
- [ ] **Step 7: Pesan.** Ganti `LOCKED` menjadi `! Semua pintu panel tertutup. Yang tersisa terowongan SSH: ssh -L 4600:127.0.0.1:4600 <user>@<server>, lalu http://localhost:4600`, dicetak kalau tidak ada domain, IP, maupun tunnel. Konstanta `TUNNEL` diganti nama jadi `SSH_ONLY` (teks tetap).
- [ ] **Step 8:** `node --test test/panel.test.js test/caddy-validate.test.js`: FAIL sebelum implementasi, PASS sesudahnya, 0 skipped.

---

### Task 3: Perintah, agent, dan `periksa`

**Files:** Modify `engine/lib/cli.js`, `engine/lib/agent.js`, `engine/lib/doctor.js`, `engine/systemd/shiplite-agent@.service` (daftar op di komentar), `engine/README.md`; test `cli.test.js`, `agent.test.js`, `doctor.test.js`.

**Interfaces**
- Consumes: Task 1, Task 2.
- Produces: `sudo shiplite panel-tunnel on|off`; `sudo shiplite panel-url [--motd]`; agent op `panel-tunnel {open: boolean}` → `panelDoorsView` (masuk `MUTATING`; total 13 op).

- [ ] **Step 1: Test `panel-tunnel`.** `on` + tunnel siap → `Pintu tunnel panel terbuka: https://<host>` dan `Alamat ini bisa berganti. Lihat lagi: sudo shiplite panel-url`. `on` + habis waktu 60 detik → `! Tunnel belum tersambung. Cek: sudo shiplite periksa`, exit 0. `on` saat Access aktif → tambahan `! Access aktif, tapi lewat pintu tunnel Access tidak dicek (password dan 2FA tetap wajib). Tutup lagi: sudo shiplite panel-tunnel off`. `off` → `Pintu tunnel panel tertutup.`
- [ ] **Step 2: Test `panel-url`,** satu baris per pintu yang terbuka, kolom rata, lalu cadangan:
```
Domain     https://panel.example.com
Tunnel     https://abc-def.trycloudflare.com
IP         https://203.0.113.10
Cadangan   ssh -L 4600:127.0.0.1:4600 budi@203.0.113.10  lalu buka http://localhost:4600
```
  Tunnel putus → `Tunnel     mati (cek: sudo shiplite periksa)`. Tanpa pintu → `Tidak ada pintu panel yang terbuka.` lalu Cadangan. User dari `SUDO_USER`, kalau kosong `<user>`; IP kosong → `<ip-server>`.
- [ ] **Step 3: Test `panel-url --motd`,** paling banyak satu baris: tunnel hidup → `Panel: https://<host>`; tunnel terbuka tapi putus → `! Tunnel panel mati. Cek: sudo shiplite periksa`; tanpa tunnel → alamat domain, lalu IP; tanpa pintu atau panel belum dipasang → kosong. Selalu exit 0, juga saat `panel.json` rusak.
- [ ] **Step 4: Test `panel-setup-code`** saat tunnel terbuka: tunggu maks 60 detik, lalu cetak persis:
```
Panel      https://<host>
Kode setup XXXX-XXXX (berlaku 60 menit)
Alamat ini bisa berganti. Lihat lagi: sudo shiplite panel-url
Cadangan   ssh -L 4600:127.0.0.1:4600 <user>@<ip>  lalu buka http://localhost:4600
```
  Habis waktu → baris Panel diganti `! Tunnel panel belum tersambung. Cek: sudo shiplite periksa`; kode dan Cadangan tetap dicetak. Tanpa tunnel → keluaran Fase 1 tidak berubah.
- [ ] **Step 5: Test `panel-user`:** alamat dipilih dari domain → tunnel hidup → IP yang terbuka → `http://localhost:4600`.
- [ ] **Step 6: Test agent:** `open` bukan boolean → `open harus true atau false`; aksi lewat agent memakai `fromPanel: true` dan tidak menunggu tunnel; perubahan dicatat ke journald.
- [ ] **Step 7: Test `periksa`.** `tunnel:true` + hidup → ✓ `Tunnel panel jalan: https://<host>`. Putus → ✗ `Tunnel panel tidak tersambung`, perbaiki `sudo systemctl restart shiplite-tunnel`. `tunnel:false` + cloudflared ada → tidak ada baris. cloudflared tidak ada → `!` `cloudflared belum terpasang (pintu tunnel tidak bisa dibuka)`, perbaiki = `INSTALL`.
- [ ] **Step 8:** RED → implementasi → `node --test test/cli.test.js test/agent.test.js test/doctor.test.js` PASS. Bantuan CLI dan `engine/README.md` memuat dua perintah baru.

---

### Task 4: Installer dan baris login SSH

**Files:** Modify `engine/setup/install.sh`, `engine/setup/bootstrap.sh`, `release/check-package.sh`, `engine/test/setup.test.js`. Create `engine/setup/motd/60-shiplite-panel`.

**Interfaces — Consumes:** `shiplite panel-url --motd`, keluaran `panel-setup-code` (Task 3), unit (Task 1), fallback di `panelDeploy` (Task 2).

- [ ] **Step 1: Test `step_cloudflared`** (perintah palsu lewat PATH, seperti test langkah yang ada; sesudah `step_node`, label `cloudflared (tunnel panel)`): sudah terpasang → tidak ada `apt-get`; berhasil → repo `https://pkg.cloudflare.com/cloudflared any main` dengan `signed-by` ke keyring; `curl` atau `apt-get install` gagal → exit 0, cetak `! cloudflared gagal dipasang; panel memakai pintu IP. Ulangi nanti dengan installer yang sama.`, dan file sources + keyring dihapus lagi supaya `apt-get update` berikutnya tidak rusak.
- [ ] **Step 2: Test pemasangan file:** `step_units` memasang `shiplite-tunnel.service` tanpa `enable`, `start`, atau `restart`; `/etc/update-motd.d/60-shiplite-panel` terpasang mode 755.
- [ ] **Step 3: Test skrip motd** dengan `shiplite` palsu: mencetak keluarannya; `shiplite` tidak ada, gagal, atau menggantung → tidak mencetak apa pun dan exit 0 dalam ≤ 5 detik. Isi: `#!/bin/sh` lalu `timeout 4 /usr/local/bin/shiplite panel-url --motd 2>/dev/null || true` (seam test: `SP_SHIPLITE_BIN`).
- [ ] **Step 4: Test bootstrap:** baris tunggu menjadi `menunggu alamat panel (maks 90 detik)…`; empat baris `panel-setup-code` tampil utuh sebagai langkah 1; `SHIPLITE_PANEL_TUNNEL=off` sampai ke `panel-deploy`.
- [ ] **Step 5:** RED → implementasi → `node --test test/setup.test.js test/installer.test.js` PASS; shellcheck bersih (file motd ikut dicek, juga di CI); `bash release/build.sh && bash release/check-package.sh release-out/shiplite.tar.gz` OK dan paket memuat unit + motd.
- [ ] **Step 6: Bukti repo apt:** jalankan isi `step_cloudflared` di `docker run --rm ubuntu:24.04` (dengan `curl gnupg ca-certificates`), lalu `cloudflared --version` menjawab. Ini menentukan nama key yang benar (`cloudflare-public-v2.gpg` atau `cloudflare-main.gpg`).

---

### Task 5: Panel — pintu `tunnel` dan `local` selalu diterima

**Files:** Create `panel/src/tunnel.ts`, `panel/tests/tunnel.test.ts`. Modify `panel/src/doors.ts`, `panel/src/index.ts`, `panel/src/http/app.ts`, `panel/tests/{doors,http,setup}.test.ts`.

**Interfaces**
- Consumes: `doors.json` (Task 2).
- Produces:
```ts
// doors.ts — Doors mendapat: tunnel: boolean; tunnelMetrics: string
//   (schema default: false dan "http://127.0.0.1:4602", supaya doors.json v0.2 tetap terbaca)
export type Entry = "ip" | "domain" | "tunnel" | "local";
export function entryOf(header: string | undefined): Entry | null; // undefined → "local"; nilai tak dikenal → null
export function allowedOrigins(doors, entry, port, devOrigin, tunnelHost: string | null): string[];
export function panelUrl(doors: Doors, tunnelHost: string | null): string | null; // domain → tunnel → ip
// tunnel.ts
export type TunnelStatus = { host: string | null; ready: boolean };
export type TunnelReader = {
  read(): Promise<TunnelStatus>;                                   // selalu segar; menyimpan host terakhir
  hostFor(requestHost: string | undefined): Promise<string | null>; // cache; segarkan kalau beda, maks sekali per 2 detik
  cached(): string | null;
};
export function createTunnelReader(deps: { metricsUrl: () => string; fetch: typeof fetch; now: () => number }): TunnelReader;
// PanelDeps mendapat: tunnel: TunnelReader
```

- [ ] **Step 1: Test `tunnel.ts`:** aturan `read()` sama dengan `readTunnel` di Task 1 (batas waktu 2 detik, tidak melempar). `hostFor("abc.trycloudflare.com")` dengan cache sama → 0 fetch. Host beda → satu penyegaran; 50 panggilan serentak dengan Host palsu dalam 2 detik → paling banyak satu penyegaran, hasilnya host dari metrics, bukan Host kiriman.
- [ ] **Step 2: Test gerbang.**
  - `local` → halaman, `/api/setup/status`, dan login jalan walau semua pintu tertutup dan walau `doors.json` hilang.
  - `tunnel` → 403 `Pintu tunnel tertutup.` saat `tunnel:false`; diterima saat `true`, Access tidak dicek.
  - Header `X-Shiplite-Entry: ngawur` → 403 `Pintu tidak dikenal.`
  - `ip` saat pintu IP tertutup → 403 seperti sekarang.
- [ ] **Step 3: Test keamanan pintu.**
  - POST lewat `tunnel` dengan Origin = host saat ini → lolos; host lama setelah alamat berganti, atau `https://lain.trycloudflare.com` → 403 `Origin tidak diizinkan`.
  - Cookie sesi dan perangkat `Secure` di `tunnel`.
  - Jeda login di `tunnel` memakai kunci `user:`; jeda yang penuh di sana tidak menahan `local`.
  - Di `local`, `X-Real-IP` diabaikan: 6 login gagal dengan 6 nilai `X-Real-IP` berbeda → yang keenam 429.
- [ ] **Step 4: Test `doorWarning`:** `tunnel` + Access → `Pintu tunnel terbuka sementara Cloudflare Access aktif. Tutup dengan: sudo shiplite panel-tunnel off`; IP dan tunnel sama-sama terbuka → kedua kalimat, dipisah spasi. `describeDoorChange` mencatat `tunnel: tertutup → terbuka`.
- [ ] **Step 5:** RED → implementasi (hapus komentar lama yang menyebut `local` butuh pintu IP) → `npx vitest run tests/tunnel.test.ts tests/doors.test.ts tests/http.test.ts tests/setup.test.ts` PASS; `npm run typecheck && npm run lint` bersih.

---

### Task 6: Panel — pemberitahuan dan API pintu tunnel

**Files:** Modify `panel/src/monitor/{monitor,messages}.ts`, `panel/src/http/app.ts`, `panel/src/agent.ts`, `panel/src/index.ts`; test `monitor.test.ts`, `http.test.ts`, `system-agent.test.ts`.

**Interfaces**
- Consumes: `TunnelReader`, `panelUrl` (Task 5); agent op `panel-tunnel` (Task 3).
- Produces: `MonitorDeps.tunnel: () => Promise<TunnelStatus | null>` (null = pintu tunnel tertutup); `POST /api/doors/tunnel {open}`; `GET /api/doors` mendapat `tunnel: boolean, tunnelHost: string | null, tunnelReady: boolean, telegram: "off" | "no-chat" | "on"`; `GET /api/session` mendapat `notice: string | null`.

- [ ] **Step 1: Test monitor** (satu `tick` = satu pemeriksaan):
  - Host pertama untuk satu kanal → `🔗 Alamat panel: https://a.trycloudflare.com`, sekali saja.
  - Host berubah → `🔗 Alamat panel berganti: https://b.trycloudflare.com`, sekali; juga setelah monitor dibuat ulang dengan database yang sama (reboot).
  - Kanal Telegram baru ditambahkan belakangan → alamat saat itu dikirim sekali ke Telegram saja. Penanda di `kv` per kanal: `tunnel-announced:<kanal>`.
  - Satu pemeriksaan gagal → tidak ada pesan. Dua berturut-turut → satu alert `Tunnel panel mati sejak HH:MM` (kritis, jam pemeriksaan gagal pertama, zona waktu panel) dengan detail `Cek: sudo shiplite periksa. Jalan cadangan: ssh -L 4600:127.0.0.1:4600 <user>@<server>, lalu http://localhost:4600`.
  - Hidup lagi → satu pesan `✅ Tunnel panel pulih: https://…`, tanpa pesan "berganti" tambahan walau alamatnya beda.
  - Pintu ditutup saat alert terbuka → alert ditutup tanpa pesan.
- [ ] **Step 2: Test API.** `POST /api/doors/tunnel`: `open` saat Access aktif → 409; tutup saat `entry === "tunnel"` → 409 `Tutup pintu tunnel saat membuka panel lewat pintu lain, supaya tidak terkunci.`; berhasil → audit `pintu-tunnel`. `POST /api/doors/ip` tutup sekarang ditolak hanya kalau `entry === "ip"`, dengan pesan `Tutup pintu IP saat membuka panel lewat pintu lain, supaya tidak terkunci.`
- [ ] **Step 3: Test `notice`:** tunnel terbuka dan Telegram bukan `on` → `Alamat panel bisa berganti. Isi Telegram supaya alamat baru sampai ke HP kamu.`; selain itu `null`.
- [ ] **Step 4:** RED → implementasi → `npx vitest run tests/monitor.test.ts tests/http.test.ts tests/system-agent.test.ts` PASS; typecheck dan lint bersih.

---

### Task 7: Dashboard

**Files:** Modify `panel/web/src/api.ts`, `panel/web/src/main.tsx`, `panel/web/src/pages/Doors.tsx`.

**Interfaces — Consumes:** API Task 6.

- [ ] **Step 1:** `TunnelCard` jadi kartu pertama di Pintu masuk, mengikuti pola `IpCard`. Judul `Pintu tunnel`, deskripsi `Membuka panel lewat Cloudflare tanpa domain dan tanpa akun. Alamatnya acak dan bisa berganti.` Status: `Terbuka` / `Menyambung…` (terbuka tapi belum `tunnelReady`) / `Tertutup`. Alamat tampil sebagai tautan. Tombol `Buka pintu tunnel` (tersembunyi saat Access aktif, diganti teks `sudo shiplite panel-tunnel on`), `Tutup pintu tunnel` (hanya kalau `entry !== "tunnel"` dan ada domain atau pintu IP).
- [ ] **Step 2:** Kalau `telegram !== "on"`, kartu itu menampilkan langkah mengisi Telegram, sama dengan `panel/README.md` baris 100-101.
- [ ] **Step 3:** `IpCard`: `canClose = view.ipOpen && view.entry !== "ip" && (view.domain !== null || view.tunnel)`.
- [ ] **Step 4:** Shell menampilkan `session.notice` sebagai Callout `info` dengan tautan ke `/settings/doors`, di bawah `doorWarning`. Setelah setup admin, pesan ini langsung terlihat karena sesi dimuat ulang.
- [ ] **Step 5:** `npm run typecheck && npm run lint && npm run build` bersih. Jalankan panel hasil build dengan `doors.json` dan metrics palsu, lalu ambil screenshot kartu dalam tiga status dan Callout-nya; simpan path-nya di laporan.

---

### Task 8: CI, uji RAM, dokumentasi, versi

**Files:** Modify `.github/workflows/ci.yml`, `release/e2e-panel.sh`, `release/smoke-test.sh`, `README.md`, `panel/README.md`, `engine/README.md`, `release/shiplite-install.sh` (komentar dan bantuan: contoh `--user` memakai `bootstrap`), `VERSION` (`0.3.0`).

- [ ] **Step 1:** `install-test` menjadi matrix `door: [tunnel, ip]`, `fail-fast: false`. Jalur `ip` memasang dengan `SHIPLITE_PANEL_TUNNEL=off SHIPLITE_PANEL_IP_TLS=internal`. Cek kode setup menerima `kode setup:` atau `Kode setup `. `release.yml` tidak berubah: job `verify` memakai `install`, yang tidak memasang panel di server tanpa `panel.json`.
- [ ] **Step 2:** `e2e-panel.sh` menerima `DOOR=tunnel|ip`. Jalur `ip` = urutan sekarang, dengan langkah 6 berubah: request lokal tanpa header sekarang **401** (`Belum login`), bukan 403.
- [ ] **Step 3:** Jalur `tunnel`:
  1. `.tunnel == true`, `.ipOpen == false`; alamat dari `panel-url`; tunggu `/api/health` 200 maks 60 detik.
  2. Setup admin dan login lewat alamat tunnel; `X-Shiplite-Entry: domain` palsu tetap `entry: "tunnel"`.
  3. `systemctl restart shiplite-tunnel` → `panel-url` dan `run-parts /etc/update-motd.d` menampilkan alamat baru yang beda, `/api/health` 200 di sana.
  4. `panel-deploy` domain + Access → `shiplite-tunnel` tidak aktif, alamat tunnel tidak menjawab panel lagi.
  5. `panel-tunnel on` → `doorWarning` ada; tunnel dibiarkan hidup untuk uji RAM dan update.

  Kalau Cloudflare tidak memberi alamat, restart unit sekali; gagal lagi → `::error::Cloudflare tidak memberi alamat quick tunnel`.
- [ ] **Step 4:** `smoke-test.sh` ikut mengukur `shiplite-tunnel` kalau aktif: `RAM saat diam: … (Caddy …, panel …, cloudflared …)`, batas tetap 100 MB. CI jalur `tunnel` gagal kalau `cloudflared` tidak ada di baris itu. Setelah install kedua: `.tunnel` tetap `true` dan alamatnya sama dengan sebelum update.
- [ ] **Step 5:** README: hasil akhir instalasi (blok empat baris), `panel-url`, `panel-tunnel`, terowongan SSH selalu bisa dipakai, HTTPS berakhir di Cloudflare (password dan 2FA melewati Cloudflare), quick tunnel tanpa jaminan uptime, cloudflared diperbarui lewat `sudo apt update && sudo apt upgrade` (unattended-upgrades bawaan Ubuntu tidak mencakup repo Cloudflare).
- [ ] **Step 6:** Verifikasi penuh, bagian yang tidak saling bergantung dijalankan bersamaan: engine `npm test`; panel `npm test`, typecheck, lint, build; `node --test 'release/*.test.mjs'`; shellcheck; build + check-package; check-public; gitleaks (`ghcr.io/gitleaks/gitleaks:v8.30.1 dir`). Semua lolos, 0 skipped.

---

### Task 9: Review akhir, commit, gate

- [ ] **Step 1:** Review seluruh perubahan (model terkuat) dan review keamanan khusus: pintu `tunnel`, `local` selalu diterima, `X-Real-IP`/`Cf-Connecting-IP`, unit cloudflared, skrip motd yang jalan sebagai root. Satu gelombang perbaikan, satu review ulang.
- [ ] **Step 2:** Satu commit di `main`: `Shiplite 0.3.0: panel lewat tunnel`. Tidak di-push.
- [ ] **Step 3 (Gate A, izin pemilik):** push, CI hijau di kedua jalur, tag `v0.3.0-rc.1`.
- [ ] **Step 4 (Gate B, izin pemilik):** cek baca-saja dulu (`panel.json` v2, port 461/462 kosong, `net.ipv4.ip_unprivileged_port_start` = 1024). Update: `… | sudo bash -s -- --version v0.3.0-rc.1 install` (`--version` sebelum `install`). Cek: semua app normal, domain + Access normal, `tunnel:false`, `periksa` 0 masalah, SSH tunnel bisa dipakai saat pintu IP tertutup. Lalu `panel-tunnel on` → login → `systemctl restart shiplite-tunnel` → pesan Telegram "berganti" sampai → baris login SSH benar → `panel-tunnel off`.
- [ ] **Step 5 (izin pemilik):** tag `v0.3.0`.

### Kembali ke v0.2 kalau Gate B gagal

v0.2 menolak `panel.json` versi 3, installer-nya memuat ulang Caddy lewat port 2019 (di 0.3 tertutup), dan CLI-nya tidak mengenal `panel-url`, yang dipanggil baris login SSH 0.3. Jalankan berurutan, dalam satu sesi SSH. **Mulai langkah 2 sampai langkah 5 selesai: jangan menjalankan perintah `shiplite panel-*` lain dan jangan mengubah pintu dari dashboard**, karena itu menulis `panel.json` versi 3 lagi.

1. Matikan tunnel selagi masih di 0.3 (layanannya juga dimatikan; unit yang tertinggal tidak jalan dan tidak mengganggu):
   ```bash
   sudo shiplite panel-tunnel off
   ```
   Kalau gagal (mis. Caddy sedang mati): `sudo systemctl disable --now shiplite-tunnel`, lalu lanjut.
2. Ubah `panel.json` ke versi 2, lalu lihat hasilnya (harus JSON sah, `"version": 2`, tanpa `"tunnel"`):
   ```bash
   sudo sed -i -e 's/"version": 3/"version": 2/' -e '/"tunnel":/d' /etc/shiplite/panel.json
   sudo cat /etc/shiplite/panel.json
   ```
3. Hapus baris login SSH milik 0.3 (kalau tidak, setiap login SSH mencetak seluruh teks bantuan CLI v0.2):
   ```bash
   sudo rm -f /etc/update-motd.d/60-shiplite-panel
   ```
4. Kembalikan admin API Caddy ke port 2019. Restart, bukan reload; semua situs putus beberapa detik:
   ```bash
   sudo sed -i '/^[[:space:]]*admin unix/d' /etc/caddy/Caddyfile
   sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && sudo systemctl restart caddy
   ```
   Kalau langkah ini terlewat, installer v0.2 berhenti di "Config Caddy"; jalankan `sudo systemctl restart caddy`, lalu ulangi langkah 5. Drop-in `caddy.service.d/10-shiplite.conf` boleh dibiarkan.
5. Pasang v0.2. Tag-nya `v0.2.0-rc.1` selama `v0.2.0` belum ada, dan `--version` harus sebelum `install`:
   ```bash
   curl -fsSL https://github.com/dodi345/shiplite/releases/download/v0.2.0-rc.1/shiplite-install.sh | sudo bash -s -- --version v0.2.0-rc.1 install
   ```
   Installer ini memasang ulang panel sendiri dengan pintu yang tersimpan, jadi `panel-deploy` tidak perlu dijalankan lagi.
6. Cek: `sudo shiplite version`, `sudo shiplite periksa`, `sudo shiplite list`, lalu buka panel.
