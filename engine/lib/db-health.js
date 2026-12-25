// @ts-check
// How the database services and the databases are, for the monitor of the panel. It asks every minute, so this only does
// cheap things: one question to systemd, one to the journal, one to each service, and one process that opens the ports of
// all connected databases. Without databases it runs nothing.
import fs from "node:fs";
import path from "node:path";
import { readDatabases } from "./databases.js";
import { databaseHealth } from "./db-backup.js";
import { installationOf } from "./db-service.js";
import { openConnections } from "./db-sql.js";
import { DeployError } from "./errors.js";
import { readSpaces, spacePaths } from "./spaces.js";

/** @typedef {import("./databases.js").Database} Database */
/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {{ paths: PlatformPaths, sys: import("./system.js").System }} Context */
/** @typedef {{ oomKills: number, restarts: number }} Counts */
/** @typedef {{ engine: "postgres" | "mariadb", unit: string }} ServiceUnit */
/** @typedef {{ engine: "postgres" | "mariadb", running: boolean, memoryBytes: number | null } & Counts} ServiceHealth */
/**
 * @typedef {object} DatabaseState
 * @property {string} id
 * @property {string} space
 * @property {string} name
 * @property {Database["origin"]} origin
 * @property {string} engine
 * @property {boolean | null} reachable does the port of a connected one open? null = not asked, or not known
 * @property {number | null} connections of one that was made here; null = not known
 * @property {number | null} limit
 */

/** What systemd writes when the kernel ended a process of a unit for its memory, and when it starts a unit again by itself. */
const MESSAGES = /** @type {const} */ ({ fe6faa94e7774663a0da52717891d8ef: "oomKills", "5eb03494b6584870a536b337290809b3": "restarts" });

/**
 * @param {Context & { spaces: readonly (string | null)[] }} ctx spaces: null = the server, so all, and its services
 * @returns {Promise<ReturnType<typeof databaseHealth> & { services: ServiceHealth[], databases: DatabaseState[] }>}
 */
export async function healthReport(ctx) {
  const { paths, spaces } = ctx;
  const { backups } = databaseHealth(ctx);
  const here = readSpaces(paths)
    .filter(({ id }) => spaces.includes(null) || spaces.includes(id))
    .flatMap(({ id: space, frozen }) => usableIn(spacePaths(paths, space)).map((database) => ({ database, space, frozen })));
  if (here.length === 0) return { backups, services: [], databases: [] };

  const units = serviceUnits(paths, here.map(({ database }) => database));
  const services = servicesOf(ctx, units);
  const isUp = (/** @type {Database} */ { connection }) => services.some(({ engine, running }) => running && engine === serviceOf(connection));
  const connections = openConnections(ctx, here.flatMap(({ database }) => (database.origin === "created" && isUp(database) ? [database.connection] : [])));
  const reachable = await reachability(ctx, here.flatMap(({ database, space, frozen }) => (database.origin === "connected" && !frozen ? [{ space, address: addressOf(database) }] : [])));
  return {
    backups,
    services: spaces.includes(null) ? services : [],
    databases: here.map(({ database, space }) => {
      const { id, name, origin, connection, connectionLimit } = database;
      const isOurs = origin === "created";
      return {
        id, space, name, origin, engine: connection.engine,
        reachable: isOurs ? null : (reachable.get(addressOf(database)) ?? null),
        connections: isOurs ? (connections.get(connection.user) ?? null) : null,
        limit: isOurs ? connectionLimit : null,
      };
    }),
  };
}

/** The databases of a space that are in use. A list that cannot be read: databaseHealth has reported it. @param {PlatformPaths} own */
function usableIn(own) {
  try {
    return readDatabases(own).filter(({ pending }) => pending === null);
  } catch (error) {
    if (error instanceof DeployError) return [];
    throw error;
  }
}

/** @param {import("./databases.js").Connection} connection @returns {"postgres" | "mariadb"} */
const serviceOf = ({ engine }) => (engine === "postgres" ? "postgres" : "mariadb");

// ---- Services ----------------------------------------------------------------------------------

/**
 * The units of the services that Shiplite installed or that hold a database made here. Only reads files.
 * @param {PlatformPaths} paths
 * @param {Database[]} databases
 * @returns {ServiceUnit[]}
 */
export function serviceUnits(paths, databases) {
  return /** @type {const} */ (["postgres", "mariadb"]).flatMap((engine) => {
    /** @type {string} */
    let unit;
    const held = databases.find(({ origin, connection }) => origin === "created" && serviceOf(connection) === engine)?.connection;
    if (held === undefined && installationOf(paths, engine) !== "complete") return [];
    if (engine === "postgres") unit = clusterUnit(paths, held?.port ?? null);
    else unit = held?.engine === "mysql" ? "mysql.service" : "mariadb.service";
    return [{ engine, unit }];
  });
}

