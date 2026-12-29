// @ts-check
// Databases of a space: made on this server or connected, and linked to apps, whose variables they then set. ctx.paths are
// always those of the space (inSpace), except where a manager works on all of them.
//
// Locks, always in this order: the app (withAppLock; one, or those of one database in alphabetical order), the creation of
// databases on this server (inside createDatabase), then the list of databases (updateDatabases). The last one is held only
// to read, change and write databases.json, never while SQL runs or an app restarts. It is one per space: a name that must
// be free on the whole server is up to createDatabase.
//
// The list is written before what it describes: a database as `pending` before it is made, a link before the variables in
// .env. So a process that dies in between leaves what pruneDatabases can finish or take back.
// Another database or password for a record is in db-switch.js.
import crypto from "node:crypto";
import fs from "node:fs";
import { agentLog, readText, restartChanged, writeEnv } from "./agent.js";
import { readBackupState } from "./backup.js";
import { connectionsOf, databasesOfApp, dropStrays, readDatabases, refuseLocked, sameConnection, sameDatabase, updateDatabases } from "./databases.js";
import { readConnection } from "./db-run.js";
import { newerTools, requireEngine, serviceDetails, serviceLabel, services } from "./db-service.js";
import { isLocal, refuseKnown, refuseOtherLogins, refuseShared, refuseUsedElsewhere, usersOnServer } from "./db-shared.js";
import { createDatabase, databaseStats, dropDatabase, freeDatabaseName, setConnectionLimit } from "./db-sql.js";
import { SCHEME_RE, variableValues } from "./db-variables.js";
import { APP_LOCK_WAIT_MS, withAppLock } from "./deploy.js";
import { ENV_KEY_RE, envValue, formatEnvLine, setEnvValue, unsetEnvValue } from "./envfile.js";
import { DeployError, NotFoundError } from "./errors.js";
import { stillRuns, thisProcess } from "./lock.js";
import { appPaths, isRegistered } from "./registry.js";
import { requireDiskRoom } from "./space-units.js";
import { appsHere, connectionSpace, inFrozenSpace, inSpace, inSpaceOf, knownFrozen, ownerOf, readSpaces, requireActive } from "./spaces.js";
import { must } from "./system.js";
import { hasDatabaseUnits, writeDatabaseUnits } from "./workers.js";

/** @typedef {import("./agent.js").AgentContext} AgentContext */
/** @typedef {import("./agent.js").EnvRestart} EnvRestart */
/** @typedef {import("./databases.js").Connection} Connection */
/** @typedef {import("./databases.js").Database} Database */
/** @typedef {import("./databases.js").Variable} Variable */
/** @typedef {import("./databases.js").Context} Context */
/**
 * @typedef {object} DatabaseView
 * @property {string} id
 * @property {string} name
 * @property {Database["origin"]} origin
 * @property {Connection["engine"]} engine
 * @property {string} host
 * @property {number} port
 * @property {string} database
 * @property {string} user
 * @property {boolean} local host is this server
 * @property {Connection["tls"]} tls
 * @property {boolean} backup
 * @property {number | null} connectionLimit
 * @property {number | null} connections null = unknown
 * @property {number | null} bytes null = unknown
 * @property {string} createdAt
 * @property {Database["links"]} links
 * @property {{ database: string, server: string, until: string, keptFor?: string[] }[]} previous what it had before and can go
 *   back to; oldest last. Two on different servers can have one name: `until` says which one. server: host:port. keptFor: its time is over, so nobody can go back to it, but these apps still have its user in .env; one of another
 *   space is not named, so an empty list means: only such apps
 * @property {import("./backup.js").DatabaseBackupResult | null} lastBackup null = never backed up
 * @property {string[]} [unlinkedUsers] made here only: apps that are not linked, but may use it or one before it, so they stop
 *   working when it is removed
 * @property {string} [removalProblem] why it is still there although it had to go; it can only be removed again or forgotten
 */
/**
 * What a manager may see of the databases of others.
 * @typedef {Omit<DatabaseView, "host" | "port" | "user" | "database" | "links" | "previous" | "lastBackup"> & { links: { app: string }[], lastBackup: { ok: boolean, at: string } | null }} ManagedView
 */
/** @typedef {{ app?: unknown, variables?: unknown, replace?: boolean, actor?: string }} LinkRequest replace: also over variables that have another value */
/** @typedef {{ database: DatabaseView, restart: EnvRestart | null }} Changed restart null = no app had to restart */

/** Connections at the same time for one database, of the 40 the server allows (lib/db-service.js). */
const DEFAULT_LIMIT = 15;
const MAX_VARIABLES = 200;
const MAX_NAME = 48;
const PARTS = ["connection", "host", "port", "database", "user", "password", "url"];
const LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789";

const newId = () => `d${Array.from({ length: 8 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join("")}`;
const notFound = () => new NotFoundError("database tidak ditemukan");
/** @param {unknown} error */
export const messageOf = (error) => (error instanceof Error ? error.message : String(error));
/** @param {Database} database */
const appsOf = ({ links }) => links.map(({ app }) => app).join(", ");

// ---- What a request has ---------------------------------------------------------------------

/** @param {unknown} name shown to people @returns {string} */
export function displayName(name) {
  const text = typeof name === "string" ? name.trim() : "";
  if (text === "" || [...text].length > MAX_NAME || /\p{Cc}/u.test(text)) throw new DeployError(`nama database: 1 sampai ${MAX_NAME} karakter dalam satu baris`);
  return text;
}

/** @param {unknown} backup @returns {boolean} */
function backupChoice(backup) {
  if (typeof backup !== "boolean") throw new DeployError("backup harus true atau false");
  return backup;
}

