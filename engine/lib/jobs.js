// @ts-check
// Pekerjaan panjang dari panel: catatan dan log di /var/lib/shiplite/jobs/<id>/, dikerjakan bin/shiplite-job di unit
// systemd sementara, supaya tidak ikut mati bersama panel atau agent. One heavy job at a time for the whole server;
// commands of apps run beside it, one per space (clashes). With one space nothing runs beside a job, as in 0.5.
//
// Every job belongs to a space, or to the server (null). The runner is another process, so the space is in the record;
// it works with the connections of that space. Who may see a job: ctx.spaces.
//
//   job.json   catatan + argumen; ditulis atomik. Satu-satunya sumber status: keluaran perintah hanya masuk log.
//   log.<n>    potongan log 512 KiB; hanya dua terakhir yang disimpan
//   stop       penanda dari stopJob
//
// Kunci berkas cadangan dan koneksi database tujuan (JobSecret) tidak pernah masuk ke sini: lewat /run/shiplite/jobs/<id> (tmpfs), dihapus sebelum kerja dimulai.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { removeApp } from "./app-admin.js";
import { splitCommand } from "./argv.js";
import { isBackupKey, readBackupState, removeWork, runSpaceBackup, verifyBackup } from "./backup.js";
import { openStorage, restoreAndStart } from "./backup-admin.js";
import { checkFileKey } from "./backup-crypto.js";
import { readDatabases } from "./databases.js";
import { pruneInterrupted, requireReady } from "./db-admin.js";
import {
  backupDatabase,
  checkRemove,
  checkRestore,
  checkRestoreRemoved,
  removeWithBackup,
  requireDatabaseKey,
  requireReachable,
  restoreDatabase,
  restoreRemoved,
  verifyDatabaseBackup,
} from "./db-backup.js";
import { checkImport, copyFrom, dropUpload, importFile, importUpload, requireUpload } from "./db-import.js";
import { installService, installTools, removeService, requireEngine, requireNewerVersion, requireTool, serviceLabel } from "./db-service.js";
import { restorePackets } from "./db-sql.js";
import { checkSwitch, findPrevious, finishSwitches, requireCreated, resetPassword, usePrevious } from "./db-switch.js";
import { originMoveLines, readDnsConfig } from "./dns.js";
import { moveOrigins, originPlan, syncDns } from "./dns-admin.js";
import { DeployError, NotFoundError } from "./errors.js";
import { API_ENV } from "./github.js";
import { removeRepoSecrets, setupRepo } from "./github-setup.js";
import { stillRuns, thisProcess, withLock } from "./lock.js";
import { isService } from "./manifest.js";
import { PANEL_NAME } from "./panel.js";
import { appPaths, isRegistered, readActiveManifest, readAppOrigin, readSetupRecord } from "./registry.js";
import { parseRuntime, runtimeLabel } from "./runtime.js";
import { addRuntime, removeRuntime, updateRuntime } from "./runtime-install.js";
import { checkRoute, moveApp } from "./space-admin.js";
import { checkSpaceWork, cutOff, freezeSpace, removeSpace, unfreezeSpace } from "./space-freeze.js";
import { measureIfFull, megabytes } from "./space-units.js";
import { appsOf, inSpace, knownFrozen, MAIN_SPACE, PANEL_SPACE, readSpaces, requireActive, requireSpace, sliceOf, spaceOf, spacePaths, STOPPED_BY_FREEZE } from "./spaces.js";
import { realStream } from "./system.js";
import { appRunArgs, installedWorkers, workerUnit } from "./workers.js";

/** @typedef {"app-remove"|"app-move"|"space-freeze"|"space-unfreeze"|"space-remove"|"github-setup"|"app-exec"|"dns-sync"|"dns-origin"|"backup-now"|"backup-verify"|"backup-restore"|"runtime-add"|"runtime-update"|"runtime-remove"|"db-install"|"db-uninstall"|"db-tools"|"db-remove"|"db-backup"|"db-verify"|"db-restore"|"db-import"|"db-switch"|"db-password"} JobType */
/** Never in job.json or a log. @typedef {{ fileKey?: Buffer, connection?: import("./databases.js").Connection }} JobSecret fileKey: opens one backup; connection: where a database is restored to, or copied from */
/** @typedef {{ id: string, type: JobType, target: string | null, space: string | null, actor: string, startedAt: string, finishedAt: string | null, status: "running"|"ok"|"failed"|"stopped"|"lost", error: string | null }} JobView space: null = a job of the server */
/** @typedef {JobView & { args: any, owner?: ReturnType<typeof thisProcess> }} JobRecord isi job.json; args bisa memuat perintah app, jadi tidak pernah dikembalikan; owner: the terminal that does the work itself (runHere), no unit */
/**
 * @typedef {import("./runtime-install.js").RuntimeContext & import("./backup.js").BackupContext & {
 *   stream?: import("./system.js").Stream,
 *   spaces?: readonly (string | null)[],
 *   isTerminal?: boolean,
 * }} JobContext spaces: whose jobs the caller may see (null = the server's); not given = all; isTerminal: set by runHere only
 */

export const JOB_ID_RE = /^\d{14}-[0-9a-f]{6}$/;

const SEGMENT_BYTES = 512 * 1024;
const KEEP_SEGMENTS = 2;
/** Potongan log terbesar dalam satu jawaban readJob. */
const CHUNK_BYTES = 64 * 1024;
const KEEP_JOBS = 50;
/** Keluaran perintah app bisa memuat rahasia, jadi tidak disimpan lebih lama dari ini. */
const EXEC_LOG_MS = 24 * 3_600_000;
/** Unit yang baru dinyalakan belum tentu sudah terlihat oleh systemctl. */
const START_GRACE_MS = 10_000;
const EXEC_LIMIT_SEC = 600;
const MAX_COMMAND = 2000;
/** Folders and files that start a deployment of one app in a repository with several. */
const MAX_WATCH = 50;
const MAX_ERROR = 2000;
const TIMED_OUT = "melewati batas waktu";
const TERMINATED = "dihentikan sebelum selesai (server dimatikan atau layanannya dihentikan)";
/** SIGTERM paling awal sekian sebelum batas unit masih dianggap karena batas waktu. */
const LIMIT_TOLERANCE_MS = 5_000;
/** Jawaban `systemctl is-active` untuk unit yang sudah tidak ada. `deactivating` masih membereskan pekerjaannya. */
const GONE = new Set(["inactive", "failed", "unknown"]);

const jobUnit = (/** @type {string} */ id) => `shiplite-job-${id}`;
const execUnit = (/** @type {string} */ id) => `shiplite-exec-${id}`;

/** @param {unknown} error */
const messageOf = (error) => (error instanceof Error ? error.message : String(error));
/** @param {unknown} error @param {string} code */
const hasCode = (error, code) => /** @type {NodeJS.ErrnoException} */ (error)?.code === code;
/** Untuk pembersihan: kegagalannya tidak boleh menghalangi langkah berikutnya. @param {() => void} step */
function attempt(step) {
  try {
    step();
  } catch {
    // sengaja diabaikan
  }
}

// ---- Jenis pekerjaan ----------------------------------------------------------------------

const ARG_TYPES = {
  boolean: { js: "boolean", text: "true atau false" },
  flag: { js: "boolean", text: "true atau false" },
  string: { js: "string", text: "teks" },
  version: { js: "string", text: "teks" },
  number: { js: "number", text: "angka" },
  object: { js: "object", text: "objek" },
  optional: { js: "string", text: "teks" },
};

/**
 * Arguments with exactly the known fields.
 * @param {unknown} args
 * @param {Record<string, "boolean" | "string" | "version" | "flag" | "number" | "object" | "optional">} known version: text, or
 *   absent (Go); flag: true or false, absent = false; optional: text, and absent when it is absent
 * @returns {Record<string, any>}
 */
function fields(args, known) {
  const given = args ?? {};
  if (typeof given !== "object" || Array.isArray(given)) throw new DeployError("argumen pekerjaan harus berupa objek");
  const raw = /** @type {Record<string, unknown>} */ (given);
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(known, key)) throw new DeployError(`argumen pekerjaan tidak dikenal: ${key.slice(0, 40)}`);
  }
  /** @type {Record<string, any>} */
  const result = {};
  for (const [key, type] of Object.entries(known)) {
    const value = raw[key];
    if (type === "version" && (value === undefined || value === null)) result[key] = null;
    else if (type === "flag" && value === undefined) result[key] = false;
    else if (type === "optional" && value === undefined) continue;
    else if (typeof value === ARG_TYPES[type].js && value !== null && !Array.isArray(value)) result[key] = value;
    else throw new DeployError(`argumen ${key} wajib berupa ${ARG_TYPES[type].text}`);
  }
  return result;
}

/** @param {JobContext} ctx @param {string} name */
function deployedManifest(ctx, name) {
  const manifest = readActiveManifest(ctx.paths, name);
  if (manifest === null) throw new DeployError(`aplikasi "${name}" belum pernah di-deploy`);
  return manifest;
}

/** @param {JobContext} ctx @param {string} name */
function commandManifest(ctx, name) {
  const manifest = deployedManifest(ctx, name);
  if (!isService(manifest)) throw new DeployError(`aplikasi "${name}" adalah situs statis; tidak ada perintah yang dapat dijalankan`);
  return manifest;
}

