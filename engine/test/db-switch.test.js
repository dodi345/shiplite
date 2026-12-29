// @ts-check
// Another database or password for a database of the list (lib/db-switch.js), with apps that only answer while they can log
// in with what they were started with (db-fake.js).
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { handleRequest } from "../lib/agent.js";
import { readDatabases, updateDatabases } from "../lib/databases.js";
import { forget, get, limit, link, list, overview, pruneDatabases, removeDatabase, restoreVariables, unlink } from "../lib/db-admin.js";
import { createDatabase } from "../lib/db-sql.js";
import { claimSwitch, KEEP_DAYS, prepareSwitch, releaseSwitch, resetPassword, switchTo, usePrevious } from "../lib/db-switch.js";
import { deploy } from "../lib/deploy.js";
import { envValue } from "../lib/envfile.js";
import { appPaths, createAppAccount } from "../lib/registry.js";
import { createSpace, setFrozen, spacePaths } from "../lib/spaces.js";
import { databaseOf, emptyWorld, fakeServer, installClients, isHealthy, loginReport } from "./db-fake.js";
import { createTestEnv, fakeSystem, holdLock, makeArchive, NODE_FILES, nodeManifest } from "./helpers.js";

/** @typedef {import("../lib/databases.js").Connection} Connection */
/** @typedef {import("../lib/databases.js").Database} Database */
/** @typedef {import("./db-fake.js").World} World */

const ID = "dtoko0001";
const OLD_PASSWORD = "Lama".repeat(8);
const OLD_USER = "u_aaaabbbbcccc";
const PORTS = { arsip: 4301, gudang: 4302, kedai: 4303 };
const VARIABLES = /** @type {import("../lib/databases.js").Variable[]} */ ([
  { name: "DB_HOST", part: "host" },
  { name: "DB_DATABASE", part: "database" },
  { name: "DB_USERNAME", part: "user" },
  { name: "DB_PASSWORD", part: "password" },
]);
/** @type {Connection} */
const OLD = { engine: "postgres", host: "127.0.0.1", port: 5432, database: "toko", user: OLD_USER, password: OLD_PASSWORD, tls: "off", ca: null, options: "" };
/** @type {Connection} */
const OUTSIDE = { ...OLD, host: "db.example.test", database: "luar", user: "pemilik", password: "s@ndi" };
/** The start of a process that is gone. */
const DEAD = { pid: 999_999_999, start: 1 };
/** Another process that runs. */
const OTHER = { pid: process.ppid, start: null };

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {World} */
let world;
/** @type {(what: string) => import("../lib/system.js").RunResult | undefined | void} */
let before;
/** @type {string[]} */
let logs;
/** @type {string[]} */
let sqls;
let budi = "";
beforeEach(async () => {
  env = createTestEnv();
  world = emptyWorld();
  before = () => undefined;
  logs = [];
  sqls = [];
  budi = (await createSpace({ paths: env.paths, sys: fakeSystem().sys }, { name: "Budi", limits: null })).id;
});
afterEach(() => {
  mock.restoreAll();
  env.cleanup();
  fs.rmSync(`${env.root}-moments`, { recursive: true, force: true });
});

/** In the space, on the fake server. @param {string} [now] */
function context(now) {
  const { sys } = fakeSystem();
  const { run } = sys;
  const server = fakeServer(env.paths, () => world, { before: (what) => (sqls.push(what), before(what)) });
  sys.run = (cmd, args, opts) => server.run(cmd, args, opts?.input ?? "") ?? run(cmd, args, opts);
  sys.httpStatus = async (url) => {
    const app = Object.entries(PORTS).find(([, port]) => url.includes(`:${port}/`))?.[0] ?? "";
    return isHealthy(world, app) ? 200 : 0;
  };
  sys.log = (line) => logs.push(line);
  if (now !== undefined) sys.now = () => new Date(now);
  return { paths: spacePaths(env.paths, budi), sys, healthTimeoutMs: 5_000, stableMs: 0, workerStableMs: 0 };
}

const stored = () => readDatabases(spacePaths(env.paths, budi));
const only = () => /** @type {Database} */ (stored()[0]);
const envFile = (/** @type {string} */ app) => appPaths(env.paths, app).env;
const envText = (/** @type {string} */ app) => fs.readFileSync(envFile(app), "utf8");
const envDatabase = (/** @type {string} */ app) => envValue(envText(app), "DB_DATABASE");
/** @param {Partial<Database>} [over] @returns {Database} */
const record = (over = {}) => ({
  id: ID, name: "toko", origin: "created", connection: OLD, backup: true, connectionLimit: 15, createdAt: "2026-12-24T00:00:00.000Z", links: [], previous: [], pending: null, ...over,
});
/** @param {Database[]} databases */
const store = (databases) => updateDatabases(context(), () => databases);
/** @param {Partial<Database>} patch */
const patch = (patch) => updateDatabases(context(), (all) => all.map((item) => ({ ...item, ...patch })));
/** @param {string} pattern */
const failOn = (pattern, stderr = "ERROR: busy") => (/** @type {string} */ what) => (what.includes(pattern) ? { status: 1, stdout: "", stderr } : undefined);

/** @param {string} name @param {{ deployed?: boolean, database?: boolean }} [opts] */
async function addApp(name, { deployed = true, database = true } = {}) {
  createAppAccount({ paths: env.paths, sys: context().sys }, name, { space: budi });
  const values = `DB_HOST=127.0.0.1\nDB_DATABASE=toko\nDB_USERNAME=${OLD_USER}\nDB_PASSWORD=${OLD_PASSWORD}\n`;
  fs.writeFileSync(envFile(name), `# milik ${name}\nLAIN=tetap\n${database ? values : ""}`, { mode: 0o600 });
  if (!deployed) return;
  const archive = makeArchive(env.root, nodeManifest(name, { port: PORTS[/** @type {keyof typeof PORTS} */ (name)] }), NODE_FILES);
  await deploy({ ...context(), paths: env.paths, name, sha: "abcdef1", archive, dns: false });
}

/** The database toko with three tables, used by these apps. @param {string[]} apps @param {Partial<Database>} [over] */
async function shop(apps, over = {}) {
  world.databases.toko = { owner: OLD_USER, tables: 3 };
  world.users[OLD_USER] = { password: OLD_PASSWORD, limit: 15 };
  for (const app of apps) await addApp(app);
  // Linked in another order than that of the locks.
  await store([record({ links: [...apps].reverse().map((app) => ({ app, variables: VARIABLES })), ...over })]);
  logs = [];
  sqls = [];
}

/** What a restore does, with a dump of five tables. @param {ReturnType<typeof context>} [ctx] @param {(ctx: ReturnType<typeof context>) => unknown} [loading] */
async function restore(ctx = context(), loading = () => {}) {
  const { connectionLimit } = await prepareSwitch(ctx, ID);
  try {
    const next = await createDatabase(ctx, "postgres", "toko", connectionLimit ?? 15, (connection) => claimSwitch(ctx, ID, connection, "restore"));
    await claimSwitch(ctx, ID, next, "restore", { made: true });
    /** @type {any} */ (world.databases[next.database]).tables = 5;
    await loading(ctx);
    await switchTo(ctx, ID, next, { keepDays: KEEP_DAYS, actor: "budi", what: `db-restore toko (${ID})` });
  } catch (error) {
    await releaseSwitch(ctx, ID, { drop: true });
    throw error;
  }
}

/** Nothing is left of an attempt. @param {string[]} apps @param {Record<string, string>} texts */
function assertUntouched(apps, texts) {
  assert.deepEqual([only().connection, only().previous, only().switching ?? null], [OLD, [], null]);
  assert.deepEqual([Object.keys(world.databases), Object.keys(world.users)], [["toko"], [OLD_USER]]);
  assert.equal(world.users[OLD_USER]?.password, OLD_PASSWORD);
  for (const app of apps) {
    assert.equal(envText(app), texts[app], app);
    assert.deepEqual([databaseOf(world, app), isHealthy(world, app)], ["toko", true], app);
  }
}
const daysFromNow = (/** @type {string} */ until) => Math.round((Date.parse(until) - context().sys.now().getTime()) / 86_400_000);
const textsOf = (/** @type {string[]} */ apps) => Object.fromEntries(apps.map((app) => [app, envText(app)]));

