// @ts-check
// The variables of an app that belong to its database: which names a repository uses (suggestDatabase) and which values
// they get (variableValues). The repository is written by others; of the values in its example of the variables only
// the database name, the engine, and the scheme of an address leave this module.
import { envExample, MAX_LINES, own, parseObject } from "./detect-repo.js";

/** @typedef {import("./databases.js").Connection} Connection */
/** @typedef {import("./databases.js").Part} Part */
/** @typedef {import("./databases.js").Variable} Variable */
/** @typedef {import("./detect-repo.js").Repo} Repo */
/** @typedef {"postgres" | "mysql"} Kind the engine as a repository asks for it; MariaDB counts as mysql */
/** @typedef {{ engine: Kind | null, name: string | null, variables: Variable[], evidence: string | null }} Suggestion */

// ── Names ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

const PART_RE = /^(DB|DATABASE|MYSQL|MARIADB|POSTGRES|POSTGRESQL|PG)_?(HOST|HOSTNAME|SERVER|PORT|DATABASE|DATABASE_NAME|DBNAME|NAME|DB|USER|USERNAME|PASSWORD|PASS|PWD|URL|URI)$/i;
/** @type {Record<string, Part>} */
const SUFFIXES = {
  HOST: "host", HOSTNAME: "host", SERVER: "host", PORT: "port", DATABASE: "database", DATABASE_NAME: "database", DBNAME: "database",
  NAME: "database", DB: "database", USER: "user", USERNAME: "user", PASSWORD: "password", PASS: "password", PWD: "password",
  URL: "url", URI: "url",
};

/** What a link accepts as the word of an address or of DB_CONNECTION (lib/db-admin.js). */
export const SCHEME_RE = /^[a-z][a-z0-9+.-]{0,39}$/;

/** The word as a suggested variable may carry it; none when a link would refuse it. @param {string} word */
const schemeOf = (word) => (SCHEME_RE.test(word.toLowerCase()) ? { scheme: word.toLowerCase() } : {});

/** The part of a database that a variable of this name holds; null = not a database variable. @param {string} name @returns {Part | null} */
export function variablePart(name) {
  if (name.toUpperCase() === "DB_CONNECTION") return "connection";
  const suffix = PART_RE.exec(name)?.[2];
  return suffix === undefined ? null : (SUFFIXES[suffix.toUpperCase()] ?? null);
}

/** @param {string} name */
const familyOf = (name) => {
  const prefix = name.toUpperCase();
  if (prefix.startsWith("MYSQL") || prefix.startsWith("MARIADB")) return "mysql";
  return prefix.startsWith("PG") || prefix.startsWith("POSTGRES") ? "postgres" : "db";
};

/** Words that name a driver in DB_CONNECTION or in front of "://". @type {Record<string, Kind>} */
const DRIVERS = { pgsql: "postgres", postgres: "postgres", postgresql: "postgres", pg: "postgres", mysql: "mysql", mysql2: "mysql", mariadb: "mysql" };
/** @param {string} word e.g. "mysql+pymysql" @returns {Kind | null} */
const kindOf = (word) => {
  const base = word.toLowerCase().split("+")[0] ?? "";
  return Object.hasOwn(DRIVERS, base) ? (DRIVERS[base] ?? null) : null;
};

/** Addresses of a second or a test database, when only the value shows that a variable is one. */
const OTHER_DATABASE_RE = /TEST|SHADOW|SECOND|REPLICA|READ|OLD|BACKUP|SOURCE|LEGACY|REPORT/i;

/** This server, or a name without a dot, as Docker uses. @param {string} host */
const isLocalHost = (host) => host === "::1" || host === "127.0.0.1" || !/[.:]/.test(host);

// ── The repository ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** @typedef {{ name: string, value: string, commented: boolean }} Line */