/**
 * @param {unknown} args
 * @param {string} app
 * @param {Record<string, "boolean">} [more]
 */
function backupArgs(args, app, more = {}) {
  const result = fields(args, { key: "string", ...more });
  if (!isBackupKey(app, result.key)) throw new DeployError("berkas cadangan ini bukan milik aplikasi tersebut");
  return result;
}

/**
 * from: for the runner, and for visibleTo. manager: allowed only because the space it leaves is frozen.
 * @param {unknown} args
 * @param {string} app
 * @param {JobContext} ctx
 */
function moveArgs(args, app, ctx) {
  const { to } = fields(args, { to: "string" });
  const { from } = checkRoute(ctx.paths, app, to);
  return { to, from, manager: ctx.spaces !== undefined && ![from, to].every((id) => ctx.spaces?.includes(id)) };
}

/** @param {unknown} args @returns {import("./runtime.js").RuntimeSpec} */
function runtimeArgs(args) {
  const { lang, version } = fields(args, { lang: "string", version: "version" });
  if (!/^[a-z]+$/.test(lang)) throw new DeployError("argumen lang tidak valid");
  return parseRuntime(version === null ? lang : `${lang}:${version}`);
}

/**
 * @typedef {object} Work
 * @property {JobContext} ctx sys.log dan keluaran sys.run masuk log pekerjaan
 * @property {import("./system.js").System} sys yang asli: keluarannya tidak masuk log pekerjaan
 * @property {JobRecord} job
 * @property {string} app target sebagai nama app ("" kalau tidak ada)
 * @property {string} space the job's space; ctx has its connections ("" for a job of the server)
 * @property {{ fileKey: Buffer, connection?: JobSecret["connection"] }} secret hanya untuk jenis dengan `secret`
 * @property {(data: Buffer) => void} write tulis ke log apa adanya
 */

/**
 * @typedef {object} JobKind
 * @property {"required" | "optional" | null} app target berupa nama app
 * @property {boolean | ((args: unknown) => boolean)} [server] acts on the server, not on one space; a function when that
 *   depends on the arguments, which are not checked yet
 * @property {boolean} [move] takes the app from one space to another, so its record is in neither (visibleTo)
 * @property {boolean} [changesSpace] acts on the whole space args.space; no command of that space may run beside it
 * @property {boolean} [changesApp] a command of the same app must not run beside it
 * @property {boolean} [changesRuntime] no command at all may run beside it
 * @property {boolean} [noPanel] app panel ditolak
 * @property {boolean} [changesDatabase] another database or password for the one with args.id: no command may run beside it
 *   in an app that uses that database. What it leaves when it is killed is finished by afterJob, and its limit grows
 *   with the number of those apps
 * @property {boolean} [secret] butuh kunci berkas cadangan
 * @property {boolean} [dumps] has a whole database in its work folder, which must go when it is killed; those with
 *   limitWithDatabasesSec have it in a space with databases
 * @property {boolean} [connection] may have the connection of another database
 * @property {number} limitSec batas waktu unit pelaksana
 * @property {number} [limitWithDatabasesSec] the same in a space with databases, which may each take hours
 * @property {boolean} [github] talks to GitHub: its unit gets this process's SHIPLITE_GITHUB_API, when root has set it
 * @property {(args: unknown, app: string, ctx: JobContext, secret: JobSecret) => any} args periksa dan rapikan argumen
 * @property {(ctx: JobContext, app: string) => unknown} [ready] syarat app; diperiksa saat dimulai dan sebelum dikerjakan
 * @property {(args: any, ctx: JobContext) => string} [label] target yang ditampilkan untuk pekerjaan tanpa app
 * @property {(work: Work) => Promise<"stopped" | void>} run melempar = gagal
 */

/** @type {Pick<JobKind, "app" | "server" | "limitSec" | "args" | "label">} */
const runtimeJob = { app: null, server: true, limitSec: 1800, args: runtimeArgs, label: runtimeLabel };

/**
 * Every manager reads its log: no output of commands, and causes go to the journal.
 * @param {import("./space-freeze.js").SpaceWork} what
 * @param {typeof freezeSpace} work
 * @returns {JobKind}
 */
const spaceJob = (what, work) => ({
  app: null,
  server: true,
  changesSpace: true,
  // A last backup of every app, and DNS and GitHub for each.
  limitSec: what === "remove" ? 10_800 : 1800,
  ...(what === "remove" && { limitWithDatabasesSec: 43_200 }),
  github: what === "remove",
  args: (args, _app, ctx) => {
    const { space, withoutBackup } = fields(args, { space: "string", withoutBackup: "flag" });
    checkSpaceWork(ctx.paths, what, space);
    return { space, withoutBackup };
  },
  label: ({ space }, { paths }) => readSpaces(paths).find(({ id }) => id === space)?.name ?? space,
  run: ({ ctx, sys, job }) => {
    const { space, withoutBackup } = job.args;
    return work({ ...ctx, sys: { ...ctx.sys, run: sys.run } }, space, {
      withoutBackup,
      report: (cause) => sys.log(`[job] ${job.id} ${job.type} ${space}: ${cause}`),
      audit: (repo, names) => auditRepo(sys, job, repo, `menghapus secret ${names.join(", ")} di `),
      forgetJobs: (id) => forgetJobs(ctx, id),
    });
  },
});

/** @param {unknown} args */
function installArgs(args) {
  const { engine, consent } = fields(args, { engine: "string", consent: "boolean" });
  return { engine: requireEngine(engine), consent };
}

/** @param {{ id: string, as?: string }} args @param {JobContext} ctx in the space of the job */
function databaseLabel({ id, as }, { paths }) {
  return as ?? readDatabases(paths).find((database) => database.id === id)?.name ?? (readBackupState(paths).removedDatabases ?? []).find((removed) => removed.id === id)?.name ?? id;
}

/** @param {unknown} args */
const namesVersion = (args) => typeof args === "object" && args !== null && "version" in args;

