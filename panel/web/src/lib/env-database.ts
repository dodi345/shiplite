import type { DatabaseConnection, DatabaseVariable } from "../api";

// Splits a pasted .env into the lines of the database and the other variables. It runs in the browser, and its result,
// which may hold a password, stays in memory: never in the draft or in storage. The names are recognized as the engine
// does (engine/lib/db-variables.js); engine/test/fixtures/database-variables.json holds both to it.

type Part = DatabaseVariable["part"];
/** The engine as an app asks for it; MariaDB counts as mysql. */
type Kind = "postgres" | "mysql";

export type PastedConnection = Partial<
  Pick<DatabaseConnection, "host" | "port" | "database" | "user" | "password" | "options">
>;
export type PastedDatabase = {
  engine: Kind | null;
  variables: DatabaseVariable[];
  connection: PastedConnection;
  /** The address is this server, or there is none. */
  local: boolean;
  /** The lines describe more than one database; see pastedDatabases. */
  conflict: boolean;
};

const PART_RE =
  /^(DB|DATABASE|MYSQL|MARIADB|POSTGRES|POSTGRESQL|PG)_?(HOST|HOSTNAME|SERVER|PORT|DATABASE|DATABASE_NAME|DBNAME|NAME|DB|USER|USERNAME|PASSWORD|PASS|PWD|URL|URI)$/i;
const SUFFIXES: Record<string, Part> = {
  HOST: "host",
  HOSTNAME: "host",
  SERVER: "host",
  PORT: "port",
  DATABASE: "database",
  DATABASE_NAME: "database",
  DBNAME: "database",
  NAME: "database",
  DB: "database",
  USER: "user",
  USERNAME: "user",
  PASSWORD: "password",
  PASS: "password",
  PWD: "password",
  URL: "url",
  URI: "url",
};
const DRIVERS: Record<string, Kind> = {
  pgsql: "postgres",
  postgres: "postgres",
  postgresql: "postgres",
  pg: "postgres",
  mysql: "mysql",
  mysql2: "mysql",
  mariadb: "mysql",
};
/** The word of an address or of DB_CONNECTION that a link accepts (engine/lib/db-variables.js). */
export const SCHEME_RE = /^[a-z][a-z0-9+.-]{0,39}$/;
const schemeOf = (word: string): Pick<DatabaseVariable, "scheme"> => {
  const scheme = word.toLowerCase();
  return SCHEME_RE.test(scheme) ? { scheme } : {};
};
/** DB_CONNECTION of an app whose DB_ variables are not of a database server. */
const NO_SERVER = /^(?:sqlite|sqlsrv|mongodb)$/i;
/** Addresses of a second or a test database, when only the value shows that a variable is one. */
const OTHER_DATABASE_RE = /TEST|SHADOW|SECOND|REPLICA|READ|OLD|BACKUP|SOURCE|LEGACY|REPORT/i;

const kindOf = (word: string): Kind | null => {
  const base = word.toLowerCase().split("+")[0] ?? "";
  return Object.hasOwn(DRIVERS, base) ? (DRIVERS[base] ?? null) : null;
};

const partOfName = (name: string): Part | null => {
  if (name.toUpperCase() === "DB_CONNECTION") return "connection";
  const suffix = PART_RE.exec(name)?.[2];
  return suffix === undefined ? null : (SUFFIXES[suffix.toUpperCase()] ?? null);
};

/** Separate parts of one family describe one database. */
const familyOf = (name: string): Kind | "db" => {
  const prefix = name.toUpperCase();
  if (prefix.startsWith("MYSQL") || prefix.startsWith("MARIADB")) return "mysql";
  return prefix.startsWith("PG") || prefix.startsWith("POSTGRES") ? "postgres" : "db";
};

/** This server, or a name without a dot, as Docker uses. */
const isLocalHost = (host: string): boolean =>
  host === "::1" || host === "127.0.0.1" || !/[.:]/.test(host);

const decode = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};
const portOf = (text: string): number | null => {
  const port = Number(text);
  return /^\d{1,5}$/.test(text) && port >= 1 && port <= 65535 ? port : null;
};

