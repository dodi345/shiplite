// @ts-check
// Backup off-site ke R2: per app, file yang ditulis di deploy.json "backup" (SQLite disnapshot
// dengan API backup SQLite sebagai user app) + .env, dikemas tar.gz, dienkripsi ke kunci publik
// (lib/backup-crypto.js), diunggah, lalu backup lama dibuang sesuai retensi (lib/retention.js).
// Restore dan verify butuh kunci privat yang hanya dipegang pemilik, atau kunci satu file yang diturunkan darinya.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";
import { asAppUser, CHILD_ENV, MAX_NAMED, operations } from "./app-files.js";
import { checkFileKey, decryptFile, decryptFileWithKey, encryptStream, MAX_CONTENT_BYTES, parsePrivateKey, parsePublic } from "./backup-crypto.js";
import { readDatabases } from "./databases.js";
import { LockBusyError, withLock } from "./lock.js";
import { isService, NAME_RE } from "./manifest.js";
import { appPaths, makeSharedParents, readActiveManifest, readState } from "./registry.js";
import { DEFAULT_RETENTION, backupTime, planRetention } from "./retention.js";
import { createS3 } from "./s3.js";
import { appsHere, connectionSpace, inFrozenSpace, inSpaceOf, knownFrozen, MAIN_SPACE, STOPPED_BY_FREEZE } from "./spaces.js";
import { must } from "./system.js";
import { startWorkers, stopWorkers } from "./workers.js";

/** @typedef {import("./system.js").System} System */
/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./s3.js").S3Client} S3Client */

export class BackupError extends Error {}

const MB = 1024 * 1024;
/** Disk space that stays free for the apps while a large backup is made. */
export const RESERVE_BYTES = 200 * MB;
/** For looking through the shared folders of one app. */
const SURVEY_MS = 60_000;
/** Databases found in folders that get a snapshot, and the time for all of them: each takes a process of its own. */
const MAX_DATABASES = 100;
const DATABASES_MS = 5 * 60_000;
/** Umur sisa folder kerja sebelum dibuang: backup-verify tidak memegang kunci, foldernya tidak boleh ikut hilang. */
const LEFTOVER_MS = 24 * 3_600_000;
/** Id of a database, as db-admin.js makes them. */
export const DATABASE_ID_RE = /^d[a-z0-9]{8}$/;
/** A database is one file with, next to it, those of SQLite itself. */
const DATABASE_FILES = ["", "-wal", "-shm", "-journal"];
const SNAPSHOT_SCRIPT = fileURLToPath(new URL("./sqlite-snapshot.js", import.meta.url));

/**
 * @typedef {object} BackupConfig
 * @property {string} endpoint
 * @property {string} bucket
 * @property {string} accessKeyId
 * @property {string} secretAccessKey
 * @property {string} region
 * @property {string} publicKey
 * @property {boolean} includeEnv
 * @property {import("./retention.js").RetentionPolicy} retention
 */

/**
 * @typedef {object} AppBackupResult
 * @property {string} at waktu ISO
 * @property {boolean} ok
 * @property {string | null} key
 * @property {number | null} bytes
 * @property {string[]} warnings
 * @property {string | null} error
 * @property {string | null} lastSuccessAt
 */

/** @typedef {AppBackupResult} DatabaseBackupResult key: databases/<id>/… */
/** Removed from this server, with a backup in the storage. @typedef {{ id: string, name: string, engine: import("./databases.js").Connection["engine"], removedAt: string }} RemovedDatabase */
/**
 * @typedef {object} BackupState
 * @property {{ at: string, ok: boolean, missed?: true } | null} lastRun missed: the night that did not get the backup lock
 * @property {string} [firstAt] when this space was the first of the night (backupAllSpaces); absent with one space
 * @property {Record<string, AppBackupResult>} apps
 * @property {Record<string, DatabaseBackupResult>} [databases] by id; absent = none was ever backed up. Versions before
 *   0.7 read this file too, and drop these fields when they write it
 * @property {RemovedDatabase[]} [removedDatabases]
 * @property {Record<string, string>} [attempts] when the backup of an app ("apps/<name>") or a database ("databases/<id>")
 *   began that has no result yet: it is going on, or was cut off. Only for the order of the next run (inTurn); not a result
 */

/**
 * What a backup has of the folder shared/ of an app. Not stored: for who is about to delete that folder.
 * @typedef {object} Captured
 * @property {string[]} files relative to shared/; of a folder everything in it, of a database also its side files
 * @property {boolean} env
 * @property {boolean} whole false = something in those folders was left out
 */

/**
 * @typedef {object} BackupContext
 * @property {PlatformPaths} paths
 * @property {System} sys
 * @property {(config: BackupConfig, deps?: Parameters<typeof createS3>[1]) => S3Client} [s3]
 * @property {(source: string, target: string, user: string, timeoutMs?: number) => SnapshotResult} [snapshot]
 */

/** @typedef {{ ok: boolean, integrity?: string, bytes?: number, error?: string }} SnapshotResult */

// ---- Config dan state ---------------------------------------------------------------------

/**
 * @param {PlatformPaths} paths
 * @returns {BackupConfig | null}
 */
export function readBackupConfig(paths) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(paths.backupConfig, "utf8"));
  } catch {
    return null;
  }
  for (const key of ["endpoint", "bucket", "accessKeyId", "secretAccessKey", "publicKey"]) {
    if (typeof raw?.[key] !== "string" || raw[key] === "") throw new BackupError(`config backup rusak: ${key} kosong`);
  }
  return {
    endpoint: raw.endpoint,
    bucket: raw.bucket,
    accessKeyId: raw.accessKeyId,
    secretAccessKey: raw.secretAccessKey,
    region: typeof raw.region === "string" ? raw.region : "auto",
    publicKey: raw.publicKey,
    includeEnv: raw.includeEnv !== false,
    retention: { ...DEFAULT_RETENTION, ...(raw.retention ?? {}) },
  };
}

/** @param {string} file @param {unknown} value */
function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

/**
 * @param {PlatformPaths} paths
 * @param {BackupConfig} config
 */
export function writeBackupConfig(paths, config) {
  writePrivate(paths.backupConfig, config);
}

/**
 * Pengaturan yang bukan kredensial. Region hanya berlaku untuk endpoint-nya.
 * @typedef {Pick<BackupConfig, "publicKey" | "includeEnv" | "retention" | "endpoint" | "region">} KeptSettings
 */

/**
 * Pengaturan dari backup.json (juga yang sebagian rusak) atau dari backup-kept.json, asalkan kunci publiknya sah.
 * @param {string} file
 * @returns {KeptSettings | null} null = tidak ada, bukan JSON, atau tanpa kunci publik yang sah
 */
export function readSettings(file) {
  try {
    const { publicKey, includeEnv, retention, endpoint, region } = JSON.parse(fs.readFileSync(file, "utf8"));
    parsePublic(publicKey);
    return {
      publicKey,
      includeEnv: includeEnv !== false,
      retention: { ...DEFAULT_RETENTION, ...retention },
      endpoint: typeof endpoint === "string" ? endpoint : "",
      region: typeof region === "string" ? region : "auto",
    };
  } catch {
    return null;
  }
}

/** Disimpan saat penyimpanan diputuskan. @param {PlatformPaths} paths @param {KeptSettings} settings */
export function writeKeptSettings(paths, { publicKey, includeEnv, retention, endpoint, region }) {
  writePrivate(paths.backupKept, { publicKey, includeEnv, retention, endpoint, region });
}

/**
 * Client for the storage of the space whose connections ctx.paths has. Two spaces can be given the same bucket, and a
 * name can go from one space to another after a purge or a move. Their objects would then be in the same apps/<name>/,
 * where the retention of the one deletes the backups of the other. So every space but main has its own folder in the
 * bucket, spaces/<id>/. Ids are never reused. Callers do not see that folder: keys are apps/<name>/… everywhere.
 * @param {BackupContext} ctx
 * @param {BackupConfig} config
 * @param {{ timeoutMs?: number }} [deps]
 * @returns {S3Client}
 */
export function storageClient(ctx, config, deps) {
  const all = { sleep: (/** @type {number} */ ms) => ctx.sys.sleep(ms), ...deps };
  const s3 = ctx.s3?.(config, all) ?? createS3(config, all);
  const space = connectionSpace(ctx.paths);
  if (space === MAIN_SPACE) return s3;
  const folder = `spaces/${space}/`;
  return {
    uploadStream: (key, source) => s3.uploadStream(folder + key, source),
    downloadTo: (key, file) => s3.downloadTo(folder + key, file),
    abortUploads: (prefix, olderThanMs, isOurs = () => true) => s3.abortUploads(folder + prefix, olderThanMs, (key) => isOurs(key.slice(folder.length))),
    putObject: (key, body, type) => s3.putObject(folder + key, body, type),
    getObject: (key) => s3.getObject(folder + key),
    getRange: (key, start, end) => s3.getRange(folder + key, start, end),
    deleteObject: (key) => s3.deleteObject(folder + key),
    createBucket: () => s3.createBucket(),
    listObjects: async (prefix) => (await s3.listObjects(folder + prefix)).filter((o) => o.key.startsWith(folder)).map((o) => ({ ...o, key: o.key.slice(folder.length) })),
  };
}

/** Perintah mengatur cadangan; setelah diputuskan, dengan kunci yang sama. @param {PlatformPaths} paths */
export function setupCommand(paths) {
  if (connectionSpace(paths) !== MAIN_SPACE) return "hubungkan penyimpanan cadangan untuk ruang ini di panel";
  return `sudo shiplite backup-setup${readSettings(paths.backupKept) === null ? "" : " --keep-key"}`;
}

/**
 * @param {PlatformPaths} paths
 * @returns {BackupState}
 */
export function readBackupState(paths) {
  const missed = missedRun(paths);
  try {
    const raw = JSON.parse(fs.readFileSync(paths.backupState, "utf8"));
    return {
      lastRun: missed !== null && !(Date.parse(raw.lastRun?.at) >= Date.parse(missed.at)) ? missed : (raw.lastRun ?? null),
      ...(typeof raw.firstAt === "string" ? { firstAt: raw.firstAt } : {}),
      apps: raw.apps ?? {},
      ...(raw.databases ? { databases: raw.databases } : {}),
      ...(Array.isArray(raw.removedDatabases) ? { removedDatabases: raw.removedDatabases } : {}),
      ...(raw.attempts ? { attempts: raw.attempts } : {}),
    };
  } catch {
    return { lastRun: missed, apps: {} };
  }
}