/** There can be several clusters of PostgreSQL, each with its own unit and port. @param {PlatformPaths} paths @param {number | null} port */
function clusterUnit({ root }, port) {
  const top = path.join(root, "etc", "postgresql");
  const list = (/** @type {string} */ dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
  for (const version of list(top)) {
    for (const cluster of list(path.join(top, version))) {
      const file = path.join(top, version, cluster, "postgresql.conf");
      if (!fs.existsSync(file)) continue;
      const own = /^[ \t]*port[ \t]*=?[ \t]*'?(\d+)/m.exec(fs.readFileSync(file, "utf8"))?.[1];
      if (port !== null && Number(own) === port) return `postgresql@${version}-${cluster}.service`;
    }
  }
  return "postgresql@16-main.service";
}

/** @param {Context} ctx @param {ServiceUnit[]} units @returns {ServiceHealth[]} */
function servicesOf(ctx, units) {
  if (units.length === 0) return [];
  const names = units.map(({ unit }) => unit);
  const { stdout } = ctx.sys.run("systemctl", ["show", "-p", "Id", "-p", "ActiveState", "-p", "MemoryCurrent", ...names]);
  const blocks = stdout.split("\n\n");
  const counts = countsOf(ctx, names);
  return units.map(({ engine, unit }) => {
    const block = blocks.find((text) => text.split("\n").includes(`Id=${unit}`)) ?? "";
    const memory = /^MemoryCurrent=(\d{1,15})$/m.exec(block)?.[1];
    const running = /^ActiveState=(active|reloading)$/m.test(block);
    return { engine, running, memoryBytes: running && memory !== undefined ? Number(memory) : null, .../** @type {Counts} */ (counts[unit]) };
  });
}

/**
 * How often processes of these units were ended for their memory, and how often systemd started them again, since the server
 * started. The control group of a unit counts the first too, but it goes away with a restart. The journal does not; but it
 * has a limited size, so what was counted is kept in /run, which is empty after a start of the server.
 * @param {Context} ctx
 * @param {string[]} asked
 * @returns {Record<string, Counts>}
 */
function countsOf({ paths, sys }, asked) {
  const known = readCounts(paths.databaseHealth);
  // With a unit that is new everything is read again. Those of before stay: the cursor counts for all of them.
  const same = known !== null && known.cursor !== null && asked.every((unit) => unit in known.counts) ? known : null;
  const units = [...new Set([...asked, ...Object.keys(known?.counts ?? {})])];
  const { status, stdout } = sys.run("journalctl", [
    "-q", "-b", ...(same === null ? [] : [`--after-cursor=${same.cursor}`]),
    // Only systemd itself: an app can write these fields too.
    "_PID=1", ...Object.keys(MESSAGES).map((id) => `MESSAGE_ID=${id}`), ...units.map((unit) => `UNIT=${unit}`),
    "-o", "json", "--output-fields=MESSAGE_ID,UNIT",
  ]);
  /** @type {Record<string, Counts>} */
  const counts = Object.fromEntries(units.map((unit) => [unit, { oomKills: 0, restarts: 0, ...(same?.counts[unit]) }]));
  let cursor = same?.cursor ?? null;
  for (const line of status === 0 ? stdout.split("\n") : []) {
    const entry = parsed(line);
    const field = MESSAGES[/** @type {keyof typeof MESSAGES} */ (entry?.MESSAGE_ID)];
    const count = counts[entry?.UNIT];
    if (field === undefined || count === undefined) continue;
    count[field] += 1;
    cursor = String(entry.__CURSOR);
  }
  // What the journal has thrown away since then still counts.
  for (const [unit, before] of Object.entries(known?.counts ?? {})) {
    const now = /** @type {Counts} */ (counts[unit]);
    now.oomKills = Math.max(now.oomKills, before.oomKills);
    now.restarts = Math.max(now.restarts, before.restarts);
  }
  if (cursor !== (known?.cursor ?? null)) writeState(paths.databaseHealth, { cursor, counts });
  return counts;
}

/** @param {string} text @returns {any} null = no JSON */
function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** What an earlier round has kept in /run. @param {string} file @returns {any} null = nothing */
const readState = (file) => (fs.existsSync(file) ? parsed(fs.readFileSync(file, "utf8")) : null);

/** @param {string} file @returns {{ cursor: string | null, counts: Record<string, Counts> } | null} */
function readCounts(file) {
  const found = readState(file);
  return typeof found?.counts === "object" && found.counts !== null ? found : null;
}

/** @param {string} file @param {{ cursor: string | null, counts: Record<string, Counts> } | { waiting: string[] }} change */
function writeState(file, change) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ ...readState(file), ...change }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ---- Connected databases -----------------------------------------------------------------------

/** @param {Database} database */
const addressOf = ({ connection: { host, port } }) => `${host} ${port}`;

