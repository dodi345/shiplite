// @ts-check
// Creating, connecting, linking and removing databases (lib/db-admin.js), with the variables and units of the apps that
// use them. The database servers here are a list of names that answers the SQL of lib/db-sql.js.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import dns from "node:dns/promises";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { handleRequest } from "../lib/agent.js";
import { removeApp } from "../lib/app-admin.js";
import { backupAllSpaces } from "../lib/backup-admin.js";
import { main } from "../lib/cli.js";
import { readDatabases, updateDatabases } from "../lib/databases.js";
import { pruneDatabases, removeDatabase, sharedOfSpace } from "../lib/db-admin.js";
import { deploy } from "../lib/deploy.js";
import { envValue } from "../lib/envfile.js";
import { runJob } from "../lib/jobs.js";
import { thisProcess } from "../lib/lock.js";
import { appPaths, createAppAccount } from "../lib/registry.js";
import { createSpace, setFrozen, spacePaths } from "../lib/spaces.js";
import { CLOSED_TO_USER, installClients, loginReport } from "./db-fake.js";
import { createTestEnv, fakeSystem, holdLock, makeArchive, NODE_FILES, nodeManifest } from "./helpers.js";

/** @typedef {import("../lib/databases.js").Database} Database */
/** @typedef {import("../lib/system.js").RunResult} RunResult */

const NOT_FOUND = { ok: false, code: "not-found", error: "aplikasi tidak ditemukan" };
const PARTS = [
  { name: "DB_CONNECTION", part: "connection" },
  { name: "DB_HOST", part: "host" },
  { name: "DB_PORT", part: "port" },
  { name: "DB_DATABASE", part: "database" },
  { name: "DB_USERNAME", part: "user" },
  { name: "DB_PASSWORD", part: "password" },
];
const WORKERS = { antrean: { start: ["node", "dist/server.js"], memory: "100M" } };
const URL_ONLY = [{ name: "DATABASE_URL", part: "url", scheme: "postgres" }];
const OUTSIDE = { engine: "postgres", host: "db.example.test", port: 5433, database: "luar", user: "pemilik", password: "s@ndi/luar#1%", tls: "off", ca: null, options: "" };

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {ReturnType<typeof servers>} */
let db;
let budi = "";
let sari = "";
beforeEach(async () => {
  env = createTestEnv();
  db = servers();
  const ctx = { paths: env.paths, sys: fakeSystem().sys };
  budi = (await createSpace(ctx, { name: "Budi", limits: null })).id;
  sari = (await createSpace(ctx, { name: "Sari", limits: null })).id;
});
afterEach(() => {
  mock.restoreAll();
  env.cleanup();
});

const ok = (/** @type {string} */ stdout = "") => ({ status: 0, stdout, stderr: "" });

