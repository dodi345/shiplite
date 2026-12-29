// @ts-check
// Perintah admin `app` (dijalankan dengan sudo di server).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { registerApp, removeApp } from "./app-admin.js";
import { BackupError, listBackups, readBackupConfig, readSettings, runBackup, setupCommand, verifyBackup } from "./backup.js";
import { backupAllSpaces, backupOverview, backupSpace, nextRun, openStorage, previousSettings, reportWithoutSpace, restoreAndStart, storageFields, testStorage, writeStorage } from "./backup-admin.js";
import { BackupKeyError, generateBackupKeys, parsePublic } from "./backup-crypto.js";
import { DB_USAGE, dbCommand } from "./cli-db.js";
import { CloudflareError, detectPublicIp } from "./cloudflare.js";
import { moveOrigins, originPlan, saveDnsConfig, syncDns, testDnsToken } from "./dns-admin.js";
import { formatChecks, runChecks } from "./doctor.js";
import { lockedVariables, readDatabases, refuseLocked } from "./databases.js";
import { APP_LOCK_WAIT_MS, DeployError, restartApp, rollback, withAppLock } from "./deploy.js";
import { modeSpaces, setDnsMode, storeDnsMode } from "./dns-modes.js";
import { dnsStatusLines, isIpv4, originMoveLines, readDnsConfig, setupHint } from "./dns.js";
import { checkEnvFile, envValue, envValueProblem, missingEnv, setEnvValue, unsetEnvValue } from "./envfile.js";
import { RuntimeError } from "./errors.js";
import { explain, openFailure } from "./failures.js";
import { linkRepo } from "./github-setup.js";
import { requireNotRemoving, runHere } from "./jobs.js";
import { DOMAIN_RE, isService } from "./manifest.js";
import { PANEL_NAME, panelDeploy, panelDomains, readPanelState, setPanelIpDoor, setPanelTunnel, sshFallback } from "./panel.js";
import { appPaths, isRegistered, listAppNames, readActiveManifest, readAppOrigin, readState, writeSharedDomain } from "./registry.js";
import { repoFiles } from "./repo-files.js";
import { formatRuntime, parseRuntime, parseRuntimeList, readSetup, runtimeLabel } from "./runtime.js";
import { addRuntime, ensureRuntimes, listRuntimes, removeRuntime, updateRuntime } from "./runtime-install.js";
import { S3Error } from "./s3.js";
import { planMove } from "./space-admin.js";
import { withSafeLog } from "./safe-text.js";
import { allowDomain, disallowDomain } from "./space-domains.js";
import { checkSpaceWork } from "./space-freeze.js";
import { measureDisk, readSpaceUsage, syncSpaceUnits, trySyncSpaceUnits } from "./space-units.js";
import { spacePaths,
  appsHere,
  appsOf,
  appsWithoutSpace,
  connectionSpace,
  createSpace,
  inFrozenSpace,
  inSpace,
  inSpaceOf,
  leftFolders,
  MAIN_SPACE,
  moveSource,
  ownerOf,
  readSpaces,
  requireActive,
  sliceOf,
  spaceOf,
  spaceOption,
  STOPPED_BY_FREEZE,
  updateSpace,
} from "./spaces.js";
import { must } from "./system.js";
import { readTunnel, waitTunnel } from "./tunnel.js";
import { APP_RUN_SANDBOX, appCommandArgs, knownWorkers, workerUnit } from "./workers.js";

/** @typedef {import("./system.js").System} System */
/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */

export const USAGE = `Pemakaian: sudo shiplite <perintah> [nama] [opsi]

  register <nama> [--rotate-key]  daftarkan aplikasi baru (pengguna Linux, folder, .env, kunci deployment GitHub)
  env <nama> [--keys]             ubah .env aplikasi di editor (--keys: tampilkan nama variabel saja)
  list [--json]                   semua aplikasi: status, domain, port, versi
  status <nama>                   detail satu aplikasi + health check
  explain <nama>                  jelaskan mengapa deployment terakhir gagal dan apa yang perlu dilakukan
                                  (hanya membaca; kode keluar 1 jika ada masalah)
  logs <nama> [-f] [-n 100] [--worker <w>]
                                  log aplikasi (journald); --worker: log proses pendamping
  exec <nama> <perintah...>       jalankan perintah sebagai pengguna Linux aplikasi, dengan .env dan folder rilisnya
                                  (misalnya sudo shiplite exec grammar node dist/cli/user-create.js --email ...;
                                  aplikasi python: sudo shiplite exec tools python -m <modul> ...)
  restart <nama>                  mulai ulang dan jalankan health check (misalnya setelah .env diubah)
  env-set <nama> <NAMA_VAR>       isi atau ganti satu variabel .env (nilai dibaca dari stdin dan tidak ditampilkan)
  env-unset <nama> <NAMA_VAR>     hapus satu variabel .env
  agent-access <nama>             izinkan aplikasi ini memakai agent (untuk panel monitoring)
  rollback <nama>                 kembali ke rilis sebelumnya
  panel-deploy [--domain <domain> | --no-domain] [--ip <ipv4>]
               [--access-team <team> --access-aud <aud> | --no-access]
                                  pasang atau perbarui panel dari paket Shiplite (server baru: melalui tunnel,
                                  https://<acak>.trycloudflare.com, atau alamat IP jika tunnel tidak dapat digunakan);
                                  tanpa opsi: pengaturan akses di /etc/shiplite/panel.json digunakan, IP dideteksi ulang
  panel-ip on|off                 aktifkan atau nonaktifkan akses melalui alamat IP (darurat: on berlaku meskipun Access aktif)
  panel-tunnel on|off             aktifkan atau nonaktifkan akses melalui tunnel (alamat HTTPS sementara dari Cloudflare)
  panel-url [--motd]              alamat panel yang aktif dan perintah SSH tunnel (--motd: satu baris)
  panel-setup-code                tampilkan kode setup admin pertama (sekali pakai, berlaku 60 menit)
  panel-user add <nama> [manager | member <ruang>]
                                  kode setup untuk pengguna panel baru: pengelola server, atau anggota satu ruang
                                  (server dengan beberapa ruang: perannya wajib disebut)
  panel-user reset <nama>         kode untuk mengatur ulang kata sandi dan 2FA pengguna tersebut
  github-link <nama> <pemilik/repo> [--separate]
                                  hubungkan aplikasi dengan repositori GitHub-nya, atau pindahkan; secret DEPLOY_* di
                                  repositori itu selanjutnya diisi Shiplite (--separate: aplikasi ini memakai berkas
                                  .shiplite/<nama>.json, di samping aplikasi lain dari repositori yang sama)
  remove <nama> [--purge]         hapus aplikasi (--purge: termasuk data dan pengguna Linux-nya)

Ruang (beberapa orang berbagi satu server; <ruang> = nama atau id-nya):
  space list                      ruang, pemakaian RAM dan disk, jatah, app
  space add <nama>                buat ruang baru, tanpa jatah
  space rename <ruang> <nama>     ganti nama ruang
  space limit <ruang> --ram <MB> --disk <MB> | --no-limit
                                  batasi RAM dan disk ruang itu, atau hapus batasnya
  space freeze <ruang>            hentikan semua aplikasi ruang itu dan tolak deployment; data tidak dihapus
  space unfreeze <ruang>          jalankan kembali semua yang sebelumnya berjalan
  space move <nama app> <ruang>   pindahkan aplikasi beserta datanya ke ruang lain
  space remove <ruang> [--without-backup]
                                  hapus ruang beserta aplikasi dan datanya, setelah cadangan terakhir
                                  (--without-backup: tanpa cadangan terakhir)
  space domain allow | disallow <ruang> <domain>
                                  izinkan domain di atas atau di bawah domain ruang lain, atau cabut izinnya
  space sync                      pasang ulang batas RAM dan CPU semua ruang; aplikasi tidak dimulai ulang

  --space <ruang>                 pada register, github-link, db, dns-*, dan backup-*: untuk ruang itu. Tanpa opsi ini:
                                  ruang aplikasi yang disebut, atau ruang utama

${DB_USAGE}
Cadangan di luar server (penyimpanan S3, misalnya Cloudflare R2; terenkripsi; otomatis setiap hari 03:00 WIB):
  backup-setup [--keep-key | --public-key <spb-pub-...>] [--region <region>]
                                  atur penyimpanan dan buat kunci enkripsi (kunci privat ditampilkan sekali);
                                  region hanya jika penyimpanannya meminta, misalnya AWS S3 (R2: tidak perlu)
  backup-now [nama]               buat cadangan sekarang (semua aplikasi ruang utama, atau satu aplikasi)
  backup-status                   hasil cadangan terakhir setiap aplikasi dan jadwal berikutnya
  backup-list <nama>              daftar cadangan aplikasi di penyimpanan
  backup-verify <nama> [latest|file] [--key-file <path>]
                                  buka cadangan dan periksa isinya (memerlukan kunci privat; tidak mengubah apa pun)
  backup-restore <nama> [latest|file] [--with-env] [--key-file <path>]
                                  pulihkan data aplikasi (berkas lama disimpan sebagai *.sebelum-restore-*)

DNS Cloudflare otomatis (record CNAME → origin.<zone> dibuat saat deploy):
  dns-setup [--ip <ipv4>]         simpan token API Cloudflare dan IP server ini (tidak mengubah record)
  dns-status                      origin setiap zone dan status record setiap domain aplikasi
  dns-sync [nama]                 terapkan DNS aplikasi yang sudah di-deploy (ambil alih record A manual)
  dns-origin [--force]            alihkan trafik ke server ini: origin.<zone> diarahkan ke IP server ini
  dns-manual <domain>             DNS domain ini diatur sendiri; Shiplite tidak menyentuhnya di Cloudflare
  dns-auto <domain>               DNS domain ini diatur melalui Cloudflare lagi
  domain-share <nama> <domain> [--stop]
                                  izinkan aplikasi ini memakai sebagian alamat (paths) di domain aplikasi lain, atau cabut izinnya;
                                  tidak perlu untuk aplikasi dari repositori yang sama

Runtime aplikasi (Node di /opt/runtimes, PHP dan Python dari apt; versi yang didukung ada di lib/runtimes.txt):
  runtime list                    bahasa, versi terpasang, aplikasi yang memakainya
  runtime add <bahasa> <versi>    pasang runtime, misalnya sudo shiplite runtime add php 8.6
  runtime update <bahasa> <versi> pasang patch terbaru (Node, PHP) dan mulai ulang aplikasi yang memakainya satu per satu
                                  (jika gagal, Node kembali ke versi lama; paket PHP tidak dapat dikembalikan)
  runtime remove <bahasa> <versi> hapus runtime (ditolak jika dipakai rilis aktif atau sebelumnya)
  runtime ensure [--runtime <daftar>]
                                  pasang runtime di setup.json (+ daftar); dipakai install.sh

  check                           periksa kesehatan server (hanya membaca; kode keluar 1 jika ada masalah ✗)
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
  if (name === undefined) fail("nama aplikasi wajib diisi");
  const appName = /** @type {string} */ (name);
  if (!isRegistered(ctx.paths, appName)) fail(`aplikasi "${appName}" belum terdaftar`);
  return appName;
}

/** Changes from the terminal in the journal: `journalctl -t shiplite`. @param {CliContext} ctx @param {string} text */
const audit = (ctx, text) => ctx.sys.run("logger", ["-t", "shiplite", "--", `[cli] ${text}`]);

/**
 * A space by its id or its name.
 * @param {PlatformPaths} paths
 * @param {string} text
 * @returns {import("./spaces.js").Space}
 */
function findSpace(paths, text) {
  const wanted = text.normalize("NFC").trim().toLowerCase();
  const [space, other] = readSpaces(paths).filter(({ id, name }) => id === wanted || name.toLowerCase() === wanted);
  if (space === undefined) throw new DeployError(`ruang "${text}" tidak ada; lihat: sudo shiplite space list`);
  if (other !== undefined) throw new DeployError(`"${text}" adalah id satu ruang dan nama ruang lain, jadi cocok dengan dua ruang; sebutkan nama atau id yang satunya`);
  return space;
}

/** Commands about connections, backups and registration. The others act on one app, or on the server. */
const WITH_SPACE = /^(register|github-link|db|dns-.+|backup-.+)$/;

/**
 * The space of --space; null = not given. Never ignored: a token would then be stored in the main space.
 * @param {CliContext} ctx
 * @param {string} command
 * @param {string[]} args
 * @returns {string | null}
 */
function spaceFlag(ctx, command, args) {
  const given = args.filter((arg) => arg === "--space" || arg.startsWith("--space="));
  if (given.length === 0) return null;
  if (!WITH_SPACE.test(command)) fail(`--space tidak berlaku untuk perintah "${command}"`);
  const value = args[args.indexOf("--space") + 1];
  if (given.length > 1 || given[0] !== "--space" || value === undefined || value.startsWith("-")) fail("tulis satu kali: --space <nama atau id ruang>");
  return findSpace(ctx.paths, /** @type {string} */ (value)).id;
}

/**
 * A registered app, which must be in the space of --space when that is given. The panel app counts as main's.
 * @param {CliContext} ctx
 * @param {string | undefined} name
 * @param {string | null} space
 */
function requireAppIn(ctx, name, space) {
  const appName = requireApp(ctx, name);
  if (space !== null && connectionSpace(inSpaceOf(ctx, appName).paths) !== space) {
    fail(`aplikasi "${appName}" tidak berada di ruang "${readSpaces(ctx.paths).find(({ id }) => id === space)?.name}"`);
  }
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
 * @param {{ rotateKey: boolean, space: string | null }} opts
 */
async function register(ctx, name, opts) {
  const appName = name ?? "";
  const exists = isRegistered(ctx.paths, appName);
  const rotate = exists && opts.rotateKey && appName !== PANEL_NAME;
  if (rotate) requireAppIn(ctx, appName, opts.space);
  // A key is rotated for the app wherever it is. Without a space registerApp takes main, and answers the terminal in full.
  const chosen = opts.space === MAIN_SPACE ? null : opts.space;
  const space = rotate ? spaceOf(ctx.paths, appName) : (chosen ?? undefined);
  const { privateKey, hostKey, addresses } = await registerApp(ctx, appName, { rotateKey: opts.rotateKey, space });
  const { repo } = readAppOrigin(ctx.paths, appName);
  const { keySecret } = repoFiles(appName, repo?.separate === true);
  ctx.sys.log(
    [
      exists ? `Kunci deployment baru untuk "${appName}" (kunci lama tidak berlaku lagi).` : `Aplikasi "${appName}" terdaftar.`,
      "",
      "Isi 3 secret ini di GitHub: repo → Settings → Secrets and variables → Actions → New repository secret.",
      "Private key hanya tampil SEKALI dan tidak disimpan di server.",
      "",
      "DEPLOY_HOST     = IP publik VM ini (salah satu dari: " + (addresses.join(", ") || "?") + ")",
      `DEPLOY_HOST_KEY = ${hostKey}`,
      `${keySecret.padEnd(15)} = (salin semua baris di bawah, termasuk BEGIN/END)`,
      privateKey.trimEnd(),
      "",
      ...(repo === null
        ? []
        : [
            `Aplikasi ini terhubung dengan ${repo.fullName}, dan secret di repositori itu belum berubah.`,
            `Karena itu deployment gagal sampai ${keySecret} di sana diganti dengan key di atas.`,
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
 * @param {string | null} space
 * @param {boolean} separate
 */
async function githubLink(ctx, name, fullName, space, separate) {
  const appName = requireAppIn(ctx, name, space);
  if (appName === PANEL_NAME) fail(`aplikasi "${PANEL_NAME}" tidak di-deploy dari GitHub`);
  if (fullName === undefined) throw new DeployError("pemakaian: sudo shiplite github-link <nama> <pemilik/repo> [--separate]");
  const { repo, previous } = await linkRepo(ctx, appName, fullName, separate || undefined);
  // The other changes to a repository reach the journal through the agent or a job; this one only prints to the terminal.
  const before = previous === null ? "" : `, sebelumnya ${previous.id} ${previous.fullName}`;
  audit(ctx, `github-link ${appName}: repositori ${repo.id} ${repo.fullName}${before}`);
  ctx.sys.log(
    [
      `Aplikasi "${appName}" terhubung dengan ${repo.fullName}. Belum ada yang diubah di GitHub.`,
      "Secret DEPLOY_* di repositori itu akan diganti saat kunci deployment diganti atau repositori disiapkan dari panel.",
      ...(previous === null
        ? []
        : [
            "",
            `Repositori sebelumnya, ${previous.fullName}, masih dapat men-deploy aplikasi ini sampai kunci deployment diganti.`,
            `Ganti dari panel (kunci baru langsung tersimpan di ${repo.fullName}), atau: sudo shiplite register ${appName} --rotate-key`,
          ]),
    ].join("\n"),
  );
}

/** Longer than a deployment holds the lock of an app. */
const SAVE_WAIT_MS = 600_000;

/**
 * @param {CliContext} ctx
 * @param {string | undefined} name
 * @param {{ keysOnly: boolean }} opts
 */
async function env(ctx, name, opts) {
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
    if (missing.length > 0) sys.log(`\nWajib, tetapi belum diisi: ${missing.join(", ")}`);
    return;
  }

  const draft = path.join(app.shared, `.env.edit-${process.pid}`);
  writeSecure(ctx, draft, text, 0o600);
  try {
    (ctx.edit ?? openEditor)(draft);
    const edited = fs.readFileSync(draft, "utf8");
    const { keys, problems } = checkEnvFile(edited);
    if (problems.length > 0) fail(`.env TIDAK disimpan:\n  - ${problems.join("\n  - ")}`);
    // Not locked while the editor is open. What was typed is lost when this fails, so it waits for a whole deployment.
    await withAppLock(ctx, appName, "env", SAVE_WAIT_MS, async () => {
      requireNotRemoving(ctx, appName);
      const now = fs.existsSync(app.env) ? fs.readFileSync(app.env, "utf8") : "";
      refuseDatabaseVariables(paths, appName, (key) => envValue(edited, key) !== envValue(now, key));
      writeSecure(ctx, app.env, edited.endsWith("\n") || edited === "" ? edited : `${edited}\n`, 0o600);
    });
    sys.log(`.env disimpan (${keys.length} variabel): ${keys.join(", ") || "-"}`);
    const missing = missingEnv(edited, required);
    if (missing.length > 0) sys.log(`Wajib, tetapi belum diisi: ${missing.join(", ")}`);
    if (manifest !== null) sys.log(`Terapkan: sudo shiplite restart ${appName}`);
  } finally {
    fs.rmSync(draft, { force: true });
  }
}

/**
 * @param {PlatformPaths} paths
 * @param {string} app
 * @param {(variable: string) => boolean} changes
 * @throws {DeployError} it changes a variable that a database sets
 */
function refuseDatabaseVariables(paths, app, changes) {
  // Without a space there is nothing to look in; `shiplite check` reports such an app.
  if (ownerOf(paths, app) === null) return;
  const own = inSpaceOf({ paths }, app).paths;
  refuseLocked(own, app, [...lockedVariables(own, app).keys()].filter(changes));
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
  const { names, problem } = spaceNames(ctx.paths);
  const apps = listAppNames(ctx.paths).map((name) => ({ ...appInfo(ctx, name), ...(names === null ? {} : { space: name === PANEL_NAME ? null : ownerOf(ctx.paths, name) }) }));
  if (opts.json) {
    ctx.sys.log(JSON.stringify(apps, null, 2));
    return;
  }
  if (apps.length === 0) {
    ctx.sys.log("Belum ada aplikasi. Daftarkan dengan: sudo shiplite register <nama>");
    return;
  }
  /** @param {{ name: string, space?: string | null }} app */
  const spaceCell = ({ name, space }) => (names === null ? [] : [name === PANEL_NAME ? "-" : (names.get(space ?? "") ?? "?")]);
  const rows = [
    ["APP", ...(names === null ? [] : ["RUANG"]), "TIPE", "STATUS", "PORT", "VERSI", "DEPLOY (UTC)", "REPOSITORI", "DOMAIN"],
    ...apps.map((a) => [
      a.name,
      ...spaceCell(a),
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
  if (problem !== null) ctx.sys.log(`! ${problem}`);
}

/**
 * Names of the spaces by id, for `list`.
 * @param {PlatformPaths} paths
 * @returns {{ names: Map<string, string> | null, problem: string | null }} names null = one space, or the list is broken
 */
function spaceNames(paths) {
  try {
    const spaces = readSpaces(paths);
    return { names: spaces.length === 1 ? null : new Map(spaces.map(({ id, name }) => [id, name])), problem: null };
  } catch (error) {
    if (error instanceof DeployError) return { names: null, problem: error.message };
    throw error;
  }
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

/** Text of a log or of GitHub, which must not reach the terminal as commands. @param {string} text */
const printable = (text) => text.replaceAll("\t", "  ").replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "");

/**
 * Why the last deployment failed.
 * @param {CliContext} ctx
 * @param {string | undefined} name
 * @returns {number} exit code: 0 = there is nothing to explain
 */
function explainCommand({ paths, sys }, name) {
  const appName = requireApp({ paths, sys }, name);
  const failure = openFailure(paths, appName);
  const { current, history } = readState(appPaths(paths, appName), appName);
  const last = history.at(-1);
  const time = (/** @type {string} */ at) => `${at.slice(0, 16).replace("T", " ")} UTC`;
  const version = (/** @type {string} */ sha, /** @type {string | null | undefined} */ title) => `${sha.slice(0, 7)}${title ? ` (${title})` : ""}`;
  /** @param {string[]} lines */
  const print = (lines) => {
    for (const line of [...lines, ...(current === null ? [] : ["Versi sebelumnya tetap berjalan."])]) sys.log(printable(line));
    return 1;
  };
  // Older than 0.8, or it could not be written.
  if (last?.result === "failed" && (failure === null || Date.parse(failure.at) < Date.parse(last.at)))
    return print([
      `✗ Deployment terakhir ${appName} gagal`,
      `Versi ${version(last.sha, last.title)}, ${time(last.at)}`,
      "",
      "Yang terjadi:",
      ...(last.error ?? "Tidak ada keterangan.").split("\n").map((line) => `  ${line}`),
      "",
      "Penyebabnya tidak tercatat, sehingga tidak ada langkah perbaikan atau bukti dari log.",
    ]);
  if (failure === null) {
    sys.log(`Tidak ada masalah yang tercatat untuk ${appName}.`);
    return 0;
  }
  const { title, text, fix, source, step, at, count, sha, commitTitle, evidence, run } = explain(failure);
  const where = `di ${source === "github" ? "GitHub" : "server"}${step === null ? "" : ` pada langkah "${step}"`}`;
  const times = count > 1 ? ` (sudah ${count} kali)` : "";
  return print([
    `✗ ${title}`,
    `Deployment ${appName} gagal ${where}, ${time(at)}${times}`,
    `Commit ${version(sha, commitTitle)}`,
    "",
    "Yang terjadi:",
    `  ${text}`,
    "",
    "Yang perlu dilakukan:",
    `  ${fix}`,
    ...(evidence.length === 0 ? [] : ["", "Bukti dari log:", ...evidence.map((line) => `  ${line}`)]),
    ...(run === null && current === null ? [] : [""]),
    ...(run === null ? [] : [`Log lengkap: ${run.url}`]),
  ]);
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
      ? `HAPUS aplikasi "${appName}" beserta data (${app.shared}) dan user ${app.user}. Tidak dapat dibatalkan.`
      : `Hapus aplikasi "${appName}" dari Caddy/systemd dan cabut kunci deployment-nya. Data di ${app.dir} tetap ada.`,
  );
  sys.log(`Ketik nama aplikasi (${appName}) untuk konfirmasi:`);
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
  requireActive(paths, spaceOf(paths, name));
  return appCommandArgs(paths, name, readActiveManifest(paths, name), appPaths(paths, name).current, command, { tty, exec: true, slice: sliceOf(paths, name) });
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
    rows.push(["Tunnel", host === null ? "tidak berjalan (periksa: sudo shiplite check)" : `https://${host}`]);
  }
  if (state.ipOpen) rows.push(["IP", `https://${state.ip ?? "<ip-server>"}`]);
  if (rows.length === 0) ctx.sys.log("Tidak ada akses panel yang aktif.");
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
      ctx.sys.log(host === null ? "! Tunnel panel tidak berjalan. Periksa: sudo shiplite check" : `Panel: https://${host}`);
      return;
    }
    const address = state.domain ?? (state.ipOpen ? state.ip : null);
    if (address !== null) ctx.sys.log(`Panel: https://${address}`);
  } catch {
    // Pesan error di setiap login SSH tidak berguna; `shiplite check` yang menjelaskannya.
  }
}