/** @type {Record<JobType, JobKind>} */
const KINDS = {
  "db-install": {
    app: null,
    server: true,
    limitSec: 1800,
    args: installArgs,
    label: ({ engine }) => serviceLabel(engine),
    run: ({ ctx, job }) => installService(ctx, job.args.engine, { consent: job.args.consent }),
  },
  "db-uninstall": {
    app: null,
    server: true,
    limitSec: 600,
    args: (args) => ({ engine: requireEngine(fields(args, { engine: "string" }).engine) }),
    label: ({ engine }) => serviceLabel(engine),
    run: ({ ctx, job }) => removeService(ctx, job.args.engine),
  },
  // Only programs, no service. Those of Ubuntu every space may have, for a database it connects; those for PostgreSQL 17 and
  // 18 bring another source of packages, so they are a job of the server.
  "db-tools": {
    app: null,
    server: namesVersion,
    limitSec: 1800,
    args: (args) => {
      if (namesVersion(args)) return { version: requireNewerVersion(fields(args, { version: "number" }).version) };
      return { tool: requireTool(fields(args, { tool: "string" }).tool) };
    },
    label: ({ tool, version }) => tool ?? `PostgreSQL ${version}`,
    run: ({ ctx, job: { args } }) => installTools(ctx, args.tool ?? `postgresql-client-${requireNewerVersion(args.version)}`),
  },
  "db-remove": {
    app: null,
    dumps: true,
    // A last backup (db-backup). Dropping alone may take 30 minutes (DROP_SECONDS in lib/db-sql.js); the rest is for
    // sessions, locks and the user.
    limitSec: 17_100,
    args: (args, _app, ctx) => {
      const { id, name, withoutBackup } = fields(args, { id: "string", name: "string", withoutBackup: "boolean" });
      checkRemove(ctx, { id, name, withoutBackup });
      return { id, name, withoutBackup };
    },
    label: ({ name }) => name,
    run: ({ ctx, job }) => removeWithBackup(ctx, job.args),
  },
  "db-backup": {
    app: null,
    dumps: true,
    // The dump may take 2 hours (WORK_SEC in lib/db-dump.js), then it is uploaded.
    limitSec: 14_400,
    args: (args, _app, ctx) => {
      const { id } = fields(args, { id: "string" });
      requireReady(ctx, id);
      return { id };
    },
    label: databaseLabel,
    run: async ({ ctx, job }) => {
      const { ok, error } = await backupDatabase(ctx, job.args.id);
      if (!ok) throw new DeployError(error ?? "pencadangan gagal");
    },
  },
  "db-verify": {
    app: null,
    secret: true,
    dumps: true,
    limitSec: 7200,
    args: (args, _app, ctx) => {
      const { id, key } = fields(args, { id: "string", key: "string" });
      requireReachable(ctx, id);
      requireDatabaseKey(id, key);
      return { id, key };
    },
    label: databaseLabel,
    run: async ({ ctx, job, secret }) => {
      const { key, manifest } = await verifyDatabaseBackup(ctx, job.args.id, job.args.key, secret);
      ctx.sys.log(`${path.basename(key)}: dibuat ${manifest.createdAt}, ${manifest.dump.tables} tabel`);
      ctx.sys.log("✓ Cadangan dapat dibuka dan isinya utuh.");
    },
  },
  "db-restore": {
    app: null,
    secret: true,
    connection: true,
    changesDatabase: true,
    // Loading may take 2 hours, like a dump; before it the download.
    limitSec: 21_600,
    args: (args, _app, ctx, { connection = null }) => {
      const { id, key, as } = fields(args, { id: "string", key: "string", as: "optional" });
      if (as === undefined) checkRestore(ctx, id, connection);
      else if (connection !== null) throw new DeployError("database yang sudah dihapus dipulihkan ke database baru di server ini; koneksi tujuan tidak dipakai");
      const name = as === undefined ? undefined : checkRestoreRemoved(ctx, id, as);
      requireDatabaseKey(id, key);
      return { id, key, ...(name !== undefined && { as: name }) };
    },
    label: databaseLabel,
    run: async ({ ctx, job, secret }) => {
      const { id, key, as } = job.args;
      const { actor } = job;
      if (as === undefined) await restoreDatabase(ctx, id, key, secret, secret.connection ?? null, { actor });
      else await restoreRemoved(ctx, id, key, secret, as, { actor });
    },
  },
  "db-import": {
    app: null,
    connection: true,
    changesDatabase: true,
    // It ends by itself after 60 minutes (lib/db-import.js); the rest is for cleaning up.
    limitSec: 5_400,
    args: (args, _app, ctx, { connection }) => {
      const { id, upload, file } = fields(args, { id: "string", upload: "optional", file: "optional" });
      // Any path on the server, read by root.
      if (file !== undefined && ctx.isTerminal !== true) throw new DeployError("argumen pekerjaan tidak dikenal: file");
      if ([upload, file, connection].filter((source) => source !== undefined).length !== 1) throw new DeployError("impor membutuhkan tepat satu sumber: berkas, atau alamat database lain");
      if (upload !== undefined) requireUpload(upload);
      checkImport(ctx, id, connection ?? null);
      return { id, ...(upload !== undefined && { upload }), ...(file !== undefined && { file }) };
    },
    label: databaseLabel,
    run: async ({ ctx, job, secret: { connection } }) => {
      const { id, upload, file } = job.args;
      const { actor } = job;
      if (upload !== undefined) await importUpload(ctx, id, upload, { actor });
      else if (file !== undefined) await importFile(ctx, id, file, { actor });
      else if (connection !== undefined) await copyFrom(ctx, id, connection, { actor });
      else throw new DeployError("alamat database sumber sudah tidak ada; mulai lagi pekerjaan ini");
    },
  },
  "db-switch": {
    app: null,
    changesDatabase: true,
    limitSec: 1800,
    args: (args, _app, ctx) => {
      const { id, database, until } = fields(args, { id: "string", database: "string", until: "optional" });
      findPrevious(ctx, checkSwitch(ctx, id), database, until);
      return { id, database, ...(until !== undefined && { until }) };
    },
    label: databaseLabel,
    run: ({ ctx, job }) => usePrevious(ctx, job.args.id, job.args.database, { actor: job.actor, until: job.args.until }),
  },
  "db-password": {
    app: null,
    changesDatabase: true,
    limitSec: 1800,
    args: (args, _app, ctx) => {
      const { id } = fields(args, { id: "string" });
      requireCreated(checkSwitch(ctx, id));
      return { id };
    },
    label: databaseLabel,
    run: ({ ctx, job }) => resetPassword(ctx, job.args.id, { actor: job.actor }),
  },
  "app-remove": {
    app: "required",
    noPanel: true,
    changesApp: true,
    limitSec: 1800,
    github: true,
    args: (args) => fields(args, { purge: "boolean", removeSecrets: "flag" }),
    run: runRemove,
  },
  "app-move": {
    app: "required",
    noPanel: true,
    move: true,
    changesApp: true,
    limitSec: 1800,
    github: true,
    args: moveArgs,
    // People of both spaces read the log: no output of commands, and an unexpected cause goes to the journal.
    run: ({ ctx, sys, app, job }) =>
      moveApp({ ...ctx, sys: { ...ctx.sys, run: sys.run } }, app, job.args.to, { ...job.args, report: (cause) => sys.log(`[job] ${job.id} ${job.type} ${app}: ${cause}`) }),
  },
  "space-freeze": spaceJob("freeze", freezeSpace),
  "space-unfreeze": spaceJob("unfreeze", unfreezeSpace),
  "space-remove": spaceJob("remove", removeSpace),
  "github-setup": {
    app: "required",
    noPanel: true,
    limitSec: 300,
    github: true,
    args: (args) => {
      const { separate, watch, ...rest } = args ?? {};
      if (separate !== undefined && typeof separate !== "boolean") throw new DeployError("args.separate harus true atau false");
      if (watch !== undefined && !(Array.isArray(watch) && watch.length <= MAX_WATCH && watch.every((item) => typeof item === "string" && item.length <= 300))) throw new DeployError("args.watch tidak valid");
      return { ...fields(rest, { repo: "number", manifest: "object" }), ...(separate === undefined ? {} : { separate }), ...(watch === undefined ? {} : { watch }) };
    },
    // Its commands only query the system or create a key, so their output stays out of the log.
    run: ({ ctx, sys, app, job }) =>
      setupRepo({ ctx: { ...ctx, sys: { ...ctx.sys, run: sys.run } }, opened: (repo) => auditRepo(sys, job, repo) }, app, job.args),
  },
  "app-exec": {
    app: "required",
    noPanel: true,
    // Sedikit di atas batas unit perintahnya sendiri (EXEC_LIMIT_SEC + 30 detik berhenti).
    limitSec: 660,
    args: (args) => {
      const { command } = fields(args, { command: "string" });
      if (command.length > MAX_COMMAND) throw new DeployError(`perintah paling panjang ${MAX_COMMAND} karakter`);
      splitCommand(command);
      return { command };
    },
    ready: (ctx, name) => {
      requireActive(ctx.paths, spaceOf(ctx.paths, name));
      commandManifest(ctx, name);
    },
    run: runCommand,
  },
  "dns-sync": {
    app: "optional",
    limitSec: 1800,
    args: (args) => fields(args, {}),
    ready: deployedManifest,
    run: async ({ ctx, app, space }) => {
      if (readDnsConfig(ctx.paths) === null) throw new DeployError("DNS otomatis belum diatur");
      if (!(await syncDns(ctx, app === "" ? appsOf(ctx.paths, space) : [app]))) throw new DeployError("sebagian DNS tidak dapat diterapkan; lihat log");
    },
  },
  "dns-origin": {
    app: null,
    limitSec: 1800,
    args: (args) => fields(args, { force: "boolean" }),
    run: ({ ctx, job }) => runOrigin(ctx, job.args.force),
  },
  "backup-now": {
    app: "optional",
    limitSec: 1800,
    limitWithDatabasesSec: 21_600,
    args: (args) => fields(args, {}),
    run: async ({ ctx, app }) => {
      // Tidak memegang kunci app: pemulihan mengambil kunci app dulu, baru kunci pencadangan (lib/backup.js).
      const { apps, databases, problem } = await runSpaceBackup(ctx, app === "" ? {} : { app });
      const results = [...Object.entries(apps), ...Object.values(databases).map((result) => /** @type {const} */ ([`database ${result.name}`, result]))];
      if (results.length === 0 && problem === null) ctx.sys.log('Tidak ada yang dicadangkan. Isi "backup" di deploy.json aplikasi.');
      // The panel reads these names (panel/web/src/lib/job-result.ts).
      const failed = [...results.filter(([, result]) => !result.ok).map(([name]) => name), ...(problem === null ? [] : ["semua database"])];
      if (failed.length > 0) throw new DeployError(`pencadangan gagal: ${failed.join(", ")}; lihat log`);
    },
  },
  "backup-verify": {
    app: "required",
    secret: true,
    limitSec: 1800,
    args: (args, app) => backupArgs(args, app),
    run: runVerify,
  },
  "backup-restore": {
    app: "required",
    noPanel: true,
    changesApp: true,
    secret: true,
    // Dihentikan di tengah berarti data setengah pulih, jadi batasnya jauh lebih longgar.
    limitSec: 7200,
    ready: (ctx, name) => requireActive(ctx.paths, spaceOf(ctx.paths, name)),
    args: (args, app) => backupArgs(args, app, { withEnv: "boolean" }),
    run: async ({ ctx, app, job, secret }) => {
      await restoreAndStart(ctx, app, job.args.key, secret, { withEnv: job.args.withEnv });
    },
  },
  "runtime-add": {
    ...runtimeJob,
    run: async ({ ctx, job }) => {
      const spec = job.args;
      const { full, already } = await addRuntime(ctx, spec);
      if (spec.version === null) ctx.sys.log(`✓ ${runtimeLabel(spec)} dicatat (tidak membutuhkan runtime di server)`);
      else ctx.sys.log(`✓ ${runtimeLabel({ lang: spec.lang, version: full })} ${already ? "sudah terpasang" : "terpasang"}`);
    },
  },
  "runtime-update": {
    ...runtimeJob,
    changesRuntime: true,
    run: async ({ ctx, job }) => {
      const { from, to, restarted } = await updateRuntime(ctx, job.args);
      const names = restarted.join(", ");
      if (from !== to) ctx.sys.log(`✓ ${runtimeLabel(job.args)}: ${from} → ${to}${names === "" ? "" : `; dimulai ulang: ${names}`}`);
      else if (names === "") ctx.sys.log(`✓ ${runtimeLabel(job.args)} sudah versi terbaru yang tersedia (${to})`);
      // Only an extension was newer, or an earlier update did not reach these apps.
      else ctx.sys.log(`✓ ${runtimeLabel(job.args)} (${to}): dimulai ulang karena masih memakai PHP lama: ${names}`);
    },
  },
  "runtime-remove": {
    ...runtimeJob,
    changesRuntime: true,
    run: async ({ ctx, job }) => {
      removeRuntime(ctx, job.args);
      ctx.sys.log(`✓ ${runtimeLabel(job.args)} dihapus`);
    },
  },
};