describe("switchTo", () => {
  it("all apps get the new database, one restart each in the order of the alphabet; the old one is kept for 7 days", async () => {
    await shop(["arsip", "gudang", "kedai"]);
    await restore();
    const { connection, previous, switching, name } = only();
    assert.deepEqual([name, connection.database, switching], ["toko", "toko_2", null]);
    assert.deepEqual(previous.map((old) => old.connection), [OLD]);
    const days = (Date.parse(previous[0]?.until ?? "") - Date.parse("2026-11-24T10:00:00Z")) / 86_400_000;
    assert.ok(days > 6.9 && days < 7.1, `${days}`);
    for (const app of ["arsip", "gudang", "kedai"]) {
      assert.deepEqual([envDatabase(app), databaseOf(world, app), isHealthy(world, app)], ["toko_2", "toko_2", true]);
      assert.match(envText(app), new RegExp(`^# milik ${app}\nLAIN=tetap\n`));
    }
    assert.deepEqual(sqls.filter((what) => what.startsWith("restart")), ["restart arsip", "restart gudang", "restart kedai"]);
    assert.deepEqual(get(context(), ID).previous, [{ database: "toko", server: "127.0.0.1:5432", until: previous[0]?.until }]);
    const said = logs.join("\n");
    assert.match(said, /db-restore toko \(dtoko0001\) dimulai oleh budi/);
    for (const secret of [OLD_PASSWORD, connection.password]) assert.ok(!said.includes(secret));
  });

  it("holds the locks of all apps before the first change, and none while the list is written", async () => {
    await shop(["arsip", "kedai"]);
    /** @type {string[]} */
    const seen = [];
    before = (what) => {
      if (what.startsWith("restart")) seen.push(["arsip", "kedai"].filter((app) => fs.existsSync(appPaths(env.paths, app).lock)).join());
      assert.ok(!fs.existsSync(spacePaths(env.paths, budi).databasesLock), "the list is not locked during SQL or a restart");
    };
    await restore();
    assert.deepEqual(seen, ["arsip,kedai", "arsip,kedai"]);
  });

  it("an app that does not run with it: all go back and are restarted, and the new database is dropped", async () => {
    const apps = ["arsip", "gudang", "kedai"];
    await shop(apps);
    const texts = textsOf(apps);
    world.sick.gudang = ["toko_2"];
    await assert.rejects(restore(), /^DeployError: gudang: .*Nilai lama dikembalikan, gudang sehat lagi\.$/);
    assertUntouched(apps, texts);
    assert.deepEqual(sqls.filter((what) => what.startsWith("restart")), ["restart arsip", "restart gudang", "restart gudang", "restart arsip"]);
  });

  it("nothing is created, or everything goes back, when the space is frozen before or during it", async () => {
    await shop(["kedai"]);
    const texts = textsOf(["kedai"]);
    const freeze = (/** @type {boolean} */ frozen) => setFrozen({ paths: env.paths, sys: context().sys }, budi, frozen, () => {});
    await freeze(true);
    await assert.rejects(restore(), /sedang dibekukan/);
    await assert.rejects(usePrevious(context(), ID, "toko_1"), /sedang dibekukan/);
    await assert.rejects(resetPassword(context(), ID), /sedang dibekukan/);
    await assert.rejects(claimSwitch(context(), ID, OUTSIDE, "restore"), /sedang dibekukan/);
    await freeze(false);
    await assert.rejects(restore(context(), () => freeze(true)), /sedang dibekukan/);
    assertUntouched(["kedai"], texts);
  });

  it("an app that was never deployed gets the variables and no restart", async () => {
    await shop(["arsip"]);
    await addApp("kedai", { deployed: false });
    await patch({ links: ["kedai", "arsip"].map((app) => ({ app, variables: VARIABLES })) });
    await restore();
    assert.deepEqual([envDatabase("kedai"), world.running.kedai], ["toko_2", undefined]);
    assert.deepEqual(sqls.filter((what) => what.startsWith("restart")), ["restart arsip"]);
  });

  it("an app that is linked, and one that is unlinked, while this waits for the locks is noticed", async () => {
    await shop(["gudang", "kedai"]);
    await addApp("arsip", { database: false });
    const paths = appPaths(env.paths, "kedai");
    await restore(context(), (ctx) => {
      const release = holdLock(paths.lock, "env");
      ctx.sys.sleep = async () => {
        ctx.sys.sleep = async () => {};
        release();
        await link(context(), ID, "arsip", VARIABLES);
        await unlink(context(), ID, "kedai", { keepValues: false });
      };
    });
    assert.deepEqual(only().links.map(({ app }) => app).sort(), ["arsip", "gudang"]);
    assert.deepEqual([databaseOf(world, "arsip"), databaseOf(world, "gudang"), envDatabase("kedai")], ["toko_2", "toko_2", undefined]);
  });

  it("linking is possible while a restore fills its database, but not while the apps move", async () => {
    await shop(["kedai"]);
    await addApp("arsip", { database: false });
    /** @type {string[]} */
    const refusals = [];
    const attempt = () => link(context(), ID, "arsip", VARIABLES).catch((error) => refusals.push(error.message));
    const limiting = () => limit({ ...context(), paths: env.paths }, ID, 9).catch((error) => refusals.push(error.message));
    const ctx = context();
    const { httpStatus } = ctx.sys;
    let tried = false;
    ctx.sys.httpStatus = async (url, ms) => {
      if (!tried) {
        tried = true;
        await attempt();
        await limiting();
      }
      return httpStatus(url, ms);
    };
    await restore(ctx);
    assert.equal(refusals.length, 2);
    for (const refusal of refusals) assert.match(refusal, /sedang dipulihkan, diganti/);
    assert.deepEqual([only().links.length, envDatabase("arsip"), only().connectionLimit], [1, undefined, 15]);
    assert.ok(!sqls.some((what) => what.includes("LIMIT 9")));
    await restore(context(), attempt);
    assert.deepEqual([only().links.length, databaseOf(world, "arsip"), only().connection.database], [2, "toko_3", "toko_3"]);
  });

  it("the connection limit goes with the new database, also when it changed during the restore", async () => {
    await shop(["kedai"], { connectionLimit: 20 });
    await restore(context(), () => limit({ ...context(), paths: env.paths }, ID, 25));
    const { connection, connectionLimit } = only();
    assert.deepEqual([connection.database, connectionLimit, world.users[connection.user]?.limit], ["toko_2", 25, 25]);
    // Changed at the last moment, when the new one has the limit from before already.
    let changed = false;
    before = (what) => {
      if (!what.includes("CONNECTION LIMIT 25") || changed) return;
      changed = true;
      const file = spacePaths(env.paths, budi).databases;
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"connectionLimit": 25', '"connectionLimit": 30'));
    };
    await usePrevious(context(), ID, "toko");
    assert.deepEqual([changed, only().connectionLimit, world.users[OLD_USER]?.limit], [true, 30, 30]);
    await usePrevious(context(), ID, "toko_2");
    await limit({ ...context(), paths: env.paths }, ID, 5);
    await usePrevious(context(), ID, "toko");
    assert.equal(world.users[OLD_USER]?.limit, 5);
  });

  it("an old database without any table is dropped at once, unless an app still has its user in .env", async () => {
    await shop(["kedai"]);
    /** @type {any} */ (world.databases.toko).tables = 0;
    await addApp("arsip");
    await restore();
    assert.deepEqual([Object.keys(world.databases), only().previous.length], [["toko", "toko_2"], 1], "arsip kept the values");
    /** @type {any} */ (world.databases.toko_2).tables = 0;
    await restore();
    assert.deepEqual([Object.keys(world.databases), only().previous.map((old) => old.connection.database)], [["toko", "toko_3"], ["toko"]]);
    assert.equal(only().switching, null);
  });

  it("one without tables that still holds a function or an event is kept", async () => {
    await shop(["kedai"]);
    Object.assign(/** @type {any} */ (world.databases.toko), { tables: 0, routines: 1 });
    await restore();
    assert.deepEqual([Object.keys(world.databases), only().previous.map((old) => old.connection.database)], [["toko", "toko_2"], ["toko"]]);
    assert.ok(sqls.some((sql) => sql.includes("pg_proc") && sql.includes("pg_type")));
  });

  it("of a connected database the old connection is remembered and never dropped", async () => {
    await shop(["kedai"]);
    world.databases.luar = { owner: "pemilik", tables: 0 };
    world.users.pemilik = { password: "s@ndi", limit: 1 };
    await patch({ origin: "connected", connectionLimit: null });
    sqls = [];
    const ctx = context();
    await claimSwitch(ctx, ID, OUTSIDE, "restore");
    await switchTo(ctx, ID, OUTSIDE, { keepDays: KEEP_DAYS, what: "x" });
    assert.deepEqual([databaseOf(world, "kedai"), only().previous.map((old) => old.connection)], ["luar", [OLD]]);
    await patch({ previous: only().previous.map((old) => ({ ...old, until: "2026-01-01T00:00:00.000Z" })) });
    await pruneDatabases(context());
    assert.deepEqual([only().previous, sqls.filter((what) => !what.startsWith("restart"))], [[], []]);
    assert.ok(world.databases.toko);
    // A failure: only forgotten.
    await claimSwitch(ctx, ID, OLD, "restore");
    await releaseSwitch(ctx, ID, { drop: true });
    assert.deepEqual([only().switching, Object.keys(world.databases)], [null, ["toko", "luar"]]);
  });

  it("only what this process has claimed, and made", async () => {
    await shop([]);
    const next = { ...OLD, database: "toko_2", user: "u_ddddeeeeffff" };
    const go = () => switchTo(context(), ID, next, { keepDays: 7, what: "x" });
    await assert.rejects(go(), /tidak dipegang proses ini/);
    await claimSwitch(context(), ID, next, "restore");
    await assert.rejects(go(), /belum dicatat sebagai selesai dibuat/);
    await claimSwitch(context(), ID, { ...next, database: "lain" }, "restore", { made: true });
    await assert.rejects(go(), /belum dicatat; tidak ada yang diganti/);
    await assert.rejects(claimSwitch(context(), ID, { ...OLD, user: "lain" }, "restore"), /sudah memakai database itu/);
    await assert.rejects(claimSwitch(context(), ID, { ...next, engine: "mariadb" }, "restore"), /jenis database/);
  });
});