/** @param {Repo} r @returns {Line[]} the last value of a name counts, in the order of first appearance */
function exampleLines(r) {
  const file = envExample(r);
  /** @type {Map<string, Line>} */
  const found = new Map();
  for (const text of (file ? (r.text(file) ?? "") : "").split("\n", MAX_LINES)) {
    if (text.length > 500) continue;
    const match = /^\s*(#\s*)?(?:export\s+)?([A-Za-z_][A-Za-z0-9_]{0,63})\s*=(.*)$/.exec(text.replace(/\r$/, ""));
    if (match === null) continue;
    const [, mark, name = "", rest = ""] = match;
    const trimmed = rest.trim();
    const quoted = /^(["'])(.*?)\1/.exec(trimmed)?.[2];
    const value = quoted ?? trimmed.replace(/(^|\s)#.*$/, "").trim();
    const commented = mark !== undefined;
    // A line that only is a comment never replaces a real one.
    if (!commented || found.get(name)?.commented !== false) found.set(name, { name, value, commented });
  }
  return [...found.values()];
}

/** A database name that Shiplite can create; anything else stays in the repository. @param {string} value */
const databaseName = (value) =>
  /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(value) && !/^(?:postgres|template[01]|mysql|sys|information_schema|performance_schema)$/i.test(value) ? value : "";

/**
 * Scheme, host, and database of an address. Whatever stands before the last "@" may be a password with any character in
 * it, so it is never looked at.
 * @param {string} value
 */
function readAddress(value) {
  const match = /^([a-z][a-z0-9+.-]{0,30}):(\/\/)?(.*)$/i.exec(value);
  if (match === null) return { scheme: "", host: "", database: "" };
  const [, scheme = "", slashes, rest = ""] = match;
  if (slashes === undefined) return { scheme, host: "", database: "" };
  const after = rest.slice(rest.lastIndexOf("@") + 1).split(/[?#]/)[0] ?? "";
  const [authority = "", database = "", ...more] = after.split("/");
  const host = authority.startsWith("[") ? authority.slice(1, authority.indexOf("]")) : (authority.split(":")[0] ?? "");
  return { scheme, host, database: more.length === 0 ? databaseName(database) : "" };
}

/** The datasource of Prisma. @param {Repo} r */
function prismaSource(r) {
  for (const file of ["prisma/schema.prisma", "schema.prisma"]) {
    let inside = false;
    let provider = "";
    /** @type {string[]} */
    const names = [];
    for (const line of r.lines(file)) {
      if (/^\s*datasource\s+\w+\s*\{/.test(line)) inside = true;
      else if (inside && /^\s*\}/.test(line)) break;
      else if (inside) {
        provider = /^\s*provider\s*=\s*"([a-z]+)"/.exec(line)?.[1] ?? provider;
        const name = /^\s*(?:url|directUrl)\s*=\s*env\(\s*"([A-Za-z_][A-Za-z0-9_]{0,63})"\s*\)/.exec(line)?.[1];
        if (name !== undefined) names.push(name);
      }
    }
    if (provider !== "") return { file, provider, names };
  }
  return null;
}

/** @type {[file: string, library: string, kind: Kind, line: RegExp][]} */
const LINE_LIBRARIES = [
  ["go.mod", "github.com/jackc/pgx", "postgres", /github\.com\/jackc\/pgx/],
  ["go.mod", "github.com/lib/pq", "postgres", /github\.com\/lib\/pq\b/],
  ["go.mod", "gorm.io/driver/postgres", "postgres", /gorm\.io\/driver\/postgres\b/],
  ["go.mod", "github.com/go-sql-driver/mysql", "mysql", /github\.com\/go-sql-driver\/mysql\b/],
  ["go.mod", "gorm.io/driver/mysql", "mysql", /gorm\.io\/driver\/mysql\b/],
  ["Cargo.toml", "tokio-postgres", "postgres", /^\s*(?:tokio-)?postgres\s*=/],
  ["Cargo.toml", "mysql", "mysql", /^\s*mysql(?:_async)?\s*=/],
  ["Cargo.toml", "sqlx", "postgres", /^\s*sqlx\b.*"postgres"/],
  ["Cargo.toml", "sqlx", "mysql", /^\s*sqlx\b.*"mysql"/],
  ["Cargo.toml", "diesel", "postgres", /^\s*diesel\b.*"postgres"/],
  ["Cargo.toml", "diesel", "mysql", /^\s*diesel\b.*"mysql"/],
  ["Gemfile", "pg", "postgres", /^\s*gem\s+["']pg["']/],
  ["Gemfile", "mysql2", "mysql", /^\s*gem\s+["'](?:mysql2|trilogy)["']/],
];

const PYTHON_RE = /(?:^\s*|["'])(psycopg2-binary|psycopg2|psycopg|asyncpg|pymysql|mysqlclient|mysql-connector-python|aiomysql|asyncmy|sqlalchemy)(?![\w-])/i;

/**
 * The database library of the app. Libraries of both engines decide nothing.
 * @param {Repo} r
 * @returns {{ kind: Kind, evidence: string, parts: boolean, scheme: string } | null} parts: separate variables, as is usual in PHP
 */
function libraryOf(r) {
  /** @type {{ kind: Kind, library: string, file: string }[]} */
  const found = [];
  const add = (/** @type {Kind} */ kind, /** @type {string} */ library, /** @type {string} */ file) => found.push({ kind, library, file });
  for (const [library, kind] of /** @type {const} */ ([["pg", "postgres"], ["postgres", "postgres"], ["mysql2", "mysql"], ["mysql", "mysql"], ["mariadb", "mysql"]])) {
    if (library in r.deps) add(kind, library, "package.json");
  }
  const python = new Map();
  for (const file of ["requirements.txt", "pyproject.toml"]) {
    for (const line of r.lines(file)) {
      const library = PYTHON_RE.exec(line)?.[1]?.toLowerCase();
      if (library !== undefined) python.set(library, file);
    }
  }
  for (const [library, file] of python) {
    if (library !== "sqlalchemy") add(/psycopg|asyncpg/.test(library) ? "postgres" : "mysql", library, file);
  }
  const required = own(parseObject(r.text("composer.json")), "require");
  for (const [library, kind] of /** @type {const} */ ([["ext-pdo_pgsql", "postgres"], ["ext-pgsql", "postgres"], ["ext-pdo_mysql", "mysql"], ["ext-mysqli", "mysql"]])) {
    if (own(required, library) !== undefined) add(kind, library, "composer.json");
  }
  for (const [file, library, kind, re] of LINE_LIBRARIES) {
    if (r.lines(file).some((line) => re.test(line))) add(kind, library, file);
  }
  const [first] = found;
  if (first === undefined || found.some(({ kind }) => kind !== first.kind)) return null;
  // SQLAlchemy takes its driver from the address.
  const driver = python.has("sqlalchemy") ? ["asyncpg", "psycopg", "pymysql", "aiomysql", "asyncmy"].find((name) => python.has(name)) : undefined;
  return {
    kind: first.kind,
    evidence: `pustaka ${first.library} di ${first.file}`,
    parts: first.file === "composer.json",
    scheme: driver === undefined ? "" : `${first.kind === "postgres" ? "postgresql" : "mysql"}+${driver}`,
  };
}

// ── Suggestion ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** @typedef {{ variables: Variable[], engine: Kind | null, database: string, host: string }} Group the variables of one database */

/** @param {Group} a @param {Group} b */
const isSame = (a, b) =>
  (a.engine === null || b.engine === null || a.engine === b.engine) &&
  (a.database === "" || b.database === "" || a.database === b.database) &&
  (a.host === "" || b.host === "" || a.host === b.host || (isLocalHost(a.host) && isLocalHost(b.host)));

/** @param {Group} group @param {Line} line @param {Part} part */
function addLine(group, { name, value }, part) {
  /** @type {Variable} */
  const variable = { name, part };
  if (part === "connection" && kindOf(value) !== null) {
    Object.assign(variable, schemeOf(value));
    group.engine = kindOf(value);
  } else if (part === "url") {
    const { scheme, host, database } = readAddress(value);
    if (kindOf(scheme) !== null) {
      Object.assign(variable, schemeOf(scheme));
      group.engine ??= kindOf(scheme);
    }
    group.database ||= database;
    group.host ||= host;
  } else if (part === "database") group.database ||= databaseName(value);
  else if (part === "host") group.host ||= value;
  else if (part === "port" && (value === "3306" || value === "5432")) group.engine ??= value === "3306" ? "mysql" : "postgres";
  group.variables.push(variable);
}

const newGroup = (/** @type {Kind | null} */ engine = null) => /** @type {Group} */ ({ variables: [], engine, database: "", host: "" });

/** @param {Kind | null} engine @param {string | null} name @param {Variable[]} variables @param {string | null} evidence @returns {Suggestion} */
const suggestion = (engine, name, variables, evidence) => ({ engine, name, variables, evidence });
const nothing = (/** @type {string | null} */ evidence = null) => suggestion(null, null, [], evidence);

/**
 * The database a repository asks for, from the example of its variables, Prisma, or its libraries, in that order. When it
 * names more than one database, only the main one is suggested.
 * @param {Repo} r
 * @returns {Suggestion} variables empty = no database server is known
 */
export function suggestDatabase(r) {
  const prisma = prismaSource(r);
  if (prisma && !Object.hasOwn(DRIVERS, prisma.provider)) return nothing(prisma.provider === "sqlite" ? `SQLite di ${prisma.file}` : null);
  const lines = exampleLines(r);
  const driver = lines.find((line) => !line.commented && line.name.toUpperCase() === "DB_CONNECTION")?.value.toLowerCase() ?? "";
  if (/^(?:sqlite|sqlsrv|mongodb)$/.test(driver)) return nothing(driver === "sqlite" ? `SQLite di ${envExample(r)}` : null);

  /** @type {Map<string, Group>} */
  const groups = new Map();
  const group = (/** @type {string} */ key, /** @type {Kind | null} */ engine = null) => {
    const known = groups.get(key) ?? newGroup(engine);
    groups.set(key, known);
    return known;
  };
  let sqlite = false;
  for (const line of lines) {
    let part = variablePart(line.name);
    const declared = prisma?.names.includes(line.name) === true;
    // Laravel comments out what SQLite does not need; with a server engine those names are needed.
    if (line.commented && !(kindOf(driver) !== null && part !== null && familyOf(line.name) === "db")) continue;
    const { scheme } = readAddress(line.value);
    if (declared) part = "url";
    else if (part === null && kindOf(scheme) !== null && !OTHER_DATABASE_RE.test(line.name)) part = "url";
    if (part === null) continue;
    if (part === "url" && scheme !== "" && kindOf(scheme) === null) {
      sqlite ||= scheme === "sqlite" || scheme === "file";
      continue;
    }
    const family = familyOf(line.name);
    const key = declared ? "prisma" : part === "url" ? `url ${line.name}` : family;
    addLine(group(key, family === "db" ? null : family), line, part);
  }
  if (prisma) {
    const source = group("prisma");
    source.engine = kindOf(prisma.provider);
    for (const name of prisma.names) {
      if (!source.variables.some((variable) => variable.name === name)) source.variables.push({ name, part: "url" });
    }
    if (source.variables.length === 0) groups.delete("prisma");
  }

  // Most certain first: what Prisma reads, separate parts, the usual address, then the variables of a database image.
  const order = ["prisma", "db", "url DATABASE_URL", "url DB_URL", "mysql", "postgres"];
  const rank = (/** @type {string} */ key) => (order.indexOf(key) + 1 || order.length + 1);
  const [main, ...others] = [...groups].sort((a, b) => rank(a[0]) - rank(b[0])).map(([, value]) => value);
  const library = libraryOf(r);
  if (main === undefined) {
    if (sqlite) return nothing(`SQLite di ${envExample(r)}`);
    if (library === null) return nothing();
    const variables = library.parts
      ? /** @type {Variable[]} */ ([["DB_HOST", "host"], ["DB_PORT", "port"], ["DB_DATABASE", "database"], ["DB_USERNAME", "user"], ["DB_PASSWORD", "password"]].map(([name, part]) => ({ name, part })))
      : [{ name: "DATABASE_URL", part: /** @type {Part} */ ("url"), ...(library.scheme ? { scheme: library.scheme } : {}) }];
    return suggestion(library.kind, null, variables, library.evidence);
  }
  for (const other of others) {
    if (!isSame(main, other)) continue;
    main.variables.push(...other.variables);
    main.engine ??= other.engine;
    main.database ||= other.database;
    main.host ||= other.host;
  }
  const at = new Map(lines.map(({ name }, index) => [name, index]));
  main.variables.sort((a, b) => (at.get(a.name) ?? lines.length) - (at.get(b.name) ?? lines.length));
  const evidence = prisma && groups.has("prisma") ? `datasource di ${prisma.file}` : `variabel database di ${envExample(r)}`;
  return suggestion(main.engine ?? library?.kind ?? null, main.database || null, main.variables, evidence);
}

// ── Values ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The value of every variable for this database. Only the address is encoded; the other parts are as they are.
 * @param {Connection} connection
 * @param {Variable[]} variables
 * @returns {Record<string, string>}
 */
export function variableValues(connection, variables) {
  const { host, port, database, user, password, options } = connection;
  const kind = connection.engine === "postgres" ? "postgres" : "mysql";
  /** The word of the repository, if it fits this engine. @param {string | undefined} word */
  const fitting = (word, /** @type {string} */ fallback) => (word !== undefined && kindOf(word) === kind ? word : fallback);
  /** @param {Variable} variable */
  const value = ({ part, scheme }) => {
    switch (part) {
      case "connection":
        return fitting(scheme, kind === "postgres" ? "pgsql" : "mysql");
      case "url": {
        const query = options.replace(/^\?/, "");
        const address = host.includes(":") ? `[${host}]` : host;
        const login = `${encodeURIComponent(user)}:${encodeURIComponent(password)}`;
        return `${fitting(scheme, kind === "postgres" ? "postgresql" : "mysql")}://${login}@${address}:${port}/${encodeURIComponent(database)}${query ? `?${query}` : ""}`;
      }
      default:
        return String({ host, port, database, user, password }[part]);
    }
  };
  return Object.fromEntries(variables.map((variable) => [variable.name, value(variable)]));
}
