// @ts-check
// Backups of databases: databases/<id>/<time>.tar.gz.spb in the storage of the space, made and opened as a stream, so
// only the dump itself is ever on the disk. In it: manifest.json, then the dump (lib/db-dump.js).
//
// A restore always goes into another database, and the apps get that one when it is filled (lib/db-switch.js). The backup
// lock is held while a backup is downloaded, because retention deletes the old ones; not while a database is filled, which
// can take hours and would cost the space its nightly backup. Locks of apps are only taken by switchTo, after it.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, pipeline } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";
import { openStorage } from "./backup-admin.js";
import { checkFileKey, decryptFile, decryptFileWithKey, encryptStream, HEADER_LENGTH, MIN_FILE_LENGTH, parsePrivateKey } from "./backup-crypto.js";
import { applyRetention, BackupError, DATABASE_ID_RE, isPlanned, noteRemoved, objectName, openBackupState, readBackupConfig, readBackupState, removeWork, requireUnpackedRoom, RESERVE_BYTES, runSpaceBackup, setupCommand, size, withBackupLock, workDir, writeBackupState } from "./backup.js";
import { readDatabases } from "./databases.js";
import { checkRemoval, createFor, displayName, messageOf, removeDatabase, requireReady, requireService } from "./db-admin.js";
import * as realDumps from "./db-dump.js";
import { isSameTarget, refuseManaged } from "./db-shared.js";
import { checkWanted, createDatabase, withLargerPackets } from "./db-sql.js";
import { checkSwitch, claimSwitch, KEEP_DAYS, prepareSwitch, releaseSwitch, switchTo } from "./db-switch.js";
import { DeployError, NotFoundError } from "./errors.js";
import { oneLine } from "./github.js";
import { backupTime } from "./retention.js";
import { measureAfterDatabase, requireDiskRoom } from "./space-units.js";
import { connectionSpace, readSpaces, requireActive, spacePaths } from "./spaces.js";

/** @typedef {import("./databases.js").Connection} Connection */
/** @typedef {import("./databases.js").Database} Database */
/** @typedef {import("./backup.js").BackupConfig} BackupConfig */
/** @typedef {import("./backup.js").BackupSecret} BackupSecret */
/** @typedef {import("./backup.js").BackupState} BackupState */
/** @typedef {import("./backup.js").DatabaseBackupResult} DatabaseBackupResult */
/** @typedef {import("./backup.js").RemovedDatabase} RemovedDatabase */
/** @typedef {import("./s3.js").S3Client} S3Client */
/** @typedef {import("./agent.js").AgentContext & import("./backup.js").BackupContext & { dumps?: Partial<typeof realDumps>, isTerminal?: boolean }} Context dumps: for tests; isTerminal: the owner of the server asks, not the panel */
/**
 * @typedef {object} Manifest
 * @property {1} version
 * @property {"database"} kind
 * @property {string} id
 * @property {string} name
 * @property {Connection["engine"]} engine
 * @property {{ product: "postgres" | "mariadb" | "mysql", version: string }} server
 * @property {string} createdAt
 * @property {number} [size] bytes of the database on its server
 * @property {{ file: string, format: import("./db-dump.js").DumpFormat, bytes: number, sha256: string, tables: number }} dump
 */

const FILES = /** @type {const} */ ({ "pg-archive": "dump.pgdump", sql: "dump.sql" });
const MANIFEST = "manifest.json";
const MAX_MANIFEST = 64 * 1024;
const READ_BYTES = 256 * 1024;
const BLOCK = 512;
/** What tar programs add at the end at most is much less. */
const MAX_TRAILER = 1024 * 1024;
const DEFAULT_LIMIT = 15;
/** A manual backup or another restore may be busy. */
const WAIT_MS = 60_000;
const LONG_WAIT_MS = 600_000;
/** How much larger than its dump a database may be, when the manifest does not say: archives of PostgreSQL are compressed. */
const GROWTH = { "pg-archive": 5, sql: 2 };
/** How much larger than its database a dump may become: text is larger than numbers and bytes. */
export const DUMP_SIZE = { "pg-archive": 1.2, sql: 2 };
/** PostgreSQL writes what is loaded a second time, in its journal, of which it keeps about this much (max_wal_size). */
const MAX_JOURNAL = 1024 ** 3;
/** How often the disk is looked at while a dump is made. */
const LOOK_MS = 500;

/** @param {Context} ctx @returns {typeof realDumps} */
export const dumpsOf = ({ dumps }) => ({ ...realDumps, ...dumps });
const notFound = () => new NotFoundError("database tidak ditemukan");
/** Which service of this server can hold it. @param {Connection["engine"]} engine */
export const serviceOf = (engine) => (engine === "postgres" ? "postgres" : "mariadb");

// ---- Keys and lists -------------------------------------------------------------------------

const PRODUCTS = { postgres: "PostgreSQL", mariadb: "MariaDB", mysql: "MySQL" };

/** @param {string} id */
const prefixOf = (id) => `databases/${id}/`;

/** @param {string} id @param {unknown} key @returns {key is string} */
export const isDatabaseKey = (id, key) => typeof key === "string" && key === `${prefixOf(id)}${path.posix.basename(key)}` && backupTime(key) !== null;

/** @param {string} id @param {unknown} key */
export function requireDatabaseKey(id, key) {
  if (!isDatabaseKey(id, key)) throw new BackupError("berkas cadangan ini bukan milik database tersebut");
}