/**
 * The state for who is going to write it, and so holds the backup lock. One that cannot be read is kept beside it: it may
 * be the only list of the databases that were removed.
 * @param {BackupContext} ctx
 * @returns {BackupState}
 */
export function openBackupState({ paths, sys }) {
  const file = paths.backupState;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("bukan objek");
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
      const aside = `${file}.rusak-${sys.now().toISOString().replaceAll(":", "-")}`;
      fs.chmodSync(file, 0o600);
      fs.renameSync(file, aside);
      sys.log(`! Catatan cadangan rusak, jadi disimpan sebagai ${path.basename(aside)} dan dimulai lagi. Cadangan di penyimpanan tetap ada, tetapi daftar database yang sudah dihapus kini hanya ada di berkas itu.`);
    }
  }
  return readBackupState(paths);
}

/** Not in the state itself: that belongs to who holds the backup lock, and a missed night is one without it. @param {PlatformPaths} paths */
const missedFile = (paths) => `${paths.backupState}.missed`;

/** @param {PlatformPaths} paths @returns {BackupState["lastRun"]} */
function missedRun(paths) {
  try {
    const at = fs.readFileSync(missedFile(paths), "utf8").trim();
    return Number.isNaN(Date.parse(at)) ? null : { at, ok: false, missed: true };
  } catch {
    return null;
  }
}

/** This space had its turn at night, but another backup or a restore held the lock all the time. @param {BackupContext} ctx */
export function noteMissed({ paths, sys }) {
  fs.mkdirSync(path.dirname(paths.backupState), { recursive: true, mode: 0o700 });
  fs.writeFileSync(missedFile(paths), `${sys.now().toISOString()}\n`, { mode: 0o600 });
}

/**
 * Only for who holds the backup lock: a run writes what it read at its start.
 * @param {PlatformPaths} paths
 * @param {BackupState} state
 */
export function writeBackupState(paths, state) {
  fs.mkdirSync(path.dirname(paths.backupState), { recursive: true, mode: 0o700 });
  const tmp = `${paths.backupState}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, paths.backupState);
}

/** Endpoint dari URL lengkap atau account ID saja. */
export function normalizeEndpoint(/** @type {string} */ input) {
  const value = input.trim().replace(/\/+$/, "");
  if (/^[0-9a-f]{32}$/i.test(value)) return `https://${value.toLowerCase()}.r2.cloudflarestorage.com`;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new BackupError("endpoint harus URL https://<account-id>.r2.cloudflarestorage.com atau account ID");
  }
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search) {
    throw new BackupError("endpoint: https://<account-id>.r2.cloudflarestorage.com (tanpa nama bucket/path)");
  }
  return url.origin;
}

// ---- Apa yang di-backup -------------------------------------------------------------------

/**
 * File (deploy.json "backup") dan .env satu app. null = tidak ada yang perlu di-backup.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {{ includeEnv: boolean }} config
 */
export function backupPlan(paths, name, config) {
  const manifest = readActiveManifest(paths, name);
  const [files, shared] = isService(manifest) ? [manifest.backup, manifest.shared] : [[], []];
  const env = config.includeEnv && isService(manifest) && fs.existsSync(appPaths(paths, name).env);
  if (files.length === 0 && !env) return null;
  return { files, shared, env };
}

/** @param {Date} date */
export const objectName = (date) => `${date.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-")}.tar.gz.spb`;

/** apps/<app>/2026-11-25T20-00-03Z.tar.gz.spb, in the folder of the space (storageClient) */
export function objectKey(/** @type {string} */ app, /** @type {Date} */ date) {
  return `apps/${app}/${objectName(date)}`;
}

/**
 * Kunci objek lengkap satu backup milik app ini, tepat seperti buatan objectKey.
 * @param {string} app
 * @param {unknown} key
 */
export function isBackupKey(app, key) {
  if (typeof key !== "string" || !NAME_RE.test(app)) return false;
  return key === `apps/${app}/${path.posix.basename(key)}` && backupTime(key) !== null;
}

/** @param {string} file */
function sha256File(file) {
  const hash = crypto.createHash("sha256");
  const part = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(file, "r");
  try {
    // Sepotong-sepotong: berkas app bisa lebih besar dari memori server.
    for (let size = fs.readSync(fd, part); size > 0; size = fs.readSync(fd, part)) hash.update(part.subarray(0, size));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

/**
 * Snapshot SQLite di proses terpisah, sebagai user app kalau dijalankan root.
 * @param {import("./app-files.js").AppUser} user its view must include the folder of the target
 * @returns {NonNullable<BackupContext["snapshot"]>}
 */
function realSnapshot(user) {
  return (source, target, _user, timeoutMs) => {
    const result = user.run(process.execPath, ["--disable-warning=ExperimentalWarning", SNAPSHOT_SCRIPT, source, target], { timeoutMs });
    if (result.isLate) return { ok: false, error: "tidak selesai dalam batas waktu" };
    try {
      return JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
    } catch {
      return { ok: false, error: (result.stderr || "snapshot gagal").slice(-300) };
    }
  };
}

/**
 * Why a declared path is not read or written: a folder above it is a symlink. The view in app-files.js is what protects
 * other apps; this only says it in words.
 * @param {string} rel normalized
 * @param {unknown} depth from linkAbove in a process of the app, so nothing but a number is taken from it
 * @returns {string | null}
 */
const symlinkAbove = (rel, depth) =>
  Number(depth) > 0 ? `${rel}: ${rel.split("/").slice(0, Number(depth)).join("/")} adalah symlink; ganti dengan folder biasa, atau sebutkan folder aslinya di "backup" (deploy.json)` : null;

/** @param {unknown} error */
const reasonOf = (error) => (error instanceof Error ? error.message : String(error));

/**
 * Folder yang tidak bisa ditukar user lain: folder sungguhan (bukan symlink) milik root atau proses ini, dan tidak bisa
 * ditulis semua user kecuali sticky seperti /var/tmp.
 * @param {string} dir
 */
function isTrustedDir(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || (stat.uid !== 0 && stat.uid !== process.getuid?.())) return false;
  return (stat.mode & 0o002) === 0 || (stat.mode & 0o1000) !== 0;
}

/**
 * Pastikan folder kerja dan semua induknya bisa dipercaya; yang belum ada dibuat. /var/tmp bisa ditulis semua user, jadi
 * user lokal mana pun bisa membuat folder atau symlink dengan nama ini lebih dulu.
 * @param {string} dir
 */
function ensureTrustedDir(dir) {
  const parent = path.dirname(dir);
  if (parent !== dir) ensureTrustedDir(parent);
  if (fs.lstatSync(dir, { throwIfNoEntry: false }) === undefined) {
    try {
      // 711: user app bisa lewat ke folder snapshot miliknya, tapi tidak bisa melihat isi folder.
      fs.mkdirSync(dir, { mode: 0o711 });
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EEXIST") throw error;
    }
  }
  if (!isTrustedDir(dir)) {
    throw new BackupError(
      `folder kerja pencadangan tidak aman: ${dir} harus folder biasa milik root yang tidak dapat ditulis pengguna lain. Periksa siapa yang membuatnya, perbaiki, lalu coba lagi`,
    );
  }
}

/**
 * @param {PlatformPaths} paths
 * @param {string} prefix
 */
export function workDir(paths, prefix) {
  ensureTrustedDir(paths.backupTmp);
  fs.chmodSync(paths.backupTmp, 0o711);
  const dir = fs.mkdtempSync(path.join(paths.backupTmp, `${prefix}-`));
  fs.chmodSync(dir, 0o711);
  return dir;
}

/** Nama buatan workDir: <app>-XXXXXX atau restore-<app>-XXXXXX. @param {string} name */
const isWorkDir = (name) => NAME_RE.test(/^(?:restore-)?(.+)-[A-Za-z0-9]{6}$/.exec(name)?.[1] ?? "");

/**
 * Hapus satu folder kerja. Di dalamnya ada folder snapshot milik user app, jadi memakai rm dari coreutils: ia turun
 * lewat openat(O_NOFOLLOW), folder yang ditukar symlink di tengah jalan tidak diikuti. Kegagalan hanya dicatat.
 * @param {System} sys
 * @param {...string} dirs
 */
export function removeWork(sys, ...dirs) {
  const result = spawnSync("rm", ["-rf", "--", ...dirs], { encoding: "utf8", cwd: "/", env: CHILD_ENV });
  if (result.status === 0) return;
  sys.log(`! folder ${dirs[0]} tidak dapat dihapus (${(result.stderr || result.error?.message || "rm gagal").trim().split("\n")[0]}); hapus secara manual`);
}

/** The folder of a dump, as dumpToStorage makes it, and that of a job (lib/jobs.js). */
const DUMP_DIR_RE = /^d[a-z0-9]{8}-[A-Za-z0-9]{6}$/;
const JOB_DIR_RE = /^job-\d{14}-[0-9a-f]{6}$/;

/**
 * Dumps are only made by who holds the backup lock, so for who just took it every folder with one is left by a process that
 * was killed: a whole database that is not encrypted. Also in the folders of jobs, which are inside the shared one.
 * @param {BackupContext} ctx
 */
function removeDumps(ctx) {
  const { backupTmp } = ctx.paths;
  const shared = JOB_DIR_RE.test(path.basename(backupTmp)) ? path.dirname(backupTmp) : backupTmp;
  if (!isTrustedDir(shared)) return;
  const jobs = fs.readdirSync(shared).filter((name) => JOB_DIR_RE.test(name)).map((name) => path.join(shared, name));
  for (const dir of [shared, ...jobs.filter(isTrustedDir)]) {
    for (const name of fs.readdirSync(dir).filter((entry) => DUMP_DIR_RE.test(entry))) removeWork(ctx.sys, path.join(dir, name));
  }
}

/**
 * When the nightly unit has ended (ExecStopPost): taking the lock removes what a killed run left. Who has it does that too.
 * @param {BackupContext} ctx
 */
export async function afterBackup(ctx) {
  try {
    await withBackupLock(ctx, "backup", 0, async () => {});
  } catch (error) {
    if (!(error instanceof LockBusyError)) throw error;
  }
}

/**
 * Buang folder kerja yang tertinggal dari proses yang mati di tengah jalan: isinya data app yang tidak terenkripsi.
 * Symlink tidak pernah diikuti.
 * @param {BackupContext} ctx
 */
function removeLeftovers(ctx) {
  removeDumps(ctx);
  const { backupTmp } = ctx.paths;
  if (!isTrustedDir(backupTmp)) return;
  const now = ctx.sys.now().getTime();
  for (const name of fs.readdirSync(backupTmp).filter(isWorkDir)) {
    const dir = path.join(backupTmp, name);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat?.isDirectory() && now - stat.mtimeMs > LEFTOVER_MS) removeWork(ctx.sys, dir);
  }
}

