// @ts-check
// The databases of one space with their connections: databases.json, one file per space (lib/spaces.js). Only the engine
// reads it; the passwords in it never go into an error, a log, or an argument of a command.
//
// A database moves to another space with the app that uses it (moveRecords), so two of these files change. What decides is
// one write of app.json: until then the record in the target, which has `arriving`, does not count, and from then on the
// one in the source does not. Whoever reads a list gets only what counts (isHere), so whenever this is cut off, a database
// is in exactly one space. settleMove takes away what is left; that has to be done before app.json says something else.
import fs from "node:fs";
import path from "node:path";
import { ENV_KEY_RE } from "./envfile.js";
import { DeployError, NotFoundError } from "./errors.js";
import { withLock } from "./lock.js";
import { NAME_RE } from "./manifest.js";
import { endMove, isRegistered, movingFrom } from "./registry.js";
import { connectionSpace, inSpace, ownerOf, readSpaces, spaceOf } from "./spaces.js";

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
 * @property {{ app: string, from: string }} [arriving] it comes along with this app from that space; see isHere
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

/** Every database that a record has, had, or is getting. @param {Database} database @returns {Connection[]} */
export function connectionsOf({ connection, previous, pending, switching = null }) {
  const { back } = switching ?? {};
  return [connection, ...previous.map((old) => old.connection), ...[pending, switching].filter((other) => other !== null), ...(back === undefined ? [] : [back.connection, ...back.previous.map((old) => old.connection)])];
}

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
  const { id, name, origin, connection, backup, connectionLimit, createdAt, links, previous, pending, switching = null, arriving } = database;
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
  if (arriving !== undefined && !(isObject(arriving) && typeof arriving.app === "string" && typeof arriving.from === "string")) return "pemindahan database tidak valid";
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
 * Does this record count in the space of these paths? Not while its app is on its way here, and not once an app of it has
 * left: the other space has the same record then. An app only leaves with every database that it is linked to. `moving_from`
 * does not count for the first: a version without databases that move takes it away at the next deployment.
 * @param {PlatformPaths} paths
 * @param {Database} database as it is stored
 */
function isHere(paths, { links, arriving }) {
  const own = connectionSpace(paths);
  if (arriving !== undefined && ownerOf(paths, arriving.app) !== own) return false;
  return !links.some(({ app }) => movingFrom(paths, app) === own && isElsewhere(paths, app));
}

/** What readDatabases returns of a file. @param {PlatformPaths} paths @param {Database[]} stored */
const shown = (paths, stored) => stored.filter((database) => isHere(paths, database)).map((database) => visible(paths, database));

/**
 * The databases of the space these paths belong to (spacePaths).
 * @param {PlatformPaths} paths
 * @returns {Database[]} no file = none
 * @throws {DeployError} like readFile
 */
export const readDatabases = (paths) => shown(paths, readFile(paths).databases);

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

/** Hold the lock of the list of one space. @template T @param {Context} ctx @param {() => Promise<T>} work @returns {Promise<T>} */
async function withList({ paths, sys }, work) {
  fs.mkdirSync(path.dirname(paths.databasesLock), { recursive: true, mode: 0o700 });
  const busy = () => "daftar database sedang diubah proses lain; coba lagi nanti";
  return withLock(paths.databasesLock, "database", { sys, waitMs: 10_000, busy }, work);
}

/**
 * Read, change, and write in one go: the terminal and panel jobs can write at the same time. Nothing is written when
 * `change` throws or its result is not valid.
 * @param {Context} ctx
 * @param {(list: Database[]) => Database[]} change gets what readDatabases returns
 * @returns {Promise<void>}
 */