/**
 * The repository a job is about to change, in the journal: job logs are pruned, and the panel only sends an id.
 * @param {import("./system.js").System} sys the job's original one
 * @param {JobRecord} job
 * @param {import("./registry.js").AppRepo} repo
 * @param {string} [what]
 */
function auditRepo(sys, { id, type, target, actor }, repo, what = "") {
  sys.log(`[job] ${id} ${type} ${target}: ${what}repositori ${repo.id} ${repo.fullName} oleh ${actor}`);
}

/** @param {Work} work */
async function runRemove({ ctx, sys, app, job }) {
  const { purge, removeSecrets } = job.args;
  const { repo } = readAppOrigin(ctx.paths, app);
  const stored = repo === null ? [] : readSetupRecord(ctx.paths, app, repo.id).stored;
  await removeApp(ctx, app, { purge });
  if (!removeSecrets || repo === null) return;
  // The app is gone and its key revoked, so secrets left behind are useless.
  try {
    const { deleted, kept } = await removeRepoSecrets(ctx, app, repo, stored, (found, names) => auditRepo(sys, job, found, `menghapus secret ${names.join(", ")} di `));
    ctx.sys.log(deleted.length > 0 ? `✓ Secret ${deleted.join(", ")} di ${repo.fullName} dihapus` : `Tidak ada secret DEPLOY_* yang dihapus di ${repo.fullName}.`);
    if (kept.length > 0) ctx.sys.log(`! Secret ${kept.join(", ")} di ${repo.fullName} dibiarkan, karena tidak diisi oleh Shiplite atau kini dipakai aplikasi lain`);
  } catch (error) {
    ctx.sys.log(`! Secret DEPLOY_* di ${repo.fullName} tidak dapat dihapus: ${messageOf(error)}. Hapus di GitHub: Settings → Secrets and variables → Actions.`);
  }
}

/**
 * @param {JobContext} ctx
 * @param {boolean} force lanjut walau ada app yang belum di sini atau sertifikat yang belum ada
 */
async function runOrigin(ctx, force) {
  const { moves, notHere, missingCertificates } = await originPlan(ctx);
  if (moves.length === 0) {
    ctx.sys.log("Semua origin sudah mengarah ke server ini.");
    return;
  }
  if (!force && notHere.length > 0) {
    throw new DeployError(`aplikasi ini memakai zona yang akan dipindahkan, tetapi belum di-deploy di server ini: ${notHere.join(", ")}`);
  }
  if (!force && missingCertificates.length > 0) {
    throw new DeployError(`server ini belum memiliki sertifikat untuk: ${missingCertificates.join(", ")}`);
  }
  for (const line of originMoveLines(moves)) ctx.sys.log(line);
  await moveOrigins(ctx, moves);
}

/** @param {Work} work */
async function runVerify({ ctx, app, job, secret }) {
  const { key, manifest, databases, problems } = await verifyBackup(ctx, openStorage(ctx), app, job.args.key, secret);
  ctx.sys.log(`${path.basename(key)}: dibuat ${manifest.createdAt}`);
  for (const file of manifest.files) ctx.sys.log(`  ${file.path}${file.sqlite ? " (SQLite)" : ""}`);
  for (const file of databases) ctx.sys.log(`  ${file} (SQLite)`);
  if (manifest.env) ctx.sys.log("  .env");
  if (problems.length > 0) throw new DeployError(`cadangan bermasalah:\n  - ${problems.join("\n  - ")}`);
  ctx.sys.log("✓ Cadangan dapat dibuka dan isinya utuh.");
}

/**
 * Perintah sekali jalan sebagai user app, di unit sendiri supaya bisa dihentikan tanpa membunuh pelaksananya.
 * @param {Work} work
 */
async function runCommand({ ctx, sys, app, job, write }) {
  const { paths } = ctx;
  const manifest = commandManifest(ctx, app);
  const space = spaceOf(paths, app);
  const { current } = appPaths(paths, app);
  const [program = "", ...rest] = splitCommand(job.args.command);
  // systemd-run mencari path relatif dari foldernya sendiri, bukan dari folder kerja unit.
  const command = [program.includes("/") ? path.resolve(current, program) : program, ...rest];
  const unit = execUnit(job.id);
  const args = appRunArgs(paths, app, manifest, current, command, {
    tty: false,
    exec: true,
    unit,
    memory: manifest.memory,
    slice: sliceOf(paths, app),
    timeoutSec: EXEC_LIMIT_SEC,
  });
  const stopRequested = () => fs.existsSync(stopFile(ctx, job.id));
  // Freezing stops the slice this runs in. A command that starts just after that is stopped here.
  const frozen = () => knownFrozen(paths, app);
  if (stopRequested()) return "stopped";
  // Units of failed commands whose runner died. Not those of running jobs: a command of another space may have failed
  // just now, and its runner still has to ask why.
  const ended = jobIds(ctx).filter((id) => {
    const record = readRecord(ctx, id);
    return record?.type === "app-exec" && record.status !== "running";
  });
  if (ended.length > 0) sys.run("systemctl", ["reset-failed", ...ended.map(execUnit)]);
  // Penanda bisa ditulis sesaat sebelum unitnya ada; systemctl stop dari stopJob saat itu tidak menemukan apa pun.
  const watch = setInterval(() => {
    if (stopRequested() || frozen()) sys.run("systemctl", ["stop", "--no-block", unit]);
  }, 1000);
  let code;
  try {
    code = await (ctx.stream ?? realStream)("systemd-run", args, write);
  } finally {
    clearInterval(watch);
  }
  let cause = "";
  if (code !== 0) {
    // Unit yang gagal tetap ada sampai reset-failed, supaya penyebabnya bisa ditanyakan (kode keluarnya hanya 1).
    cause = sys.run("systemctl", ["show", "-p", "Result", "--value", unit]).stdout.trim();
    // systemd-run bisa berakhir lebih dulu daripada perintahnya (mis. koneksi ke systemd putus).
    sys.run("systemctl", ["stop", unit]);
    sys.run("systemctl", ["reset-failed", unit]);
  }
  measureIfFull({ paths, sys }, space);
  if (stopRequested()) return "stopped";
  // Also with code 0: that is what a command that ends by SIGTERM gives.
  if (frozen()) throw new DeployError(STOPPED_BY_FREEZE);
  if (code === 0) return;
  if (cause === "timeout") throw new DeployError(TIMED_OUT);
  if (cause === "oom-kill") {
    // systemd does not say which of the two limits it was.
    const own = megabytes(manifest.memory);
    const quota = readSpaces(paths).find(({ id }) => id === space)?.limits?.memoryMb;
    if (quota === undefined) throw new DeployError(`kehabisan memori (batas ${own} MB)`);
    throw new DeployError(`kehabisan memori: batas perintah ini ${own} MB, atau jatah RAM ruang sebesar ${quota} MB habis dipakai bersama aplikasi lain di ruang ini`);
  }
  throw new DeployError(`kode keluar ${code}`);
}

/**
 * Nama app target yang sah untuk jenis ini ("" = tanpa app). Dipanggil saat dimulai dan lagi sebelum dikerjakan.
 * @param {JobContext} ctx
 * @param {JobKind} kind
 * @param {unknown} target
 */
function checkApp(ctx, kind, target) {
  if (target === null || target === undefined) {
    if (kind.app === "required") throw new DeployError("nama aplikasi wajib diisi");
    return "";
  }
  if (kind.app === null) throw new DeployError("pekerjaan ini tidak memakai nama aplikasi");
  if (kind.noPanel && target === PANEL_NAME) throw new DeployError(`aplikasi "${PANEL_NAME}" tidak dapat diubah dengan pekerjaan ini`);
  if (typeof target !== "string" || !isRegistered(ctx.paths, target)) {
    throw new DeployError(`aplikasi ${JSON.stringify(String(target).slice(0, 40))} belum terdaftar`);
  }
  kind.ready?.(ctx, target);
  return target;
}

/**
 * What a job of this type needs to be allowed: the space of its app, both spaces of a move, exactly one space, or the
 * server.
 * @param {JobType} type
 * @param {unknown} target
 * @param {unknown} [args]
 * @returns {"app" | "move" | "space" | "server"}
 */
export function jobScope(type, target, args) {
  const kind = kindOf(type);
  if (isOfServer(kind, args)) return "server";
  if (kind.move) return "move";
  return kind.app === "required" || (kind.app === "optional" && (target ?? null) !== null) ? "app" : "space";
}

/** @param {JobKind} kind @param {unknown} args */
const isOfServer = ({ server = false }, args) => (typeof server === "function" ? server(args) : server);

/** Freezing, unfreezing or removing the space args.space? @param {JobType} type */
export const isSpaceJob = (type) => Object.hasOwn(KINDS, type) && KINDS[type].changesSpace === true;

/** @param {unknown} type */
function kindOf(type) {
  if (typeof type !== "string" || !Object.hasOwn(KINDS, type)) throw new DeployError("jenis pekerjaan tidak dikenal");
  return KINDS[/** @type {JobType} */ (type)];
}