/** Folder milik root yang hanya bisa ditulis root: isinya langsung (bukan isi subfolder) tidak bisa ditukar app. @param {string} dir */
export const isRootOnly = (dir) => isTrustedDir(dir) && (fs.lstatSync(dir).mode & 0o022) === 0;

// ---- Arsip tar --------------------------------------------------------------------------------
// Isi arsip tidak dipercaya, baik dari penyimpanan (siapa pun yang tahu kunci publik bisa membuatnya) maupun dari user
// app. Selalu dibuka di folder baru yang hanya bisa dimasuki root, lalu diperiksa; sesudah itu tidak ada yang bisa
// mengubahnya, jadi hasil pemeriksaan tetap berlaku.

/**
 * Buka arsip ke `dir` (kosong, 700). Hanya berkas biasa, folder, dan symlink yang diterima. GNU tar sendiri membuang "/"
 * di depan, menolak "..", dan menunda symlink ke luar sampai akhir; --keep-old-files menutup nama ganda.
 * @param {System} sys
 * @param {string} archive
 * @param {string} dir
 * @param {"z" | ""} compression
 */
function unpack(sys, archive, dir, compression) {
  const listing = `${archive}.isi`;
  const fd = fs.openSync(listing, "wx", 0o600);
  let listed;
  try {
    listed = spawnSync("tar", ["--quoting-style=escape", "--numeric-owner", `-tv${compression}f`, archive], { stdio: ["ignore", fd, "pipe"], cwd: "/", env: CHILD_ENV });
  } finally {
    fs.closeSync(fd);
  }
  if (listed.status !== 0) throw new BackupError(`arsip tidak dapat dibaca: ${String(listed.stderr ?? listed.error?.message).trim().slice(0, 300)}`);
  // Satu baris per isi (nama di-escape); huruf pertamanya jenis: "-" berkas, "d" folder, "l" symlink.
  const other = /^[^\-dl\n].*$/m.exec(fs.readFileSync(listing, "latin1"));
  fs.rmSync(listing);
  if (other !== null) throw new BackupError(`arsip berisi jenis berkas yang tidak diizinkan (FIFO, hard link, atau perangkat): ${other[0].slice(0, 200)}`);
  must(sys.run, "tar", [`-xp${compression}f`, archive, "-C", dir, "--no-same-owner", "--keep-old-files"]);
  // Arsip bisa memuat "./" dengan mode sendiri. Kalau foldernya sempat terbuka, isinya tidak bisa dipercaya lagi.
  if ((fs.lstatSync(dir).mode & 0o077) !== 0) throw new BackupError("arsip mengubah izin folder kerja");
}

/** Path sebagai latin1, supaya nama berkas yang bukan UTF-8 tidak rusak. @param {string} file */
const raw = (file) => Buffer.from(file, "latin1");

/**
 * Periksa isi folder yang sudah dibuka: bit setuid/setgid berkas dibuang, jenis lain ditolak.
 * @param {string} folder
 * @param {string} [rel] path folder ini di bawah shared/
 * @returns {string[]} symlink (path latin1) yang tujuannya di luar folder ini
 */
function inspectTree(folder, rel = "") {
  const root = Buffer.from(folder).toString("latin1");
  /** @type {string[]} */
  const bad = [];
  /** @type {string[][]} */
  const queue = [[]];
  for (let parts = queue.pop(); parts !== undefined; parts = queue.pop()) {
    for (const entry of fs.readdirSync(raw([root, ...parts].join("/")), { encoding: "latin1", withFileTypes: true })) {
      const inside = [...parts, entry.name];
      const file = [root, ...inside].join("/");
      if (entry.isDirectory()) queue.push(inside);
      else if (entry.isSymbolicLink()) {
        if (leaves(root, rel.split("/"), parts, file)) bad.push(file);
      } else if (entry.isFile()) {
        const { mode } = fs.lstatSync(raw(file));
        if ((mode & 0o6000) !== 0) fs.chmodSync(raw(file), mode & 0o1777);
      } else throw new BackupError("arsip berisi jenis berkas yang tidak diizinkan");
    }
  }
  return bad;
}

/**
 * Ikuti symlink seperti kernel: symlink di tengah jalan ikut dibuka, ".." dihitung dari folder sebenarnya. Hanya
 * komponen yang ada dan berupa folder yang dilewati; yang tidak bisa diputuskan dianggap keluar. Boleh naik ke atas root
 * asal kembali lewat nama yang sama (../files/x di dalam files/): folder-folder itu sudah diperiksa folder sungguhan.
 * @param {string} root
 * @param {string[]} names nama root dan folder di atasnya sampai shared/
 * @param {string[]} parent folder tempat symlink-nya, di bawah root
 * @param {string} link
 */
function leaves(root, names, parent, link) {
  const at = [...parent];
  const todo = fs.readlinkSync(raw(link), { encoding: "latin1" }).split("/");
  // Mutlak: komponen pertamanya kosong.
  if (todo[0] === "") return true;
  let above = 0;
  for (let hops = 1; todo.length > 0; ) {
    const part = /** @type {string} */ (todo.shift());
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (at.pop() === undefined) above += 1;
      if (above > names.length) return true;
      continue;
    }
    if (above > 0) {
      if (part !== names[names.length - above]) return true;
      above -= 1;
      continue;
    }
    const file = [root, ...at, part].join("/");
    let stat;
    try {
      stat = fs.lstatSync(raw(file), { throwIfNoEntry: false });
    } catch {
      return true; // mis. nama terlalu panjang
    }
    // Belum ada: bisa muncul nanti sebagai apa saja, jadi ".." sesudahnya tidak bisa dihitung.
    if (stat === undefined) return todo.includes("..");
    if (stat.isDirectory()) {
      at.push(part);
      continue;
    }
    if (!stat.isSymbolicLink()) return todo.length > 0;
    const next = fs.readlinkSync(raw(file), { encoding: "latin1" }).split("/");
    hops += 1;
    if (hops > 40 || next[0] === "") return true;
    todo.unshift(...next);
  }
  return above > 0;
}

/**
 * Jenis `rel` di bawah `base`, dengan syarat semua folder di atasnya folder sungguhan. null = tidak ada.
 * @param {string} base
 * @param {string} rel
 * @returns {"file" | "folder" | "other" | null}
 */
function kindBelow(base, rel) {
  const parts = rel.split("/");
  /** @type {"file" | "folder" | "other" | null} */
  let kind = "folder";
  for (let i = 0; i <= parts.length; i += 1) {
    if (kind !== "folder") return "other";
    const stat = fs.lstatSync(path.join(base, ...parts.slice(0, i)), { throwIfNoEntry: false });
    if (stat === undefined) return null;
    kind = stat.isDirectory() ? "folder" : stat.isFile() ? "file" : "other";
  }
  return kind;
}

/**
 * For a tar of parts of the app, to stdout.
 * @param {string} base
 * @param {string[]} rels
 * @param {string[]} without files that are left out; nothing in their names is a pattern
 */
const tarArguments = (base, rels, without) => ["--hard-dereference", "--ignore-failed-read", "--anchored", "--no-wildcards", ...without.map((file) => `--exclude=./${file}`), "-cf", "-", "-C", base, "--", ...rels.map((rel) => `./${rel}`)];

/**
 * Salinan milik root dari satu berkas/folder app. tar membacanya dengan hak user app (yang tidak bisa dibaca app tidak
 * ikut), dan hasilnya dibuka lagi seperti arsip asing.
 * @param {System} sys
 * @param {import("./app-files.js").AppUser} user
 * @param {string} work
 * @param {string} base
 * @param {string} rel sudah dinormalkan
 * @param {string[]} [without] files in it that are not copied
 */
function fetchCopy(sys, user, work, base, rel, without = []) {
  const dir = fs.mkdtempSync(path.join(work, "salin-"));
  const stream = `${dir}.keluaran`;
  const fd = fs.openSync(stream, "wx", 0o600);
  let result;
  try {
    // --hard-dereference: hard link antarberkas app disimpan sebagai berkas biasa.
    result = user.run("tar", tarArguments(base, [rel], without), { stdout: fd });
  } finally {
    fs.closeSync(fd);
  }
  // 1 = ada berkas yang berubah selama dibaca; wajar karena app sedang jalan.
  if (result.status !== 0 && result.status !== 1) throw new BackupError(`tidak dapat disalin: ${result.stderr.slice(-300)}`);
  // Disalin dulu: proses user app bisa saja masih memegang `stream` untuk ditulis di antara daftar isi dan pembukaan.
  const archive = `${dir}.tar`;
  fs.copyFileSync(stream, archive);
  fs.rmSync(stream);
  unpack(sys, archive, dir, "");
  fs.rmSync(archive);
  inspectTree(dir);
  return { file: path.join(dir, rel), kind: kindBelow(dir, rel), unreadable: result.stderr.match(/: Warning: Cannot /g)?.length ?? 0 };
}

/**
 * Pindahkan salinan ke tempatnya di `stage`, menggantikan yang sudah ada di situ. Isi stage/ berasal dari app dan bisa
 * memuat symlink, jadi setiap folder di atas tujuan diperiksa tanpa mengikutinya. Hasil pemeriksaan tetap berlaku sampai
 * rename: stage/ dan folder salinannya 700 milik root sejak dibuat, dan tidak ada proses app yang pernah memegangnya
 * (tar milik app hanya menerima berkas keluaran), jadi hanya proses ini yang bisa mengubahnya.
 * @param {string} stage
 * @param {{ rel: string, inside: string, file: string, sqlite: boolean }} copy
 */