/** Both servers, installed and running. */
function servers() {
  const state = {
    /** Name → owner. @type {Map<string, string>} */
    postgres: new Map(),
    /** @type {Map<string, string>} */
    mariadb: new Map(),
    /** Users of PostgreSQL. @type {Set<string>} */
    roles: new Set(),
    /** Rights in MariaDB: database → user. @type {Map<string, string>} */
    rights: new Map(),
    /** Every database holds this many tables. */
    tables: 0,
    /** @type {string[]} */
    sql: [],
    /** @type {string[]} */
    limits: [],
    installed: true,
    running: true,
    /** Fails or watches a statement. @type {(sql: string) => RunResult | undefined | void} */
    before: () => undefined,
  };
  /** @param {string} cmd @param {string[]} args @param {string} sql @returns {RunResult | undefined} */
  const run = (cmd, args, sql) => {
    if (cmd === "dpkg-query") {
      const pattern = args.at(-1) ?? "";
      if (!state.installed || !/^(postgresql|mariadb)/.test(pattern)) return pattern === "php8.*" ? undefined : { status: 1, stdout: "", stderr: "" };
      return ok(pattern.startsWith("postgresql") ? "postgresql-16 installed 16.14-0ubuntu1\n" : "mariadb-server installed 1:10.11.14-0ubuntu1\n");
    }
    if (cmd === "ss") return ok();
    if (cmd === "pg_lsclusters") return ok(`16 main 5432 ${state.running ? "online" : "down"} postgres /var/lib/postgresql/16/main x\n`);
    if (cmd === "systemctl" && args[0] === "is-active" && args[1] === "mariadb.service") return ok(state.running ? "active\n" : "inactive\n");
    const engine = cmd === "mariadb" ? "mariadb" : cmd === "runuser" && args.includes("psql") ? "postgres" : null;
    if (engine === null) return undefined;
    state.sql.push(sql);
    const forced = state.before(sql);
    if (forced) return forced;
    const databases = state[engine];
    if (sql.includes("SELECT datname FROM pg_database")) return ok(["postgres", ...databases.keys()].map((name) => `${name}\n`).join(""));
    if (sql.includes("VERSION()")) {
      const names = [...databases.keys()].map((name) => `database\t${name}\t\n`).join("");
      const grants = [...state.rights].map(([name, user]) => `grant\t${user}\t${name.replaceAll("_", "\\\\_")}\n`).join("");
      return ok(`server\t10.11.14-MariaDB\t3306\n${names}${grants}`);
    }
    const created = /CREATE DATABASE ["`]([^"`]+)["`](?: OWNER "([^"]+)")?/.exec(sql);
    if (created) databases.set(created[1] ?? "", created[2] ?? "");
    const role = /(CREATE|DROP) ROLE (?:IF EXISTS )?"([^"]+)"/.exec(sql);
    if (role) state.roles[role[1] === "CREATE" ? "add" : "delete"](role[2] ?? "");
    const asked = /FROM pg_roles WHERE rolname = '([^']+)';/.exec(sql);
    if (asked && sql.includes("SELECT 1")) return ok(state.roles.has(asked[1] ?? "") ? "1\n" : "");
    // The owner, then whether it is empty.
    if (sql.includes("FROM pg_class")) return ok(`${databases.get(args.at(-1) ?? "")}\n${state.tables === 0 ? "t" : "f"}\n`);
    if (sql.includes("FROM information_schema.routines")) return ok(`${/, '(u_\w+)', '-'/.exec(sql)?.[1]}\n${state.tables === 0 ? "t" : "f"}\n`);
    const granted = /GRANT ALL ON `([^`]+)`\.\* TO '([^']+)'/.exec(sql);
    if (granted) state.rights.set((granted[1] ?? "").replaceAll("\\", ""), granted[2] ?? "");
    const dropped = /DROP DATABASE IF EXISTS ["`]([^"`]+)["`]/.exec(sql);
    if (dropped) databases.delete(dropped[1] ?? "");
    const limited = /(?:ALTER ROLE "[^"]+" CONNECTION LIMIT|ALTER USER .* WITH MAX_USER_CONNECTIONS) (\d+)/.exec(sql);
    if (limited) state.limits.push(limited[1] ?? "");
    const owner = /pg_get_userbyid.*datname = '([^']+)'/.exec(sql);
    if (owner) return ok(databases.has(owner[1] ?? "") ? `${databases.get(owner[1] ?? "")}|t\n` : "");
    if (sql.includes("pg_database_size")) return ok([...sql.matchAll(/SELECT '(u_[a-z0-9]+)'/g)].map(([, user]) => `${user}|8192|2|0\n`).join(""));
    if (sql.includes("SELECT count(*) FROM pg_database")) return ok(`${databases.size}\n`);
    if (sql.includes("SELECT @@port, count(*)")) return ok(`3306\t${databases.size}\n`);
    return ok();
  };
  return Object.assign(state, { run });
}

/** @param {Parameters<typeof fakeSystem>[0]} [options] */
function system(options) {
  const fake = fakeSystem(options);
  const { run } = fake.sys;
  fake.sys.run = (cmd, args, opts) => db.run(cmd, args, opts?.input ?? "") ?? run(cmd, args, opts);
  return fake;
}

/** @param {Record<string, unknown>} request @param {Parameters<typeof fakeSystem>[0]} [options] */
async function call(request, options) {
  const fake = system(options);
  const ctx = { paths: env.paths, sys: fake.sys, healthTimeoutMs: 5_000, stableMs: 0, workerStableMs: 0, admin: true };
  const response = /** @type {{ ok: boolean, data?: any, error?: string, code?: string }} */ (await handleRequest({ actor: "budi", spaces: [budi], ...request }, ctx));
  return { response, fake, log: fake.logs.join("\n") };
}
/** @param {Record<string, unknown>} request @param {Parameters<typeof fakeSystem>[0]} [options] */
async function answer(request, options) {
  const { response } = await call(request, options);
  assert.equal(response.error, undefined);
  return response.data;
}
/** @param {Record<string, unknown>} request @param {Parameters<typeof fakeSystem>[0]} [options] */
async function refused(request, options) {
  const { response } = await call(request, options);
  assert.equal(response.ok, false, JSON.stringify(response.data));
  return String(response.error);
}

const context = (space = budi) => ({ paths: spacePaths(env.paths, space), sys: system().sys });
const stored = (space = budi) => readDatabases(spacePaths(env.paths, space));
const envFile = (/** @type {string} */ app) => appPaths(env.paths, app).env;
const envText = (/** @type {string} */ app) => fs.readFileSync(envFile(app), "utf8");
const dropIn = (/** @type {string} */ app) => path.join(appPaths(env.paths, app).dropInDir, "30-database.conf");
const workerDropIn = (/** @type {string} */ app, /** @type {string} */ worker) => path.join(env.paths.systemdDir, `app-worker@${app}:${worker}.service.d`, "30-database.conf");
/** Names of the variables that are written, sorted. @param {string} app */
const written = (app) => envText(app).split("\n").flatMap((line) => /^([A-Z_]+)=/.exec(line)?.[1] ?? []).sort();

/** Registered in a space, with this .env, and deployed unless told otherwise. @param {string} name @param {{ space?: string, text?: string, deployed?: boolean, manifest?: Record<string, unknown> }} [opts] */
async function addApp(name, { space = budi, text = "LAIN=tetap\n", deployed = true, manifest = {} } = {}) {
  const { sys } = system();
  createAppAccount({ paths: env.paths, sys }, name, { space });
  fs.writeFileSync(envFile(name), text, { mode: 0o600 });
  if (deployed) await ship(name, manifest);
}
/** @param {string} name @param {Record<string, unknown>} [manifest] @param {Parameters<typeof fakeSystem>[0]} [options] */
function ship(name, manifest = {}, options) {
  const archive = makeArchive(env.root, nodeManifest(name, manifest), NODE_FILES);
  return deploy({ paths: env.paths, sys: system(options).sys, name, sha: "abcdef1", archive, dns: false, healthTimeoutMs: 5_000, stableMs: 0, workerStableMs: 0 });
}
/** Every restart fails while this variable is in .env. @param {string} app @param {string} variable */
const sickWith = (app, variable) => ({ health: () => (envValue(envText(app), variable) === undefined ? 200 : 0) });

/** @param {Partial<Database>} [over] @returns {Database} */
const record = (over = {}) => ({
  id: "dtoko0001",
  name: "toko",
  origin: "created",
  connection: { engine: "postgres", host: "127.0.0.1", port: 5432, database: "toko", user: "u_aaaabbbbcccc", password: "p".repeat(32), tls: "off", ca: null, options: "" },
  backup: true,
  connectionLimit: 15,
  createdAt: "2026-12-24T00:00:00.000Z",
  links: [],
  previous: [],
  pending: null,
  ...over,
});
/** @param {Database[]} databases @param {string} [space] */
const store = (databases, space = budi) => updateDatabases(context(space), () => databases);
/** The start of a process that is gone. */
const DEAD = { pid: 999_999_999, start: 1 };

/** Runs the job db-remove. @param {Record<string, unknown>} args @param {string} [space] */
async function removal(args, space = budi) {
  const { response } = await call({ op: "job-start", type: "db-remove", args, spaces: [space] });
  if (!response.ok) return { status: "refused", error: response.error, code: response.code, log: "" };
  const result = await runJob({ paths: env.paths, sys: system().sys }, response.data.id);
  const log = fs.readFileSync(path.join(env.paths.jobs, response.data.id, "log.0"), "utf8");
  fs.rmSync(env.paths.jobs, { recursive: true, force: true });
  return { ...result, code: undefined, log };
}

describe("creating a database", () => {
  it("for both servers: the answer has everything but the password, and the list has a finished record", async () => {
    for (const [engine, port] of /** @type {const} */ ([["postgres", 5432], ["mariadb", 3306]])) {
      const { database, restart } = await answer({ op: "db-create", engine, name: `toko-${engine}` });
      assert.equal(restart, null);
      const { id, createdAt, user, ...view } = database;
      assert.match(id, /^d[a-z0-9]{8}$/);
      assert.match(user, /^u_[a-z0-9]{12}$/);
      assert.ok(!Number.isNaN(Date.parse(createdAt)));
      const known = engine === "postgres" ? { bytes: 8192, connections: 2 } : { bytes: null, connections: null };
      assert.deepEqual(view, { name: `toko-${engine}`, origin: "created", engine, host: "127.0.0.1", port, database: `toko-${engine}`, local: true, tls: "off", backup: true, connectionLimit: 15, ...known, links: [], previous: [], lastBackup: null });
      const [last] = stored().slice(-1);
      assert.equal(last?.pending, null);
      assert.ok(!JSON.stringify(database).includes(String(last?.connection.password)));
      assert.deepEqual([...db[engine].keys()], [`toko-${engine}`]);
    }
  });

  it("db-name tells the real name, which differs when the name is taken on the server", async () => {
    assert.deepEqual(await answer({ op: "db-name", engine: "postgres", name: "toko" }), { database: "toko" });
    db.postgres.set("toko", "orang-lain");
    assert.deepEqual(await answer({ op: "db-name", engine: "postgres", name: "toko" }), { database: "toko_2" });
    const { database } = await answer({ op: "db-create", engine: "postgres", name: "toko" });
    assert.deepEqual([database.name, database.database], ["toko", "toko_2"]);
  });

  it("refused without the service, with words on what to do; nothing is written", async () => {
    db.running = false;
    for (const op of ["db-create", "db-name"]) assert.match(await refused({ op, engine: "postgres", name: "toko" }), /PostgreSQL tidak berjalan/);
    db.installed = false;
    for (const op of ["db-create", "db-name"]) assert.match(await refused({ op, engine: "mariadb", name: "toko" }), /MariaDB belum terpasang di server ini/);
    assert.deepEqual([stored(), db.sql.filter((sql) => /CREATE/.test(sql))], [[], []]);
    assert.match(await refused({ op: "db-create", engine: "oracle", name: "toko" }), /engine harus/);
  });

  it("refused at 100% of the disk quota, measured first; a space without a quota is not measured", async () => {
    const quota = (/** @type {{ memoryMb: number, diskMb: number } | null} */ limits) => {
      const list = JSON.parse(fs.readFileSync(env.paths.spaces, "utf8"));
      list.spaces.find((/** @type {{ id: string }} */ { id }) => id === budi).limits = limits;
      fs.writeFileSync(env.paths.spaces, JSON.stringify(list));
    };
    await addApp("kedai");
    let usedKb = 500 * 1024;
    let measured = 0;
    /** @type {Parameters<typeof fakeSystem>[0]} */
    const options = {
      runHook: (_cmd, args) => {
        if (!args.includes("du")) return undefined;
        measured++;
        return ok(`${usedKb}\ttotal\n`);
      },
    };
    quota({ memoryMb: 200, diskMb: 500 });
    for (const link of [{}, { app: "kedai", variables: PARTS }]) {
      assert.match(await refused({ op: "db-create", engine: "postgres", name: "toko", ...link }, options), /^jatah disk habis: terpakai 500 MB dari jatah 500 MB/);
    }
    assert.deepEqual([stored(), db.sql.filter((sql) => /CREATE/.test(sql)), measured], [[], [], 2]);
    usedKb = 499 * 1024;
    await answer({ op: "db-create", engine: "postgres", name: "toko" }, options);
    quota(null);
    measured = 0;
    await answer({ op: "db-create", engine: "postgres", name: "lain" }, options);
    assert.equal(measured, 0);
  });

  it("the record is there, marked as pending, before anything is made; a failure on the server leaves none", async () => {
    /** @type {(Database | undefined)[]} */
    const during = [];
    db.before = (sql) => {
      if (sql.includes("CREATE ROLE")) during.push(stored()[0]);
      if (sql.includes("CREATE DATABASE")) return { status: 1, stdout: "", stderr: "ERROR: could not create" };
    };
    assert.match(await refused({ op: "db-create", engine: "postgres", name: "toko" }), /could not create/);
    assert.equal(during[0]?.pending?.user, during[0]?.connection.user);
    assert.deepEqual([stored(), [...db.postgres]], [[], []]);
  });

  it("a pending database is shown nowhere and cannot be used", async () => {
    await addApp("kedai");
    const made = record();
    await store([{ ...made, pending: made.connection }]);
    assert.deepEqual(await answer({ op: "db-list" }), { databases: [] });
    assert.deepEqual((await answer({ op: "db-overview", spaces: "*" })).databases, []);
    for (const request of [{ op: "db-get" }, { op: "db-reveal" }, { op: "db-update", name: "x" }, { op: "db-link", app: "kedai", variables: PARTS }]) {
      assert.deepEqual((await call({ id: made.id, ...request })).response, NOT_FOUND, request.op);
    }
  });

  it("a name that somebody takes meanwhile: one record, with the name that was used", async () => {
    db.before = (sql) => {
      if (!sql.includes("CREATE DATABASE") || db.postgres.has("toko")) return;
      db.postgres.set("toko", "orang-lain");
      return { status: 1, stdout: "", stderr: 'ERROR: database "toko" already exists' };
    };
    const { database } = await answer({ op: "db-create", engine: "postgres", name: "toko" });
    assert.deepEqual([database.database, stored().map(({ connection }) => connection.database)], ["toko_2", ["toko_2"]]);
  });

  it("a failure after which the server keeps the database: the record stays with the reason, to be removed or forgotten", async () => {
    let release = () => {};
    db.before = (sql) => {
      // It is there, but the list cannot be written; and by the time it is dropped somebody has put something in it.
      if (sql.includes("ALLOW_CONNECTIONS true")) release = holdLock(spacePaths(env.paths, budi).databasesLock, "database");
      if (sql.includes("pg_get_userbyid")) release();
      db.tables = 3;
    };
    const { response, log } = await call({ op: "db-create", engine: "postgres", name: "toko" });
    assert.match(String(response.error), /sedang diubah/);
    assert.match(log, /Database "toko" dan penggunanya dibiarkan di server/);
    db.before = () => undefined;
    const [{ id, removalProblem }] = (await answer({ op: "db-list" })).databases;
    assert.match(removalProblem, /pembuatannya tidak pernah selesai/);
    assert.match(await refused({ op: "db-reveal", id }), /hanya dapat dihapus sekali lagi atau dilupakan/);
    assert.deepEqual([[...db.postgres.keys()], db.roles.size], [["toko"], 1]);
    assert.match((await answer({ op: "db-forget", id })).note, /tetap ada di server/);
  });

  it("names are unique in a space: a new database falls back to its real name, connecting and renaming refuse", async () => {
    const connect = (/** @type {string} */ name) => ({ op: "db-connect", name, connection: OUTSIDE, backup: false });
    await answer({ op: "db-create", engine: "postgres", name: "toko" });
    const second = (await answer({ op: "db-create", engine: "postgres", name: "toko" })).database;
    assert.deepEqual([second.name, second.database], ["toko_2", "toko_2"]);
    const { database: arsip } = await answer(connect("arsip"));
    for (const request of [connect("toko"), connect(" toko_2 "), { op: "db-update", id: arsip.id, name: "toko" }]) {
      assert.match(await refused(request), /nama "toko(_2)?" sudah dipakai database lain di ruang ini/);
    }
    assert.equal((await answer({ op: "db-update", id: arsip.id, name: "arsip" })).name, "arsip", "its own name");
    // The real name is free on this server, but already shown for another one.
    const made = (await answer({ op: "db-create", engine: "postgres", name: "arsip" })).database;
    assert.deepEqual([made.name, made.database], ["arsip_2", "arsip"]);
    assert.equal(new Set(stored().map(({ name }) => name)).size, 4);
    assert.equal((await answer({ ...connect("toko"), spaces: [sari] })).database.name, "toko", "of another space nothing is said");
  });

  it("when the clean-up after a failure is refused as busy, the pending record stays and pruneDatabases finishes it", async () => {
    db.before = (sql) => (/CREATE DATABASE|pg_get_userbyid/.test(sql) ? { status: 1, stdout: "", stderr: "ERROR: lock timeout" } : undefined);
    assert.match(await refused({ op: "db-create", engine: "postgres", name: "toko" }), /lock timeout/);
    assert.equal(stored().length, 1);
    await pruneDatabases(context());
    assert.equal(stored().length, 1, "still busy");
    db.before = () => undefined;
    await pruneDatabases(context());
    assert.deepEqual(stored(), []);
  });
});

describe("linking", () => {
  it("db-create with an app: variables, drop-ins and one restart; the variables are locked from then on", async () => {
    await addApp("kedai", { manifest: { workers: WORKERS } });
    const { response, fake, log } = await call({ op: "db-create", engine: "mariadb", name: "toko", app: "kedai", variables: PARTS });
    assert.equal(response.error, undefined);
    const { database, restart } = response.data;
    const [made] = stored();
    assert.deepEqual(restart, { ok: true });
    assert.deepEqual(database.links, [{ app: "kedai", variables: PARTS }]);
    const { user, password } = /** @type {Database} */ (made).connection;
    assert.equal(envText("kedai"), `LAIN=tetap\nDB_CONNECTION=mysql\nDB_HOST=127.0.0.1\nDB_PORT=3306\nDB_DATABASE=toko\nDB_USERNAME=${user}\nDB_PASSWORD=${password}\n`);
    assert.equal(fs.statSync(envFile("kedai")).mode & 0o777, 0o600);
    const text = fs.readFileSync(dropIn("kedai"), "utf8");
    assert.match(text, /\[Unit\]\nStartLimitIntervalSec=0\n\n\[Service\]\nRestart=always\nRestartSec=2\nRestartSteps=5\nRestartMaxDelaySec=60\n$/);
    assert.equal(fs.readFileSync(workerDropIn("kedai", "antrean"), "utf8"), text);
    const systemctl = fake.calls.filter((line) => /daemon-reload|restart/.test(line));
    assert.deepEqual(systemctl, ["systemctl daemon-reload", "systemctl restart app@kedai.service", "systemctl restart app-worker@kedai:antrean.service"]);
    assert.ok(!log.includes(password) && !JSON.stringify(response).includes(password));
    assert.match(log, /db-create toko .*kedai DB_CONNECTION, DB_HOST/);
  });

  it("scheme is kept for an address and for DB_CONNECTION, and refused for another part", async () => {
    await addApp("kedai", { deployed: false });
    const { database } = await answer({ op: "db-create", engine: "mariadb", name: "toko" });
    const link = { op: "db-link", id: database.id, app: "kedai" };
    const variables = [{ name: "DB_CONNECTION", part: "connection", scheme: "mariadb" }, { name: "DATABASE_URL", part: "url", scheme: "mysql+pymysql" }];
    const changed = await answer({ ...link, variables });
    assert.deepEqual([changed.database.links[0].variables, changed.restart], [variables, { ok: true, skipped: true }]);
    assert.equal(envValue(envText("kedai"), "DB_CONNECTION"), "mariadb");
    assert.match(String(envValue(envText("kedai"), "DATABASE_URL")), /^mysql\+pymysql:\/\/u_/);
    for (const bad of [
      undefined, [], "x", [null], [{ name: "1A", part: "host" }], [{ name: "A", part: "apa" }], [{ name: "A", part: "host", scheme: "mysql" }],
      [{ name: "A", part: "url", scheme: "my sql" }], [{ name: "A", part: "host" }, { name: "A", part: "port" }],
    ]) {
      assert.match(await refused({ ...link, variables: bad }), /variabel/, JSON.stringify(bad));
    }
  });

  for (const [engine, driver, plain, foreign] of /** @type {const} */ ([
    ["postgres", "postgresql+asyncpg", "postgresql", "mysql+pymysql"],
    ["mariadb", "mysql+pymysql", "mysql", "postgresql+asyncpg"],
  ])) {
    it(`an address without a scheme in the request keeps the one the app has now (${engine})`, async () => {
      await addApp("kedai", { deployed: false });
      const url = { name: "DATABASE_URL", part: "url" };
      const schemeNow = () => envValue(envText("kedai"), "DATABASE_URL")?.split("://")[0];
      const { database } = await answer({ op: "db-create", engine, name: "toko" });
      const link = { op: "db-link", id: database.id, app: "kedai", replace: true };
      for (const [text, scheme, expected] of /** @type {[string, string | undefined, string][]} */ ([
        [`DATABASE_URL=${driver}://a:b@lama.example.test/x`, undefined, driver],
        [`DATABASE_URL="${driver.toUpperCase()}://a:b@lama.example.test/x"`, undefined, driver],
        [`DATABASE_URL=${driver}://a:b@lama.example.test/x`, plain, plain],
        [`DATABASE_URL=${foreign}://a:b@lama.example.test/x`, undefined, plain],
        [`DATABASE_URL=${driver}_x://a:b@lama.example.test/x`, undefined, plain],
        [`DATABASE_URL=${driver}`, undefined, plain],
        ["LAIN=tetap", undefined, plain],
      ])) {
        fs.writeFileSync(envFile("kedai"), `${text}\n`);
        await answer({ ...link, variables: [scheme === undefined ? url : { ...url, scheme }] });
        assert.equal(schemeNow(), expected, `${text} ${scheme}`);
        // It stays with the link: also when .env has nothing left to read it from.
        fs.writeFileSync(envFile("kedai"), "LAIN=tetap\n");
        await pruneDatabases(context());
        assert.equal(schemeNow(), expected, `restored: ${text} ${scheme}`);
        await answer({ op: "db-unlink", id: database.id, app: "kedai", keepValues: false });
      }
      // Made or connected for the app in one go. The address it has already is no other value.
      fs.writeFileSync(envFile("kedai"), `DATABASE_URL=${driver}://a:b@lama.example.test/x\n`);
      const made = await answer({ op: "db-create", engine, name: "baru", app: "kedai", variables: [url], replace: true });
      assert.deepEqual([schemeNow(), made.database.links[0].variables], [driver, [{ ...url, scheme: driver }]]);
      await answer({ op: "db-unlink", id: made.database.id, app: "kedai", keepValues: false });
      const text = `DATABASE_URL=${driver}://pemilik:rahasia@db.example.test:5433/luar\n`;
      fs.writeFileSync(envFile("kedai"), text);
      await answer({ op: "db-connect", name: "luar", connection: { ...OUTSIDE, engine, password: "rahasia" }, backup: false, app: "kedai", variables: [url] });
      assert.equal(envText("kedai"), text);
    });
  }

  it("a variable with another value needs replace; the message has names and no values", async () => {
    await addApp("kedai", { text: "DB_HOST=127.0.0.1\nDB_PORT=\nDB_DATABASE=nilai-lama\nDB_PASSWORD='sandi-lama'\n" });
    const before = envText("kedai");
    const request = { op: "db-create", engine: "postgres", name: "toko", app: "kedai", variables: PARTS };
    const error = await refused(request);
    assert.match(error, /DB_DATABASE, DB_PASSWORD/);
    assert.doesNotMatch(error, /DB_HOST|DB_PORT|nilai-lama|sandi-lama/);
    assert.deepEqual([envText("kedai"), stored(), [...db.postgres]], [before, [], []], "nothing was made");
    assert.equal((await answer({ ...request, replace: true })).restart.ok, true);
    assert.equal(envValue(envText("kedai"), "DB_DATABASE"), "toko");
  });

  it("a variable of another database is refused, also with replace", async () => {
    await addApp("kedai");
    await answer({ op: "db-create", engine: "postgres", name: "toko", app: "kedai", variables: PARTS });
    const text = envText("kedai");
    const request = { op: "db-create", engine: "postgres", name: "arsip", app: "kedai", variables: [{ name: "DB_HOST", part: "host" }], replace: true };
    assert.equal(await refused(request), 'variabel DB_HOST diatur oleh database "toko"; ubah di halaman Database');
    assert.deepEqual([envText("kedai"), stored().length, [...db.postgres.keys()]], [text, 1, ["toko"]]);
    // One app, two databases with their own variables.
    assert.equal((await answer({ ...request, variables: URL_ONLY })).restart.ok, true);
  });

  it("an app that does not start with it: old .env, no link, no drop-in, and it runs again; the database stays", async () => {
    await addApp("kedai");
    const { restart, database } = await answer({ op: "db-create", engine: "postgres", name: "toko", app: "kedai", variables: PARTS }, sickWith("kedai", "DB_HOST"));
    assert.deepEqual([restart.ok, restart.reverted], [false, true]);
    assert.match(restart.error, /Nilai lama dikembalikan, kedai sehat lagi/);
    assert.deepEqual([database.links, stored()[0]?.links, stored()[0]?.pending], [[], [], null]);
    assert.deepEqual([envText("kedai"), fs.existsSync(dropIn("kedai"))], ["LAIN=tetap\n", false]);
  });

  it("when linking is not possible after the database was made, the database goes as well", async () => {
    await addApp("kedai");
    // The list cannot be written any more once the database is there.
    db.before = (sql) => {
      if (sql.includes("ALLOW_CONNECTIONS true")) holdLock(spacePaths(env.paths, budi).databasesLock, "database");
      if (sql.includes("pg_get_userbyid")) fs.rmSync(spacePaths(env.paths, budi).databasesLock, { force: true });
    };
    assert.match(await refused({ op: "db-create", engine: "postgres", name: "toko", app: "kedai", variables: PARTS }), /daftar database sedang diubah/);
    assert.deepEqual([stored(), [...db.postgres], envText("kedai")], [[], [], "LAIN=tetap\n"]);
  });

  it("a database that leaves the list before the link is written: nothing in .env, no restart", async () => {
    await addApp("kedai");
    await store([record()]);
    const { databases, databasesLock } = spacePaths(env.paths, budi);
    const release = holdLock(databasesLock, "database");
    const fake = system();
    // While the link waits for the list.
    const sleep = async () => {
      const content = JSON.parse(fs.readFileSync(databases, "utf8"));
      fs.writeFileSync(databases, JSON.stringify({ ...content, databases: [] }));
      release();
    };
    const response = await handleRequest({ op: "db-link", id: "dtoko0001", app: "kedai", variables: PARTS, spaces: [budi] }, { paths: env.paths, sys: { ...fake.sys, sleep }, admin: true, stableMs: 0 });
    assert.deepEqual(response, NOT_FOUND);
    assert.equal(envText("kedai"), "LAIN=tetap\n");
    assert.ok(!fake.calls.some((line) => line.startsWith("systemctl restart")));

    // The same for a new one: what was made goes again.
    const kept = db.before;
    db.before = (sql) => {
      if (sql.includes("ALLOW_CONNECTIONS true")) fs.rmSync(databases);
    };
    assert.deepEqual((await call({ op: "db-create", engine: "postgres", name: "toko", app: "kedai", variables: PARTS })).response, NOT_FOUND);
    db.before = kept;
    assert.deepEqual([envText("kedai"), stored(), [...db.postgres]], ["LAIN=tetap\n", [], []]);
  });

  it("a removal that begins before the link is written wins, also when this process does both", async () => {
    await addApp("kedai");
    await store([record()]);
    const { databases, databasesLock } = spacePaths(env.paths, budi);
    const release = holdLock(databasesLock, "database");
    const sleep = async () => {
      const content = JSON.parse(fs.readFileSync(databases, "utf8"));
      const pending = { ...record().connection, maker: thisProcess(), removing: true };
      fs.writeFileSync(databases, JSON.stringify({ ...content, databases: [{ ...content.databases[0], pending }] }));
      release();
    };
    const response = await handleRequest({ op: "db-link", id: "dtoko0001", app: "kedai", variables: PARTS, spaces: [budi] }, { paths: env.paths, sys: { ...system().sys, sleep }, admin: true, stableMs: 0 });
    assert.deepEqual([response, envText("kedai"), stored()[0]?.pending?.removing], [NOT_FOUND, "LAIN=tetap\n", true]);
  });

  it("a new database without an app whose record goes away: it is dropped again", async () => {
    db.before = (sql) => {
      if (sql.includes("ALLOW_CONNECTIONS true")) fs.rmSync(spacePaths(env.paths, budi).databases);
    };
    assert.deepEqual((await call({ op: "db-create", engine: "postgres", name: "toko" })).response, NOT_FOUND);
    assert.deepEqual([stored(), [...db.postgres]], [[], []]);
  });

  it("linked and removed or forgotten at the same time: one of the two wins, and nothing is left half", async () => {
    await addApp("kedai");
    const connected = record({ origin: "connected", connectionLimit: null });
    const link = () => call({ op: "db-link", id: "dtoko0001", app: "kedai", variables: PARTS });
    /** @type {[Database, () => Promise<boolean>][]} */
    const removals = [
      [record(), async () => (await removal({ id: "dtoko0001", name: "toko", withoutBackup: true })).status === "ok"],
      [connected, async () => (await call({ op: "db-forget", id: "dtoko0001" })).response.ok],
    ];
    for (const [database, remove] of removals) {
      for (const linkFirst of [true, false]) {
        await store([database]);
        db.postgres.set("toko", database.connection.user);
        fs.writeFileSync(envFile("kedai"), "LAIN=tetap\n");
        const [a, b] = linkFirst ? [link(), remove()] : [remove(), link()];
        const results = await Promise.all([a, b]);
        const linked = /** @type {any} */ (results[linkFirst ? 0 : 1]).response.ok;
        const removed = results[linkFirst ? 1 : 0];
        assert.equal(linked, !removed, `${database.origin} ${linkFirst}`);
        assert.deepEqual(written("kedai").includes("DB_HOST"), linked);
        assert.deepEqual([stored().length, stored()[0]?.links.length ?? 0], linked ? [1, 1] : [0, 0]);
        assert.equal(db.postgres.has("toko"), linked || database.origin === "connected");
      }
    }
  });

  it("once the app may have used the database, a failure never takes it off the list", async () => {
    await addApp("kedai");
    const rename = fs.renameSync;
    let written = 0;
    // The variables are written, the app fills the database and stops, and the old variables cannot be put back.
    mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
      if (to === envFile("kedai") && ++written > 1) throw new Error("ENOSPC");
      rename(from, to);
      if (to === envFile("kedai")) db.tables = 3;
    });
    const { ok: fine } = (await call({ op: "db-create", engine: "postgres", name: "toko", app: "kedai", variables: PARTS }, sickWith("kedai", "DB_HOST"))).response;
    assert.equal(fine, false);
    assert.deepEqual([stored().map(({ name, pending }) => [name, pending]), [...db.postgres.keys()]], [[["toko", null]], ["toko"]]);
  });

  it("an app of another space, the panel, or one that does not exist is answered the same", async () => {
    await addApp("kedai");
    await addApp("warta", { space: sari, deployed: false });
    createAppAccount({ paths: env.paths, sys: system().sys }, "panel");
    const { database } = await answer({ op: "db-create", engine: "postgres", name: "toko" });
    for (const app of ["warta", "panel", "hantu", "../x", 5]) {
      assert.deepEqual((await call({ op: "db-link", id: database.id, app, variables: PARTS })).response, NOT_FOUND, String(app));
      assert.deepEqual((await call({ op: "db-create", engine: "postgres", name: "x", app, variables: PARTS })).response, NOT_FOUND, String(app));
    }
    for (const request of [{ op: "db-get" }, { op: "db-link", app: "warta", variables: PARTS }, { op: "db-unlink", app: "kedai", keepValues: true }, { op: "db-update", name: "x" }, { op: "db-reveal" }, { op: "db-forget" }]) {
      assert.deepEqual((await call({ id: database.id, spaces: [sari], ...request })).response, NOT_FOUND, request.op);
    }
    assert.equal(stored().length, 1);
  });

  it("linking the same app again adds variables and keeps the ones it had", async () => {
    await addApp("kedai");
    const { database } = await answer({ op: "db-create", engine: "postgres", name: "toko", app: "kedai", variables: PARTS });
    const again = await answer({ op: "db-link", id: database.id, app: "kedai", variables: URL_ONLY });
    assert.deepEqual(again.database.links, [{ app: "kedai", variables: [...PARTS, ...URL_ONLY] }]);
  });

  it("the databases lock is free while the app restarts", async () => {
    await addApp("kedai");
    let held = null;
    const health = () => ((held = fs.existsSync(spacePaths(env.paths, budi).databasesLock)), 200);
    await answer({ op: "db-create", engine: "postgres", name: "toko", app: "kedai", variables: PARTS }, { health });
    assert.equal(held, false);
  });
});

