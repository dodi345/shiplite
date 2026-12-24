// @ts-check
// The databases of one space with their connections: databases.json, one file per space (lib/spaces.js). Only the engine
// reads it; the passwords in it never go into an error, a log, or an argument of a command.
import fs from "node:fs";
import path from "node:path";
import { ENV_KEY_RE } from "./envfile.js";
import { DeployError, NotFoundError } from "./errors.js";
import { withLock } from "./lock.js";
import { NAME_RE } from "./manifest.js";
import { connectionSpace, spaceOf } from "./spaces.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./system.js").System} System */
/** @typedef {{ paths: PlatformPaths, sys: System }} Context */

/**
 * @typedef {object} Connection
 * @property {"postgres" | "mariadb" | "mysql"} engine what the server is
 * @property {string} host
 * @property {number} port
 * @property {string} database the real name on the server
 * @property {string} user
 * @property {string} password
 * @property {"off" | "verify" | "unverified"} tls
 * @property {string | null} ca certificate (PEM) to check the server with; null = those of the system
 * @property {string} options what follows "?" in the address, such as "schema=public"; "" = nothing
 */

/** @typedef {"connection" | "host" | "port" | "database" | "user" | "password" | "url"} Part what a variable holds */
/** @typedef {{ name: string, part: Part, scheme?: string }} Variable scheme: start of the address, or the word in a variable with part "connection" */
/** @typedef {{ app: string, variables: Variable[] }} Link */

/**
 * What a process is working on. lib/db-admin.js finishes it when that process is gone.
 * @typedef {Connection & { maker?: ReturnType<typeof import("./lock.js").thisProcess> | null, removing?: boolean, kept?: string }} Pending
 *   removing: its user wanted it gone; otherwise it never was finished. kept: why the server did not drop it, so that only
 *   its user can remove it again or forget it
 */
/**
 * What a process works on beside the database in use, which stays usable. lib/db-switch.js finishes it when that process is
 * gone. Not in `pending`: a version that does not know this would then drop or mark the database in use.
 * @typedef {Connection & { maker: ReturnType<typeof import("./lock.js").thisProcess> | null, kind: "restore" | "password", made?: boolean, back?: Pick<Database, "connection" | "previous">, left?: string[] }} Switching
 *   the database (restore) or the password that comes in place of the one in `connection`. The same as `connection`: the
 *   list uses it already, and the apps are getting it. made: the database is there and is ours; without it, one of that name
 *   with something in it is somebody else's. back: an app did not run with it, so all go back to this, whatever `connection`
 *   says by now. left: only these apps still have to get the values; missing = nobody knows, so all
 */
/**
 * @typedef {object} Database
 * @property {string} id "d" + 8 lowercase letters or digits
 * @property {string} name shown to people; the real name is connection.database
 * @property {"created" | "connected"} origin created: made by Shiplite on this server; connected: made by somebody else
 * @property {Connection} connection
 * @property {boolean} backup
 * @property {number | null} connectionLimit null for a connected database
 * @property {string} createdAt ISO UTC
 * @property {Link[]} links
 * @property {{ connection: Connection, until: string }[]} previous databases it had before, kept until that time
 * @property {Pending | null} pending being made or removed, or it could not be removed; not in use by any app
 * @property {Switching | null} [switching] missing = null: written by a version without it
 */

const VERSION = 1;
const MAX_NAME = 48;
const PARTS = ["connection", "host", "port", "database", "user", "password", "url"];
/** What the servers of Shiplite allow altogether. */
const MAX_LIMIT = 40;

/** @param {unknown} value @returns {value is Record<string, any>} */
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
/** @param {unknown} value */
const isTime = (value) => typeof value === "string" && !Number.isNaN(Date.parse(value));
/** @param {unknown} value */
const isLine = (value) => typeof value === "string" && !/\p{Cc}/u.test(value);

/**
 * The first thing wrong with a connection; null = it can be stored. Says the field, never what is in it.
 * @param {unknown} connection
 * @returns {string | null}
 */
function connectionProblem(connection) {
  if (!isObject(connection)) return "koneksi tidak valid";
  const { engine, port, tls, ca } = connection;
  if (!["postgres", "mariadb", "mysql"].includes(engine)) return "jenis database tidak dikenal";
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "port database harus 1 sampai 65535";
  for (const [key, what] of /** @type {const} */ ([["host", "alamat"], ["database", "nama database"], ["user", "nama pengguna"]])) {
    if (!isLine(connection[key]) || connection[key] === "") return `${what} harus satu baris dan tidak kosong`;
  }
  if (!isLine(connection.password)) return "kata sandi harus satu baris";
  if (!isLine(connection.options)) return "tambahan alamat harus satu baris";
  if (!["off", "verify", "unverified"].includes(tls)) return "pilihan enkripsi tidak dikenal";
  if (ca !== null && typeof ca !== "string") return "sertifikat harus teks";
  return null;
}