function place(stage, { rel, inside, file, sqlite }) {
  const parts = inside.split("/");
  let dir = stage;
  for (const [i, part] of parts.slice(0, -1).entries()) {
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat === undefined) fs.mkdirSync(dir);
    else if (!stat.isDirectory()) throw new BackupError(`${rel}: ${parts.slice(0, i + 1).join("/")} bukan folder biasa, atau berubah selama dicadangkan`);
  }
  const target = path.join(dir, /** @type {string} */ (parts.at(-1)));
  // -wal/-journal dari salinan foldernya bukan pasangan snapshot ini. rm tidak mengikuti symlink.
  for (const suffix of sqlite ? DATABASE_FILES : [""]) fs.rmSync(target + suffix, { recursive: true, force: true });
  fs.renameSync(file, target);
}

// ---- Backup -------------------------------------------------------------------------------

/** @param {string} inside @param {string} folder */
const isWithin = (inside, folder) => `${inside}/`.startsWith(`${folder}/`);

/** A name or an error that comes from the app, for one line in a log or a page. @param {string} text */
const oneLine = (text) => text.replace(/\s+/g, " ").replace(/\p{C}/gu, "?").slice(0, 200);

/** @param {string[]} names @param {number} more */
const listed = (names, more) => [...names.map(oneLine), ...(more > 0 ? [`dan ${more} lainnya`] : [])].join(", ");

/** @param {number} bytes */
export const size = (bytes) => (bytes >= 1024 * MB ? `${(bytes / 1024 / MB).toFixed(1).replace(".", ",")} GB` : `${Math.ceil(bytes / MB)} MB`);

/**
 * What is about to be copied, looked at with the rights of the app. Its answer can be anything, and only decides about
 * the backup of the app itself.
 * @param {import("./app-files.js").AppUser} user
 * @param {string} base
 * @param {string[]} files normalized
 * @param {string[]} folders
 */
function survey(user, base, files, folders) {
  const parts = files.filter((file, i) => files.indexOf(file) === i && !files.some((other) => other !== file && isWithin(file, other)));
  const number = (/** @type {unknown} */ value) => (typeof value === "number" && value >= 0 ? value : 0);
  const names = (/** @type {unknown} */ value) => (Array.isArray(value) ? value.filter((name) => typeof name === "string" && path.posix.normalize(name) === name) : []);
  /** @type {Partial<import("./app-files.js").Survey> | null} */
  let answer = null;
  /** @type {string[]} */
  const warnings = [];
  try {
    answer = user.call("survey", { base, parts, folders, maxDatabases: MAX_DATABASES, ms: SURVEY_MS });
    if (answer?.stopped === true) warnings.push(`pemeriksaan isi folder data dihentikan sesudah ${SURVEY_MS / 1000} detik, sehingga basis data SQLite di dalamnya mungkin disalin sebagai berkas biasa`);
  } catch (error) {
    warnings.push(`isi folder data tidak dapat diperiksa: ${oneLine(reasonOf(error))}`);
  }
  const beside = names(answer?.beside).slice(0, MAX_NAMED);
  if (beside.length > 0) warnings.push(`${listed(beside, number(answer?.moreBeside))}: basis data tidak ikut dicadangkan; tambahkan ke "backup" di deploy.json`);
  return {
    parts: parts.map((part, i) => ({ path: part, bytes: number(answer?.bytes?.[i]) })),
    largestDatabase: number(answer?.largestDatabase),
    databases: names(answer?.databases).filter((name) => !files.includes(name) && parts.some((part) => isWithin(name, part))).slice(0, MAX_DATABASES),
    moreDatabases: number(answer?.moreDatabases),
    isComplete: answer !== null && answer.stopped !== true,
    warnings,
  };
}

/** @param {{ path: string, bytes: number }[]} parts */
const largestOf = (parts) => {
  const [{ path: name, bytes } = { path: "?", bytes: 0 }] = parts.toSorted((a, b) => b.bytes - a.bytes);
  return `Bagian terbesar: ${name} (${size(bytes)})`;
};

/**
 * Before anything is copied: a backup that cannot succeed must not fill the disk of the server first, every night.
 * @param {string} dir where the copies go
 * @param {import("./app-files.js").AppUser} user
 * @param {string} base
 * @param {ReturnType<typeof survey>} found
 */
function requireRoom(dir, user, base, { parts, largestDatabase, databases, isComplete }) {
  const { bavail, bsize } = fs.statfsSync(dir);
  const free = bavail * bsize;
  let total = parts.reduce((sum, { bytes }) => sum + bytes, 0);
  if (!isComplete && parts.length > 0) {
    // The survey did not see everything. What tar would copy tells, and counting ends where it does not fit anyway.
    const logs = databases.flatMap((name) => DATABASE_FILES.slice(1).map((suffix) => name + suffix));
    const script = 'most=$1; shift; tar "$@" 2>/dev/null | head -c "$most" | wc -c';
    const counted = user.run("/bin/sh", ["-c", script, "sh", String(Math.max(1, free)), ...tarArguments(base, parts.map((part) => part.path), logs)]);
    if (counted.status !== 0) throw new BackupError("ukuran isi folder data tidak dapat diketahui, sehingga tidak disalin");
    total = Math.max(total, Number(counted.stdout));
  }
  // Every part is there twice while it is unpacked, and a database three times. Then the archive, which is smaller. It is
  // encrypted while it is uploaded, so there is no third copy.
  const need = total + Math.max(total, 2 * largestDatabase);
  // A small backup also goes on when the disk is almost full: then it matters most.
  const wanted = need + Math.min(need, RESERVE_BYTES);
  if (wanted <= free) return;
  throw new BackupError(`ruang disk tidak cukup untuk membuat cadangan: perlu ${size(wanted)}, tersedia ${size(free)}. ${largestOf(parts)}. Kosongkan disk server, atau keluarkan bagian itu dari "backup" di deploy.json`);
}

/**
 * The archive, while it is uploaded. One that changes or ends early meanwhile must not become a backup.
 * @param {string} file
 * @returns {AsyncGenerator<Buffer, void, undefined>}
 */
async function* readArchive(file) {
  const handle = await fs.promises.open(file, "r");
  try {
    const before = await handle.stat();
    let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      bytes += chunk.length;
      yield chunk;
    }
    const after = await handle.stat();
    if (bytes !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new BackupError("arsip berubah selama diunggah");
  } finally {
    await handle.close();
  }
}

/**
 * Retensi, mulai dari yang tertua. Gagal menghapus (mis. bucket lock) hanya jadi catatan.
 * @param {S3Client} s3
 * @param {string} prefix the backups of one app or database
 * @param {string} key the new one
 * @param {Date} at
 * @param {import("./retention.js").RetentionPolicy} policy
 * @returns {Promise<string[]>} warnings
 */
export async function applyRetention(s3, prefix, key, at, policy) {
  const existing = (await s3.listObjects(prefix)).map((o) => o.key);
  if (!existing.includes(key)) existing.push(key);
  const { remove } = planRetention(existing, at.getTime(), policy);
  for (const old of [...remove].reverse()) {
    try {
      await s3.deleteObject(old);
    } catch (error) {
      return [`tidak bisa menghapus backup lama ${path.basename(old)}: ${reasonOf(error)}`];
    }
  }
  return [];
}

/**
 * Backup satu app ke R2. Tidak melempar error: hasilnya dikembalikan (dan dicatat ke state).
 * @param {BackupContext} ctx
 * @param {BackupConfig} config
 * @param {S3Client} s3
 * @param {string} name
 * @param {{ files: string[], shared: string[], env: boolean }} plan
 * @returns {Promise<Omit<AppBackupResult, "lastSuccessAt"> & { captured: Captured }>}
 */