describe("unlinking", () => {
  /** @param {Record<string, unknown>} [manifest] */
  async function linked(manifest) {
    await addApp("kedai", { manifest });
    return (await answer({ op: "db-create", engine: "postgres", name: "toko", app: "kedai", variables: PARTS })).database.id;
  }

  it("keepValues: the values stay as ordinary variables, no restart, and the drop-ins go", async () => {
    const id = await linked({ workers: WORKERS });
    const text = envText("kedai");
    const { response, fake } = await call({ op: "db-unlink", id, app: "kedai", keepValues: true });
    assert.deepEqual([response.data.restart, response.data.database.links], [null, []]);
    assert.equal(envText("kedai"), text);
    assert.deepEqual([fs.existsSync(dropIn("kedai")), fs.existsSync(workerDropIn("kedai", "antrean"))], [false, false]);
    assert.ok(fake.calls.includes("systemctl daemon-reload") && !fake.calls.some((line) => line.startsWith("systemctl restart")));
    assert.equal((await call({ op: "env-set", name: "kedai", key: "DB_HOST", value: "x" })).response.ok, true);
  });

  it("without the values: the variables go and the app restarts; when it fails everything is back", async () => {
    const id = await linked();
    const text = envText("kedai");
    const sick = { health: () => (envValue(envText("kedai"), "DB_HOST") === undefined ? 0 : 200) };
    const failed = await answer({ op: "db-unlink", id, app: "kedai", keepValues: false }, sick);
    assert.deepEqual([failed.restart.ok, failed.restart.reverted], [false, true]);
    assert.deepEqual([envText("kedai"), stored()[0]?.links.length, fs.existsSync(dropIn("kedai"))], [text, 1, true]);
    const { restart } = await answer({ op: "db-unlink", id, app: "kedai", keepValues: false });
    assert.deepEqual([restart, envText("kedai"), stored()[0]?.links], [{ ok: true }, "LAIN=tetap\n", []]);
    assert.match(await refused({ op: "db-unlink", id, app: "kedai", keepValues: false }), /tidak tertaut/);
    assert.match(await refused({ op: "db-unlink", id, app: "kedai" }), /keepValues/);
  });

  const sick = { health: () => (envValue(envText("kedai"), "DB_HOST") === undefined ? 0 : 200) };
  for (const [outcome, before] of /** @type {[string, (sql: string) => RunResult | undefined][]} */ ([
    ["is done", () => undefined],
    ["is busy", (sql) => (/DROP DATABASE/.test(sql) ? { status: 1, stdout: "", stderr: "ERROR: busy" } : undefined)],
    ["is refused by the server", (sql) => (/pg_get_userbyid/.test(sql) ? ok("orang-lain|t|15\n") : undefined)],
  ])) {
    it(`until the app has proved that it runs without the database it stays linked: a removal meanwhile that ${outcome}`, async () => {
      const id = await linked();
      const text = envText("kedai");
      db.before = before;
      /** @type {ReturnType<typeof removal> | undefined} */
      let removing;
      const fake = system(sick);
      const { httpStatus } = fake.sys;
      fake.sys.httpStatus = async (...args) => {
        await (removing ??= removal({ id, name: "toko", withoutBackup: true }));
        return httpStatus(...args);
      };
      const response = /** @type {any} */ (await handleRequest({ op: "db-unlink", id, app: "kedai", keepValues: false, spaces: [budi] }, { paths: env.paths, sys: fake.sys, healthTimeoutMs: 5_000, stableMs: 0, admin: true }));
      assert.match(String((await removing)?.error), /masih dipakai aplikasi kedai/);
      assert.deepEqual([response.data.restart.ok, response.data.restart.reverted], [false, true]);
      assert.deepEqual([envText("kedai"), stored().map(({ links, pending }) => [links.length, pending]), [...db.postgres.keys()]], [text, [[1, null]], ["toko"]]);
    });
  }

  it("when the list cannot be written after the restart, the variables are back and the link is still there", async () => {
    const id = await linked();
    const text = envText("kedai");
    /** @type {(() => void) | undefined} */
    let release;
    const health = () => ((release ??= holdLock(spacePaths(env.paths, budi).databasesLock, "database")), 200);
    const { response, log } = await call({ op: "db-unlink", id, app: "kedai", keepValues: false }, { health });
    release?.();
    assert.match(String(response.error), /sedang diubah/);
    assert.match(log, /berlaku setelah aplikasi dimulai ulang/);
    assert.deepEqual([envText("kedai"), stored()[0]?.links.length, fs.existsSync(dropIn("kedai"))], [text, 1, true]);
  });

  it("works on a database that could not be removed, which can then be removed or forgotten", async () => {
    await linked();
    const [made] = stored();
    const id = String(made?.id);
    for (const keepValues of [true, false]) {
      await store([record({ ...made, pending: { ...record().connection, maker: null, removing: true, kept: "alasan" } })]);
      const { database } = await answer({ op: "db-unlink", id, app: "kedai", keepValues });
      assert.deepEqual([database.links, database.removalProblem], [[], "alasan"]);
      assert.equal(written("kedai").includes("DB_HOST"), keepValues);
      assert.match((await answer({ op: "db-forget", id })).note, /tetap ada di server/);
    }
  });

  it("an app that does not start with another database gets no link to one that is being removed", async () => {
    await addApp("kedai");
    const old = record({ links: [{ app: "kedai", variables: /** @type {any} */ (PARTS) }] });
    const other = record({ id: "dlain0001", name: "lain", connection: { ...record().connection, database: "lain", user: "u_ddddeeeeffff" } });
    await store([old, other]);
    await pruneDatabases(context());
    const file = spacePaths(env.paths, budi).databases;
    const health = () => {
      if (envValue(envText("kedai"), "DATABASE_URL") === undefined) return 200;
      const content = JSON.parse(fs.readFileSync(file, "utf8"));
      const databases = content.databases.map((/** @type {Database} */ item) => (item.id === old.id ? { ...item, links: [], pending: { ...item.connection, maker: null, removing: true } } : item));
      fs.writeFileSync(file, JSON.stringify({ ...content, databases }));
      return 0;
    };
    const { restart } = await answer({ op: "db-link", id: other.id, app: "kedai", variables: URL_ONLY }, { health });
    assert.deepEqual([restart.ok, stored().map(({ links }) => links)], [false, [[], []]]);
  });
});