/** @param {unknown} input @returns {Variable[]} */
function readVariables(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > MAX_VARIABLES) throw new DeployError(`pilih 1 sampai ${MAX_VARIABLES} variabel untuk database ini`);
  const variables = input.map((item) => {
    const { name, part, scheme } = item ?? {};
    if (typeof name !== "string" || name.length > 128 || !ENV_KEY_RE.test(name)) throw new DeployError("nama variabel: huruf, angka, atau _, dan tidak diawali angka");
    if (!PARTS.includes(part)) throw new DeployError(`isi variabel ${name} tidak dikenal`);
    if (scheme === undefined) return { name, part };
    if (!["connection", "url"].includes(part) || typeof scheme !== "string" || !SCHEME_RE.test(scheme)) throw new DeployError(`awalan alamat untuk variabel ${name} tidak sah`);
    return { name, part, scheme };
  });
  if (new Set(variables.map(({ name }) => name)).size !== variables.length) throw new DeployError("satu variabel hanya boleh dipilih satu kali");
  return variables;
}

/** An app of this space; the panel app is none. @param {Context} ctx @param {unknown} app @returns {string} */
function requireOwnApp({ paths }, app) {
  if (typeof app !== "string" || !isRegistered(paths, app) || ownerOf(paths, app) !== connectionSpace(paths)) throw new NotFoundError("aplikasi tidak terdaftar");
  return app;
}

/** The app and variables that a new database is for; null = none yet. @param {Context} ctx @param {LinkRequest} request */
function readTarget(ctx, { app, variables }) {
  return (app ?? null) === null ? null : { app: requireOwnApp(ctx, app), variables: readVariables(variables) };
}

/**
 * Why a database is still there although it had to go. null = it did not have to, or somebody works on it. After a removal
 * that stopped halfway its user may be locked out already.
 * @param {Database} database
 */
function removalProblem({ pending }) {
  if (pending === null || stillRuns(pending.maker)) return null;
  return pending.kept ?? (pending.removing ? "penghapusannya belum selesai" : null);
}

/** Shown to its space. One that is being made or removed right now is not. @param {Database} database */
const isShown = (database) => database.pending === null || removalProblem(database) !== null;

/** @param {Database[]} list @param {string} id @returns {Database} */
function shownIn(list, id) {
  const database = list.find((item) => item.id === id);
  if (database === undefined || !isShown(database)) throw notFound();
  return database;
}

/** One that can be used. @param {Database[]} list @param {string} id @returns {Database} */
export function readyIn(list, id) {
  const database = shownIn(list, id);
  if (database.pending !== null) throw new DeployError(`database "${database.name}" hanya dapat dihapus sekali lagi atau dilupakan: ${removalProblem(database)}`);
  return database;
}

/** @param {Context} ctx @param {string} id */
export const requireReady = ({ paths }, id) => readyIn(readDatabases(paths), id);

/** @param {Database[]} list @param {string} id @param {Partial<Database>} patch */
export const patched = (list, id, patch) => list.map((database) => (database.id === id ? { ...database, ...patch } : database));

/** Why nobody else may change it now. @param {Database} database */
export const switchingNow = ({ name }) => new DeployError(`database "${name}" sedang dipulihkan, diganti, atau diberi kata sandi baru; coba lagi setelah selesai`);

/** Does a process that runs give it another database or password now? @param {Database} database */
export const isSwitching = ({ switching = null }) => switching !== null && stillRuns(switching.maker);

/**
 * Is the connection of this database about to change, or can it still go back to the one before? While a restore only fills
 * its new database, it is not.
 * @param {Database} database
 */
const isMoving = (database) => {
  const { connection, switching } = database;
  return isSwitching(database) && !!switching && (switching.kind === "password" || switching.back !== undefined || sameConnection(connection, switching));
};

/** Is this process the one that makes or removes it? @param {Database} database */
function isClaimed({ pending }) {
  const { pid, start } = thisProcess();
  return pending?.maker?.pid === pid && pending.maker.start === start;
}

/** One that this process is making, inside a change of the list. @param {Database[]} list @param {string} id @returns {Database} */
function madeIn(list, id) {
  const database = list.find((item) => item.id === id);
  if (database === undefined || !isClaimed(database)) throw notFound();
  return database;
}

/** What this process was making or removing is gone. @param {Context} ctx @param {string} id */
const forgetClaimed = (ctx, id) => updateDatabases(ctx, (list) => list.filter((database) => database.id !== id || !isClaimed(database)));

/**
 * What this process was making or removing is still there. Whoever comes next may try, also while this process still runs.
 * @param {Context} ctx
 * @param {string} id
 * @param {string} [kept] why the server keeps it: then only its user can decide what to do
 */
const giveBack = (ctx, id, kept) =>
  updateDatabases(ctx, (list) =>
    list.map((database) => (database.id === id && database.pending !== null && isClaimed(database) ? { ...database, pending: { ...database.pending, maker: null, kept } } : database)),
  );

/** @param {Database[]} list @param {string} name @param {string} id of the database that is to have this name */
function refuseName(list, name, id) {
  if (list.some((database) => database.name === name && database.id !== id)) throw new DeployError(`nama "${name}" sudah dipakai database lain di ruang ini; pilih nama lain`);
}

/** The wanted name, or when this space has that already the real one, with a number if need be. @param {Database[]} list @param {string} wanted @param {string} real */
function freeDisplayName(list, wanted, real) {
  const taken = new Set(list.map(({ name }) => name));
  let name = taken.has(wanted) ? real : wanted;
  for (let number = 2; taken.has(name); number++) name = `${real.slice(0, MAX_NAME - 5)}_${number}`;
  return name;
}

/** Is it installed and running? @param {Context} ctx @param {import("./db-service.js").ServiceEngine} engine */
export function requireService(ctx, engine) {
  const service = services(ctx).find((item) => item.engine === engine);
  const label = serviceLabel(engine);
  if (service?.state === "absent") throw new DeployError(`${label} belum terpasang di server ini; minta pengelola server memasangnya di halaman Database`);
  if (service?.state === "blocked") throw new DeployError(`${label} tidak dapat dipakai: ${service.problem}`);
  if (!service?.running) throw new DeployError(`${label} tidak berjalan; minta pengelola server memeriksanya di halaman Database`);
}

// ---- What a caller sees ---------------------------------------------------------------------

