// @ts-check
// Existing data for a database that Shiplite made here: from a file, or copied from another server. Like a restore, it goes
// into a new database, and the apps get that one when it is filled (replaceDatabase in lib/db-backup.js), so whatever goes
// wrong, they keep what they have.
//
// The file is not trusted. SQL is read twice as a stream and never unpacked on the disk: once by the converter alone, which
// refuses what is not fit and tells how much room it needs, and once into the new database. It is run by the user of that
// database, in a unit without rights (loadSql in lib/db-dump.js).
import fs from "node:fs";
import path from "node:path";
import { pipeline, Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { isRootOnly, removeWork, size, workDir } from "./backup.js";
import { requireService } from "./db-admin.js";
import { DUMP_SIZE, dumpsOf, fillEmpty, replaceDatabase, requireRoom, roomFor, serviceOf, whileRoom } from "./db-backup.js";
import { convertMysql, convertPostgres } from "./db-convert.js";
import { isSameTarget } from "./db-shared.js";
import { withLargerPackets } from "./db-sql.js";
import { checkSwitch, prepareSwitch } from "./db-switch.js";
import { DeployError } from "./errors.js";
import { stillRuns, thisProcess } from "./lock.js";
import { PANEL_NAME } from "./panel.js";
import { appPaths } from "./registry.js";
import { requireDiskRoom } from "./space-units.js";
import { connectionSpace, spaceOption } from "./spaces.js";

/** @typedef {import("./databases.js").Connection} Connection */
/** @typedef {import("./databases.js").Database} Database */
/** @typedef {import("./db-backup.js").Context} Context */
/** @typedef {import("./db-convert.js").Changes} Changes */
/** @typedef {import("./db-convert.js").Converter} Converter */
/** @typedef {{ fd: number, bytes: number }} OpenFile bytes: what it had when it was opened, and what is read of it */
/** @typedef {{ tables: number, changes: Partial<Changes & { values: number, moves: number }> }} Result changes: of lib/db-convert.js, and values, moves: of sqlReader */
/** @typedef {{ work: string, requireTime: () => void }} Run work: its folder; requireTime: throws when it has taken too long */
/** @typedef {Run & { isFile: boolean, actor?: string }} How isFile: the user has the file, so its lines say something */

/** As the panel names it (panel/src/http/uploads.ts). */
const UPLOAD_RE = /^[0-9a-f]{32}$/;
const MAX_UPLOAD = 100 * 1024 ** 2;
const READ_BYTES = 256 * 1024;
/** How much of a file is looked at to know what it is. */
const HEAD_BYTES = 64 * 1024;
/** How often the disk is looked at while a file is read for the first time: a small one can have very much in it. */
const LOOK_BYTES = 64 * 1024 ** 2;
/** For a job, which holds up the others: also a file that is made to be slow. Not in the terminal. */
const LIMIT_MINUTES = 60;
/** For the statistics of a filled database, which the server also makes by itself. */
const ANALYZE_SEC = 300;
/** The last PostgreSQL of which the archives go into the service here as they are. */
const OWN_PG = 16;
/** The first line of what mariadb-dump writes: the clients would not know it (sqlReader). */
const SANDBOX_RE = /^\/\*M?!999999\\- [^\n]*/;

/** The first line of mysqldump and mariadb-dump. */
const DUMPED_RE = /^-- (?:MySQL|MariaDB) dump /;
/** Work folders, and in them who made it. */
const WORK_RE = /^restore-d[a-z0-9]{8}-[A-Za-z0-9]{6}$/;
const OWNER_FILE = "import.json";
/** A running import is no leftover for the nightly clean-up, which looks at the age of its folder. */
const TOUCH_MS = 3_600_000;

/** What is refused by its first bytes. @type {[string, string][]} */
const REFUSED = [
  ["PK\x03\x04", "berkas .zip tidak dapat diimpor; ekstrak dahulu, lalu impor berkas .sql, .sql.gz, atau .dump di dalamnya"],
  ["BZh", "berkas .bz2 tidak dapat diimpor; buka dahulu dengan bunzip2, lalu impor berkas .sql di dalamnya"],
  ["\xfd7zXZ", "berkas .xz tidak dapat diimpor; buka dahulu dengan unxz, lalu impor berkas .sql di dalamnya"],
  ["\x28\xb5\x2f\xfd", "berkas .zst tidak dapat diimpor; buka dahulu dengan unzstd, lalu impor berkas .sql di dalamnya"],
  ["7z\xbc\xaf\x27\x1c", "berkas .7z tidak dapat diimpor; ekstrak dahulu, lalu impor berkas .sql di dalamnya"],
  ["SQLite format 3\0", "berkas ini database SQLite, sedangkan yang dapat diimpor adalah ekspor PostgreSQL, MySQL, atau MariaDB"],
];
const UTF16 = "berkas ini memakai penyandian UTF-16 (sering terjadi jika diekspor melalui PowerShell); ekspor lagi dengan penyandian UTF-8, misalnya dengan opsi --result-file atau --file";
/** What only one of the two languages has, at the beginning of a line. */
const SIGNS = {
  mariadb: /^(?:-- (?:MySQL|MariaDB) dump |-- phpMyAdmin |\/\*M?!\d{5,6}|DELIMITER |(?:CREATE TABLE|DROP TABLE|INSERT INTO|LOCK TABLES)[^\n`"']*`|\)[^\n]* ENGINE ?=)/im,
  postgres: /^(?:-- PostgreSQL database |\\(?:restrict|connect) |COPY [^\n]* FROM stdin;|SET (?:standard_conforming_strings|client_encoding|statement_timeout|lock_timeout|search_path) ?=|SELECT pg_catalog\.|CREATE EXTENSION )/im,
};
const LABELS = { postgres: "PostgreSQL", mariadb: "MySQL atau MariaDB" };

// ---- Before anything is done ----------------------------------------------------------------

/**
 * May something be imported into this database now? For the check before a job starts, too.
 * @param {Context} ctx
 * @param {string} id
 * @param {Connection | null} source null = a file
 * @returns {Database}
 */
export function checkImport(ctx, id, source) {
  const database = checkSwitch(ctx, id);
  if (database.origin !== "created") throw new DeployError("Impor hanya untuk database yang dibuat Shiplite di server ini.");
  if (source === null) return database;
  const service = serviceOf(database.connection.engine);
  if (serviceOf(source.engine) !== service) throw new DeployError(`database "${database.name}" memakai ${LABELS[service]}, sedangkan sumbernya ${LABELS[serviceOf(source.engine)]}; Shiplite tidak mengubah jenis database`);
  if (isSameTarget(source, database.connection)) throw new DeployError(`database sumber itu adalah database "${database.name}" sendiri; tulis alamat database lain`);
  return database;
}

/** @param {unknown} upload @returns {string} */
export function requireUpload(upload) {
  if (typeof upload !== "string" || !UPLOAD_RE.test(upload)) throw new DeployError("berkas unggahan tidak dikenal; unggah lagi berkasnya");
  return upload;
}

// ---- Files ----------------------------------------------------------------------------------

/**
 * Open a file, but nothing that only looks like one: neither a link, nor a pipe or device that would never end.
 * @param {string} file
 * @returns {OpenFile & { uid: number }}
 */
function openRegular(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code === "ENOENT") throw new DeployError("berkas impor tidak ditemukan");
    if (code === "ELOOP") throw new DeployError("berkas impor harus berkas biasa, bukan tautan; sebutkan berkas aslinya");
    throw new DeployError(`berkas impor tidak dapat dibuka (${code})`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new DeployError("berkas impor harus berkas biasa, bukan folder, tautan, atau perangkat");
    if (stat.size === 0) throw new DeployError("berkas impor itu kosong");
    return { fd, bytes: stat.size, uid: stat.uid };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

/** Before the owner of the server confirms it; it is opened again for the import. @param {string} file */
export const requireImportFile = (file) => fs.closeSync(openRegular(file).fd);

/** Still the same file when its name is gone or is used for another one. @param {number} fd */
const pathOf = (fd) => `/proc/self/fd/${fd}`;

/** The folder for uploads. The panel can write in it, so it could be a link to one of somebody else. @param {Pick<Context, "paths">} ctx */
const openUploads = ({ paths }) => fs.openSync(path.join(appPaths(paths, PANEL_NAME).shared, "uploads"), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);

/** Its error would name a path that says nothing to anybody. @param {string} file @returns {boolean} false = something is still there */
function removed(file) {
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Delete a file that the panel received, if it is still there: its job ended before it was read.
 * @param {Pick<Context, "paths">} ctx
 * @param {string} upload
 */
export function dropUpload(ctx, upload) {
  const name = requireUpload(upload);
  let folder;
  try {
    folder = openUploads(ctx);
  } catch {
    return; // no upload yet
  }
  removed(path.join(pathOf(folder), name));
  fs.closeSync(folder);
}

/**
 * Do something with a file that the panel received, which is gone after it, whatever happens.
 * @template T
 * @param {Context} ctx
 * @param {string} upload
 * @param {(file: OpenFile) => Promise<T>} work
 * @returns {Promise<T>}
 */
async function withUpload(ctx, upload, work) {
  const name = requireUpload(upload);
  let folder;
  try {
    folder = openUploads(ctx);
  } catch {
    throw new DeployError("berkas unggahan tidak ditemukan; unggah lagi berkasnya");
  }
  try {
    const file = path.join(pathOf(folder), name);
    let opened;
    let isGone = false;
    try {
      opened = openRegular(file);
    } finally {
      // Before it is read: when this is killed, nothing of it stays.
      isGone = removed(file);
    }
    try {
      if (!isGone) throw new DeployError("berkas unggahan tidak dapat dihapus dari folder unggahan; hubungi pengelola server");
      if (String(opened.uid) !== ctx.sys.run("id", ["-u", appPaths(ctx.paths, PANEL_NAME).user]).stdout.trim()) throw new DeployError("berkas unggahan ini bukan milik panel; unggah lagi berkasnya");
      if (opened.bytes > MAX_UPLOAD) throw new DeployError(`berkas unggahan lebih besar dari ${size(MAX_UPLOAD)}; impor berkas sebesar itu dari terminal server`);
      return await work(opened);
    } finally {
      fs.closeSync(opened.fd);
    }
  } finally {
    fs.closeSync(folder);
  }
}

/** @param {OpenFile} file @returns {AsyncGenerator<Buffer>} from its beginning, however often it is read */
async function* bytesOf({ fd, bytes }) {
  for (let at = 0; at < bytes; ) {
    const chunk = Buffer.allocUnsafe(Math.min(READ_BYTES, bytes - at));
    const read = fs.readSync(fd, chunk, 0, chunk.length, at);
    if (read === 0) throw new DeployError("berkas impor berubah saat dibaca; coba lagi");
    at += read;
    yield chunk.subarray(0, read);
  }
}

/** @param {AsyncIterable<Buffer>} source @param {import("node:stream").Transform} transform @returns {AsyncGenerator<Buffer>} */
async function* through(source, transform) {
  // An error of either one comes out of `transform`.
  pipeline(Readable.from(source), transform, () => {});
  yield* transform;
}

/** @param {AsyncIterable<Buffer>} source @returns {AsyncGenerator<Buffer>} */
async function* gunzipped(source) {
  try {
    yield* through(source, createGunzip());
  } catch (error) {
    if (!/^Z_/.test(/** @type {NodeJS.ErrnoException} */ (error).code ?? "")) throw error;
    throw new DeployError("berkas .gz ini rusak atau terpotong; buat atau unggah lagi berkasnya");
  }
}

/** The first bytes, as text with one character for each. @param {AsyncIterable<Buffer>} source */
async function headOf(source) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of source) {
    chunks.push(chunk);
    bytes += chunk.length;
    if (bytes >= HEAD_BYTES) break;
  }
  return Buffer.concat(chunks).toString("latin1", 0, HEAD_BYTES);
}

/** @param {string} head @param {"postgres" | "mariadb"} service what the database is */
function requireLanguage(head, service) {
  const at = (/** @type {RegExp} */ sign) => sign.exec(head)?.index ?? Infinity;
  const found = { postgres: at(SIGNS.postgres), mariadb: at(SIGNS.mariadb) };
  // Rows can have any text, so the first sign counts.
  const other = service === "postgres" ? "mariadb" : "postgres";
  if (found[other] < found[service]) refuseLanguage(other, service);
}

/** @param {"postgres" | "mariadb"} found @param {"postgres" | "mariadb"} service @returns {never} */
function refuseLanguage(found, service) {
  throw new DeployError(`berkas ini ekspor ${LABELS[found]}, sedangkan database ini memakai ${LABELS[service]}. Shiplite tidak mengubah jenis database; buat database ${found === "postgres" ? "PostgreSQL" : "MariaDB"}, lalu impor ke sana`);
}

/**
 * What is in the file? Its name says nothing.
 * @param {OpenFile} file
 * @param {"postgres" | "mariadb"} service what the database is
 * @returns {Promise<{ kind: "archive" | "sql", isPacked: boolean }>}
 */
async function kindOf(file, service) {
  let head = await headOf(bytesOf(file));
  const isPacked = head.startsWith("\x1f\x8b");
  if (isPacked) head = await headOf(gunzipped(bytesOf(file)));
  if (head === "") throw new DeployError("berkas impor itu kosong");
  if (head.startsWith("PGDMP")) {
    if (service !== "postgres") refuseLanguage("postgres", service);
    return { kind: "archive", isPacked };
  }
  if (head.startsWith("\x1f\x8b")) throw new DeployError("berkas ini dikompresi dua kali; buka satu kali dengan gunzip, lalu impor hasilnya");
  if (head.slice(257, 262) === "ustar") throw new DeployError("arsip tar tidak dapat diimpor; ekstrak dahulu, atau ekspor lagi sebagai .sql atau dengan pg_dump --format=custom");
  const refused = REFUSED.find(([magic]) => head.startsWith(magic));
  if (refused !== undefined) throw new DeployError(refused[1]);
  const start = head.slice(0, 512);
  if (/^(?:\xff\xfe|\xfe\xff|[^\0]\0[^\0]\0|\0[^\0]\0[^\0])/.test(start)) throw new DeployError(UTF16);
  if (start.includes("\0")) throw new DeployError("jenis berkas ini tidak dikenal; yang dapat diimpor adalah .sql, .sql.gz, dan arsip pg_dump (.dump)");
  requireLanguage(head, service);
  return { kind: "sql", isPacked };
}

// ---- Time -----------------------------------------------------------------------------------

/**
 * Throws once a job has taken too long. The clock is asked, because converting text gives a timer no turn. Until the
 * database is filled only: the change of the apps is not cut off.
 * @param {Context} ctx
 * @param {string} what
 * @param {string} command the same in the terminal
 * @returns {() => void}
 */
function timeLimit({ paths, sys, isTerminal = false }, what, command) {
  if (isTerminal) return () => {};
  const end = sys.now().getTime() + LIMIT_MINUTES * 60_000;
  return () => {
    if (sys.now().getTime() < end) return;
    throw new DeployError(`${what} dihentikan karena belum selesai dalam ${LIMIT_MINUTES} menit; data aplikasi tidak berubah. Dari terminal server, ${what} tidak dibatasi waktu: sudo shiplite db ${command}${spaceOption(paths)}`);
  };
}

/** @param {AsyncIterable<Buffer>} source @param {() => void} requireTime */
async function* inTime(source, requireTime) {
  for await (const chunk of source) {
    requireTime();
    yield chunk;
  }
}

// ---- SQL ------------------------------------------------------------------------------------

/** Without the mark of UTF-8, and without the line of mariadb-dump that only its own client reads. @param {AsyncIterable<Buffer>} source */
async function* withoutPrelude(source) {
  /** @type {Buffer | null} */
  let start = Buffer.alloc(0);
  const cleaned = (/** @type {Buffer} */ bytes) => Buffer.from(bytes.toString("latin1").replace(/^\xef\xbb\xbf/, "").replace(SANDBOX_RE, ""), "latin1");
  for await (const chunk of source) {
    if (start === null) {
      yield chunk;
      continue;
    }
    start = Buffer.concat([start, chunk]);
    if (start.length < HEAD_BYTES) continue;
    yield cleaned(start);
    start = null;
  }
  if (start !== null) yield cleaned(start);
}

/** What the programs of a dump say about their old database, for the new one. @param {AsyncIterable<Buffer>} source @param {ReturnType<typeof import("./db-dump.js").sqlReader>} reader */
async function* renamed(source, reader) {
  for await (const chunk of source) yield reader.push(chunk);
  yield reader.end();
}

/**
 * Read all SQL without doing anything with it: it is refused before anything is made, and while there is still room.
 * @param {() => AsyncIterable<Buffer>} read
 * @param {Connection["engine"]} engine
 * @param {Run} run
 * @returns {Promise<{ bytes: number, longest: number, isDump: boolean }>} isDump: of mysqldump or mariadb-dump
 */
async function survey(read, engine, { work, requireTime }) {
  let bytes = 0;
  let looked = 0;
  const look = () => {
    looked = bytes;
    const { database, journal } = roomFor({ engine, format: "sql", bytes });
    requireRoom(work, database + journal, "impor", `isi berkas ${bytes === 0 ? "" : "paling sedikit "}${size(bytes)}, database baru sekitar ${size(database)}`);
  };
  const counted = async function* () {
    for await (const chunk of inTime(read(), requireTime)) {
      bytes += chunk.length;
      if (bytes - looked >= LOOK_BYTES) look();
      yield chunk;
    }
  };
  let isDump = false;
  const watched = async function* () {
    let isFirst = true;
    for await (const chunk of withoutPrelude(counted())) {
      if (isFirst) isDump = DUMPED_RE.test(chunk.toString("latin1", 0, 100).trimStart());
      isFirst = false;
      yield chunk;
    }
  };
  const converter = engine === "postgres" ? convertPostgres() : convertMysql();
  for await (const _ of through(watched(), converter));
  look();
  return { bytes, longest: converter.longest, isDump };
}

/**
 * @param {Context} ctx
 * @param {Database} record
 * @param {() => AsyncIterable<Buffer>} read gives the same SQL every time
 * @param {How} how
 * @returns {Promise<Result>}
 */
async function importSql(ctx, record, read, { work, requireTime, isFile, actor }) {
  const { sys } = ctx;
  const { sqlReader, loadSql, objectNames } = dumpsOf(ctx);
  const space = connectionSpace(ctx.paths);
  const { engine } = record.connection;
  const { bytes, longest, isDump } = await survey(read, engine, { work, requireTime });
  if (isFile) sys.log(`✓ Berkas dapat dibaca sampai akhir: ${size(bytes)} SQL`);
  /** @type {Result} */
  const result = { tables: 0, changes: {} };
  await into(ctx, record, { work, requireTime, actor }, async (next, signal) => {
    let seen = 0;
    const same = async function* () {
      for await (const chunk of inTime(read(), requireTime)) {
        seen += chunk.length;
        yield chunk;
      }
      if (seen !== bytes) throw new DeployError("berkas impor berubah saat dibaca; coba lagi");
    };
    // Only these programs write the values of calculated columns and the name of their database in a way that is known.
    const reader = isDump && next.engine !== "postgres" ? sqlReader(next.database) : null;
    // A MySQL here knows the collations of MySQL.
    const converter = next.engine === "postgres" ? convertPostgres() : convertMysql({ collations: next.engine !== "mysql" });
    const source = withoutPrelude(same());
    const load = () => loadSql(ctx, space, next, through(reader === null ? source : renamed(source, reader), converter), { signal, hasLines: isFile });
    if (next.engine === "postgres") await load();
    else await withLargerPackets(ctx, longest, load, "berkas");
    const { adapt = [], values = 0, moves = 0 } = reader?.result() ?? {};
    result.changes = { ...converter.changes, values, moves };
    if (adapt.length > 0) sys.log(`! Nama database lama tertulis di dalam objek berikut dan tidak dapat disesuaikan sendiri; periksa isinya: ${objectNames(adapt)}`);
    result.tables = await tablesOf(ctx, next);
  });
  return result;
}

// ---- Archives of PostgreSQL -----------------------------------------------------------------

/**
 * @param {Context} ctx
 * @param {Database} record
 * @param {string} file
 * @param {How} how
 * @returns {Promise<Result>}
 */
async function importArchive(ctx, record, file, { work, requireTime, actor }) {
  const { archiveVersion, archiveToSql, loadDatabase, makesPublic, requireTools } = dumpsOf(ctx);
  const space = connectionSpace(ctx.paths);
  const made = archiveVersion(file);
  requireTools(ctx, "postgres", made);
  const isNewer = made !== null && made > OWN_PG;
  if (isNewer || (await makesPublic(ctx, space, file, path.join(work, "import.list")))) {
    ctx.sys.log(isNewer ? `Arsip dari PostgreSQL ${made} diubah menjadi SQL untuk PostgreSQL ${OWN_PG}…` : "Arsip ini membuat skema public, yang sudah ada di setiap database, jadi diubah dahulu menjadi SQL…");
    const sql = path.join(work, "import.sql");
    await whileRoom(work, (signal) => archiveToSql(ctx, space, file, sql, { signal }), { what: "impor", requireTime });
    return withFile(sql, (opened) => importSql(ctx, record, () => bytesOf(opened), { work, requireTime, isFile: false, actor }));
  }
  const { size: bytes } = fs.statSync(file);
  const { database, journal } = roomFor({ engine: "postgres", format: "pg-archive", bytes });
  requireRoom(work, database + journal, "impor", `arsip ${size(bytes)}, database baru sekitar ${size(database)}`);
  let tables = 0;
  await into(ctx, record, { work, requireTime, actor }, async (next, signal) => {
    await loadDatabase(ctx, space, next, file, "pg-archive", { signal, what: "isinya tidak dapat dimasukkan ke database" });
    tables = await tablesOf(ctx, next);
  });
  return { tables, changes: {} };
}

// ---- Both -----------------------------------------------------------------------------------

/** @template T @param {string} file @param {(file: OpenFile) => Promise<T>} work @returns {Promise<T>} */
async function withFile(file, work) {
  const opened = openRegular(file);
  try {
    return await work(opened);
  } finally {
    fs.closeSync(opened.fd);
  }
}

/**
 * Asked with the password that the apps get, so this also shows that the SQL did not change it.
 * @param {Context} ctx
 * @param {Connection} next
 */
async function tablesOf(ctx, next) {
  const tables = await dumpsOf(ctx).countTables(ctx, connectionSpace(ctx.paths), next);
  if (tables === 0) throw new DeployError("tidak ada satu tabel pun di dalamnya, jadi tidak ada yang diganti");
  return tables;
}

/**
 * Fill a new database, and give it to the apps. Stops before the disk is full.
 * @param {Context} ctx
 * @param {Database} record
 * @param {Run & { actor?: string }} how
 * @param {(next: Connection, signal: AbortSignal) => Promise<void>} load
 */
function into(ctx, record, { work, requireTime, actor }, load) {
  const space = connectionSpace(ctx.paths);
  return replaceDatabase(ctx, record, {
    target: null,
    what: `db-import ${record.name} (${record.id})`,
    actor,
    fill: (next) => whileRoom(work, (signal) => fillEmpty(ctx, space, next, () => load(next, signal), { signal, limitSec: ANALYZE_SEC }), { what: "impor", requireTime }),
  });
}

/**
 * @param {Context} ctx
 * @param {string} id
 * @param {{ what: string, command: string }} names of the whole, for when it takes too long
 * @param {(record: Database, run: Run) => Promise<Result>} load
 */
async function run(ctx, id, { what, command }, load) {
  const requireTime = timeLimit(ctx, what, command);
  await requireDiskRoom(ctx, connectionSpace(ctx.paths));
  const record = await prepareSwitch(ctx, id);
  requireService(ctx, serviceOf(record.connection.engine));
  removeLeft(ctx);
  const work = workDir(ctx.paths, `restore-${id}`);
  const touch = setInterval(() => {
    try {
      fs.utimesSync(work, new Date(), new Date());
    } catch {
      // the next time
    }
  }, TOUCH_MS);
  try {
    fs.chmodSync(work, 0o700);
    fs.writeFileSync(path.join(work, OWNER_FILE), JSON.stringify(thisProcess()), { mode: 0o600 });
    report(ctx, await load(record, { work, requireTime }));
  } finally {
    clearInterval(touch);
    removeWork(ctx.sys, work);
  }
}

/**
 * Remove what an import in the terminal left when it was killed: it can be a whole database that is not encrypted. The
 * nightly run does it too, but only when it is a day old. Those of a job go with its folder.
 * @param {Context} ctx
 */
function removeLeft({ paths, sys }) {
  const { backupTmp } = paths;
  const shared = path.basename(backupTmp).startsWith("job-") ? path.dirname(backupTmp) : backupTmp;
  if (!isRootOnly(shared)) return;
  for (const name of fs.readdirSync(shared).filter((entry) => WORK_RE.test(entry))) {
    const dir = path.join(shared, name);
    let owner;
    try {
      owner = JSON.parse(fs.readFileSync(path.join(dir, OWNER_FILE), "utf8"));
    } catch {
      continue; // of a restore, or it is just being made or removed
    }
    if (!stillRuns(owner)) removeWork(sys, dir);
  }
}

/** The last line is what the panel shows. @param {Context} ctx @param {Result} result */
function report({ sys }, { tables, changes }) {
  const { collations = 0, owners = 0, skipped = 0, schemas = 0, values = 0, moves = 0 } = changes;
  if (skipped > 0) sys.log(`${skipped} perintah tentang server atau nama database lama dilewati.`);
  const adjusted = [...(collations > 0 ? [`${collations} aturan urutan huruf disesuaikan`] : []), ...(owners > 0 ? [`${owners} baris pemilik dan hak akses dilewati`] : []), ...(schemas > 0 ? ["skema public yang sudah ada dipakai"] : []), ...(values > 0 ? [`${values} nilai kolom terhitung dihitung ulang oleh server`] : []), ...(moves > 0 ? [`${moves} nama database lama di dalam objek diganti`] : [])];
  sys.log(`Impor selesai: ${tables} tabel.${adjusted.length > 0 ? ` ${adjusted.join(", ")}.` : ""}`);
}

/** @param {Context} ctx @param {string} id @param {OpenFile} file @param {string} [actor] */
function importOpened(ctx, id, file, actor) {
  return run(ctx, id, { what: "impor", command: `import ${id} <berkas>` }, async (record, { work, requireTime }) => {
    const { kind, isPacked } = await kindOf(file, serviceOf(record.connection.engine));
    const read = () => (isPacked ? gunzipped(bytesOf(file)) : bytesOf(file));
    if (kind === "sql") return importSql(ctx, record, read, { work, requireTime, isFile: true, actor });
    if (!isPacked) return importArchive(ctx, record, pathOf(file.fd), { work, requireTime, isFile: true, actor });
    // pg_restore does not read it as a gzip file.
    const archive = path.join(work, "import.dump");
    await whileRoom(work, async (signal) => {
      for await (const chunk of read()) {
        signal.throwIfAborted();
        await fs.promises.appendFile(archive, chunk, { mode: 0o600 });
      }
    }, { what: "impor", requireTime });
    return importArchive(ctx, record, archive, { work, requireTime, isFile: true, actor });
  });
}

/**
 * Import a file of the owner of the server: SQL of PostgreSQL, MySQL or MariaDB, also in gzip, or an archive of pg_dump. The
 * file stays.
 * @param {Context} ctx in the space
 * @param {string} id
 * @param {string} file
 * @param {{ actor?: string }} [opts]
 * @throws {DeployError} and the apps have the database they had
 */
export async function importFile(ctx, id, file, { actor } = {}) {
  checkImport(ctx, id, null);
  await withFile(file, (opened) => importOpened(ctx, id, opened, actor));
}

/**
 * Import a file that the panel received. It is gone afterwards, whatever happens.
 * @param {Context} ctx in the space
 * @param {string} id
 * @param {string} upload
 * @param {{ actor?: string }} [opts]
 */
export async function importUpload(ctx, id, upload, { actor } = {}) {
  await withUpload(ctx, upload, async (opened) => {
    checkImport(ctx, id, null);
    await importOpened(ctx, id, opened, actor);
  });
}

/**
 * Copy a database of another server. Nothing changes there.
 * @param {Context} ctx in the space
 * @param {string} id
 * @param {Connection} source
 * @param {{ actor?: string }} [opts]
 */
export async function copyFrom(ctx, id, source, { actor } = {}) {
  checkImport(ctx, id, source);
  const { databaseSize, dumpDatabase } = dumpsOf(ctx);
  const space = connectionSpace(ctx.paths);
  await run(ctx, id, { what: "penyalinan", command: `copy ${id}` }, async (record, { work, requireTime }) => {
    const known = await databaseSize(ctx, space, source);
    const format = source.engine === "postgres" ? "pg-archive" : "sql";
    const { database, journal } = roomFor({ engine: source.engine, format, bytes: 0, known });
    const dump = known * DUMP_SIZE[format];
    requireRoom(work, dump + database + journal, "menyalin database", `salinan sementara sampai ${size(dump)}, database baru sekitar ${size(database)}`);
    ctx.sys.log(`Menyalin database sumber (${size(known)})…`);
    const file = path.join(work, "copy.dump");
    const { bytes, tables, warnings } = await whileRoom(work, (signal) => dumpDatabase(ctx, space, source, file, { signal, isCopy: true }), { what: "penyalinan", requireTime });
    for (const warning of warnings) ctx.sys.log(`! ${warning}`);
    ctx.sys.log(`✓ Database sumber disalin: ${tables} tabel, ${size(bytes)}`);
    if (format === "pg-archive") return importArchive(ctx, record, file, { work, requireTime, isFile: false, actor });
    return withFile(file, (opened) => importSql(ctx, record, () => bytesOf(opened), { work, requireTime, isFile: false, actor }));
  });
}