describe("while a process works on it", () => {
  it("a second restore, switch, password, removal or forgetting is refused; using it goes on", async () => {
    const switching = { ...OLD, database: "toko_2", user: "u_ddddeeeeffff", maker: OTHER, kind: /** @type {const} */ ("restore"), made: true };
    await shop([], { switching, previous: [{ connection: { ...OLD, database: "toko_0" }, until: "2099-01-01T00:00:00.000Z" }] });
    const work = [
      () => prepareSwitch(context(), ID),
      () => claimSwitch(context(), ID, { ...OLD, database: "toko_9" }, "restore"),
      () => usePrevious(context(), ID, "toko_0"),
      () => resetPassword(context(), ID),
      () => removeDatabase(context(), { id: ID, name: "toko" }),
    ];
    for (const attempt of work) await assert.rejects(attempt(), /sedang dipulihkan, diganti, atau diberi kata sandi baru/);
    await patch({ origin: "connected" });
    await assert.rejects(forget(context(), ID), /sedang dipulihkan/);
    await pruneDatabases(context());
    assert.deepEqual([only().switching, sqls], [switching, []]);
    assert.equal(list(context()).length, 1);
  });

  it("releaseSwitch leaves alone what another process claimed", async () => {
    const switching = { ...OLD, database: "toko_2", maker: OTHER, kind: /** @type {const} */ ("restore") };
    await shop([], { switching });
    await releaseSwitch(context(), ID, { drop: true });
    assert.deepEqual([only().switching, sqls], [switching, []]);
  });
});

describe("usePrevious", () => {
  it("swaps: the one in use becomes a previous one for 7 days", async () => {
    await shop(["arsip", "kedai"]);
    await restore();
    const second = only().connection;
    await usePrevious(context(), ID, "toko", { actor: "budi" });
    const { connection, previous, switching } = only();
    assert.deepEqual([connection, previous.map((old) => old.connection), switching], [OLD, [second], null]);
    assert.deepEqual([databaseOf(world, "arsip"), databaseOf(world, "kedai")], ["toko", "toko"]);
    assert.deepEqual(Object.keys(world.databases), ["toko", "toko_2"]);
  });

  it("an app that does not run with it: back, and neither database is dropped", async () => {
    await shop(["kedai"]);
    await restore();
    const now = only();
    world.sick.kedai = ["toko"];
    await assert.rejects(usePrevious(context(), ID, "toko"), /sehat lagi/);
    assert.deepEqual(only(), now);
    assert.deepEqual([Object.keys(world.databases), databaseOf(world, "kedai")], [["toko", "toko_2"], "toko_2"]);
  });

  it("of two with one name, on different servers, the one that is meant", async () => {
    await shop(["kedai"], { origin: "connected", connectionLimit: null });
    const [older, newer] = ["2098-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z"];
    const there = { ...OLD, host: "db.example.test", database: "luar" };
    const previous = [{ connection: there, until: older }, { connection: { ...there, host: "2001:db8::1", port: 5433 }, until: newer }];
    await patch({ previous });
    world.databases.luar = { owner: OLD_USER, tables: 1 };
    assert.deepEqual(get(context(), ID).previous, [{ database: "luar", server: "[2001:db8::1]:5433", until: newer }, { database: "luar", server: "db.example.test:5432", until: older }]);
    await assert.rejects(usePrevious(context(), ID, "luar"), /^DeployError: ada beberapa database sebelumnya bernama "luar": db\.example\.test:5432 \(disimpan sampai 2098-01-01T00:00:00\.000Z\), \[2001:db8::1\]:5433 \(.*\); pilih salah satunya$/);
    for (const until of ["2097-01-01T00:00:00.000Z", "2098-01-01"]) await assert.rejects(usePrevious(context(), ID, "luar", { until }), /tidak memiliki database sebelumnya dengan nama dan masa simpan itu/);
    await assert.rejects(usePrevious(context(), ID, "lain", { until: older }), /tidak memiliki database sebelumnya/);
    assert.deepEqual([only().connection, only().previous, only().switching ?? null], [OLD, previous, null]);
    await usePrevious(context(), ID, "luar", { until: older });
    assert.deepEqual([only().connection, only().previous.map(({ connection }) => connection.host)], [there, ["2001:db8::1", "127.0.0.1"]]);
    // One that is over does not make a name ambiguous, and cannot be named either.
    await patch({ connection: OLD, previous: [{ connection: there, until: "2026-01-01T00:00:00.000Z" }, ...previous.slice(1)] });
    await assert.rejects(usePrevious(context(), ID, "luar", { until: "2026-01-01T00:00:00.000Z" }), /tidak memiliki database sebelumnya/);
    await usePrevious(context(), ID, "luar");
    assert.equal(only().connection.host, "2001:db8::1");
  });

  it("not one that is unknown or whose time is over", async () => {
    await shop([], { previous: [{ connection: { ...OLD, database: "toko_0" }, until: "2026-01-01T00:00:00.000Z" }] });
    for (const name of ["toko", "toko_0", "lain"]) await assert.rejects(usePrevious(context(), ID, name), /tidak memiliki database sebelumnya/);
    assert.deepEqual(get(context(), ID).previous, []);
  });
});