export async function updateDatabases(ctx, change) {
  const { paths } = ctx;
  await withList(ctx, async () => {
    const file = readFile(paths);
    const before = JSON.stringify(file);
    const stored = new Map(file.databases.map((database) => [database.id, database]));
    // Once: app.json of an app can change meanwhile, and a record must not be in both halves or in none.
    const here = new Set(file.databases.filter((database) => isHere(paths, database)));
    const views = new Map([...here].map((database) => [database.id, visible(paths, database)]));
    const hiddenLinks = new Map([...here].map(({ id, links }) => [id, links.filter((link) => !views.get(id)?.links.includes(link))]));
    const changed = change([...views.values()]).map((database) => {
      const old = stored.get(database.id);
      if (old === undefined) return database;
      return { ...old, ...database, links: [...(hiddenLinks.get(database.id) ?? []), ...database.links] };
    });
    // Those that do not count here stay as they are: settleMove and dropStrays know when they can go.
    const databases = [...changed, ...file.databases.filter((database) => !here.has(database))];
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
  // Without app.json nobody knows any more which record of a move counts.
  try {
    await settleMove(ctx, app);
  } catch (error) {
    journal(ctx, `pemindahan ${app} belum dapat dirapikan: ${messageOf(error)}`);
    throw new DeployError("pemindahan aplikasi ini belum selesai dan belum dapat dirapikan; jalankan pemindahan sekali lagi, atau hubungi pengelola server");
  }
  await dropCopies(ctx, app);
  const names = databasesOfApp(ctx.paths, app).map(({ name }) => name);
  if (names.length > 0) await updateDatabases(ctx, (list) => list.map((database) => ({ ...database, links: database.links.filter((link) => link.app !== app) })));
  return names;
}

/** For the manager of the server only: it can name a file of another space. @param {Context} ctx @param {string} text */
const journal = ({ sys }, text) => void sys.run("logger", ["-t", "shiplite"], { input: `[database] ${text}\n` });
const messageOf = (/** @type {unknown} */ error) => (error instanceof Error ? error.message : String(error));

// ---- Moving an app with its databases -------------------------------------------------------

/** A free name for people: the same one, or with a number. @param {Set<string>} taken @param {string} wanted */
function freeName(taken, wanted) {
  let name = wanted;
  for (let number = 2; taken.has(name); number++) name = `${[...wanted].slice(0, MAX_NAME - 5).join("")}_${number}`;
  return name;
}

/** @param {Database} database @param {string} app */
const isLinked = ({ links }, app) => links.some((link) => link.app === app);

/**
 * Give an app to another space together with the databases it is linked to. The caller holds the lock of the app, so nobody
 * links or unlinks it meanwhile. Both lists are locked, always in the same order.
 * @param {Context} ctx in any space
 * @param {string} app
 * @param {{ from: string, to: string }} route
 * @param {(databases: Database[]) => void} check may refuse, by what the list of the source has now
 * @param {() => void} commit writes app.json (writeMove); when it throws, nothing has moved
 * @returns {Promise<{ from: string, to: string }[]>} names that were taken in the target, and what these databases are called there
 */
export async function moveRecords(ctx, app, { from, to }, check, commit) {
  await settleMove(ctx, app); // of an earlier move, which app.json is about to forget
  const source = inSpace(ctx, from);
  const target = inSpace(ctx, to);
  if (![source, target].some(({ paths }) => fs.existsSync(paths.databases))) {
    commit();
    return [];
  }
  const [first, second] = from < to ? [source, target] : [target, source];
  return withList(first, () =>
    withList(second, async () => {
      const databases = databasesOfApp(source.paths, app);
      check(databases);
      const before = readFile(target.paths);
      // A copy of a move that was cut off before it counted, and links from when an app of this name was in the target.
      const others = before.databases.filter(({ arriving }) => arriving?.app !== app).map((database) => (isLinked(database, app) ? { ...database, links: database.links.filter((link) => link.app !== app) } : database));
      const taken = new Set(shown(target.paths, others).map(({ name }) => name));
      /** @type {{ from: string, to: string }[]} */
      const renamed = [];
      const arrivals = databases.map((database) => {
        const name = freeName(taken, database.name);
        taken.add(name);
        if (name !== database.name) renamed.push({ from: database.name, to: name });
        return { ...database, name, links: database.links.filter((link) => link.app === app), arriving: { app, from } };
      });
      const after = { ...before, databases: [...others, ...arrivals] };
      const problem = listProblem(after.databases);
      if (problem !== null) throw new DeployError(problem);
      const isChanged = JSON.stringify(after) !== JSON.stringify(before);
      if (isChanged) writeFile(target.paths, after);
      try {
        commit();
      } catch (error) {
        // The copies do not count and the next move replaces them, but they hold passwords.
        try {
          if (isChanged && ownerOf(ctx.paths, app) !== to) writeFile(target.paths, before);
        } catch {
          // dropStrays does it at night
        }
        throw error;
      }
      return renamed;
    }),
  );
}

/**
 * Take away what moveRecords left once the app is in its new space: the mark on the records there, then the records in the
 * space it came from. Can be repeated. Has to be done before app.json forgets the move (finishMove, another move, removal).
 * The caller holds the lock of the app.
 * @param {Context} ctx in any space
 * @param {string} app
 */
export async function settleMove(ctx, app) {
  const from = movingFrom(ctx.paths, app);
  const to = ownerOf(ctx.paths, app);
  if (from === null || to === null || from === to) return;
  // First: as long as the source has them too, app.json hides them there.
  await repair(inSpace(ctx, to), (databases) =>
    databases.map((database) => {
      const { arriving, ...record } = database;
      return arriving?.app === app ? record : database;
    }),
  );
  if (!readSpaces(ctx.paths).some(({ id }) => id === from)) return;
  const source = inSpace(ctx, from);
  await repair(source, (databases) => databases.filter((database) => !isLinked(database, app) || isHere(source.paths, database)));
}

/** The end of a move, in app.json too. The caller holds the lock of the app. @param {Context} ctx in any space @param {string} app */
export async function finishMove(ctx, app) {
  await settleMove(ctx, app);
  endMove(ctx.paths, app);
}

/** Change the stored list of one space, also what does not count there. @param {Context} ctx in that space @param {(databases: Database[]) => Database[]} edit */
async function repair(ctx, edit) {
  const { paths } = ctx;
  const { databases } = readFile(paths);
  // And no lock is needed on a server without databases.
  if (JSON.stringify(edit(databases)) === JSON.stringify(databases)) return;
  await withList(ctx, async () => {
    const file = readFile(paths);
    writeFile(paths, { ...file, databases: edit(file.databases) });
  });
}

/**
 * Before an app is removed: a later app of this name must not bring back a copy that never counted.
 * @param {Context} ctx in any space
 * @param {string} app
 */
async function dropCopies(ctx, app) {
  for (const { id } of readSpaces(ctx.paths)) {
    const own = inSpace(ctx, id);
    try {
      await repair(own, (databases) => databases.filter((database) => database.arriving?.app !== app || isHere(own.paths, database)));
    } catch (error) {
      // Of another space, so it does not stop this one.
      journal(ctx, `salinan dari pemindahan ${app} di ruang ${id} belum dapat dibuang: ${messageOf(error)}`);
    }
  }
}

/**
 * Take off this list what a move left that was cut off and not asked for again.
 * - A copy that never counted, because its app is not here: it holds passwords. When the app is here it is the record in use,
 *   and only its mark goes; settleMove does that, unless a version without databases that move has ended the move.
 * - The record that such a version left in the space that the app has left. The other one has to be there, and to know every
 *   database of this one: that version may have restored it meanwhile, and without a record a database stays forever. Only
 *   the password may differ, because Shiplite can always set a new one.
 * @param {Context} ctx
 */
export async function dropStrays(ctx) {
  const { paths } = ctx;
  const own = connectionSpace(paths);
  /** What only the record here knows, by id. @type {Map<string, string>} */
  const kept = new Map();
  /** Is it in the list of the space that one of its apps is in by now? @param {Database} database */
  const isLeftBehind = (database) =>
    database.links.some(({ app }) => {
      const now = isRegistered(paths, app) ? ownerOf(paths, app) : null;
      if (now === null || now === own || movingFrom(paths, app) === own || !readSpaces(paths).some((space) => space.id === now)) return false;
      try {
        const other = readDatabases(inSpace(ctx, now).paths).find(({ id }) => id === database.id);
        if (other === undefined) return false;
        const known = connectionsOf(other);
        const only = connectionsOf(database).filter((one) => !known.some((two) => sameDatabase(one, two) && one.user === two.user));
        if (only.length > 0) kept.set(database.id, `${[...new Set(only.map((one) => one.database))].join(", ")} (ruang ${own}, aplikasinya di ruang ${now})`);
        return only.length === 0;
      } catch {
        return false; // not certain, so it stays
      }
    });
  // A move holds this lock from before it writes the copy until it counts.
  await repair(ctx, (databases) =>
    databases.flatMap((database) => {
      const { arriving, ...record } = database;
      if (arriving === undefined) return isLeftBehind(database) ? [] : [database];
      const now = isRegistered(paths, arriving.app) ? ownerOf(paths, arriving.app) : undefined;
      // Here, and the move is not going on. An app of which the space cannot be read may have moved.
      if (now === own) return [movingFrom(paths, arriving.app) === null ? record : database];
      return now === null ? [database] : [];
    }),
  );
  for (const [id, what] of kept) journal(ctx, `catatan ${id} yang tertinggal dari pemindahan tidak dibuang, karena hanya catatan itu yang mengenal database ${what}`);
}