async function backupApp(ctx, config, s3, name, plan) {
  const { paths, sys } = ctx;
  const app = appPaths(paths, name);
  const at = sys.now();
  /** @type {string[]} */
  const warnings = [];
  let whole = true;
  /** @type {string | null} */
  let work = null;
  try {
    work = workDir(paths, name);
    const copies = work;
    const stage = path.join(work, "stage");
    const snapDir = path.join(work, "snap");
    fs.mkdirSync(stage, { mode: 0o700 });
    fs.mkdirSync(path.join(stage, "files"), { mode: 0o700 });
    fs.mkdirSync(snapDir, { mode: 0o700 });
    if (process.getuid?.() === 0) must(sys.run, "chown", [`${app.user}:${app.user}`, snapDir]);
    const user = asAppUser(sys, { ...app, work });
    const snapshot = ctx.snapshot ?? realSnapshot(user);

    const found = survey(user, app.shared, plan.files.map((rel) => path.posix.normalize(rel)), plan.shared);
    warnings.push(...found.warnings);
    requireRoom(work, user, app.shared, found);

    /** @param {string} inside @param {string} file @param {number} [timeoutMs] */
    const databaseCopy = (inside, file, timeoutMs) => {
      const target = path.join(snapDir, file);
      try {
        const result = snapshot(path.join(app.shared, inside), target, app.user, timeoutMs);
        if (!result.ok) throw new BackupError(`snapshot SQLite gagal (${oneLine(result.error ?? result.integrity ?? "?")})`);
        const copy = fetchCopy(sys, user, copies, snapDir, file);
        if (copy.kind !== "file") throw new BackupError("tidak dapat dibaca atau berubah selama dicadangkan");
        return copy;
      } finally {
        // Also half of one: the plain copy that follows needs the room.
        removeWork(sys, ...DATABASE_FILES.map((suffix) => target + suffix));
      }
    };

    /** found: in a listed folder, not listed itself. @type {{ rel: string, inside: string, file: string, folder: boolean, sqlite: boolean, found: boolean }[]} */
    const captured = [];
    // Before the folders, which are then copied without them. A plain copy of a database that is written to meanwhile can
    // be half old and half new, and nobody would notice before it is needed.
    const end = performance.now() + DATABASES_MS;
    let failed = 0;
    let rest = found.moreDatabases;
    for (const [index, inside] of found.databases.entries()) {
      const timeoutMs = end - performance.now();
      if (timeoutMs <= 0) {
        rest += found.databases.length - index;
        break;
      }
      try {
        // It would be in the list of the manifest, where databasesIn does not accept it.
        if (/\p{Cc}/u.test(inside)) throw new BackupError("namanya memuat karakter kontrol");
        const { file } = databaseCopy(inside, `folder-${index}.db`, timeoutMs);
        captured.push({ rel: oneLine(inside), inside, file, folder: false, sqlite: true, found: true });
      } catch (error) {
        failed += 1;
        if (failed <= MAX_NAMED) warnings.push(`${oneLine(inside)}: ${reasonOf(error)}; disalin sebagai berkas biasa, sehingga isinya mungkin tidak utuh jika aplikasi sedang menulis`);
      }
    }
    if (failed > MAX_NAMED) warnings.push(`${failed - MAX_NAMED} basis data SQLite lain: snapshot SQLite gagal; disalin sebagai berkas biasa`);
    if (rest > 0) {
      warnings.push(`${rest} basis data SQLite lain disalin sebagai berkas biasa, karena batasnya ${MAX_DATABASES} basis data dan ${DATABASES_MS / 60_000} menit per aplikasi. Cantumkan yang penting di "backup" dengan jalurnya sendiri`);
    }
    const inFolder = (/** @type {string} */ folder) => captured.filter((copy) => copy.found && isWithin(copy.inside, folder)).flatMap((copy) => DATABASE_FILES.map((suffix) => copy.inside + suffix));

    plan.files.forEach((rel, index) => {
      const inside = path.posix.normalize(rel);
      let seen;
      try {
        seen = user.call("inspect", { file: path.join(app.shared, inside), base: app.shared });
      } catch (error) {
        throw new BackupError(`${rel}: ${reasonOf(error)}`);
      }
      const linked = symlinkAbove(inside, seen.linkAbove);
      if (linked !== null) throw new BackupError(linked);
      if (seen.kind === null) {
        warnings.push(`${rel}: tidak ada`);
        return;
      }
      if (seen.kind === "symlink") {
        warnings.push(`${rel}: symlink dilewati`);
        return;
      }
      if (seen.kind !== "file" && seen.kind !== "folder") throw new BackupError(`${rel}: bukan berkas atau folder biasa`);
      let copy;
      try {
        copy = seen.sqlite ? databaseCopy(inside, `${index}.db`) : fetchCopy(sys, user, copies, app.shared, inside, inFolder(inside));
      } catch (error) {
        throw new BackupError(`${rel}: ${reasonOf(error)}`);
      }
      if (copy.kind !== seen.kind) throw new BackupError(`${rel}: tidak dapat dibaca atau berubah selama dicadangkan`);
      if (copy.unreadable > 0) whole = false;
      if (copy.unreadable > 0) warnings.push(`${rel}: ${copy.unreadable} berkas atau folder tidak dapat dibaca user app, dilewati`);
      captured.push({ rel, inside, file: copy.file, folder: copy.kind === "folder", sqlite: seen.sqlite, found: false });
    });

    // Path boleh bersarang ("data" dan "data/app.db"): induknya dulu, lalu yang di dalam menggantikan bagiannya.
    const staged = path.join(stage, "files");
    const depth = (/** @type {{ inside: string }} */ copy) => copy.inside.split("/").length;
    // Snapshot sebelum yang lain, karena ia membuang -wal di sampingnya: -wal yang terdaftar sendiri dipasang sesudahnya.
    for (const copy of captured.toSorted((a, b) => depth(a) - depth(b) || Number(b.sqlite) - Number(a.sqlite))) {
      try {
        place(staged, copy);
      } catch (error) {
        if (!copy.found) throw error;
        // The app put something else in the place of its folder.
        copy.file = "";
        whole = false;
        warnings.push(`${reasonOf(error)}; basis data ini tidak ikut dicadangkan`);
      }
    }
    // Symlink dinilai sesudah semuanya terpasang, seperti yang nanti dilihat restore. Diulang sampai bersih, karena
    // menghapus satu symlink bisa mengubah tujuan yang lain.
    const folders = captured.filter((copy) => copy.folder);
    /** @type {Map<string, number>} */
    const skipped = new Map();
    for (let found = true; found; ) {
      found = false;
      for (const { rel, inside } of folders) {
        const outside = inspectTree(path.join(staged, inside), inside);
        // Tidak ikut, karena restore menolaknya.
        for (const link of outside) fs.unlinkSync(raw(link));
        if (outside.length === 0) continue;
        found = true;
        skipped.set(rel, (skipped.get(rel) ?? 0) + outside.length);
      }
    }
    if (skipped.size > 0) whole = false;
    for (const [rel, count] of skipped) warnings.push(`${rel}: ${count} symlink keluar folder dilewati`);
    const files = captured.filter((copy) => !copy.found).map(({ rel, inside, folder }) => {
      const target = path.join(staged, inside);
      if (folder) return { path: `${rel}/`, bytes: 0, sha256: "", sqlite: false };
      return { path: rel, bytes: fs.lstatSync(target).size, sha256: sha256File(target), sqlite: operations.inspect({ file: target }).sqlite };
    });

    if (plan.env) {
      // shared/ milik root dan tidak bisa ditulis app, jadi .env tidak bisa ditukar setelah diperiksa.
      if (!isRootOnly(app.dir) || !isRootOnly(app.shared) || !fs.lstatSync(app.env).isFile()) throw new BackupError(".env: bukan berkas biasa di folder milik root");
      fs.mkdirSync(path.join(stage, "env"), { mode: 0o700 });
      fs.copyFileSync(app.env, path.join(stage, "env", ".env"));
      fs.chmodSync(path.join(stage, "env", ".env"), 0o600);
    }
    const state = readState(app, name);
    // Apart from `files`, which 0.6.0 restores one by one and where it refuses names that deploy.json could not have.
    const databases = captured.filter((copy) => copy.found && copy.file !== "").map((copy) => copy.inside);
    fs.writeFileSync(
      path.join(stage, "manifest.json"),
      `${JSON.stringify({ format: 1, app: name, createdAt: at.toISOString(), release: state.current, files, databases, env: plan.env, warnings }, null, 2)}\n`,
    );

    // Folder 700: arsip ini belum terenkripsi, dan path-nya terlihat di daftar proses selama tar jalan.
    const archive = path.join(fs.mkdtempSync(path.join(work, "arsip-")), "backup.tar.gz");
    must(sys.run, "tar", ["-czf", archive, "-C", stage, "."]);
    fs.rmSync(stage, { recursive: true });
    const packed = fs.statSync(archive).size;
    if (packed > MAX_CONTENT_BYTES) throw new BackupError(`arsip cadangan berukuran ${size(packed)}, melebihi batas 64 GB untuk satu berkas. ${largestOf(found.parts)}. Keluarkan bagian itu dari "backup" di deploy.json`);
    const key = objectKey(name, at);
    const { bytes } = await s3.uploadStream(key, encryptStream(readArchive(archive), config.publicKey));

    warnings.push(...(await applyRetention(s3, `apps/${name}/`, key, at, config.retention)));
    const inside = captured.filter((copy) => !copy.found).flatMap((copy) => (copy.sqlite ? DATABASE_FILES : [""]).map((suffix) => copy.inside + suffix));
    return { at: at.toISOString(), ok: true, key, bytes, warnings, error: null, captured: { files: inside, env: plan.env, whole } };
  } catch (error) {
    return { at: at.toISOString(), ok: false, key: null, bytes: null, warnings, error: reasonOf(error), captured: { files: [], env: false, whole: false } };
  } finally {
    if (work !== null) removeWork(sys, work);
  }
}

/**
 * Pegang kunci pencadangan selama fn: satu pencadangan pada satu waktu, dan tidak pernah bersamaan dengan pemulihan
 * (isinya bisa setengah lama, setengah baru). Pemulihan mengambil kunci app dulu, baru kunci ini; pencadangan tidak
 * mengambil kunci app, jadi keduanya tidak bisa saling menunggu. Sisa folder kerja lama dibuang sebelum fn.
 * @template T
 * @param {BackupContext} ctx
 * @param {"backup" | "restore" | "move"} kind move: of an app to another space, which has its own storage
 * @param {number} waitMs
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withBackupLock(ctx, kind, waitMs, fn) {
  const { backupLock } = ctx.paths;
  fs.mkdirSync(path.dirname(backupLock), { recursive: true, mode: 0o700 });
  /** @param {string} holder */
  const busy = (holder) => {
    if (kind === "backup") return holder === "restore" ? "pemulihan sedang berjalan; coba lagi nanti" : "pencadangan lain sedang berjalan";
    return holder === "restore" ? "pemulihan lain sedang berjalan; coba lagi nanti" : "pencadangan sedang berjalan; coba lagi nanti";
  };
  return withLock(backupLock, kind, { sys: ctx.sys, waitMs, busy }, async () => {
    removeLeftovers(ctx);
    return fn();
  });
}

/**
 * @typedef {object} RunOptions
 * @property {string} [app] only this app, to the storage of its own space
 * @property {string} [database] only the database with this id, also when it is not in the plan
 * @property {boolean} [everything] also databases that are not in the plan: the space is about to be removed
 * @property {boolean} [removing] with `database`: when it has a backup, it is noted as removed. The caller then drops it
 * @property {number} [waitMs] lama menunggu backup lain atau restore (default 0 = langsung ditolak)
 * @property {() => boolean} [takeTurn] asked when the apps are about to be backed up, true = record that this space is the
 *   first of the night
 */
/**
 * @typedef {object} RunResult
 * @property {Record<string, AppBackupResult & { captured: Captured }>} apps
 * @property {Record<string, DatabaseBackupResult & { name: string }>} databases by id
 * @property {string | null} problem why no database was backed up: their list cannot be read
 */

/**
 * Back up the apps and databases of the space whose connections ctx.paths has, or one of them. Hasil dicatat ke state
 * (dibaca agent → panel). Hanya satu yang jalan pada satu waktu.
 * @param {BackupContext} ctx
 * @param {RunOptions} [opts]
 * @returns {Promise<RunResult>}
 */