describe("resetPassword", () => {
  it("new on the server, in the list and in all apps; never in a log", async () => {
    await shop(["arsip", "kedai"]);
    await resetPassword(context(), ID, { actor: "budi" });
    const { connection, previous, switching } = only();
    assert.notEqual(connection.password, OLD_PASSWORD);
    assert.deepEqual([{ ...connection, password: OLD_PASSWORD }, previous, switching], [OLD, [], null]);
    assert.equal(world.users[OLD_USER]?.password, connection.password);
    for (const app of ["arsip", "kedai"]) assert.deepEqual([envValue(envText(app), "DB_PASSWORD"), isHealthy(world, app)], [connection.password, true]);
    assert.ok(!logs.join("\n").includes(connection.password));
    assert.match(logs.join("\n"), /db-password toko \(dtoko0001\) selesai oleh budi/);
  });

  it("only for a database that was made here", async () => {
    await shop([], { origin: "connected" });
    await assert.rejects(resetPassword(context(), ID), /hanya dapat diganti untuk database yang dibuat Shiplite/);
    await assert.rejects(claimSwitch(context(), ID, { ...OLD, password: "x" }, "password"), /hanya dapat diganti untuk/);
    await patch({ origin: "created" });
    await assert.rejects(claimSwitch(context(), ID, { ...OLD, database: "lain" }, "password"), /bukan untuk database "toko"/);
    assert.deepEqual(sqls, []);
  });

  it("names the apps that are not linked but still have the user", async () => {
    await shop(["kedai"]);
    await addApp("arsip");
    logs = [];
    await resetPassword(context(), ID);
    assert.match(logs.join("\n"), /tidak tertaut.*kata sandi lama.*: arsip\./);
  });

  it("an app of another space that has the old password is told without a name; one that only has the user is not", async () => {
    await shop(["kedai"]);
    const other = (await createSpace({ paths: env.paths, sys: fakeSystem().sys }, { name: "Sari", limits: null })).id;
    createAppAccount({ paths: env.paths, sys: context().sys }, "warung", { space: other });
    const told = /[Aa]plikasi lain di server ini.*kata sandi lama/;
    fs.writeFileSync(envFile("warung"), `X=${OLD_USER}\n`);
    logs = [];
    await resetPassword(context(), ID);
    assert.doesNotMatch(logs.join("\n"), told);
    const { password } = only().connection;
    fs.writeFileSync(envFile("warung"), `URL=postgres://${OLD_USER}:${password}@127.0.0.1/toko\n`);
    logs = [];
    await resetPassword(context(), ID);
    assert.match(logs.join("\n"), told);
    assert.doesNotMatch(logs.join("\n"), /warung|Sari/);
    assert.ok(!logs.join("\n").includes(other) && !logs.join("\n").includes(password));
  });

  it("an app that does not start: the old password works again everywhere", async () => {
    await shop(["arsip", "kedai"]);
    const texts = textsOf(["arsip", "kedai"]);
    let failures = 2; // the second app, with the new password
    const ctx = context();
    const { httpStatus } = ctx.sys;
    ctx.sys.httpStatus = async (url, ms) => (url.includes(":4303/") && envValue(world.running.kedai ?? "", "DB_PASSWORD") !== OLD_PASSWORD && failures > 0 ? 0 : httpStatus(url, ms));
    await assert.rejects(resetPassword(ctx, ID), /kedai: .*sehat lagi/);
    failures = 0;
    assertUntouched(["arsip", "kedai"], texts);
  });

  it("a server that does not take it: nothing changed, and the old password is set again at night", async () => {
    await shop(["kedai"]);
    const texts = textsOf(["kedai"]);
    before = failOn(" PASSWORD ");
    await assert.rejects(resetPassword(context(), ID), /busy/);
    assert.deepEqual([only().connection, only().switching?.maker, envText("kedai")], [OLD, null, texts.kedai]);
    before = () => undefined;
    /** @type {any} */ (world.users[OLD_USER]).password = "diterima walaupun galat";
    await pruneDatabases(context());
    assertUntouched(["kedai"], texts);
    assert.deepEqual(sqls.filter((what) => what.startsWith("restart")), []);
  });

  it("when the old one cannot come back either, all keep the new one", async () => {
    await shop(["arsip", "kedai"]);
    const ctx = context();
    ctx.sys.httpStatus = async (url) => (url.includes(":4303/") ? 0 : 200);
    before = (what) => (what.startsWith("restart kedai") ? void (before = failOn(" PASSWORD ")) : undefined);
    await assert.rejects(resetPassword(ctx, ID), /nilai lama belum dapat dikembalikan.*Daftar database memakai nilai yang baru/);
    const { password } = only().connection;
    assert.notEqual(password, OLD_PASSWORD);
    for (const app of ["arsip", "kedai"]) assert.deepEqual([envValue(envText(app), "DB_PASSWORD"), isHealthy(world, app)], [password, true]);
  });
});

/** The disk is full for the list and .env from now on. */
function fillDisk() {
  const { renameSync } = fs;
  const writes = mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
    if (/databases\.json$|shared\/\.env$/.test(to)) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    renameSync(from, to);
  });
  return () => writes.mock.restore();
}
/** Reading .env of this app fails from now on. @param {string} app */
function hideValues(app) {
  const { readFileSync } = fs;
  const reads = mock.method(fs, "readFileSync", (/** @type {any} */ file, /** @type {any} */ options) => {
    if (file === envFile(app)) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    return readFileSync(file, options);
  });
  return () => reads.mock.restore();
}
const restarts = () => sqls.filter((what) => what.startsWith("restart"));

