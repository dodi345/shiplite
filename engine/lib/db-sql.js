// @ts-check
// SQL as the administrator of the database servers on this machine: root, over their local sockets. Only names and
// numbers that were checked here go into a statement, and statements go to standard input, never into an argument.
// Everything else (tests, dumps, imports) runs as the owner of a database, in lib/db-run.js.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { services } from "./db-service.js";
import { emptySql } from "./db-dump.js";
import { refuseShared, refuseUsedElsewhere } from "./db-shared.js";
import { DeployError } from "./errors.js";
import { stillRuns, thisProcess, withLock } from "./lock.js";

/** @typedef {import("./databases.js").Connection} Connection */
/** @typedef {import("./databases.js").Context} Context */
/** @typedef {"postgres" | "mariadb"} Service mariadb: also the MySQL of a server that has that instead */

const POSTGRES_SOCKETS = "/var/run/postgresql";
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const MAX_NAME = 48;
const RESERVED = ["postgres", "template0", "template1", "mysql", "sys", "information_schema", "performance_schema"];
const USER_RE = /^u_[a-z0-9]{12}$/;
const PASSWORD_RE = /^[A-Za-z0-9_]{32}$/;
/** What the servers may have altogether (lib/db-service.js). */
const MAX_CONNECTIONS = 40;
/** How many numbers are tried behind a name that is taken. */
const MAX_SUFFIX = 99;
/** A user can hold locks for as long as it likes, and the engine stands still while a client waits. */
const LOCK_SECONDS = 2;
/** For what waits or works without a lock, such as copying the template or reading the size of many files. */
const STATEMENT_SECONDS = 60;
const SIZE_SECONDS = 3;
/** Many files take long, and a drop that is stopped halfway leaves a broken database. */
const DROP_SECONDS = 1800;
/** How often sessions are ended and the work is tried again; every try waits for LOCK_SECONDS at most. */
const TRIES = 5;
const MB = 1024 ** 2;
/** A connection can use this much memory for one row; the double of a row of 64 MB, the limit of MySQL, and more. */
const MAX_PACKET = 256 * MB;

const LOWER = "abcdefghijklmnopqrstuvwxyz0123456789";
const LETTERS = `ABCDEFGHIJKLMNOPQRSTUVWXYZ${LOWER}`;
/** @param {string} chars @param {number} length */
const random = (chars, length) => Array.from({ length }, () => chars[crypto.randomInt(chars.length)]).join("");
/**
 * Nothing in it needs escaping in SQL, an address, or .env. For MySQL it always has all the kinds of characters that
 * validate_password can ask for.
 * @param {Connection["engine"]} engine
 */
export const newPassword = (engine) => (engine === "mysql" ? `${random(LETTERS, 28)}Aa1_` : random(LETTERS, 32));

/** @param {unknown} name */
const isDatabaseName = (name) => typeof name === "string" && NAME_RE.test(name) && !RESERVED.includes(name.toLowerCase());

/** Can createDatabase make one of this name? @param {unknown} engine @param {unknown} wanted */
export function checkWanted(engine, wanted) {
  if (engine !== "postgres" && engine !== "mariadb") throw new DeployError("jenis database harus postgres atau mariadb");
  if (!isDatabaseName(wanted)) {
    throw new DeployError(`nama database: 1–${MAX_NAME} huruf, angka, "_", atau "-", diawali huruf atau angka, dan bukan nama bawaan layanan database`);
  }
}

/** @param {unknown} limit */
function checkLimit(limit) {
  if (!Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > MAX_CONNECTIONS) {
    throw new DeployError(`batas koneksi harus 1 sampai ${MAX_CONNECTIONS}`);
  }
}

/**
 * Can this be a connection that createDatabase made? Whether it is one, the caller knows: only databases with origin
 * "created" may come here, because people type the connection of the other ones themselves.
 * @param {Connection} connection
 */
const canBeOurs = ({ engine, host, port, database, user }) =>
  ["postgres", "mariadb", "mysql"].includes(engine) && host === "127.0.0.1" && Number.isInteger(port) && isDatabaseName(database) && typeof user === "string" && USER_RE.test(user);

/** @param {Connection} connection */
function checkOurs(connection) {
  if (!canBeOurs(connection)) throw new DeployError("ini bukan database yang dibuat Shiplite");
}

// ---- Running statements ---------------------------------------------------------------------

/** Somebody held a lock for LOCK_SECONDS; the statement did nothing yet. */
class LockWaitError extends DeployError {}
const LOCK_WAIT = /ERROR 1205\b|due to lock timeout/;

/** What people can do something about, in their own words. @type {[RegExp, string][]} */
const KNOWN = [
  [/ERROR (?:1205|1969|3024)\b|due to (?:lock|statement) timeout/, "database sedang dipakai perintah lain; coba lagi nanti"],
  [/ERROR 1819\b/, "aturan kata sandi MySQL di server ini (validate_password) menolak kata sandi yang dibuat Shiplite; longgarkan aturan itu, lalu coba lagi"],
  [/--strict-password-validation/, "MariaDB di server ini menolak kata sandi yang dikirim dalam bentuk hash (strict_password_validation); matikan pengaturan itu, lalu coba lagi"],
];

