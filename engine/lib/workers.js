// @ts-check
// Proses pendamping (workers) app dan perintah release. Tiap worker = satu unit systemd dari template
// app-worker@.service, instance "<app>:<worker>", dengan drop-in 10-deploy.conf buatan platform.
import fs from "node:fs";
import path from "node:path";
import { databasesOfApp } from "./databases.js";
import { DeployError } from "./errors.js";
import { isService } from "./manifest.js";
import { appPaths, readActiveManifest } from "./registry.js";
import { isolationLines, renderWorkerDropIn } from "./render.js";
import { phpBinary, resolveCommand } from "./runtime.js";
import { inSpaceOf, sliceOf } from "./spaces.js";
import { must } from "./system.js";

/** @typedef {import("./system.js").System} System */
/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./manifest.js").Manifest} Manifest */

/**
 * @typedef {object} WorkerContext
 * @property {PlatformPaths} paths
 * @property {System} sys
 * @property {string} name nama app
 * @property {number} [workerStableMs] jeda sebelum worker dicek ulang (default 10 detik)
 * @property {number} [releaseTimeoutSec] batas waktu perintah release (default 600 detik)
 */

/**
 * @param {string} name
 * @param {string} worker
 */
export function workerUnit(name, worker) {
  return `app-worker@${name}:${worker}.service`;
}

/**
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {string} worker
 */
export function workerDropIn(paths, name, worker) {
  return path.join(workerDropInDir(paths, name, worker), "10-deploy.conf");
}

/**
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {string} worker
 */
function workerDropInDir(paths, name, worker) {
  return path.join(paths.systemdDir, `${workerUnit(name, worker)}.d`);
}

/** Drop-in that puts a unit in the slice of its space (lib/space-units.js). */
export const SPACE_CONF = "20-space.conf";
export const SPACE_CONF_HEADER = "# Shiplite: dibuat otomatis dari ruang aplikasi dan jatahnya. Jangan diedit manual.\n";

/** @param {string} file its folder may be new @param {string} text */
export function writeUnitFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o644 });
  fs.renameSync(tmp, file);
}

/**
 * Put a worker in the slice of its app's space from its next start on; the caller reloads systemd. The isolation is here
 * as well: the 10-deploy.conf of a worker from before 0.6 does not have it.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {string} worker
 */
export function writeWorkerSpace(paths, name, worker) {
  const slice = sliceOf(paths, name);
  const file = path.join(workerDropInDir(paths, name, worker), SPACE_CONF);
  writeUnitFile(file, `${SPACE_CONF_HEADER}[Service]\n${slice === null ? "" : `Slice=${slice}\n`}${isolationLines(appPaths(paths, name))}`);
}

/**
 * Nama worker yang drop-in-nya terpasang, urut.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {string[]}
 */
export function installedWorkers(paths, name) {
  if (!fs.existsSync(paths.systemdDir)) return [];
  const prefix = `app-worker@${name}:`;
  const suffix = ".service.d";
  return fs
    .readdirSync(paths.systemdDir)
    .filter((entry) => entry.startsWith(prefix) && entry.endsWith(suffix))
    .map((entry) => entry.slice(prefix.length, -suffix.length))
    .filter((worker) => worker !== "")
    .sort();
}

/**
 * The units of an app that can run: its service before its workers. A static site has no service, and systemd writes a line
 * to its journal each time somebody asks for one without a program. An app whose manifest cannot be read counts as a service.
 * @param {PlatformPaths} paths
 * @param {string} name
 */
export function unitsOfApp(paths, name) {
  const manifest = readActiveManifest(paths, name);
  return [...(manifest !== null && !isService(manifest) ? [] : [appPaths(paths, name).unit]), ...installedWorkers(paths, name).map((worker) => workerUnit(name, worker))];
}