describe("a way back that does not reach everything", () => {
  /** Writing .env of these apps fails from now on. @param {string[]} apps */
  const refuse = (apps) => {
    const { renameSync } = fs;
    const writes = mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
      if (apps.some((app) => to === envFile(app))) throw Object.assign(new Error(`EACCES: permission denied, rename '${to}'`), { code: "EACCES" });
      renameSync(from, to);
    });
    return () => writes.mock.restore();
  };
  const kinds = /** @type {[string, () => Promise<unknown>][]} */ ([["a restore", () => restore()], ["a new password", () => resetPassword(context(), ID)]]);

  for (const [name, work] of kinds) {
    it(`${name}: a .env that cannot be written stops it before any restart, and nothing has changed`, async () => {
      const apps = ["arsip", "gudang", "kedai"];
      await shop(apps);
      const texts = textsOf(apps);
      const allow = refuse(["gudang"]);
      await assert.rejects(work(), /^DeployError: \.env aplikasi gudang tidak dapat ditulis \(EACCES\)\. Semua aplikasi tetap memakai nilai lama\.$/);
      allow();
      assertUntouched(apps, texts);
      assert.deepEqual(sqls.filter((what) => what.startsWith("restart")), []);
    });

    it(`${name}: one .env that cannot go back holds up only its own aplikasi, now and at night`, async () => {
      const apps = ["arsip", "gudang", "kedai"];
      await shop(apps);
      const texts = textsOf(apps);
      world.sick.kedai = ["toko_2"];
      world.loyal.kedai = OLD_PASSWORD;
      let allow = () => {};
      before = (what) => {
        if (what === "restart kedai") allow = refuse(["arsip"]);
        if (what === "restart kedai") before = () => undefined;
      };
      await assert.rejects(work(), (/** @type {Error} */ error) => {
        assert.match(error.message, /^kedai: .*kedai sehat lagi\. Belum selesai: \.env aplikasi arsip tidak dapat ditulis \(EACCES\)/);
        assert.match(error.message, /Aplikasi itu masih memakai nilai yang baru/);
        return error.name === "DeployError";
      });
      const check = () => {
        assert.deepEqual([only().connection, only().previous, only().switching?.left, only().switching?.maker], [OLD, [], ["arsip"], null]);
        for (const app of ["gudang", "kedai"]) assert.deepEqual([envText(app), isHealthy(world, app)], [texts[app], true], app);
        assert.ok(world.databases[databaseOf(world, "arsip") ?? ""], "what arsip runs on is not dropped");
      };
      check();
      // Again without success: the good ones are not restarted every night.
      sqls = [];
      logs = [];
      await pruneDatabases(context());
      check();
      assert.deepEqual(sqls.filter((what) => what.startsWith("restart")), []);
      assert.match(logs.join("\n"), /belum dapat diselesaikan: .*\.env aplikasi arsip tidak dapat ditulis \(EACCES\)/);
      await assert.rejects(prepareSwitch(context(), ID), /^DeployError: .*\.env aplikasi arsip tidak dapat ditulis/);
      allow();
      sqls = [];
      await pruneDatabases(context());
      assert.deepEqual(sqls.filter((what) => what.startsWith("restart")), ["restart arsip"]);
      for (const app of apps) assert.equal(envValue(envText(app), "DB_PASSWORD"), OLD_PASSWORD);
      // For days arsip may have written to it.
      const kept = name === "a restore" ? ["toko_2"] : [];
      assert.deepEqual([only().connection, only().switching, Object.keys(world.databases)], [OLD, null, ["toko", ...kept]]);
      assert.deepEqual(only().previous.map(({ connection, until }) => [connection.database, daysFromNow(until)]), kept.map((database) => [database, 7]));
      for (const app of apps) assert.deepEqual([databaseOf(world, app), isHealthy(world, app)], ["toko", true], app);
    });

    it(`${name}: a list that cannot be written at the end is finished backwards at night`, async () => {
      const apps = ["arsip", "kedai"];
      await shop(apps);
      const texts = textsOf(apps);
      world.sick.kedai = ["toko_2"];
      world.loyal.kedai = OLD_PASSWORD;
      let release = () => {};
      before = (what) => {
        // The second restart of arsip is the last thing before the list.
        if (what === "restart arsip" && sqls.filter((one) => one === what).length === 2) release = holdLock(spacePaths(env.paths, budi).databasesLock, "database");
      };
      await assert.rejects(work(), /daftar database belum dapat dikembalikan/);
      release();
      before = () => undefined;
      assert.deepEqual(only().switching?.back?.connection, OLD);
      for (const app of apps) assert.deepEqual([envText(app), isHealthy(world, app)], [texts[app], true]);
      // The maker still runs here, as it never could give the claim back. Until it is gone, .env does not follow the list.
      await pruneDatabases(context());
      for (const app of apps) assert.deepEqual([envText(app), isHealthy(world, app)], [texts[app], true]);
      await patch({ switching: { .../** @type {any} */ (only().switching), maker: DEAD } });
      await pruneDatabases(context());
      assertUntouched(apps, texts);
    });

    it(`${name}: finished forward, one .env that cannot be written holds up only its own aplikasi`, async () => {
      const apps = ["arsip", "kedai"];
      await shop(apps);
      const isPassword = name === "a new password";
      const next = isPassword ? { ...OLD, password: "Baru".repeat(8) } : { ...OLD, database: "toko_2", user: "u_ddddeeeeffff" };
      if (!isPassword) Object.assign(world, { databases: { ...world.databases, toko_2: { owner: next.user, tables: 5 } }, users: { ...world.users, [next.user]: { password: OLD_PASSWORD, limit: 15 } } });
      const previous = isPassword ? [] : [{ connection: OLD, until: "2099-01-01T00:00:00.000Z" }];
      await patch({ connection: next, previous, switching: { ...next, maker: DEAD, kind: isPassword ? "password" : "restore", made: true } });
      const allow = refuse(["arsip"]);
      await pruneDatabases(context());
      assert.deepEqual([only().switching?.left, only().switching?.maker, isHealthy(world, "kedai"), envValue(envText("kedai"), "DB_PASSWORD")], [["arsip"], null, true, next.password]);
      allow();
      sqls = [];
      await pruneDatabases(context());
      assert.deepEqual([only().connection, only().switching, databaseOf(world, "arsip"), isHealthy(world, "arsip")], [next, null, next.database, true]);
      assert.deepEqual(sqls.filter((what) => what.startsWith("restart")), ["restart arsip"]);
    });
  }

  it("a .env that is there but cannot be read is not written over", async () => {
    await shop(["kedai"]);
    const text = envText("kedai");
    const show = hideValues("kedai");
    await assert.rejects(resetPassword(context(), ID), /\.env aplikasi kedai tidak dapat dibaca \(EIO\)/);
    show();
    assertUntouched(["kedai"], { kedai: text });
  });

  it("an app that could not go back and is unlinked with its values: its database stays, for 7 days and as long as it is used", async () => {
    await shop(["arsip", "kedai"]);
    world.sick.kedai = ["toko_2"];
    let allow = () => {};
    before = (what) => {
      if (what !== "restart kedai") return;
      allow = refuse(["arsip"]);
      before = () => undefined;
    };
    await assert.rejects(restore(), /Belum selesai/);
    allow();
    await unlink(context(), ID, "arsip", { keepValues: true });
    await pruneDatabases(context());
    const check = () => assert.deepEqual([databaseOf(world, "arsip"), isHealthy(world, "arsip"), databaseOf(world, "kedai"), isHealthy(world, "kedai")], ["toko_2", true, "toko", true]);
    check();
    assert.deepEqual([only().connection, only().switching, only().previous.map(({ connection, until }) => [connection.database, daysFromNow(until)])], [OLD, null, [["toko_2", 7]]]);
    assert.match(logs.join("\n"), /toko_2 disimpan sampai/);
    await pruneDatabases(context("2099-01-01T00:00:00Z"));
    check();
    assert.deepEqual(get(context("2099-01-01T00:00:00Z"), ID).previous.map(({ database, keptFor }) => [database, keptFor]), [["toko_2", ["arsip"]]]);
  });

  /** Killed after the way back was written down, when both apps run on toko_2. @param {Partial<import("../lib/databases.js").Switching>} [over] @param {Partial<Database>} [more] */
  const cutOffOnWayBack = async (over = {}, more = {}) => {
    await shop(["arsip", "kedai"]);
    const next = { ...OLD, database: "toko_2", user: "u_ddddeeeeffff" };
    world.databases.toko_2 = { owner: next.user, tables: 5 };
    world.users[next.user] = { password: OLD_PASSWORD, limit: 15 };
    for (const app of ["arsip", "kedai"]) {
      const text = envText(app).replace("DB_DATABASE=toko", "DB_DATABASE=toko_2").replace(OLD_USER, next.user);
      fs.writeFileSync(envFile(app), text);
      world.running[app] = text;
    }
    await patch({ connection: next, previous: [{ connection: OLD, until: "2099-01-01T00:00:00.000Z" }], switching: { ...next, maker: DEAD, kind: "restore", made: true, back: { connection: OLD, previous: [] }, ...over }, ...more });
    return next;
  };

  it("an app that is unlinked with its values before a cut-off way back is finished keeps its database", async () => {
    await cutOffOnWayBack();
    await unlink(context(), ID, "arsip", { keepValues: true });
    await pruneDatabases(context());
    assert.deepEqual([databaseOf(world, "arsip"), isHealthy(world, "arsip"), databaseOf(world, "kedai"), isHealthy(world, "kedai")], ["toko_2", true, "toko", true]);
    assert.deepEqual([only().connection, only().switching, only().previous.map(({ connection, until }) => [connection.database, daysFromNow(until)])], [OLD, null, [["toko_2", 7]]]);
  });

  it("a previous database that an app could not leave gets 7 days again", async () => {
    const until = "2026-01-01T00:00:00.000Z";
    const next = { ...OLD, database: "toko_2", user: "u_ddddeeeeffff" };
    await cutOffOnWayBack({ left: ["arsip"], back: { connection: OLD, previous: [{ connection: next, until }] } });
    await pruneDatabases(context());
    assert.deepEqual([Object.keys(world.databases), only().previous.map((old) => [old.connection.database, daysFromNow(old.until)])], [["toko", "toko_2"], [["toko_2", 7]]]);
  });

  it("releaseSwitch does not drop a database of which an app has the user", async () => {
    await shop(["kedai"]);
    await addApp("arsip", { deployed: false, database: false });
    fs.appendFileSync(envFile("arsip"), "DB_USERNAME=u_ddddeeeeffff\n");
    const next = { ...OLD, database: "toko_2", user: "u_ddddeeeeffff" };
    world.databases.toko_2 = { owner: next.user, tables: 5 };
    await claimSwitch(context(), ID, next, "restore", { made: true });
    await releaseSwitch(context(), ID, { drop: true });
    assert.deepEqual([Object.keys(world.databases), only().switching], [["toko", "toko_2"], null]);
    assert.deepEqual(get(context(), ID).previous.map(({ database, keptFor }) => [database, keptFor]), [["toko_2", ["arsip"]]]);
  });

  it("releaseSwitch drops it, also when another space wrote down its names with another password", async () => {
    await shop(["kedai"]);
    const next = { ...OLD, database: "toko_2", user: "u_ddddeeeeffff" };
    world.databases.toko_2 = { owner: next.user, tables: 5 };
    const { id: sari } = await createSpace({ paths: env.paths, sys: fakeSystem().sys }, { name: "Sari", limits: null });
    await updateDatabases({ ...context(), paths: spacePaths(env.paths, sari) }, () => [record({ id: "dintip001", name: "intip", origin: "connected", connection: { ...next, password: "tebakan" }, connectionLimit: null })]);
    await claimSwitch(context(), ID, next, "restore", { made: true });
    await releaseSwitch(context(), ID, { drop: true });
    assert.deepEqual([Object.keys(world.databases), only().switching, only().previous], [["toko"], null, []]);
  });

  it("names the apps that are left with the new password after a way back", async () => {
    await shop(["arsip", "kedai"]);
    const next = { ...OLD, password: "Baru".repeat(8) };
    fs.writeFileSync(envFile("arsip"), envText("arsip").replace(OLD_PASSWORD, next.password));
    await patch({ connection: next, switching: { ...next, maker: DEAD, kind: "password", made: false, back: { connection: OLD, previous: [] } } });
    await unlink(context(), ID, "arsip", { keepValues: true });
    logs = [];
    await pruneDatabases(context());
    assert.match(logs.join("\n"), /tidak tertaut.*kata sandi baru yang dibatalkan.*: arsip\./);
    assert.ok(!logs.join("\n").includes(next.password));
  });

  for (const [name, work] of kinds) {
    it(`${name}: a disk that is full before the first restart: nothing restarts, and it ends where it was`, async () => {
      const apps = ["arsip", "kedai"];
      await shop(apps);
      const texts = textsOf(apps);
      const { renameSync } = fs;
      let empty = () => {};
      const writes = mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
        renameSync(from, to);
        if (to !== envFile("kedai")) return;
        writes.mock.restore();
        empty = fillDisk();
      });
      await assert.rejects(work(), (/** @type {Error} */ error) => {
        assert.match(error.message, /ENOSPC.*Belum selesai: .*Dicoba lagi setiap malam/);
        assert.doesNotMatch(error.message, /masih memakai nilai yang baru/);
        return true;
      });
      assert.deepEqual(restarts(), []);
      empty();
      assert.deepEqual(only().switching?.back?.connection, OLD);
      await patch({ switching: { .../** @type {any} */ (only().switching), maker: DEAD } });
      await pruneDatabases(context());
      assertUntouched(apps, texts);
    });

    it(`${name}: a disk that fills up during the restarts: the error says that all go on to the new one, and they do`, async () => {
      const apps = ["arsip", "kedai"];
      await shop(apps);
      world.sick.kedai = ["toko_2"];
      world.loyal.kedai = OLD_PASSWORD;
      let empty = () => {};
      before = (what) => {
        if (what !== "restart kedai") return;
        empty = fillDisk();
        before = () => undefined;
      };
      await assert.rejects(work(), (/** @type {Error} */ error) => {
        assert.match(error.message, /^kedai: .*jalan kembali tidak dapat dicatat.*perapian berikutnya memasang nilai yang baru di semua aplikasi/i);
        assert.doesNotMatch(error.message, /Dicoba lagi setiap malam/);
        return error.name === "DeployError";
      });
      empty();
      const next = only().connection;
      assert.notDeepEqual([next, only().switching?.back], [OLD, undefined]);
      await patch({ switching: { .../** @type {any} */ (only().switching), maker: DEAD } });
      Object.assign(world, { sick: {}, loyal: {} });
      await pruneDatabases(context());
      assert.deepEqual([only().connection, only().switching], [next, null]);
      for (const app of apps) assert.deepEqual([envValue(envText(app), "DB_PASSWORD"), databaseOf(world, app), isHealthy(world, app)], [next.password, next.database, true]);
    });
  }

  it("a backup of an app that is restored meanwhile gets the values that hold in the end", async () => {
    await cutOffOnWayBack();
    const old = envText("arsip").replace("DB_DATABASE=toko_2", "DB_DATABASE=dahulu");
    fs.writeFileSync(envFile("arsip"), old);
    assert.deepEqual(restoreVariables({ ...context(), paths: env.paths }, "arsip").sort(), ["DB_DATABASE", "DB_USERNAME"]);
    assert.deepEqual([envDatabase("arsip"), envValue(envText("arsip"), "DB_USERNAME")], ["toko", OLD_USER]);
    // Of a password nobody knows which one the server has: one of the two is left, anything else gets that of the list.
    const next = { ...OLD, password: "Baru".repeat(8) };
    await patch({ connection: next, previous: [], switching: { ...next, maker: DEAD, kind: "password", made: false, back: { connection: OLD, previous: [] } } });
    logs = [];
    assert.deepEqual(restoreVariables({ ...context(), paths: env.paths }, "arsip"), []);
    assert.match(logs.join("\n"), /toko.*belum selesai/);
    fs.writeFileSync(envFile("arsip"), old);
    restoreVariables({ ...context(), paths: env.paths }, "arsip");
    assert.deepEqual([envDatabase("arsip"), envValue(envText("arsip"), "DB_PASSWORD")], ["toko", next.password]);
  });
});