/** Cloudflare can publish the name of a new quick tunnel minutes after the tunnel itself is connected. */
const NEW_ADDRESS_HINT = "Belum dapat dibuka? Alamat baru terkadang memerlukan beberapa menit hingga sekitar 30 menit untuk aktif.";

/**
 * `shiplite panel-tunnel on|off`.
 * @param {CliContext} ctx
 * @param {boolean} open
 */
async function panelTunnelCommand(ctx, open) {
  const state = await setPanelTunnel(ctx, open);
  if (!open) {
    ctx.sys.log("Akses panel melalui tunnel dinonaktifkan.");
    return;
  }
  const host = await waitTunnel(ctx, ctx.tunnelWaitMs ?? 60_000);
  if (host === null) {
    ctx.sys.log("! Tunnel belum tersambung. Periksa: sudo shiplite check");
  } else {
    ctx.sys.log(`Akses panel melalui tunnel aktif: https://${host}`);
    ctx.sys.log(NEW_ADDRESS_HINT);
    ctx.sys.log("Alamat ini dapat berubah. Lihat alamat terbaru: sudo shiplite panel-url");
  }
  if (state.access !== null) {
    ctx.sys.log("! Access aktif, tetapi tidak diperiksa pada akses melalui tunnel (kata sandi dan 2FA tetap wajib). Nonaktifkan dengan: sudo shiplite panel-tunnel off");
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
    ctx.sys.log(host === null ? "! Tunnel panel belum tersambung. Periksa: sudo shiplite check" : `Panel      https://${host}`);
    ctx.sys.log(`Kode setup ${code} (berlaku 60 menit)`);
    if (host !== null) ctx.sys.log(NEW_ADDRESS_HINT);
    ctx.sys.log("Alamat ini dapat berubah. Lihat alamat terbaru: sudo shiplite panel-url");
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
    ctx.sys.log("! IP publik tidak diketahui, sehingga akses melalui alamat IP belum dapat digunakan. Masuk melalui SSH tunnel:");
    ctx.sys.log(`Kode setup ${code} (berlaku 60 menit)`);
    ctx.sys.log(`Cadangan   ${sshFallback(ctx, null)}`);
  } else {
    ctx.sys.log(`Kode setup: ${code} (berlaku 60 menit)`);
    if (state.ipOpen) {
      ctx.sys.log(`! Panel belum dapat dibuka melalui https://${state.ip} (sertifikat belum terbit). Periksa: sudo shiplite check`);
      ctx.sys.log("  Akses cadangan: ssh -L 4600:127.0.0.1:4600 <user>@<ip-server>, lalu buka http://localhost:4600");
    }
  }
}