/** For the units of an app that uses a database. */
const DATABASE_CONF = "30-database.conf";
const DATABASE_CONF_TEXT = `# Shiplite: dibuat otomatis selama aplikasi tertaut ke database. Jangan diedit manual.
[Unit]
StartLimitIntervalSec=0

[Service]
Restart=always
RestartSec=2
RestartSteps=5
RestartMaxDelaySec=60
`;

/** @param {PlatformPaths} paths @param {string} name */
const databaseUnitFiles = (paths, name) => [
  path.join(appPaths(paths, name).dropInDir, DATABASE_CONF),
  ...installedWorkers(paths, name).map((worker) => path.join(workerDropInDir(paths, name, worker), DATABASE_CONF)),
];

/** @param {PlatformPaths} paths @param {string} name */
export const hasDatabaseUnits = (paths, name) => databaseUnitFiles(paths, name).some((file) => fs.existsSync(file));

/**
 * While an app is linked to a database, systemd starts it and its workers again and again, with longer and longer pauses,
 * so that they come back by themselves after the database was away. Only for units that are installed; the caller reloads
 * systemd.
 * @param {{ paths: PlatformPaths, sys: System }} ctx in any space
 * @param {string} name
 * @returns {boolean} true = a file changed
 */
export function writeDatabaseUnits(ctx, name) {
  let linked = false;
  try {
    linked = databasesOfApp(inSpaceOf(ctx, name).paths, name).length > 0;
  } catch (error) {
    // A broken list must not stop the deployment of an app that may have nothing to do with it.
    if (!(error instanceof DeployError)) throw error;
    ctx.sys.log(`! ${DATABASE_CONF} ${name} dibiarkan: ${error.message}`);
    return false;
  }
  let changed = false;
  for (const file of databaseUnitFiles(ctx.paths, name)) {
    const present = fs.existsSync(file);
    if (linked && fs.existsSync(path.join(path.dirname(file), "10-deploy.conf"))) {
      if (present && fs.readFileSync(file, "utf8") === DATABASE_CONF_TEXT) continue;
      writeUnitFile(file, DATABASE_CONF_TEXT);
    } else if (present) fs.rmSync(file);
    else continue;
    changed = true;
  }
  return changed;
}

/** The two drop-ins of a worker. @typedef {{ deploy: string, space: string | null }} SavedWorker space null: from before 0.6 */

/**
 * Isi drop-in per worker (untuk dikembalikan kalau deploy gagal).
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {Record<string, SavedWorker>}
 */
export function snapshotWorkers(paths, name) {
  /** @type {Record<string, SavedWorker>} */
  const saved = {};
  for (const worker of installedWorkers(paths, name)) {
    try {
      const deploy = fs.readFileSync(workerDropIn(paths, name, worker), "utf8");
      const space = path.join(workerDropInDir(paths, name, worker), SPACE_CONF);
      saved[worker] = { deploy, space: fs.existsSync(space) ? fs.readFileSync(space, "utf8") : null };
    } catch {
      // folder tanpa 10-deploy.conf: tidak ada yang perlu dikembalikan
    }
  }
  return saved;
}

/**
 * @param {WorkerContext} ctx
 * @param {string} worker
 */
function removeWorker(ctx, worker) {
  ctx.sys.run("systemctl", ["disable", "--now", "--quiet", workerUnit(ctx.name, worker)]);
  fs.rmSync(workerDropInDir(ctx.paths, ctx.name, worker), { recursive: true, force: true });
}

/**
 * Pasang worker sesuai manifest: tulis drop-in, buang worker yang sudah tidak ada, restart, lalu
 * pastikan semuanya bertahan hidup. Manifest null atau static = semua worker dihapus.
 * @param {WorkerContext} ctx
 * @param {Manifest | null} manifest
 */