/** @param {unknown} previous @returns {previous is { connection: unknown, until: string }[]} the connections are not checked */
const isPreviousList = (previous) => Array.isArray(previous) && previous.every((old) => isObject(old) && isTime(old.until));

/** @param {Connection} a @param {Connection} b */
export const sameDatabase = (a, b) => a.host === b.host && a.port === b.port && a.database === b.database;
/** @param {Connection} a @param {Connection} b */
export const sameConnection = (a, b) => sameDatabase(a, b) && a.user === b.user && a.password === b.password;

/** @param {unknown} link @returns {string | null} */
function linkProblem(link) {
  if (!isObject(link) || typeof link.app !== "string" || !NAME_RE.test(link.app) || !Array.isArray(link.variables)) return "tautan aplikasi tidak valid";
  const valid = link.variables.every(
    (variable) => isObject(variable) && typeof variable.name === "string" && ENV_KEY_RE.test(variable.name) && PARTS.includes(variable.part) && (variable.scheme === undefined || isLine(variable.scheme)),
  );
  return valid ? null : `variabel database untuk aplikasi "${link.app}" tidak valid`;
}

/**
 * The first thing wrong with a database; null = it can be stored. Never holds a value of the connection.
 * @param {unknown} database
 * @returns {string | null}
 */
function databaseProblem(database) {
  if (!isObject(database)) return "isi database tidak valid";
  const { id, name, origin, connection, backup, connectionLimit, createdAt, links, previous, pending, switching = null } = database;
  if (typeof id !== "string" || !/^d[a-z0-9]{8}$/.test(id)) return "id database tidak valid";
  if (!isLine(name) || name !== name.trim() || name === "" || [...name].length > MAX_NAME) return `nama database: 1–${MAX_NAME} karakter dalam satu baris`;
  if (origin !== "created" && origin !== "connected") return "asal database tidak dikenal";
  if (typeof backup !== "boolean") return "backup harus true atau false";
  if (connectionLimit !== null && !(Number.isInteger(connectionLimit) && connectionLimit >= 1 && connectionLimit <= MAX_LIMIT)) {
    return `batas koneksi harus 1 sampai ${MAX_LIMIT}, atau null`;
  }
  if (!isTime(createdAt)) return "createdAt database bukan waktu yang valid";
  if (!Array.isArray(links)) return "tautan aplikasi tidak valid";
  if (!isPreviousList(previous)) return "daftar database sebelumnya tidak valid";
  if (switching !== null && !["restore", "password"].includes(switching?.kind)) return "pergantian database tidak valid";
  const { back, left = [] } = switching ?? {};
  if (!Array.isArray(left) || !(back === undefined || (isObject(back) && isPreviousList(back.previous)))) return "pergantian database tidak valid";
  const connections = [
    connection,
    ...previous.map((old) => old.connection),
    ...[pending, switching].filter((other) => other !== null),
    ...(back === undefined ? [] : [back.connection, ...back.previous.map((/** @type {any} */ old) => old.connection)]),
  ];
  return [...links.map(linkProblem), ...connections.map(connectionProblem)].find((problem) => problem !== null) ?? null;
}

/**
 * @param {unknown[]} databases
 * @returns {string | null}
 */
function listProblem(databases) {
  const problem = databases.map(databaseProblem).find((found) => found !== null);
  if (problem !== undefined) return problem;
  const list = /** @type {Database[]} */ (databases);
  if (new Set(list.map(({ id }) => id)).size !== list.length) return "dua database memiliki id yang sama";
  const used = new Set();
  for (const { app, variables } of list.flatMap(({ links }) => links)) {
    for (const { name } of variables) {
      if (used.has(`${app} ${name}`)) return `variabel ${name} aplikasi "${app}" diatur dua kali`;
      used.add(`${app} ${name}`);
    }
  }
  return null;
}

/**
 * Content of databases.json. Fields this version does not know are kept when it is written.
 * @param {PlatformPaths} paths
 * @returns {{ version: number, databases: Database[] }}
 * @throws {DeployError} broken, unreadable, or of a later version; the message names the file and none of its content
 */
function readFile(paths) {
  const broken = (/** @type {string} */ why) => new DeployError(`daftar database rusak: ${paths.databases} ${why}; perbaiki isinya`);
  let text;
  try {
    text = fs.readFileSync(paths.databases, "utf8");
  } catch (error) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (error);
    if (code === "ENOENT") return { version: VERSION, databases: [] };
    throw broken(`tidak dapat dibaca (${code})`);
  }
  /** @type {unknown} */
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    // The message of JSON.parse quotes the text, and with it possibly a password.
    throw broken("bukan JSON");
  }
  if (!isObject(raw)) throw broken("tidak berisi daftar database");
  if (raw.version !== VERSION) throw new DeployError(`versi ${paths.databases} tidak dikenal Shiplite ini; pasang versi Shiplite yang lebih baru`);
  if (!Array.isArray(raw.databases)) throw broken("tidak berisi daftar database");
  const problem = listProblem(raw.databases);
  if (problem !== null) throw broken(`tidak valid (${problem})`);
  return /** @type {{ version: number, databases: Database[] }} */ (raw);
}