/**
 * The space a job works in; null = the server, or a move.
 * @param {JobContext} ctx
 * @param {JobKind} kind
 * @param {string} app "" = no app
 * @param {unknown} args
 * @param {string | null} [wanted] the space it was asked for; the app must still be in it
 */
function workSpace(ctx, kind, app, args, wanted) {
  if (isOfServer(kind, args) || kind.move) return null;
  if (app === "") {
    const space = wanted === undefined ? MAIN_SPACE : wanted;
    requireSpace(ctx.paths, String(space)); // null here = a broken record, not main
    return space;
  }
  const space = spaceOf(ctx.paths, app);
  // Removed, and the name registered by another space since.
  if (wanted !== undefined && wanted !== space) throw new DeployError(`aplikasi "${app}" belum terdaftar`);
  return space;
}

// ---- Catatan ------------------------------------------------------------------------------

/** @param {JobContext} ctx @param {string} id */
const jobDir = (ctx, id) => path.join(ctx.paths.jobs, id);
/** @param {JobContext} ctx @param {string} id */
const stopFile = (ctx, id) => path.join(jobDir(ctx, id), "stop");
/** @param {JobContext} ctx @param {string} id */
const secretFile = (ctx, id) => path.join(ctx.paths.jobSecrets, id);

const STATUSES = ["running", "ok", "failed", "stopped", "lost"];