export async function runSpaceBackup(ctx, opts = {}) {
  return withBackupLock(ctx, "backup", opts.waitMs ?? 0, () => runBackupUnlocked(opts.app ? inSpaceOf(ctx, opts.app) : ctx, opts));
}

/**
 * runSpaceBackup, for who only asks about apps.
 * @param {BackupContext} ctx
 * @param {RunOptions} [opts]
 */
export const runBackup = async (ctx, opts) => (await runSpaceBackup(ctx, opts)).apps;

/** Is everything there that had to be? @param {RunResult} result */
export const isBackedUp = ({ apps, databases, problem }) => problem === null && [...Object.values(apps), ...Object.values(databases)].every(({ ok }) => ok);

/**
 * What a process that was killed left half uploaded still counts for the size of the storage. Not every provider lets us
 * look for it, and that is no reason to make no backup.
 * @param {BackupContext} ctx
 * @param {S3Client} s3
 * @param {BackupState} state
 */
async function abortLeftovers(ctx, s3, state) {
  /** Of another server the storage can hold databases too (foundDatabases); nothing of those is touched. @type {Set<string>} */
  let databases = new Set();
  try {
    databases = new Set([...readDatabases(ctx.paths), ...(state.removedDatabases ?? [])].map(({ id }) => id));
  } catch {
    // The run reports it (listedDatabases).
  }
  // Only names that a backup of ours has: others may use the same bucket, and a folder "apps" in it.
  const isOurs = (/** @type {string} */ key) => {
    const [kind, name = "", ...rest] = key.split("/");
    return rest.length === 1 && backupTime(key) !== null && (kind === "apps" ? NAME_RE.test(name) : databases.has(name));
  };
  let count = 0;
  /** @type {Set<string>} */
  const problems = new Set();
  for (const prefix of ["apps/", "databases/"]) {
    try {
      count += await s3.abortUploads(prefix, LEFTOVER_MS, isOurs);
    } catch (error) {
      problems.add(reasonOf(error));
    }
  }
  if (count > 0) ctx.sys.log(`${count} sisa unggahan yang terputus dibersihkan dari penyimpanan`);
  for (const problem of problems) ctx.sys.log(`! sisa unggahan yang terputus tidak dapat dibersihkan: ${problem}`);
}

/**
 * @template {Omit<AppBackupResult, "lastSuccessAt">} T
 * @param {BackupContext} ctx
 * @param {string} label
 * @param {T} result
 * @param {AppBackupResult | undefined} before
 * @returns {T & { lastSuccessAt: string | null }}
 */
function reported(ctx, label, result, before) {
  const size = result.bytes === null ? "" : ` (${(result.bytes / 1024).toFixed(0)} KB)`;
  ctx.sys.log(result.ok ? `✓ ${label}${size} → ${result.key}` : `✗ ${label}: ${result.error}`);
  for (const warning of result.warnings) ctx.sys.log(`  ! ${warning}`);
  return { ...result, lastSuccessAt: result.ok ? result.at : (before?.lastSuccessAt ?? null) };
}

/**
 * @param {BackupContext} ctx
 * @param {RunOptions} opts
 * @returns {Promise<RunResult>}
 */
async function runBackupUnlocked(ctx, opts) {
  const { paths } = ctx;
  const config = readBackupConfig(paths);
  if (config === null) throw new BackupError(`backup belum diatur: ${setupCommand(paths)}`);
  const s3 = storageClient(ctx, config);
  const all = appsHere(paths);
  const isPart = opts.app !== undefined || opts.database !== undefined;
  const state = openBackupState(ctx);
  if (opts.takeTurn?.()) writeBackupState(paths, Object.assign(state, { firstAt: ctx.sys.now().toISOString() }));
  /** @type {RunResult} */
  const results = { apps: {}, databases: {}, problem: null };
  await abortLeftovers(ctx, s3, state);
  const databases = opts.app ? null : listedDatabases(ctx, results);
  const wanted = (databases ?? []).filter((database) => (opts.database ? database.id === opts.database : isPlanned(database, opts.everything)));
  const starts = (/** @type {Item} */ item) => {
    if (wanted.length > 0) writeBackupState(paths, Object.assign(state, { attempts: { ...state.attempts, [attemptOf(item)]: ctx.sys.now().toISOString() } }));
  };
  // The state is written after each: systemd can stop a long night before the last one.
  const isDone = (/** @type {Item} */ item) => {
    delete state.attempts?.[attemptOf(item)];
    writeBackupState(paths, state);
  };
  for (const item of inTurn(state, opts.app ? [opts.app] : isPart ? [] : all, wanted)) {
    const { of, id } = item;
    if (of === "databases") {
      // Read again: the others took time.
      const database = readDatabases(paths).find((one) => one.id === id && one.pending === null);
      if (database === undefined) continue;
      starts(item);
      await runDatabase(ctx, config, s3, state, opts, results, database);
    } else {
      const plan = backupPlan(paths, id, config);
      if (plan === null) {
        if (opts.app) throw new BackupError(`${id}: tidak ada yang di-backup (isi "backup" di deploy.json)`);
        continue;
      }
      starts(item);
      const { captured, ...result } = await backupApp(ctx, config, s3, id, plan);
      state.apps[id] = reported(ctx, id, result, state.apps[id]);
      results.apps[id] = { ...state.apps[id], captured };
    }
    isDone(item);
  }
  if (databases !== null && state.databases) {
    const ids = new Set(databases.map(({ id }) => id));
    state.databases = Object.fromEntries(Object.entries(state.databases).filter(([id]) => ids.has(id)));
  }
  if (!isPart) delete state.attempts; // everything had its turn
  // App yang sudah dihapus dari platform tidak dilaporkan lagi.
  for (const name of Object.keys(state.apps)) if (!all.includes(name)) delete state.apps[name];
  if (!isPart) state.lastRun = { at: ctx.sys.now().toISOString(), ok: isBackedUp(results) };
  writeBackupState(paths, state);
  if (!isPart) fs.rmSync(missedFile(paths), { force: true });
  return results;
}

/** One app or database of a run. @typedef {{ of: "apps" | "databases", id: string }} Item of: its field in the state */
/** @param {Item} item */
const attemptOf = ({ of, id }) => `${of}/${id}`;

/**
 * What a run backs up, in its order. The unit has a time limit, and one large app or database can use it up every night. So
 * where databases are backed up too, the one that had its turn longest ago goes first, also when that turn was cut off.
 * Without databases the apps keep the order of the list.
 * @param {BackupState} state
 * @param {string[]} apps
 * @param {{ id: string }[]} databases
 * @returns {Item[]}
 */
function inTurn(state, apps, databases) {
  /** @type {Item[]} */
  const items = [...apps.map((id) => ({ of: /** @type {const} */ ("apps"), id })), ...databases.map(({ id }) => ({ of: /** @type {const} */ ("databases"), id }))];
  if (databases.length === 0) return items;
  const turn = (/** @type {Item} */ item) => Math.max(...[state[item.of]?.[item.id]?.at, state.attempts?.[attemptOf(item)]].map((at) => Date.parse(at ?? "") || 0));
  return items.sort((a, b) => turn(a) - turn(b));
}

/** @param {BackupContext} ctx @param {RunResult} results gets the problem @returns {import("./databases.js").Database[] | null} null: the list cannot be read */
function listedDatabases(ctx, results) {
  try {
    return readDatabases(ctx.paths);
  } catch (error) {
    results.problem = reasonOf(error);
    ctx.sys.log(`✗ database: ${results.problem}`);
    return null;
  }
}

/**
 * @param {BackupContext} ctx
 * @param {BackupConfig} config
 * @param {S3Client} s3
 * @param {BackupState} state
 * @param {{ removing?: boolean }} opts
 * @param {RunResult} results
 * @param {import("./databases.js").Database} database
 */
async function runDatabase(ctx, config, s3, state, opts, results, database) {
  // Loaded only for a space with databases.
  const { dumpToStorage } = await import("./db-backup.js");
  const { id, name, connection } = database;
  const result = reported(ctx, `database ${oneLine(name)}`, await dumpToStorage(ctx, config, s3, database), state.databases?.[id]);
  state.databases = { ...state.databases, [id]: result };
  if (opts.removing && result.ok) noteRemoved(state, { id, name, engine: connection.engine, removedAt: ctx.sys.now().toISOString() });
  results.databases[id] = { ...result, name };
}

/**
 * Does a run of the whole space back it up? A connected one is not lost when its space goes.
 * @param {import("./databases.js").Database} database
 * @param {boolean} [everything]
 */
export const isPlanned = ({ backup, pending, origin }, everything = false) => pending === null && (backup || (everything && origin === "created"));

/** @param {BackupState} state @param {RemovedDatabase} removed */
export function noteRemoved(state, removed) {
  state.removedDatabases = [...(state.removedDatabases ?? []).filter(({ id }) => id !== removed.id), removed];
}

// ---- Daftar, verify, restore --------------------------------------------------------------

/**
 * @param {S3Client} s3
 * @param {string} app
 */
export async function listBackups(s3, app) {
  return (await s3.listObjects(`apps/${app}/`))
    .map((o) => ({ ...o, time: backupTime(o.key) }))
    .filter((o) => o.time !== null)
    .sort((a, b) => /** @type {number} */ (b.time) - /** @type {number} */ (a.time));
}

/**
 * @typedef {object} BackupManifest
 * @property {string} createdAt
 * @property {{ sha: string } | null} release
 * @property {boolean} env
 * @property {{ path: string, bytes: number, sha256: string, sqlite: boolean }[]} files
 * @property {unknown} [databases] read by databasesIn; missing in a backup of 0.6.0
 */

/** Path yang bisa dihasilkan field "backup" di deploy.json: di dalam satu folder shared (lib/manifest.js SHARED_RE). */
const LISTED_PATH_RE = /^[A-Za-z][A-Za-z0-9_-]{0,30}(?:\/[A-Za-z0-9._/@+-]*)?$/;

/** Path yang sudah dinormalkan, tanpa "/" di ujung. @param {{ path: string }} file */
const relOf = (file) => path.posix.normalize(file.path).replace(/\/$/, "");

/**
 * manifest.json dari arsip. Isinya tidak dipercaya dan tidak ikut di pesan error.
 * @param {string} out
 * @param {string} app
 * @returns {BackupManifest}
 */