/**
 * Is this app in another space than the one of these paths? Such a link is left over from an app that was removed and
 * registered again elsewhere, and its name is none of the business of this space. No when the space of the app cannot
 * be determined: the link was made here, and hiding it would let the database be removed.
 * @param {PlatformPaths} paths
 * @param {string} app
 */
function isElsewhere(paths, app) {
  try {
    return spaceOf(paths, app) !== connectionSpace(paths);
  } catch (error) {
    if (error instanceof DeployError) return false;
    throw error;
  }
}

/** @param {PlatformPaths} paths @param {Database} database @returns {Database} */
const visible = (paths, database) => ({ ...database, links: database.links.filter(({ app }) => !isElsewhere(paths, app)) });

/**
 * The databases of the space these paths belong to (spacePaths).
 * @param {PlatformPaths} paths
 * @returns {Database[]} no file = none
 * @throws {DeployError} like readFile
 */
export const readDatabases = (paths) => readFile(paths).databases.map((database) => visible(paths, database));

/**
 * @param {PlatformPaths} paths
 * @param {string} id
 * @returns {Database}
 * @throws {NotFoundError} not in this space, whether or not it is in another one
 */
export function requireDatabase(paths, id) {
  const database = readDatabases(paths).find((item) => item.id === id);
  if (database === undefined) throw new NotFoundError("database tidak ditemukan");
  return database;
}

/**
 * Read, change, and write in one go: the terminal and panel jobs can write at the same time. Nothing is written when
 * `change` throws or its result is not valid.
 * @param {Context} ctx
 * @param {(list: Database[]) => Database[]} change gets what readDatabases returns
 * @returns {Promise<void>}
 */
export async function updateDatabases(ctx, change) {
  const { paths, sys } = ctx;
  fs.mkdirSync(path.dirname(paths.databasesLock), { recursive: true, mode: 0o700 });
  const busy = () => "daftar database sedang diubah proses lain; coba lagi nanti";
  await withLock(paths.databasesLock, "database", { sys, waitMs: 10_000, busy }, async () => {
    const file = readFile(paths);
    const before = JSON.stringify(file);
    const stored = new Map(file.databases.map((database) => [database.id, database]));
    const databases = change(file.databases.map((database) => visible(paths, database))).map((database) => {
      const old = stored.get(database.id);
      if (old === undefined) return database;
      return { ...old, ...database, links: [...old.links.filter(({ app }) => isElsewhere(paths, app)), ...database.links] };
    });
    const problem = listProblem(databases);
    if (problem !== null) throw new DeployError(problem);
    const after = { ...file, databases };
    if (JSON.stringify(after) !== before) writeFile(paths, after);
  });
}

/** @param {PlatformPaths} paths @param {{ version: number, databases: Database[] }} file */
function writeFile(paths, file) {
  fs.mkdirSync(path.dirname(paths.databases), { recursive: true, mode: 0o700 });
  const tmp = `${paths.databases}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, paths.databases);
  } finally {
    // A full disk must not leave half a file with passwords behind.
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * @param {PlatformPaths} paths
 * @param {string} app
 * @returns {Database[]} none for an app of another space
 */
export const databasesOfApp = (paths, app) => readDatabases(paths).filter(({ links }) => links.some((link) => link.app === app));

/**
 * Variables of an app that only its databases may set.
 * @param {PlatformPaths} paths those of the space of the app
 * @param {string} app
 * @returns {Map<string, string>} variable → id of the database
 */
export function lockedVariables(paths, app) {
  return new Map(
    databasesOfApp(paths, app).flatMap(({ id, links }) =>
      links.filter((link) => link.app === app).flatMap(({ variables }) => variables.map(({ name }) => /** @type {const} */ ([name, id]))),
    ),
  );
}

/**
 * Refuse a change of variables that a database sets.
 * @param {PlatformPaths} paths those of the space of the app
 * @param {string} app
 * @param {string[]} variables
 * @param {string} [except] id of the database that may change them
 * @throws {DeployError}
 */
export function refuseLocked(paths, app, variables, except) {
  const locked = lockedVariables(paths, app);
  for (const variable of variables) {
    const id = locked.get(variable);
    if (id !== undefined && id !== except) throw new DeployError(`variabel ${variable} diatur oleh database "${requireDatabase(paths, id).name}"; ubah di halaman Database`);
  }
}

/**
 * Take an app that is about to be removed off all databases of its space.
 * @param {Context} ctx in the space of the app
 * @param {string} app
 * @returns {Promise<string[]>} names of the databases it used
 */
export async function releaseApp(ctx, app) {
  const names = databasesOfApp(ctx.paths, app).map(({ name }) => name);
  if (names.length > 0) await updateDatabases(ctx, (list) => list.map((database) => ({ ...database, links: database.links.filter((link) => link.app !== app) })));
  return names;
}