describe("locked variables", () => {
  const LOCKED = 'variabel DB_HOST diatur oleh database "toko"; ubah di halaman Database';
  beforeEach(async () => {
    await addApp("kedai");
    await answer({ op: "db-create", engine: "postgres", name: "toko", app: "kedai", variables: PARTS });
  });

  it("env-keys names them with their database; env-set, env-unset and env-set-many refuse them", async () => {
    const [{ id = "" } = {}] = stored();
    const { locked } = await answer({ op: "env-keys", name: "kedai" });
    assert.deepEqual(locked, Object.fromEntries(PARTS.map(({ name }) => [name, { id, name: "toko" }])));
    const text = envText("kedai");
    for (const request of [{ op: "env-set", key: "DB_HOST", value: "x", restart: true }, { op: "env-unset", key: "DB_HOST" }, { op: "env-set-many", values: { BARU: "1", DB_HOST: "x" } }]) {
      assert.equal(await refused({ name: "kedai", ...request }), LOCKED, request.op);
    }
    assert.equal(envText("kedai"), text);
    assert.equal((await call({ op: "env-set", name: "kedai", key: "LAIN", value: "baru" })).response.ok, true);
  });

  it("the terminal refuses them too: env, env-set and env-unset", async () => {
    /** @param {string[]} args @param {(file: string) => void} [edit] */
    const run = async (args, edit = () => {}) => {
      const fake = system();
      const code = await main(args, /** @type {any} */ ({ paths: env.paths, sys: fake.sys, edit, readSecret: async () => "x" }));
      return { code, log: fake.logs.join("\n") };
    };
    const text = envText("kedai");
    const edits = [
      (/** @type {string} */ now) => now.replace("DB_HOST=127.0.0.1", "DB_HOST=lain.example.test"),
      (/** @type {string} */ now) => now.replace("DB_HOST=127.0.0.1\n", ""),
    ];
    for (const args of [["env-set", "kedai", "DB_HOST"], ["env-unset", "kedai", "DB_HOST"]]) {
      const { code, log } = await run(args);
      assert.deepEqual([code, log.includes(LOCKED)], [1, true], log);
    }
    for (const change of edits) {
      const { code, log } = await run(["env", "kedai"], (file) => fs.writeFileSync(file, change(fs.readFileSync(file, "utf8"))));
      assert.deepEqual([code, log.includes(LOCKED)], [1, true], log);
    }
    assert.equal(envText("kedai"), text);
    const { code } = await run(["env", "kedai"], (file) => fs.appendFileSync(file, "TAMBAH=1\n"));
    assert.deepEqual([code, envText("kedai")], [0, `${text}TAMBAH=1\n`]);
  });

  it("the editor does not undo a link that was made while it was open", async () => {
    const [{ id = "" } = {}] = stored();
    const fake = system();
    await answer({ op: "db-unlink", id, app: "kedai", keepValues: false });
    const edit = (/** @type {string} */ file) => {
      fs.appendFileSync(file, "TAMBAH=1\n");
      // As the panel does in another process meanwhile.
      const [made] = stored();
      const link = { app: "kedai", variables: [{ name: "DB_HOST", part: "host" }] };
      const file2 = spacePaths(env.paths, budi).databases;
      fs.writeFileSync(file2, JSON.stringify({ version: 1, databases: [{ ...made, links: [link] }] }));
      fs.appendFileSync(envFile("kedai"), "DB_HOST=127.0.0.1\n");
    };
    assert.equal(await main(["env", "kedai"], /** @type {any} */ ({ paths: env.paths, sys: fake.sys, edit })), 1);
    assert.match(fake.logs.join("\n"), /variabel DB_HOST diatur oleh database "toko"/);
    assert.equal(envText("kedai"), "LAIN=tetap\nDB_HOST=127.0.0.1\n");
  });
});