/**
 * What went wrong, from the line of the server about it. The clients repeat the statement, and the server a part of it, so
 * every word that is a part of a secret goes.
 * @param {string} server
 * @param {import("./system.js").RunResult} result
 * @param {string[]} secrets
 */
function sqlError(server, { stderr, stdout }, secrets) {
  const lines = (stderr || stdout).split("\n").filter((line) => line.trim() !== "");
  const line = lines.find((text) => /\b(?:ERROR|FATAL)\b/i.test(text)) ?? lines.at(-1) ?? "tidak ada keterangan";
  const known = KNOWN.find(([pattern]) => pattern.test(line));
  if (known !== undefined) return LOCK_WAIT.test(line) ? new LockWaitError(known[1]) : new DeployError(known[1]);
  const shown = line.trim().slice(0, 500).replace(/[A-Za-z0-9]{4,}/g, (word) => (secrets.some((secret) => secret.includes(word)) ? "***" : word));
  return new DeployError(`${server} tidak menjalankan perintah: ${shown}`);
}

/**
 * @typedef {object} Options
 * @property {string[]} [secrets] in the statement; they stay out of the error
 * @property {number} [seconds] for one statement
 * @property {number} [within] seconds for everything, also when the server takes the connection and says nothing
 * @property {boolean} [each] go on after a statement that fails, which then only has no rows
 */

/**
 * @param {Context} ctx
 * @param {{ port: number, database?: string }} server
 * @param {string} sql
 * @param {Options} [options]
 * @returns {string[][]} rows of columns
 */
function postgres(ctx, { port, database = "postgres" }, sql, { secrets = [], seconds = STATEMENT_SECONDS, within, each = false } = {}) {
  const args = ["-u", "postgres", "--", "psql", "-XqAt", "-w", "-v", "ON_ERROR_STOP=1", "-h", POSTGRES_SOCKETS, "-p", String(port), "-d", database];
  const before = [
    ...(each ? ["\\set ON_ERROR_STOP off"] : []),
    // Its errors are recognized by their text.
    "SET lc_messages='C';",
    // Without this, functions and operators that the owner of a database made could run as administrator.
    "SET search_path=pg_catalog;",
    `SET lock_timeout='${LOCK_SECONDS}s';`,
    `SET statement_timeout='${seconds}s';`,
  ];
  const result = ctx.sys.run(...limited(within, "runuser", args), { input: `${before.join("\n")}\n${sql}\n` });
  if (result.status !== 0) throw sqlError("PostgreSQL", result, secrets);
  return rows(result.stdout, "|");
}

/**
 * @param {Context} ctx
 * @param {string} sql
 * @param {Options} [options]
 * @returns {string[][]} rows of columns
 */
function mariadb(ctx, sql, { secrets = [], seconds = STATEMENT_SECONDS, within, each = false } = {}) {
  // Only MariaDB reads the first comment, and only MySQL the second one, where the limit is for SELECT alone.
  const before = `SET SESSION lock_wait_timeout=${LOCK_SECONDS}, SESSION innodb_lock_wait_timeout=${LOCK_SECONDS} /*M! , SESSION max_statement_time=${seconds} */ /*!50708 , SESSION max_execution_time=${seconds * 1000} */;`;
  const args = ["--no-defaults", "--protocol=socket", "-N", ...(each ? ["--force"] : [])];
  const run = (/** @type {string} */ client) => ctx.sys.run(...limited(within, client, args), { input: `${before}\n${sql}\n` });
  let result = run("mariadb");
  // Not there: a server with MySQL has only the client of that.
  if (result.status === 127) result = run("mysql");
  if (result.status !== 0) throw sqlError("MariaDB", result, secrets);
  return rows(result.stdout, "\t").map((row) => row.map((value) => value.replace(/\\(.)/g, "$1")));
}

/** @param {number | undefined} within @param {string} cmd @param {string[]} args @returns {[string, string[]]} */
const limited = (within, cmd, args) => (within === undefined ? [cmd, args] : ["timeout", ["-k", "1", String(within), cmd, ...args]]);

/** @param {string} text @param {string} separator */
const rows = (text, separator) => text.split("\n").filter((line) => line !== "").map((line) => line.split(separator));

/** Keeps the statements after it, which hold a password, out of the log and the statistics of the server. */
const QUIET = [
  "SET log_statement='none';",
  "SET log_min_error_statement='panic';",
  "SET log_min_duration_statement=-1;",
  "SET log_min_duration_sample=-1;",
  "SET log_transaction_sample_rate=0;",
  "SET pg_stat_statements.track_utility='off';",
].join("\n");

