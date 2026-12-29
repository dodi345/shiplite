// @ts-check
// The database services of this server, one for all spaces: PostgreSQL 16 and MariaDB 10.11 from Ubuntu's own packages,
// and the programs that talk to a database. A service that Shiplite did not install is used, never changed or removed.
// What tells them apart is the settings file of Shiplite: it is written before the package, and gets its last line when
// the installation is complete, so a cut off installation is not "installed" and can simply be run again.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { aptGet, onServer, simulate, sourceFiles, sourcesIn, writeSettings } from "./apt.js";
import { DeployError, RuntimeError } from "./errors.js";
import { LockBusyError, withLock } from "./lock.js";
import { serverSize } from "./system.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {{ paths: PlatformPaths, sys: import("./system.js").System }} DbContext */
/** @typedef {"postgres" | "mariadb"} ServiceEngine */
/** @typedef {"absent" | "ours" | "existing" | "blocked"} ServiceState */
/**
 * @typedef {object} ServiceView
 * @property {ServiceEngine} engine
 * @property {ServiceState} state
 * @property {"postgres" | "mariadb" | "mysql"} product
 * @property {string | null} version
 * @property {number | null} port
 * @property {boolean} running
 * @property {string | null} problem
 */
/** @typedef {ServiceView & { memoryMb: number | null, databases: number }} Service */
/** @typedef {{ availableMb: number, afterMb: number, needsConsent: boolean }} Estimate */
/** @typedef {Service & { memoryBytes: number | null, estimate: Estimate | null }} ServiceDetail estimate only for state "absent" */

/** Measured with 15 connections and the settings below (design, "Pemakaian RAM"). */
const SERVICES = {
  postgres: { label: "PostgreSQL", port: 5432, memoryMb: 72, package: "postgresql" },
  mariadb: { label: "MariaDB", port: 3306, memoryMb: 97, package: "mariadb-server" },
};
/** Less than this left after installing needs a consent of its own. */
const LEFT_MB = 200;
const PG_VERSION = "16";
const PG_SOCKET = "/var/run/postgresql";
/** The last line of the settings file, once everything of the installation is done. */
const COMPLETE = "# shiplite: installation complete\n";
/** Databases that come with the service itself. */
const COUNT_SQL = {
  postgres: "SELECT count(*) FROM pg_database WHERE datname NOT IN ('postgres', 'template0', 'template1')",
  mariadb: "SELECT @@port, count(*) FROM information_schema.schemata WHERE schema_name NOT IN ('mysql', 'sys', 'information_schema', 'performance_schema')",
};

/** @param {unknown} error */
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/** @param {unknown} engine @returns {ServiceEngine} */
export function requireEngine(engine) {
  if (engine !== "postgres" && engine !== "mariadb") throw new DeployError('engine harus "postgres" atau "mariadb"');
  return engine;
}

/** @param {ServiceEngine} engine */
export const serviceLabel = (engine) => SERVICES[engine].label;

// ---- The settings of Shiplite ------------------------------------------------------------------

/** @param {PlatformPaths} paths @param {ServiceEngine} engine */
const configFile = ({ root }, engine) =>
  engine === "postgres"
    ? path.join(root, "etc", "postgresql", PG_VERSION, "main", "conf.d", "shiplite.conf")
    : path.join(root, "etc", "mysql", "mariadb.conf.d", "90-shiplite.cnf");

/**
 * @param {PlatformPaths} paths
 * @param {ServiceEngine} engine
 */
function configText(paths, engine) {
  const buffer = Math.min(256, Math.max(32, Math.floor(serverSize(paths).memoryMb / 32)));
  const header = "# Written by Shiplite, which installed this service. Changes in this file are lost when it is installed again.\n";
  if (engine === "postgres") {
    return `${header}listen_addresses = 'localhost'
shared_buffers = ${buffer}MB
max_connections = 40
max_parallel_workers_per_gather = 0
max_worker_processes = 2
autovacuum_max_workers = 1
work_mem = 2MB
maintenance_work_mem = 32MB
jit = off
`;
  }
  return `${header}[mariadbd]
bind-address=127.0.0.1
innodb_buffer_pool_size=${buffer}M
innodb_log_buffer_size=4M
key_buffer_size=1M
aria_pagecache_buffer_size=4M
max_connections=40
table_open_cache=200
query_cache_size=0
`;
}

/** @param {PlatformPaths} paths @param {ServiceEngine} engine @returns {"none" | "incomplete" | "complete"} */
export function installationOf(paths, engine) {
  try {
    return fs.readFileSync(configFile(paths, engine), "utf8").endsWith(COMPLETE) ? "complete" : "incomplete";
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return "none";
    throw error;
  }
}

/**
 * What lets PostgreSQL survive an OOM kill: Ubuntu's unit stops all of it when one process is killed, and never starts it
 * again. The unit of MariaDB does start it again. For services from before this, setup/install.sh writes the same file.
 */
