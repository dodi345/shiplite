// @ts-check
// Perintah admin `app` (dijalankan dengan sudo di server).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { registerApp, removeApp } from "./app-admin.js";
import { BackupError, listBackups, readBackupConfig, readSettings, runBackup, setupCommand, verifyBackup } from "./backup.js";
import { backupOverview, nextRun, openStorage, previousSettings, restoreAndStart, storageFields, testStorage, writeStorage } from "./backup-admin.js";
import { BackupKeyError, generateBackupKeys, parsePublic } from "./backup-crypto.js";
import { CloudflareError, detectPublicIp } from "./cloudflare.js";
import { moveOrigins, originPlan, saveDnsConfig, syncDns, testDnsToken } from "./dns-admin.js";
import { formatChecks, runChecks } from "./doctor.js";
import { APP_LOCK_WAIT_MS, DeployError, restartApp, rollback, withAppLock } from "./deploy.js";
import { setDnsMode } from "./dns-modes.js";
import { dnsStatusLines, isIpv4, originMoveLines, readDnsConfig } from "./dns.js";
import { checkEnvFile, envValueProblem, missingEnv, setEnvValue, unsetEnvValue } from "./envfile.js";
import { RuntimeError } from "./errors.js";
import { linkRepo } from "./github-setup.js";
import { isService } from "./manifest.js";
import { PANEL_NAME, panelDeploy, panelDomains, readPanelState, setPanelIpDoor, setPanelTunnel, sshFallback } from "./panel.js";
import { appPaths, isRegistered, listAppNames, readActiveManifest, readAppOrigin, readState } from "./registry.js";
import { formatRuntime, parseRuntime, parseRuntimeList, readSetup, runtimeLabel } from "./runtime.js";
import { addRuntime, ensureRuntimes, listRuntimes, removeRuntime, updateRuntime } from "./runtime-install.js";
import { S3Error } from "./s3.js";
import { must } from "./system.js";
import { readTunnel, waitTunnel } from "./tunnel.js";
import { APP_RUN_SANDBOX, appCommandArgs, knownWorkers, workerUnit } from "./workers.js";

/** @typedef {import("./system.js").System} System */
/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */

export const USAGE = `Pemakaian: sudo shiplite <perintah> [nama] [opsi]

  register <nama> [--rotate-key]  daftarkan app baru (user, folder, .env, key deploy GitHub)
  env <nama> [--keys]             ubah .env app di editor (--keys: tampilkan nama variabel saja)
  list [--json]                   semua app: status, domain, port, versi
  status <nama>                   detail satu app + health check
  logs <nama> [-f] [-n 100] [--worker <w>]
                                  log aplikasi (journald); --worker: log proses pendamping
  exec <nama> <perintah...>       jalankan perintah sebagai user app, dengan .env dan folder release-nya
                                  (mis. sudo shiplite exec grammar node dist/cli/user-create.js --email ...;
                                  app python: sudo shiplite exec tools python -m <modul> ...)
  restart <nama>                  restart + health check (mis. setelah env diubah)
  env-set <nama> <NAMA_VAR>       isi/ganti satu variabel .env (nilai dibaca dari stdin, tidak tampil)
  env-unset <nama> <NAMA_VAR>     hapus satu variabel .env
  agent-access <nama>             izinkan app ini memakai agent (untuk panel monitoring)
  rollback <nama>                 kembali ke release sebelumnya
  panel-deploy [--domain <domain> | --no-domain] [--ip <ipv4>]
               [--access-team <team> --access-aud <aud> | --no-access]
                                  pasang/perbarui panel dari paket Shiplite (server baru: panel di alamat tunnel
                                  https://<acak>.trycloudflare.com, pintu IP kalau tunnel tidak bisa dipakai);
                                  tanpa opsi: pintu tersimpan di /etc/shiplite/panel.json, IP dideteksi ulang
  panel-ip on|off                 buka/tutup pintu IP panel (darurat: on tetap bisa walau Access aktif)
  panel-tunnel on|off             buka/tutup pintu tunnel panel (alamat https sementara lewat Cloudflare)
  panel-url [--motd]              alamat panel yang terbuka + jalan cadangan SSH (--motd: satu baris)
  panel-setup-code                cetak kode setup admin pertama panel (sekali pakai, berlaku 60 menit)
  panel-user add|reset <nama>     kode setup untuk pengguna panel baru, atau reset password + 2FA-nya
  github-link <nama> <pemilik/repo>
                                  hubungkan app dengan repositori GitHub-nya, atau pindahkan; secret DEPLOY_* di
                                  repositori itu selanjutnya diisi Shiplite
  remove <nama> [--purge]         hapus app (--purge: termasuk data dan user sistem)

Backup off-site (penyimpanan S3, mis. Cloudflare R2; terenkripsi; otomatis tiap hari 03:00 WIB):
  backup-setup [--keep-key | --public-key <spb-pub-...>]
                                  atur penyimpanan + buat kunci enkripsi (kunci privat ditampilkan sekali)
  backup-now [nama]               backup sekarang (semua app, atau satu)
  backup-status                   hasil backup terakhir per app + jadwal berikutnya
  backup-list <nama>              daftar backup app di penyimpanan
  backup-verify <nama> [latest|file] [--key-file <path>]
                                  buka backup dan cek isinya (butuh kunci privat; tidak mengubah apa pun)
  backup-restore <nama> [latest|file] [--with-env] [--key-file <path>]
                                  pulihkan data app (file lama disimpan *.sebelum-restore-*)

DNS Cloudflare otomatis (record CNAME → origin.<zone> dibuat saat deploy):
  dns-setup [--ip <ipv4>]         simpan token API Cloudflare + IP server ini (tidak mengubah record)
  dns-status                      origin tiap zone dan status record setiap domain app
  dns-sync [nama]                 terapkan DNS app yang sudah di-deploy (ambil alih record A manual)
  dns-origin [--force]            pindahkan trafik ke server ini: origin.<zone> diarahkan ke IP server ini
  dns-manual <domain>             DNS domain ini diatur sendiri; Shiplite tidak menyentuhnya di Cloudflare
  dns-auto <domain>               DNS domain ini diatur lewat Cloudflare lagi

Runtime app (/opt/runtimes; versi yang didukung ada di lib/runtimes.txt):
  runtime list                    bahasa, versi terpasang, app yang memakainya
  runtime add <bahasa> <versi>    pasang runtime, mis. sudo shiplite runtime add php 8.6
  runtime update <bahasa> <versi> patch terbaru (PHP: build yang dikunci platform ini) + restart app
                                  pemakainya satu per satu (gagal → kembali ke versi lama)
  runtime remove <bahasa> <versi> hapus (ditolak kalau dipakai release aktif atau sebelumnya)
  runtime ensure [--runtime <daftar>]
                                  pasang runtime di setup.json (+ daftar); dipakai install.sh

  periksa                         periksa kesehatan server (hanya membaca; keluar 1 kalau ada masalah ✗)
  version                         versi Shiplite yang terpasang
`;