/**
 * MariaDB writes a statement as it is to its general, slow, and binary log, so it gets the hash that it would store.
 * MySQL has no such statement, and replaces passwords in its logs itself.
 * @param {"mariadb" | "mysql"} engine
 * @param {string} password
 */
function identifiedBy(engine, password) {
  if (engine === "mysql") return `IDENTIFIED BY '${password}'`;
  const sha1 = (/** @type {crypto.BinaryLike} */ data) => crypto.createHash("sha1").update(data).digest();
  return `IDENTIFIED BY PASSWORD '*${sha1(sha1(password)).toString("hex").toUpperCase()}'`;
}

/** An app can come in through both; MariaDB sees them as two accounts. @param {string} user */
const accounts = (user) => [`'${user}'@'localhost'`, `'${user}'@'127.0.0.1'`];

// ---- What is on the server ------------------------------------------------------------------

/**
 * The port of the PostgreSQL that the rest of Shiplite means too: there can be several clusters on a server.
 * @param {Context} ctx
 */
function postgresPort(ctx) {
  const port = services(ctx).find(({ engine }) => engine === "postgres")?.port ?? null;
  if (port === null) throw new DeployError("port PostgreSQL di server ini tidak dapat ditentukan; minta pengelola server memeriksa layanannya (pg_lsclusters)");
  return port;
}

/** @typedef {{ user: string, pattern: string }} Grant a right to all databases whose name fits the pattern */
/** @typedef {{ engine: "postgres" | "mariadb" | "mysql", port: number, names: string[], grants: Grant[] }} Server */

/** @param {Context} ctx @param {Service} engine @returns {Server} */
function inspect(ctx, engine) {
  if (engine === "postgres") {
    const port = postgresPort(ctx);
    return { engine, port, names: postgres(ctx, { port }, "SELECT datname FROM pg_database;").map(([name = ""]) => name), grants: [] };
  }
  const answer = mariadb(
    ctx,
    [
      "SELECT 'server', VERSION(), @@port;",
      "SELECT 'database', SCHEMA_NAME, '' FROM information_schema.SCHEMATA;",
      "SELECT 'grant', User, Db FROM mysql.db;",
    ].join("\n"),
  );
  const of = (/** @type {string} */ kind) => answer.filter((row) => row[0] === kind);
  const [, version = "", port = ""] = of("server")[0] ?? [];
  if (version === "" || !/^\d+$/.test(port)) throw new DeployError("MariaDB tidak menyebutkan versi dan port-nya");
  return {
    engine: /mariadb/i.test(version) ? "mariadb" : "mysql",
    port: Number(port),
    names: of("database").map(([, name = ""]) => name),
    grants: of("grant").map(([, user = "", pattern = ""]) => ({ user, pattern })),
  };
}

/** Does this right count for a database of this name? "_" and "%" are wildcards unless escaped. @param {Grant} grant @param {string} name */
function covers({ pattern }, name) {
  const source = pattern.replace(/\\(.)|([%_])|([^A-Za-z0-9])/g, (_all, escaped, wildcard, other) =>
    wildcard === "%" ? ".*" : wildcard === "_" ? "." : `\\u{${(escaped ?? other).codePointAt(0).toString(16)}}`,
  );
  return new RegExp(`^${source}$`, "isu").test(name);
}

/**
 * Rights through which a user gets into some databases. A right to all of them is that of an administrator, unless
 * everybody has it.
 * @param {Server} server
 */
const partial = ({ grants }) => grants.filter(({ user, pattern }) => user === "" || user === "PUBLIC" || pattern !== "%");

/**
 * Taken is a name with a database, in any case of letters, but also one that a user of MariaDB has a right to: that is
 * kept when a database is dropped by hand.
 * @param {Server} server
 * @param {string} wanted
 */
function freeName(server, wanted) {
  const used = new Set(server.names.map((name) => name.toLowerCase()));
  const barring = partial(server);
  for (let number = 1; number <= MAX_SUFFIX; number++) {
    const suffix = number === 1 ? "" : `_${number}`;
    const name = `${wanted.slice(0, MAX_NAME - suffix.length)}${suffix}`;
    if (!used.has(name.toLowerCase()) && !barring.some((grant) => covers(grant, name))) return name;
  }
  throw new DeployError(`nama database "${wanted}" tidak dapat dipakai di server ini; pilih nama lain`);
}

/**
 * @param {Context} ctx
 * @param {Service} engine
 * @param {string} wanted
 * @returns {string} the real name that createDatabase would use now, such as toko_2 when toko is taken
 */
export function freeDatabaseName(ctx, engine, wanted) {
  checkWanted(engine, wanted);
  return freeName(inspect(ctx, engine), wanted);
}

// ---- Making, changing, dropping -------------------------------------------------------------