const PG_DROP_IN = new URL("../templates/postgresql-shiplite.conf", import.meta.url);
/** @param {PlatformPaths} paths @param {string} cluster */
const dropInFile = ({ systemdDir }, cluster) => path.join(systemdDir, `postgresql@${PG_VERSION}-${cluster}.service.d`, "10-shiplite.conf");

/** Readable by the service, whatever the umask. @param {PlatformPaths} paths @param {string} file @param {string} text */
function writeConfig(paths, file, text) {
  /** @type {string[]} */
  const made = [];
  for (let dir = path.dirname(file); dir !== paths.root && !fs.existsSync(dir); dir = path.dirname(dir)) made.unshift(dir);
  for (const dir of made) {
    fs.mkdirSync(dir);
    fs.chmodSync(dir, 0o755);
  }
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.chmodSync(tmp, 0o644);
  fs.renameSync(tmp, file);
}

// ---- What is there -----------------------------------------------------------------------------

/**
 * @param {DbContext} ctx
 * @param {string} names with * for any
 * @param {RegExp} wanted
 */
function packages(ctx, names, wanted) {
  const known = onServer(ctx, names);
  if (known === null) throw new RuntimeError("daftar paket server tidak dapat dibaca (dpkg-query)");
  return [...known].filter(([name]) => wanted.test(name)).map(([name, pkg]) => ({ name, ...pkg }));
}

const postgresPackages = (/** @type {DbContext} */ ctx) => packages(ctx, "postgresql*", /^postgresql-\d+$/);
const mariadbPackages = (/** @type {DbContext} */ ctx) => packages(ctx, "mariadb-*", /^mariadb-server$/);
/** MariaDB replaces these, so it cannot be installed beside them. */
const mysqlPackages = (/** @type {DbContext} */ ctx) => [
  ...packages(ctx, "mysql-*", /^(mysql-server(-\d[\d.]*)?|mysql-community-server)$/),
  ...packages(ctx, "percona-*", /^percona-server-server(-\d[\d.]*)?$/),
];

/** "1:10.11.13-0ubuntu1" → "10.11.13" @param {string} version */
const shortVersion = (version) => /^(?:\d+:)?(\d+(?:\.\d+)*)/.exec(version)?.[1] ?? version;

/**
 * Who listens on a port. null = cannot be told.
 * @param {DbContext} ctx
 * @param {number} port
 * @returns {{ address: string, program: string | null }[] | null}
 */
export function listeners(ctx, port) {
  const { status, stdout } = ctx.sys.run("ss", ["-Hltnp", `sport = :${port}`]);
  if (status !== 0) return null;
  return stdout.split("\n").filter((line) => line.trim() !== "").map((line) => ({
    address: (line.trim().split(/\s+/)[3] ?? "").replace(/:\d+$/, ""),
    program: /users:\(\("([^"]+)"/.exec(line)?.[1] ?? null,
  }));
}

/** @param {string} address as ss prints it, without the port */
const isLoopback = (address) => /^127\.\d+\.\d+\.\d+(%lo)?$/.test(address) || address === "[::1]" || address === "[::ffff:127.0.0.1]";

/**
 * The clusters of one version of PostgreSQL; null = they cannot be listed.
 * @param {DbContext} ctx
 * @param {string} version
 */
function clustersOf(ctx, version) {
  const { status, stdout } = ctx.sys.run("pg_lsclusters", ["-h"]);
  if (status !== 0) return null;
  return stdout.split("\n").flatMap((line) => {
    const [ver = "", name = "", port = "", state = ""] = line.trim().split(/\s+/);
    return ver === version ? [{ name, port: Number(port), online: state.startsWith("online") }] : [];
  });
}

/**
 * The cluster of PostgreSQL to use: the one of version 16, "main" first.
 * @param {DbContext} ctx
 * @param {string} version
 */
function clusterOf(ctx, version) {
  const clusters = clustersOf(ctx, version) ?? [];
  return clusters.find(({ name }) => name === "main") ?? clusters[0] ?? null;
}

/**
 * SQL as the administrator of the server, over the local socket. Only fixed statements: no name of anybody is in them.
 * @param {DbContext} ctx
 * @param {number} port
 * @param {string} sql
 */
const psql = (ctx, port, sql) =>
  ctx.sys.run("runuser", ["-u", "postgres", "--", "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-h", PG_SOCKET, "-p", String(port), "-d", "postgres"], { input: `${sql};\n` });

/**
 * The port MariaDB or MySQL listens on, and its databases; null = it does not answer.
 * @param {DbContext} ctx
 * @param {"mariadb" | "mysql"} product a server with MySQL has no program "mariadb"
 */
function askMaria(ctx, product) {
  const { status, stdout } = ctx.sys.run(product, ["--no-defaults", "--protocol=socket", "-N"], { input: `${COUNT_SQL.mariadb};\n` });
  const [port, count] = stdout.trim().split(/\s+/).map(Number);
  return status === 0 && Number.isInteger(port) && Number.isInteger(count) ? { port: Number(port), count: Number(count) } : null;
}