/**
 * @typedef {object} CliContext
 * @property {PlatformPaths} paths
 * @property {System} sys
 * @property {(file: string) => void} [edit] buka editor (diganti di test)
 * @property {() => Promise<string>} [ask] baca satu baris dari terminal (diganti di test)
 * @property {(prompt?: string) => Promise<string>} [readSecret] baca nilai rahasia tanpa ditampilkan (diganti di test)
 * @property {(config: import("./backup.js").BackupConfig) => import("./s3.js").S3Client} [s3] klien R2 (diganti di test)
 * @property {import("./backup.js").BackupContext["snapshot"]} [snapshot] snapshot SQLite (diganti di test)
 * @property {(apiToken: string) => import("./cloudflare.js").CloudflareClient} [cloudflare] klien Cloudflare (diganti di test)
 * @property {() => Promise<string>} [detectIp] deteksi IP publik server (diganti di test)
 * @property {typeof fetch} [fetch] unduhan runtime dan deteksi IP (diganti di test)
 * @property {Record<string, string | undefined>} [env] default process.env (panel-deploy: SHIPLITE_PANEL_IP_TLS, SHIPLITE_PANEL_TUNNEL; alamat SSH: SUDO_USER)
 * @property {(args: string[]) => { status: number, stdout: string, stderr: string }} [panelCli] CLI panel setup-code (diganti di test)
 * @property {number} [tunnelWaitMs] batas tunggu alamat tunnel panel (default 60000; test: 0)
 * @property {number} [certWaitMs] batas tunggu sertifikat IP di panel-setup-code (default 90000; test: 0)
 */

/**
 * Baris `shiplite version`: "Shiplite 0.1.0 (abcdef1)", "Shiplite 0.1.0" kalau COMMIT tidak ada, atau "Shiplite dev"
 * kalau VERSION tidak ada (dipasang dari checkout, bukan dari paket rilis).
 * @param {PlatformPaths} paths
 */
export function versionLine(paths) {
  /** @param {string} file */
  const read = (file) => {
    try {
      return fs.readFileSync(file, "utf8").trim();
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return "";
      throw error;
    }
  };
  const version = read(paths.versionFile);
  if (version === "") return "Shiplite dev";
  const commit = read(paths.commitFile);
  return commit === "" ? `Shiplite ${version}` : `Shiplite ${version} (${commit.slice(0, 7)})`;
}

/** @param {string} message */
function fail(message) {
  throw new DeployError(message);
}

/**
 * @param {CliContext} ctx
 * @param {string | undefined} name
 */
function requireApp(ctx, name) {
  if (name === undefined) fail("nama app wajib diisi");
  const appName = /** @type {string} */ (name);
  if (!isRegistered(ctx.paths, appName)) fail(`app "${appName}" belum terdaftar`);
  return appName;
}

/**
 * @param {CliContext} ctx
 * @param {string} file
 * @param {string} content
 * @param {number} mode
 */
function writeSecure(ctx, file, content, mode) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

/**
 * @param {CliContext} ctx
 * @param {string | undefined} name
 * @param {{ rotateKey: boolean }} opts
 */
async function register(ctx, name, opts) {
  const appName = name ?? "";
  const exists = isRegistered(ctx.paths, appName);
  const { privateKey, hostKey, addresses } = await registerApp(ctx, appName, opts);
  const { repo } = readAppOrigin(ctx.paths, appName);
  ctx.sys.log(
    [
      exists ? `Key deploy baru untuk "${appName}" (key lama tidak berlaku lagi).` : `App "${appName}" terdaftar.`,
      "",
      "Isi 3 secret ini di GitHub: repo → Settings → Secrets and variables → Actions → New repository secret.",
      "Private key hanya tampil SEKALI dan tidak disimpan di server.",
      "",
      "DEPLOY_HOST     = IP publik VM ini (salah satu dari: " + (addresses.join(", ") || "?") + ")",
      `DEPLOY_HOST_KEY = ${hostKey}`,
      "DEPLOY_SSH_KEY  = (salin semua baris di bawah, termasuk BEGIN/END)",
      privateKey.trimEnd(),
      "",
      ...(repo === null
        ? []
        : [
            `App ini terhubung dengan ${repo.fullName}, dan secret di repositori itu belum berubah.`,
            "Karena itu deployment gagal sampai DEPLOY_SSH_KEY di sana diganti dengan key di atas.",
            "Mengganti kunci deployment dari panel mengisi secret itu secara otomatis.",
          ]),
      exists ? "" : `Berikutnya: sudo shiplite env ${appName}   (isi .env), lalu push repo-nya.`,
    ].join("\n"),
  );
}

/**
 * @param {CliContext} ctx
 * @param {string | undefined} name
 * @param {string | undefined} fullName
 */
async function githubLink(ctx, name, fullName) {
  const appName = requireApp(ctx, name);
  if (appName === PANEL_NAME) fail(`app "${PANEL_NAME}" tidak di-deploy dari GitHub`);
  if (fullName === undefined) throw new DeployError("pemakaian: sudo shiplite github-link <nama> <pemilik/repo>");
  const { repo, previous } = await linkRepo(ctx, appName, fullName);
  // The other changes to a repository reach the journal through the agent or a job; this one only prints to the terminal.
  const before = previous === null ? "" : `, sebelumnya ${previous.id} ${previous.fullName}`;
  ctx.sys.run("logger", ["-t", "shiplite", "--", `[cli] github-link ${appName}: repositori ${repo.id} ${repo.fullName}${before}`]);
  ctx.sys.log(
    [
      `App "${appName}" terhubung dengan ${repo.fullName}. Belum ada yang diubah di GitHub.`,
      "Secret DEPLOY_* di repositori itu akan diganti saat kunci deployment diganti atau repositori disiapkan dari panel.",
      ...(previous === null
        ? []
        : [
            "",
            `Repositori sebelumnya, ${previous.fullName}, masih dapat men-deploy app ini sampai kunci deployment diganti.`,
            `Ganti dari panel (kunci baru langsung tersimpan di ${repo.fullName}), atau: sudo shiplite register ${appName} --rotate-key`,
          ]),
    ].join("\n"),
  );
}

/**
 * @param {CliContext} ctx
 * @param {string | undefined} name
 * @param {{ keysOnly: boolean }} opts
 */
function env(ctx, name, opts) {
  const { paths, sys } = ctx;
  const appName = requireApp(ctx, name);
  const app = appPaths(paths, appName);
  const text = fs.existsSync(app.env) ? fs.readFileSync(app.env, "utf8") : "";
  const manifest = readActiveManifest(paths, appName);
  const required = isService(manifest) ? manifest.required_env : [];

  if (opts.keysOnly) {
    const { keys } = checkEnvFile(text);
    sys.log(keys.length === 0 ? "(kosong)" : keys.join("\n"));
    const missing = missingEnv(text, required);
    if (missing.length > 0) sys.log(`\nWajib tapi belum diisi: ${missing.join(", ")}`);
    return;
  }

  const draft = path.join(app.shared, `.env.edit-${process.pid}`);
  writeSecure(ctx, draft, text, 0o600);
  try {
    (ctx.edit ?? openEditor)(draft);
    const edited = fs.readFileSync(draft, "utf8");
    const { keys, problems } = checkEnvFile(edited);
    if (problems.length > 0) fail(`.env TIDAK disimpan:\n  - ${problems.join("\n  - ")}`);
    writeSecure(ctx, app.env, edited.endsWith("\n") || edited === "" ? edited : `${edited}\n`, 0o600);
    sys.log(`.env disimpan (${keys.length} variabel): ${keys.join(", ") || "-"}`);
    const missing = missingEnv(edited, required);
    if (missing.length > 0) sys.log(`Wajib tapi belum diisi: ${missing.join(", ")}`);
    if (manifest !== null) sys.log(`Terapkan: sudo shiplite restart ${appName}`);
  } finally {
    fs.rmSync(draft, { force: true });
  }
}