/**
 * Make a database with a user of its own, who can enter no other one. When a step fails, what was made is dropped again.
 * @param {Context} ctx
 * @param {Service} engine
 * @param {string} wanted
 * @param {number} limit connections at the same time
 * @param {(connection: Connection) => Promise<void>} [announce] called before anything is made on the server, so that the
 *   caller can write down what dropDatabase must clean up if this process dies; when it throws, nothing is made. Called
 *   again when somebody else took the name meanwhile: the new connection replaces the first one, of which nothing is left
 * @returns {Promise<Connection>}
 */
export async function createDatabase(ctx, engine, wanted, limit, announce) {
  checkWanted(engine, wanted);
  checkLimit(limit);
  const { paths, sys } = ctx;
  fs.mkdirSync(path.dirname(paths.databaseServerLock), { recursive: true, mode: 0o700 });
  // removeService (lib/db-service.js) holds the lock too.
  const busy = (/** @type {string} */ holder) =>
    holder === "remove" ? "layanan database sedang dilepas di server ini; coba lagi nanti" : "database lain sedang dibuat di server ini; coba lagi nanti";
  return withLock(paths.databaseServerLock, "database", { sys, waitMs: 30_000, busy }, async () => {
    for (let last = false; ; last = true) {
      const server = inspect(ctx, engine);
      /** @type {Connection} */
      const connection = {
        engine: server.engine,
        host: "127.0.0.1",
        port: server.port,
        database: freeName(server, wanted),
        user: `u_${random(LOWER, 12)}`,
        password: newPassword(server.engine),
        tls: "off",
        ca: null,
        options: "",
      };
      await announce?.(connection);
      try {
        if (connection.engine === "postgres") makePostgres(ctx, connection, limit);
        else makeMariadb(ctx, connection, limit);
        return connection;
      } catch (error) {
        const again = takeBack(ctx, connection, error) && !last && isTakenNow(ctx, engine, connection.database);
        if (!again) throw error;
      }
    }
  });
}

/** Somebody without our lock can make a database too. @param {Context} ctx @param {Service} engine @param {string} name */
function isTakenNow(ctx, engine, name) {
  try {
    return freeName(inspect(ctx, engine), name) !== name;
  } catch {
    return false; // The caller has an error to report already.
  }
}

/**
 * Drop what a failed creation left. Only logs what fails, because the first error is the one to report.
 * @param {Context} ctx
 * @param {Connection} connection
 * @param {unknown} error of the creation
 * @returns {boolean} nothing is left
 */
function takeBack(ctx, connection, error) {
  try {
    // MariaDB says that the name was taken: the database is not ours, although our user has a right to that name.
    const taken = connection.engine !== "postgres" && /ERROR 1007\b/.test(String(error));
    if (taken || !dropDatabase(ctx, connection, { onlyEmpty: true })) {
      if (connection.engine !== "postgres") dropUsers(ctx, connection);
      else if (hasRole(ctx, connection)) dropRole(ctx, connection);
    }
    return true;
  } catch (failure) {
    ctx.sys.log(`sisa pembuatan database "${connection.database}" tidak dapat dihapus: ${/** @type {Error} */ (failure).message}`);
    return false;
  }
}

/** @param {Context} ctx @param {Connection} connection @param {number} limit */
function makePostgres(ctx, connection, limit) {
  const { port, database, user, password } = connection;
  postgres(ctx, { port }, `${QUIET}\nCREATE ROLE "${user}" LOGIN PASSWORD '${password}' CONNECTION LIMIT ${limit};`, { secrets: [password] });
  // Closed at first: who is inside before the right of everybody is gone would stay inside.
  postgres(ctx, { port }, `CREATE DATABASE "${database}" OWNER "${user}" TEMPLATE template0 ENCODING 'UTF8' ALLOW_CONNECTIONS false;`);
  postgres(ctx, { port }, `REVOKE CONNECT, TEMPORARY ON DATABASE "${database}" FROM PUBLIC;\nALTER DATABASE "${database}" ALLOW_CONNECTIONS true;`);
}

/** @param {Context} ctx @param {Connection} connection @param {number} limit */
function makeMariadb(ctx, connection, limit) {
  const { database, user, password } = connection;
  const by = identifiedBy(/** @type {"mariadb" | "mysql"} */ (connection.engine), password);
  mariadb(ctx, `CREATE USER ${accounts(user).map((account) => `${account} ${by}`).join(", ")} WITH MAX_USER_CONNECTIONS ${limit};`, { secrets: [password, by] });
  // The name is a pattern here: without the backslash, toko_2 also fits tokoX2 of somebody else. The right comes before
  // the database, because MariaDB knows no owner: it is what dropDatabase goes by.
  mariadb(ctx, `GRANT ALL ON \`${database.replace(/[_%]/g, "\\$&")}\`.* TO ${accounts(user).join(", ")};`);
  mariadb(ctx, `CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4;`);
}