/** @param {DbContext} ctx @param {string} unit */
function memoryOf(ctx, unit) {
  const value = ctx.sys.run("systemctl", ["show", unit, "-p", "MemoryCurrent", "--value"]).stdout.trim();
  return /^\d+$/.test(value) ? Math.round(Number(value) / 1024 ** 2) : null;
}

/** @typedef {{ state: ServiceState, product: ServiceView["product"], version: string | null, problem: string | null, installed: boolean }} Presence */

const INCOMPLETE = "pemasangan sebelumnya belum selesai; pasang lagi";

/**
 * Whether the service is there and whose it is, from the packages, the settings of Shiplite, and the port.
 * @param {DbContext} ctx
 * @param {ServiceEngine} engine
 * @returns {Presence} installed: the server package is completely installed
 */
function presenceOf(ctx, engine) {
  /** @type {ServiceView["product"]} */
  let product = engine;
  const mysql = engine === "mariadb" ? mysqlPackages(ctx) : [];
  if (mysql.length > 0) product = "mysql";
  const found = mysql.length > 0 ? mysql : engine === "postgres" ? postgresPackages(ctx) : mariadbPackages(ctx);
  // Several versions of PostgreSQL can be side by side: ours first, then the newest.
  const chosen = found.find(({ name }) => name === `postgresql-${PG_VERSION}`) ?? found.sort((a, b) => b.name.localeCompare(a.name, "en", { numeric: true }))[0];
  const marker = mysql.length > 0 ? "none" : installationOf(ctx.paths, engine);
  if (chosen === undefined) {
    const [listener] = listeners(ctx, SERVICES[engine].port) ?? [];
    if (listener !== undefined) {
      const problem = `port ${SERVICES[engine].port} dipakai program lain${listener.program === null ? "" : ` (${listener.program})`}; hubungkan database itu melalui "Pakai yang sudah ada"`;
      return { state: "blocked", product, version: null, problem, installed: false };
    }
    return { state: "absent", product, version: null, problem: marker === "incomplete" ? INCOMPLETE : null, installed: false };
  }
  const installed = chosen.status === "installed";
  const version = shortVersion(chosen.version);
  if (marker === "incomplete") return { state: "absent", product, version: null, problem: INCOMPLETE, installed };
  return { state: marker === "complete" ? "ours" : "existing", product, version, problem: installed ? null : "paketnya belum terpasang lengkap", installed };
}

/**
 * Port, running, memory, and how many databases it has; null = it could not be asked.
 * @param {DbContext} ctx
 * @param {ServiceEngine} engine
 * @param {Presence} presence
 * @returns {{ port: number | null, running: boolean, memoryMb: number | null, databases: number | null }}
 */
function runtimeOf(ctx, engine, { product, version }) {
  if (engine === "postgres") {
    const major = version?.split(".")[0] ?? PG_VERSION;
    const cluster = clusterOf(ctx, major);
    if (cluster === null || !cluster.online) return { port: cluster?.port ?? null, running: false, memoryMb: null, databases: null };
    const { status, stdout } = psql(ctx, cluster.port, COUNT_SQL.postgres);
    const databases = status === 0 && /^\d+$/.test(stdout.trim()) ? Number(stdout.trim()) : null;
    return { port: cluster.port, running: true, memoryMb: memoryOf(ctx, `postgresql@${major}-${cluster.name}.service`), databases };
  }
  const unit = product === "mysql" ? "mysql.service" : "mariadb.service";
  if (ctx.sys.run("systemctl", ["is-active", unit]).stdout.trim() !== "active") {
    return { port: SERVICES.mariadb.port, running: false, memoryMb: null, databases: null };
  }
  const answer = askMaria(ctx, product === "mysql" ? "mysql" : "mariadb");
  return { port: answer?.port ?? SERVICES.mariadb.port, running: true, memoryMb: memoryOf(ctx, unit), databases: answer?.count ?? null };
}

/** @param {DbContext} ctx @param {ServiceEngine} engine @returns {Service & { counted: boolean }} */
function inspect(ctx, engine) {
  const presence = presenceOf(ctx, engine);
  const { state, product, version } = presence;
  const there = state === "ours" || state === "existing";
  const found = there ? runtimeOf(ctx, engine, presence) : { port: null, running: false, memoryMb: null, databases: 0 };
  const problem = presence.problem ?? (there && !found.running ? "layanan tidak berjalan" : null);
  return {
    engine, state, product, version, port: found.port, running: found.running, problem,
    memoryMb: found.memoryMb, databases: found.databases ?? 0, counted: found.databases !== null,
  };
}

/**
 * Both services of this server.
 * @param {DbContext} ctx
 * @returns {Service[]}
 */
export function services(ctx) {
  return /** @type {const} */ (["postgres", "mariadb"]).map((engine) => {
    const { counted: _counted, ...service } = inspect(ctx, engine);
    return service;
  });
}