/** @param {string} file */
function openEditor(file) {
  const editor = (process.env.VISUAL || process.env.EDITOR || "nano").split(/\s+/);
  const [cmd, ...args] = editor;
  const result = spawnSync(/** @type {string} */ (cmd), [...args, file], { stdio: "inherit" });
  if (result.status !== 0) fail("editor ditutup dengan error; .env tidak diubah");
}

/**
 * @param {CliContext} ctx
 * @param {string} name
 */
function appInfo(ctx, name) {
  const { paths, sys } = ctx;
  const app = appPaths(paths, name);
  const manifest = readActiveManifest(paths, name);
  const state = readState(app, name);
  let status = "belum deploy";
  if (manifest?.type === "static") status = "static";
  else if (isService(manifest)) status = sys.run("systemctl", ["is-active", app.unit]).stdout.trim() || "unknown";
  return {
    name,
    type: manifest?.type ?? null,
    status,
    domains: name === PANEL_NAME ? panelDomains(paths) : (manifest?.domains ?? []),
    port: isService(manifest) ? manifest.port : null,
    health: isService(manifest) ? manifest.health : null,
    repo: readAppOrigin(paths, name).repo?.fullName ?? null,
    sha: state.current?.sha ?? null,
    deployed_at: state.current?.at ?? null,
    previous_sha: state.previous?.sha ?? null,
    last_result: state.history.at(-1)?.result ?? null,
    workers: isService(manifest)
      ? manifest.workers.map((w) => ({
          name: w.name,
          status: sys.run("systemctl", ["is-active", workerUnit(name, w.name)]).stdout.trim() || "unknown",
        }))
      : [],
  };
}

/**
 * @param {CliContext} ctx
 * @param {{ json: boolean }} opts
 */
function list(ctx, opts) {
  const apps = listAppNames(ctx.paths).map((name) => appInfo(ctx, name));
  if (opts.json) {
    ctx.sys.log(JSON.stringify(apps, null, 2));
    return;
  }
  if (apps.length === 0) {
    ctx.sys.log("Belum ada app. Daftarkan: sudo shiplite register <nama>");
    return;
  }
  const rows = [
    ["APP", "TIPE", "STATUS", "PORT", "VERSI", "DEPLOY (UTC)", "REPOSITORI", "DOMAIN"],
    ...apps.map((a) => [
      a.name,
      a.type ?? "-",
      a.status,
      a.port === null ? "-" : String(a.port),
      a.sha?.slice(0, 7) ?? "-",
      a.deployed_at?.slice(0, 16).replace("T", " ") ?? "-",
      a.repo ?? "-",
      a.domains.join(", ") || "-",
    ]),
  ];
  printTable(ctx, rows);
}

/**
 * @param {CliContext} ctx
 * @param {string[][]} rows baris pertama = judul kolom
 */
function printTable(ctx, rows) {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length))) ?? [];
  for (const row of rows) ctx.sys.log(row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  ").trimEnd());
}

/**
 * @param {CliContext} ctx
 * @param {string | undefined} name
 */
async function status(ctx, name) {
  const appName = requireApp(ctx, name);
  const info = appInfo(ctx, appName);
  const app = appPaths(ctx.paths, appName);
  ctx.sys.log(JSON.stringify(info, null, 2));
  if (info.port !== null) {
    const code = await ctx.sys.httpStatus(`http://127.0.0.1:${info.port}${info.health}`, 3_000);
    ctx.sys.log(`health ${info.health}: ${code === 0 ? "tidak menjawab" : `HTTP ${code}`}`);
  }
  const history = readState(app, appName).history.slice(-5);
  if (history.length > 0) {
    ctx.sys.log("\nRiwayat terakhir:");
    for (const h of history) ctx.sys.log(`  ${h.at.slice(0, 19)}  ${h.sha.slice(0, 7)}  ${h.result}${h.error ? `  (${h.error})` : ""}`);
  }
}

/**
 * @param {CliContext} ctx
 * @param {string | undefined} name
 * @param {{ purge: boolean }} opts
 */
async function remove(ctx, name, opts) {
  const { paths, sys } = ctx;
  const appName = requireApp(ctx, name);
  const app = appPaths(paths, appName);
  sys.log(
    opts.purge
      ? `HAPUS app "${appName}" beserta data (${app.shared}) dan user ${app.user}. Tidak bisa dibatalkan.`
      : `Hapus app "${appName}" dari Caddy/systemd dan cabut key deploy-nya. Data di ${app.dir} tetap ada.`,
  );
  sys.log(`Ketik nama app (${appName}) untuk konfirmasi:`);
  const answer = (await (ctx.ask ?? askLine)()).trim();
  if (answer !== appName) fail("konfirmasi tidak cocok; tidak ada yang dihapus");
  await removeApp(ctx, appName, opts);
}

/**
 * Argumen systemd-run untuk `shiplite exec`: seperti service app, di folder release aktif. Dijalankan lewat runInApp.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {string[]} command
 * @param {boolean} tty
 */
export function execArgs(paths, name, command, tty) {
  return appCommandArgs(paths, name, readActiveManifest(paths, name), appPaths(paths, name).current, command, { tty, exec: true });
}

/**
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {string[]} command
 * @param {boolean} tty
 * @param {import("node:child_process").SpawnSyncOptions} options
 */
function runInApp(paths, name, command, tty, options) {
  return spawnSync("systemd-run", [...APP_RUN_SANDBOX, ...execArgs(paths, name, command, tty)], { ...options, encoding: "utf8" });
}

/**
 * Jalankan CLI panel (dist/cli/setup-code.js) sebagai user panel, di folder release aktif dengan .env-nya
 * (DATABASE_PATH). Path relatif dipakai karena CLI itu diam saja kalau dipanggil lewat path absolut/symlink.
 * @param {CliContext} ctx
 * @param {string[]} args
 */