/** @param {JobContext} ctx @param {JobRecord} record */
function writeRecord(ctx, record) {
  const file = path.join(jobDir(ctx, record.id), "job.json");
  const tmp = `${file}.${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

/** @param {JobContext} ctx @param {string} id @returns {JobRecord | null} null = tidak ada atau bukan catatan pekerjaan ini */
function readRecord(ctx, id) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(jobDir(ctx, id), "job.json"), "utf8"));
  } catch {
    return null;
  }
  const valid = raw?.id === id && typeof raw.type === "string" && typeof raw.startedAt === "string" && STATUSES.includes(raw.status);
  return valid ? { ...raw, space: recordSpace(raw) } : null;
}

/** Records written by 0.5 have no space. @param {any} raw @returns {string | null} */
function recordSpace({ type, target, space }) {
  if (space !== undefined) return space;
  if (Object.hasOwn(KINDS, type) && KINDS[/** @type {JobType} */ (type)].server === true) return null;
  return target === PANEL_NAME ? PANEL_SPACE : MAIN_SPACE;
}

/** @param {JobRecord} record @returns {JobView} */
function viewOf({ id, type, target, space, actor, startedAt, finishedAt, status, error }) {
  return { id, type, target, space, actor, startedAt, finishedAt, status, error };
}

/**
 * Catatan pekerjaan; yang tercatat berjalan tetapi unitnya sudah tidak ada ditetapkan `lost`.
 * @param {JobContext} ctx
 * @param {string} id
 * @returns {JobRecord | null}
 */
function loadJob(ctx, id) {
  const record = readRecord(ctx, id);
  if (record?.status !== "running") return record;
  if (record.owner !== undefined) {
    if (stillRuns(record.owner)) return record;
  } else {
    const age = ctx.sys.now().getTime() - Date.parse(record.startedAt);
    if (age >= 0 && age <= START_GRACE_MS) return record;
    const state = ctx.sys.run("systemctl", ["is-active", jobUnit(id)]).stdout.trim();
    if (!GONE.has(state)) return record;
  }
  // Bisa saja selesai di antara dua pemeriksaan tadi: hasil yang sudah ditulis pelaksana tidak boleh ditimpa.
  const latest = readRecord(ctx, id);
  if (latest?.status !== "running") return latest;
  /** @type {JobRecord} */
  const lost = {
    ...latest,
    status: "lost",
    finishedAt: ctx.sys.now().toISOString(),
    error: `pekerjaan terhenti tanpa hasil (server mati atau prosesnya dihentikan)${cutOffHint(ctx, latest)}`,
  };
  // Gagal disimpan (disk penuh): tetap dilaporkan lost, dan dicoba lagi pada pembacaan berikutnya.
  attempt(() => writeRecord(ctx, lost));
  attempt(() => fs.rmSync(secretFile(ctx, id), { force: true }));
  // Unit perintah app tidak ikut mati bersama pelaksananya.
  if (lost.type === "app-exec") ctx.sys.run("systemctl", ["stop", "--no-block", execUnit(id)]);
  return lost;
}

/** @param {JobContext} ctx @param {unknown} id @returns {JobRecord} */
function requireJob(ctx, id) {
  const record = typeof id === "string" && JOB_ID_RE.test(id) ? loadJob(ctx, id) : null;
  if (record === null || !visibleTo(ctx)(record)) throw new NotFoundError("pekerjaan tidak ditemukan");
  return record;
}

/**
 * Which jobs the caller may see. With one space there is nobody to hide a job from, as in 0.5. A move is for who is in
 * both spaces, and for the server.
 * @param {JobContext} ctx
 * @param {JobContext["spaces"]} [spaces]
 * @returns {(job: JobRecord) => boolean}
 */
function visibleTo(ctx, spaces = ctx.spaces) {
  if (spaces === undefined) return () => true;
  if (readSpaces(ctx.paths).length === 1 && spaces.some((id) => [null, MAIN_SPACE, PANEL_SPACE].includes(id))) {
    // Except the names of the apps of a space that was removed.
    return ({ type }) => spaces.includes(null) || !(isSpaceJob(type) || type === "app-move");
  }
  return ({ type, space, args }) => spaces.includes(space) || (type === "app-move" && spaces.includes(args.from) && spaces.includes(args.to));
}

/**
 * Delete the records and logs of the jobs of a space that is being removed: the log of a command may hold its data.
 * @param {JobContext} ctx
 * @param {string} space
 */
function forgetJobs(ctx, space) {
  for (const id of jobIds(ctx)) if (readRecord(ctx, id)?.space === space) fs.rmSync(jobDir(ctx, id), { recursive: true, force: true });
}

/** Terbaru dulu. @param {JobContext} ctx */
function jobIds(ctx) {
  try {
    return fs.readdirSync(ctx.paths.jobs).filter((name) => JOB_ID_RE.test(name)).sort().reverse();
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
}

/**
 * Recorded jobs the caller may see, newest first.
 * @param {JobContext} ctx
 * @param {JobContext["spaces"]} [spaces]
 * @returns {JobView[]}
 */
export const listJobs = (ctx, spaces = ctx.spaces) => allJobs(ctx).filter(visibleTo(ctx, spaces)).map(viewOf);

/** Semua pekerjaan yang tercatat, terbaru dulu. @param {JobContext} ctx @returns {JobRecord[]} */
function allJobs(ctx) {
  return jobIds(ctx)
    .map((id) => loadJob(ctx, id))
    .filter((record) => record !== null)
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

/**
 * Keep the last 50 jobs of every space and of the server (with one space: 50 in all, as in 0.5), and delete the logs of
 * commands that ended more than 24 hours ago.
 * @param {JobContext} ctx
 */
export function pruneJobs(ctx) {
  const now = ctx.sys.now().getTime();
  const single = readSpaces(ctx.paths).length === 1;
  /** Newer jobs by space; undefined = unreadable records. @type {Map<string | null | undefined, number>} */
  const newer = new Map();
  jobIds(ctx).forEach((id) => {
    try {
      const record = loadJob(ctx, id);
      const group = single ? null : record?.space;
      const index = newer.get(group) ?? 0;
      newer.set(group, index + 1);
      if (record?.status === "running") return;
      if (index >= KEEP_JOBS) fs.rmSync(jobDir(ctx, id), { recursive: true, force: true });
      else if (record?.type === "app-exec" && now - Date.parse(record.finishedAt ?? record.startedAt) > EXEC_LOG_MS) {
        for (const n of segments(jobDir(ctx, id))) fs.rmSync(segmentFile(jobDir(ctx, id), n), { force: true });
      }
    } catch (error) {
      ctx.sys.log(`[job] ${id} tidak dapat dibersihkan: ${messageOf(error)}`);
    }
  });
}

// ---- Log ----------------------------------------------------------------------------------

/** Potongan ke-n berisi byte n × 512 KiB sampai sebelum (n + 1) × 512 KiB. @param {string} dir @param {number} n */
const segmentFile = (dir, n) => path.join(dir, `log.${n}`);

/** @param {string} dir @returns {number[]} urut */
function segments(dir) {
  return fs
    .readdirSync(dir)
    .map((name) => /^log\.(\d+)$/.exec(name)?.[1])
    .filter((n) => n !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
}

/**
 * Penulis log. Tidak pernah melempar: log yang gagal ditulis (disk penuh) tidak boleh menghentikan pemulihan di tengah.
 * @param {string} dir
 */
function openLog(dir) {
  let position = 0;
  /** @type {number | null} */
  let fd = null;
  let lineOpen = false;

  /** @param {Buffer} data */
  const write = (data) => {
    let rest = data;
    try {
      while (rest.length > 0) {
        const inSegment = position % SEGMENT_BYTES;
        if (fd === null) {
          const n = Math.floor(position / SEGMENT_BYTES);
          fd = fs.openSync(segmentFile(dir, n), "a", 0o600);
          if (n >= KEEP_SEGMENTS) fs.rmSync(segmentFile(dir, n - KEEP_SEGMENTS), { force: true });
        }
        const written = fs.writeSync(fd, rest, 0, Math.min(rest.length, SEGMENT_BYTES - inSegment));
        lineOpen = rest[written - 1] !== 0x0a;
        position += written;
        rest = rest.subarray(written);
        if (position % SEGMENT_BYTES === 0) {
          const full = fd;
          fd = null;
          fs.closeSync(full);
        }
      }
    } catch {
      // sisa potongan ini hilang; yang berikutnya dicoba lagi
    }
  };
  /** Satu catatan sendiri, selalu mulai di baris baru. @param {string} text */
  const line = (text) => write(Buffer.from(`${lineOpen ? "\n" : ""}${text}\n`));
  return { write, line };
}

/** Jumlah byte karakter UTF-8 yang belum lengkap di akhir. @param {Buffer} data */
function incompleteTail(data) {
  for (let back = 1; back <= Math.min(3, data.length); back += 1) {
    const byte = data[data.length - back] ?? 0;
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > back ? back : 0;
  }
  return 0;
}

/**
 * Paling banyak 64 KB mulai dari `offset`; hanya bagian itu yang dibaca dari disk.
 * @param {string} dir
 * @param {number} offset
 * @param {boolean} ended tidak ada tulisan lagi
 */
function readLog(dir, offset, ended) {
  const parts = segments(dir);
  const first = parts[0] ?? 0;
  const last = parts.at(-1) ?? 0;
  const end = parts.length === 0 ? 0 : last * SEGMENT_BYTES + fs.statSync(segmentFile(dir, last)).size;
  const truncated = offset < first * SEGMENT_BYTES;
  const from = truncated ? first * SEGMENT_BYTES : Math.min(offset, end);

  const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, end - from));
  let filled = 0;
  while (filled < buffer.length) {
    const position = from + filled;
    const inSegment = position % SEGMENT_BYTES;
    const fd = fs.openSync(segmentFile(dir, Math.floor(position / SEGMENT_BYTES)), "r");
    try {
      const read = fs.readSync(fd, buffer, filled, Math.min(buffer.length - filled, SEGMENT_BYTES - inSegment), inSegment);
      if (read === 0) break;
      filled += read;
    } finally {
      fs.closeSync(fd);
    }
  }
  let data = buffer.subarray(0, filled);
  const next = from + filled;
  if (!ended || next < end) data = data.subarray(0, data.length - incompleteTail(data));
  const offsetAfter = from + data.length;
  // Bagian awal yang dibuang bisa berakhir di tengah karakter.
  let skip = 0;
  while (truncated && skip < 3 && ((data[skip] ?? 0) & 0xc0) === 0x80) skip += 1;
  return { text: data.toString("utf8", skip), offset: offsetAfter, truncated };
}

/**
 * Log pekerjaan mulai dari `offset` (jumlah byte sejak awal pekerjaan). offset jawaban dipakai untuk permintaan
 * berikutnya; truncated = bagian yang diminta sudah dibuang, jadi dimulai dari bagian tertua yang masih ada.
 * @param {JobContext} ctx
 * @param {string} id
 * @param {number} [offset]
 * @returns {{ job: JobView, text: string, offset: number, truncated: boolean }}
 */
export function readJob(ctx, id, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new DeployError("offset tidak valid");
  // Status dulu, baru log: status selesai menjamin log di bawah ini sudah lengkap.
  const record = requireJob(ctx, id);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return { job: viewOf(record), ...readLog(jobDir(ctx, id), offset, record.status !== "running") };
    } catch (error) {
      // Potongan tertua dibuang pelaksana di antara dua langkah pembacaan.
      if (!hasCode(error, "ENOENT")) throw error;
      if (attempt >= 5) throw new DeployError("log pekerjaan tidak dapat dibaca; coba lagi");
    }
  }
}

// ---- Mulai dan hentikan -------------------------------------------------------------------

/**
 * Only a key is stored as its 32 bytes; with a connection it is JSON, which is always longer (takeSecret).
 * @param {JobContext} ctx
 * @param {string} id
 * @param {JobSecret} secret
 */
function writeSecret(ctx, id, { fileKey, connection }) {
  // /run kosong setelah server menyala. Induknya juga tempat socket agent, jadi harus tetap bisa dilewati grupnya.
  fs.mkdirSync(path.dirname(ctx.paths.jobSecrets), { recursive: true, mode: 0o755 });
  fs.mkdirSync(ctx.paths.jobSecrets, { recursive: true, mode: 0o700 });
  const content = fileKey !== undefined && connection === undefined ? fileKey : JSON.stringify({ fileKey: fileKey?.toString("base64"), connection });
  fs.writeFileSync(secretFile(ctx, id), content, { mode: 0o600, flag: "wx" });
}

/**
 * Whether these two jobs must not run at the same time, on a server with several spaces. Heavy jobs run one at a time,
 * because of the memory of a small server. A command runs beside them, except beside a change to the same app or to a
 * runtime, another command of its space, or work on its whole space. Freezing waits for nothing but other work on the
 * same space and a move out of or into it: it stops the commands and deployments of the space itself, and removing
 * another space can take hours. What both change, the list of spaces and the slices, has its own lock (withSpacesLock).
 * @param {Pick<JobRecord, "type" | "target" | "space" | "args">} a
 * @param {Pick<JobRecord, "type" | "target" | "space" | "args">} b
 * @param {JobContext["paths"]} paths
 */
function clashes(a, b, paths) {
  const freeze = [a, b].find(({ type }) => type === "space-freeze");
  if (freeze !== undefined) {
    const { type, args } = freeze === a ? b : a;
    return isSpaceJob(type) ? args.space === freeze.args.space : type === "app-move" && [args.from, args.to].includes(freeze.args.space);
  }
  const [command, other] = a.type === "app-exec" ? [a, b] : [b, a];
  if (command.type !== "app-exec") return true;
  if (other.type === "app-exec") return other.space === command.space;
  if (isSpaceJob(other.type)) return other.args.space === command.space;
  const { changesApp = false, changesRuntime = false, changesDatabase = false } = KINDS[other.type] ?? {};
  return changesRuntime || (changesApp && other.target === command.target) || (changesDatabase && other.space === command.space && usesDatabase(paths, command, other.args.id));
}

/** @param {JobContext["paths"]} paths @param {Pick<JobRecord, "target" | "space">} command of an app @param {string} id */
function usesDatabase(paths, { target, space }, id) {
  try {
    return readDatabases(spacePaths(paths, String(space))).some((database) => database.id === id && database.links.some(({ app }) => app === target));
  } catch {
    return true; // not known
  }
}

/** For every app of a database that changes: 10 minutes for its lock (SWITCH_WAIT_MS in lib/db-switch.js), then it starts. */
const APP_SEC = 900;
/** For what afterJob does: locks and restarts of apps, and dropping a database that was half filled. */
const AFTER_SEC = 900;

/** @param {JobContext} ctx @param {Pick<JobRecord, "type" | "space" | "args">} job */
function limitOf({ paths }, { type, space, args }) {
  const { limitSec, limitWithDatabasesSec, changesDatabase = false } = KINDS[type];
  const id = space ?? args?.space;
  if ((limitWithDatabasesSec === undefined && !changesDatabase) || typeof id !== "string") return limitSec;
  try {
    const databases = readDatabases(spacePaths(paths, id));
    if (changesDatabase) return limitSec + APP_SEC * (databases.find((database) => database.id === args.id)?.links.length ?? 0);
    return databases.length > 0 ? (limitWithDatabasesSec ?? limitSec) : limitSec;
  } catch {
    return limitWithDatabasesSec ?? limitSec; // the work itself says what is wrong with the list
  }
}

/**
 * Refuse to change what the last backup of an app has, while its space is being removed. The caller holds the lock of the
 * app or writes at once: freezing, the first step of a removal, waits for that lock, so an earlier change is in the backup.
 * @param {JobContext} ctx
 * @param {string} app
 * @throws {DeployError}
 */
export function requireNotRemoving(ctx, app) {
  if (!knownFrozen(ctx.paths, app)) return;
  const space = spaceOf(ctx.paths, app);
  if (!allJobs(ctx).some(({ type, status, args }) => type === "space-remove" && status === "running" && args.space === space)) return;
  throw new DeployError("ruang aplikasi ini sedang dihapus, jadi variabelnya tidak dapat diubah");
}

/**
 * Jalankan fn selama tidak ada pekerjaan yang menghalangi; pekerjaan baru menunggu sampai fn selesai.
 * @template T
 * @param {JobContext} ctx
 * @param {(job: JobRecord) => boolean} blocks whether this running job is in the way
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 * @throws {DeployError} ada pekerjaan yang menghalangi; named only when the caller may see it
 */
export async function whileIdle(ctx, blocks, fn) {
  const { paths, sys } = ctx;
  fs.mkdirSync(paths.jobs, { recursive: true, mode: 0o700 });
  const busy = () => "pekerjaan lain sedang dinyalakan; coba lagi";
  return withLock(path.join(paths.jobs, ".lock"), "job", { sys, waitMs: 30_000, busy }, async () => {
    const running = allJobs(ctx).filter((job) => job.status === "running" && blocks(job));
    const seen = running.find(visibleTo(ctx));
    if (seen) throw new DeployError(`Pekerjaan lain sedang berjalan: ${[seen.type, seen.target].filter(Boolean).join(" ")}`);
    if (running.length > 0) throw new DeployError("Server sedang mengerjakan hal lain; coba lagi nanti");
    return fn();
  });
}

/**
 * Periksa, catat, lalu nyalakan satu pekerjaan. Tidak menunggu pekerjaannya selesai.
 * @param {JobContext} ctx
 * @param {{ type: JobType, target: string | null, space?: string | null, actor: string, args?: unknown, secret?: JobSecret | Buffer | null }} request
 *   secret: only for kinds with `secret`; a Buffer is the key of a backup (32 bytes)
 *   space: the space it was allowed for; not given = that of the app, or main for a job without an app
 * @returns {Promise<JobView>} status "failed" kalau unitnya tidak bisa dinyalakan
 * @throws {DeployError} permintaan ditolak; tidak ada yang ditulis
 */
export function startJob(ctx, request) {
  return accept(ctx, request, (record) => launch(ctx, record, secretFrom(request.secret)));
}

/** @param {Parameters<typeof startJob>[1]["secret"]} secret @returns {JobSecret | null} */
const secretFrom = (secret) => (Buffer.isBuffer(secret) ? { fileKey: secret } : (secret ?? null));

/**
 * Do the work of a job in this process, for the terminal. Others see it as a job, so it holds up only what a job would;
 * when this process dies, it is `lost`.
 * @param {JobContext} context sys.log writes to the terminal, and what every manager may read also to the log of the job
 * @param {{ type: "space-freeze" | "space-unfreeze" | "space-remove" | "app-move", target: string | null, actor: string, args: unknown, secret?: JobSecret }} request
 * @param {{ started: () => void, report: (cause: string) => void }} hooks report: causes that are not in the log of the job
 * @throws {DeployError} refused, or failed
 */
export async function runHere(context, request, { started, report }) {
  const ctx = { ...context, isTerminal: true };
  const record = await accept(ctx, request, (job) => {
    const own = { ...job, owner: thisProcess() };
    createRecord(ctx, own);
    return own;
  });
  const log = openLog(jobDir(ctx, record.id));
  /** @param {"ok" | "failed"} status @param {string | null} error */
  const finish = (status, error) =>
    // Not written (disk full): it is lost as soon as this process has ended.
    attempt(() => writeRecord(ctx, { ...record, status, error: error?.slice(0, MAX_ERROR) ?? null, finishedAt: ctx.sys.now().toISOString() }));
  const tell = (/** @type {string} */ line) => {
    ctx.sys.log(line);
    log.line(line);
  };
  try {
    started();
    await KINDS[request.type].run({
      ctx: { ...ctx, sys: { ...ctx.sys, log: tell } },
      sys: { ...ctx.sys, log: report },
      job: record,
      app: request.target ?? "",
      space: "",
      secret: { fileKey: Buffer.alloc(0), ...secretFrom(request.secret) },
      write: log.write,
    });
  } catch (error) {
    log.line(`✗ ${messageOf(error)}`);
    finish("failed", messageOf(error));
    throw error;
  }
  finish("ok", null);
}

/**
 * Check a request, and record its job while nothing that is in the way runs. For the panel (startJob) and the terminal
 * (runHere) alike: a step that a job takes on request belongs here, not in launch.
 * @template T
 * @param {JobContext} ctx
 * @param {Parameters<typeof startJob>[1]} request
 * @param {(record: JobRecord) => T} begin writes the record; holds jobs/.lock, so it does not do the work
 * @returns {Promise<T>}
 * @throws {DeployError}
 */
async function accept(ctx, request, begin) {
  const { sys } = ctx;
  const { type, actor } = request;
  const secret = secretFrom(request.secret);
  const kind = kindOf(type);
  if (typeof actor !== "string" || !/^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]{1,80}$/u.test(actor)) throw new DeployError("nama pelaku tidak valid");
  const app = checkApp(ctx, kind, request.target);
  const space = workSpace(ctx, kind, app, request.args, request.space);
  const args = kind.args(request.args, app, space === null ? ctx : inSpace(ctx, space), secret ?? {});
  if (kind.secret) checkFileKey(secret?.fileKey);
  if ((secret?.fileKey !== undefined && !kind.secret) || (secret?.connection !== undefined && !kind.connection)) throw new DeployError("pekerjaan ini tidak menerima rahasia");
  const target = app === "" ? (kind.label?.(args, space === null ? ctx : inSpace(ctx, space)) ?? null) : app;

  const single = readSpaces(ctx.paths).length === 1; // then one job at a time, as in 0.5

  try {
    return await whileIdle(ctx, (job) => single || clashes(job, { type, target, space, args }, ctx.paths), async () => {
      const startedAt = sys.now().toISOString();
      const id = `${startedAt.replace(/\D/g, "").slice(0, 14)}-${crypto.randomBytes(3).toString("hex")}`;
      return begin({ id, type, target, space, actor, startedAt, finishedAt: null, status: "running", error: null, args });
    });
  } catch (error) {
    if (error instanceof DeployError) throw error;
    throw new DeployError(`pekerjaan tidak dapat dicatat: ${messageOf(error)}`); // mis. disk penuh
  }
}

/** Must something be cleaned up when it is killed (afterJob)? @param {JobContext} ctx @param {JobRecord} record */
function leavesWork(ctx, record) {
  const { changesDatabase = false, dumps = false, limitSec, limitWithDatabasesSec } = KINDS[record.type];
  return changesDatabase || dumps || (limitWithDatabasesSec !== undefined && limitOf(ctx, record) !== limitSec);
}

/** @param {JobContext} ctx @param {JobRecord} record */
function createRecord(ctx, record) {
  const dir = jobDir(ctx, record.id);
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
    writeRecord(ctx, record);
  } catch (error) {
    attempt(() => fs.rmSync(dir, { recursive: true, force: true }));
    throw error;
  }
}

/**
 * Catat pekerjaan baru lalu nyalakan unitnya; dipanggil sambil memegang jobs/.lock.
 * @param {JobContext} ctx
 * @param {JobRecord} record
 * @param {JobSecret | null} secret
 * @returns {JobView}
 */
function launch(ctx, record, secret) {
  const { paths, sys } = ctx;
  const { id, type, target, actor, args } = record;
  createRecord(ctx, record);
  // JSON: baris baru di dalam perintah tidak boleh menjadi baris journald sendiri.
  let detail = "";
  if (type === "app-exec") detail = `: ${JSON.stringify(args.command)}`;
  if (type === "github-setup") detail = `: repositori ${args.repo}`; // its name follows once GitHub has given it (auditRepo)
  if (isSpaceJob(type)) detail = `: ${args.space}${args.withoutBackup ? ", tanpa cadangan terakhir" : ""}`;
  if (type === "app-move") detail = `: ${args.from} → ${args.to}`;
  if (type.startsWith("db-") && args.id !== undefined) detail = `: ${[args.id, args.key ?? args.database].filter(Boolean).join(" ")}${args.withoutBackup ? ", tanpa cadangan terakhir" : ""}`;
  sys.log(`[job] ${id} ${[type, target].filter(Boolean).join(" ")} oleh ${actor}${detail}`);
  try {
    if (secret !== null) writeSecret(ctx, id, secret);
    // Unit Type=simple dianggap menyala begitu prosesnya dibuat, jadi systemd-run langsung kembali tanpa --no-block
    // dan kegagalan menyalakannya tetap terlihat di sini.
    const apiUrl = KINDS[type].github ? process.env[API_ENV] : undefined;
    const result = sys.run("systemd-run", [
      "--quiet",
      "--collect",
      `--unit=${jobUnit(id)}`,
      `--property=RuntimeMaxSec=${limitOf(ctx, record)}`,
      // Also when it was killed, and after its processes are gone (afterJob).
      `--property=TimeoutStopSec=${KINDS[type].changesDatabase ? AFTER_SEC : 60}`,
      ...(leavesWork(ctx, record) ? [`--property=ExecStopPost=${paths.jobBin} ${id} --after`] : []),
      ...(apiUrl ? [`--setenv=${API_ENV}=${apiUrl}`] : []),
      "--",
      paths.jobBin,
      id,
    ]);
    if (result.status !== 0) throw new DeployError(result.stderr.trim().slice(-300) || `kode ${result.status}`);
    return viewOf(record);
  } catch (error) {
    attempt(() => fs.rmSync(secretFile(ctx, id), { force: true }));
    dropUploadOf(ctx, type, args); // there is no unit, so no afterJob either
    /** @type {JobRecord} */
    const failed = { ...record, status: "failed", finishedAt: sys.now().toISOString(), error: `pekerjaan tidak dapat dinyalakan: ${messageOf(error)}` };
    // Gagal disimpan: catatannya tetap "running" dan menjadi lost, karena unitnya tidak pernah ada.
    attempt(() => writeRecord(ctx, failed));
    return viewOf(failed);
  }
}

/**
 * Hentikan perintah app yang sedang berjalan. Status akhirnya ("stopped") ditulis pelaksana sesaat kemudian.
 * @param {JobContext} ctx
 * @param {string} id
 * @returns {JobView}
 */
export function stopJob(ctx, id) {
  const record = requireJob(ctx, id);
  if (record.type !== "app-exec") throw new DeployError("hanya perintah aplikasi yang dapat dihentikan");
  if (record.status !== "running") throw new DeployError("pekerjaan sudah selesai");
  fs.writeFileSync(stopFile(ctx, id), "", { mode: 0o600 });
  ctx.sys.run("systemctl", ["stop", execUnit(id)]);
  return viewOf(readRecord(ctx, id) ?? record);
}

// ---- Pelaksana ----------------------------------------------------------------------------

/**
 * Commands that only ask: their answer ("active", "998", "v24.11.1") means nothing in the log. nice: disk measurement.
 * apt-get -s: what it would do.
 * caddy validate: its answer is about the sites of all apps; the error says what this log may have (validateCaddy).
 */
const isQuery = (/** @type {string} */ cmd, /** @type {string[]} */ [first = ""]) =>
  cmd === "id" ||
  cmd === "nice" ||
  cmd === "dpkg-query" ||
  cmd === "apt-cache" ||
  // What lib/db-service.js asks: the port, the clusters, and the databases.
  ["ss", "pg_lsclusters", "mariadb", "mysql"].includes(cmd) ||
  (cmd === "runuser" && first === "-u") ||
  (cmd === "apt-get" && first === "-s") ||
  (cmd === "caddy" && first === "validate") ||
  (cmd === "systemctl" && ["is-active", "show"].includes(first)) ||
  first === "--version" ||
  (/\/php8\.\d$/.test(cmd) && first === "-r");

/**
 * Baca lalu hapus rahasia pekerjaan.
 * @param {JobContext} ctx
 * @param {string} id
 * @returns {JobSecret & { fileKey: Buffer }}
 */
function takeSecret(ctx, id) {
  const file = secretFile(ctx, id);
  try {
    const content = fs.readFileSync(file);
    if (content.length === 32) return { fileKey: content };
    const { fileKey, connection } = JSON.parse(content.toString("utf8"));
    return { fileKey: Buffer.from(fileKey ?? "", "base64"), connection };
  } catch (error) {
    if (hasCode(error, "ENOENT")) throw new DeployError("kunci berkas cadangan sudah tidak ada; mulai lagi pekerjaan ini");
    if (error instanceof SyntaxError) throw new DeployError("kunci berkas cadangan tidak dapat dibaca; mulai lagi pekerjaan ini"); // its text has a part of the secret
    throw error;
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/**
 * Tambahan pesan untuk pemulihan yang dihentikan selagi app atau worker-nya belum menyala lagi.
 * @param {JobContext} ctx
 * @param {JobRecord} record
 */
function stoppedAppHint(ctx, { type, target }) {
  if (type !== "backup-restore" || target === null || !isService(readActiveManifest(ctx.paths, target))) return "";
  const units = [appPaths(ctx.paths, target).unit, ...installedWorkers(ctx.paths, target).map((worker) => workerUnit(target, worker))];
  if (units.every((unit) => ctx.sys.run("systemctl", ["is-active", unit]).stdout.trim() === "active")) return "";
  return `; aplikasi atau worker-nya mungkin berhenti, nyalakan lagi dengan sudo shiplite restart ${target} atau tombol Mulai ulang`;
}

/**
 * For work on a space that was cut off: whether something was deleted, and what to do. For another database or password:
 * where to look, because afterJob finishes it or takes it back after this was written.
 * @param {JobContext} ctx
 * @param {JobRecord} record
 */
function cutOffHint(ctx, { type, args }) {
  if (KINDS[type]?.changesDatabase) return ". Periksa halaman Database: pekerjaan ini mungkin sudah diselesaikan atau dibatalkan oleh Shiplite";
  if (!isSpaceJob(type)) return "";
  try {
    return `. ${cutOff(ctx.paths, /** @type {any} */ (type.replace("space-", "")), args.space)}`;
  } catch {
    return ""; // the list of spaces cannot be read; that must not hide the end of the job
  }
}

/** Satu putaran event loop. */
const turn = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Kerjakan satu pekerjaan yang dicatat startJob (dipanggil bin/shiplite-job di unitnya sendiri). Kegagalan kerja tidak
 * dilempar, tetapi dicatat di job.json. SIGTERM (batas waktu unit, server dimatikan) mencatat kegagalan lalu
 * mengakhiri proses.
 * @param {JobContext} ctx
 * @param {string} id
 * @returns {Promise<JobView>}
 */
export async function runJob(ctx, id) {
  const record = JOB_ID_RE.test(id) ? readRecord(ctx, id) : null;
  if (record === null) throw new DeployError("pekerjaan tidak ditemukan");
  if (record.status !== "running") throw new DeployError(`pekerjaan ${id} sudah selesai (${record.status})`);
  const kind = KINDS[record.type];
  const limitSec = limitOf(ctx, record);
  const log = openLog(jobDir(ctx, id));
  /** @param {"ok" | "failed" | "stopped"} status @param {string | null} error */
  const finish = (status, error) => {
    if (error !== null) log.line(`✗ ${error}`);
    /** @type {JobRecord} */
    const done = { ...record, status, error: error?.slice(0, MAX_ERROR) ?? null, finishedAt: ctx.sys.now().toISOString() };
    writeRecord(ctx, done);
    return viewOf(done);
  };
  // Folder kerja cadangan milik pekerjaan ini sendiri: isinya data app yang tidak terenkripsi. Kalau proses ini mati
  // sebelum menghapusnya, pencadangan berikutnya yang membuangnya (namanya cocok dengan isWorkDir di lib/backup.js).
  const work = path.join(ctx.paths.backupTmp, `job-${id}`);
  const cleanUp = () => removeWork(ctx.sys, work);
  /** Kegagalan langkah yang terputus oleh SIGTERM yang sama. @type {string | null} */
  let failure = null;
  const onTerminate = () => {
    // Bisa memuat hasil pengembalian data pada pemulihan, jadi tidak boleh hilang di balik alasan berhentinya.
    if (failure !== null) log.line(`✗ ${failure}`);
    const elapsed = ctx.sys.now().getTime() - Date.parse(record.startedAt);
    const reason = elapsed >= limitSec * 1000 - LIMIT_TOLERANCE_MS ? TIMED_OUT : TERMINATED;
    attempt(() => finish("failed", `${reason}${stoppedAppHint(ctx, record)}${cutOffHint(ctx, record)}`));
    attempt(cleanUp);
    if (record.type === "app-exec") attempt(() => ctx.sys.run("systemctl", ["stop", "--no-block", execUnit(id)]));
    process.exit(1);
  };
  process.on("SIGTERM", onTerminate);

  /** @type {JobContext} */
  const jobCtx = {
    ...ctx,
    paths: { ...ctx.paths, backupTmp: work },
    sys: {
      ...ctx.sys,
      log: log.line,
      run: (cmd, args, opts) => {
        const result = ctx.sys.run(cmd, args, opts);
        if (!isQuery(cmd, args)) {
          for (const output of [result.stdout, result.stderr]) if (output.trim() !== "") log.line(output.trimEnd());
        }
        return result;
      },
    },
  };
  try {
    const secret = kind.secret || (kind.connection && fs.existsSync(secretFile(ctx, id))) ? takeSecret(ctx, id) : { fileKey: Buffer.alloc(0) };
    try {
      pruneJobs(ctx);
    } catch (error) {
      ctx.sys.log(`[job] pekerjaan lama tidak dapat dibersihkan: ${messageOf(error)}`);
    }
    const app = checkApp(ctx, kind, kind.app === null ? null : record.target);
    const space = workSpace(ctx, kind, app, record.args, record.space);
    const workCtx = space === null ? jobCtx : { ...inSpace(jobCtx, space), space };
    const result = await kind.run({ ctx: workCtx, sys: ctx.sys, job: record, app, space: space ?? "", secret, write: log.write });
    return finish(result ?? "ok", null);
  } catch (error) {
    failure = messageOf(error);
    // Unit yang dihentikan mengirim SIGTERM ke seluruh unit, jadi perintah anak bisa gagal lebih dulu. Beri Node kesempatan
    // memproses sinyalnya (terjadi di antara dua putaran), supaya yang dicatat adalah penyebab sebenarnya.
    await turn();
    await turn();
    return finish("failed", failure);
  } finally {
    attempt(cleanUp);
    process.off("SIGTERM", onTerminate);
  }
}

/** The uploaded file of an import. @param {JobContext} ctx @param {JobRecord["type"]} type @param {JobRecord["args"]} args */
function dropUploadOf(ctx, type, args) {
  if (type === "db-import" && args.upload !== undefined) attempt(() => dropUpload(ctx, args.upload));
}

/**
 * When the unit of a job with databases has ended, however that happened (ExecStopPost): without this a whole database that
 * is not encrypted would stay in its work folder. After one that changes a database, apps could also be divided over the
 * old and the new one until the night, and a half filled one would stay on the disk. Nothing is left to do after a job that
 * ended by itself.
 * @param {JobContext} ctx
 * @param {string} id
 */
export async function afterJob(ctx, id) {
  const { type, space, args } = requireJob(ctx, id);
  dropUploadOf(ctx, type, args);
  const work = path.join(ctx.paths.backupTmp, `job-${id}`);
  if (fs.existsSync(work)) removeWork(ctx.sys, work);
  if (!KINDS[type].changesDatabase || space === null) return;
  // Units cannot be started any more; the nightly run does it.
  if (ctx.sys.run("systemctl", ["is-system-running"]).stdout.trim() === "stopping") return;
  restorePackets(ctx);
  const own = inSpace(ctx, space);
  await pruneInterrupted(own);
  await finishSwitches(own);
}