describe("removal, and what is over", () => {
  const PREVIOUS = { connection: { ...OLD, database: "toko_0", user: "u_ddddeeeeffff" }, until: "2026-01-01T00:00:00.000Z" };
  const withPrevious = async (/** @type {Partial<Database>} */ over = {}) => {
    await shop(["kedai"], { previous: [PREVIOUS], ...over });
    world.databases.toko_0 = { owner: "u_ddddeeeeffff", tables: 3 };
    world.users.u_ddddeeeeffff = { password: OLD_PASSWORD, limit: 15 };
  };

  it("a previous database whose time is over is dropped, one that has time left stays", async () => {
    await withPrevious({ previous: [PREVIOUS, { connection: { ...PREVIOUS.connection, database: "toko_1" }, until: "2099-01-01T00:00:00.000Z" }] });
    await pruneDatabases(context());
    assert.deepEqual([Object.keys(world.databases), only().previous.map((old) => old.connection.database), only().switching], [["toko"], ["toko_1"], null]);
    assert.equal(databaseOf(world, "kedai"), "toko");
  });

  it("it stays on the list while the server does not drop it, or an app still has its user", async () => {
    await withPrevious();
    before = failOn("DROP DATABASE");
    await pruneDatabases(context());
    assert.deepEqual([only().previous, only().switching], [[PREVIOUS], null]);
    before = () => undefined;
    await addApp("arsip", { deployed: false, database: false });
    fs.appendFileSync(envFile("arsip"), "DATABASE_URL=postgres://u_ddddeeeeffff:x@127.0.0.1/toko_0\n");
    await pruneDatabases(context());
    assert.deepEqual([only().previous, Object.keys(world.databases)], [[PREVIOUS], ["toko", "toko_0"]]);
    assert.match(logs.join("\n"), /masih ada di variabel aplikasi arsip/);
    assert.deepEqual(get(context(), ID).previous, [{ database: "toko_0", server: "127.0.0.1:5432", until: PREVIOUS.until, keptFor: ["arsip"] }]);
  });

  it("it stays while an account of a server administrator uses it, and is not claimed for that", async () => {
    await withPrevious();
    installClients(env.root);
    const { id: sari } = await createSpace({ paths: env.paths, sys: fakeSystem().sys }, { name: "Sari", limits: null });
    const elsewhere = { ...context(), paths: spacePaths(env.paths, sari) };
    await updateDatabases(elsewhere, () => [record({ id: "dluar0001", name: "laporan", origin: "connected", connection: { ...PREVIOUS.connection, user: "postgres", password: "sandi" }, connectionLimit: null })]);
    const prune = async (/** @type {boolean} */ works) => {
      const ctx = context();
      const { pipe } = ctx.sys;
      ctx.sys.pipe = /** @type {any} */ (async (/** @type {any[]} */ ...args) => (args[0] === "systemd-run" ? loginReport(works) : /** @type {any} */ (pipe)(...args)));
      await pruneDatabases(ctx);
    };
    await prune(true);
    assert.deepEqual([only().previous, only().switching ?? null, Object.keys(world.databases)], [[PREVIOUS], null, ["toko", "toko_0"]]);
    assert.match(logs.join("\n"), /toko_0, belum dapat dihapus: .*masih dipakai melalui koneksi lain/);
    await prune(false);
    assert.deepEqual([only().previous, Object.keys(world.databases)], [[], ["toko"]]);
  });

  it("an app of which .env cannot be read may use it", async () => {
    await withPrevious();
    await addApp("arsip", { deployed: false, database: false });
    const show = hideValues("arsip");
    await pruneDatabases(context());
    assert.deepEqual([Object.keys(world.databases), get(context(), ID).previous.map(({ keptFor }) => keptFor)], [["toko", "toko_0"], [["arsip"]]]);
    show();
    fs.rmSync(envFile("arsip"));
    await pruneDatabases(context());
    assert.deepEqual(Object.keys(world.databases), ["toko"], "none at all is not used");
  });

  it("the view names the apps that are not linked but have the user of it, or of one before it, in .env", async () => {
    await withPrevious({ previous: [{ ...PREVIOUS, until: "2099-01-01T00:00:00.000Z" }] });
    assert.ok(!("unlinkedUsers" in get(context(), ID)), "kedai is linked");
    for (const app of ["arsip", "gudang"]) await addApp(app, { deployed: false, database: app === "arsip" });
    assert.deepEqual(get(context(), ID).unlinkedUsers, ["arsip"]);
    fs.appendFileSync(envFile("gudang"), "LAMA=u_ddddeeeeffff\n");
    createAppAccount({ paths: env.paths, sys: context().sys }, "lain", { space: "main" });
    fs.writeFileSync(envFile("lain"), `DB_USERNAME=${OLD_USER}\n`);
    assert.deepEqual(get(context(), ID).unlinkedUsers, ["arsip", "gudang"], "and none of another space");
    assert.deepEqual(overview({ ...context(), paths: env.paths }).databases[0]?.unlinkedUsers, ["arsip", "gudang"]);
    for (const app of ["arsip", "gudang"]) fs.writeFileSync(envFile(app), "");
    const show = hideValues("arsip");
    assert.deepEqual(get(context(), ID).unlinkedUsers, ["arsip"], "one that cannot be read");
    show();
    await addApp("toko", { deployed: false });
    await patch({ origin: "connected" });
    assert.ok(!("unlinkedUsers" in get(context(), ID)), "removing a connected one takes nothing away");
  });

  it("removing drops them too, and what a restore that was cut off left", async () => {
    const switching = { ...OLD, database: "toko_3", user: "u_gggghhhhiiii", maker: DEAD, kind: /** @type {const} */ ("restore"), made: true };
    await withPrevious({ links: [], switching });
    world.databases.toko_3 = { owner: "u_gggghhhhiiii", tables: 1 };
    before = failOn('DROP DATABASE IF EXISTS "toko"');
    await assert.rejects(removeDatabase(context(), { id: ID, name: "toko" }), /belum terhapus seluruhnya/);
    assert.deepEqual([Object.keys(world.databases), only().previous, only().switching], [["toko"], [], null], "one after another, each with its record");
    before = () => undefined;
    await pruneDatabases(context());
    assert.deepEqual([world.databases, world.users, stored()], [{}, {}, []]);
  });

  it("a previous one that is not provably ours stops the removal; forgetting names all that stay", async () => {
    await withPrevious({ links: [] });
    /** @type {any} */ (world.databases.toko_0).owner = "orang-lain";
    await assert.rejects(removeDatabase(context(), { id: ID, name: "toko" }), /database sebelumnya, toko_0/);
    assert.deepEqual(Object.keys(world.databases), ["toko", "toko_0"]);
    assert.match(String(await forget(context(), ID)), /Database toko dan penggunanya u_aaaabbbbcccc, Database toko_0 dan/);
  });

  it("a drop that was cut off is not called a switch", async () => {
    await withPrevious({ switching: { ...PREVIOUS.connection, maker: DEAD, kind: "restore", made: true } });
    await pruneDatabases(context());
    assert.ok(!logs.some((line) => /Pergantian/.test(line)), logs.join("\n"));
    assert.deepEqual([Object.keys(world.databases), only().previous, only().switching], [["toko"], [], null]);
  });

  it("a manager does not see the names of previous databases", async () => {
    await withPrevious({ previous: [{ ...PREVIOUS, until: "2099-01-01T00:00:00.000Z" }] });
    const [view] = overview({ ...context(), paths: env.paths }).databases;
    assert.ok(view && !("previous" in view) && !JSON.stringify(view).includes("toko_0"));
    const { data } = /** @type {any} */ (await handleRequest({ op: "db-get", id: ID, spaces: [budi], actor: "budi" }, { ...context(), paths: env.paths, admin: true }));
    assert.deepEqual(data.previous, [{ database: "toko_0", server: "127.0.0.1:5432", until: "2099-01-01T00:00:00.000Z" }]);
  });
});