export async function applyWorkers(ctx, manifest) {
  const { paths, sys, name } = ctx;
  const app = appPaths(paths, name);
  const wanted = manifest !== null && isService(manifest) ? manifest.workers : [];
  const keep = new Set(wanted.map((w) => w.name));
  const removed = installedWorkers(paths, name).filter((w) => !keep.has(w));
  for (const worker of removed) removeWorker(ctx, worker);
  if (manifest !== null && isService(manifest)) {
    for (const worker of wanted) {
      const file = workerDropIn(paths, name, worker.name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, renderWorkerDropIn(manifest, worker, resolveCommand(paths, app.current, manifest, worker.start), app, paths));
      writeWorkerSpace(paths, name, worker.name);
    }
  }
  if (wanted.length === 0 && removed.length === 0) return;
  writeDatabaseUnits(ctx, name);
  must(sys.run, "systemctl", ["daemon-reload"]);
  for (const worker of wanted) {
    const unit = workerUnit(name, worker.name);
    must(sys.run, "systemctl", ["enable", "--quiet", unit]);
    sys.run("systemctl", ["reset-failed", unit]);
    sys.log(`[deploy] restart ${unit}`);
    must(sys.run, "systemctl", ["restart", unit]);
  }
  await waitWorkersStable(ctx, name, wanted.map((w) => w.name));
}

/**
 * Worker harus masih hidup dan tidak restart sendiri sesudah jeda singkat.
 * @param {WorkerContext} ctx
 * @param {string} name
 * @param {string[]} workers
 */
export async function waitWorkersStable(ctx, name, workers) {
  if (workers.length === 0) return;
  const { sys } = ctx;
  await sys.sleep(ctx.workerStableMs ?? 10_000);
  for (const worker of workers) {
    const unit = workerUnit(name, worker);
    if (!workerHealthy(sys, unit)) {
      throw new DeployError(`worker ${worker} berhenti setelah start (sudo shiplite logs ${name} --worker ${worker})`);
    }
  }
}

/**
 * @param {System} sys
 * @param {string} unit
 */
export function workerHealthy(sys, unit) {
  const active = sys.run("systemctl", ["is-active", unit]).stdout.trim();
  const restarts = Number(sys.run("systemctl", ["show", "-p", "NRestarts", "--value", unit]).stdout.trim()) || 0;
  return active === "active" && restarts === 0;
}

/**
 * Kembalikan drop-in worker persis seperti `saved` (yang lain dihapus), lalu restart kalau `start`.
 * @param {WorkerContext} ctx
 * @param {string} name
 * @param {Record<string, SavedWorker>} saved
 * @param {boolean} start
 */
export async function restoreWorkers(ctx, name, saved, start) {
  const { paths, sys } = ctx;
  const present = installedWorkers(paths, name);
  if (present.length === 0 && Object.keys(saved).length === 0) return;
  for (const worker of present) {
    if (!(worker in saved)) removeWorker(ctx, worker);
  }
  for (const [worker, { deploy, space }] of Object.entries(saved)) {
    const file = workerDropIn(paths, name, worker);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, deploy);
    // As it was, because the list of spaces may be unreadable now. No app moves during its deployment.
    if (space === null) writeWorkerSpace(paths, name, worker);
    else writeUnitFile(path.join(path.dirname(file), SPACE_CONF), space);
  }
  writeDatabaseUnits(ctx, name);
  must(sys.run, "systemctl", ["daemon-reload"]);
  if (!start) return;
  // All of them before the first start: that fails when the space is frozen now, and what is enabled counts as belonging to
  // this version (stopApp in space-freeze.js).
  for (const worker of Object.keys(saved)) sys.run("systemctl", ["enable", "--quiet", workerUnit(name, worker)]);
  for (const worker of Object.keys(saved)) {
    const unit = workerUnit(name, worker);
    sys.run("systemctl", ["reset-failed", unit]);
    must(sys.run, "systemctl", ["restart", unit]);
  }
}

/**
 * Hentikan semua worker terpasang; error di worker pertama yang gagal dihentikan (sisanya tidak dicoba).
 * @param {System} sys
 * @param {PlatformPaths} paths
 * @param {string} name
 */