/** What every space may see: no numbers of the server. @param {Service} service @returns {ServiceView} */
export const serviceView = ({ engine, state, product, version, port, running, problem }) => ({ engine, state, product, version, port, running, problem });

/** For managers. @param {DbContext} ctx @returns {ServiceDetail[]} */
export const serviceDetails = (ctx) =>
  services(ctx).map((service) => ({ ...service, memoryBytes: service.memoryMb === null ? null : service.memoryMb * 1024 ** 2, estimate: service.state === "absent" ? installEstimate(ctx, service.engine) : null }));

/**
 * The RAM that is available now and about what is left with this service; unknown counts as none.
 * @param {DbContext} ctx
 * @param {ServiceEngine} engine
 * @returns {Estimate}
 */
export function installEstimate(ctx, engine) {
  let meminfo = "";
  try {
    meminfo = fs.readFileSync(path.join(ctx.paths.root, "proc", "meminfo"), "utf8");
  } catch {
    // counts as no memory, so a consent is asked
  }
  const availableMb = Math.floor(Number(/^MemAvailable:\s+(\d+) kB$/m.exec(meminfo)?.[1] ?? 0) / 1024);
  const afterMb = availableMb - SERVICES[requireEngine(engine)].memoryMb;
  return { availableMb, afterMb, needsConsent: afterMb < LEFT_MB };
}

// ---- Install and remove ------------------------------------------------------------------------

/** @param {DbContext} ctx @param {string} action @param {string} unit */
function systemctl(ctx, action, unit) {
  const { status, stderr } = ctx.sys.run("systemctl", [action, unit]);
  if (status !== 0) throw new RuntimeError(`systemctl ${action} ${unit} gagal: ${stderr.trim().slice(-300)}`);
}

/** @param {DbContext} ctx */
function reloadUnits(ctx) {
  const { status, stderr } = ctx.sys.run("systemctl", ["daemon-reload"]);
  if (status !== 0) throw new RuntimeError(`systemctl daemon-reload gagal: ${stderr.trim().slice(-300)}`);
}

/**
 * Start the service with the settings of Shiplite, close what PostgreSQL leaves open, and check that only this server
 * can reach it.
 * @param {DbContext} ctx
 * @param {ServiceEngine} engine
 */
function finishInstall(ctx, engine) {
  if (engine === "postgres") {
    const cluster = clusterOf(ctx, PG_VERSION);
    if (cluster === null) throw new RuntimeError(`klaster PostgreSQL ${PG_VERSION} tidak dibuat; periksa pg_lsclusters dan /etc/postgresql-common/createcluster.conf`);
    const unit = `postgresql@${PG_VERSION}-${cluster.name}.service`;
    writeConfig(ctx.paths, dropInFile(ctx.paths, cluster.name), fs.readFileSync(PG_DROP_IN, "utf8"));
    reloadUnits(ctx);
    systemctl(ctx, "enable", "postgresql.service");
    systemctl(ctx, "restart", unit);
    requireLoopback(ctx, unit, "postgresql.service", cluster.port);
    // Without it every user may connect to these two, and see the names and roles of everybody else.
    const { status, stderr } = psql(ctx, cluster.port, "REVOKE CONNECT ON DATABASE postgres, template1 FROM PUBLIC");
    if (status !== 0) throw new RuntimeError(`hak masuk ke database bawaan tidak dapat dicabut: ${stderr.trim().slice(-300)}`);
    return;
  }
  const unit = "mariadb.service";
  // Every database is a folder in here, and Ubuntu lets everybody, also every app, list them.
  fs.chmodSync(path.join(ctx.paths.root, "var", "lib", "mysql"), 0o750);
  systemctl(ctx, "enable", unit);
  systemctl(ctx, "restart", unit);
  const answer = askMaria(ctx, "mariadb");
  if (answer === null) {
    shutDown(ctx, unit, unit);
    throw new RuntimeError("MariaDB tidak menjawab sesudah dinyalakan; periksa journalctl -u mariadb");
  }
  requireLoopback(ctx, unit, unit, answer.port);
}

/**
 * Stop, and do not start again at the next boot. An installation that succeeds enables it again.
 * @param {DbContext} ctx
 * @param {string} unit
 * @param {string} boot the unit that starts it at boot
 */
function shutDown(ctx, unit, boot) {
  ctx.sys.run("systemctl", ["stop", unit]);
  ctx.sys.run("systemctl", ["disable", boot]);
}

/** A database that others can reach is shut down. @param {DbContext} ctx @param {string} unit @param {string} boot @param {number} port */
function requireLoopback(ctx, unit, boot, port) {
  const found = listeners(ctx, port);
  const open = found?.filter(({ address }) => !isLoopback(address)) ?? [];
  if (found !== null && found.length > 0 && open.length === 0) return;
  shutDown(ctx, unit, boot);
  if (open.length > 0) throw new RuntimeError(`port ${port} terbuka di alamat ${open.map(({ address }) => address).join(", ")}, jadi layanan dimatikan; periksa pengaturannya`);
  throw new RuntimeError(`layanan tidak mendengarkan di port ${port}, jadi dimatikan; periksa jurnalnya`);
}