/**
 * Databases of this space that were removed and still have backups. One whose removal is not finished is not among them.
 * @param {import("./system.js").PlatformPaths} paths
 * @param {Database[]} [databases]
 * @returns {RemovedDatabase[]}
 */
function removedDatabases(paths, databases = readDatabases(paths)) {
  return (readBackupState(paths).removedDatabases ?? []).filter(({ id }) => !databases.some((database) => database.id === id));
}

/** @param {import("./system.js").PlatformPaths} paths @param {string} id */
export function requireRemoved(paths, id) {
  const removed = removedDatabases(paths).find((item) => item.id === id);
  if (removed === undefined) throw notFound();
  return removed;
}

/** Nobody can ask about the backups of an id that is not of this space. @param {import("./system.js").PlatformPaths} paths @param {string} id */
export function requireKnown(paths, id) {
  if (!readDatabases(paths).some((database) => database.id === id)) requireRemoved(paths, id);
}

/** @param {import("./system.js").PlatformPaths} own */
const idsOfSpace = (own) => [...readDatabases(own), ...(readBackupState(own).removedDatabases ?? [])].map(({ id }) => id);

/**
 * Every id that a space of this server has, or had. A list that cannot be read throws: its ids would look like those of
 * nobody.
 * @param {import("./system.js").PlatformPaths} paths
 */
const idsOfServer = (paths) => new Set(readSpaces(paths).flatMap(({ id }) => idsOfSpace(spacePaths(paths, id))));

/**
 * Can this be a database of a server that was lost, or of a space that was removed? Only the terminal gets to its backups:
 * the panel must not learn from the answer which ids others have.
 * @param {Context} ctx
 * @param {string} id
 */
const isForeign = ({ paths, isTerminal = false }, id) => isTerminal && DATABASE_ID_RE.test(id) && !idsOfSpace(paths).includes(id) && !idsOfServer(paths).has(id);

/** @param {Context} ctx @param {string} id */
export function requireReachable(ctx, id) {
  if (!isForeign(ctx, id)) requireKnown(ctx.paths, id);
}

/**
 * Folders in the storage of this space with backups of databases that no space of this server knows; the newest first.
 * @param {Context} ctx
 * @returns {Promise<{ id: string, count: number, time: number, bytes: number }[]>} time: of the newest; bytes: of all together
 */
export async function foundDatabases(ctx) {
  const known = idsOfServer(ctx.paths);
  /** @type {Map<string, { id: string, count: number, time: number, bytes: number }>} */
  const found = new Map();
  for (const { key, size: bytes } of await openStorage(ctx).listObjects("databases/")) {
    const id = key.split("/")[1] ?? "";
    if (!DATABASE_ID_RE.test(id) || known.has(id) || !isDatabaseKey(id, key)) continue;
    const before = found.get(id) ?? { id, count: 0, time: 0, bytes: 0 };
    found.set(id, { id, count: before.count + 1, time: Math.max(before.time, backupTime(key) ?? 0), bytes: before.bytes + bytes });
  }
  return [...found.values()].sort((a, b) => b.time - a.time);
}

/** @param {S3Client} s3 @param {string} id */
async function stored(s3, id) {
  return (await s3.listObjects(prefixOf(id)))
    .flatMap(({ key, size: bytes }) => (isDatabaseKey(id, key) ? [{ key, size: bytes, time: /** @type {number} */ (backupTime(key)) }] : []))
    .sort((a, b) => b.time - a.time);
}

/**
 * The backups of a database of this space, or of one that was removed from it; the newest first.
 * @param {Context} ctx
 * @param {string} id
 */
export async function listDatabaseBackups(ctx, id) {
  requireReachable(ctx, id);
  return stored(openStorage(ctx), id);
}

/**
 * The first bytes of a backup, from which the browser makes the key of that file. Like backupHeader for an app.
 * @param {Context} ctx
 * @param {string} id
 * @param {string} key
 * @returns {Promise<string>} base64
 */
export async function databaseHeader(ctx, id, key) {
  requireReachable(ctx, id);
  requireDatabaseKey(id, key);
  const s3 = openStorage(ctx);
  const found = (await stored(s3, id)).find((item) => item.key === key);
  if (found === undefined) throw new BackupError("berkas cadangan tidak ditemukan");
  const header = found.size < MIN_FILE_LENGTH ? null : await s3.getRange(key, 0, HEADER_LENGTH - 1);
  if (header?.length !== HEADER_LENGTH) throw new BackupError("berkas cadangan terlalu pendek atau rusak");
  return header.toString("base64");
}

/**
 * For the page with the backups of a space.
 * @param {import("./system.js").PlatformPaths} paths
 * @returns {{ databases: { id: string, name: string, planned: boolean, last: DatabaseBackupResult | null }[], removed: RemovedDatabase[] }}
 */
export function databasesOverview(paths) {
  const all = readDatabases(paths);
  const last = readBackupState(paths).databases ?? {};
  const usable = all.filter(({ pending }) => pending === null);
  return {
    databases: usable.map((database) => ({ id: database.id, name: database.name, planned: isPlanned(database), last: last[database.id] ?? null })),
    removed: removedDatabases(paths, all),
  };
}

/**
 * For the monitor: the last backup of every database that is backed up at night. Only reads files.
 * @param {import("./backup.js").BackupContext & { spaces: readonly (string | null)[] }} ctx spaces: null = the server, so all
 */