function runPanelCli(ctx, args) {
  if (ctx.panelCli) return ctx.panelCli(args);
  if (readActiveManifest(ctx.paths, PANEL_NAME) === null) throw new DeployError("panel belum dipasang: sudo shiplite panel-deploy");
  const result = runInApp(ctx.paths, PANEL_NAME, ["node", "dist/cli/setup-code.js", ...args], false, {});
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/**
 * Kode setup dari CLI panel. Gagal (exit ≠ 0, atau keluaran bukan tepat satu objek JSON berkode) = DeployError.
 * @param {CliContext} ctx
 * @param {string[]} args
 * @returns {string}
 */
function panelSetupCode(ctx, args) {
  const result = runPanelCli(ctx, args);
  if (result.status !== 0) throw new DeployError(result.stderr.trim() || "CLI panel gagal");
  const lines = result.stdout.trim().split("\n");
  /** @type {any} */
  let parsed = null;
  try {
    if (lines.length === 1) parsed = JSON.parse(lines[0] ?? "");
  } catch {
    parsed = null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.code !== "string" || parsed.code === "") {
    throw new DeployError("CLI panel tidak mengeluarkan kode setup");
  }
  return parsed.code;
}

/** @param {PlatformPaths} paths @param {string} ip */
function hasIpCertificate(paths, ip) {
  let issuers = [];
  try {
    issuers = fs.readdirSync(paths.caddyCertificates);
  } catch {
    issuers = [];
  }
  return issuers.some((issuer) => fs.existsSync(path.join(paths.caddyCertificates, issuer, ip, `${ip}.crt`)));
}

/**
 * Alamat tunnel kalau sedang hidup, satu kali cek tanpa menunggu.
 * @param {CliContext} ctx
 */
async function liveTunnelHost(ctx) {
  const { host, ready } = await readTunnel(ctx.fetch);
  return ready ? host : null;
}

/**
 * `shiplite panel-url`: alamat tiap pintu panel yang terbuka + jalan cadangan. Hanya membaca.
 * @param {CliContext} ctx
 */
async function panelUrlCommand(ctx) {
  const state = readPanelState(ctx.paths);
  if (state === null) throw new DeployError("panel belum dipasang: sudo shiplite panel-deploy");
  /** @type {[string, string][]} */
  const rows = [];
  if (state.domain !== null) rows.push(["Domain", `https://${state.domain}`]);
  if (state.tunnel) {
    const host = await liveTunnelHost(ctx);
    rows.push(["Tunnel", host === null ? "mati (cek: sudo shiplite periksa)" : `https://${host}`]);
  }
  if (state.ipOpen) rows.push(["IP", `https://${state.ip ?? "<ip-server>"}`]);
  if (rows.length === 0) ctx.sys.log("Tidak ada pintu panel yang terbuka.");
  rows.push(["Cadangan", sshFallback(ctx, state.ip)]);
  for (const [label, value] of rows) ctx.sys.log(`${label.padEnd(11)}${value}`);
}

/**
 * `shiplite panel-url --motd`: paling banyak satu baris untuk login SSH. Error apa pun = tidak mencetak apa-apa.
 * @param {CliContext} ctx
 */
async function panelMotd(ctx) {
  try {
    const state = readPanelState(ctx.paths);
    if (state === null) return;
    if (state.tunnel) {
      const host = await liveTunnelHost(ctx);
      ctx.sys.log(host === null ? "! Tunnel panel mati. Cek: sudo shiplite periksa" : `Panel: https://${host}`);
      return;
    }
    const address = state.domain ?? (state.ipOpen ? state.ip : null);
    if (address !== null) ctx.sys.log(`Panel: https://${address}`);
  } catch {
    // Pesan error di setiap login SSH tidak berguna; `shiplite periksa` yang menjelaskannya.
  }
}

/** Cloudflare can publish the name of a new quick tunnel minutes after the tunnel itself is connected. */
const NEW_ADDRESS_HINT = "Belum bisa dibuka? Alamat baru kadang baru aktif setelah beberapa menit, paling lama sekitar 30 menit.";

/**
 * `shiplite panel-tunnel on|off`.
 * @param {CliContext} ctx
 * @param {boolean} open
 */
async function panelTunnelCommand(ctx, open) {
  const state = await setPanelTunnel(ctx, open);
  if (!open) {
    ctx.sys.log("Pintu tunnel panel tertutup.");
    return;
  }
  const host = await waitTunnel(ctx, ctx.tunnelWaitMs ?? 60_000);
  if (host === null) {
    ctx.sys.log("! Tunnel belum tersambung. Cek: sudo shiplite periksa");
  } else {
    ctx.sys.log(`Pintu tunnel panel terbuka: https://${host}`);
    ctx.sys.log(NEW_ADDRESS_HINT);
    ctx.sys.log("Alamat ini bisa berganti. Lihat lagi: sudo shiplite panel-url");
  }
  if (state.access !== null) {
    ctx.sys.log("! Access aktif, tapi lewat pintu tunnel Access tidak dicek (password dan 2FA tetap wajib). Tutup lagi: sudo shiplite panel-tunnel off");
  }
}

/**
 * `shiplite panel-setup-code`: kode untuk admin pertama + alamat membukanya.
 * @param {CliContext} ctx
 */
async function panelSetupCodeCommand(ctx) {
  const state = readPanelState(ctx.paths);
  if (state === null) throw new DeployError("panel belum dipasang: sudo shiplite panel-deploy");
  if (state.tunnel) {
    const host = await waitTunnel(ctx, ctx.tunnelWaitMs ?? 60_000);
    const code = panelSetupCode(ctx, ["first"]);
    ctx.sys.log(host === null ? "! Tunnel panel belum tersambung. Cek: sudo shiplite periksa" : `Panel      https://${host}`);
    ctx.sys.log(`Kode setup ${code} (berlaku 60 menit)`);
    if (host !== null) ctx.sys.log(NEW_ADDRESS_HINT);
    ctx.sys.log("Alamat ini bisa berganti. Lihat lagi: sudo shiplite panel-url");
    ctx.sys.log(`Cadangan   ${sshFallback(ctx, state.ip)}`);
    return;
  }
  const ip = state.ipOpen ? state.ip : null;
  if (ip !== null) {
    // Sertifikat IP baru terbit beberapa detik setelah situsnya dimuat Caddy.
    const limit = ctx.certWaitMs ?? 90_000;
    for (let waited = 0; waited < limit && !hasIpCertificate(ctx.paths, ip); waited += 3000) await ctx.sys.sleep(3000);
  }
  const code = panelSetupCode(ctx, ["first"]);
  const valid = `kode setup: ${code} (berlaku 60 menit)`;
  if (ip !== null && hasIpCertificate(ctx.paths, ip)) {
    ctx.sys.log(`Buka https://${ip} — ${valid}`);
  } else if (ip === null && state.domain !== null) {
    ctx.sys.log(`Buka https://${state.domain} — ${valid}`);
  } else if (state.ipOpen && ip === null) {
    ctx.sys.log("! IP publik tidak diketahui, jadi pintu IP belum bisa dipakai. Masuk lewat terowongan SSH:");
    ctx.sys.log(`Kode setup ${code} (berlaku 60 menit)`);
    ctx.sys.log(`Cadangan   ${sshFallback(ctx, null)}`);
  } else {
    ctx.sys.log(`Kode setup: ${code} (berlaku 60 menit)`);
    if (state.ipOpen) {
      ctx.sys.log(`! Panel belum bisa dibuka lewat https://${state.ip} (sertifikat belum terbit). Cek: sudo shiplite periksa`);
      ctx.sys.log("  Jalan cadangan: ssh -L 4600:127.0.0.1:4600 <user>@<ip-server>, lalu buka http://localhost:4600");
    }
  }
}

/**
 * `shiplite panel-user add|reset <nama>`.
 * @param {CliContext} ctx
 * @param {string | undefined} action
 * @param {string | undefined} user
 */
async function panelUserCommand(ctx, action, user) {
  if ((action !== "add" && action !== "reset") || !user) fail("pemakaian: sudo shiplite panel-user add|reset <nama>");
  const state = readPanelState(ctx.paths);
  if (state === null) throw new DeployError("panel belum dipasang: sudo shiplite panel-deploy");
  const code = panelSetupCode(ctx, [action, user]);
  const host = state.domain ?? (state.tunnel ? await liveTunnelHost(ctx) : null) ?? (state.ipOpen ? state.ip : null);
  const url = host === null ? "http://localhost:4600" : `https://${host}`;
  ctx.sys.log(`Kode untuk ${user}: ${code} (berlaku 60 menit). Buka ${url}/setup`);
  if (action === "reset") ctx.sys.log(`Password dan 2FA lama ${user} tidak berlaku lagi setelah kode dipakai.`);
}

/**
 * Argumen journalctl untuk `shiplite logs`. `worker` null = unit app; selain itu harus worker yang dikenal.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {{ count: string, follow: boolean, worker: string | null }} opts
 */
export function logsArgs(paths, name, opts) {
  if (opts.worker !== null && !knownWorkers(paths, name).includes(opts.worker)) {
    fail(`worker "${opts.worker}" tidak ada di app "${name}"`);
  }
  const unit = opts.worker === null ? appPaths(paths, name).unit : workerUnit(name, opts.worker);
  return ["-u", unit, "--no-pager", "-o", "short-iso", "-n", opts.count, ...(opts.follow ? ["-f"] : [])];
}

/**
 * @param {CliContext} ctx
 * @param {string | undefined} name
 * @param {string | undefined} key
 * @param {"set" | "unset"} mode
 */
async function envChange(ctx, name, key, mode) {
  const appName = requireApp(ctx, name);
  const file = appPaths(ctx.paths, appName).env;
  // Dikunci hanya selama membaca dan menulis .env, bukan selama menunggu nilai diketik.
  const write = (/** @type {(text: string) => string} */ change) =>
    withAppLock(ctx, appName, "env", APP_LOCK_WAIT_MS, async () => {
      writeSecure(ctx, file, change(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""), 0o600);
    });
  if (mode === "set") {
    const value = await (ctx.readSecret ?? readSecretLine)();
    const problem = envValueProblem(key ?? "", value);
    if (problem !== null) fail(problem);
    await write((text) => setEnvValue(text, /** @type {string} */ (key), value));
    ctx.sys.log(`${key} disimpan. Terapkan: sudo shiplite restart ${appName}`);
  } else {
    await write((text) => unsetEnvValue(text, key ?? ""));
    ctx.sys.log(`${key} dihapus. Terapkan: sudo shiplite restart ${appName}`);
  }
}

// ---- Runtime ----------------------------------------------------------------------------------

/**
 * `sudo shiplite runtime list|add|update|remove|ensure`.
 * @param {CliContext} ctx
 * @param {string[]} args [subperintah, bahasa, versi]
 * @param {string | null} runtimeList nilai --runtime (ensure)
 */
async function runtime(ctx, args, runtimeList) {
  const { sys } = ctx;
  const [sub, lang, version] = args;
  const rctx = { paths: ctx.paths, sys, fetch: ctx.fetch };
  const spec = () => {
    if (lang === undefined) fail(`pemakaian: sudo shiplite runtime ${sub} <bahasa> <versi>`);
    return parseRuntime(version === undefined ? `${lang}` : `${lang}:${version}`);
  };
  switch (sub) {
    case "list": {
      const runtimes = listRuntimes(rctx);
      if (runtimes.length === 0) {
        sys.log("Belum ada runtime. Pasang: sudo shiplite runtime add <bahasa> <versi>");
        return;
      }
      printTable(ctx, [
        ["BAHASA", "VERSI", "TERPASANG", "DIPAKAI"],
        ...runtimes.map((r) => [
          r.spec.lang,
          r.spec.version ?? "-",
          r.spec.version === null ? "-" : (r.full ?? "belum"),
          r.apps.join(", ") || "-",
        ]),
      ]);
      return;
    }
    case "add": {
      const s = spec();
      const result = await addRuntime(rctx, s);
      if (s.version === null) sys.log(`✓ ${runtimeLabel(s)} dicatat (program dibangun di GitHub; server tidak butuh runtime)`);
      else if (result.already) sys.log(`✓ ${runtimeLabel(s)} sudah ada`);
      else sys.log(`✓ ${runtimeLabel({ lang: s.lang, version: result.full })} terpasang`);
      return;
    }
    case "update": {
      const s = spec();
      const result = await updateRuntime(rctx, s);
      if (result.from === result.to && s.lang === "php") {
        // Build PHP dikunci di lib/runtime-sources.js (binary rilis terbaru FrankenPHP berubah tiap hari).
        sys.log(
          `✓ ${runtimeLabel(s)} sudah memakai build terbaru yang dikunci platform ini (${result.to}); patch PHP/FrankenPHP ` +
            `baru datang lewat Shiplite versi baru (perbarui Shiplite: sudo bash shiplite-install.sh install), lalu sudo shiplite runtime update php ${s.version}`,
        );
      } else if (result.from === result.to) {
        sys.log(`✓ ${runtimeLabel(s)} sudah versi terbaru (${result.to})`);
      } else {
        const apps = result.restarted.length > 0 ? `; di-restart: ${result.restarted.join(", ")}` : "";
        sys.log(`✓ ${runtimeLabel(s)}: ${result.from} → ${result.to}${apps}`);
      }
      return;
    }
    case "remove": {
      const s = spec();
      removeRuntime(rctx, s);
      sys.log(`✓ ${runtimeLabel(s)} dihapus`);
      return;
    }
    case "ensure": {
      const given = runtimeList === null ? null : parseRuntimeList(runtimeList);
      for (const label of await ensureRuntimes(rctx, given)) sys.log(`✓ ${label} terpasang`);
      sys.log(`Runtime tercatat: ${readSetup(ctx.paths).runtimes.map(formatRuntime).join(", ") || "(tidak ada)"}`);
      return;
    }
    default:
      fail("pemakaian: sudo shiplite runtime list | add|update|remove <bahasa> <versi> | ensure [--runtime <daftar>]");
  }
}

// ---- DNS Cloudflare --------------------------------------------------------------------------

/**
 * @param {CliContext} ctx
 * @param {{ ip: string | null }} opts
 */
async function dnsSetup(ctx, opts) {
  const { paths, sys } = ctx;
  if (opts.ip !== null && !isIpv4(opts.ip)) fail("--ip: bukan alamat IPv4");
  let existing = null;
  try {
    existing = readDnsConfig(paths);
  } catch {
    existing = null;
  }
  const input = (await (ctx.readSecret ?? readSecretLine)(`Token API Cloudflare (tidak tampil${existing ? "; kosong = pakai yang lama" : ""}): `)).trim();
  const apiToken = input || existing?.apiToken || "";
  if (apiToken === "") fail("token wajib diisi");

  const zones = await testDnsToken(ctx, apiToken);
  sys.log(`Token OK. Zone: ${zones.map((z) => (z.status === "active" ? z.name : `${z.name} (${z.status})`)).join(", ")}`);

  let ip = opts.ip;
  if (ip === null) {
    const detected = await (ctx.detectIp ?? detectPublicIp)();
    sys.log(`IP publik server ini: ${detected}`);
    sys.log("Ketik ya untuk memakai IP ini, atau ketik IPv4 lain (selain itu = batal):");
    const answer = (await (ctx.ask ?? askLine)()).trim();
    if (answer.toLowerCase() === "ya") ip = detected;
    else if (isIpv4(answer)) ip = answer;
    else fail("dibatalkan: config DNS tidak disimpan");
  }
  await saveDnsConfig(ctx, { apiToken, originIp: /** @type {string} */ (ip) });
  sys.log(`Config DNS disimpan (${paths.dnsConfig}). Belum ada record yang diubah.`);
  sys.log("Berikutnya:");
  sys.log("  sudo shiplite dns-status   lihat kondisi DNS");
  sys.log("  sudo shiplite dns-sync     terapkan DNS semua app (record A lama diambil alih)");
  sys.log("  sudo shiplite dns-origin   khusus server pengganti: pindahkan trafik ke server ini");
}

/**
 * @param {CliContext} ctx
 * @param {string | undefined} name
 * @returns {Promise<number>} kode keluar
 */
async function dnsSync(ctx, name) {
  if (readDnsConfig(ctx.paths) === null) fail("DNS otomatis belum diatur: sudo shiplite dns-setup");
  const names = name === undefined ? listAppNames(ctx.paths) : [requireApp(ctx, name)];
  if (name !== undefined && readActiveManifest(ctx.paths, name) === null) fail(`app "${name}" belum pernah di-deploy`);
  return (await syncDns(ctx, names)) ? 0 : 1;
}

/**
 * @param {CliContext} ctx
 * @param {string | undefined} domain
 * @param {import("./dns-modes.js").DnsMode} mode
 */
async function dnsMode(ctx, domain, mode) {
  if (domain === undefined) return fail(`pemakaian: sudo shiplite dns-${mode} <domain>`);
  await setDnsMode(ctx, domain, mode);
  if (mode === "manual") {
    ctx.sys.log(`✓ ${domain}: DNS manual. Arahkan sendiri ke IP server ini; record yang sudah ada di Cloudflare dibiarkan.`);
  } else {
    ctx.sys.log(`✓ ${domain}: DNS otomatis (Cloudflare). Terapkan: sudo shiplite dns-sync`);
  }
}

/**
 * Cutover: arahkan origin.<zone> milik platform ke IP server ini.
 * @param {CliContext} ctx
 * @param {{ force: boolean }} opts
 */
async function dnsOrigin(ctx, opts) {
  const { paths, sys } = ctx;
  const { moves, notHere, missingCertificates } = await originPlan(ctx);
  if (moves.length === 0) {
    sys.log("Semua origin sudah mengarah ke server ini.");
    return;
  }
  if (!opts.force) {
    if (notHere.length > 0) {
      fail(
        `app ini punya domain di zone yang akan dipindah, tapi belum di-deploy di server ini: ${notHere.join(", ")}\n` +
          "Register + deploy dulu app itu di sini (atau hapus record-nya), lalu ulangi; --force untuk tetap lanjut.",
      );
    }
    if (missingCertificates.length > 0) {
      fail(
        `server ini belum punya sertifikat untuk:\n  - ${missingCertificates.join("\n  - ")}\n` +
          `Salin storage sertifikat Caddy dari server lama (${paths.caddyCertificates}) lalu ulangi, ` +
          "atau pakai --force (domain itu error 526 sampai Caddy berhasil menerbitkan sertifikat).",
      );
    }
  }
  for (const line of originMoveLines(moves)) sys.log(line);
  sys.log("Semua domain yang record-nya ke origin itu akan dilayani server ini. Domain manual dengan record sendiri tidak ikut.");
  sys.log("Ketik PINDAH untuk lanjut:");
  if ((await (ctx.ask ?? askLine)()).trim() !== "PINDAH") fail("dibatalkan: origin tidak diubah");
  await moveOrigins(ctx, moves);
  sys.log("Selesai. Cek: sudo shiplite dns-status");
}

// ---- Backup -------------------------------------------------------------------------------

/** @param {number | null | undefined} bytes */
const size = (bytes) => (bytes === null || bytes === undefined ? "-" : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(0)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/**
 * @param {CliContext} ctx
 * @param {{ keepKey: boolean, publicKey: string | null }} opts
 */
async function backupSetup(ctx, opts) {
  const { paths, sys } = ctx;
  const ask = ctx.ask ?? askLine;
  const secret = ctx.readSecret ?? readSecretLine;
  if (opts.keepKey && previousSettings(ctx) === null) fail("--keep-key: belum ada config backup sebelumnya");
  if (opts.publicKey) parsePublic(opts.publicKey);

  sys.log("Endpoint S3 (https://…; untuk Cloudflare R2 cukup account ID):");
  const endpoint = storageFields.endpoint(await ask());
  sys.log("Nama bucket:");
  const bucket = storageFields.bucket(await ask());
  sys.log("Access Key ID:");
  const accessKeyId = storageFields.accessKeyId(await ask());
  const secretAccessKey = storageFields.secretAccessKey(await secret("Secret Access Key (tidak tampil): "));
  const storage = { endpoint, bucket, accessKeyId, secretAccessKey };

  sys.log("Mengetes koneksi ke penyimpanan…");
  await testStorage(ctx, storage);
  sys.log("✓ Penyimpanan bisa diunggah, didaftar, dan diunduh");

  /** @type {string | null} */
  let publicKey = null;
  if (opts.publicKey) {
    publicKey = opts.publicKey;
  } else if (opts.keepKey) {
    sys.log("Kunci enkripsi lama dipakai lagi.");
  } else {
    const keys = generateBackupKeys();
    if (readSettings(paths.backupKept) !== null) {
      sys.log(
        "! Kunci enkripsi dari penyimpanan yang diputuskan masih tersimpan di server. Kunci di bawah ini kunci BARU: backup lama tetap " +
          "hanya bisa dibuka dengan kunci privat lama. Untuk tetap memakai kunci lama, batalkan lalu jalankan: sudo shiplite backup-setup --keep-key",
      );
    }
    sys.log(
      [
        "",
        "================ KUNCI PRIVAT BACKUP (tampil sekali) ================",
        keys.privateKey,
        "=====================================================================",
        "Simpan SEKARANG di password manager. Kunci ini tidak disimpan di server.",
        "Tanpa kunci ini, backup tidak bisa dibuka (restore tidak mungkin).",
        "",
        'Ketik SUDAH setelah kunci tersimpan (selain itu = batal, config tidak disimpan):',
      ].join("\n"),
    );
    if ((await ask()).trim().toUpperCase() !== "SUDAH") fail("dibatalkan: config backup tidak disimpan");
    publicKey = keys.publicKey;
  }

  await writeStorage(ctx, storage, publicKey);
  sys.log(`✓ Config disimpan di ${paths.backupConfig} (hanya root).`);
  sys.log("Backup otomatis tiap hari 03:00 WIB. Backup pertama sekarang: sudo shiplite backup-now");
}

/** @param {CliContext} ctx */
function backupStatus(ctx) {
  const { sys } = ctx;
  const view = backupOverview(ctx);
  if (!view.configured) {
    sys.log(`Backup belum diatur: ${setupCommand(ctx.paths)}`);
    return;
  }
  sys.log(`Penyimpanan: ${view.endpointHost} / ${view.bucket}`);
  sys.log(`Kunci publik: ${view.publicKey.slice(0, 20)}…  ·  .env ikut: ${view.includeEnv ? "ya" : "tidak"}`);
  sys.log(`Retensi: ${view.retention.daily} harian, ${view.retention.weekly} mingguan, ${view.retention.monthly} bulanan`);
  const next = nextRun(sys).text;
  if (next) sys.log(`Jadwal berikutnya: ${next}`);
  for (const { name, planned, reason, last } of view.apps) {
    if (!planned) {
      sys.log(`  ${name.padEnd(16)} - tidak ada yang di-backup${reason === "static" ? " (situs statis)" : ' (isi "backup" di deploy.json)'}`);
      continue;
    }
    if (!last) {
      sys.log(`  ${name.padEnd(16)} belum pernah`);
      continue;
    }
    sys.log(
      `  ${name.padEnd(16)} ${last.ok ? "✓" : "✗"} ${last.at}  ${size(last.bytes)}${last.error ? `  ${last.error}` : ""}${!last.ok && last.lastSuccessAt ? `  (terakhir berhasil ${last.lastSuccessAt})` : ""}`,
    );
  }
}

/**
 * Kunci privat dari --key-file atau diketik (tidak tampil).
 * @param {CliContext} ctx
 * @param {string | null} keyFile
 */
async function readPrivateKey(ctx, keyFile) {
  if (keyFile) return fs.readFileSync(keyFile, "utf8").trim();
  return (await (ctx.readSecret ?? readSecretLine)("Kunci privat backup spb-priv-… (tidak tampil): ")).trim();
}

/** Nilai dari stdin. Di terminal: diketik tanpa tampil. */
async function readSecretLine(prompt = "Nilai (tidak tampil): ") {
  if (!process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, terminal: false });
    for await (const line of rl) {
      rl.close();
      return line.replace(/\r$/, "");
    }
    return "";
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const write = process.stdout.write.bind(process.stdout);
  let muted = false;
  process.stdout.write = /** @type {typeof process.stdout.write} */ (
    (/** @type {string | Uint8Array} */ chunk, /** @type {never[]} */ ...rest) => (muted ? true : write(chunk, ...rest))
  );
  try {
    const answer = rl.question(prompt);
    muted = true;
    return await answer;
  } finally {
    process.stdout.write = write;
    process.stdout.write("\n");
    rl.close();
  }
}

async function askLine() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question("> ");
  } finally {
    rl.close();
  }
}