/**
 * Opens the port of each address that comes in, one "host port" per line, for at most 3 seconds, and writes "<number of the
 * line> 1", or 0 when it did not open. At most 20 at the same time, because each has a process outside the limits of its
 * space, and 10 seconds for all: of the rest nothing is written. Perl, because a server takes a connection that ends without
 * a login for an error, and MariaDB blocks an address after 100 of those. Here the last packet of the handshake is held back
 * (TCP_QUICKACK off) and the connection is reset (SO_LINGER 0), so the program behind the port never hears of it. Each address
 * has a process of its own, because nothing else ends the search for a name that takes too long.
 */
const PROBE = String.raw`
use strict; use Socket qw(:all); use POSIX ();
my @lines = <STDIN>; my %line; my $next = 0;
$SIG{ALRM} = sub { kill 'KILL', keys %line; exit };
alarm 10;
while (1) {
  if ($next == @lines || keys %line == 20) {
    my $pid = wait;
    last if $pid < 0;
    my $i = delete $line{$pid};
    print "$i ", ($? == 0 ? 1 : 0), "\n" if defined $i;
    next;
  }
  my $i = $next++;
  my $pid = fork;
  next unless defined $pid;
  if ($pid) { $line{$pid} = $i; next }
  $SIG{ALRM} = 'DEFAULT';
  alarm 3;
  my ($host, $port) = split ' ', $lines[$i];
  my ($error, @found) = getaddrinfo($host, $port, { socktype => SOCK_STREAM });
  my @open;
  for my $address (@found) {
    socket(my $socket, $address->{family}, SOCK_STREAM | SOCK_NONBLOCK, IPPROTO_TCP) or next;
    setsockopt($socket, IPPROTO_TCP, 12, pack('i', 0));
    setsockopt($socket, SOL_SOCKET, SO_LINGER, pack('ii', 1, 0));
    POSIX::_exit(0) if connect($socket, $address->{addr});
    push @open, $socket if $!{EINPROGRESS};
  }
  while (@open) {
    my $wanted = '';
    vec($wanted, fileno($_), 1) = 1 for @open;
    select(undef, $wanted, undef, undef) > 0 or next;
    for my $socket (grep { vec($wanted, fileno($_), 1) } @open) {
      POSIX::_exit(0) if unpack('i', getsockopt($socket, SOL_SOCKET, SO_ERROR)) == 0;
    }
    @open = grep { !vec($wanted, fileno($_), 1) } @open;
  }
  POSIX::_exit(1);
}
`;

/**
 * Every address once, in the order to ask them: one of each space, then the second of each, and so on. So a space with many
 * that never answer uses up only its own turns. In a space, and in a turn, those that wait the longest come first.
 * @param {{ space: string, address: string }[]} databases
 * @param {string[]} waiting
 * @returns {string[]}
 */
function inTurns(databases, waiting) {
  const place = new Map(waiting.map((address, i) => [address, i]));
  const wait = (/** @type {string} */ address) => place.get(address) ?? waiting.length;
  /** @type {Map<string, Set<string>>} */
  const spaces = new Map();
  for (const { space, address } of databases) spaces.set(space, (spaces.get(space) ?? new Set()).add(address));
  const turns = [...spaces.values()].flatMap((own) => [...own].sort((a, b) => wait(a) - wait(b)).map((address, turn) => ({ address, turn })));
  return [...new Set(turns.sort((a, b) => a.turn - b.turn || wait(a.address) - wait(b.address)).map(({ address }) => address))];
}

/**
 * Those of which nothing became known come first in the next round.
 * @param {Context & { spaces: readonly (string | null)[] }} ctx
 * @param {{ space: string, address: string }[]} databases
 * @returns {Promise<Map<string, boolean>>} without those of which nothing is known
 */
async function reachability({ paths, sys, spaces }, databases) {
  if (databases.length === 0) return new Map();
  const kept = readState(paths.databaseHealth)?.waiting;
  /** @type {string[]} */
  const waiting = Array.isArray(kept) ? kept : [];
  const asked = inTurns(databases, waiting);
  async function* source() {
    yield asked.map((address) => `${address}\n`).join("");
  }
  const { stdout } = await sys.pipe("perl", ["-e", PROBE], { source: source() }).catch(() => ({ stdout: "" }));
  const known = new Map([...stdout.matchAll(/^(\d+) ([01])$/gm)].flatMap(([, line, open]) => {
    const address = asked[Number(line)];
    return address === undefined ? [] : [/** @type {const} */ ([address, open === "1"])];
  }));
  // A question about some spaces only says nothing about the addresses of the others.
  const others = spaces.includes(null) ? [] : waiting.filter((address) => !asked.includes(address));
  const next = [...asked.filter((address) => !known.has(address)), ...others];
  if (next.join("\n") !== waiting.join("\n")) writeState(paths.databaseHealth, { waiting: next });
  return known;
}