function readManifest(out, app) {
  const broken = new BackupError("daftar isi backup rusak (manifest.json)");
  if (kindBelow(out, "manifest.json") !== "file") throw broken;
  /** @type {any} */
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
  } catch {
    throw broken;
  }
  if (typeof manifest?.app !== "string" || !NAME_RE.test(manifest.app)) throw broken;
  if (manifest.app !== app) throw new BackupError(`isi backup milik app "${manifest.app}", bukan "${app}"`);
  const { createdAt, release } = manifest;
  if (typeof createdAt !== "string" || !/^[0-9TZ:.-]+$/.test(createdAt)) throw broken;
  if (release !== null && (typeof release?.sha !== "string" || !/^[0-9a-f]*$/.test(release.sha))) throw broken;
  if (!Array.isArray(manifest.files)) throw broken;
  for (const file of manifest.files) {
    if (typeof file?.path !== "string" || !LISTED_PATH_RE.test(file.path) || typeof file.bytes !== "number" || file.path.split("/").includes("..")) throw broken;
    // Folder shared-nya sendiri selalu folder.
    if (!relOf(file).includes("/") && !file.path.endsWith("/")) throw broken;
  }
  return manifest;
}

/**
 * Masalah satu isi yang terdaftar; [] = boleh dipulihkan.
 * @param {string} out
 * @param {BackupManifest["files"][number]} file
 */
function sourceProblems(out, file) {
  const files = path.join(out, "files");
  const rel = relOf(file);
  const wanted = file.path.endsWith("/") ? "folder" : "file";
  const kind = kindBelow(files, rel);
  if (kind === null) return [`${file.path}: tidak ada di arsip`];
  if (kind !== wanted) return [`${file.path}: bukan ${wanted === "folder" ? "folder" : "berkas"} biasa`];
  if (kind === "file") return sha256File(path.join(files, rel)) === file.sha256 ? [] : [`${file.path}: checksum tidak cocok`];
  const outside = inspectTree(path.join(files, rel), rel);
  return outside.length === 0 ? [] : [`${file.path}: ${outside.length} symlink keluar folder`];
}

/**
 * The databases in listed folders of which the backup has a snapshot. Only checked where it is used, so that a list from
 * another version of Shiplite never keeps anyone from restoring.
 * @param {BackupManifest} manifest
 * @returns {string[] | null} null = it makes no sense
 */
function databasesIn({ files, databases = [] }) {
  const folders = files.filter((file) => file.path.endsWith("/")).map(relOf);
  const isSound = (/** @type {unknown} */ name) => typeof name === "string" && !/\p{Cc}/u.test(name) && path.posix.normalize(name) === name && folders.some((folder) => name.startsWith(`${folder}/`));
  return Array.isArray(databases) && databases.every(isSound) ? databases : null;
}

/** Kunci privat (teks), atau kunci satu file kalau kunci privatnya tidak boleh sampai ke server. */
/** @typedef {string | { fileKey: Buffer }} BackupSecret */

/**
 * Refuse a compressed archive whose contents do not fit on the disk, before any of it is unpacked. Its own size says
 * nothing: a few megabytes can become as many gigabytes.
 * @param {string} archive .tar.gz
 * @param {string} dir where the contents go
 * @returns {Promise<number>} bytes of the contents
 */
export async function requireUnpackedRoom(archive, dir) {
  const { bavail, bsize } = fs.statfsSync(dir);
  const free = bavail * bsize;
  // As for a new backup: a small one may also be opened on a disk that is almost full.
  const most = Math.max(free / 2, free - RESERVE_BYTES);
  let bytes = 0;
  try {
    await pipeline(fs.createReadStream(archive), createGunzip({ chunkSize: 256 * 1024 }), async (contents) => {
      for await (const chunk of contents) {
        bytes += chunk.length;
        if (bytes > most) throw new BackupError(`ruang disk tidak cukup untuk membuka cadangan: isinya lebih dari ${size(most)}, tersedia ${size(free)}. Kosongkan disk server`);
      }
    });
  } catch (error) {
    throw error instanceof BackupError ? error : new BackupError(`arsip tidak dapat dibaca: ${reasonOf(error)}`);
  }
  return bytes;
}

/**
 * Unduh + buka satu backup ke folder kerja (root-only). Isi dicek dengan sha256 di manifest.
 * @param {BackupContext} ctx
 * @param {S3Client} s3
 * @param {string} app
 * @param {string} which "latest" atau nama objek / nama file; dengan fileKey hanya nama objek lengkap
 * @param {BackupSecret} secret
 */
export async function openBackup(ctx, s3, app, which, secret) {
  if (typeof secret === "string") {
    const config = readBackupConfig(inSpaceOf(ctx, app).paths);
    if (config && parsePrivateKey(secret).publicKey !== config.publicKey) {
      throw new BackupError("kunci privat ini bukan pasangan kunci publik di config backup server");
    }
  } else {
    checkFileKey(secret.fileKey);
    if (!isBackupKey(app, which)) throw new BackupError("kunci berkas hanya berlaku untuk satu berkas cadangan; sebutkan kunci objeknya secara lengkap");
  }
  const backups = await listBackups(s3, app);
  const chosen = which === "latest" ? backups[0] : backups.find((b) => b.key === which || path.basename(b.key) === which);
  if (!chosen) throw new BackupError(which === "latest" ? `belum ada backup untuk ${app}` : `backup "${which}" tidak ditemukan`);
  const work = workDir(ctx.paths, `restore-${app}`);
  try {
    // The file and the archive in it are there together. How large its contents are, only the archive itself tells.
    const need = 2 * chosen.size;
    const { bavail, bsize } = fs.statfsSync(work);
    if (need + Math.min(need, RESERVE_BYTES) > bavail * bsize) {
      throw new BackupError(`ruang disk tidak cukup untuk membuka cadangan: perlu ${size(need + Math.min(need, RESERVE_BYTES))}, tersedia ${size(bavail * bsize)}. Kosongkan disk server`);
    }
    const encrypted = path.join(work, "backup.tar.gz.spb");
    await s3.downloadTo(chosen.key, encrypted);
    const archive = path.join(work, "backup.tar.gz");
    if (typeof secret === "string") await decryptFile(encrypted, archive, secret);
    else await decryptFileWithKey(encrypted, archive, secret.fileKey);
    fs.rmSync(encrypted);
    await requireUnpackedRoom(archive, work);
    const out = path.join(work, "isi");
    fs.mkdirSync(out, { mode: 0o700 });
    unpack(ctx.sys, archive, out, "z");
    fs.rmSync(archive);
    inspectTree(out);
    const manifest = readManifest(out, app);
    const problems = manifest.files.flatMap((file) => sourceProblems(out, file));
    if (manifest.env && kindBelow(out, "env/.env") !== "file") problems.push(".env: bukan berkas biasa");
    return { key: chosen.key, work, dir: out, manifest, problems };
  } catch (error) {
    removeWork(ctx.sys, work);
    throw error;
  }
}

/**
 * Cek satu backup: bisa dibuka, checksum cocok, SQLite lolos integrity_check. Tidak mengubah apa pun.
 * @param {BackupContext} ctx
 * @param {S3Client} s3
 * @param {string} app
 * @param {string} which
 * @param {BackupSecret} secret
 */
export async function verifyBackup(ctx, s3, app, which, secret) {
  const opened = await openBackup(ctx, s3, app, which, secret);
  try {
    const problems = [...opened.problems];
    const target = appPaths(ctx.paths, app);
    const files = path.join(opened.dir, "files");
    const databases = databasesIn(opened.manifest);
    if (databases === null) problems.push("daftar basis data di cadangan rusak");
    const isThere = (/** @type {string} */ rel) => kindBelow(files, rel) === "file";
    for (const name of databases ?? []) if (!isThere(name)) problems.push(`${name}: tidak ada di arsip`);
    for (const [index, rel] of [...opened.manifest.files.filter((file) => file.sqlite).map(relOf), ...(databases ?? [])].entries()) {
      if (!isThere(rel)) continue;
      // Isi database juga tidak dipercaya: dibuka dengan hak user app, di folder tanpa berkas -wal/-journal dari arsip
      // (SQLite mengikuti dan bisa menghapus berkas yang disebut di dalamnya).
      const user = asAppUser(ctx.sys, { ...target, work: opened.work });
      const { ids } = user;
      const dir = fs.mkdtempSync(path.join(opened.work, "cek-"));
      const copy = path.join(dir, `${index}.db`);
      fs.copyFileSync(path.join(files, rel), copy);
      fs.chmodSync(copy, 0o600);
      // Foldernya diserahkan terakhir, jadi berkasnya tidak bisa ditukar sebelum itu.
      if (ids !== null) for (const target of [copy, dir]) fs.lchownSync(target, ids.uid, ids.gid);
      const result = (ctx.snapshot ?? realSnapshot(user))(copy, path.join(dir, "salinan.db"), target.user);
      if (!result.ok) problems.push(`${rel}: ${result.error ?? `integrity_check: ${result.integrity}`}`);
      removeWork(ctx.sys, dir);
    }
    return { key: opened.key, manifest: opened.manifest, databases: databases ?? [], problems };
  } finally {
    removeWork(ctx.sys, opened.work);
  }
}

/** @typedef {import("./app-files.js").Touched} RestoreTouched */

/**
 * Perubahan di shared/ satu app. shared/ sendiri milik root dan tidak bisa ditulis app, jadi entri langsung di dalamnya
 * (folder data, .env) dipindah root tanpa bisa ditukar. Semua yang lebih dalam milik user app dan dikerjakan dengan
 * haknya, supaya folder yang ditukar symlink paling jauh mengenai yang memang bisa diubah app itu sendiri.
 * The folders above a nested shared folder (public of public/uploads) are like shared/ itself.
 * @param {BackupContext} ctx
 * @param {import("./registry.js").AppPaths} app
 * @param {string[]} folders the shared folders of the active version; [] = there is none
 */