/**
 * @param {string[]} argv tanpa "node app"
 * @param {CliContext} ctx
 * @returns {Promise<number>} kode keluar
 */
export async function main(argv, ctx) {
  const [command, ...rest] = argv;
  const flags = new Set(rest.filter((a) => a.startsWith("-")));
  const valueFlags = ["-n", "--key-file", "--public-key", "--ip", "--worker", "--runtime", "--domain", "--access-team", "--access-aud"];
  const positional = rest.filter((a, i) => !a.startsWith("-") && !valueFlags.includes(rest[i - 1] ?? ""));
  /** @param {string} flag */
  const flagValue = (flag) => (rest.includes(flag) ? (rest[rest.indexOf(flag) + 1] ?? null) : null);
  const name = positional[0];
  const opts = { paths: ctx.paths, sys: ctx.sys };
  try {
    switch (command) {
      case "register":
        await register(ctx, name, { rotateKey: flags.has("--rotate-key") });
        return 0;
      case "env":
        env(ctx, name, { keysOnly: flags.has("--keys") });
        return 0;
      case "list":
        list(ctx, { json: flags.has("--json") });
        return 0;
      case "status":
        await status(ctx, name);
        return 0;
      case "logs": {
        const appName = requireApp(ctx, name);
        const lines = rest[rest.indexOf("-n") + 1];
        const count = rest.includes("-n") && lines && /^\d+$/.test(lines) ? lines : "100";
        const result = spawnSync(
          "journalctl",
          logsArgs(ctx.paths, appName, { count, follow: flags.has("-f"), worker: flagValue("--worker") }),
          { stdio: "inherit" },
        );
        return result.status ?? 1;
      }
      case "exec": {
        const appName = requireApp(ctx, name);
        const command = argv.slice(2);
        if (command.length === 0) fail("perintah wajib diisi, mis.: sudo shiplite exec <nama> node dist/cli/x.js");
        if (readActiveManifest(ctx.paths, appName) === null) fail(`app "${appName}" belum pernah di-deploy`);
        const result = runInApp(ctx.paths, appName, command, Boolean(process.stdin.isTTY), { stdio: "inherit" });
        return result.status ?? 1;
      }
      case "env-set":
        await envChange(ctx, name, positional[1], "set");
        return 0;
      case "env-unset":
        await envChange(ctx, name, positional[1], "unset");
        return 0;
      case "agent-access": {
        const appName = requireApp(ctx, name);
        must(ctx.sys.run, "usermod", ["-aG", "platform-agent", appPaths(ctx.paths, appName).user]);
        ctx.sys.log(`${appPaths(ctx.paths, appName).user} boleh memakai agent. Terapkan: sudo shiplite restart ${appName}`);
        return 0;
      }
      case "panel-deploy": {
        if (rest.includes("--domain") && flags.has("--no-domain")) fail("pilih salah satu: --domain atau --no-domain");
        /** @type {Parameters<typeof panelDeploy>[1]} */
        const panelOpts = {};
        if (rest.includes("--domain")) panelOpts.domain = flagValue("--domain") ?? "";
        if (flags.has("--no-domain")) panelOpts.domain = null;
        if (rest.includes("--ip")) panelOpts.ip = flagValue("--ip") ?? "";
        if (rest.includes("--access-team")) panelOpts.accessTeam = flagValue("--access-team") ?? "";
        if (rest.includes("--access-aud")) panelOpts.accessAud = flagValue("--access-aud") ?? "";
        if (flags.has("--no-access")) panelOpts.noAccess = true;
        await panelDeploy(ctx, panelOpts);
        return 0;
      }
      case "panel-tunnel":
        if (name !== "on" && name !== "off") fail("pemakaian: sudo shiplite panel-tunnel on|off");
        await panelTunnelCommand(ctx, name === "on");
        return 0;
      case "panel-url":
        if (flags.has("--motd")) await panelMotd(ctx);
        else await panelUrlCommand(ctx);
        return 0;
      case "panel-setup-code":
        await panelSetupCodeCommand(ctx);
        return 0;
      case "panel-user":
        await panelUserCommand(ctx, name, positional[1]);
        return 0;
      case "panel-ip": {
        if (name !== "on" && name !== "off") fail("pemakaian: sudo shiplite panel-ip on|off");
        const state = await setPanelIpDoor(ctx, name === "on");
        if (!state.ipOpen) ctx.sys.log("Pintu IP panel tertutup.");
        else if (state.ip !== null) ctx.sys.log(`Pintu IP panel terbuka: https://${state.ip}`);
        if (state.ipOpen && state.access !== null) {
          ctx.sys.log("! Access aktif, tapi lewat pintu IP Access tidak dicek (password dan 2FA tetap wajib). Tutup lagi: sudo shiplite panel-ip off");
        }
        return 0;
      }
      case "restart":
        await restartApp({ ...opts, name: requireApp(ctx, name) });
        ctx.sys.log(`${name} di-restart dan sehat ✅`);
        return 0;
      case "rollback":
        await rollback({ ...opts, name: requireApp(ctx, name) });
        return 0;
      case "github-link":
        await githubLink(ctx, name, positional[1]);
        return 0;
      case "remove":
        await remove(ctx, name, { purge: flags.has("--purge") });
        return 0;
      case "runtime":
        await runtime(ctx, positional, flagValue("--runtime"));
        return 0;
      case "dns-setup":
        await dnsSetup(ctx, { ip: flagValue("--ip") });
        return 0;
      case "dns-status":
        for (const line of await dnsStatusLines(ctx)) ctx.sys.log(line);
        return 0;
      case "dns-sync":
        return await dnsSync(ctx, name);
      case "dns-origin":
        await dnsOrigin(ctx, { force: flags.has("--force") });
        return 0;
      case "dns-manual":
        await dnsMode(ctx, name, "manual");
        return 0;
      case "dns-auto":
        await dnsMode(ctx, name, "auto");
        return 0;
      case "backup-setup":
        await backupSetup(ctx, { keepKey: flags.has("--keep-key"), publicKey: flagValue("--public-key") });
        return 0;
      case "backup-now":
      case "backup-run": {
        const skipped = () => {
          if (command !== "backup-run" || readBackupConfig(ctx.paths) !== null) return false;
          ctx.sys.log(`Backup belum diatur (${setupCommand(ctx.paths)}); dilewati.`);
          return true;
        };
        if (skipped()) return 0;
        const results = await runBackup(
          { paths: ctx.paths, sys: ctx.sys, s3: ctx.s3, snapshot: ctx.snapshot },
          {
            app: name === undefined ? undefined : requireApp(ctx, name),
            // Backup malam menunggu backup manual; backup manual langsung ditolak.
            waitMs: command === "backup-run" ? 30 * 60_000 : 0,
          },
        ).catch((error) => {
          // Penyimpanan bisa diputuskan selagi menunggu backup lain: bukan kegagalan.
          if (skipped()) return null;
          throw error;
        });
        if (results === null) return 0;
        if (Object.keys(results).length === 0) ctx.sys.log('Tidak ada yang di-backup. Isi "backup" di deploy.json app.');
        return Object.values(results).every((r) => r.ok) ? 0 : 1;
      }
      case "backup-status":
        backupStatus(ctx);
        return 0;
      case "backup-list": {
        const appName = requireApp(ctx, name);
        const backups = await listBackups(openStorage(ctx), appName);
        if (backups.length === 0) ctx.sys.log(`Belum ada backup untuk ${appName}.`);
        for (const b of backups) ctx.sys.log(`${new Date(/** @type {number} */ (b.time)).toISOString()}  ${size(b.size).padStart(9)}  ${path.basename(b.key)}`);
        return 0;
      }
      case "backup-verify": {
        const appName = requireApp(ctx, name);
        const s3 = openStorage(ctx);
        const key = await readPrivateKey(ctx, flagValue("--key-file"));
        const result = await verifyBackup({ paths: ctx.paths, sys: ctx.sys, snapshot: ctx.snapshot }, s3, appName, positional[1] ?? "latest", key);
        ctx.sys.log(`${path.basename(result.key)}: dibuat ${result.manifest.createdAt}, versi ${result.manifest.release?.sha?.slice(0, 7) ?? "-"}`);
        for (const file of result.manifest.files) ctx.sys.log(`  ${file.path} ${file.sqlite ? "(SQLite)" : ""} ${size(file.bytes)}`);
        if (result.manifest.env) ctx.sys.log("  .env");
        if (result.problems.length > 0) {
          ctx.sys.log(`✗ Bermasalah:\n  - ${result.problems.join("\n  - ")}`);
          return 1;
        }
        ctx.sys.log("✓ Backup bisa dibuka, checksum cocok, SQLite lolos integrity_check.");
        return 0;
      }
      case "backup-restore": {
        const appName = requireApp(ctx, name);
        openStorage(ctx); // belum diatur = ditolak sebelum bertanya
        const which = positional[1] ?? "latest";
        ctx.sys.log(
          `Data ${appName} akan diganti dengan backup "${which}"${flags.has("--with-env") ? " (termasuk .env)" : ""}. App dihentikan sebentar. File lama disimpan sebagai *.sebelum-restore-*.`,
        );
        ctx.sys.log(`Ketik nama app (${appName}) untuk lanjut:`);
        if ((await (ctx.ask ?? askLine)()).trim() !== appName) fail("dibatalkan");
        const key = await readPrivateKey(ctx, flagValue("--key-file"));
        await restoreAndStart({ paths: ctx.paths, sys: ctx.sys, s3: ctx.s3 }, appName, which, key, { withEnv: flags.has("--with-env") });
        return 0;
      }
      case "periksa": {
        const checks = await runChecks(ctx);
        ctx.sys.log(formatChecks(checks));
        return checks.some((c) => c.status === "fail") ? 1 : 0;
      }
      case "version":
        ctx.sys.log(versionLine(ctx.paths));
        return 0;
      case undefined:
      case "help":
      case "--help":
      case "-h":
        ctx.sys.log(USAGE);
        return command === undefined ? 1 : 0;
      default:
        ctx.sys.log(`Perintah tidak dikenal: ${command}\n\n${USAGE}`);
        return 1;
    }
  } catch (error) {
    const known =
      error instanceof DeployError ||
      error instanceof RuntimeError ||
      error instanceof BackupError ||
      error instanceof BackupKeyError ||
      error instanceof S3Error ||
      error instanceof CloudflareError;
    ctx.sys.log(`✗ ${error instanceof Error ? error.message : String(error)}`);
    if (!known && error instanceof Error && error.stack && process.env.APP_DEBUG) ctx.sys.log(error.stack);
    return 1;
  }
}