/**
 * `shiplite panel-user add <nama> [manager | member <ruang>]` and `panel-user reset <nama>`.
 * @param {CliContext} ctx
 * @param {string[]} args
 */
async function panelUserCommand(ctx, [action, user, role, space, ...rest]) {
  const wellFormed = role === undefined || (action === "add" && rest.length === 0 && (role === "manager" ? space === undefined : role === "member" && space !== undefined));
  if ((action !== "add" && action !== "reset") || !user || !wellFormed) {
    throw new DeployError("pemakaian: sudo shiplite panel-user add <nama> [manager | member <ruang>] | reset <nama>");
  }
  const grant = role === undefined ? [] : space === undefined ? [role] : [role, findSpace(ctx.paths, space).id];
  const state = readPanelState(ctx.paths);
  if (state === null) throw new DeployError("panel belum dipasang: sudo shiplite panel-deploy");
  const code = panelSetupCode(ctx, [action, user, ...grant]);
  const host = state.domain ?? (state.tunnel ? await liveTunnelHost(ctx) : null) ?? (state.ipOpen ? state.ip : null);
  const url = host === null ? "http://localhost:4600" : `https://${host}`;
  ctx.sys.log(`Kode untuk ${user}: ${code} (berlaku 60 menit). Buka ${url}/setup`);
  if (action === "reset") ctx.sys.log(`Kata sandi dan 2FA lama ${user} tidak berlaku lagi setelah kode dipakai.`);
}

/**
 * Argumen journalctl untuk `shiplite logs`. `worker` null = unit app; selain itu harus worker yang dikenal.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {{ count: string, follow: boolean, worker: string | null }} opts
 */