/** Everything before the last "@" is the login, whatever characters the password has. */
function readAddress(value: string): { scheme: string; connection: PastedConnection } {
  const match = /^([a-z][a-z0-9+.-]{0,30}):(\/\/)?(.*)$/i.exec(value);
  if (match === null) return { scheme: "", connection: {} };
  const [, scheme = "", slashes, rest = ""] = match;
  if (slashes === undefined) return { scheme, connection: {} };
  const at = rest.lastIndexOf("@");
  const login = at === -1 ? "" : rest.slice(0, at);
  const [, authority = "", path = "", query = ""] =
    /^([^/?#]*)(?:\/([^?#]*))?(?:\?([^#]*))?/.exec(rest.slice(at + 1)) ?? [];
  const [, host = "", port = ""] =
    /^\[([^\]]*)\](?::(\d*))?$/.exec(authority) ?? /^([^:]*)(?::(\d*))?$/.exec(authority) ?? [];
  const colon = login.indexOf(":");
  const connection: PastedConnection = {};
  if (host) connection.host = host;
  const number = portOf(port);
  if (number !== null) connection.port = number;
  if (path) connection.database = decode(path);
  const user = colon === -1 ? login : login.slice(0, colon);
  if (user) connection.user = decode(user);
  if (colon !== -1) connection.password = decode(login.slice(colon + 1));
  if (query) connection.options = query;
  return { scheme, connection };
}

/** The variables that describe one database: the separate parts of one family, or one address. */
type Group = {
  /** "db", "mysql", "postgres", or "url NAME". */
  key: string;
  names: string[];
  /** At least one of them has a value. */
  filled: boolean;
  engine: Kind | null;
  connection: PastedConnection;
};

const LOOPBACK = ["localhost", "127.0.0.1", "::1"];
/** The name of a container can be this server, but two different names are two servers. */
const sameHost = (a: string, b: string): boolean =>
  a === b || (isLocalHost(a) && isLocalHost(b) && (LOOPBACK.includes(a) || LOOPBACK.includes(b)));
const differs = <T>(
  a: T | null | undefined,
  b: T | null | undefined,
  same: (a: T, b: T) => boolean = Object.is,
): boolean => a !== undefined && a !== null && b !== undefined && b !== null && !same(a, b);
const contradicts = (a: Group, b: Group): boolean =>
  differs(a.engine, b.engine) ||
  differs(a.connection.database, b.connection.database) ||
  differs(a.connection.port, b.connection.port) ||
  differs(a.connection.host, b.connection.host, sameHost);

const PORTS: Record<Kind, number> = { postgres: 5432, mysql: 3306 };
/** All but the host, which has more than one name. */
const targetOf = ({ engine, connection: { host, port, database, user } }: Group): string =>
  JSON.stringify([engine, host === undefined, port ?? (engine && PORTS[engine]), database, user]);
const MAIN_ADDRESSES = ["url DATABASE_URL", "url DB_URL"];
/** DB_* beside the usual address: two forms of the same database, as frameworks have them. */
const isUsualPair = (a: Group, b: Group): boolean =>
  (a.key === "db" && MAIN_ADDRESSES.includes(b.key)) ||
  (b.key === "db" && MAIN_ADDRESSES.includes(a.key));
/** An address without a port means the usual one; a missing DB_PORT says nothing. */
const portSaid = ({ key, engine, connection: { host, port } }: Group) =>
  port ?? (key.startsWith("url ") && host !== undefined && engine ? PORTS[engine] : undefined);
/** No value that both give differs. */
const agrees = (a: Group, b: Group): boolean =>
  !contradicts(a, b) &&
  !differs(portSaid(a), portSaid(b)) &&
  !differs(a.connection.user, b.connection.user) &&
  !differs(a.connection.password, b.connection.password);
/** Two forms of one database, which get the same values. A pooler differs from its database by just the port. */
const isSame = (a: Group, b: Group): boolean =>
  isUsualPair(a, b) ? !contradicts(a, b) : targetOf(a) === targetOf(b) && agrees(a, b);

/** Most certain first, as the engine ranks them. */
const ORDER = ["db", ...MAIN_ADDRESSES, "mysql", "postgres"];
const rank = ({ key }: Group) => ORDER.indexOf(key) + 1 || ORDER.length + 1;

/** `alike` say nothing else than the members, but are not known to be another form of them. */
type Database = { members: Group[]; alike: Group[] };

/** A group without a value says nothing, unless all are like that. */
function databasesOf(groups: Group[]): Database[] {
  const ranked = [...groups].sort((a, b) => rank(a) - rank(b));
  const filled = ranked.filter((group) => group.filled);
  const databases: Database[] = [];
  for (const group of filled.length > 0 ? filled : ranked) {
    const fits = (one: Group) => agrees(one, group);
    const same = databases.find(
      ({ members, alike }) => members.every((one) => isSame(one, group)) && alike.every(fits),
    );
    const near = databases.find(({ members, alike }) => [...members, ...alike].every(fits));
    if (same) same.members.push(group);
    else if (near) near.alike.push(group);
    else databases.push({ members: [group], alike: [] });
  }
  if (filled.length === 0) return databases.slice(0, 1);
  for (const group of ranked) {
    if (!group.filled)
      databases
        .find(({ members }) => members.some((one) => isUsualPair(one, group)))
        ?.members.push(group);
  }
  return databases;
}

function readLines(values: Record<string, string>, known: DatabaseVariable[]) {
  const entries = Object.entries(values);
  const driver = entries.find(([name]) => name.toUpperCase() === "DB_CONNECTION")?.[1] ?? "";
  const variables: DatabaseVariable[] = [];
  const rest: [string, string][] = [];
  const groups = new Map<string, Group>();
  const ports = new Map<Group, Kind>();

  for (const [name, value] of entries) {
    const declared = known.find((variable) => variable.name === name);
    const address = readAddress(value);
    let part = declared?.part ?? partOfName(name);
    if (part === null && kindOf(address.scheme) !== null && !OTHER_DATABASE_RE.test(name))
      part = "url";
    const family = familyOf(name);
    // SQLite and the like: a variable of the app, not of a database server.
    const elsewhere =
      part === "url"
        ? address.scheme !== "" && kindOf(address.scheme) === null
        : family === "db" && NO_SERVER.test(driver);
    if (part === null || elsewhere) {
      rest.push([name, value]);
      continue;
    }
    const key = part === "url" ? `url ${name}` : family;
    const group = groups.get(key) ?? {
      key,
      names: [],
      filled: false,
      engine: part === "url" || family === "db" ? null : family,
      connection: {},
    };
    groups.set(key, group);
    group.names.push(name);
    group.filled ||= value !== "";
    let variable: DatabaseVariable = { name, part };
    const set = group.connection;
    if (part === "connection" && kindOf(value) !== null) {
      variable = { ...variable, ...schemeOf(value) };
      group.engine = kindOf(value);
    } else if (part === "url") {
      if (kindOf(address.scheme) !== null) {
        variable = { ...variable, ...schemeOf(address.scheme) };
        group.engine ??= kindOf(address.scheme);
      }
      Object.assign(set, address.connection);
    } else if (part === "port") {
      const port = portOf(value);
      if (port !== null) set.port = port;
      if (port === 3306 || port === 5432) ports.set(group, port === 3306 ? "mysql" : "postgres");
    } else if (part !== "connection" && value !== "") {
      set[part] = value;
    }
    variables.push(variable);
  }
  // The usual port names the engine only if nothing else does.
  for (const [group, kind] of ports) group.engine ??= kind;
  return { variables, rest, databases: databasesOf([...groups.values()]) };
}

/**
 * The names of the lines of each database, most certain first; `alike` are other lines whose values agree with them. A
 * line without a value is in none of them, unless it is the other form of DB_* or DATABASE_URL.
 */
export function pastedDatabases(
  values: Record<string, string>,
  known: DatabaseVariable[],
): { names: string[]; alike: string[] }[] {
  const namesOf = (groups: Group[]) => {
    const names = groups.flatMap((group) => group.names);
    return Object.keys(values).filter((name) => names.includes(name));
  };
  return readLines(values, known).databases.map(({ members, alike }) => ({
    names: namesOf(members),
    alike: namesOf(alike),
  }));
}

/**
 * `known` = the variables the repository was found to use; they count also under a name of its own. With a conflict the
 * connection is that of the most certain database.
 */
export function splitDatabase(
  values: Record<string, string>,
  known: DatabaseVariable[],
): { database: PastedDatabase | null; rest: Record<string, string> } {
  const { variables, rest, databases } = readLines(values, known);
  const [main, ...others] = databases;
  if (main === undefined) return { database: null, rest: values };
  const groups = [...main.members, ...main.alike];
  const engine = groups.find((group) => group.engine !== null)?.engine ?? null;
  // What the most certain lines say counts.
  const connection: PastedConnection = Object.assign(
    {},
    ...groups.map((group) => group.connection).reverse(),
  );
  const local = connection.host === undefined || isLocalHost(connection.host);
  return {
    database: { engine, variables, connection, local, conflict: others.length > 0 },
    rest: Object.fromEntries(rest),
  };
}