/**
 * Drop a database and its user, with the sessions in it. What is not there any more, or was never finished, is no error.
 * After an error nobody can enter the database any more, and the next call goes on with the rest.
 * @param {Context} ctx
 * @param {Connection} connection made by createDatabase, or announced by it
 * @param {{ onlyEmpty?: boolean }} [options] onlyEmpty: for a connection that was announced and never put to use: when
 *   the database holds something, that is not from an app of Shiplite, and everything stays as it is
 * @returns {boolean} false = the database stays, because it is not (only) that of this connection, or because of
 *   onlyEmpty; its user stays too, as it was, so that this can be repeated
 */
export function dropDatabase(ctx, connection, { onlyEmpty = false } = {}) {
  checkOurs(connection);
  refuseShared(ctx, connection);
  refuseUsedElsewhere(ctx, connection);
  return connection.engine === "postgres" ? dropPostgres(ctx, connection, onlyEmpty) : dropMariadb(ctx, connection, onlyEmpty);
}

/** @param {Context} ctx @param {Connection} connection @param {string} why @returns {false} */
function keep({ sys }, { database }, why) {
  sys.log(`database "${database}" tidak dihapus: ${why}`);
  return false;
}
const NOT_OURS = "bukan database yang dibuat Shiplite untuk catatan ini, atau akun lain juga memiliki hak atasnya";
const NOT_EMPTY = "pembuatannya tidak pernah selesai, tetapi database itu berisi tabel";

/** @param {Context} ctx @param {Connection} connection @param {boolean} onlyEmpty */
function dropPostgres(ctx, connection, onlyEmpty) {
  const { port, database, user } = connection;
  const [found] = postgres(ctx, { port }, `SELECT pg_get_userbyid(datdba), datallowconn, datconnlimit FROM pg_database WHERE datname = '${database}';`);
  if (found !== undefined) {
    const [owner, open, limit] = found;
    if (owner !== user) return keep(ctx, connection, NOT_OURS);
    // An earlier drop was cut off: PostgreSQL then allows nothing but another drop.
    const broken = limit === "-2";
    // One that is still closed was never opened, so nobody can have put anything in it.
    if (onlyEmpty && !broken && open === "t" && !isEmpty(ctx, connection)) return keep(ctx, connection, NOT_EMPTY);
    shutOut(ctx, connection);
    // The owner can make a template of it, and a template cannot be dropped.
    if (!broken) postgres(ctx, { port }, `ALTER DATABASE "${database}" IS_TEMPLATE false;`);
    postgres(ctx, { port }, `DROP DATABASE IF EXISTS "${database}" WITH (FORCE);`, { seconds: DROP_SECONDS });
  } else if (hasRole(ctx, connection)) {
    shutOut(ctx, connection);
  } else {
    // Gone, or was this port given to another cluster?
    const now = postgresPort(ctx);
    if (now !== port) {
      throw new DeployError(`database "${database}" tercatat di port ${port}, tetapi PostgreSQL di server ini sekarang memakai port ${now}, dan di port ${port} database itu tidak ditemukan; minta pengelola server memeriksanya (pg_lsclusters)`);
    }
    return true;
  }
  if (hasRole(ctx, connection)) dropRole(ctx, connection);
  return true;
}

/** @param {Context} ctx @param {Connection} connection */
const hasRole = (ctx, { port, user }) => postgres(ctx, { port }, `SELECT 1 FROM pg_roles WHERE rolname = '${user}';`).length > 0;

/**
 * End the sessions of a role and let it make no new ones. A session can hold the row of its own role, so they go first;
 * new ones can come until the role is locked out, so again after it, and all over when one was in between.
 * @param {Context} ctx
 * @param {Connection} connection
 */
function shutOut(ctx, { port, user }) {
  const end = `SELECT count(pg_terminate_backend(pid, ${LOCK_SECONDS * 1000})) FROM pg_stat_activity WHERE usename = '${user}';`;
  retry(() => postgres(ctx, { port }, `${end}\nALTER ROLE "${user}" NOLOGIN;\n${end}`));
}

/**
 * Only after a wait for a lock: a statement that used up its own time would take as long again, and the job that runs
 * this has a limit too.
 * @param {() => void} act
 */
function retry(act) {
  for (let left = TRIES - 1; ; left--) {
    try {
      return act();
    } catch (error) {
      if (left === 0 || !(error instanceof LockWaitError)) throw error;
    }
  }
}

/**
 * Drop a role whose database is gone. Rights that owners of other databases gave it hold up the drop, and are taken away
 * first. What it owns in other databases is not touched: that can be tables with data, and with another owner its
 * functions would run with the rights of that one. The role then stays, without any way to come in.
 * @param {Context} ctx
 * @param {Connection} connection the role exists
 */