export function logsArgs(paths, name, opts) {
  if (opts.worker !== null && !knownWorkers(paths, name).includes(opts.worker)) {
    fail(`worker "${opts.worker}" tidak ada di aplikasi "${name}"`);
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
  const refuse = () => refuseDatabaseVariables(ctx.paths, appName, (variable) => variable === key);
  refuse(); // before a value is typed for nothing
  // Dikunci hanya selama membaca dan menulis .env, bukan selama menunggu nilai diketik.
  const write = (/** @type {(text: string) => string} */ change) =>
    withAppLock(ctx, appName, "env", APP_LOCK_WAIT_MS, async () => {
      requireNotRemoving(ctx, appName);
      refuse();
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
      if (s.version === null) sys.log(`✓ ${runtimeLabel(s)} dicatat (program dibangun di GitHub; server tidak memerlukan runtime)`);
      else if (result.already) sys.log(`✓ ${runtimeLabel(s)} sudah ada`);
      else sys.log(`✓ ${runtimeLabel({ lang: s.lang, version: result.full })} terpasang`);
      return;
    }
    case "update": {
      const s = spec();
      const { from, to, restarted } = await updateRuntime(rctx, s);
      const names = restarted.join(", ");
      if (from !== to) sys.log(`✓ ${runtimeLabel(s)}: ${from} → ${to}${names === "" ? "" : `; dimulai ulang: ${names}`}`);
      else if (names === "") sys.log(`✓ ${runtimeLabel(s)} sudah versi terbaru (${to})`);
      // Only an extension was newer, or an earlier update did not reach these apps.
      else sys.log(`✓ ${runtimeLabel(s)} (${to}): dimulai ulang karena masih memakai PHP lama: ${names}`);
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
      await ensureRuntimes(rctx, given);
      sys.log(`Runtime tercatat: ${readSetup(ctx.paths).runtimes.map(formatRuntime).join(", ") || "(tidak ada)"}`);
      return;
    }
    default:
      fail("pemakaian: sudo shiplite runtime list | add|update|remove <bahasa> <versi> | ensure [--runtime <daftar>]");
  }
}

// ---- Spaces ----------------------------------------------------------------------------------

/** Form of every subcommand: how many names it takes, and its options. */
const SPACE_COMMANDS = /** @type {const} */ ({
  list: { names: 0, options: [], form: "" },
  add: { names: 1, options: [], form: ' "<nama>"' },
  rename: { names: 2, options: [], form: ' <ruang> "<nama baru>"' },
  limit: { names: 1, options: ["--ram", "--disk", "--no-limit"], form: " <ruang> --ram <MB> --disk <MB> | <ruang> --no-limit" },
  freeze: { names: 1, options: [], form: " <ruang>" },
  unfreeze: { names: 1, options: [], form: " <ruang>" },
  move: { names: 2, options: [], form: " <nama app> <ruang>" },
  remove: { names: 1, options: ["--without-backup"], form: " <ruang> [--without-backup]" },
  domain: { names: 3, options: [], form: " allow | disallow <ruang> <domain>" },
  sync: { names: 0, options: [], form: "" },
});

/**
 * `sudo shiplite space …`.
 * @param {CliContext} ctx
 * @param {string[]} positional [subcommand, …names]
 * @param {Set<string>} flags
 * @param {(flag: string) => string | null} flagValue
 */
async function spaceCommand(ctx, positional, flags, flagValue) {
  const { paths, sys } = ctx;
  const [sub = "", first = "", second = "", third = ""] = positional;
  // What checkDiskQuota runs in a unit of its own; not for people, so not in the help.
  if (sub === "measure" && positional.length === 2) return measureDisk(ctx, first);
  if (!Object.hasOwn(SPACE_COMMANDS, sub)) fail(`pemakaian: sudo shiplite space ${Object.keys(SPACE_COMMANDS).join(" | ")}`);
  const { names, options, form } = SPACE_COMMANDS[/** @type {keyof typeof SPACE_COMMANDS} */ (sub)];
  const usage = `pemakaian: sudo shiplite space ${sub}${form}`;
  if (positional.length !== names + 1 || [...flags].some((flag) => !(/** @type {readonly string[]} */ (options).includes(flag)))) fail(usage);

  switch (sub) {
    case "list":
      return spaceList(ctx);
    case "sync":
      return syncSpaceUnits(ctx);
    case "add": {
      const { id, name } = await createSpace(ctx, { name: first, limits: null });
      audit(ctx, `space-create ${id} "${name}"`);
      await trySyncSpaceUnits(ctx);
      sys.log(`✓ Ruang "${name}" dibuat (id ${id}), tanpa batas RAM dan disk.`);
      sys.log("Berikutnya:");
      sys.log(`  sudo shiplite panel-user add <nama> member ${id}   anggota baru; panel mengenal ruang ini dalam satu menit`);
      sys.log(`  sudo shiplite space limit ${id} --ram <MB> --disk <MB>   hanya jika ingin dibatasi`);
      return;
    }
    case "rename": {
      const before = findSpace(paths, first);
      const { id, name } = await updateSpace(ctx, before.id, { name: second });
      audit(ctx, `space-update ${id} "${name}"`);
      sys.log(`✓ Ruang "${before.name}" sekarang bernama "${name}".`);
      return;
    }
    case "limit":
      return spaceLimit(ctx, first, { none: flags.has("--no-limit"), ram: flagValue("--ram"), disk: flagValue("--disk"), usage });
    case "freeze":
    case "unfreeze": {
      const { id } = findSpace(paths, first);
      checkSpaceWork(paths, sub, id);
      return asJob(ctx, `space-${sub}`, null, { space: id }, id);
    }
    case "domain": {
      if (first !== "allow" && first !== "disallow") throw new DeployError(usage);
      const { id, name } = findSpace(paths, second);
      await (first === "allow" ? allowDomain : disallowDomain)(ctx, third, id);
      audit(ctx, `space-domain-${first} ${third} ${id}`);
      sys.log(first === "allow" ? `✓ Ruang "${name}" dapat memakai ${third}.` : `✓ Izin ${third} untuk ruang "${name}" dicabut.`);
      return;
    }
    case "move":
      return spaceMove(ctx, first, second);
    case "remove":
      return spaceRemove(ctx, first, flags.has("--without-backup"));
  }
}

/**
 * What cli-db.js needs of this file.
 * @param {CliContext} ctx
 * @returns {Parameters<typeof dbCommand>[3]}
 */
const dbTools = (ctx) => ({
  job: (type, args, space, what, secret) => {
    // The journal lines of a switch are not for the terminal; the log of the job keeps them.
    const log = (/** @type {string} */ line) => (line.startsWith("[agent] ") ? void audit(ctx, line.slice("[agent] ".length)) : ctx.sys.log(line));
    const quiet = { ...ctx, sys: { ...ctx.sys, log } };
    return asJob(space === null ? quiet : inSpace(quiet, space), type, null, args, what, space, secret);
  },
  readKey: (keyFile) => readPrivateKey(ctx, keyFile),
  table: (rows) => printTable(ctx, rows),
  ask: ctx.ask ?? askLine,
  secret: ctx.readSecret ?? readSecretLine,
  audit: (text) => audit(ctx, text),
  size,
});

/**
 * What the panel does with a job, in this terminal.
 * @param {CliContext} ctx
 * @param {Parameters<typeof runHere>[1]["type"] | Parameters<Parameters<typeof dbCommand>[3]["job"]>[0]} type
 * @param {string | null} target
 * @param {Record<string, unknown>} args
 * @param {string} what for the journal
 * @param {string | null} [space] of a job without an app; not given = main
 * @param {Parameters<typeof runHere>[1]["secret"]} [secret] of a job that opens a backup
 */
const asJob = (ctx, type, target, args, what, space = null, secret = undefined) =>
  // runHere names only the job types of spaces, but takes any type and the space, as startJob does.
  runHere(ctx, /** @type {Parameters<typeof runHere>[1]} */ (/** @type {unknown} */ ({ type, target, actor: "terminal", args, ...(space === null ? {} : { space }), ...(secret && { secret }) })), {
    started: () => audit(ctx, `${type} ${what}`),
    report: (line) => {
      const cause = line.replace(/^\[job\] \S+ /, "");
      ctx.sys.log(cause.replace(/^\S+ .*?: /, "")); // without the type of the job and what it is about
      audit(ctx, cause);
    },
  });

/** @param {CliContext} ctx */
function spaceList(ctx) {
  const { paths, sys } = ctx;
  const spaces = readSpaces(paths);
  /** @type {ReturnType<typeof readSpaceUsage>} */
  let usage = [];
  /** @type {string | null} */
  let unknown = null;
  try {
    usage = readSpaceUsage(ctx);
  } catch (error) {
    if (!(error instanceof DeployError)) throw error;
    unknown = error.message;
  }
  /** @param {number | null | undefined} used @param {number | undefined} limit */
  const amount = (used, limit) => {
    const text = used === null || used === undefined ? "-" : String(used);
    if (limit !== undefined) return `${text} dari ${limit} MB`;
    return text === "-" ? text : `${text} MB`;
  };
  printTable(ctx, [
    ["RUANG", "ID", "STATUS", "RAM", "DISK", "APLIKASI"],
    ...spaces.map(({ id, name, frozen, limits }) => {
      const use = usage.find(({ space }) => space === id);
      const apps = appsOf(paths, id).filter((app) => app !== PANEL_NAME);
      return [name, id, frozen ? "dibekukan" : "aktif", amount(use?.memoryMb, limits?.memoryMb), amount(use?.diskMb, limits?.diskMb), apps.join(", ") || "-"];
    }),
  ]);
  if (unknown !== null) sys.log(`! ${unknown}`);
  const pending = usage.flatMap(({ pendingRestart }) => pendingRestart);
  if (pending.length > 0) sys.log(`! Isolasi dan batas ruang baru berlaku setelah aplikasi ini dimulai ulang (sudo shiplite restart <nama>): ${pending.join(", ")}`);
  for (const { problem } of appsWithoutSpace(paths)) sys.log(`! ${problem}`);
}

/**
 * @param {CliContext} ctx
 * @param {string} which
 * @param {{ none: boolean, ram: string | null, disk: string | null, usage: string }} opts
 */
async function spaceLimit(ctx, which, { none, ram, disk, usage }) {
  const given = ram !== null || disk !== null;
  if (none === given) fail(usage);
  const amount = (/** @type {string | null} */ text) => {
    if (text === null || !/^\d{1,9}$/.test(text)) throw new DeployError(`${usage}\nKeduanya wajib, sebagai bilangan bulat dalam MB (1 GB = 1024).`);
    return Number(text);
  };
  const limits = none ? null : { memoryMb: amount(ram), diskMb: amount(disk) };
  const { id, name } = await updateSpace(ctx, findSpace(ctx.paths, which).id, { limits });
  audit(ctx, `space-limits ${id}: ${limits === null ? "tanpa batas" : `RAM ${limits.memoryMb} MB, disk ${limits.diskMb} MB`}`);
  try {
    await syncSpaceUnits(ctx);
  } catch (error) {
    fail(`jatah ruang "${name}" tersimpan, tetapi belum terpasang: ${error instanceof Error ? error.message : String(error)}. Ulangi: sudo shiplite space sync`);
  }
  ctx.sys.log(limits === null ? `✓ Ruang "${name}" tidak dibatasi lagi.` : `✓ Ruang "${name}" memakai paling banyak ${limits.memoryMb} MB RAM dan ${limits.diskMb} MB disk.`);
}

/**
 * @param {CliContext} ctx
 * @param {string} app
 * @param {string} which
 */
async function spaceMove(ctx, app, which) {
  const { paths, sys } = ctx;
  const appName = requireApp(ctx, app);
  const { id, name } = findSpace(paths, which);
  const plan = await planMove(ctx, appName, id);
  if (!plan.diskOk) fail("jatah disk ruang tujuan tidak cukup untuk aplikasi ini");
  sys.log(`Pindahkan aplikasi "${appName}" ke ruang "${name}".${plan.deployed ? " Aplikasi dimulai ulang satu kali." : ""}`);
  for (const note of plan.notes) sys.log(`  - ${note}`);
  sys.log(`Ketik nama aplikasi (${appName}) untuk lanjut:`);
  if ((await (ctx.ask ?? askLine)()).trim() !== appName) fail("dibatalkan; aplikasi tidak dipindahkan");
  // moveApp writes the notes too, for the log of the job.
  const told = { ...ctx, sys: { ...sys, log: (/** @type {string} */ line) => (plan.notes.includes(line) ? undefined : sys.log(line)) } };
  const { from } = moveSource(paths, appName, id);
  await asJob(told, "app-move", appName, { to: id }, `${appName}: ${from} → ${id}`);
}

/**
 * @param {CliContext} ctx
 * @param {string} which
 * @param {boolean} withoutBackup
 */
async function spaceRemove(ctx, which, withoutBackup) {
  const { paths, sys } = ctx;
  const { id, name } = findSpace(paths, which);
  checkSpaceWork(paths, "remove", id);
  const apps = appsOf(paths, id);
  const left = leftFolders(paths).filter(({ space }) => space === id).map((folder) => folder.name);
  const databases = readDatabases(spacePaths(paths, id));
  const made = databases.filter(({ origin }) => origin === "created").map((database) => database.name);
  const connected = databases.filter(({ origin }) => origin !== "created").map((database) => database.name);
  // As the last backup takes them: every one that was made here, and a connected one that is backed up daily.
  const saved = databases.filter(({ origin, backup, pending }) => pending === null && (backup || origin === "created")).map((database) => database.name);
  sys.log(`HAPUS ruang "${name}" (${id}). Tidak dapat dibatalkan.`);
  sys.log(`Dihapus: ${apps.length === 0 ? "" : `aplikasi ${apps.join(", ")} beserta data, variabel, dan record DNS buatan Shiplite; `}${made.length === 0 ? "" : `database ${made.join(", ")} beserta isinya dan database sebelumnya; `}${left.length === 0 ? "" : `sisa data aplikasi yang sudah dihapus: ${[...new Set(left)].join(", ")}; `}sambungan dan log pekerjaan ruang itu.`);
  sys.log(`Tidak dihapus: berkas cadangan di penyimpanan, ${connected.length === 0 ? "" : `isi database yang dihubungkan (${connected.join(", ")}), `}repositori dan GitHub App di GitHub, record DNS yang tidak dibuat Shiplite, dan akun panel anggotanya.`);
  if (!withoutBackup && saved.length > 0) sys.log(`Dicadangkan lebih dahulu: database ${saved.join(", ")}.`);
  sys.log(
    withoutBackup
      ? "TANPA cadangan terakhir: data yang belum dicadangkan hilang."
      : "Cadangan terakhir dibuat lebih dahulu. Jika gagal, tidak ada yang dihapus, tetapi ruang itu tetap dibekukan. Tanpa cadangan terakhir: --without-backup",
  );
  sys.log(`Ketik nama ruang (${name}) untuk konfirmasi:`);
  const answer = (await (ctx.ask ?? askLine)()).normalize("NFC").trim();
  if (answer !== name) fail("konfirmasi tidak cocok; tidak ada yang dihapus");
  await asJob(ctx, "space-remove", null, { space: id, withoutBackup }, `${id}${withoutBackup ? ", tanpa cadangan terakhir" : ""}`);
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
  const option = spaceOption(paths);
  const whose = readSpaces(paths).length === 1 ? "semua aplikasi" : "semua aplikasi ruang ini";
  sys.log(`  sudo shiplite dns-status${option}   lihat kondisi DNS`);
  sys.log(`  sudo shiplite dns-sync${option}     terapkan DNS ${whose} (record A lama diambil alih)`);
  sys.log(`  sudo shiplite dns-origin${option}   khusus server pengganti: pindahkan trafik ke server ini`);
}

/**
 * @param {CliContext} ctx
 * @param {string | undefined} name one app, in its own space
 * @param {string | null} space whose apps, without a name; null = main
 * @returns {Promise<number>} kode keluar
 */
async function dnsSync(ctx, name, space) {
  const own = name !== undefined && isRegistered(ctx.paths, name) ? inSpaceOf(ctx, requireAppIn(ctx, name, space)) : inSpace(ctx, space ?? MAIN_SPACE);
  if (readDnsConfig(own.paths) === null) fail(`DNS otomatis belum diatur: ${setupHint(own.paths)}`);
  const names = name === undefined ? appsHere(own.paths) : [requireApp(ctx, name)];
  if (name !== undefined && readActiveManifest(ctx.paths, name) === null) fail(`aplikasi "${name}" belum pernah di-deploy`);
  const lost = name === undefined ? appsWithoutSpace(ctx.paths) : [];
  for (const { app, problem } of lost) ctx.sys.log(`✗ ${app}: ${problem}`);
  return (await syncDns(own, names)) && lost.length === 0 ? 0 : 1;
}

/**
 * backup-now without an app.
 * @param {import("./backup.js").BackupContext} ctx
 * @param {string} space
 * @returns {Promise<number>}
 */
async function backupNow(ctx, space) {
  const ok = await backupSpace(inSpace(ctx, space), { waitMs: 0 });
  return reportWithoutSpace(ctx) && ok ? 0 : 1;
}

/**
 * @param {CliContext} ctx
 * @param {string | undefined} domain
 * @param {import("./dns-modes.js").DnsMode} mode
 * @param {string | null} space only a domain this space may use; null = any, and it stays with the space it belongs to
 */
async function dnsMode(ctx, domain, mode, space) {
  if (domain === undefined) return fail(`pemakaian: sudo shiplite dns-${mode} <domain>`);
  if (space === null) await storeDnsMode(ctx, domain, mode);
  else await setDnsMode(inSpace(ctx, space), domain, mode);
  if (mode === "manual") {
    ctx.sys.log(`✓ ${domain}: DNS manual. Arahkan sendiri ke IP server ini; record yang sudah ada di Cloudflare dibiarkan.`);
  } else {
    ctx.sys.log(`✓ ${domain}: DNS otomatis (Cloudflare). Terapkan: sudo shiplite dns-sync${spaceOption(inSpace(ctx, space ?? modeSpaces(ctx)(domain) ?? MAIN_SPACE).paths)}`);
  }
}

/**
 * @param {CliContext} ctx
 * @param {string | undefined} name
 * @param {string | undefined} domain
 * @param {boolean} stop
 */
function domainShare(ctx, name, domain, stop) {
  const usage = "pemakaian: sudo shiplite domain-share <nama> <domain> [--stop]";
  if (domain === undefined || !DOMAIN_RE.test(domain)) return fail(usage);
  const app = requireApp(ctx, name);
  if (app === PANEL_NAME) return fail(usage);
  writeSharedDomain(ctx.paths, app, domain, !stop);
  ctx.sys.log(
    stop
      ? `✓ Izin dicabut. Selama versi aktif ${app} masih memakai ${domain}, domain itu tetap dibagi.`
      : `✓ ${app} boleh memakai sebagian alamat di ${domain}. Berlaku mulai deployment berikutnya.`,
  );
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
        `aplikasi ini memiliki domain di zone yang akan dipindah, tetapi belum di-deploy di server ini: ${notHere.join(", ")}\n` +
          "Daftarkan dan deploy aplikasi itu di sini terlebih dahulu (atau hapus record-nya), lalu ulangi; --force untuk tetap lanjut.",
      );
    }
    if (missingCertificates.length > 0) {
      fail(
        `server ini belum memiliki sertifikat untuk:\n  - ${missingCertificates.join("\n  - ")}\n` +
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
  sys.log(`Selesai. Periksa: sudo shiplite dns-status${spaceOption(paths)}`);
}

// ---- Backup -------------------------------------------------------------------------------

/** @param {number | null | undefined} bytes */
const size = (bytes) => (bytes === null || bytes === undefined ? "-" : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(0)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/**
 * @param {CliContext} ctx
 * @param {{ keepKey: boolean, publicKey: string | null, region: string | null }} opts
 */
async function backupSetup(ctx, opts) {
  const { paths, sys } = ctx;
  const ask = ctx.ask ?? askLine;
  const secret = ctx.readSecret ?? readSecretLine;
  if (opts.keepKey && previousSettings(ctx) === null) fail("--keep-key: belum ada config backup sebelumnya");
  if (opts.publicKey) parsePublic(opts.publicKey);
  const region = opts.region === null ? {} : { region: storageFields.region(opts.region) };

  sys.log("Endpoint S3 (https://…; untuk Cloudflare R2 cukup account ID):");
  const endpoint = storageFields.endpoint(await ask());
  sys.log("Nama bucket:");
  const bucket = storageFields.bucket(await ask());
  sys.log("Access Key ID:");
  const accessKeyId = storageFields.accessKeyId(await ask());
  const secretAccessKey = storageFields.secretAccessKey(await secret("Secret Access Key (tidak tampil): "));
  const storage = { endpoint, bucket, accessKeyId, secretAccessKey, ...region };

  sys.log("Mengetes koneksi ke penyimpanan…");
  await testStorage(ctx, storage);
  sys.log("✓ Penyimpanan dapat diunggah, didaftar, dan diunduh");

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
          "hanya dapat dibuka dengan kunci privat lama. Untuk tetap memakai kunci lama, batalkan lalu jalankan: sudo shiplite backup-setup --keep-key" + spaceOption(paths),
      );
    }
    sys.log(
      [
        "",
        "================ KUNCI PRIVAT BACKUP (tampil sekali) ================",
        keys.privateKey,
        "=====================================================================",
        "Simpan SEKARANG di pengelola kata sandi. Kunci ini tidak disimpan di server.",
        "Tanpa kunci ini, backup tidak dapat dibuka (restore tidak mungkin).",
        "",
        'Ketik SUDAH setelah kunci tersimpan (selain itu = batal, config tidak disimpan):',
      ].join("\n"),
    );
    if ((await ask()).trim().toUpperCase() !== "SUDAH") fail("dibatalkan: config backup tidak disimpan");
    publicKey = keys.publicKey;
  }

  await writeStorage(ctx, storage, publicKey);
  sys.log(`✓ Config disimpan di ${paths.backupConfig} (hanya root).`);
  sys.log(`Backup otomatis setiap hari 03:00 WIB. Backup pertama sekarang: sudo shiplite backup-now${spaceOption(paths)}`);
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
      sys.log(`  ${name.padEnd(16)} - tidak ada yang dicadangkan${reason === "static" ? " (situs statis)" : ' (isi "backup" di deploy.json)'}`);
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