/**
 * Install a service, or finish an installation that was cut off.
 * @param {DbContext} ctx
 * @param {ServiceEngine} engine
 * @param {{ consent: boolean }} options consent: install although little RAM is left
 */
export async function installService(ctx, engine, { consent }) {
  const { label, package: name } = SERVICES[requireEngine(engine)];
  const now = inspect(ctx, engine);
  if (now.state === "blocked") throw new DeployError(`${label} tidak dapat dipasang: ${now.problem}`);
  if (now.state === "existing") {
    if (now.product === "mysql") {
      throw new DeployError("MariaDB tidak dapat dipasang: MySQL sudah terpasang di server ini, dan memasang MariaDB akan menghapusnya. Untuk aplikasi MySQL, pakai MySQL itu.");
    }
    throw new DeployError(`${label} sudah terpasang di server ini, bukan oleh Shiplite. Shiplite memakainya tanpa mengubah pengaturannya.`);
  }
  if (now.state === "ours" && now.running && now.problem === null) {
    ctx.sys.log(`✓ ${label} sudah terpasang`);
    return;
  }
  const { needsConsent, availableMb, afterMb } = installEstimate(ctx, engine);
  if (needsConsent && !consent) {
    throw new DeployError(`RAM server tinggal ${availableMb} MB dan sesudah memasang ${label} kira-kira ${afterMb} MB, kurang dari ${LEFT_MB} MB. Setujui lebih dahulu untuk tetap memasang.`);
  }
  ctx.sys.log(`Memasang ${label} dari paket Ubuntu`);
  const file = configFile(ctx.paths, engine);
  const config = configText(ctx.paths, engine);
  try {
    // Before the package, so it never runs with other settings than these.
    writeConfig(ctx.paths, file, config);
    await aptGet(ctx, ["update"]);
    await aptGet(ctx, ["install", "--no-install-recommends", "--no-remove", name]);
    finishInstall(ctx, engine);
    writeConfig(ctx.paths, file, config + COMPLETE);
  } catch (error) {
    // Nothing came: then the file would only make a later installation by the owner look like one of Shiplite.
    const left = engine === "postgres" ? postgresPackages(ctx) : mariadbPackages(ctx);
    if (left.length === 0) fs.rmSync(file, { force: true });
    throw new RuntimeError(`${label} gagal dipasang: ${messageOf(error)}`);
  }
  ctx.sys.log(`✓ ${label} terpasang, hanya dapat dihubungi dari server ini`);
}

/**
 * Remove a service that Shiplite installed and that has no database. apt keeps its data and settings (no purge).
 * @param {DbContext} ctx
 * @param {ServiceEngine} engine
 */
export async function removeService(ctx, engine) {
  requireEngine(engine);
  const { paths, sys } = ctx;
  fs.mkdirSync(path.dirname(paths.databaseServerLock), { recursive: true, mode: 0o700 });
  const busy = () => "database sedang dibuat di server ini; coba lagi nanti";
  // The lock of createDatabase, from the count until the packages are gone: apt may wait minutes for its own lock.
  await withLock(paths.databaseServerLock, "remove", { sys, waitMs: 30_000, busy }, () => removeLocked(ctx, engine));
  await cleanTools(ctx);
}

/** @param {DbContext} ctx @param {ServiceEngine} engine */
async function removeLocked(ctx, engine) {
  const { label } = SERVICES[engine];
  const now = inspect(ctx, engine);
  if (now.state === "absent" || now.state === "blocked") throw new DeployError(`${label} tidak terpasang oleh Shiplite`);
  if (now.state !== "ours") throw new DeployError(`${label} di server ini tidak dipasang Shiplite, jadi tidak dapat dilepas dari sini`);
  // Also the ones Shiplite has no record of, so the service itself is asked.
  if (!now.running || !now.counted) throw new DeployError(`isi ${label} tidak dapat diperiksa karena layanannya tidak menjawab; nyalakan dahulu`);
  if (now.databases > 0) throw new DeployError(`${label} masih berisi ${now.databases} database, termasuk yang tidak tercatat di Shiplite; hapus dahulu`);
  // The package serves every cluster of its version, and only ours was counted.
  if (engine === "postgres") {
    const clusters = clustersOf(ctx, PG_VERSION);
    if (clusters === null) throw new DeployError("klaster PostgreSQL tidak dapat diperiksa (pg_lsclusters), jadi layanan tidak dilepas");
    const others = clusters.filter(({ name }) => name !== "main").map(({ name }) => `${PG_VERSION}/${name}`);
    if (others.length > 0) {
      throw new DeployError(`${label} juga melayani klaster lain yang tidak dipasang Shiplite (${others.join(", ")}), jadi tidak dapat dilepas`);
    }
  }
  const names = (engine === "postgres"
    ? packages(ctx, "postgresql*", /^postgresql(-16)?$/)
    : packages(ctx, "mariadb-*", /^mariadb-(server(-core)?|plugin-provider-.+)$/)
  ).map(({ name }) => name);
  try {
    const args = ["remove", "--no-auto-remove", ...names];
    const others = simulate(ctx, "Remv", args).filter((name) => !names.includes(name));
    if (others.length > 0) throw new RuntimeError(`masih diperlukan paket lain (${others.join(", ")})`);
    await aptGet(ctx, args);
  } catch (error) {
    throw new RuntimeError(`${label} gagal dilepas: ${messageOf(error)}`);
  }
  if (engine === "postgres") {
    const file = dropInFile(ctx.paths, "main");
    fs.rmSync(file, { force: true });
    const dir = path.dirname(file);
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    ctx.sys.run("systemctl", ["daemon-reload"]);
  }
  // Last: it says that the rest is of Shiplite.
  fs.rmSync(configFile(ctx.paths, engine), { force: true });
  ctx.sys.log(`✓ ${label} dilepas; data dan pengaturannya tidak dihapus`);
}