/** Apps of this space with this text in .env, and those of which .env cannot be read. @param {Context} ctx @param {string} text */
export const appsWith = ({ paths }, text) =>
  appsHere(paths).filter((app) => {
    try {
      return fs.readFileSync(appPaths(paths, app).env, "utf8").includes(text);
    } catch (error) {
      return /** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT";
    }
  });

/**
 * Apps that may use a database made here, such as one that kept its values when it was unlinked.
 * @param {Context} ctx
 * @param {Connection} connection
 */
export const usersOf = (ctx, { user }) => appsWith(ctx, user);

/** Apps of this space that may use any of the databases of a record: in use, before it, or part of a switch. @param {Context} ctx @param {Database} database */
export const usersOfRecord = (ctx, database) => (database.origin === "created" ? [...new Set(connectionsOf(database).flatMap((one) => usersOf(ctx, one)))].sort() : []);

/** @param {Connection} connection */
export const serverOf = ({ host, port }) => `${host.includes(":") ? `[${host}]` : host}:${port}`;

/**
 * @param {Context} ctx
 * @param {Database[]} databases
 * @returns {DatabaseView[]}
 */
function viewsOf(ctx, databases) {
  const made = databases.filter(({ origin }) => origin === "created");
  const stats = made.length === 0 ? new Map() : databaseStats(ctx, made.map(({ connection }) => connection));
  const now = ctx.sys.now().getTime();
  const backups = databases.length === 0 ? {} : (readBackupState(ctx.paths).databases ?? {});
  return databases.map((record) => {
    const { id, name, origin, connection, backup, connectionLimit, createdAt, links } = record;
    const previous = [...record.previous]
      .sort((a, b) => Date.parse(b.until) - Date.parse(a.until))
      .flatMap(({ connection: old, until }) => {
        if (Date.parse(until) > now) return [{ database: old.database, server: serverOf(old), until }];
        const { here, elsewhere } = origin === "created" ? usersOnServer(ctx, old) : { here: [], elsewhere: [] };
        return here.length + elsewhere.length > 0 ? [{ database: old.database, server: serverOf(old), until, keptFor: here }] : [];
      });
    const { engine, host, port, database, user, tls } = connection;
    const { bytes = null, connections = null } = (origin === "created" ? stats.get(user) : null) ?? {};
    const local = origin === "created" || isLocal(host);
    const users = origin === "created" ? [connection, ...record.previous.map((old) => old.connection)].flatMap((one) => usersOf(ctx, one)) : [];
    const unlinkedUsers = [...new Set(users)].filter((app) => !links.some((link) => link.app === app)).sort();
    const problem = removalProblem(record);
    return { id, name, origin, engine, host, port, database, user, local, tls, backup, connectionLimit, connections, bytes, createdAt, links, previous, lastBackup: backups[id] ?? null, ...(unlinkedUsers.length > 0 && { unlinkedUsers }), ...(problem !== null && { removalProblem: problem }) };
  });
}

/** @param {DatabaseView} view @returns {ManagedView} */
const managed = ({ host: _host, port: _port, user: _user, database: _database, previous: _previous, links, lastBackup, ...view }) => ({
  ...view,
  links: links.map(({ app }) => ({ app })),
  lastBackup: lastBackup && { ok: lastBackup.ok, at: lastBackup.at },
});

/** @param {Context} ctx @returns {DatabaseView[]} */
export const list = (ctx) => viewsOf(ctx, readDatabases(ctx.paths).filter(isShown));

/** @param {Context} ctx @param {string} id @returns {DatabaseView} */
export function get(ctx, id) {
  const [view] = viewsOf(ctx, [shownIn(readDatabases(ctx.paths), id)]);
  return /** @type {DatabaseView} */ (view);
}

/**
 * Ask every space the same. A list that cannot be read is logged, and does not hold up the other spaces.
 * @template T
 * @param {Context} ctx
 * @param {(own: Context, id: string) => T[]} ask
 */
function askSpaces(ctx, ask) {
  /** @type {{ id: string, name: string }[]} */
  const unreadable = [];
  const found = readSpaces(ctx.paths).flatMap(({ id, name }) => {
    try {
      return ask(inSpace(ctx, id), id);
    } catch (error) {
      if (!(error instanceof DeployError)) throw error;
      ctx.sys.log(`! database ruang ${id} tidak dapat dibaca: ${error.message}`);
      unreadable.push({ id, name });
      return [];
    }
  });
  return { found, unreadable };
}

/**
 * For managers: the services with their numbers, the databases of every space, and which tools for a newer PostgreSQL are there.
 * @param {Context} ctx
 * @returns {{ services: import("./db-service.js").ServiceDetail[], databases: (ManagedView & { space: string })[], tools: ReturnType<typeof newerTools>, unreadable?: string[] }}
 *   unreadable: ids of the spaces whose databases are missing here
 */
export function overview(ctx) {
  const { found, unreadable } = askSpaces(ctx, (own, space) => list(own).map((view) => ({ ...managed(view), space })));
  return { services: serviceDetails(ctx), databases: found, tools: newerTools(ctx.paths), ...(unreadable.length > 0 && { unreadable: unreadable.map(({ id }) => id) }) };
}

/** The real name that a new database would get now. @param {Context} ctx @param {unknown} engine @param {string} name */
export function realName(ctx, engine, name) {
  const service = requireEngine(engine);
  requireService(ctx, service);
  return freeDatabaseName(ctx, service, name);
}

/**
 * The only answer with a password.
 * @param {Context} ctx
 * @param {string} id
 */
export function reveal(ctx, id) {
  const { connection } = requireReady(ctx, id);
  const { engine, host, port, database, user, password } = connection;
  const { url = "" } = variableValues(connection, [{ name: "url", part: "url" }]);
  return { engine, host, port, database, user, password, url };
}

// ---- Variables and units of an app ----------------------------------------------------------

/** Does the app read this value? Quotes around it make no difference. @param {string} text of .env @param {string} name @param {string} value */
const holds = (text, name, value) => envValue(text, name) === envValue(formatEnvLine(name, value), name);

/** @param {string} text of .env @param {Record<string, string>} values */
export const withValues = (text, values) => Object.entries(values).reduce((all, [name, value]) => (holds(all, name, value) ? all : setEnvValue(all, name, value)), text);

/**
 * An address without a scheme gets the one the app has in it now, when that is for the same engine: "mysql+pymysql" says
 * which driver the app uses.
 * @param {string} text of .env
 * @param {Connection} connection
 * @param {Variable[]} variables
 * @returns {Variable[]}
 */
function withSchemes(text, connection, variables) {
  return variables.map((variable) => {
    if (variable.part !== "url" || variable.scheme !== undefined) return variable;
    const scheme = /^([^:]+):\/\//.exec(envValue(text, variable.name) ?? "")?.[1]?.toLowerCase() ?? "";
    const wanted = { ...variable, scheme };
    // variableValues leaves out a scheme of another engine.
    return SCHEME_RE.test(scheme) && variableValues(connection, [wanted])[variable.name]?.startsWith(`${scheme}://`) ? wanted : variable;
  });
}

/**
 * May this database set these variables of the app?
 * @param {Context} ctx
 * @param {string} app
 * @param {Connection} connection
 * @param {Variable[]} variables
 * @param {boolean} replace
 * @param {string} [id] of the database, when it has links already
 */
function checkTaken({ paths }, app, connection, variables, replace, id) {
  refuseLocked(paths, app, variables.map(({ name }) => name), id);
  const text = readText(appPaths(paths, app).env);
  const taken = Object.entries(variableValues(connection, withSchemes(text, connection, variables))).filter(([name, value]) => envValue(text, name) && !holds(text, name, value));
  if (taken.length > 0 && !replace) {
    throw new DeployError(`variabel ini sudah berisi nilai lain di aplikasi "${app}": ${taken.map(([name]) => name).join(", ")}; setujui penggantian nilainya, atau pilih nama variabel lain`);
  }
}

/** Drop-ins of the units of an app, after its links changed. @param {Context} ctx @param {string} app */
function syncUnits(ctx, app) {
  if (writeDatabaseUnits(ctx, app)) must(ctx.sys.run, "systemctl", ["daemon-reload"]);
}

/**
 * Put the variables of its databases back into .env, as databases.json has them. The caller holds the lock of the app, and
 * starts it when that is needed. Of a database that is on its way back, the list is the last to go back: after a restore
 * the values are those from before. Of a password only the server knows how far it came, so either one is left as it is.
 * @param {Context} ctx in any space
 * @param {string} app
 * @returns {string[]} the variables that were different
 */
export function restoreVariables(ctx, app) {
  const { paths } = inSpaceOf(ctx, app);
  const file = appPaths(paths, app).env;
  const text = readText(file);
  const valuesOf = (/** @type {Database} */ { name, connection, links, switching }) => {
    const variables = links.filter((link) => link.app === app).flatMap((link) => link.variables);
    const listed = variableValues(connection, variables);
    if (!switching?.back || sameConnection(connection, switching.back.connection)) return listed;
    ctx.sys.log(`! Pergantian database "${name}" belum selesai dikembalikan; variabel aplikasi ${app} disamakan lagi saat perapiannya selesai.`);
    const before = variableValues(switching.back.connection, variables);
    return switching.kind === "restore" || Object.keys(before).every((variable) => holds(text, variable, before[variable] ?? "")) ? before : listed;
  };
  const values = Object.assign({}, ...databasesOfApp(paths, app).map(valuesOf));
  const wrong = Object.keys(values).filter((name) => !holds(text, name, values[name]));
  if (wrong.length > 0) writeEnv(file, withValues(text, values));
  return wrong;
}

/**
 * Add a link between a database and an app: the list, then .env in one write, the units, and a restart. When one of them
 * fails, everything is as it was. The list goes first here and last in unlink: a database that an app may be using has its
 * link all the time, so nobody can remove it. The caller holds the lock of the app.
 * @param {AgentContext} ctx
 * @param {string} app
 * @param {{ what: string, actor?: string }} info what: for the journal
 * @param {(list: Database[]) => Database[]} change
 * @param {(text: string) => string} edit of .env
 * @returns {Promise<EnvRestart>}
 */
async function addLink(ctx, app, { what, actor }, change, edit) {
  const file = appPaths(ctx.paths, app).env;
  const before = readText(file);
  const after = edit(before);
  /** @type {Map<string, Database["links"]>} */
  let links = new Map();
  agentLog(ctx, `${what} dimulai`, actor);
  await updateDatabases(ctx, (databases) => {
    links = new Map(databases.map((database) => [database.id, database.links]));
    return change(databases);
  });
  const revert = async () => {
    if (after !== before) writeEnv(file, before);
    const own = (/** @type {Database["links"]} */ all) => all.filter((link) => link.app === app);
    try {
      // Only the links of this app: others may have changed since. One that is being removed never gets a link back.
      await updateDatabases(ctx, (databases) =>
        databases.map((database) =>
          database.pending !== null ? database : { ...database, links: [...database.links.filter((link) => link.app !== app), ...own(links.get(database.id) ?? [])] },
        ),
      );
      syncUnits(ctx, app);
    } catch (error) {
      // The app must run again first. pruneDatabases makes .env agree with the list.
      ctx.sys.log(`! tautan database aplikasi ${app} belum dapat dikembalikan: ${messageOf(error)}`);
    }
  };
  try {
    if (after !== before) writeEnv(file, after);
    syncUnits(ctx, app);
  } catch (error) {
    await revert();
    throw error;
  }
  return restartChanged(ctx, { name: app, what, actor }, revert);
}

/** @template T @param {AgentContext} ctx @param {string} app @param {() => Promise<T>} work @returns {Promise<T>} */
const withApp = (ctx, app, work) => withAppLock({ ...ctx, space: connectionSpace(ctx.paths) }, app, "env", APP_LOCK_WAIT_MS, work);

/**
 * @param {AgentContext} ctx
 * @param {Database} database
 * @param {{ app: string, variables: Variable[] }} target
 * @param {{ op: string, replace?: boolean, actor?: string }} opts
 * @returns {Promise<EnvRestart>}
 */
async function linkUnlocked(ctx, { id, name, connection }, target, { op, replace = false, actor }) {
  requireActive(ctx.paths, connectionSpace(ctx.paths));
  const { app } = target;
  const variables = withSchemes(readText(appPaths(ctx.paths, app).env), connection, target.variables);
  checkTaken(ctx, app, connection, variables, replace, id);
  const names = variables.map((variable) => variable.name);
  const what = `${op} ${name} (${id}) ${app} ${names.join(", ")}`;
  return addLink(
    ctx,
    app,
    { what, actor },
    (databases) => {
      // It can be gone, or being removed, by now. A new one is finished with its first link, in one write.
      const database = op === "db-create" ? madeIn(databases, id) : readyIn(databases, id);
      // The values below are those of the connection as it was read; db-switch.js waits for the lock of a linked app only.
      if (isMoving(database) || !sameConnection(database.connection, connection)) throw switchingNow(database);
      const { links } = database;
      const kept = links.filter((link) => link.app === app).flatMap((link) => link.variables).filter((variable) => !names.includes(variable.name));
      return patched(databases, id, { pending: null, links: [...links.filter((link) => link.app !== app), { app, variables: [...kept, ...variables] }] });
    },
    (text) => withValues(text, variableValues(connection, variables)),
  );
}

/**
 * Let a database set variables of an app, and restart the app.
 * @param {AgentContext} ctx
 * @param {string} id
 * @param {unknown} app
 * @param {unknown} variables added to those it has already
 * @param {LinkRequest} [opts]
 * @returns {Promise<Changed>}
 */
export async function link(ctx, id, app, variables, opts = {}) {
  requireActive(ctx.paths, connectionSpace(ctx.paths));
  requireReady(ctx, id);
  const target = { app: requireOwnApp(ctx, app), variables: readVariables(variables) };
  const restart = await withApp(ctx, target.app, () => linkUnlocked(ctx, requireReady(ctx, id), target, { op: "db-link", replace: opts.replace, actor: opts.actor }));
  return { database: get(ctx, id), restart };
}

/**
 * Take variables of a database out of .env, restart the app, and only when it runs without them take the link off the list:
 * until then the database cannot be removed. When this is cut off, pruneDatabases puts the variables back. The caller holds
 * the lock of the app.
 * @param {AgentContext} ctx
 * @param {string} app
 * @param {string[]} names
 * @param {{ what: string, actor?: string }} info what: for the journal
 * @param {() => Promise<void>} release takes the link off the list
 * @returns {Promise<EnvRestart>}
 */
async function stopUsing(ctx, app, names, { what, actor }, release) {
  const file = appPaths(ctx.paths, app).env;
  const before = readText(file);
  writeEnv(file, names.reduce(unsetEnvValue, before));
  const revert = () => writeEnv(file, before);
  const result = inFrozenSpace(ctx.paths, app) ? { ok: true, skipped: /** @type {const} */ (true) } : await restartChanged(ctx, { name: app, what, actor }, revert);
  if (!result.ok) return result;
  try {
    await release();
  } catch (error) {
    revert();
    ctx.sys.log(`! Variabel database aplikasi ${app} dikembalikan, karena tautannya belum dapat dilepas. Nilainya berlaku setelah aplikasi dimulai ulang.`);
    throw error;
  }
  return result;
}

/**
 * Also for a database that could not be removed: without its links it can be removed again or forgotten.
 * @param {AgentContext} ctx
 * @param {string} id
 * @param {string} app
 * @param {{ keepValues: boolean, actor?: string }} opts keepValues: the variables stay as ordinary ones, so the app keeps running
 * @returns {Promise<Changed>}
 */
export async function unlink(ctx, id, app, { keepValues, actor }) {
  const { paths, sys } = ctx;
  if (!shownIn(readDatabases(paths), id).links.some((item) => item.app === app)) throw new DeployError("aplikasi ini tidak tertaut ke database tersebut");
  const without = (/** @type {Database[]} */ databases) => {
    const database = shownIn(databases, id);
    return patched(databases, id, { links: database.links.filter((item) => item.app !== app) });
  };
  if (!isRegistered(paths, app)) {
    await updateDatabases(ctx, without);
    return { database: get(ctx, id), restart: null };
  }
  const restart = await withApp(ctx, app, async () => {
    if (knownFrozen(paths, app)) (await import("./jobs.js")).requireNotRemoving(ctx, app);
    const { name, links } = shownIn(readDatabases(paths), id);
    const names = links.filter((item) => item.app === app).flatMap(({ variables }) => variables.map((variable) => variable.name));
    const what = `db-unlink ${name} (${id}) ${app} ${names.join(", ")}`;
    agentLog(ctx, `${what} dimulai`, actor);
    if (keepValues) await updateDatabases(ctx, without);
    const result = keepValues ? null : await stopUsing(ctx, app, names, { what, actor }, () => updateDatabases(ctx, without));
    if (result === null || result.ok) {
      try {
        syncUnits(ctx, app);
      } catch (error) {
        // The app does without the database already, and pruneDatabases takes the drop-ins away.
        sys.log(`! unit aplikasi ${app} belum dapat diperbarui: ${messageOf(error)}`);
      }
    }
    return result;
  });
  return { database: get(ctx, id), restart };
}

// ---- Creating and connecting ----------------------------------------------------------------

/**
 * Remove a new database that no app has used, and its record. What cannot be dropped now stays pending, for
 * pruneDatabases.
 * @param {Context} ctx
 * @param {Database} database claimed by this process
 * @param {boolean} filled by this process, so what is in it is not somebody else's
 */
async function discard(ctx, database, filled) {
  const { id, name } = database;
  try {
    await drop(ctx, database, !filled);
  } catch (error) {
    ctx.sys.log(`! database "${name}" belum dapat dibersihkan: ${messageOf(error)}. Pembersihan dicoba lagi setiap malam.`);
    await giveBack(ctx, id);
  }
}

/**
 * What was made here for this record besides the database in use.
 * @param {Database} database
 * @returns {{ connection: Connection, onlyEmpty: boolean }[]} onlyEmpty: like in dropDatabase
 */
function othersOf({ connection, previous, switching = null }) {
  const others = previous.map((old) => ({ connection: old.connection, onlyEmpty: false }));
  const known = [connection, ...previous.map((old) => old.connection)];
  if (switching?.kind !== "restore" || known.some((one) => sameDatabase(one, switching))) return others;
  return [...others, { connection: switching, onlyEmpty: switching.made !== true }];
}

/**
 * Drop a database, those it had before, and its record. When one may be somebody else's, both stay, and the record says why.
 * @param {Context} ctx
 * @param {Database} database made here, and claimed by this process
 * @param {boolean} unused no app ever had it, so one that holds something is somebody else's
 * @returns {Promise<string | null>} why it stays; null = it is gone
 */
async function drop(ctx, database, unused) {
  const { id, name, connection } = database;
  for (const { connection: other, onlyEmpty } of othersOf(database)) {
    if (!dropDatabase(ctx, other, { onlyEmpty }) && !onlyEmpty) {
      const why = `tidak dapat dipastikan bahwa Shiplite yang membuat database sebelumnya, ${other.database}, atau akun lain juga memiliki hak atasnya`;
      await giveBack(ctx, id, why);
      ctx.sys.log(`! Database "${name}" belum dihapus: ${why}. Hapus sekali lagi, atau lupakan database ini.`);
      return why;
    }
    await updateDatabases(ctx, (list) =>
      list.map((item) => {
        if (item.id !== id || !isClaimed(item)) return item;
        const { switching = null } = item;
        const previous = item.previous.filter((old) => !sameDatabase(old.connection, other));
        return { ...item, previous, ...(switching !== null && sameDatabase(switching, other) && { switching: null }) };
      }),
    );
  }
  if (dropDatabase(ctx, connection, { onlyEmpty: unused })) {
    await forgetClaimed(ctx, id);
    return null;
  }
  const why = unused
    ? "pembuatannya tidak pernah selesai, dan isi atau pemiliknya tidak dapat dipastikan berasal dari Shiplite"
    : "tidak dapat dipastikan bahwa Shiplite yang membuatnya, atau akun lain juga memiliki hak atasnya";
  await giveBack(ctx, id, why);
  ctx.sys.log(`! Database "${name}" dan penggunanya dibiarkan di server: ${why}. Hapus sekali lagi, atau lupakan database ini.`);
  return why;
}

/**
 * Make a database on this server, for an app when one is named: then it is finished in the same write as its link.
 * @param {AgentContext} ctx
 * @param {{ engine: unknown, name: unknown, fill?: (connection: Connection) => Promise<void> } & LinkRequest} request fill:
 *   puts something in it before anyone sees it, only without an app; when it fails, the database goes again
 * @returns {Promise<Changed>}
 */
export async function createFor(ctx, request) {
  const { paths } = ctx;
  const { replace = false, actor, fill } = request;
  const space = connectionSpace(paths);
  requireActive(paths, space);
  const engine = requireEngine(request.engine);
  const name = displayName(request.name);
  const target = readTarget(ctx, request);
  requireService(ctx, engine);
  // What fills it asks before it fetches anything.
  if (fill === undefined) await requireDiskRoom(ctx, space);
  const id = newId();
  /** @type {Database | null} */
  let made = null;
  let filled = false;

  const work = async () => {
    try {
      await createDatabase(ctx, engine, name, DEFAULT_LIMIT, async (connection) => {
        if (target !== null) checkTaken(ctx, target.app, connection, target.variables, replace);
        /** @type {Database} */
        const database = {
          id,
          name,
          origin: "created",
          connection,
          backup: true,
          connectionLimit: DEFAULT_LIMIT,
          createdAt: ctx.sys.now().toISOString(),
          links: [],
          previous: [],
          pending: { ...connection, maker: thisProcess() },
        };
        // Asked again when the name was taken meanwhile: then this is instead of the first one.
        await updateDatabases(ctx, (databases) => {
          const others = databases.filter((item) => item.id !== id);
          database.name = freeDisplayName(others, name, connection.database);
          return [...others, database];
        });
        made = database;
        // After the write: whoever freezes the space now, sees the record before removing the space.
        requireActive(paths, space);
      });
      const database = /** @type {Database} */ (/** @type {unknown} */ (made));
      if (target !== null) return await linkUnlocked(ctx, database, target, { op: "db-create", replace, actor });
      if (fill !== undefined) {
        // removing: from now on it is dropped with what is in it, also when this process dies.
        await updateDatabases(ctx, (databases) => patched(databases, madeIn(databases, id).id, { pending: { ...database.connection, maker: thisProcess(), removing: true } }));
        filled = true;
        await fill(database.connection);
        requireActive(paths, space);
      }
      await updateDatabases(ctx, (databases) => patched(databases, madeIn(databases, id).id, { pending: null }));
      return null;
    } catch (error) {
      // Not after its link was written: the app may have put something in it.
      if (made !== null && !readDatabases(paths).some((database) => database.id === id && database.pending === null)) await discard(ctx, made, filled);
      throw error;
    }
  };
  const restart = await (target === null ? work() : withApp(ctx, target.app, work));
  return { database: get(ctx, id), restart };
}

/**
 * Add a database that somebody else made.
 * @param {AgentContext} ctx
 * @param {{ name: unknown, connection: unknown, backup: unknown } & LinkRequest} request
 * @returns {Promise<Changed>}
 */
export async function connectExisting(ctx, request) {
  requireActive(ctx.paths, connectionSpace(ctx.paths));
  const target = readTarget(ctx, request);
  /** @type {Database} */
  const database = {
    id: newId(),
    name: displayName(request.name),
    origin: "connected",
    connection: readConnection(request.connection),
    backup: backupChoice(request.backup),
    connectionLimit: null,
    createdAt: ctx.sys.now().toISOString(),
    links: [],
    previous: [],
    pending: null,
  };
  const store = async () => {
    await refuseKnown(ctx, database.connection);
    await updateDatabases(ctx, (databases) => {
      refuseName(databases, database.name, database.id);
      return [...databases, database];
    });
  };
  if (target === null) {
    await store();
    return { database: get(ctx, database.id), restart: null };
  }
  const { replace = false, actor } = request;
  const restart = await withApp(ctx, target.app, async () => {
    checkTaken(ctx, target.app, database.connection, target.variables, replace);
    await store();
    try {
      return await linkUnlocked(ctx, database, target, { op: "db-connect", replace, actor });
    } catch (error) {
      // Another app can be linked to it by now.
      await updateDatabases(ctx, (databases) => databases.filter(({ id, links }) => id !== database.id || links.some(({ app }) => app !== target.app)));
      throw error;
    }
  });
  return { database: get(ctx, database.id), restart };
}

// ---- Changing and removing ------------------------------------------------------------------

/**
 * @param {Context} ctx
 * @param {string} id
 * @param {{ name?: unknown, backup?: unknown }} change
 * @returns {Promise<DatabaseView>}
 */
export async function update(ctx, id, change) {
  requireReady(ctx, id);
  /** @type {Partial<Database>} */
  const patch = {};
  if (change.name !== undefined) patch.name = displayName(change.name);
  if (change.backup !== undefined) patch.backup = backupChoice(change.backup);
  if (Object.keys(patch).length === 0) throw new DeployError("tidak ada yang diubah; isi name atau backup");
  await updateDatabases(ctx, (databases) => {
    readyIn(databases, id);
    if (patch.name !== undefined) refuseName(databases, patch.name, id);
    return patched(databases, id, patch);
  });
  return get(ctx, id);
}

/**
 * How many connections a database may have at the same time. For managers: the database can be in any space.
 * @param {Context} ctx
 * @param {string} id
 * @param {unknown} wanted
 * @returns {Promise<ManagedView>}
 */
export async function limit(ctx, id, wanted) {
  const { found, unreadable } = askSpaces(ctx, (space) => (readDatabases(space.paths).some((database) => database.id === id) ? [space] : []));
  const [own] = found;
  if (own === undefined) {
    if (unreadable.length === 0) throw notFound();
    throw new DeployError(`database tidak ditemukan; daftar database ruang ini tidak dapat dibaca: ${unreadable.map(({ name }) => name).join(", ")}`);
  }
  const current = requireReady(own, id);
  const { origin, connection, connectionLimit } = current;
  if (origin !== "created") throw new DeployError("batas koneksi hanya untuk database yang dibuat Shiplite di server ini");
  if (isMoving(current)) throw switchingNow(current);
  setConnectionLimit(own, connection, /** @type {number} */ (wanted)); // checks the number
  try {
    await updateDatabases(own, (databases) => {
      const database = readyIn(databases, id);
      // It went to the server for the database that was in use then.
      if (isMoving(database) || !sameDatabase(database.connection, connection)) throw switchingNow(database);
      return patched(databases, id, { connectionLimit: /** @type {number} */ (wanted) });
    });
  } catch (error) {
    try {
      setConnectionLimit(own, connection, connectionLimit ?? DEFAULT_LIMIT);
    } catch (second) {
      ctx.sys.log(`! batas koneksi lama tidak dapat dikembalikan: ${messageOf(second)}`);
    }
    throw error;
  }
  return managed(get(own, id));
}

/** @param {Database} database */
function refuseLinked(database) {
  if (database.links.length > 0) throw new DeployError(`database "${database.name}" masih dipakai aplikasi ${appsOf(database)}; lepas dahulu dari aplikasinya di halaman Database`);
}

/**
 * Take a connected database off the list, or one that was made here and could not be dropped.
 * @param {Context} ctx
 * @param {string} id
 * @returns {Promise<string | null>} what stays on this server; null = nothing that Shiplite made
 */
export async function forget(ctx, id) {
  /** @type {string | null} */
  let left = null;
  await updateDatabases(ctx, (databases) => {
    const database = shownIn(databases, id);
    if (isSwitching(database)) throw switchingNow(database);
    if (database.origin === "created") {
      if (database.pending === null) throw new DeployError(`database "${database.name}" dibuat Shiplite di server ini, jadi tidak dapat dilupakan begitu saja; hapus database itu jika tidak diperlukan lagi`);
      const stay = [database.connection, ...othersOf(database).map(({ connection }) => connection)].map((one) => `Database ${one.database} dan penggunanya ${one.user}`);
      left = `${stay.join(", ")} tetap ada di server ini. Shiplite tidak mengelolanya lagi.`;
    }
    refuseLinked(database);
    return databases.filter((item) => item.id !== id);
  });
  if (left !== null) ctx.sys.log(`! ${left}`);
  return left;
}

/** @param {Database} database @param {string} name typed by the user */
function checkRemovable(database, name) {
  if (database.name !== name) throw new DeployError("nama yang diketik tidak sama dengan nama database ini; tidak ada yang dihapus");
  refuseLinked(database);
  if (isSwitching(database)) throw switchingNow(database);
}

/** May this database be removed? Asked before the job starts, and again when it runs. @param {Context} ctx @param {{ id: string, name: string }} args */
export function checkRemoval(ctx, { id, name }) {
  const database = shownIn(readDatabases(ctx.paths), id);
  checkRemovable(database, name);
  for (const connection of madeOf(database)) {
    refuseShared(ctx, connection);
    refuseUsedElsewhere(ctx, connection);
  }
}

/** Every database that goes with this record. @param {Database} database @returns {Connection[]} */
const madeOf = (database) => (database.origin === "created" ? [database.connection, ...othersOf(database).map(({ connection }) => connection)] : []);

/**
 * Would every database that this space made be dropped with it? Asked before anything of the space is deleted.
 * @param {Context} ctx in that space
 * @returns {Promise<{ name: string, cause: DeployError } | null>} the first that is used by a record or an app of another
 *   space, or may be; the cause names it as its server does
 */
export async function sharedOfSpace(ctx) {
  const space = connectionSpace(ctx.paths);
  for (const database of readDatabases(ctx.paths)) {
    const made = madeOf(database);
    try {
      for (const connection of made) {
        refuseShared(ctx, connection, space);
        refuseUsedElsewhere(ctx, connection);
      }
      if (made.length > 0) await refuseOtherLogins(ctx, database.id, made, space);
    } catch (cause) {
      if (cause instanceof DeployError) return { name: database.name, cause };
      throw cause;
    }
  }
  return null;
}

/**
 * Drop a database that was made here with everything in it, also those it had before, and take it off the list. A connected
 * one only leaves the list.
 * @param {Context} ctx
 * @param {{ id: string, name: string }} args name: typed by the user
 */
export async function removeDatabase(ctx, { id, name }) {
  const found = shownIn(readDatabases(ctx.paths), id);
  const { origin } = found;
  // Before it is marked as going: until then it can be used.
  checkRemoval(ctx, { id, name });
  await refuseOtherLogins(ctx, id, madeOf(found));
  let unused = false;
  /** @type {Database | undefined} */
  let claimed;
  /** @type {string | undefined} */
  let keptBefore;
  await updateDatabases(ctx, (databases) => {
    const database = shownIn(databases, id);
    checkRemovable(database, name);
    if (origin !== "created") return databases.filter((item) => item.id !== id);
    // Of one that never was finished it is still not known who filled it.
    unused = database.pending !== null && database.pending.removing !== true;
    keptBefore = database.pending?.kept;
    // Pending: no app can be linked to it any more, and pruneDatabases finishes this if it is cut off.
    claimed = { ...database, pending: { ...database.connection, maker: thisProcess(), removing: !unused } };
    return patched(databases, id, claimed);
  });
  if (claimed === undefined) {
    ctx.sys.log(`✓ Database "${name}" dikeluarkan dari daftar. Database-nya sendiri tidak dihapus, karena bukan dibuat oleh Shiplite.`);
    return;
  }
  let kept;
  try {
    kept = await drop(ctx, claimed, unused);
  } catch (error) {
    await giveBack(ctx, id, keptBefore);
    throw new DeployError(`database "${name}" belum terhapus seluruhnya: ${messageOf(error)}. Hapus sekali lagi nanti.`);
  }
  if (kept !== null) throw new DeployError(`database "${name}" tidak dihapus: ${kept}`);
  ctx.sys.log(`✓ Database "${name}" beserta isinya dihapus.`);
}

// ---- What was cut off -----------------------------------------------------------------------

/** Nobody makes or removes it any more, and the server did not refuse to drop it. @param {Database} database */
const isCutOff = ({ pending }) => pending !== null && pending.kept === undefined && !stillRuns(pending.maker);

/**
 * Remove the databases of this space whose creation or removal was cut off. One that cannot be dropped now stays for the
 * next time.
 * @param {Context} ctx
 */
export async function pruneInterrupted(ctx) {
  for (const { id, name } of readDatabases(ctx.paths).filter(isCutOff)) {
    try {
      // Dropping the ones before it takes time: by now it can be finished, or in the hands of another process.
      const claimed = await claimCutOff(ctx, { id, name });
      if (claimed === undefined) continue;
      if (claimed.origin !== "created") await forgetClaimed(ctx, id);
      else if ((await drop(ctx, claimed, claimed.pending?.removing !== true)) !== null) continue;
      ctx.sys.log(`Database "${name}" dibersihkan, karena pembuatan atau penghapusannya terputus.`);
    } catch (error) {
      ctx.sys.log(`! Database "${name}" yang pengerjaannya terputus belum dapat dibersihkan: ${messageOf(error)}`);
      // When this fails too, the claim ends with this process.
      await giveBack(ctx, id).catch(() => {});
    }
  }
}

/**
 * One with a link may be in use, so it is not dropped but marked: its user can unlink it, and then remove it.
 * @param {Context} ctx
 * @param {{ id: string, name: string }} database
 * @returns {Promise<Database | undefined>} undefined = it is not cut off any more, or it has a link
 */
async function claimCutOff(ctx, { id, name }) {
  /** @type {Database | undefined} */
  let claimed;
  /** @type {string | undefined} */
  let linkedApps;
  await updateDatabases(ctx, (databases) =>
    databases.map((database) => {
      if (database.id !== id || database.pending === null || !isCutOff(database)) return database;
      if (database.links.length > 0) {
        linkedApps = appsOf(database);
        // Stays in the list after the links are gone, so it does not name them.
        const kept = "penghapusannya terputus sebelum tautan aplikasinya dilepas";
        return { ...database, pending: { ...database.pending, maker: null, kept } };
      }
      claimed = { ...database, pending: { ...database.pending, maker: thisProcess() } };
      return claimed;
    }),
  );
  if (linkedApps !== undefined) ctx.sys.log(`! Database "${name}" tidak dibersihkan: masih tertaut ke aplikasi ${linkedApps}. Lepas tautannya, lalu hapus sekali lagi.`);
  return claimed;
}

/**
 * Finish what was cut off in this space, make links, .env and units of its apps agree with the list again, and drop the
 * previous databases whose time is over. Restarts only the apps of a database whose switch was cut off, because these may
 * still run on the one before. What fails is logged, and tried again the next night.
 * @param {Context} ctx
 */
export async function pruneDatabases(ctx) {
  const { paths, sys } = ctx;
  await dropStrays(ctx);
  await pruneInterrupted(ctx);
  const gone = () => readDatabases(paths).flatMap(({ links }) => links).some(({ app }) => !isRegistered(paths, app));
  if (gone()) {
    await updateDatabases(ctx, (databases) => databases.map((database) => ({ ...database, links: database.links.filter(({ app }) => isRegistered(paths, app)) })));
  }
  // Loaded here: it needs this file itself.
  const { dropExpired, finishSwitches } = await import("./db-switch.js");
  await finishSwitches(ctx);
  for (const app of appsHere(paths)) {
    if (databasesOfApp(paths, app).length === 0 && !hasDatabaseUnits(paths, app)) continue;
    try {
      await withApp(ctx, app, async () => {
        if (knownFrozen(paths, app)) (await import("./jobs.js")).requireNotRemoving(ctx, app);
        const names = restoreVariables(ctx, app);
        syncUnits(ctx, app);
        if (names.length > 0) sys.log(`Variabel database dipasang lagi di aplikasi ${app}: ${names.join(", ")}. Nilainya berlaku setelah aplikasi dimulai ulang.`);
      });
    } catch (error) {
      sys.log(`! Variabel database aplikasi ${app} belum dapat diperiksa: ${messageOf(error)}`);
    }
  }
  await dropExpired(ctx);
}