export function stopWorkers(sys, paths, name) {
  for (const worker of installedWorkers(paths, name)) must(sys.run, "systemctl", ["stop", workerUnit(name, worker)]);
}

/**
 * Nyalakan semua worker terpasang (yang gagal tidak menghentikan yang lain).
 * @param {System} sys
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {string[]} nama worker yang gagal dinyalakan
 */
export function startWorkers(sys, paths, name) {
  return installedWorkers(paths, name).filter((worker) => sys.run("systemctl", ["start", workerUnit(name, worker)]).status !== 0);
}

/**
 * Restart semua worker manifest (setelah env diubah) lalu tunggu stabil.
 * @param {WorkerContext} ctx
 * @param {Manifest} manifest
 * @param {string[]} [units] only these; default all
 */
export async function restartWorkers(ctx, manifest, units) {
  if (!isService(manifest)) return;
  const workers = manifest.workers.filter((worker) => units === undefined || units.includes(workerUnit(ctx.name, worker.name)));
  for (const worker of workers) {
    const unit = workerUnit(ctx.name, worker.name);
    ctx.sys.run("systemctl", ["reset-failed", unit]);
    must(ctx.sys.run, "systemctl", ["restart", unit]);
  }
  await waitWorkersStable(ctx, ctx.name, workers.map((w) => w.name));
}

/**
 * Hardening of one-off commands (systemd-run options), the same as in app@.service. Without NoNewPrivileges, setuid/setgid
 * programs work, e.g. `crontab` to install a schedule that survives removing the app. Without /run/dbus the app user
 * cannot ask logind to start its own `systemd --user` (linger), and without /run/user it cannot start processes through
 * it: such a process would inherit none of these restrictions. ProtectSystem, ProtectHome, and PrivateTmp are left out on
 * purpose: they would make paths read-only or hide them from release commands, and what such a command may write is left
 * to the file permissions (release folders belong to root, so normally only shared/ and /tmp). The folder and process
 * isolation depends on the app, so appCommandArgs adds it.
 */
export const APP_RUN_SANDBOX = [
  ...["--property", "NoNewPrivileges=yes"],
  ...["--property", "PrivateDevices=yes"],
  ...["--property", "InaccessiblePaths=-/run/user -/run/dbus"],
];

/**
 * Argumen systemd-run untuk menjalankan perintah seperti service app: user app-<nama>, env dari
 * shared/.env (dibaca systemd, bukan oleh user), folder kerja = workDir. App service juga mendapat PORT dari
 * manifest; PORT di .env tetap menang.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {Manifest | null} manifest
 * @param {string} workDir
 * @param {string[]} command
 * @param {{ tty: boolean, timeoutSec?: number, exec?: boolean, unit?: string, memory?: string, slice: string | null }} opts exec: perintah
 *   ketikan `shiplite exec` (lib/runtime.js resolveCommand); unit: nama unit, supaya bisa dihentikan dari luar;
 *   memory: MemoryMax; slice: always sliceOf(paths, name), which refuses an app whose space cannot be determined
 * @returns {string[]}
 */
export function appRunArgs(paths, name, manifest, workDir, command, opts) {
  return [...APP_RUN_SANDBOX, ...appCommandArgs(paths, name, manifest, workDir, command, opts)];
}

/**
 * appRunArgs without APP_RUN_SANDBOX; direct callers (cli.js) must add it themselves. The folder and process isolation
 * of app@.service is included here, with BindPaths= so that the command can write wherever the file permissions allow,
 * and so is the slice: the command counts in the quota of the app's space.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {Manifest | null} manifest
 * @param {string} workDir
 * @param {string[]} command
 * @param {Parameters<typeof appRunArgs>[5]} opts
 * @returns {string[]}
 */