/**
 * One line of a stdin that is not a terminal, and nothing behind it: a command can ask twice (an address, then a name).
 * @returns {string} "" at the end
 */
export function pipedLine() {
  const bytes = [];
  const one = Buffer.alloc(1);
  for (;;) {
    try {
      if (fs.readSync(0, one) === 0 || one[0] === 10) break;
      bytes.push(one[0] ?? 0);
    } catch (error) {
      // Of a program that writes later, when it made the pipe that way.
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EAGAIN") throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  return Buffer.from(bytes).toString("utf8").replace(/\r$/, "");
}

/** Nilai dari stdin. Di terminal: diketik tanpa tampil. */
async function readSecretLine(prompt = "Nilai (tidak tampil): ") {
  if (!process.stdin.isTTY) return pipedLine();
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
  if (!process.stdin.isTTY) return pipedLine();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question("> ");
  } finally {
    rl.close();
  }
}

/**
 * @param {string[]} argv tanpa "node app"
 * @param {CliContext} given
 * @returns {Promise<number>} kode keluar
 */
export async function main(argv, given) {
  // Errors, titles, names and logs of an app come from its package: none of them is a command for this terminal.
  const ctx = { ...given, sys: withSafeLog(given.sys) };
  const [command, ...rest] = argv;
  const flags = new Set(rest.filter((a) => a.startsWith("-")));
  const valueFlags = ["-n", "--key-file", "--public-key", "--ip", "--worker", "--runtime", "--domain", "--access-team", "--access-aud", "--space", "--ram", "--disk", "--region"];
  const positional = rest.filter((a, i) => !a.startsWith("-") && !valueFlags.includes(rest[i - 1] ?? ""));
  /** @param {string} flag */
  const flagValue = (flag) => (rest.includes(flag) ? (rest[rest.indexOf(flag) + 1] ?? null) : null);
  const name = positional[0];
  const opts = { paths: ctx.paths, sys: ctx.sys };
  try {
    // What follows the app of `exec` belongs to its command.
    const space = command === undefined || command === "exec" ? null : spaceFlag(ctx, command, rest);
    /** With the connections of --space, or of main. */
    const own = space === null ? ctx : inSpace(ctx, space);
    switch (command) {
      case "register":
        await register(ctx, name, { rotateKey: flags.has("--rotate-key"), space });
        return 0;
      case "env":
        await env(ctx, name, { keysOnly: flags.has("--keys") });
        return 0;
      case "list":
        list(ctx, { json: flags.has("--json") });
        return 0;
      case "status":
        await status(ctx, name);
        return 0;
      case "explain":
        return explainCommand(ctx, name);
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
        // Its command starts after the first word, so an option there would shift it.
        if (rest[0]?.startsWith("-")) fail("tulis nama aplikasi lebih dahulu: sudo shiplite exec <nama> <perintah>");
        const appName = requireApp(ctx, name);
        const command = argv.slice(2);
        if (command.length === 0) fail("perintah wajib diisi, misalnya: sudo shiplite exec <nama> node dist/cli/x.js");
        if (readActiveManifest(ctx.paths, appName) === null) fail(`aplikasi "${appName}" belum pernah di-deploy`);
        const result = runInApp(ctx.paths, appName, command, Boolean(process.stdin.isTTY), { stdio: "inherit" });
        if (inFrozenSpace(ctx.paths, appName)) fail(STOPPED_BY_FREEZE);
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
        await panelUserCommand(ctx, positional);
        return 0;
      case "panel-ip": {
        if (name !== "on" && name !== "off") fail("pemakaian: sudo shiplite panel-ip on|off");
        const state = await setPanelIpDoor(ctx, name === "on");
        if (!state.ipOpen) ctx.sys.log("Akses panel melalui alamat IP dinonaktifkan.");
        else if (state.ip !== null) ctx.sys.log(`Akses panel melalui alamat IP aktif: https://${state.ip}`);
        if (state.ipOpen && state.access !== null) {
          ctx.sys.log("! Access aktif, tetapi tidak diperiksa pada akses melalui alamat IP (kata sandi dan 2FA tetap wajib). Nonaktifkan dengan: sudo shiplite panel-ip off");
        }
        return 0;
      }
      case "restart":
        await restartApp({ ...opts, name: requireApp(ctx, name) });
        ctx.sys.log(`${name} dimulai ulang dan sehat ✅`);
        return 0;
      case "rollback":
        await rollback({ ...opts, name: requireApp(ctx, name) });
        return 0;
      case "github-link":
        await githubLink(ctx, name, positional[1], space, flags.has("--separate"));
        return 0;
      case "remove":
        await remove(ctx, name, { purge: flags.has("--purge") });
        return 0;
      case "runtime":
        await runtime(ctx, positional, flagValue("--runtime"));
        return 0;
      case "db":
        await dbCommand(ctx, rest, space, dbTools(ctx));
        return 0;
      case "space":
        await spaceCommand(ctx, positional, flags, flagValue);
        return 0;
      case "dns-setup":
        await dnsSetup(own, { ip: flagValue("--ip") });
        return 0;
      case "dns-status":
        for (const line of await dnsStatusLines(own)) ctx.sys.log(line);
        return 0;
      case "dns-sync":
        return await dnsSync(ctx, name, space);
      case "dns-origin":
        await dnsOrigin(own, { force: flags.has("--force") });
        return 0;
      case "dns-manual":
        await dnsMode(ctx, name, "manual", space);
        return 0;
      case "dns-auto":
        await dnsMode(ctx, name, "auto", space);
        return 0;
      case "domain-share":
        domainShare(ctx, name, positional[1], flags.has("--stop"));
        return 0;
      case "backup-setup":
        await backupSetup(own, { keepKey: flags.has("--keep-key"), publicKey: flagValue("--public-key"), region: flags.has("--region") ? (flagValue("--region") ?? "-") : null });
        return 0;
      case "backup-now":
      case "backup-run": {
        const backupCtx = { paths: ctx.paths, sys: ctx.sys, s3: ctx.s3, snapshot: ctx.snapshot };
        // Backup malam menunggu backup manual; backup manual langsung ditolak.
        const waitMs = command === "backup-run" ? 30 * 60_000 : 0;
        // By hand it is about one space, and missing storage is an error; at night about all, and it is not.
        if (name === undefined && command === "backup-now") return await backupNow(backupCtx, space ?? MAIN_SPACE);
        if (name === undefined && space === null) return (await backupAllSpaces(backupCtx, { waitMs })) ? 0 : 1;
        const chosen = name === undefined ? inSpace(backupCtx, space ?? MAIN_SPACE) : inSpaceOf(backupCtx, requireAppIn(ctx, name, space));
        if (command === "backup-run" && readBackupConfig(chosen.paths) === null) {
          ctx.sys.log(`Backup belum diatur (${setupCommand(chosen.paths)}); dilewati.`);
          return 0;
        }
        if (name === undefined) return (await backupSpace(chosen, { waitMs })) ? 0 : 1;
        return (await runBackup(backupCtx, { app: name, waitMs }))[name]?.ok ? 0 : 1;
      }
      case "backup-status":
        backupStatus(own);
        return 0;
      case "backup-list": {
        const appName = requireAppIn(ctx, name, space);
        const backups = await listBackups(openStorage(inSpaceOf(ctx, appName)), appName);
        if (backups.length === 0) ctx.sys.log(`Belum ada backup untuk ${appName}.`);
        for (const b of backups) ctx.sys.log(`${new Date(/** @type {number} */ (b.time)).toISOString()}  ${size(b.size).padStart(9)}  ${path.basename(b.key)}`);
        return 0;
      }
      case "backup-verify": {
        const appName = requireAppIn(ctx, name, space);
        const s3 = openStorage(inSpaceOf(ctx, appName));
        const key = await readPrivateKey(ctx, flagValue("--key-file"));
        const result = await verifyBackup({ paths: ctx.paths, sys: ctx.sys, snapshot: ctx.snapshot }, s3, appName, positional[1] ?? "latest", key);
        ctx.sys.log(`${path.basename(result.key)}: dibuat ${result.manifest.createdAt}, versi ${result.manifest.release?.sha?.slice(0, 7) ?? "-"}`);
        for (const file of result.manifest.files) ctx.sys.log(`  ${file.path} ${file.sqlite ? "(SQLite)" : ""} ${size(file.bytes)}`);
        for (const file of result.databases) ctx.sys.log(`  ${file} (SQLite)`);
        if (result.manifest.env) ctx.sys.log("  .env");
        if (result.problems.length > 0) {
          ctx.sys.log(`✗ Bermasalah:\n  - ${result.problems.join("\n  - ")}`);
          return 1;
        }
        ctx.sys.log("✓ Backup dapat dibuka, checksum cocok, SQLite lolos integrity_check.");
        return 0;
      }
      case "backup-restore": {
        const appName = requireAppIn(ctx, name, space);
        openStorage(inSpaceOf(ctx, appName)); // belum diatur = ditolak sebelum bertanya
        const which = positional[1] ?? "latest";
        ctx.sys.log(
          `Data ${appName} akan diganti dengan backup "${which}"${flags.has("--with-env") ? " (termasuk .env)" : ""}. Aplikasi dihentikan sebentar. File lama disimpan sebagai *.sebelum-restore-*.`,
        );
        ctx.sys.log(`Ketik nama aplikasi (${appName}) untuk lanjut:`);
        if ((await (ctx.ask ?? askLine)()).trim() !== appName) fail("dibatalkan");
        const key = await readPrivateKey(ctx, flagValue("--key-file"));
        await restoreAndStart({ paths: ctx.paths, sys: ctx.sys, s3: ctx.s3 }, appName, which, key, { withEnv: flags.has("--with-env") });
        return 0;
      }
      case "periksa": // its name until 0.7
      case "check": {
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