describe("a deployment of a linked app", () => {
  it("the first one gets the drop-ins, for its workers too; without a link there are none", async () => {
    await addApp("kedai", { deployed: false });
    await addApp("biasa", { manifest: { port: 4310 } });
    await answer({ op: "db-create", engine: "postgres", name: "toko", app: "kedai", variables: PARTS });
    assert.equal(fs.existsSync(dropIn("kedai")), false);
    await ship("kedai", { workers: WORKERS });
    assert.ok(fs.existsSync(dropIn("kedai")) && fs.existsSync(workerDropIn("kedai", "antrean")));
    assert.deepEqual(fs.readdirSync(appPaths(env.paths, "biasa").dropInDir), ["10-deploy.conf", "20-space.conf"]);
  });

  it("an app that keeps stopping still fails, and after a first deployment its units are off and without a drop-in", async () => {
    await addApp("kedai", { deployed: false });
    await answer({ op: "db-create", engine: "postgres", name: "toko", app: "kedai", variables: PARTS });
    const fake = system({ restarts: () => 3 });
    const archive = makeArchive(env.root, nodeManifest("kedai", { workers: WORKERS }), NODE_FILES);
    await assert.rejects(deploy({ paths: env.paths, sys: fake.sys, name: "kedai", sha: "abcdef1", archive, dns: false, healthTimeoutMs: 5_000, stableMs: 0, workerStableMs: 0 }));
    assert.ok(fake.calls.includes("systemctl disable --now --quiet app@kedai.service"));
    assert.equal(fs.existsSync(dropIn("kedai")), false);
  });

  it("a failed later deployment keeps them, also for the workers it had", async () => {
    await addApp("kedai", { manifest: { workers: WORKERS } });
    await answer({ op: "db-create", engine: "postgres", name: "toko", app: "kedai", variables: PARTS });
    let checks = 0;
    await assert.rejects(ship("kedai", { workers: { lain: WORKERS.antrean } }, { health: () => (checks++ === 0 ? 0 : 200) }));
    assert.ok(fs.existsSync(dropIn("kedai")) && fs.existsSync(workerDropIn("kedai", "antrean")));
    assert.equal(fs.existsSync(workerDropIn("kedai", "lain")), false);
  });
});