// ---- The client programs -----------------------------------------------------------------------

const PG_PROGRAMS = ["psql", "pg_dump", "pg_restore"];
/** Of Ubuntu's own packages: every space may have them installed for a database it connects. */
const UBUNTU_TOOLS = {
  "postgresql-client-16": { dir: `/usr/lib/postgresql/${PG_VERSION}/bin`, programs: PG_PROGRAMS },
  "mariadb-client": { dir: "/usr/bin", programs: ["mariadb", "mariadb-dump"] },
};
/** Of apt.postgresql.org, so installing them changes where the server gets packages from: for managers only. */
const NEWER_TOOLS = {
  "postgresql-client-17": { dir: "/usr/lib/postgresql/17/bin", programs: PG_PROGRAMS },
  "postgresql-client-18": { dir: "/usr/lib/postgresql/18/bin", programs: PG_PROGRAMS },
};
const TOOLS = { ...UBUNTU_TOOLS, ...NEWER_TOOLS };
/** @typedef {keyof typeof TOOLS} Tool */
const NEWEST_PG = 18;

/** Of Ubuntu's mysql-client, which mariadb-client would replace together with a MySQL server; never installed by Shiplite. */
const MYSQL_TOOLS = { dir: "/usr/bin", programs: ["mysql", "mysqldump"] };

/** @param {string} tool @returns {keyof typeof UBUNTU_TOOLS} */
export function requireTool(tool) {
  if (!Object.hasOwn(UBUNTU_TOOLS, tool)) throw new DeployError(`alat tidak dikenal; yang dapat dipasang: ${Object.keys(UBUNTU_TOOLS).join(", ")}`);
  return /** @type {keyof typeof UBUNTU_TOOLS} */ (tool);
}

/** @param {unknown} version @returns {17 | 18} */
export function requireNewerVersion(version) {
  if (version !== 17 && version !== 18) throw new DeployError("versi alat PostgreSQL harus 17 atau 18; versi 16 dan yang lebih lama memakai alat bawaan Ubuntu");
  return version;
}

/** @param {PlatformPaths} paths @param {{ dir: string, programs: string[] }} tool */
const isPresent = ({ root }, { dir, programs }) => programs.every((program) => fs.existsSync(path.join(root, dir, program)));

/** Which tools of managers are there. @param {PlatformPaths} paths @returns {{ "17": boolean, "18": boolean }} */
export const newerTools = (paths) => ({ 17: isPresent(paths, TOOLS["postgresql-client-17"]), 18: isPresent(paths, TOOLS["postgresql-client-18"]) });

/**
 * Where the programs for a database server are, or the package that has them. PostgreSQL 17 and 18 need their own: an older
 * pg_dump refuses them, and an older pg_restore cannot read what the newer one wrote. To log in and ask something, those of
 * 16 are enough (serverMajor null).
 * @param {{ paths: PlatformPaths }} ctx
 * @param {"postgres" | "mariadb" | "mysql"} engine
 * @param {number | null} serverMajor null = not known, or it does not matter
 * @returns {{ dir: string, client?: "mariadb" | "mysql" } | { missing: Tool }} client: whose programs they are,
 *   not for PostgreSQL; their options differ (connectionArgs)
 * @throws {DeployError} there are no programs for a server that is this new
 */