describe("prepareSwitch", () => {
  it("refuses before anything is made when .env of a linked app cannot be written or read", async () => {
    await shop(["arsip", "kedai"]);
    const texts = textsOf(["arsip", "kedai"]);
    const file = envFile("kedai");
    fs.chmodSync(path.dirname(file), 0o500);
    await assert.rejects(restore(), /^DeployError: \.env aplikasi kedai tidak dapat ditulis \(EACCES\); tidak ada yang diganti$/);
    fs.chmodSync(path.dirname(file), 0o700);
    fs.chmodSync(file, 0o400);
    await assert.rejects(restore(), /kedai tidak dapat ditulis \(EACCES\)/);
    fs.chmodSync(file, 0o000);
    await assert.rejects(restore(), /kedai tidak dapat dibaca \(EACCES\); tidak ada yang diganti/);
    fs.chmodSync(file, 0o600);
    assertUntouched(["arsip", "kedai"], texts);
    assert.deepEqual(sqls, []);
    await prepareSwitch(context(), ID);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(".env")), [".env"]);
  });
});

describe("cut off", () => {
  it("prepareSwitch finishes it first, and refuses when that fails", async () => {
    const switching = { ...OLD, database: "toko_2", user: "u_ddddeeeeffff", maker: DEAD, kind: /** @type {const} */ ("restore"), made: true };
    await shop(["kedai"], { switching });
    world.databases.toko_2 = { owner: "u_ddddeeeeffff", tables: 2 };
    before = failOn("DROP DATABASE");
    await assert.rejects(prepareSwitch(context(), ID), /busy/);
    assert.equal(only().switching?.maker, null);
    before = () => undefined;
    assert.equal((await prepareSwitch(context(), ID)).switching, null);
    assert.deepEqual(Object.keys(world.databases), ["toko"]);
  });

  it("a database that was only announced is not dropped when somebody else filled one of that name", async () => {
    await shop(["kedai"], { switching: { ...OLD, database: "toko_2", user: "u_ddddeeeeffff", maker: DEAD, kind: "restore", made: false } });
    world.databases.toko_2 = { owner: "u_ddddeeeeffff", tables: 2 };
    await pruneDatabases(context());
    assert.deepEqual([Object.keys(world.databases), only().switching, only().previous], [["toko", "toko_2"], null, []]);
    assert.match(logs.join("\n"), /toko_2 dibiarkan di server/);
  });

  it("one that is ours but that the server does not drop stays on the list, and holds up nothing", async () => {
    await shop(["kedai"], { switching: { ...OLD, database: "toko_2", user: "u_ddddeeeeffff", maker: DEAD, kind: "restore", made: true } });
    world.databases.toko_2 = { owner: "orang-lain", tables: 2 };
    await prepareSwitch(context(), ID);
    assert.deepEqual([only().switching, only().previous.map((old) => old.connection.database)], [null, ["toko_2"]]);
    assert.deepEqual(get(context(), ID).previous, []);
  });

  it("in a frozen space the variables follow the list, without a restart", async () => {
    const next = { ...OLD, database: "toko_2", user: "u_ddddeeeeffff" };
    await shop(["kedai"], { connection: next, previous: [{ connection: OLD, until: "2099-01-01T00:00:00.000Z" }], switching: { ...next, maker: DEAD, kind: "restore", made: true } });
    await setFrozen({ paths: env.paths, sys: context().sys }, budi, true, () => {});
    await pruneDatabases(context());
    assert.deepEqual([envDatabase("kedai"), only().switching, sqls.filter((what) => what.startsWith("restart"))], ["toko_2", null, []]);
  });

  /**
   * Everything on the disk and the server, before each thing that `work` does to them: what is left when the process is
   * killed right there. The maker in the copy is a process that is gone.
   * @param {() => Promise<unknown>} work
   */
  async function moments(work) {
    /** @type {{ what: string, dir: string, world: World }[]} */
    const taken = [];
    const { renameSync } = fs;
    const take = (/** @type {string} */ what) => {
      const dir = path.join(`${env.root}-moments`, crypto.randomUUID());
      fs.cpSync(env.root, dir, { recursive: true, verbatimSymlinks: true });
      taken.push({ what, dir, world: structuredClone(world) });
    };
    const writes = mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
      if (/databases\.json$|shared\/\.env$/.test(to)) take(`write ${path.basename(path.dirname(path.dirname(to)))}/${path.basename(to)}`);
      renameSync(from, to);
    });
    before = (what) => {
      if (/^restart|\b(CREATE|ALTER|DROP)\b/.test(what)) take(/^restart.*|\b(?:CREATE|ALTER|DROP) .*/m.exec(what)?.[0].replace(/PASSWORD '[^']+'/, "PASSWORD …") ?? what);
    };
    await work();
    take("done");
    writes.mock.restore();
    before = () => undefined;
    return taken;
  }

  /** Go on from one moment. @param {Awaited<ReturnType<typeof moments>>[number]} moment */
  function goOn(moment) {
    fs.rmSync(env.root, { recursive: true, force: true });
    fs.renameSync(moment.dir, env.root);
    world = moment.world;
    const file = spacePaths(env.paths, budi).databases;
    const content = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const item of content.databases) for (const work of [item.switching, item.pending]) if (work?.maker) work.maker = DEAD;
    fs.writeFileSync(file, JSON.stringify(content));
    fs.rmSync(spacePaths(env.paths, budi).databasesLock, { force: true });
    fs.rmSync(env.paths.databaseServerLock, { force: true });
    for (const app of ["arsip", "kedai"]) fs.rmSync(appPaths(env.paths, app).lock, { force: true });
  }

  /** What has to be true whenever a process dies. @param {string} at */
  function assertKept(at) {
    const all = stored().flatMap(({ connection, previous, switching }) => [connection, ...previous.map((old) => old.connection), ...(switching ? [switching] : [])]);
    for (const [name, { owner }] of Object.entries(world.databases)) assert.ok(all.some((one) => one.database === name && one.user === owner), `${at}: ${name} has no record`);
    assert.ok(world.databases[only().connection.database], `${at}: the database in use is there`);
    for (const app of ["arsip", "kedai"]) assert.ok(world.databases[databaseOf(world, app) ?? ""], `${at}: ${app} runs on a database that is there`);
  }

  /**
   * What has to be true after pruneDatabases.
   * @param {string} at
   * @param {Connection | undefined} back what the list has to use, when the way back had begun
   */
  function assertHealed(at, back) {
    assertKept(at);
    const { connection, switching, previous } = only();
    assert.equal(switching ?? null, null, at);
    if (back) assert.deepEqual(connection, back, `${at}: the way back was finished`);
    assert.ok([connection, ...previous.map((old) => old.connection)].some(({ database }) => database === "toko"), `${at}: the data from before is still on the list`);
    assert.equal(world.databases.toko?.tables, 3, `${at}: and on the server`);
    // Gone forward, an app that is ill with the new one stays ill; its user can go back.
    const { sick, loyal } = world;
    if (!back) Object.assign(world, { sick: {}, loyal: {} });
    for (const app of ["arsip", "kedai"]) {
      const text = envText(app);
      assert.deepEqual([envValue(text, "DB_DATABASE"), envValue(text, "DB_USERNAME"), envValue(text, "DB_PASSWORD")], [connection.database, connection.user, connection.password], `${at}: ${app}`);
      assert.deepEqual([databaseOf(world, app), isHealthy(world, app)], [connection.database, true], `${at}: ${app} runs on the one of the list`);
    }
    Object.assign(world, { sick, loyal });
  }

  const cases = /** @type {[string, () => Promise<unknown>, () => Promise<unknown>][]} */ ([
    ["a restore", async () => {}, () => restore()],
    ["a restore that goes back", async () => {}, async () => {
      world.sick.kedai = ["toko_2"];
      await assert.rejects(restore());
    }],
    ["back to a previous database", () => restore(), () => usePrevious(context(), ID, "toko")],
    ["a new password", async () => {}, () => resetPassword(context(), ID)],
    ["a new password that goes back", async () => {}, async () => {
      world.loyal.kedai = OLD_PASSWORD;
      await assert.rejects(resetPassword(context(), ID));
    }],
    ["back to a previous database, which goes back", () => restore(), async () => {
      world.sick.kedai = ["toko"];
      await assert.rejects(usePrevious(context(), ID, "toko"));
    }],
  ]);
  for (const [name, first, work] of cases) {
    it(`killed at any moment of ${name}: nothing in use is lost, and pruneDatabases makes all agree`, async () => {
      await shop(["arsip", "kedai"]);
      await first();
      const taken = await moments(work);
      assert.ok(taken.length > 8, `${taken.length}`);
      let turned = 0;
      for (const [index, moment] of taken.entries()) {
        const at = `${index} ${moment.what}`;
        goOn(moment);
        assertKept(at);
        const back = only().switching?.back?.connection;
        if (back) turned++;
        // The clean-up can be killed as well.
        const again = await moments(() => pruneDatabases(context()));
        assertHealed(at, back);
        for (const [second, later] of again.entries()) {
          goOn(later);
          assertKept(`${at} / ${second} ${later.what}`);
          await pruneDatabases(context());
          assertHealed(`${at} / ${second} ${later.what}`, back);
        }
      }
      assert.ok(turned >= (/goes back/.test(name) ? 7 : 2), `the way back was cut off ${turned} times`);
    });
  }
});