export function databaseHealth({ paths, sys, spaces }) {
  const backups = readSpaces(paths)
    .filter(({ id }) => spaces.includes(null) || spaces.includes(id))
    .flatMap(({ id: space }) => {
      const own = spacePaths(paths, space);
      try {
        const planned = readDatabases(own).filter((database) => isPlanned(database));
        if (planned.length === 0 || readBackupConfig(own) === null) return [];
        const last = readBackupState(own).databases ?? {};
        return planned.map(({ id, name }) => {
          const { ok = null, at = null, lastSuccessAt = null, error = null } = last[id] ?? {};
          return { space, id, name, ok, at, lastSuccessAt, error };
        });
      } catch (error) {
        if (!(error instanceof DeployError || error instanceof BackupError)) throw error;
        sys.log(`! cadangan database ruang ${space} tidak dapat diperiksa: ${error.message}`);
        return [];
      }
    });
  return { backups };
}

// ---- The archive: writing -------------------------------------------------------------------

/** @param {string} name @param {number} bytes @param {Date} at */
function tarHeader(name, bytes, at) {
  const header = Buffer.alloc(BLOCK);
  const octal = (/** @type {number} */ value, /** @type {number} */ offset, /** @type {number} */ length) => header.write(value.toString(8).padStart(length - 1, "0"), offset, "latin1");
  header.write(name, 0, "latin1");
  octal(0o600, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  if (bytes < 8 ** 11) octal(bytes, 124, 12);
  else {
    // 8 GB and more do not fit in the digits of the format: a binary number, as GNU tar writes it.
    header[124] = 0x80;
    header.writeBigUInt64BE(BigInt(bytes), 128);
  }
  octal(Math.floor(at.getTime() / 1000), 136, 12);
  header.write("0", 156, "latin1");
  header.write("ustar\x0000", 257, "latin1");
  header.write(`${checksum(header).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return header;
}

/** The sum of all bytes, with spaces where the sum itself is. @param {Buffer} header */
const checksum = (header) => header.reduce((sum, byte, at) => sum + (at >= 148 && at < 156 ? 32 : byte), 0);
/** @param {number} bytes */
const paddingOf = (bytes) => (BLOCK - (bytes % BLOCK)) % BLOCK;

/** @param {Manifest} manifest @param {string} file */
async function* tarOf(manifest, file) {
  const at = new Date(manifest.createdAt);
  const text = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  yield Buffer.concat([tarHeader(MANIFEST, text.length, at), text, Buffer.alloc(paddingOf(text.length))]);
  const { bytes, sha256, file: name } = manifest.dump;
  yield tarHeader(name, bytes, at);
  const hash = crypto.createHash("sha256");
  let read = 0;
  for await (const chunk of fs.createReadStream(file, { highWaterMark: READ_BYTES })) {
    hash.update(chunk);
    read += chunk.length;
    yield chunk;
  }
  // What was sent must be what the manifest at its start says. Thrown before the end, so there is no object.
  if (read !== bytes || hash.digest("hex") !== sha256) throw new BackupError("isi database di disk berubah selama diunggah");
  yield Buffer.alloc(paddingOf(bytes) + 2 * BLOCK);
}

/** @param {Manifest} manifest @param {string} file @returns {AsyncIterable<Buffer>} */
export function packed(manifest, file) {
  // An archive of PostgreSQL is compressed already.
  const gzip = createGzip({ level: manifest.dump.format === "sql" ? 6 : 1 });
  // An error reaches the reader of gzip, and one who stops reading ends the source.
  pipeline(Readable.from(tarOf(manifest, file)), gzip, () => {});
  return gzip;
}

/** @param {string} file */
async function sha256Of(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file, { highWaterMark: READ_BYTES })) hash.update(chunk);
  return hash.digest("hex");
}

// ---- The archive: reading -------------------------------------------------------------------
// Whoever knows the public key can make one, so nothing in it is believed: exactly two files with fixed names.

const damaged = (what = "data yang rusak atau bukan cadangan database") => new BackupError(`arsip berisi ${what}`);

/** @param {AsyncIterable<Buffer>} source */
function reader(source) {
  const chunks = source[Symbol.asyncIterator]();
  /** @type {Buffer} */
  let rest = Buffer.alloc(0);
  /** @param {number} most @returns {Promise<Buffer>} empty = the end */
  const some = async (most) => {
    while (rest.length === 0) {
      const { done, value } = await chunks.next();
      if (done) return rest;
      rest = value;
    }
    const part = rest.subarray(0, most);
    rest = rest.subarray(part.length);
    return part;
  };
  /** @param {number} bytes @param {(part: Buffer) => unknown} use */
  const copy = async (bytes, use) => {
    for (let left = bytes; left > 0; ) {
      const part = await some(left);
      if (part.length === 0) throw damaged("data yang terpotong");
      left -= part.length;
      await use(part);
    }
  };
  /** @param {number} bytes */
  const exactly = async (bytes) => {
    /** @type {Buffer[]} */
    const parts = [];
    await copy(bytes, (part) => parts.push(part));
    return Buffer.concat(parts);
  };
  return { some, copy, exactly };
}

/** @param {ReturnType<typeof reader>} input @param {string} name @returns {Promise<number>} its size */
async function nextFile(input, name) {
  const header = await input.exactly(BLOCK);
  const text = (/** @type {number} */ from, /** @type {number} */ to) => header.toString("latin1", from, to).replace(/\0.*$/s, "");
  if (Number.parseInt(text(148, 156), 8) !== checksum(header) || text(0, 100) !== name || text(156, 157) !== "0" || text(345, 500) !== "") throw damaged();
  const bytes = header[124] === 0x80 ? Number(header.readBigUInt64BE(128)) : Number.parseInt(text(124, 136), 8);
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw damaged();
  return bytes;
}

/** @param {Buffer} text @param {string} id @returns {Manifest} */
function readManifest(text, id) {
  const broken = () => new BackupError(`daftar isi backup rusak (${MANIFEST})`);
  /** @type {any} */
  let manifest;
  try {
    manifest = JSON.parse(text.toString("utf8"));
  } catch {
    throw broken();
  }
  if (Number.isInteger(manifest?.version) && manifest.version > 1) throw new BackupError("cadangan ini dibuat oleh versi Shiplite yang lebih baru; perbarui Shiplite di server ini");
  const { version, kind, engine, server, name, createdAt, size: bytes, dump } = manifest ?? {};
  const isCount = (/** @type {unknown} */ value) => Number.isSafeInteger(value) && Number(value) >= 0;
  const sound =
    version === 1 &&
    kind === "database" &&
    typeof manifest.id === "string" &&
    typeof name === "string" &&
    ["postgres", "mariadb", "mysql"].includes(engine) &&
    typeof server?.version === "string" &&
    /^[0-9.]{0,30}$/.test(server.version) &&
    ["postgres", "mariadb", "mysql"].includes(server.product) &&
    typeof createdAt === "string" &&
    /^[0-9TZ:.-]{1,40}$/.test(createdAt) &&
    (bytes === undefined || isCount(bytes)) &&
    dump?.format === realDumps.dumpFormat(engine) &&
    dump.file === FILES[/** @type {keyof typeof FILES} */ (dump.format)] &&
    isCount(dump.bytes) &&
    isCount(dump.tables) &&
    typeof dump.sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(dump.sha256);
  if (!sound) throw broken();
  if (manifest.id !== id) throw new BackupError("cadangan bermasalah: isinya milik database lain");
  return manifest;
}

/**
 * Take the dump out of an archive. Nothing is left of one that is not sound.
 * @param {string} archive
 * @param {string} dir
 * @param {string} id
 * @param {(manifest: Manifest) => void} check before the dump is written
 */
export async function unpack(archive, dir, id, check) {
  const gunzip = createGunzip();
  pipeline(fs.createReadStream(archive, { highWaterMark: READ_BYTES }), gunzip, () => {});
  const input = reader(gunzip);
  let file = "";
  try {
    const length = await nextFile(input, MANIFEST);
    if (length > MAX_MANIFEST) throw damaged();
    const manifest = readManifest(await input.exactly(length), id);
    await input.exactly(paddingOf(length));
    const { dump } = manifest;
    if ((await nextFile(input, dump.file)) !== dump.bytes) throw damaged();
    check(manifest);
    file = path.join(dir, dump.file);
    const hash = crypto.createHash("sha256");
    const out = await fs.promises.open(file, "wx", 0o600);
    try {
      await input.copy(dump.bytes, async (part) => {
        hash.update(part);
        await out.writeFile(part);
      });
    } finally {
      await out.close();
    }
    if (hash.digest("hex") !== dump.sha256) throw new BackupError("cadangan bermasalah: checksum isi database tidak cocok");
    await input.exactly(paddingOf(dump.bytes));
    let trailer = 0;
    for (let part = await input.some(READ_BYTES); part.length > 0; part = await input.some(READ_BYTES)) {
      trailer += part.length;
      if (trailer > MAX_TRAILER || part.some((byte) => byte !== 0)) throw damaged("berkas lain di belakang isi database");
    }
    return { manifest, file };
  } catch (error) {
    if (file !== "") fs.rmSync(file, { force: true });
    if (/^Z_/.test(/** @type {NodeJS.ErrnoException} */ (error)?.code ?? "")) throw damaged();
    throw error;
  } finally {
    gunzip.destroy();
  }
}

// ---- Backup ---------------------------------------------------------------------------------

/** @param {string} dir */
function freeIn(dir) {
  const { bavail, bsize } = fs.statfsSync(dir);
  return bavail * bsize;
}

/**
 * As for the backup of an app: some of the disk stays free for the apps, and a small one also goes on when it is almost full.
 * @param {string} dir
 * @param {number} need
 * @param {string} what
 * @param {string} [parts] what `need` consists of
 */
export function requireRoom(dir, need, what, parts) {
  const free = freeIn(dir);
  const reserve = Math.min(need, RESERVE_BYTES);
  const wanted = need + reserve;
  const why = parts === undefined ? "" : ` (${parts}, ditambah ${size(reserve)} yang tetap kosong)`;
  if (wanted > free) throw new BackupError(`ruang disk tidak cukup untuk ${what}: perlu ${size(wanted)}${why}, tersedia ${size(free)}. Kosongkan disk server`);
}

/**
 * How much of the disk has to stay free from now on, whatever fills it.
 * @param {string} dir
 * @param {string} what
 * @returns {() => void} throws when less is left
 */
export function keepRoom(dir, what) {
  const least = Math.min(freeIn(dir) / 2, RESERVE_BYTES);
  return () => {
    const free = freeIn(dir);
    if (free < least) throw new BackupError(`${what} dihentikan sebelum disk server penuh: tersisa ${size(free)}, padahal ${size(least)} harus tetap kosong. Kosongkan disk server`);
  };
}

/**
 * Do something that fills the disk, and stop it before the disk is full: a dump can be larger than expected, and others
 * write too.
 * @template T
 * @param {string} dir
 * @param {(signal: AbortSignal) => Promise<T>} work
 * @param {{ what?: string, lookMs?: number, requireTime?: () => void }} [opts] requireTime: throws when there is no more time
 * @returns {Promise<T>}
 */
export async function whileRoom(dir, work, { what = "pencadangan", lookMs = LOOK_MS, requireTime = () => {} } = {}) {
  const stopping = new AbortController();
  const look = keepRoom(dir, what);
  const timer = setInterval(() => {
    try {
      look();
      requireTime();
    } catch (error) {
      // Any other error, thrown in a timer, would end the whole night; the next look can work again.
      if (error instanceof BackupError || error instanceof DeployError) stopping.abort(error);
    }
  }, lookMs);
  try {
    return await work(stopping.signal);
  } finally {
    clearInterval(timer);
  }
}

/**
 * Back up one database. Never throws: what went wrong is in the result. The caller (runSpaceBackup) holds the backup lock
 * and keeps the result.
 * @param {Context} ctx
 * @param {BackupConfig} config
 * @param {S3Client} s3
 * @param {Database} database
 * @returns {Promise<Omit<DatabaseBackupResult, "lastSuccessAt">>}
 */
export async function dumpToStorage(ctx, config, s3, { id, name, connection }) {
  const { paths, sys } = ctx;
  const { databaseSize, dumpDatabase, dumpFormat } = dumpsOf(ctx);
  const space = connectionSpace(paths);
  const at = sys.now();
  /** @type {string[]} */
  const warnings = [];
  /** @type {string | null} */
  let work = null;
  try {
    work = workDir(paths, id);
    fs.chmodSync(work, 0o700); // no app has a part in it
    const bytes = await databaseSize(ctx, space, connection);
    const format = dumpFormat(connection.engine);
    const times = DUMP_SIZE[format];
    requireRoom(work, Math.ceil(bytes * times), "mencadangkan database", `${String(times).replace(".", ",")} × ukuran database ${size(bytes)}`);
    const file = path.join(work, FILES[format]);
    const dump = await whileRoom(work, (signal) => dumpDatabase(ctx, space, connection, file, { signal }));
    warnings.push(...dump.warnings);
    /** @type {Manifest} */
    const manifest = {
      version: 1,
      kind: "database",
      id,
      name,
      engine: connection.engine,
      server: dump.server,
      createdAt: at.toISOString(),
      size: bytes,
      dump: { file: path.basename(file), format: dump.format, bytes: dump.bytes, sha256: await sha256Of(file), tables: dump.tables },
    };
    const key = `${prefixOf(id)}${objectName(at)}`;
    const uploaded = await s3.uploadStream(key, encryptStream(packed(manifest, file), config.publicKey));
    // The new backup is there, whatever happens to the old ones.
    const old = await applyRetention(s3, prefixOf(id), key, at, config.retention).catch((error) => [`cadangan lama tidak dapat dirapikan: ${messageOf(error)}`]);
    warnings.push(...old);
    return { at: at.toISOString(), ok: true, key, bytes: uploaded.bytes, warnings, error: null };
  } catch (error) {
    return { at: at.toISOString(), ok: false, key: null, bytes: null, warnings, error: messageOf(error) };
  } finally {
    if (work !== null) removeWork(sys, work);
  }
}

/**
 * Back up one database now, also one that is not backed up at night.
 * @param {Context} ctx
 * @param {string} id
 * @param {{ waitMs?: number, removing?: boolean }} [opts] of runSpaceBackup
 * @returns {Promise<DatabaseBackupResult>}
 */
export async function backupDatabase(ctx, id, opts = {}) {
  requireReady(ctx, id);
  const { databases, problem } = await runSpaceBackup(ctx, { ...opts, database: id });
  const result = databases[id];
  if (problem !== null) throw new BackupError(problem);
  if (result === undefined) throw notFound(); // removed meanwhile
  return result;
}

// ---- Opening a backup -----------------------------------------------------------------------

/**
 * Download a backup, and take the dump out of it into a folder that only root can enter. The caller removes that folder.
 * @param {Context} ctx
 * @param {string} id
 * @param {string} which key; with a private key also "latest" or the name of the file
 * @param {BackupSecret} secret
 * @param {(work: string, manifest: Manifest) => void} [check] before the dump is written
 */
async function openDatabaseBackup(ctx, id, which, secret, check = () => {}) {
  const { paths, sys } = ctx;
  if (typeof secret === "string") {
    if (parsePrivateKey(secret).publicKey !== readBackupConfig(paths)?.publicKey) throw new BackupError("kunci privat ini bukan pasangan kunci publik di config backup server");
  } else {
    checkFileKey(secret.fileKey);
    requireDatabaseKey(id, which);
  }
  const s3 = openStorage(ctx);
  return withBackupLock(ctx, "restore", WAIT_MS, async () => {
    const all = await stored(s3, id);
    const chosen = which === "latest" ? all[0] : all.find(({ key }) => key === which || path.basename(key) === which);
    if (chosen === undefined) throw new BackupError(which === "latest" ? "belum ada cadangan untuk database ini" : "berkas cadangan tidak ditemukan");
    const work = workDir(paths, `restore-${id}`);
    try {
      fs.chmodSync(work, 0o700);
      requireRoom(work, 2 * chosen.size, "membuka cadangan");
      const encrypted = path.join(work, "backup.tar.gz.spb");
      const archive = path.join(work, "backup.tar.gz");
      await s3.downloadTo(chosen.key, encrypted);
      if (typeof secret === "string") await decryptFile(encrypted, archive, secret);
      else await decryptFileWithKey(encrypted, archive, secret.fileKey);
      fs.rmSync(encrypted);
      // An archive that is much larger than it says is refused before anything of it is written.
      await requireUnpackedRoom(archive, work).catch((error) => {
        throw error instanceof BackupError && error.message.startsWith("arsip tidak dapat dibaca") ? damaged() : error; // as the panel knows it
      });
      const { manifest, file } = await unpack(archive, work, id, (found) => {
        requireRoom(work, found.dump.bytes, "membuka cadangan");
        check(work, found);
      });
      fs.rmSync(archive);
      return { key: chosen.key, work, manifest, file };
    } catch (error) {
      removeWork(sys, work);
      throw error;
    }
  });
}

/**
 * Can this backup be opened, and is everything in it? Makes no database, and needs none.
 * @param {Context} ctx
 * @param {string} id
 * @param {string} key
 * @param {BackupSecret} secret
 * @returns {Promise<{ key: string, manifest: Manifest }>}
 * @throws {BackupError | DeployError}
 */
export async function verifyDatabaseBackup(ctx, id, key, secret) {
  requireReachable(ctx, id);
  const opened = await openDatabaseBackup(ctx, id, key, secret);
  try {
    const { name, server } = opened.manifest;
    // Before the dump is looked at: that needs the program of this kind of database.
    if (isForeign(ctx, id)) ctx.sys.log(`Isinya database "${oneLine(name)}" dari ${PRODUCTS[server.product]} ${server.version}`);
    const { format, tables } = opened.manifest.dump;
    const found = await dumpsOf(ctx)
      .inspectDump(ctx, connectionSpace(ctx.paths), opened.file, format)
      .catch((error) => {
        // Not when it could not be looked at, for example without memory.
        if (error instanceof DeployError && /isi cadangan tidak lengkap/i.test(error.message)) throw new BackupError(`cadangan bermasalah: ${error.message}`);
        throw error;
      });
    if (found.tables !== tables) throw new BackupError(`cadangan bermasalah: isinya ${found.tables} tabel, sedangkan daftarnya menyebut ${tables}`);
    return { key: opened.key, manifest: opened.manifest };
  } finally {
    removeWork(ctx.sys, opened.work);
  }
}

// ---- Restore --------------------------------------------------------------------------------

/**
 * Refuse what cannot work before anything is downloaded. For the check before the job starts, too.
 * @param {Context} ctx
 * @param {string} id
 * @param {Connection | null} target
 */
export function checkRestore(ctx, id, target) {
  const { origin, connection, name } = checkSwitch(ctx, id);
  if (origin === "created") {
    if (target !== null) throw new DeployError(`database "${name}" dibuat Shiplite, jadi cadangannya dipulihkan ke database baru di server ini; koneksi tujuan tidak dipakai`);
    return;
  }
  if (target === null) throw new DeployError(`database "${name}" tidak dibuat Shiplite; isi koneksi database kosong sebagai tujuan pemulihan`);
  if (isSameTarget(target, connection)) throw new DeployError(`database "${name}" sedang memakai database itu; pakai database lain yang kosong`);
  if (serviceOf(target.engine) !== serviceOf(connection.engine)) throw new DeployError(`jenis database tujuan harus sama dengan jenis database "${name}"`);
}

/** Before tables with the same names would be replaced. @param {Context} ctx @param {Connection} target */
async function requireEmpty(ctx, target) {
  if (!(await dumpsOf(ctx).isEmptyTarget(ctx, connectionSpace(ctx.paths), target))) throw new DeployError("database tujuan sudah berisi tabel atau objek lain; pakai database yang kosong");
}

/**
 * What a new database on this server needs, and beside it the journal of PostgreSQL.
 * @param {{ engine: Connection["engine"], format: keyof typeof GROWTH, bytes: number, known?: number }} from bytes: of what
 *   is loaded; known: how large the database is where it comes from
 */
export function roomFor({ engine, format, bytes, known }) {
  const database = known ?? bytes * GROWTH[format];
  return { database, journal: engine === "postgres" ? Math.min(database, MAX_JOURNAL) : 0 };
}

/** For a new database on this server, beside the dump. @param {string} work @param {Manifest} manifest */
function requireRestoreRoom(work, { engine, size: known, dump }) {
  const { database, journal } = roomFor({ engine, format: dump.format, bytes: dump.bytes, known });
  const parts = [`isi cadangan ${size(dump.bytes)}`, `database baru sekitar ${size(database)}`, ...(journal > 0 ? [`catatan transaksi ${size(journal)}`] : [])];
  requireRoom(work, dump.bytes + database + journal, "memulihkan database", parts.join(", "));
}

/**
 * Restore a database: into a new one on this server, or into the empty one that `target` names when somebody else made it.
 * Then all its apps use that one, and the one before is kept for some days. When anything fails, everything is as it was.
 * @param {Context} ctx
 * @param {string} id
 * @param {string} key
 * @param {BackupSecret} secret
 * @param {Connection | null} target
 * @param {{ actor?: string }} [opts]
 */
export async function restoreDatabase(ctx, id, key, secret, target, { actor } = {}) {
  const { sys } = ctx;
  const space = connectionSpace(ctx.paths);
  checkRestore(ctx, id, target);
  // The target is not on this server.
  if (target === null) await requireDiskRoom(ctx, space);
  const record = await prepareSwitch(ctx, id);
  const { name, connection } = record;
  const service = serviceOf(connection.engine);
  if (target === null) requireService(ctx, service);
  else {
    await requireEmpty(ctx, target);
    // After the login: who has none learns nothing about the databases of others.
    await refuseManaged(ctx, target);
  }
  const { work, manifest, file, key: chosen } = await openDatabaseBackup(ctx, id, key, secret, (dir, found) => {
    if (serviceOf(found.engine) !== service) throw new BackupError(`cadangan ini berisi database jenis lain, jadi tidak dapat dipulihkan ke "${name}"`);
    if (target === null) requireRestoreRoom(dir, found);
  });
  try {
    sys.log(`✓ ${path.basename(chosen)} dibuka: dibuat ${manifest.createdAt}, ${manifest.dump.tables} tabel`);
    await replaceDatabase(ctx, record, { target, what: `db-restore ${name} (${id})`, actor, fill: (next) => load(ctx, space, next, file, manifest, target !== null) });
  } finally {
    removeWork(sys, work);
  }
}

/**
 * Fill another database, a new one on this server unless `target` names one, and let all apps of this database use it. The
 * one before is kept for some days. When anything fails, or this process ends, everything is as it was: what comes is on
 * the list before it is made (claimSwitch).
 * @param {Context} ctx
 * @param {Database} record of prepareSwitch
 * @param {{ target: Connection | null, fill: (next: Connection) => Promise<void>, what: string, actor?: string }} opts what: for the journal
 */
export async function replaceDatabase(ctx, { id, name, connection, connectionLimit }, { target, fill, what, actor }) {
  // The name people know, not that of the last restore with one more number behind it.
  const wanted = /_\d+$/.test(connection.database) && connection.database.startsWith(`${name}_`) ? name : connection.database;
  try {
    const next = target ?? (await createDatabase(ctx, serviceOf(connection.engine), wanted, connectionLimit ?? DEFAULT_LIMIT, (made) => claimSwitch(ctx, id, made, "restore")));
    // Before anything is put in it: from now on what it holds is ours.
    await claimSwitch(ctx, id, next, "restore", { made: target === null });
    // Again, now that others can see that it is taken: of two at the same time neither gets it.
    if (target !== null) await refuseManaged(ctx, target, id);
    ctx.sys.log(`Mengisi database ${next.database}…`);
    await fill(next);
    await switchTo(ctx, id, next, { keepDays: KEEP_DAYS, actor, what });
  } catch (error) {
    await releaseSwitch(ctx, id, { drop: true });
    throw error;
  }
  if (target === null) measureAfterDatabase(ctx, connectionSpace(ctx.paths));
}

/**
 * Put something into a database, which has to be empty, and let PostgreSQL look at it.
 * @param {Context} ctx
 * @param {string} space
 * @param {Connection} connection
 * @param {() => Promise<void>} work
 * @param {{ signal?: AbortSignal, limitSec?: number }} [analyze] signal: stops the look of PostgreSQL, without which the
 *   database is as good
 */
export async function fillEmpty(ctx, space, connection, work, analyze = {}) {
  // A dump of MariaDB replaces tables with the same names. Somebody may also have used it meanwhile.
  await requireEmpty(ctx, connection);
  await work();
  await dumpsOf(ctx).analyzeDatabase(ctx, space, connection, analyze).catch((error) => ctx.sys.log(`! ${analyze.signal?.aborted ? "statistik tabel tidak selesai dihitung" : messageOf(error)}. Aplikasi dapat lambat sampai layanan database menghitungnya sendiri.`));
}

/**
 * @param {Context} ctx
 * @param {string} space
 * @param {Connection} connection
 * @param {string} file
 * @param {Manifest} manifest
 * @param {boolean} isTheirs what was put in it is not dropped after a failure
 */
async function load(ctx, space, connection, file, { dump: { format } }, isTheirs) {
  const { inspectDump, loadDatabase } = dumpsOf(ctx);
  const work = () => loadDatabase(ctx, space, connection, file, format);
  await fillEmpty(ctx, space, connection, async () => {
    try {
      if (isTheirs || format !== "sql") await work();
      else await withLargerPackets(ctx, (await inspectDump(ctx, space, file, format)).longest, work);
    } catch (error) {
      if (!isTheirs || format !== "sql" || !(error instanceof DeployError)) throw error;
      throw new DeployError(`${error.message.replace(/\.$/, "")}. Database tujuan mungkin sudah terisi sebagian; kosongkan dahulu sebelum mencoba lagi`);
    }
  });
}

/** Before the job starts, and again when it runs. @param {Context} ctx @param {string} id @param {unknown} name */
export function checkRestoreRemoved(ctx, id, name) {
  const { paths } = ctx;
  requireActive(paths, connectionSpace(paths));
  // Of one from elsewhere the kind is only in the backup; the rules for names are the same.
  const { engine } = isForeign(ctx, id) ? { engine: /** @type {const} */ ("postgres") } : requireRemoved(paths, id);
  const wanted = displayName(name);
  // It is the name on the server too, and a backup can take an hour to open.
  checkWanted(serviceOf(engine), wanted);
  return wanted;
}

/**
 * Make a new database from a backup of one that was removed, or in the terminal of one from another server. No app uses it yet; the backups before stay under the old id.
 * @param {Context} ctx
 * @param {string} id of the removed one
 * @param {string} key
 * @param {BackupSecret} secret
 * @param {string} name
 * @param {{ actor?: string }} [opts]
 * @returns {Promise<import("./db-admin.js").DatabaseView>}
 */
export async function restoreRemoved(ctx, id, key, secret, name, { actor } = {}) {
  const { paths, sys } = ctx;
  checkRestoreRemoved(ctx, id, name);
  await requireDiskRoom(ctx, connectionSpace(paths));
  const foreign = isForeign(ctx, id);
  if (!foreign) requireService(ctx, serviceOf(requireRemoved(paths, id).engine));
  const { work, manifest, file } = await openDatabaseBackup(ctx, id, key, secret, (dir, found) => {
    if (foreign) requireService(ctx, serviceOf(found.engine));
    requireRestoreRoom(dir, found);
  });
  try {
    const { database } = await createFor(ctx, {
      engine: serviceOf(manifest.engine),
      name,
      actor,
      fill: async (connection) => {
        sys.log(`Mengisi database ${connection.database}…`);
        await load(ctx, connectionSpace(paths), connection, file, manifest, false);
      },
    });
    measureAfterDatabase(ctx, connectionSpace(paths));
    sys.log(`✓ Database "${database.name}" dibuat dari cadangan ${manifest.createdAt}. Belum ada aplikasi yang memakainya.`);
    if (foreign) return database;
    try {
      await changeState(ctx, LONG_WAIT_MS, (state) => {
        state.removedDatabases = (state.removedDatabases ?? []).filter((item) => item.id !== id);
      });
    } catch (error) {
      sys.log(`! Database lama masih tercantum sebagai database yang dihapus: ${messageOf(error)}`);
    }
    return database;
  } finally {
    removeWork(sys, work);
  }
}

/** @param {Context} ctx @param {number} waitMs @param {(state: BackupState) => void} change */
function changeState(ctx, waitMs, change) {
  return withBackupLock(ctx, "backup", waitMs, async () => {
    const state = openBackupState(ctx);
    change(state);
    writeBackupState(ctx.paths, state);
  });
}

// ---- Removing -------------------------------------------------------------------------------

const OR_WITHOUT = "atau pilih menghapus tanpa cadangan";

/**
 * May this database be removed like this? Asked before the job starts, and again when it runs.
 * @param {Context} ctx
 * @param {{ id: string, name: string, withoutBackup: boolean }} args name: typed by the user
 * @returns {{ database: Database, needsBackup: boolean }}
 */
export function checkRemove(ctx, { id, name, withoutBackup }) {
  const { paths } = ctx;
  checkRemoval(ctx, { id, name });
  const database = /** @type {Database} */ (readDatabases(paths).find((item) => item.id === id));
  // One that somebody else made stays where it is.
  if (withoutBackup || database.origin !== "created") return { database, needsBackup: false };
  if (database.pending !== null) {
    // Its last backup was made before the removal that did not finish; now nobody may read it any more.
    if (database.pending.removing === true && readBackupState(paths).databases?.[id]?.ok === true) return { database, needsBackup: false };
    throw new DeployError(`database "${database.name}" tidak dapat dicadangkan lagi, karena pembuatan atau penghapusannya tidak selesai; pilih menghapus tanpa cadangan`);
  }
  if (readBackupConfig(paths) === null) {
    throw new DeployError(`penyimpanan cadangan ruang ini belum diatur, jadi cadangan terakhir tidak dapat dibuat; ${setupCommand(paths)}, ${OR_WITHOUT}`);
  }
  return { database, needsBackup: true };
}

/**
 * Make a last backup, and only when that worked drop the database. It can then be restored as a new one, also from an
 * earlier backup when there is no last one.
 * @param {Context} ctx
 * @param {{ id: string, name: string, withoutBackup: boolean }} args
 */
export async function removeWithBackup(ctx, args) {
  const { id, name } = args;
  const { database, needsBackup } = checkRemove(ctx, args);
  const last = readBackupState(ctx.paths).databases?.[id];
  if (needsBackup) {
    const result = await backupDatabase(ctx, id, { waitMs: LONG_WAIT_MS, removing: true });
    if (!result.ok) throw new DeployError(`cadangan terakhir gagal, jadi database "${name}" tidak dihapus: ${result.error}. Perbaiki penyebabnya, ${OR_WITHOUT}`);
  } else if (database.origin === "created" && last?.lastSuccessAt) {
    ctx.sys.log(`Cadangan terakhir yang berhasil: ${last.lastSuccessAt}`);
    const { engine } = database.connection;
    await changeState(ctx, WAIT_MS, (state) => noteRemoved(state, { id, name, engine, removedAt: ctx.sys.now().toISOString() }));
  }
  await removeDatabase(ctx, { id, name });
  if (database.origin === "created") measureAfterDatabase(ctx, connectionSpace(ctx.paths));
}