export function clientTools({ paths }, engine, serverMajor) {
  if (engine === "postgres") {
    const major = Math.max(serverMajor ?? 0, Number(PG_VERSION));
    if (major > NEWEST_PG) throw new DeployError(`PostgreSQL ${major} belum didukung: alat database di Shiplite hanya sampai versi ${NEWEST_PG}`);
    const tool = /** @type {"postgresql-client-16"} */ (`postgresql-client-${major}`);
    return isPresent(paths, TOOLS[tool]) ? { dir: TOOLS[tool].dir } : { missing: tool };
  }
  if (isPresent(paths, TOOLS["mariadb-client"])) return { dir: TOOLS["mariadb-client"].dir, client: "mariadb" };
  return isPresent(paths, MYSQL_TOOLS) ? { dir: MYSQL_TOOLS.dir, client: "mysql" } : { missing: "mariadb-client" };
}

/** What to do about a tool that is missing, for whoever reads the error of a job. @param {Tool} missing */
export function toolProblem(missing) {
  if (!Object.hasOwn(NEWER_TOOLS, missing)) return `program untuk database ini belum terpasang (${missing}). Jalankan tes koneksi database ini untuk memasangnya`;
  const version = missing.replace(/\D/g, "");
  return `Alat PostgreSQL ${version} belum terpasang. Pengelola server dapat memasangnya di halaman Database atau dengan: sudo shiplite db tools ${version}`;
}

/**
 * Install programs, or update them when they are there. Never a service.
 * @param {DbContext} ctx
 * @param {string} missing as clientTools gave it
 */
export async function installTools(ctx, missing) {
  if (!Object.hasOwn(TOOLS, missing)) requireTool(missing);
  const newer = Object.hasOwn(NEWER_TOOLS, missing);
  const install = async () => {
    ctx.sys.log(`Memasang ${missing} dari ${newer ? PG_HOST : "paket Ubuntu"}`);
    try {
      if (newer) await usePostgresRepository(ctx);
      else await aptGet(ctx, ["update"]);
      // The library by name: apt-get leaves one that is new enough for the tool as it is.
      await aptGet(ctx, ["install", "--no-install-recommends", "--no-remove", missing, ...(newer ? [PG_LIBRARY] : [])]);
    } catch (error) {
      if (newer) await dropPostgresRepository(ctx);
      throw new RuntimeError(`${missing} gagal dipasang: ${messageOf(error)}`);
    }
    ctx.sys.log(`✓ ${missing} terpasang`);
  };
  await (newer ? withToolsLock(ctx, install) : install());
}

/**
 * Take away the repository of PostgreSQL when none of its tools is installed: they were removed by hand, or their
 * installation was cut off. Not while they are being installed. A problem is only logged, and nobody waits long for it: an
 * update of Shiplite does this too, and the next one tries again.
 * @param {DbContext} ctx
 */
export async function cleanTools(ctx) {
  if (!hasPostgresRepository(ctx.paths)) return;
  try {
    await withToolsLock(ctx, () => dropPostgresRepository(ctx, 30_000));
  } catch (error) {
    if (!(error instanceof LockBusyError)) throw error;
    ctx.sys.log(`! ${error.message}`);
  }
}

/** @param {DbContext} ctx @param {() => Promise<void>} work */
async function withToolsLock({ paths, sys }, work) {
  const dir = path.dirname(paths.databaseServerLock);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const busy = () => "alat PostgreSQL sedang dipasang atau dibersihkan; coba lagi nanti";
  await withLock(path.join(dir, "database-tools.lock"), "database", { sys, waitMs: 0, busy }, work);
}

// ---- The repository of PostgreSQL --------------------------------------------------------------

const PG_HOST = "apt.postgresql.org";
const PG_REPOSITORY = `https://${PG_HOST}/pub/repos/apt/`;
/** Shiplite runs on this Ubuntu only (setup/lib/choices.sh). */
const PG_SUITE = "noble-pgdg";
/** Its public key, from https://www.postgresql.org/media/keys/ACCC4CF8.asc (fingerprint B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8). */
const PG_KEY_FILE = new URL("./postgresql-repository.asc", import.meta.url);
const PG_KEY_SHA256 = "0144068502a1eddd2a0280ede10ef607d1ec592ce819940991203941564e8e76"; // gitleaks:allow (the hash of a public key)
const PG_LIBRARY = "libpq5";
/**
 * Only the programs, and the library that they need newer. Everything else stays as Ubuntu has it, also PostgreSQL 16. With
 * 100 instead of 1, unattended-upgrades would take an installed package from here once Ubuntu no longer has its version.
 */
const PG_PIN = `Package: *
Pin: origin ${PG_HOST}
Pin-Priority: 1

Package: ${Object.keys(NEWER_TOOLS).join(" ")} ${PG_LIBRARY}
Pin: origin ${PG_HOST}
Pin-Priority: 600
`;

/** Ubuntu's security updates no longer reach the library, and every PHP with PostgreSQL uses it. */
const PG_UPGRADES = `// Shiplite: updates of the packages that shiplite-postgresql in /etc/apt/preferences.d allows.
Unattended-Upgrade::Allowed-Origins:: "${PG_HOST}:${PG_SUITE}";
`;