function dropRole(ctx, { port, user }) {
  const drop = () => postgres(ctx, { port }, `DROP ROLE IF EXISTS "${user}";`);
  try {
    drop();
    return;
  } catch (error) {
    if (!(error instanceof DeployError)) throw error;
  }
  const holding = postgres(
    ctx,
    { port },
    "SELECT bool_or(s.deptype = 'o'), d.datname FROM pg_shdepend s JOIN pg_database d ON d.oid = s.dbid OR (s.dbid = 0 AND s.classid = 'pg_database'::regclass AND d.oid = s.objid) " +
      `WHERE d.datallowconn AND s.refclassid = 'pg_authid'::regclass AND s.refobjid = (SELECT oid FROM pg_roles WHERE rolname = '${user}') GROUP BY d.datname;`,
  );
  const onlyRights = holding.filter(([owns]) => owns === "f").map(([, ...name]) => name.join("|"));
  // A name with "=" or "://" would be read as a whole address.
  for (const database of onlyRights.filter((name) => /^[\w. -]+$/.test(name))) {
    try {
      postgres(ctx, { port, database }, `DROP OWNED BY "${user}";`);
    } catch (error) {
      if (!(error instanceof DeployError)) throw error;
    }
  }
  try {
    drop();
  } catch (error) {
    if (!(error instanceof DeployError)) throw error;
    postgres(ctx, { port }, `ALTER ROLE "${user}" NOLOGIN PASSWORD NULL;`);
    ctx.sys.log(`pengguna database "${user}" tidak dapat dihapus, jadi hanya dikunci: ${error.message}`);
  }
}

/** @param {Context} ctx @param {Connection} connection @param {boolean} onlyEmpty */
function dropMariadb(ctx, connection, onlyEmpty) {
  const { database, user } = connection;
  const server = inspect(ctx, "mariadb");
  const same = (/** @type {string} */ name) => name.toLowerCase() === database.toLowerCase();
  const exists = server.names.some(same);
  const mine = server.grants.some((grant) => grant.user === user && same(grant.pattern.replace(/\\(.)/g, "$1")));
  // An account made by hand, such as one for reports, is no reason to keep a database that was in use. One that was only
  // announced could be the work of whoever has that account.
  const against = partial(server).filter((grant) => grant.user !== user && (onlyEmpty || USER_RE.test(grant.user)));
  const ours = mine && !against.some((grant) => covers(grant, database));
  if (exists) {
    if (!ours) return keep(ctx, connection, NOT_OURS);
    if (onlyEmpty && !isEmpty(ctx, connection)) return keep(ctx, connection, NOT_EMPTY);
    mariadb(ctx, `ALTER USER IF EXISTS ${accounts(user).join(", ")} ACCOUNT LOCK;`);
    // A session that was ended still has to take back its transaction, and holds its tables until then.
    retry(() => {
      endSessions(ctx, connection);
      mariadb(ctx, `DROP DATABASE IF EXISTS \`${database}\`;`, { seconds: DROP_SECONDS });
    });
  }
  // Last: its right is the proof that the database is ours, for when this has to be done again.
  dropUsers(ctx, connection);
  return true;
}

/** @param {Context} ctx @param {Connection} connection */
function endSessions(ctx, { user }) {
  for (const [id = ""] of mariadb(ctx, `SELECT ID FROM information_schema.PROCESSLIST WHERE USER = '${user}';`)) {
    try {
      mariadb(ctx, `KILL ${Number(id)};`);
    } catch (error) {
      // Ended by itself in the meantime; one that did not holds up the drop, which then says so.
      if (!(error instanceof DeployError)) throw error;
    }
  }
}

/** Sessions keep their rights when the user goes, so they are ended too. @param {Context} ctx @param {Connection} connection */
function dropUsers(ctx, connection) {
  mariadb(ctx, `DROP USER IF EXISTS ${accounts(connection.user).join(", ")};`);
  endSessions(ctx, connection);
}

/**
 * @param {Context} ctx
 * @param {Connection} connection made by createDatabase
 * @param {string} password 32 letters, digits, or "_"
 */
export function setPassword(ctx, connection, password) {
  checkOurs(connection);
  if (typeof password !== "string" || !PASSWORD_RE.test(password)) throw new DeployError('kata sandi database harus 32 huruf, angka, atau "_"');
  const { engine, port, user } = connection;
  if (engine === "postgres") {
    postgres(ctx, { port }, `${QUIET}\nALTER ROLE "${user}" PASSWORD '${password}';`, { secrets: [password] });
    return;
  }
  const by = identifiedBy(engine, password);
  mariadb(ctx, `ALTER USER ${accounts(user).map((account) => `${account} ${by}`).join(", ")};`, { secrets: [password, by] });
}

/**
 * @param {Context} ctx
 * @param {Connection} connection made by createDatabase
 * @param {number} limit
 */
export function setConnectionLimit(ctx, connection, limit) {
  checkOurs(connection);
  checkLimit(limit);
  const { engine, port, user } = connection;
  if (engine === "postgres") postgres(ctx, { port }, `ALTER ROLE "${user}" CONNECTION LIMIT ${limit};`);
  else mariadb(ctx, `ALTER USER ${accounts(user).join(", ")} WITH MAX_USER_CONNECTIONS ${limit};`);
}

// ---- Large rows -----------------------------------------------------------------------------