describe("connecting, updating, revealing, forgetting", () => {
  it("a connected database: its parts or an address, and no SQL as administrator at all", async () => {
    await addApp("kedai", { deployed: false });
    const { database } = await answer({ op: "db-connect", name: "Toko lama", connection: OUTSIDE, backup: false, app: "kedai", variables: [...PARTS, ...URL_ONLY] });
    const { id, createdAt: _at, links: _links, ...view } = database;
    assert.deepEqual(view, { name: "Toko lama", origin: "connected", engine: "postgres", host: "db.example.test", port: 5433, database: "luar", user: "pemilik", local: false, tls: "off", backup: false, connectionLimit: null, connections: null, bytes: null, previous: [], lastBackup: null });
    assert.match(envText("kedai"), /^DB_PASSWORD="s@ndi\/luar#1%"$/m);
    assert.equal(envValue(envText("kedai"), "DATABASE_URL"), "postgres://pemilik:s%40ndi%2Fluar%231%25@db.example.test:5433/luar");
    assert.deepEqual(await answer({ op: "db-reveal", id }), {
      engine: "postgres", host: "db.example.test", port: 5433, database: "luar", user: "pemilik", password: OUTSIDE.password, url: "postgresql://pemilik:s%40ndi%2Fluar%231%25@db.example.test:5433/luar",
    });
    const local = await answer({ op: "db-connect", name: "sini", connection: { url: "mysql://u:rahasia-uji@localhost/toko" }, backup: true });
    assert.deepEqual([local.database.local, local.database.engine, local.database.tls, local.database.backup], [true, "mysql", "off", true]);
    assert.equal((await answer({ op: "db-connect", name: "awan", connection: { url: "mysql://u:rahasia-uji@db.example.test/toko" }, backup: true })).database.tls, "verify");
    assert.deepEqual(db.sql, []);
    for (const [over, error] of /** @type {[object, RegExp][]} */ ([
      [{ name: "" }, /nama database/], [{ name: "x".repeat(49) }, /48 karakter/], [{ name: "a\nb" }, /nama database/], [{ backup: "ya" }, /backup/], [{ connection: null }, /data koneksi/], [{ connection: { ...OUTSIDE, port: 0 } }, /port/],
    ])) {
      assert.match(await refused({ op: "db-connect", name: "x", connection: OUTSIDE, backup: true, ...over }), error);
    }
  });

  it("one that Shiplite has already is refused, in any space and by any name of this server, once the login works", async () => {
    installClients(env.root);
    const login = (works = true) => ({ pipe: () => loginReport(works) });
    const { connection } = record();
    const connect = (/** @type {object} */ over, works = true, space = budi) => call({ op: "db-connect", name: "lagi", connection: { ...connection, ...over }, backup: false, spaces: [space] }, login(works));
    const old = { ...connection, database: "toko_lama" };
    const filling = { ...connection, database: "toko_baru", maker: null, kind: /** @type {const} */ ("restore") };
    const back = { connection: { ...connection, database: "toko_asal" }, previous: [{ connection: { ...connection, database: "toko_awal" }, until: "2026-12-30T00:00:00.000Z" }] };
    await store([record({ previous: [{ connection: old, until: "2026-12-30T00:00:00.000Z" }], switching: { ...filling, back } })]);
    await store([record({ id: "dluar0001", name: "luar", origin: "connected", connection: /** @type {any} */ (OUTSIDE), connectionLimit: null })], sari);
    const own = Object.values(os.networkInterfaces()).flat().find((address) => address?.family === "IPv4" && !address.internal)?.address ?? "127.0.0.1";
    const same = [
      {}, { host: "localhost" }, { host: "LocalHost" }, { host: "::1" }, { host: "127.0.1.1" }, { host: own }, { user: "postgres" },
      { database: "toko_lama" }, { database: "toko_baru" }, { database: "toko_asal" }, { database: "toko_awal" }, OUTSIDE, { ...OUTSIDE, host: "DB.example.test" },
    ];
    for (const over of same) {
      for (const space of [budi, sari]) {
        const { response } = await connect(over, true, space);
        assert.equal(response.error, "database itu sudah dikelola Shiplite di server ini; pakai database lain", JSON.stringify(over));
      }
    }
    assert.deepEqual([stored().length, stored(sari).length], [1, 1]);
    // Somebody who cannot log in gets no answer about it: it is stored, as always.
    assert.equal((await connect({ password: "tebakan" }, false, sari)).response.ok, true);
    for (const over of [{ port: 5433 }, { database: "Toko" }, { host: "db.example.test" }, { engine: "mariadb" }]) {
      const { response } = await connect(over);
      assert.equal(response.ok, true, JSON.stringify([over, response]));
      await answer({ op: "db-forget", id: response.data.database.id });
    }
  });

  it("two connected records of one database from before stay usable", async () => {
    const connected = (/** @type {string} */ id, /** @type {string} */ name) => record({ id, name, origin: "connected", connection: /** @type {any} */ (OUTSIDE), connectionLimit: null });
    await store([connected("dluar0001", "satu"), connected("dluar0002", "dua")]);
    await answer({ op: "db-update", id: "dluar0001", name: "tiga" });
    assert.equal((await removal({ id: "dluar0002", name: "dua", withoutBackup: true })).status, "ok");
    assert.deepEqual(stored().map(({ name }) => name), ["tiga"]);
  });

  it("a database made here is not dropped while another record uses its login", async () => {
    db.postgres.set("toko", "u_aaaabbbbcccc");
    db.roles.add("u_aaaabbbbcccc");
    const { connection } = record();
    const shared = record({ id: "dluar0001", name: "salinan", origin: "connected", connection: { ...connection, host: "server.example.test" }, connectionLimit: null });
    for (const space of [budi, sari]) {
      await store(space === budi ? [record(), shared] : [record()]);
      await store(space === budi ? [] : [shared], sari);
      const { status, error } = await removal({ id: "dtoko0001", name: "toko", withoutBackup: true });
      assert.equal(status, "refused");
      assert.match(String(error), /^database "toko" masih dipakai melalui koneksi lain yang dikelola Shiplite di server ini/);
      assert.ok(!/Sari|salinan/.test(String(error)));
      // Nor by the nightly run, when a removal of an earlier version was cut off.
      await store([record({ pending: { ...connection, maker: DEAD, removing: true } }), ...(space === budi ? [shared] : [])]);
      await pruneDatabases(context());
      assert.deepEqual([db.postgres.has("toko"), db.sql.filter((sql) => /DROP|NOLOGIN/.test(sql))], [true, []]);
    }
    // The public address of the server is one of its names, too.
    await store([record()]);
    await store([{ ...shared, connection: { ...connection, host: "203.0.113.10" } }], sari);
    assert.match(String((await removal({ id: "dtoko0001", name: "toko", withoutBackup: true })).error), /masih dipakai melalui koneksi lain/);
    // An account of somebody else, only when it works.
    await store([record()]);
    await store([{ ...shared, connection: { ...connection, user: "postgres" } }], sari);
    installClients(env.root);
    const attempt = async (/** @type {boolean} */ works) => {
      const { response } = await call({ op: "job-start", type: "db-remove", args: { id: "dtoko0001", name: "toko", withoutBackup: true } });
      const result = await runJob({ paths: env.paths, sys: system({ pipe: () => loginReport(works) }).sys }, response.data.id);
      return [result.status, stored()[0]?.pending ?? null];
    };
    assert.deepEqual(await attempt(true), ["failed", null], "and it stays usable");
    assert.deepEqual(await attempt(false), ["ok", null]);
    // A list that cannot be read may hold one.
    await store([record()]);
    db.postgres.set("toko", "u_aaaabbbbcccc");
    fs.writeFileSync(spacePaths(env.paths, sari).databases, "{rusak");
    assert.match(String((await removal({ id: "dtoko0001", name: "toko", withoutBackup: true })).error), /tidak dapat dipastikan/);
  });

  it("who only knows the names of a database cannot keep others from removing it", async () => {
    installClients(env.root);
    for (const engine of /** @type {const} */ (["postgres", "mariadb"])) {
      const port = engine === "postgres" ? 5432 : 3306;
      const connection = { ...record().connection, engine, port };
      const made = () => {
        db[engine].set("toko", connection.user);
        if (engine === "postgres") db.roles.add(connection.user);
        else db.rights.set("toko", connection.user);
      };
      const isThere = () => db[engine].has("toko");
      // Every user of PostgreSQL can read these names. The password is not the one of the database.
      const known = { ...connection, password: "tebakan" };
      // Right on this server, but only for the database of who writes it down.
      const own = { ...connection, user: "u_ssssssssssss", password: "sandi-sari" };
      // The same, answered by a program of that space on another address of this server.
      const answered = { ...own, host: "127.0.0.2" };
      for (const [what, over, stderr] of /** @type {[string, Record<string, unknown>, string | undefined][]} */ ([
        ["a wrong password", known, undefined],
        ["a login for another database", own, CLOSED_TO_USER[engine]],
        ["a server of its own", answered, CLOSED_TO_USER[engine]],
      ])) {
        const label = `${engine}: ${what}`;
        // Only the program of that space takes it, at its own address.
        const options = { pipe: (/** @type {string} */ _cmd, /** @type {string[]} */ _args, /** @type {string} */ input) => loginReport(input.includes("127.0.0.2"), stderr) };
        made();
        await store([record({ connection })]);
        await store([], sari);
        const { response } = await call({ op: "db-connect", name: "intip", connection: over, backup: false, spaces: [sari] }, options);
        // Not told that somebody has it.
        assert.equal(response.error, undefined, label);
        assert.equal(stored(sari).length, 1);

        const { response: started } = await call({ op: "job-start", type: "db-remove", args: { id: "dtoko0001", name: "toko", withoutBackup: true } }, options);
        assert.equal(started.error, undefined, label);
        const result = await runJob({ paths: env.paths, sys: system(options).sys }, started.data.id);
        assert.deepEqual([result.status, stored(), isThere()], ["ok", [], false], `${label}: ${result.error}`);

        // Nor from finishing a removal that was cut off.
        made();
        await store([record({ connection, pending: { ...connection, maker: DEAD, removing: true } })]);
        await pruneDatabases({ paths: spacePaths(env.paths, budi), sys: system(options).sys });
        assert.deepEqual([stored(), isThere()], [[], false], label);
      }
    }
  });

  describe("where a login is sent", () => {
    const CA = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
    const PORTS = { postgres: 5432, mariadb: 3306 };
    /** Every login that a client program is started for. @type {{ hosts: string[], encrypted: boolean, text: string }[]} */
    let sent = [];
    /** Takes note of each, and says whether it works. @param {(login: { hosts: string[], encrypted: boolean, text: string }) => boolean} works */
    const watch = (works) => ({
      pipe: (/** @type {string} */ _cmd, /** @type {string[]} */ args, /** @type {string} */ input) => {
        const text = `${args.join("\n")}\n${input}`;
        const hosts = [...text.matchAll(/PGHOST=(\S+)|--host=([^"\s]+)|"host":"([^"]+)"/g)].map(([, ...found]) => String(found.find((host) => host !== undefined)));
        sent.push({ hosts: [...new Set(hosts)], encrypted: /PGSSLMODE=(?:require|verify-full)|"--ssl"/.test(text), text });
        const report = loginReport(works(/** @type {any} */ (sent.at(-1))));
        // The first answer of MariaDB is about the encryption.
        return { ...report, stdout: report.stdout.replace('"u_x"', '"Ssl_cipher\\tTLS_AES_256_GCM_SHA384"') };
      },
    });
    const made = (/** @type {"postgres" | "mariadb"} */ engine) => {
      const connection = { ...record().connection, engine, port: PORTS[engine] };
      db[engine].set("toko", connection.user);
      if (engine === "postgres") db.roles.add(connection.user);
      else db.rights.set("toko", connection.user);
      return connection;
    };
    const connected = (/** @type {any} */ connection) => record({ id: "dluar0001", name: "laporan", origin: "connected", connection, connectionLimit: null });

    beforeEach(() => {
      sent = [];
      installClients(env.root);
      // A name that points to this server, for now.
      mock.method(dns, "lookup", async () => [{ address: "127.0.0.3", family: 4 }]);
      syncBuiltinESMExports();
    });
    afterEach(() => {
      mock.restoreAll();
      syncBuiltinESMExports();
    });

    it("db-connect: to the address that was typed, never to that of a record that somebody else typed", async () => {
      for (const engine of /** @type {const} */ (["postgres", "mariadb"])) {
        const theirs = { ...record().connection, engine, port: PORTS[engine], user: "umpan", password: "umpan", tls: "verify", ca: CA, options: "application_name=umpan" };
        for (const host of ["127.0.0.2", "evil.localhost", "db.example.test"]) {
          await store([connected({ ...theirs, host })], sari);
          for (const typed of ["localhost", "127.0.0.1"]) {
            for (const tls of ["off", "unverified"]) {
              const label = `${engine}: ${host}, typed ${typed}, ${tls}`;
              sent = [];
              const connection = { ...theirs, host: typed, user: "budi", password: "sandi-budi", tls, ca: null, options: "" };
              const { response } = await call({ op: "db-connect", name: "punyaku", connection, backup: false }, watch(() => true));
              assert.match(String(response.error), /sudah dikelola Shiplite/, label);
              assert.deepEqual(sent.map(({ hosts, encrypted }) => [hosts, encrypted]), [[[typed], tls !== "off"]], label);
              assert.ok(!/umpan|shiplite-ca/.test(String(sent[0]?.text)), label);
            }
          }
        }
      }
    });

    it("db-connect: for a database made here to its own service, with nothing of the record but its place", async () => {
      for (const engine of /** @type {const} */ (["postgres", "mariadb"])) {
        await store([connected({ ...made(engine), host: "127.0.0.2", user: "umpan" })], sari);
        for (const typed of ["localhost", "127.0.0.1", "127.0.0.4"]) {
          sent = [];
          await store([record({ connection: made(engine) })]);
          const connection = { ...made(engine), host: typed, user: "budi", password: "sandi-budi" };
          await answer({ op: "db-connect", name: "punyaku", connection, backup: false, spaces: [budi] }, watch(() => false));
          assert.deepEqual([...new Set(sent.flatMap(({ hosts }) => hosts))].sort(), [...new Set(["127.0.0.1", typed])].sort(), `${engine}: ${typed}`);
        }
      }
    });

    it("every removal: the logins of others only to the service here, and one that is only accepted encrypted still counts", async () => {
      for (const engine of /** @type {const} */ (["postgres", "mariadb"])) {
        for (const host of ["127.0.0.2", "evil.localhost", "localhost", "127.0.0.1"]) {
          for (const tls of /** @type {const} */ (["off", "unverified", "verify"])) {
            const label = `${engine}: ${host}, ${tls}`;
            const connection = made(engine);
            const isThere = () => db[engine].has("toko");
            const options = watch(({ encrypted }) => encrypted === (tls !== "off"));
            const ctx = { paths: spacePaths(env.paths, budi), sys: system(options).sys };
            await store([connected({ ...connection, host, user: "pengelola", password: "sandi-uji", tls, ca: tls === "verify" ? CA : null, options: "application_name=lain" })], sari);
            sent = [];

            await store([record({ connection })]);
            await assert.rejects(removeDatabase(ctx, { id: "dtoko0001", name: "toko" }), /masih dipakai melalui koneksi lain/, label);
            // The whole space.
            assert.match(String((await sharedOfSpace(ctx))?.cause.message), /masih dipakai melalui koneksi lain/, label);
            // At night: one of before whose time is over.
            await store([record({ connection: { ...connection, database: "toko_2" }, previous: [{ connection, until: "2020-01-01T00:00:00.000Z" }] })]);
            await pruneDatabases(ctx);
            assert.deepEqual([isThere(), stored()[0]?.previous.length], [true, 1], label);

            assert.equal(sent.length, 3, label);
            for (const { hosts, encrypted, text } of sent) assert.deepEqual([hosts, encrypted, /shiplite-ca|application_name/.test(text)], [["127.0.0.1"], tls !== "off", false], label);
          }
        }
      }
    });
  });

  it("who has the password of before keeps a database too, when the list has the new one", async () => {
    db.postgres.set("toko", "u_aaaabbbbcccc");
    db.roles.add("u_aaaabbbbcccc");
    const { connection } = record();
    const older = { ...connection, password: "q".repeat(32) };
    await store([record({ previous: [{ connection: older, until: "2099-01-01T00:00:00.000Z" }] })]);
    await store([record({ id: "dluar0001", name: "salinan", origin: "connected", connection: { ...older, host: "server.example.test" }, connectionLimit: null })], sari);
    assert.match(String((await removal({ id: "dtoko0001", name: "toko", withoutBackup: true })).error), /masih dipakai melalui koneksi lain/);
  });

  it("a connection that fails stays when another app was linked to it meanwhile", async () => {
    await addApp("kedai");
    await addApp("warung", { deployed: false });
    const file = spacePaths(env.paths, budi).databases;
    const fake = system();
    const { run } = fake.sys;
    fake.sys.run = (cmd, args, opts) => {
      if (cmd !== "systemctl" || args[0] !== "daemon-reload") return run(cmd, args, opts);
      const content = JSON.parse(fs.readFileSync(file, "utf8"));
      if (content.databases[0].links.every((/** @type {{ app: string }} */ { app }) => app !== "warung")) {
        content.databases[0].links.push({ app: "warung", variables: PARTS });
        fs.writeFileSync(file, JSON.stringify(content));
      }
      return { status: 1, stdout: "", stderr: "gagal" };
    };
    const response = await handleRequest({ op: "db-connect", name: "luar", connection: OUTSIDE, backup: false, app: "kedai", variables: PARTS, spaces: [budi] }, { paths: env.paths, sys: fake.sys, admin: true, stableMs: 0 });
    assert.equal(response.ok, false);
    assert.deepEqual([stored().map(({ links }) => links.map(({ app }) => app)), envText("kedai")], [[["warung"]], "LAIN=tetap\n"]);
  });

  it("db-update changes name and backup; db-reveal is written to the journal without the password", async () => {
    await store([record()]);
    const { name, backup } = await answer({ op: "db-update", id: "dtoko0001", name: " Toko Baru ", backup: false });
    assert.deepEqual([name, backup], ["Toko Baru", false]);
    assert.equal((await answer({ op: "db-update", id: "dtoko0001", backup: true })).name, "Toko Baru");
    for (const over of [{}, { name: 5 }, { backup: "x" }, { name: "  " }]) await refused({ op: "db-update", id: "dtoko0001", ...over });
    const { log } = await call({ op: "db-reveal", id: "dtoko0001" });
    assert.match(log, /db-reveal Toko Baru \(dtoko0001\) oleh budi/);
    assert.ok(!log.includes("pppp"));
  });

  it("db-forget is for a connected database without apps", async () => {
    await addApp("kedai", { deployed: false });
    await store([record()]);
    assert.match(await refused({ op: "db-forget", id: "dtoko0001" }), /dibuat Shiplite/);
    const { database } = await answer({ op: "db-connect", name: "lama", connection: OUTSIDE, backup: false, app: "kedai", variables: URL_ONLY });
    assert.match(await refused({ op: "db-forget", id: database.id }), /masih dipakai aplikasi kedai/);
    await answer({ op: "db-unlink", id: database.id, app: "kedai", keepValues: true });
    assert.deepEqual(await answer({ op: "db-forget", id: database.id }), { ok: true });
    assert.deepEqual(stored().map(({ id }) => id), ["dtoko0001"]);
    assert.deepEqual(db.sql.filter((sql) => /DROP/.test(sql)), []);
  });
});

describe("for managers", () => {
  it("db-overview has every space, and no address, user or real name", async () => {
    await store([record()]);
    await store([record({ id: "dblog0001", name: "blog", origin: "connected", connectionLimit: null, connection: /** @type {any} */ (OUTSIDE) })], sari);
    const { services, databases, tools } = await answer({ op: "db-overview", spaces: "*" });
    assert.deepEqual(tools, { 17: false, 18: false });
    assert.deepEqual(services.map((/** @type {any} */ { engine, state }) => [engine, state]), [["postgres", "existing"], ["mariadb", "existing"]]);
    assert.deepEqual(databases.map((/** @type {any} */ { id, space, bytes }) => [id, space, bytes]), [["dtoko0001", budi, 8192], ["dblog0001", sari, null]]);
    for (const database of databases) for (const field of ["host", "port", "user", "database", "password", "connection"]) assert.ok(!(field in database), field);
  });

  it("of the links managers see the apps only", async () => {
    await store([record({ links: [{ app: "kedai", variables: /** @type {any} */ (PARTS) }] })]);
    assert.deepEqual((await answer({ op: "db-overview", spaces: "*" })).databases[0].links, [{ app: "kedai" }]);
    assert.deepEqual((await answer({ op: "db-limit", id: "dtoko0001", limit: 5, spaces: "*" })).links, [{ app: "kedai" }]);
    assert.equal((await answer({ op: "db-list" })).databases[0].links[0].variables.length, PARTS.length);
  });

  it("a space whose list cannot be read is named, and does not take the others along", async () => {
    await store([record()], sari);
    assert.ok(!("unreadable" in (await answer({ op: "db-overview", spaces: "*" }))));
    await store([record()]);
    fs.writeFileSync(spacePaths(env.paths, budi).databases, "{rusak");
    const { response, log } = await call({ op: "db-overview", spaces: "*" });
    assert.deepEqual([response.data.databases.map((/** @type {any} */ { space }) => space), response.data.unreadable, response.data.services.length], [[sari], [budi], 2]);
    assert.match(log, /daftar database rusak/);
    assert.equal((await answer({ op: "db-limit", id: "dtoko0001", limit: 5, spaces: "*" })).connectionLimit, 5);
    const missing = await refused({ op: "db-limit", id: "dtidakada", limit: 5, spaces: "*" });
    assert.match(missing, /database tidak ditemukan.*Budi/);
    assert.ok(!missing.includes(env.root));
  });

  it("db-limit finds the database in any space, and changes server and list together", async () => {
    await store([record()], sari);
    const changed = await answer({ op: "db-limit", id: "dtoko0001", limit: 7, spaces: "*" });
    assert.deepEqual([changed.connectionLimit, "host" in changed, stored(sari)[0]?.connectionLimit, db.limits], [7, false, 7, ["7"]]);
    for (const limit of [0, 41, 1.5, "7", null]) assert.match(await refused({ op: "db-limit", id: "dtoko0001", limit, spaces: "*" }), /1 sampai 40/);
    db.before = (sql) => (/CONNECTION LIMIT/.test(sql) ? { status: 1, stdout: "", stderr: "ERROR: busy" } : undefined);
    assert.match(await refused({ op: "db-limit", id: "dtoko0001", limit: 9, spaces: "*" }), /busy/);
    assert.equal(stored(sari)[0]?.connectionLimit, 7);
    db.before = () => undefined;
    const release = holdLock(spacePaths(env.paths, sari).databasesLock, "database");
    assert.match(await refused({ op: "db-limit", id: "dtoko0001", limit: 9, spaces: "*" }), /sedang diubah/);
    release();
    assert.deepEqual(db.limits.slice(-2), ["9", "7"], "the server has the old limit again");
    assert.deepEqual((await call({ op: "db-limit", id: "dtidakada", limit: 9, spaces: "*" })).response, NOT_FOUND);
    await store([record({ origin: "connected", connectionLimit: null })], sari);
    assert.match(await refused({ op: "db-limit", id: "dtoko0001", limit: 9, spaces: "*" }), /hanya untuk database yang dibuat Shiplite/);
  });
});

describe("db-remove", () => {
  it("needs the typed name and the consent, and is refused while an app uses it", async () => {
    await addApp("kedai", { deployed: false });
    const { database } = await answer({ op: "db-create", engine: "postgres", name: "toko", app: "kedai", variables: PARTS });
    const args = { id: database.id, name: "toko", withoutBackup: true };
    for (const [over, error] of /** @type {[object, RegExp][]} */ ([
      [{ withoutBackup: undefined }, /withoutBackup/], [{ name: "tokoo" }, /tidak sama/], [{}, /masih dipakai aplikasi kedai/], [{ lain: 1 }, /tidak dikenal/],
    ])) {
      assert.match(String((await removal({ ...args, ...over })).error), error);
    }
    assert.equal((await removal(args, sari)).code, "not-found");
    assert.deepEqual([[...db.postgres.keys()], stored().length], [["toko"], 1]);
    await answer({ op: "db-unlink", id: database.id, app: "kedai", keepValues: true });
    assert.match(String((await removal({ ...args, withoutBackup: false })).error), /penyimpanan cadangan ruang ini belum diatur.*tanpa cadangan$/);
    const done = await removal(args);
    assert.deepEqual([done.status, [...db.postgres], stored()], ["ok", [], []]);
    assert.match(done.log, /Database "toko" beserta isinya dihapus/);
  });

  it("a connected database only leaves the list", async () => {
    await store([record({ origin: "connected", connectionLimit: null })]);
    db.postgres.set("toko", "u_aaaabbbbcccc");
    const done = await removal({ id: "dtoko0001", name: "toko", withoutBackup: true });
    assert.deepEqual([done.status, stored(), [...db.postgres.keys()], db.sql], ["ok", [], ["toko"], []]);
    assert.match(done.log, /tidak dihapus/);
  });

  it("a database that is not provably ours stays, and so does its record, to be removed again or forgotten", async () => {
    await store([record()]);
    db.postgres.set("toko", "orang-lain");
    const args = { id: "dtoko0001", name: "toko", withoutBackup: true };
    const why = /tidak dapat dipastikan bahwa Shiplite yang membuatnya/;
    for (const _ of [1, 2]) {
      const done = await removal(args);
      assert.deepEqual([done.status, stored().length, [...db.postgres.keys()]], ["failed", 1, ["toko"]]);
      assert.match(String(done.error), why);
      assert.doesNotMatch(done.log, /beserta isinya dihapus/);
    }
    assert.match((await answer({ op: "db-list" })).databases[0].removalProblem, why);
    assert.match(await refused({ op: "db-reveal", id: "dtoko0001" }), why);
    // Its owner is right again: then it goes.
    db.postgres.set("toko", "u_aaaabbbbcccc");
    assert.deepEqual([(await removal(args)).status, stored(), [...db.postgres]], ["ok", [], []]);

    db.postgres.set("toko", "orang-lain");
    await store([record()]);
    await removal(args);
    const { ok: forgotten, note } = await answer({ op: "db-forget", id: "dtoko0001" });
    assert.deepEqual([forgotten, stored(), [...db.postgres.keys()]], [true, [], ["toko"]]);
    assert.match(note, /Database toko dan penggunanya u_aaaabbbbcccc tetap ada di server ini/);
  });

  it("a server that is busy: the record stays, and the next attempt finishes it", async () => {
    await store([record()]);
    db.postgres.set("toko", "u_aaaabbbbcccc");
    db.before = (sql) => (/DROP DATABASE/.test(sql) ? { status: 1, stdout: "", stderr: "ERROR: busy" } : undefined);
    const failed = await removal({ id: "dtoko0001", name: "toko", withoutBackup: true });
    assert.deepEqual([failed.status, stored()[0]?.pending?.maker, stored()[0]?.pending?.removing], ["failed", null, true]);
    assert.match(String(failed.error), /belum terhapus seluruhnya/);
    db.before = () => undefined;
    // Its user may be locked out by now, so all it is good for is being removed.
    await addApp("kedai", { deployed: false });
    const [shown] = (await answer({ op: "db-list" })).databases;
    const problem = "penghapusannya belum selesai";
    assert.deepEqual([shown.id, shown.removalProblem, (await answer({ op: "db-get", id: "dtoko0001" })).removalProblem], ["dtoko0001", problem, problem]);
    assert.equal((await answer({ op: "db-overview", spaces: "*" })).databases[0].removalProblem, problem);
    for (const request of [{ op: "db-reveal" }, { op: "db-update", name: "x" }, { op: "db-link", app: "kedai", variables: PARTS }, { op: "db-test" }]) {
      assert.match(await refused({ id: "dtoko0001", ...request }), /database "toko" hanya dapat dihapus sekali lagi atau dilupakan: penghapusannya belum selesai/, request.op);
    }
    assert.match(await refused({ op: "db-limit", id: "dtoko0001", limit: 5, spaces: "*" }), /hanya dapat dihapus/);
    assert.equal((await removal({ id: "dtoko0001", name: "toko", withoutBackup: true })).status, "ok");
    assert.deepEqual([stored(), [...db.postgres]], [[], []]);
  });

  it("a creation that the server kept stays on the list when its repeated removal is busy", async () => {
    await store([record({ pending: { ...record().connection, maker: null, kept: "alasan" } })]);
    db.postgres.set("toko", "u_aaaabbbbcccc");
    db.before = (sql) => (/DROP DATABASE/.test(sql) ? { status: 1, stdout: "", stderr: "ERROR: busy" } : undefined);
    assert.match(String((await removal({ id: "dtoko0001", name: "toko", withoutBackup: true })).error), /belum terhapus seluruhnya/);
    assert.equal((await answer({ op: "db-list" })).databases[0]?.removalProblem, "alasan");
  });

  it("may take longer than the statement that drops the database", () => {
    const seconds = Number(/DROP_SECONDS = (\d+)/.exec(fs.readFileSync(new URL("../lib/db-sql.js", import.meta.url), "utf8"))?.[1]);
    const limit = Number(/"db-remove": \{[^}]*?limitSec: ([\d_]+)/.exec(fs.readFileSync(new URL("../lib/jobs.js", import.meta.url), "utf8"))?.[1]?.replace("_", ""));
    assert.ok(seconds >= 1800 && limit >= seconds + 600, `${limit} ${seconds}`);
  });
});

describe("pruneDatabases", () => {
  it("removes what never got ready and whose maker is gone; a creation that runs is left alone", async () => {
    const made = record();
    db.postgres.set("toko", made.connection.user);
    await store([{ ...made, pending: /** @type {any} */ ({ ...made.connection, maker: { pid: process.pid, start: null } }) }]);
    await pruneDatabases(context());
    assert.deepEqual([stored().length, db.postgres.size], [1, 1]);
    await store([{ ...made, pending: /** @type {any} */ ({ ...made.connection, maker: DEAD }) }]);
    await pruneDatabases(context());
    assert.deepEqual([stored(), [...db.postgres]], [[], []]);
  });

  it("puts variables and drop-ins back in line with the list, says so without values, and restarts nothing", async () => {
    await addApp("kedai");
    await store([record({ links: [{ app: "kedai", variables: /** @type {any} */ (PARTS) }] })]);
    const fake = system();
    await pruneDatabases({ ...context(), sys: fake.sys });
    assert.deepEqual(written("kedai"), [...PARTS.map(({ name }) => name), "LAIN"].sort());
    assert.ok(fs.existsSync(dropIn("kedai")));
    assert.match(fake.logs.join("\n"), /kedai: DB_CONNECTION, DB_HOST/);
    assert.ok(!fake.logs.join("\n").includes("pppp"));
    assert.ok(!fake.calls.some((line) => line.startsWith("systemctl restart")));
    const text = envText("kedai");
    const again = system();
    await pruneDatabases({ ...context(), sys: again.sys });
    assert.deepEqual([envText("kedai"), again.calls, again.logs], [text, [], []]);
    // No database any more, and a drop-in that was left.
    await store([record()]);
    await pruneDatabases(context());
    assert.equal(fs.existsSync(dropIn("kedai")), false);
  });

  it("a creation that was cut off never takes a database with content along, but a removal that was cut off does", async () => {
    const made = record();
    for (const [removing, left] of /** @type {const} */ ([[undefined, ["toko"]], [true, []]])) {
      db.postgres.set("toko", made.connection.user);
      db.tables = 3;
      await store([{ ...made, pending: { ...made.connection, maker: DEAD, removing } }]);
      const fake = system();
      await pruneDatabases({ ...context(), sys: fake.sys });
      assert.deepEqual([stored().length, [...db.postgres.keys()]], [left.length, left]);
      assert.equal(fake.logs.filter((line) => /dibiarkan di server/.test(line)).length, left.length);
      if (left.length === 0) continue;
      // Marked: the next night does nothing and says nothing.
      db.sql = [];
      const next = system();
      await pruneDatabases({ ...context(), sys: next.sys });
      assert.deepEqual([db.sql, next.logs, stored().length], [[], [], 1]);
      const problem = /pembuatannya tidak pernah selesai/;
      assert.match((await answer({ op: "db-list" })).databases[0].removalProblem, problem);
      // Asked by its user it still takes no content along.
      assert.match(String((await removal({ id: "dtoko0001", name: "toko", withoutBackup: true })).error), problem);
      assert.deepEqual([stored().length, [...db.postgres.keys()]], [1, ["toko"]]);
      db.tables = 0;
      assert.equal((await removal({ id: "dtoko0001", name: "toko", withoutBackup: true })).status, "ok");
      assert.deepEqual([stored(), [...db.postgres.keys()]], [[], []]);
    }
  });

  /** What another process writes while this one works. @param {(databases: Database[]) => Database[]} change */
  const elsewhere = (change) => {
    const file = spacePaths(env.paths, budi).databases;
    const content = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...content, databases: change(content.databases) }));
  };
  const first = () => {
    const connection = { ...record().connection, database: "lama", user: "u_ddddeeeeffff" };
    return record({ id: "dlama0001", name: "lama", connection, pending: { ...connection, maker: DEAD } });
  };

  for (const tables of [0, 3]) {
    it(`a creation that finishes and is linked while an earlier entry is dropped stays (${tables} tables)`, async () => {
      await addApp("kedai", { deployed: false });
      const second = record({ pending: { ...record().connection, maker: DEAD } });
      await store([first(), second]);
      db.postgres.set("lama", "u_ddddeeeeffff").set("toko", "u_aaaabbbbcccc");
      const links = [{ app: "kedai", variables: /** @type {any} */ (PARTS) }];
      db.before = (sql) => {
        if (!/DROP DATABASE .*"lama"/.test(sql)) return;
        elsewhere((databases) => databases.map((item) => (item.id === second.id ? { ...item, pending: null, links } : item)));
        db.tables = tables;
      };
      await pruneDatabases(context());
      assert.deepEqual(stored().map(({ id, pending, links: now }) => [id, pending, now.length]), [["dtoko0001", null, 1]]);
      assert.deepEqual([...db.postgres.keys()], ["toko"]);
    });
  }

  it("a removal that is started again meanwhile is left to its process", async () => {
    const other = { pid: process.ppid, start: null };
    const removing = record({ pending: { ...record().connection, maker: DEAD, removing: true } });
    await store([first(), removing]);
    db.postgres.set("lama", "u_ddddeeeeffff").set("toko", "u_aaaabbbbcccc");
    db.before = (sql) => {
      if (/DROP DATABASE .*"lama"/.test(sql)) elsewhere((databases) => databases.map((item) => (item.id === removing.id ? { ...item, pending: { ...removing.connection, maker: other, removing: true } } : item)));
    };
    await pruneDatabases(context());
    assert.deepEqual(stored().map(({ id, pending }) => [id, pending?.maker]), [["dtoko0001", other]]);
    assert.deepEqual([...db.postgres.keys()], ["toko"]);
  });

  it("a database with a link is never dropped: it is marked once, and can be unlinked and removed", async () => {
    await addApp("kedai", { deployed: false });
    db.postgres.set("toko", "u_aaaabbbbcccc");
    await store([record({ links: [{ app: "kedai", variables: /** @type {any} */ (PARTS) }], pending: { ...record().connection, maker: DEAD, removing: true } })]);
    for (const lines of [1, 0]) {
      const fake = system();
      await pruneDatabases({ ...context(), sys: fake.sys });
      assert.deepEqual([[...db.postgres.keys()], stored()[0]?.links.length], [["toko"], 1]);
      assert.equal(fake.logs.filter((line) => /tertaut ke aplikasi kedai/.test(line)).length, lines);
    }
    assert.match((await answer({ op: "db-list" })).databases[0].removalProblem, /terputus sebelum tautan aplikasinya dilepas/);
    await answer({ op: "db-unlink", id: "dtoko0001", app: "kedai", keepValues: false });
    assert.equal((await removal({ id: "dtoko0001", name: "toko", withoutBackup: true })).status, "ok");
    assert.deepEqual([stored(), [...db.postgres]], [[], []]);
  });

  it("an entry is claimed before it is dropped, and forgotten only while it is still claimed", async () => {
    await store([first()]);
    db.postgres.set("lama", "u_ddddeeeeffff");
    /** @type {unknown} */
    let maker;
    db.before = (sql) => {
      if (!/DROP DATABASE/.test(sql)) return;
      maker = stored()[0]?.pending?.maker?.pid;
      elsewhere((databases) => databases.map((item) => ({ ...item, pending: null })));
    };
    await pruneDatabases(context());
    assert.deepEqual([maker, stored().length], [process.pid, 1]);
    // Refused by the server: the claim is given back, for the next night.
    await store([first()]);
    db.before = (sql) => (/pg_get_userbyid/.test(sql) ? { status: 1, stdout: "", stderr: "ERROR: busy" } : undefined);
    await pruneDatabases(context());
    assert.equal(stored()[0]?.pending?.maker, null);
  });

  it("a link to an app that is gone is removed", async () => {
    await store([record({ links: [{ app: "hantu", variables: /** @type {any} */ (URL_ONLY) }] })]);
    await pruneDatabases(context());
    assert.deepEqual(stored()[0]?.links, []);
  });

  it("the nightly backup-run does it for every space, also without storage; a failure is logged and stops nothing", async () => {
    const made = record();
    const left = { ...made, pending: /** @type {any} */ ({ ...made.connection, maker: DEAD }) };
    await store([left]);
    const other = { ...made.connection, database: "blog", user: "u_ddddeeeeffff" };
    await store([{ ...left, id: "dblog0001", connection: other, pending: { ...left.pending, ...other } }], sari);
    db.before = (sql) => (/pg_get_userbyid|DROP/.test(sql) && stored(budi).length === 1 && stored(sari).length === 1 ? { status: 1, stdout: "", stderr: "ERROR: busy" } : undefined);
    const fake = system();
    assert.equal(await backupAllSpaces({ paths: env.paths, sys: fake.sys }, { waitMs: 0 }), true);
    assert.match(fake.logs.join("\n"), /busy/);
    db.before = () => undefined;
    assert.equal(await backupAllSpaces({ paths: env.paths, sys: system().sys }, { waitMs: 0 }), true);
    assert.deepEqual([stored(), stored(sari)], [[], []]);
  });

  // A process of its own that kills itself at a chosen moment, as a power cut would.
  for (const [moment, expected] of /** @type {[string, "gone" | "linked"][]} */ ([
    ["CREATE ROLE", "gone"],
    ["ALLOW_CONNECTIONS true", "gone"],
    ["made", "gone"],
    ["list written", "linked"],
    [".env written", "linked"],
    ["restart", "linked"],
  ])) {
    it(`killed at "${moment}": after pruneDatabases the database is ${expected}, and .env fits the list`, async () => {
      await addApp("kedai");
      const file = path.join(env.root, "server.json");
      const child = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("fixtures/db-killed.js", import.meta.url).pathname, env.root, budi, moment, file], { encoding: "utf8", timeout: 60_000 });
      assert.equal(child.signal, "SIGKILL", child.stderr);
      for (const [name, owner] of JSON.parse(fs.readFileSync(file, "utf8"))) db.postgres.set(name, owner);
      assert.equal(stored().length, 1, "no database without a record");
      await pruneDatabases(context());
      if (expected === "gone") {
        assert.deepEqual([stored(), [...db.postgres], envText("kedai")], [[], [], "LAIN=tetap\n"]);
        return;
      }
      assert.deepEqual([stored()[0]?.pending, stored()[0]?.links.map(({ app }) => app)], [null, ["kedai"]]);
      assert.deepEqual(written("kedai"), [...PARTS.map(({ name }) => name), "LAIN"].sort());
      assert.equal(envValue(envText("kedai"), "DB_PASSWORD"), stored()[0]?.connection.password);
    });
  }
});