function sharedFiles(ctx, app, folders) {
  const { shared } = app;
  if (!isRootOnly(app.dir) || !isRootOnly(shared)) throw new BackupError(`${shared} harus folder milik root yang tidak dapat ditulis app`);
  const user = asAppUser(ctx.sys, app);
  /** Is this folder only there because a shared folder is in it? @param {string} rel */
  const isAbove = (rel) => folders.some((folder) => folder.startsWith(`${rel}/`));
  /** The first folder on the way to `rel` that is not. @param {string} rel */
  const ownFolder = (rel) => {
    const parts = rel.split("/");
    let length = 1;
    while (length < parts.length && isAbove(parts.slice(0, length).join("/"))) length += 1;
    return parts.slice(0, length).join("/");
  };
  /** Can only root change the entry `file`? Asked of the disk too: a folder can still belong to the app from before. @param {string} file */
  const atTop = (file) => {
    for (let dir = path.dirname(file); dir !== shared; dir = path.dirname(dir)) if (!isAbove(path.relative(shared, dir)) || !isRootOnly(dir)) return false;
    return true;
  };
  return {
    /** What has no place in the folders of the active version. @param {BackupManifest["files"]} files @returns {string[]} */
    misplaced(files) {
      return files.flatMap((file) => {
        const rel = relOf(file);
        return isAbove(rel) || (ownFolder(rel) === rel && !file.path.endsWith("/")) ? [`${file.path}: tidak berada di folder shared versi yang aktif (${folders.join(", ")})`] : [];
      });
    },

    /** @param {string[]} rels @returns {string[]} */
    symlinksAbove(rels) {
      const depths = user.call("linksAbove", { base: shared, rels });
      return rels.flatMap((rel, i) => symlinkAbove(rel, depths?.[i]) ?? []);
    },

    /** @param {string} dest @param {string[]} suffixes @param {string} stamp */
    setAside(dest, suffixes, stamp) {
      // Here and not in install(): who changes this entry must not differ between setAside and putBack.
      makeSharedParents(ctx.sys, app, ownFolder(path.relative(shared, dest)));
      if (atTop(dest)) return operations.setAside({ dest, suffixes, stamp });
      const { ours, moved, error } = user.call("setAside", { dest, suffixes, stamp });
      // `dest` dari sini, bukan dari jawaban: itu yang menentukan apakah root atau user app yang mengembalikan `moved`.
      return { dest, ours, moved, error };
    },

    /** @param {RestoreTouched} touched */
    putBack({ dest, ours, moved }) {
      if (!atTop(dest)) {
        user.call("putBack", { dest, ours, moved });
        return;
      }
      const stat = ours ? fs.lstatSync(dest, { throwIfNoEntry: false }) : undefined;
      if (stat?.isDirectory()) {
        user.call("empty", { dir: dest });
        fs.rmdirSync(dest);
      } else if (stat !== undefined) fs.unlinkSync(dest);
      for (const [original, aside] of moved) fs.renameSync(aside, original);
    },

    /**
     * Pasang berkas/folder yang sudah diperiksa ke tempatnya, sebagai milik user app dengan mode dari arsip.
     * @param {string} source
     * @param {string} dest belum ada
     * @param {string} work
     */
    install(source, dest, work) {
      const top = path.join(shared, ownFolder(path.relative(shared, dest)));
      const stat = fs.lstatSync(top, { throwIfNoEntry: false });
      if (stat === undefined) fs.mkdirSync(top, { mode: 0o750 });
      // Masih milik root: baru dibuat, atau dibuat restore versi lama sebelum deploy pertama.
      if (user.ids !== null && (stat === undefined || (stat.isDirectory() && stat.uid === 0))) fs.lchownSync(top, user.ids.uid, user.ids.gid);
      const parent = path.dirname(dest);
      if (dest !== top) user.call("mkdir", { dir: parent });

      // Folder 700: `work` bisa dilewati user lain, dan path arsipnya terlihat di daftar proses.
      const archive = path.join(fs.mkdtempSync(path.join(work, "pasang-")), "isi.tar");
      must(ctx.sys.run, "tar", ["-cf", archive, "-C", path.dirname(source), "--", `./${path.basename(source)}`]);
      const fd = fs.openSync(archive, "r");
      try {
        const result = user.run("tar", ["-xpmf", "-", "--no-same-owner", "-C", parent], { stdin: fd });
        if (result.status !== 0) throw new Error(`tar gagal: ${result.stderr.slice(-300)}`);
      } finally {
        fs.closeSync(fd);
        fs.rmSync(archive);
      }
    },
  };
}

/**
 * Restore gagal di tengah: buang hasil setengah jadi, kembalikan file *.sebelum-restore-*, lalu
 * nyalakan lagi app dan worker-nya (kalau tadi dihentikan). Mengembalikan error yang menjelaskan keadaan akhirnya.
 * dest yang data lamanya belum sempat dipindah (`ours` false) tidak pernah dihapus.
 * @param {import("./system.js").System} sys
 * @param {import("./system.js").PlatformPaths} paths
 * @param {string} app
 * @param {string} unit
 * @param {boolean} stopped
 * @param {ReturnType<typeof sharedFiles>} files
 * @param {RestoreTouched[]} touched
 * @param {unknown} cause
 */
function undoRestore(sys, paths, app, unit, stopped, files, touched, cause) {
  /** @type {string[]} */
  const failed = [];
  for (const entry of [...touched].reverse()) {
    try {
      files.putBack(entry);
    } catch {
      failed.push(entry.dest);
    }
  }
  let started = "";
  if (stopped && knownFrozen(paths, app)) started = `; ${app} tidak dijalankan karena ruang dibekukan`;
  else if (stopped) {
    const appStarted = sys.run("systemctl", ["start", unit]).status === 0;
    const workersFailed = startWorkers(sys, paths, app);
    const workers = workersFailed.length === 0 ? "" : `worker ${workersFailed.join(", ")}`;
    const check = `(sudo shiplite status ${app})`;
    if (appStarted && workers === "") started = `; ${app} dinyalakan lagi`;
    else if (appStarted) started = `; ${app} dinyalakan lagi, tapi ${workers} gagal dinyalakan lagi ${check}`;
    else started = `; tapi ${[app, workers].filter((x) => x !== "").join(" dan ")} gagal dinyalakan lagi ${check}`;
  }
  const reason = reasonOf(cause);
  const data =
    touched.length === 0
      ? "data tidak diubah"
      : failed.length === 0
        ? "data lama dikembalikan"
        : `sebagian data lama TIDAK bisa dikembalikan (cek file *.sebelum-restore-* di ${failed.join(", ")})`;
  return new BackupError(`restore gagal: ${reason}\n${data[0]?.toUpperCase()}${data.slice(1)}${started}.`);
}

/**
 * Pulihkan file (dan .env kalau diminta) dari satu backup ke app. File lama tidak dihapus:
 * dipindah ke <file>.sebelum-restore-<waktu>. App dihentikan selama file diganti.
 * @param {BackupContext} ctx
 * @param {S3Client} s3
 * @param {string} app
 * @param {string} which
 * @param {BackupSecret} secret
 * @param {{ withEnv: boolean }} opts
 */
export async function restoreBackup(ctx, s3, app, which, secret, opts) {
  const { paths, sys } = ctx;
  const target = appPaths(paths, app);
  const opened = await openBackup(ctx, s3, app, which, secret);
  try {
    if (opened.problems.length > 0) throw new BackupError(`backup rusak, restore dibatalkan:\n  - ${opened.problems.join("\n  - ")}`);
    // Downloading took a while. From here on it finishes: half of the old data and half of the new is worse than waiting.
    if (inFrozenSpace(paths, app)) throw new BackupError(`pemulihan ${STOPPED_BY_FREEZE}; data tidak diubah`);
    const stamp = sys.now().toISOString().replace(/[:.]/g, "-");
    const manifestNow = readActiveManifest(paths, app);
    const service = isService(manifestNow);
    const files = sharedFiles(ctx, target, isService(manifestNow) ? manifestNow.shared : []);
    const misplaced = files.misplaced(opened.manifest.files);
    if (misplaced.length > 0) {
      throw new BackupError(
        `pemulihan ditolak, data tidak diubah:\n  - ${misplaced.join("\n  - ")}\n` +
          `Cadangan ini dibuat saat folder shared aplikasi masih berbeda. Kembalikan aplikasi ke versi dari waktu itu (sudo shiplite rollback ${app}, atau deploy ulang commit lama), ` +
          `pulihkan cadangan ini, lalu jalankan sudo shiplite rollback ${app} untuk memakai versi yang sekarang lagi.`,
      );
    }
    const linked = files.symlinksAbove(opened.manifest.files.map(relOf));
    if (linked.length > 0) throw new BackupError(`pemulihan ditolak, data tidak diubah:\n  - ${linked.join("\n  - ")}`);
    /** Yang sudah diubah, untuk dikembalikan kalau restore gagal di tengah. @type {RestoreTouched[]} */
    const touched = [];
    /** @param {string} dest @param {string[]} suffixes */
    const setAside = (dest, suffixes) => {
      const { error, ...entry } = files.setAside(dest, suffixes, stamp);
      touched.push(entry);
      if (error !== null) throw new Error(error);
    };
    /** @type {string[]} */
    const restored = [];
    try {
      // Di dalam try: stop yang melapor gagal bisa saja sudah menghentikan app.
      if (service) must(sys.run, "systemctl", ["stop", target.unit]);
      // Worker bisa menulis data yang sama: semuanya harus berhenti sebelum data disentuh, kalau tidak restore batal.
      if (service) stopWorkers(sys, paths, app);
      for (const file of opened.manifest.files) {
        const rel = relOf(file);
        const dest = path.join(target.shared, rel);
        setAside(dest, ["", "-wal", "-shm", "-journal"]);
        files.install(path.join(opened.dir, "files", rel), dest, opened.work);
        restored.push(rel);
      }
      if (opts.withEnv && opened.manifest.env) {
        setAside(target.env, [""]);
        // 600 sejak dibuat, bukan mode dari arsip.
        fs.writeFileSync(target.env, fs.readFileSync(path.join(opened.dir, "env", ".env")), { flag: "wx", mode: 0o600 });
        restored.push(".env");
      }
    } catch (error) {
      throw undoRestore(sys, paths, app, target.unit, service, files, touched, error);
    }
    return { key: opened.key, restored, stamp, startNeeded: service };
  } finally {
    removeWork(ctx.sys, opened.work);
  }
}