/**
 * What the limit was before Shiplite raised it, and the processes that need it higher. Beside the secrets of jobs, so it is
 * gone after a start of the server, like the higher limit itself.
 * @typedef {{ before: number, raised: number, users: ReturnType<typeof thisProcess>[] }} Packets
 */
/** @param {Context} ctx */
const packetsFile = ({ paths }) => path.join(path.dirname(paths.jobSecrets), "max-allowed-packet.json");

/** @param {Context} ctx @returns {Packets | null} null = nothing is raised */
function readPackets(ctx) {
  try {
    const { before, raised, users } = JSON.parse(fs.readFileSync(packetsFile(ctx), "utf8"));
    return Number.isSafeInteger(before) && Number.isSafeInteger(raised) && Array.isArray(users) ? { before, raised, users: users.filter(stillRuns) } : null;
  } catch {
    return null;
  }
}

/** @param {Context} ctx @param {Packets} packets */
function writePackets(ctx, packets) {
  const file = packetsFile(ctx);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.${process.pid}`, JSON.stringify(packets), { mode: 0o600 });
  fs.renameSync(`${file}.${process.pid}`, file);
}

/** @param {Context} ctx */
function packetLimit(ctx) {
  const now = Number(mariadb(ctx, "SELECT @@GLOBAL.max_allowed_packet;")[0]?.[0]);
  if (!Number.isSafeInteger(now) || now <= 0) throw new DeployError("MariaDB tidak menyebutkan batas ukuran barisnya (max_allowed_packet)");
  return now;
}

/** @param {Context} ctx @param {number} bytes */
const setPacketLimit = (ctx, bytes) => mariadb(ctx, `SET GLOBAL max_allowed_packet=${bytes};`);

/**
 * Put the limit back that a load raised, also one that was killed; not while another load needs it. When it is no longer
 * what Shiplite made of it, somebody else has set it, and it stays. A failure is only logged: the next call tries again.
 * @param {Context} ctx
 */
export function restorePackets(ctx) {
  if (!fs.existsSync(packetsFile(ctx))) return;
  const packets = readPackets(ctx);
  if (packets !== null && packets.users.length > 0) return;
  try {
    if (packets !== null && packetLimit(ctx) === packets.raised) setPacketLimit(ctx, packets.before);
    fs.rmSync(packetsFile(ctx), { force: true });
  } catch (error) {
    ctx.sys.log(`! Batas ukuran baris MariaDB (max_allowed_packet) belum dapat dikembalikan ke ${Number(packets?.before) / MB} MB: ${error instanceof Error ? error.message : error}. Dicoba lagi pada pemulihan atau malam berikutnya.`);
  }
}

/**
 * Do something while the MariaDB that Shiplite installed takes statements of `need` bytes: a dump has a row in one
 * statement, twice as large as the row itself. The settings of another service are not ours to change.
 * @template T
 * @param {Context} ctx
 * @param {number} need
 * @param {() => Promise<T>} work with new connections: an open one keeps the limit it began with
 * @param {string} [what] has the row, for the error
 * @returns {Promise<T>}
 */
export async function withLargerPackets(ctx, need, work, what = "cadangan") {
  if (services(ctx).find(({ engine }) => engine === "mariadb")?.state !== "ours") return work();
  restorePackets(ctx);
  const now = packetLimit(ctx);
  const wanted = (Math.ceil(need / MB) + 1) * MB;
  const packets = readPackets(ctx);
  // One that another load raised can go down while this one works.
  if (wanted <= (packets?.before ?? now)) return work();
  if (need > MAX_PACKET) throw new DeployError(`${what} ini memuat baris sebesar ${Math.ceil(need / MB)} MB, sedangkan Shiplite memuat baris paling besar ${MAX_PACKET / MB} MB di dalam ${what} MariaDB`);
  const raised = Math.max(wanted, now);
  const me = thisProcess();
  // Written first: a process that is killed after it is raised cannot do it.
  writePackets(ctx, { before: packets?.before ?? now, raised, users: [...(packets?.users ?? []), me] });
  try {
    if (raised > now) setPacketLimit(ctx, raised);
    return await work();
  } finally {
    const last = readPackets(ctx);
    if (last !== null) {
      const at = last.users.findIndex(({ pid, start }) => pid === me.pid && start === me.start);
      writePackets(ctx, { ...last, users: last.users.filter((_, index) => index !== at) });
    }
    restorePackets(ctx);
  }
}

// ---- Size and content -----------------------------------------------------------------------

/**
 * Size and open connections of databases that Shiplite made. Not in the result: one that is gone or belongs to another
 * user, one whose size could not be read in time, and all those of a server that does not answer.
 * @param {Context} ctx
 * @param {Connection[]} connections
 * @returns {Map<string, { bytes: number, connections: number }>} key: the user of the connection, unique on the server
 */
export function databaseStats(ctx, connections) {
  const ours = connections.filter(canBeOurs);
  const options = { seconds: SIZE_SECONDS, each: true };
  const postgresPorts = [...new Set(ours.flatMap(({ engine, port }) => (engine === "postgres" ? port : [])))];
  const answers = postgresPorts.map((port) => () => {
    const here = ours.filter((connection) => connection.engine === "postgres" && connection.port === port);
    return postgres(ctx, { port }, here.map(postgresStats).join("\n"), options);
  });
  const rest = ours.filter(({ engine }) => engine !== "postgres");
  if (rest.length > 0) answers.push(() => mariadb(ctx, rest.map(mariadbStats).join("\n"), options));
  return new Map(
    answers.flatMap((ask) => {
      try {
        return ask().flatMap(([user = "", bytes, open, unread]) =>
          unread === "0" ? [/** @type {const} */ ([user, { bytes: Number(bytes), connections: Number(open) }])] : [],
        );
      } catch (error) {
        if (error instanceof DeployError) return [];
        throw error;
      }
    }),
  );
}

/** @param {Connection} connection @returns {string} one row: user, bytes, connections, tables that could not be read */
const postgresStats = ({ database, user }) =>
  `SELECT '${user}', pg_database_size(oid), (SELECT count(*) FROM pg_stat_activity WHERE datid = d.oid), 0 FROM pg_database d ` +
  `WHERE datname = '${database}' AND pg_get_userbyid(datdba) = '${user}';`;

/** MariaDB answers NULL for a table that somebody has locked. @param {Connection} connection @returns {string} like postgresStats */
const mariadbStats = ({ database, user }) =>
  `SELECT '${user}', COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0), (SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE USER = '${user}'), ` +
  `COALESCE(SUM(TABLE_TYPE = 'BASE TABLE' AND DATA_LENGTH IS NULL), 0) FROM information_schema.TABLES WHERE TABLE_SCHEMA = '${database}' ` +
  `HAVING ${hasRight({ database, user })} AND EXISTS (SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '${database}');`;

/**
 * How many connections the users of these databases have open; only that, so it can be asked often.
 * @param {Context} ctx
 * @param {Connection[]} connections
 * @returns {Map<string, number>} by user; without those of a server that does not answer in time
 */
export function openConnections(ctx, connections) {
  const ours = connections.filter(canBeOurs);
  const options = { seconds: SIZE_SECONDS, within: SIZE_SECONDS + 2 };
  const named = (/** @type {Connection[]} */ list) => list.map(({ user }) => `'${user}'`).join(", ");
  const asks = [...new Set(ours.flatMap(({ engine, port }) => (engine === "postgres" ? port : [])))].map((port) => {
    const users = named(ours.filter((connection) => connection.engine === "postgres" && connection.port === port));
    return () => postgres(ctx, { port }, `SELECT rolname, (SELECT count(*) FROM pg_stat_activity WHERE usesysid = r.oid) FROM pg_roles r WHERE rolname IN (${users});`, options);
  });
  const rest = named(ours.filter(({ engine }) => engine !== "postgres"));
  // A user has one account for each way in (accounts), but its connections count together.
  if (rest !== "") asks.push(() => mariadb(ctx, `SELECT DISTINCT User, (SELECT COUNT(*) FROM information_schema.PROCESSLIST p WHERE p.USER = u.User) FROM mysql.user u WHERE User IN (${rest});`, options));
  return new Map(asks.flatMap((ask) => {
    try {
      return ask().map(([user = "", open]) => /** @type {const} */ ([user, Number(open)]));
    } catch (error) {
      if (error instanceof DeployError) return [];
      throw error;
    }
  }));
}

/** Has this user the right that createDatabase gave it? @param {{ database: string, user: string }} connection */
const hasRight = ({ database, user }) =>
  `EXISTS (SELECT 1 FROM mysql.db WHERE User = '${user}' AND LOWER(REPLACE(Db, CHAR(92 USING utf8mb4), '')) = '${database.toLowerCase()}')`;

/**
 * Has this database nothing in it: no tables, views, sequences, routines, events, or types?
 * @param {Context} ctx
 * @param {Connection} connection made by createDatabase
 * @returns {boolean}
 * @throws {DeployError} it cannot be determined, or the database belongs to another user
 */
export function isEmpty(ctx, connection) {
  checkOurs(connection);
  const { engine, port, database, user } = connection;
  const [[owner = ""] = [], [empty = ""] = []] =
    engine === "postgres"
      ? postgres(
          ctx,
          { port, database },
          `SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database();\n${emptySql(engine)}`,
        )
      : mariadb(ctx, `SELECT IF(${hasRight(connection)}, '${user}', '-');\n${emptySql(engine, `'${database}'`)}`);
  if (owner !== user) throw new DeployError(`isi database "${database}" tidak diperiksa: bukan milik pengguna di catatan ini`);
  if (empty !== "t" && empty !== "f") throw new DeployError(`isi database "${database}" tidak dapat diperiksa`);
  return empty === "t";
}