export function appCommandArgs(paths, name, manifest, workDir, command, opts) {
  const app = appPaths(paths, name);
  const python = manifest?.type === "python" ? manifest : null;
  const php = manifest?.type === "php" ? manifest : null;
  // "node"/"python"/"php" dipetakan ke runtime versi app (python: dependency dari vendor/ seperti service-nya).
  const [bin, ...args] =
    manifest !== null && isService(manifest)
      ? resolveCommand(paths, workDir, manifest, command, { exec: opts.exec })
      : [command[0] === "node" ? paths.nodeBin : /** @type {string} */ (command[0]), ...command.slice(1)];
  return [
    "--quiet",
    "--wait",
    // Unit bernama yang gagal dibiarkan ada: pemanggil membaca penyebabnya, lalu membersihkannya (reset-failed).
    ...(opts.unit === undefined ? ["--collect"] : []),
    opts.tty ? "--pty" : "--pipe",
    `--uid=${app.user}`,
    `--gid=${app.user}`,
    ...(opts.slice ? [`--slice=${opts.slice}`] : []),
    // Bernama = perintah dari panel: argumennya diteruskan apa adanya (bawaan systemd-run mengganti ${NAMA} dan $$),
    // dan proses yang mengabaikan SIGTERM dimatikan setelah 30 detik, sama dengan app@.service.
    ...(opts.unit === undefined ? [] : [`--unit=${opts.unit}`, "--expand-environment=no", "--property", "TimeoutStopSec=30"]),
    ...(opts.memory === undefined ? [] : ["--property", `MemoryMax=${opts.memory}`]),
    ...["--property", "ProtectProc=invisible"],
    ...["--property", `TemporaryFileSystem=${paths.apps}:ro`],
    ...["--property", `BindPaths=${app.dir}`],
    "--property",
    `EnvironmentFile=${app.env}`,
    "--property",
    `WorkingDirectory=${workDir}`,
    ...(opts.timeoutSec === undefined ? [] : ["--property", `RuntimeMaxSec=${opts.timeoutSec}`]),
    "--setenv=NODE_ENV=production",
    ...(manifest !== null && isService(manifest) ? [`--setenv=PORT=${manifest.port}`] : []),
    ...(python !== null ? ["--setenv=PYTHONPATH=vendor", "--setenv=PYTHONDONTWRITEBYTECODE=1"] : []),
    ...(php !== null ? [`--setenv=PHP_BINARY=${phpBinary(paths, php.php)}`, `--setenv=PHPRC=${workDir}/${paths.platformDir}`] : []),
    ...(php?.php_ini ? [`--setenv=PHP_INI_SCAN_DIR=:${workDir}/${php.php_ini}`] : []),
    "--",
    bin,
    ...args,
  ];
}

/**
 * Jalankan perintah release di folder release baru (belum aktif), sebagai user app. Gagal = deploy batal.
 * @param {WorkerContext} ctx
 * @param {Manifest} manifest
 * @param {string} releaseDir
 */
export function runRelease(ctx, manifest, releaseDir) {
  if (!isService(manifest) || manifest.release === null) return;
  const { paths, sys, name } = ctx;
  sys.log(`[release] $ ${manifest.release.join(" ")}`);
  const result = sys.run(
    "systemd-run",
    appRunArgs(paths, name, manifest, releaseDir, manifest.release, { tty: false, slice: sliceOf(paths, name), timeoutSec: ctx.releaseTimeoutSec ?? 600 }),
  );
  const output = `${result.stdout}${result.stderr}`.trimEnd();
  if (output !== "") {
    for (const line of output.split("\n").slice(-50)) sys.log(`[release] ${line}`);
  }
  if (result.status !== 0) {
    throw new DeployError(`perintah release gagal (kode ${result.status}); versi lama tetap berjalan`);
  }
}

/**
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {string[]} nama worker app aktif (manifest) dan yang terpasang
 */
export function knownWorkers(paths, name) {
  const manifest = readActiveManifest(paths, name);
  const fromManifest = manifest !== null && isService(manifest) ? manifest.workers.map((w) => w.name) : [];
  return [...new Set([...fromManifest, ...installedWorkers(paths, name)])].sort();
}