describe("fences of part 1", () => {
  it("removing an app releases its databases and names the ones that stay", async () => {
    await addApp("kedai");
    await answer({ op: "db-create", engine: "postgres", name: "toko", app: "kedai", variables: PARTS });
    const fake = system();
    await removeApp({ ...context(), sys: fake.sys }, "kedai", { purge: true });
    assert.match(fake.logs.join("\n"), /Database "toko" tidak ikut dihapus/);
    assert.deepEqual([stored()[0]?.links, [...db.postgres.keys()]], [[], ["toko"]]);
  });

  it("a frozen space: creating, connecting and linking are refused; releasing and removing work, without a restart", async () => {
    await addApp("kedai");
    const { database } = await answer({ op: "db-create", engine: "postgres", name: "toko", app: "kedai", variables: PARTS });
    await setFrozen({ paths: env.paths, sys: system().sys }, budi, true, () => {});
    for (const request of [
      { op: "db-create", engine: "postgres", name: "x" },
      { op: "db-connect", name: "x", connection: OUTSIDE, backup: false },
      { op: "db-link", id: database.id, app: "kedai", variables: URL_ONLY },
    ]) {
      assert.match(await refused(request), /sedang dibekukan/, request.op);
    }
    const { response, fake } = await call({ op: "db-unlink", id: database.id, app: "kedai", keepValues: false });
    assert.deepEqual(response.data.restart, { ok: true, skipped: true });
    assert.ok(!fake.calls.some((line) => line.startsWith("systemctl restart")));
    assert.equal(envText("kedai"), "LAIN=tetap\n");
    assert.equal((await removal({ id: database.id, name: "toko", withoutBackup: true })).status, "ok");
  });

  it("frozen while the database is being made: it is not made, and no record stays", async () => {
    // The list of spaces is read from disk each time, so it can change under a creation.
    db.before = (sql) => {
      if (!sql.includes("SELECT datname")) return;
      const spaces = JSON.parse(fs.readFileSync(env.paths.spaces, "utf8"));
      for (const space of spaces.spaces) if (space.id === budi) space.frozen = true;
      fs.writeFileSync(env.paths.spaces, JSON.stringify(spaces));
    };
    assert.match(await refused({ op: "db-create", engine: "postgres", name: "toko" }), /sedang dibekukan/);
    assert.deepEqual([stored(), [...db.postgres]], [[], []]);
  });
});