const pgSource = (/** @type {PlatformPaths} */ paths) => path.join(paths.aptDir, "sources.list.d", "shiplite-postgresql.sources");
const pgPin = (/** @type {PlatformPaths} */ paths) => path.join(paths.aptDir, "preferences.d", "shiplite-postgresql");

const pgUpgrades = (/** @type {PlatformPaths} */ paths) => path.join(paths.aptDir, "apt.conf.d", "52shiplite-postgresql");
/** The source first: without it the others do nothing, and without the pin it would offer everything. @param {PlatformPaths} paths */
const pgFiles = (paths) => [pgSource(paths), pgUpgrades(paths), pgPin(paths)];

/** @param {PlatformPaths} paths */
const hasPostgresRepository = (paths) => pgFiles(paths).some((file) => fs.existsSync(file));

/** The key stays while a source of the owner names it: without it, apt refuses that source. @param {PlatformPaths} paths */
function removePostgresRepository(paths) {
  for (const file of pgFiles(paths)) fs.rmSync(file, { force: true });
  const needed = sourceFiles(paths.aptDir).some((file) => fs.readFileSync(file, "utf8").includes(paths.postgresKeyring));
  if (!needed) fs.rmSync(paths.postgresKeyring, { force: true });
}

/** What the owner has added of this repository: the files, and the suites in them. @param {PlatformPaths} paths */
function ownersPostgresRepositories(paths) {
  const files = sourceFiles(paths.aptDir).filter((file) => file !== pgSource(paths));
  return files.flatMap((file) => sourcesIn(file).flatMap(({ uri, suites }) => (/^https?:\/\/apt\.postgresql\.org\/pub\/repos\/apt\/?$/.test(uri) ? [{ file, suites }] : [])));
}

/**
 * Take the repository of Shiplite away, unless one of its tools is there. If the library came from it, Ubuntu's comes back
 * first; when that fails the repository stays, because the library would get no updates any more.
 * @param {DbContext} ctx
 * @param {number} [waitMs] for another program that uses apt
 */
async function dropPostgresRepository(ctx, waitMs) {
  const { paths, sys } = ctx;
  if (!hasPostgresRepository(paths)) return;
  const tools = onServer(ctx, "postgresql-client-*");
  const library = onServer(ctx, PG_LIBRARY);
  if (tools === null || library === null || Object.keys(NEWER_TOOLS).some((name) => tools.has(name))) return;
  try {
    if (library.get(PG_LIBRARY)?.version.includes("pgdg") && ownersPostgresRepositories(paths).length === 0) {
      await aptGet(ctx, ["install", "--no-install-recommends", "--no-remove", "--allow-downgrades", `${PG_LIBRARY}/noble-updates`], waitMs);
    }
    removePostgresRepository(paths);
    await aptGet(ctx, ["update"], waitMs);
    sys.log(`✓ Repositori ${PG_HOST} dihapus, karena alatnya tidak terpasang`);
  } catch (error) {
    sys.log(hasPostgresRepository(paths)
      ? `! Repositori ${PG_HOST} tetap ada, karena ${PG_LIBRARY} tidak dapat dikembalikan ke versi Ubuntu: ${messageOf(error)}`
      : `! Repositori ${PG_HOST} dihapus, tetapi daftar paket belum dapat diperbarui: ${messageOf(error)}`);
  }
}

/**
 * Add the repository, and get its lists. One that the owner has added already is used as it is: two entries with different
 * keys would make every apt-get on the server fail, and a pin of Shiplite would change where their packages come from.
 * @param {DbContext} ctx
 */
async function usePostgresRepository(ctx) {
  const { paths, sys } = ctx;
  const theirs = ownersPostgresRepositories(paths).find(({ suites }) => suites.includes(PG_SUITE))?.file;
  if (theirs !== undefined) {
    sys.log(`! ${theirs} sudah berisi repositori ${PG_HOST}, jadi berkas itu yang dipakai.`);
    removePostgresRepository(paths);
  } else {
    const key = fs.readFileSync(PG_KEY_FILE);
    if (createHash("sha256").update(key).digest("hex") !== PG_KEY_SHA256) throw new RuntimeError(`kunci ${PG_HOST} di folder Shiplite berubah; pasang ulang Shiplite`);
    writeSettings(paths.postgresKeyring, key);
    writeSettings(pgPin(paths), PG_PIN);
    writeSettings(pgUpgrades(paths), PG_UPGRADES);
    writeSettings(pgSource(paths), `Types: deb\nURIs: ${PG_REPOSITORY}\nSuites: ${PG_SUITE}\nComponents: main\nArchitectures: amd64\nSigned-By: ${paths.postgresKeyring}\n`);
  }
  const output = await aptGet(ctx, ["update"]);
  // For a repository that does not answer, apt-get only gives a warning.
  const failed = output.split("\n").find((line) => /^[WE]: Failed to fetch \S*apt\.postgresql\.org/.test(line));
  if (failed !== undefined) throw new RuntimeError(`daftar paket ${PG_HOST} tidak dapat diambil (${failed.trim()})`);
}
