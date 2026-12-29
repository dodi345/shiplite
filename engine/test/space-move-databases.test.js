// @ts-check
// Databases that move to another space with their app: both lists, whatever happens in between, and what stays behind.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { removeApp } from "../lib/app-admin.js";
import { writeBackupConfig, writeBackupState } from "../lib/backup.js";
import { backupAllSpaces, backupOverview } from "../lib/backup-admin.js";
import { generateBackupKeys } from "../lib/backup-crypto.js";
import { main } from "../lib/cli.js";
import { dropStrays, lockedVariables, readDatabases, updateDatabases } from "../lib/databases.js";
import { checkRemoval, get, pruneDatabases, removeDatabase } from "../lib/db-admin.js";
import { databaseHealth, foundDatabases, listDatabaseBackups, requireReachable } from "../lib/db-backup.js";
import { refuseShared } from "../lib/db-shared.js";
import { dropDatabase } from "../lib/db-sql.js";
import { dropExpired, finishSwitches } from "../lib/db-switch.js";
import { deploy } from "../lib/deploy.js";
import { thisProcess } from "../lib/lock.js";
import { appPaths, createAppAccount, endMove, movingFrom, writeMove } from "../lib/registry.js";
import { DEFAULT_RETENTION } from "../lib/retention.js";
import { moveApp, planMove } from "../lib/space-admin.js";
import { removeSpace } from "../lib/space-freeze.js";
import { checkDiskQuota, measureDisk, readSpaceUsage } from "../lib/space-units.js";
import { createSpace, inSpace, ownerOf, spacePaths, updateSpace } from "../lib/spaces.js";
import { emptyWorld, fakeServer } from "./db-fake.js";
import { createTestEnv, fakeSystem, makeArchive, NODE_FILES, nodeManifest } from "./helpers.js";

/** @typedef {import("../lib/databases.js").Connection} Connection */
/** @typedef {import("../lib/databases.js").Database} Database */

const MB = 1024 ** 2;
const HALFWAY = /aplikasi sudah pindah, tetapi penyelesaiannya gagal/;
const offline = /** @type {typeof fetch} */ (async () => {
  throw new Error("no network");
});

/** @type {ReturnType<typeof createTestEnv>} */
let env;
let world = emptyWorld();
/** Megabytes per user of a database; null = PostgreSQL does not answer. @type {Record<string, number> | null} */
let sizes = {};
let budi = "";
let sari = "";
let tono = "";
/** Statements that dropped or changed something. @type {string[]} */
let changes = [];

beforeEach(async () => {
  env = createTestEnv();
  world = emptyWorld();
  sizes = {};
  changes = [];
  const ctx = { paths: env.paths, sys: fakeSystem().sys };
  budi = (await createSpace(ctx, { name: "Budi", limits: null })).id;
  sari = (await createSpace(ctx, { name: "Sari", limits: null })).id;
  tono = (await createSpace(ctx, { name: "Tono", limits: null })).id;
});
afterEach(() => {
  mock.restoreAll();
  env.cleanup();
});

/** @param {(cmd: string, args: string[]) => import("../lib/system.js").RunResult | undefined | void} [before] */
function system(before = () => undefined) {
  const postgres = fakeServer(env.paths, () => world);
  /** What was given to logger. @type {string[]} */
  const inputs = [];
  const fake = fakeSystem({
    runHook: (cmd, args, opts) => {
      if (cmd === "logger") inputs.push(/** @type {any} */ (opts)?.input ?? "");
      const forced = before(cmd, args);
      if (forced) return forced;
      const sql = /** @type {any} */ (opts)?.input ?? "";
      if (sql.includes("pg_database_size")) {
        if (sizes === null) return { status: 2, stdout: "", stderr: "connection refused" };
        const known = sizes;
        const users = [...sql.matchAll(/^SELECT '(u_\w+)'/gm)].map((match) => match[1] ?? "").filter((user) => user in known);
        return { status: 0, stdout: users.map((user) => `${user}|${(known[user] ?? 0) * MB}|1|0\n`).join(""), stderr: "" };
      }
      if (/DROP|ALTER|CREATE/.test(sql)) changes.push(sql);
      return postgres.run(cmd, args, sql);
    },
  });
  return { ...fake, inputs, ctx: { paths: env.paths, sys: fake.sys, stableMs: 0, workerStableMs: 0, healthTimeoutMs: 5_000, fetch: offline } };
}

/** A database on the fake server. @param {string} name @param {string} user @returns {Connection} */
function made(name, user) {
  world.databases[name] = { owner: user, tables: 2 };
  world.users[user] = { password: `sandi-${name}`, limit: 15 };
  return { engine: "postgres", host: "127.0.0.1", port: 5432, database: name, user, password: `sandi-${name}`, tls: "off", ca: null, options: "" };
}
/** @param {string} app @param {string} [prefix] of the variables */
const linkOf = (app, prefix = "DB") => ({
  app,
  variables: [
    { name: `${prefix}_DATABASE`, part: /** @type {const} */ ("database") },
    { name: `${prefix}_USERNAME`, part: /** @type {const} */ ("user") },
    { name: `${prefix}_PASSWORD`, part: /** @type {const} */ ("password") },
  ],
});
/** @param {Partial<Database>} over @returns {Database} */
const record = (over) => ({
  id: "dtoko0001", name: "toko", origin: "created", connection: made("toko_db", "u_aaaabbbbcccc"), backup: true, connectionLimit: 9, createdAt: "2026-12-24T00:00:00.000Z", links: [linkOf("toko")], previous: [], pending: null, ...over,
});
/** @param {string} app @param {Connection} connection @param {string} [prefix] */
const setEnv = (app, { database, user, password }, prefix = "DB") =>
  fs.appendFileSync(appPaths(env.paths, app).env, `${prefix}_DATABASE=${database}\n${prefix}_USERNAME=${user}\n${prefix}_PASSWORD=${password}\n`, { mode: 0o600 });
/** @param {string} space */
const own = (space) => inSpace(system().ctx, space);
/** @param {string} space @returns {any[]} what is in the file, also what does not count */
function stored(space) {
  const file = spacePaths(env.paths, space).databases;
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).databases : [];
}
/** The spaces that have this database. @param {string} [id] */
const homes = (id = "dtoko0001") => ["main", budi, sari, tono].filter((space) => readDatabases(spacePaths(env.paths, space)).some((database) => database.id === id));

let shipped = 10;
/** @param {string} name @param {string | undefined} space @param {number} port */
async function ship(name, space, port) {
  if (space !== undefined) createAppAccount(system().ctx, name, { space });
  shipped += 1;
  await deploy({ ...system().ctx, name, sha: `abcdef${shipped}`, archive: makeArchive(env.root, nodeManifest(name, { port, domains: [] }), NODE_FILES), dns: false });
}
/** The app toko in budi, linked to a database that had another one before. @param {Partial<Database>} [over] */
async function toko(over) {
  await ship("toko", budi, 4301);
  const before = made("toko_lama", "u_ddddeeeeffff");
  const database = record({ previous: [{ connection: before, until: "2099-01-01T00:00:00.000Z" }], ...over });
  await updateDatabases(own(budi), (list) => [...list, database]);
  setEnv("toko", database.connection);
  await ship("toko", undefined, 4301);
  return database;
}
/** @param {string} to @param {string} [app] */
async function move(to, app = "toko") {
  const fake = system();
  await moveApp(fake.ctx, app, to);
  return fake;
}
const conf = () => path.join(appPaths(env.paths, "toko").dropInDir, "30-database.conf");
/** @param {string} id */
function connectBackup(id) {
  writeBackupConfig(spacePaths(env.paths, id), {
    endpoint: "https://s3.example.com", bucket: `bucket-${id}`, accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: "rahasiaR2rahasiaR2xx", region: "auto",
    publicKey: generateBackupKeys().publicKey, includeEnv: true, retention: DEFAULT_RETENTION,
  });
}
const SUCCESS = { at: "2026-12-24T19:00:00.000Z", ok: true, key: "databases/dtoko0001/x", bytes: 1, warnings: [], error: null, lastSuccessAt: "2026-12-24T19:00:00.000Z" };

describe("an app moves with its databases", () => {
  it("the whole record goes along, the app keeps its variables and drop-in and restarts once", async () => {
    const database = await toko({ backup: false });
    sizes = { u_aaaabbbbcccc: 30, u_ddddeeeeffff: 5 };
    const text = fs.readFileSync(appPaths(env.paths, "toko").env, "utf8");
    const unit = fs.readFileSync(conf(), "utf8");
    const locked = [...lockedVariables(spacePaths(env.paths, budi), "toko")];

    const plan = await planMove(system().ctx, "toko", sari);
    assert.deepEqual(plan.databases, [{ id: "dtoko0001", name: "toko", engine: "postgres", bytes: 30 * MB }]);
    assert.match(plan.notes.join("\n"), /Database yang ikut pindah: toko\./);
    assert.deepEqual([homes(), stored(sari)], [[budi], []], "a plan changes nothing");

    const { calls, logs } = await move(sari);
    assert.deepEqual([homes(), stored(budi)], [[sari], []]);
    assert.deepEqual(stored(sari), [database], "nothing is left of the move, and nothing else changed");
    assert.equal(calls.filter((line) => line === "systemctl restart app@toko.service").length, 1);
    assert.deepEqual([fs.readFileSync(appPaths(env.paths, "toko").env, "utf8"), fs.readFileSync(conf(), "utf8")], [text, unit]);
    assert.deepEqual([...lockedVariables(spacePaths(env.paths, sari), "toko")], locked);
    assert.deepEqual([lockedVariables(spacePaths(env.paths, budi), "toko").size, changes], [0, []]);
    assert.doesNotMatch(logs.join("\n"), /sandi-/);

    for (const space of [budi, sari]) await pruneDatabases(own(space));
    assert.deepEqual([homes(), changes, fs.existsSync(conf())], [[sari], [], true]);
  });

  it("a connected one goes along too; without databases no list, lock or statement is made", async () => {
    await ship("toko", budi, 4301);
    const plain = await move(sari);
    assert.deepEqual((await planMove(system().ctx, "toko", budi)).databases, []);
    assert.deepEqual(plain.calls.filter((line) => /psql|mariadb/.test(line)), []);
    for (const space of [budi, sari]) assert.equal(fs.existsSync(spacePaths(env.paths, space).databases), false);
    const outside = record({ origin: "connected", connectionLimit: null, connection: { ...made("luar", "pemilik"), host: "db.example.test" } });
    await updateDatabases(own(sari), () => [outside]);
    assert.deepEqual((await planMove(system().ctx, "toko", budi)).databases, [{ id: "dtoko0001", name: "toko", engine: "postgres", bytes: null }]);
    const { calls } = await move(budi);
    assert.deepEqual([stored(budi), stored(sari)], [[outside], []]);
    assert.deepEqual(calls.filter((line) => /psql/.test(line)), []);
  });

  it("a name that is taken in the target gets a number, and the log says so", async () => {
    await toko();
    const long = "n".repeat(48);
    await updateDatabases(own(budi), (list) => [...list, record({ id: "dtoko0002", name: long, connection: made("dua", "u_111111111111"), links: [linkOf("toko", "DUA")] })]);
    await updateDatabases(own(sari), () => ["toko", "toko_2", long].map((name, i) => record({ id: `dsari000${i}`, name, connection: made(`sari${i}`, `u_22222222222${i}`), links: [] })));
    const { logs } = await move(sari);
    const names = Object.fromEntries(readDatabases(spacePaths(env.paths, sari)).map(({ id, name }) => [id, name]));
    assert.deepEqual([names.dtoko0001, names.dtoko0002], ["toko_3", `${"n".repeat(43)}_2`]);
    assert.match(logs.join("\n"), /Database "toko" bernama "toko_3" di ruang tujuan/);
  });

  it("refused while another app uses it, linked or not, or while somebody works on it; the plan says the same", async () => {
    const database = await toko();
    await ship("kasir", budi, 4302);
    const set = (/** @type {Partial<Database>} */ over) => updateDatabases(own(budi), () => [{ ...database, ...over }]);
    const refused = async (/** @type {RegExp} */ text) => {
      await assert.rejects(planMove(system().ctx, "toko", sari), text);
      await assert.rejects(moveApp(system().ctx, "toko", sari), text);
      assert.deepEqual([ownerOf(env.paths, "toko"), homes(), stored(sari)], [budi, [budi], []]);
    };
    await set({ links: [linkOf("toko"), linkOf("kasir")] });
    await refused(/: database "toko" juga dipakai aplikasi kasir; pindahkan database itu ke aplikasi masing-masing atau lepas tautannya dahulu$/);
    // An app that is gone by now is nobody.
    await set({ links: [linkOf("toko"), linkOf("hilang")] });
    assert.equal((await planMove(system().ctx, "toko", sari)).databases.length, 1);
    const working = { ...database.connection, maker: thisProcess() };
    await set({ switching: { ...working, kind: "restore" } });
    await refused(/"toko" sedang dipulihkan, diganti/);
    await set({ pending: working });
    await refused(/"toko" sedang dibuat atau dihapus/);
    await set({ pending: { ...working, maker: null, kept: "x", removing: true } });
    await refused(/hapus atau lupakan database itu/);
    await set({ switching: null });
    // It kept the values when it was unlinked, of the one in use or of the one before.
    for (const connection of [database.connection, /** @type {any} */ (database.previous[0]).connection]) {
      fs.rmSync(appPaths(env.paths, "kasir").env, { force: true });
      setEnv("kasir", connection);
      await refused(/juga dipakai aplikasi kasir tanpa tautan/);
    }
    fs.rmSync(appPaths(env.paths, "kasir").env);
    // Work that was cut off is finished in the new space.
    await set({ switching: { ...working, maker: null, kind: "restore" } });
    await move(sari);
    assert.deepEqual([homes(), readDatabases(spacePaths(env.paths, sari))[0]?.switching?.kind], [[sari], "restore"]);
  });

  it("what changes between the plan and the write is seen: another app is linked while the size is measured", async () => {
    const database = await toko();
    await ship("kasir", budi, 4302);
    await updateSpace(system().ctx, sari, { limits: { memoryMb: 200, diskMb: 5000 } });
    sizes = { u_aaaabbbbcccc: 1, u_ddddeeeeffff: 1 };
    const file = spacePaths(env.paths, budi).databases;
    const linked = { ...database, links: [linkOf("toko"), linkOf("kasir")] };
    const { ctx } = system((_cmd, args) => void (args.includes("du") && fs.writeFileSync(file, JSON.stringify({ version: 1, databases: [linked] }))));
    await assert.rejects(moveApp(ctx, "toko", sari), /juga dipakai aplikasi kasir/);
    assert.deepEqual([homes(), stored(sari)], [[budi], []]);
  });

  it("an app that keeps the user of a database that is not linked moves without it, and the plan says so", async () => {
    await toko({ links: [] });
    const { notes, databases } = await planMove(system().ctx, "toko", sari);
    assert.deepEqual(databases, []);
    assert.match(notes.join("\n"), /tidak ikut pindah[^\n]*: toko\./);
    await move(sari);
    assert.deepEqual(homes(), [budi]);
  });

  it("a list that cannot be read stops the move, of either space, without its path", async () => {
    await toko();
    for (const [space, which] of [[budi, "asal"], [sari, "tujuan"]]) {
      const file = spacePaths(env.paths, String(space)).databases;
      const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
      fs.writeFileSync(file, "{rusak");
      await assert.rejects(planMove(system().ctx, "toko", sari), (/** @type {Error} */ e) => new RegExp(`daftar database ruang ${which} tidak dapat dibaca`).test(e.message) && !e.message.includes(env.root));
      if (text === null) fs.rmSync(file);
      else fs.writeFileSync(file, text);
    }
  });

  it("a frozen target refuses, and out of a frozen source the database goes along", async () => {
    await toko();
    await updateSpace(system().ctx, sari, { frozen: true });
    await assert.rejects(move(sari), /ruang tujuan sedang dibekukan/);
    await updateSpace(system().ctx, sari, { frozen: false });
    await updateSpace(system().ctx, budi, { frozen: true });
    await moveApp(system().ctx, "toko", sari, { from: budi, manager: true });
    assert.deepEqual([homes(), stored(budi)], [[sari], []]);
  });
});

describe("a move with databases that is cut off", () => {
  const files = () => [appPaths(env.paths, "toko").registration, ...["10-deploy.conf", "20-space.conf", "30-database.conf"].map((conf) => path.join(appPaths(env.paths, "toko").dropInDir, conf)), ...[budi, sari].map((space) => spacePaths(env.paths, space).databases)];
  /** Every file as it was. */
  function remember() {
    const texts = files().map((file) => /** @type {const} */ ([file, fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null]));
    return () => {
      for (const [file, text] of texts) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (text === null) fs.rmSync(file, { force: true });
        else fs.writeFileSync(file, text);
      }
      changes = [];
    };
  }
  /** Before step `stopAt` the process dies: from there on nothing is written or run. @param {number} stopAt @param {() => void} [each] at every step */
  async function attempt(stopAt, each = () => {}) {
    let steps = 0;
    const step = () => {
      steps += 1;
      if (steps >= stopAt) throw new Error("killed");
      each();
    };
    const { renameSync } = fs;
    mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => (step(), renameSync(from, to)));
    const { ctx } = system(() => void step());
    const error = await moveApp(ctx, "toko", sari).then(() => null, (/** @type {Error} */ e) => e);
    mock.restoreAll();
    return { error, steps };
  }
  /** What is true at any moment. @param {string} when */
  function sound(when) {
    assert.deepEqual(homes(), [ownerOf(env.paths, "toko")], when);
    assert.equal(lockedVariables(spacePaths(env.paths, String(ownerOf(env.paths, "toko"))), "toko").size, 3, when);
  }
  const finished = (/** @type {string} */ when) => {
    assert.deepEqual([homes(), stored(budi).length, stored(sari).length], [[sari], 0, 2], when);
    assert.ok(!JSON.stringify([stored(budi), stored(sari)]).includes("arriving"), when);
    assert.equal(movingFrom(env.paths, "toko"), null, when);
    assert.deepEqual([changes, Object.keys(world.databases).sort()], [[], ["sari", "toko_db", "toko_lama"]], when);
  };
  async function start() {
    await toko();
    await updateDatabases(own(sari), () => [record({ id: "dsari0001", name: "toko", connection: made("sari", "u_222222222222"), links: [] })]);
    return remember();
  }

  it("at every step it is in one space, the one of its app; night, then the same move again, finish it", async () => {
    const reset = await start();
    const owners = new Set();
    let stopAt = 1;
    for (; ; stopAt += 1) {
      reset();
      const { error, steps } = await attempt(stopAt, () => sound(`during a move, before ${stopAt}`));
      if (error === null && steps < stopAt) break;
      sound(`step ${stopAt}`);
      owners.add(ownerOf(env.paths, "toko"));
      for (const space of [sari, budi]) await pruneDatabases(own(space));
      sound(`step ${stopAt}, after the night`);
      if (ownerOf(env.paths, "toko") === budi) assert.ok(stored(sari).every(({ arriving }) => arriving === undefined), `step ${stopAt}: no copy of the passwords is left`);
      if (movingFrom(env.paths, "toko") !== null || ownerOf(env.paths, "toko") === budi) await move(sari);
      finished(`step ${stopAt}`);
    }
    assert.ok(stopAt > 8, `only ${stopAt} steps`);
    assert.equal(owners.size, 2);
  });

  it("repeated at once, before any night: the copy that the first attempt left is replaced, not kept beside the new one", async () => {
    const reset = await start();
    let copies = 0;
    for (let stopAt = 1; ; stopAt += 1) {
      reset();
      const { error, steps } = await attempt(stopAt);
      if (error === null && steps < stopAt) break;
      if (ownerOf(env.paths, "toko") === budi && stored(sari).some(({ arriving }) => arriving !== undefined)) copies += 1;
      if (movingFrom(env.paths, "toko") !== null || ownerOf(env.paths, "toko") === budi) await move(sari);
      finished(`step ${stopAt}`);
      assert.equal(readDatabases(spacePaths(env.paths, sari)).find(({ id }) => id === "dtoko0001")?.name, "toko_2");
    }
    assert.ok(copies > 0, "no step left a copy behind");
  });

  it("whatever comes instead of the same move leaves one record too: a deployment, the way back, a third space, removal", async () => {
    const reset = await start();
    /** @type {Record<string, () => Promise<[string, number]>>} what comes, and where the database is then */
    const next = {
      deploy: async () => (await ship("toko", undefined, 4301), [String(ownerOf(env.paths, "toko")), 3]),
      third: async () => (await move(tono), [tono, 3]),
      back: async () => {
        if (ownerOf(env.paths, "toko") === sari) await move(budi);
        return [budi, 3];
      },
      remove: async () => {
        const space = String(ownerOf(env.paths, "toko"));
        await removeApp(system().ctx, "toko", { purge: false });
        return [space, 0];
      },
    };
    for (const [name, work] of Object.entries(next)) {
      for (let stopAt = 1; ; stopAt += 1) {
        reset();
        fs.rmSync(spacePaths(env.paths, tono).databases, { force: true });
        const { error, steps } = await attempt(stopAt);
        if (error === null && steps < stopAt) break;
        const [space, links] = await work();
        const when = `${name} after step ${stopAt}`;
        assert.deepEqual(homes(), [space], when);
        const [found] = readDatabases(spacePaths(env.paths, space)).filter(({ id }) => id === "dtoko0001");
        assert.equal(found?.links.flatMap(({ variables }) => variables).length, links, when);
        for (const other of [budi, sari, tono]) await pruneDatabases(own(other));
        assert.deepEqual([homes(), changes], [[space], []], `${when}, after the night`);
        // Nothing hidden is left that a later app of this name could bring back.
        for (const other of [budi, sari, tono]) if (other !== space) assert.ok(!stored(other).some(({ id }) => id === "dtoko0001"), when);
      }
    }
  });

  it("removing either space never drops it: refused while the move is unfinished, and a copy that never counted is nobody's", async () => {
    const reset = await start();
    for (let stopAt = 1; ; stopAt += 1) {
      reset();
      const { error, steps } = await attempt(stopAt);
      if (error === null && steps < stopAt) break;
      const from = ownerOf(env.paths, "toko") === budi;
      if (!from && movingFrom(env.paths, "toko") !== null) {
        for (const space of [budi, sari]) await assert.rejects(removeSpace(system().ctx, space, { withoutBackup: true }), /belum selesai/, `step ${stopAt}`);
      }
      if (from && stored(sari).some(({ arriving }) => arriving !== undefined)) {
        await removeSpace(system().ctx, sari, { withoutBackup: true });
        assert.deepEqual([Object.keys(world.databases).sort(), readDatabases(spacePaths(env.paths, budi)).length], [["toko_db", "toko_lama"], 1]);
        return;
      }
      assert.ok(world.databases.toko_db && world.databases.toko_lama, `step ${stopAt}`);
    }
    assert.fail("no step left a copy behind");
  });

  it("a previous database whose time is over is dropped once, in the space where it counts", async () => {
    await start();
    await updateDatabases(own(budi), (list) => list.map((item) => ({ ...item, previous: item.previous.map((old) => ({ ...old, until: "2020-01-01T00:00:00.000Z" })) })));
    const { ctx } = system((cmd, args) => (cmd === "systemctl" && args[0] === "restart" ? { status: 1, stdout: "", stderr: "x" } : undefined));
    await assert.rejects(moveApp(ctx, "toko", sari), HALFWAY);
    await dropExpired(own(budi));
    assert.ok(world.databases.toko_lama);
    await dropExpired(own(sari));
    assert.equal(world.databases.toko_lama, undefined);
    assert.ok(world.databases.toko_db);
    await move(sari);
    assert.deepEqual([homes(), readDatabases(spacePaths(env.paths, sari)).find(({ id }) => id === "dtoko0001")?.previous], [[sari], []]);
  });

  it("a write of app.json that fails takes the copy back at once", async () => {
    await start();
    const before = stored(sari);
    const { renameSync } = fs;
    mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
      if (to.endsWith("app.json")) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      renameSync(from, to);
    });
    await assert.rejects(moveApp(system().ctx, "toko", sari), /tidak dapat dipindahkan karena ada masalah di server/);
    mock.restoreAll();
    assert.deepEqual([homes(), stored(sari)], [[budi], before]);
  });

  it("an app of the same name that is registered in the target later does not bring a copy back", async () => {
    const database = await toko();
    await updateDatabases(own(sari), () => [{ ...database, arriving: { app: "toko", from: budi } }]);
    assert.deepEqual([homes(), stored(sari).length], [[budi], 1], "written while it did not count");
    await updateDatabases(own(budi), (list) => list.map((item) => ({ ...item, links: [] })));
    await removeApp(system().ctx, "toko", { purge: true });
    createAppAccount(system().ctx, "toko", { space: sari });
    assert.deepEqual(homes(), [budi]);
    await pruneDatabases(own(sari));
    assert.deepEqual([stored(sari), changes], [[], []]);
  });

  it("a database that came with an app whose move is unfinished can go on with another app", async () => {
    const database = await toko();
    const { ctx } = system((cmd, args) => (cmd === "systemctl" && args[0] === "restart" ? { status: 1, stdout: "", stderr: "x" } : undefined));
    await assert.rejects(moveApp(ctx, "toko", sari), HALFWAY);
    // As if the last step of taking the mark away had not been reached.
    await ship("kasir", sari, 4302);
    fs.writeFileSync(spacePaths(env.paths, sari).databases, JSON.stringify({ version: 1, databases: [{ ...database, links: [linkOf("kasir")], arriving: { app: "toko", from: budi } }] }));
    fs.writeFileSync(appPaths(env.paths, "toko").env, "");
    assert.deepEqual(homes(), [sari]);
    await move(tono, "kasir");
    assert.deepEqual([homes(), stored(sari)], [[tono], []]);
    await move(sari);
    assert.deepEqual([homes(), stored(sari), stored(tono)], [[tono], [], [{ ...database, links: [linkOf("kasir")] }]]);
  });

  it("who asks all spaces at the moment of the write still finds it", async () => {
    // Of somebody else's record for the database of main, in a space that is read after the one it goes to.
    const connection = made("utama", "u_333333333333");
    await updateDatabases(system().ctx, () => [record({ id: "dutama001", name: "utama", connection, links: [] })]);
    await ship("toko", sari, 4301);
    const other = record({ id: "dlain0001", origin: "connected", connectionLimit: null, connection });
    await updateDatabases(own(sari), () => [other]);
    const [from, to] = [sari, budi].map((space) => spacePaths(env.paths, space).databases);
    const { readFileSync } = fs;
    let moved = false;
    mock.method(fs, "readFileSync", (/** @type {string} */ file, /** @type {any} */ options) => {
      if (moved || file !== from) return readFileSync(file, options);
      moved = true;
      const app = appPaths(env.paths, "toko").registration;
      fs.writeFileSync(String(to), JSON.stringify({ version: 1, databases: [other] }));
      fs.writeFileSync(app, JSON.stringify({ ...JSON.parse(readFileSync(app, "utf8")), space: budi }));
      fs.writeFileSync(String(from), JSON.stringify({ version: 1, databases: [] }));
      return readFileSync(file, options);
    });
    assert.throws(() => refuseShared(system().ctx, connection), /masih dipakai melalui koneksi lain/);
    assert.equal(moved, true);
  });
});

describe("disk and backups of what moves", () => {
  it("its size and that of the ones before count for the target, and for a space from then on", async () => {
    await toko();
    const { ctx } = system();
    const options = (/** @type {string[]} */ args) => (args.includes("du") ? { status: 0, stdout: `${10 * 1024}\ttotal\n`, stderr: "" } : undefined);
    const look = () => system((_cmd, args) => options(args)).ctx;
    sizes = { u_aaaabbbbcccc: 130, u_ddddeeeeffff: 5 };
    // 10 MB for the app; the target has no folder, so nothing.
    await updateSpace(ctx, sari, { limits: { memoryMb: 200, diskMb: 144 } });
    assert.equal((await planMove(look(), "toko", sari)).diskOk, false);
    await assert.rejects(moveApp(look(), "toko", sari), /jatah disk ruang tujuan tidak cukup untuk aplikasi ini beserta databasenya/);
    await updateSpace(ctx, sari, { limits: { memoryMb: 200, diskMb: 145 } });
    assert.equal((await planMove(look(), "toko", sari)).diskOk, true);
    sizes = null;
    await assert.rejects(planMove(look(), "toko", sari), /ukuran database aplikasi ini tidak dapat dibaca, jadi .*layanan database.*jatah disk ruang tujuan/);
    sizes = { u_aaaabbbbcccc: 130, u_ddddeeeeffff: 5 };
    await moveApp(look(), "toko", sari);
    const used = () => Object.fromEntries(readSpaceUsage(system().ctx).map(({ space, diskMb }) => [space, diskMb]));
    assert.deepEqual([used()[budi], used()[sari]], [0, 145]);
  });

  it("sizes that are known go along when the service is down; the target counts them, the source no more", async () => {
    await toko();
    const look = () => system((_cmd, args) => (args.includes("du") ? { status: 0, stdout: "0\ttotal\n", stderr: "" } : undefined)).ctx;
    sizes = { u_aaaabbbbcccc: 130, u_ddddeeeeffff: 5 };
    await measureDisk(look(), budi);
    sizes = null;
    await moveApp(look(), "toko", sari);
    const used = () => Object.fromEntries(readSpaceUsage(system().ctx).map(({ space, diskMb }) => [space, diskMb]));
    assert.deepEqual([used()[budi], used()[sari]], [0, 135]);
    // The one that answers counts as it is now, the other one as it was.
    sizes = { u_aaaabbbbcccc: 40 };
    await measureDisk(look(), sari);
    assert.equal(used()[sari], 45);
  });

  it("the night measures again when it dropped a database, so the use is right in the morning; otherwise once", async () => {
    await toko();
    sizes = { u_aaaabbbbcccc: 130, u_ddddeeeeffff: 5 };
    const night = async () => {
      const fake = system((_cmd, args) => (args.includes("du") ? { status: 0, stdout: "0\ttotal\n", stderr: "" } : undefined));
      await backupAllSpaces(fake.ctx, { waitMs: 0 });
      return [fake.calls.filter((line) => line.includes(" du ")).length, readSpaceUsage(system().ctx).find(({ space }) => space === budi)?.diskMb];
    };
    assert.deepEqual(await night(), [1, 135]);
    await updateDatabases(own(budi), (list) => list.map((item) => ({ ...item, previous: item.previous.map((old) => ({ ...old, until: "2020-01-01T00:00:00.000Z" })) })));
    assert.deepEqual(await night(), [2, 130]);
    assert.equal(world.databases.toko_lama, undefined);
  });

  it("the refusal of a full space names what databases of before take, and when the next one goes", async () => {
    const first = await toko();
    const old = first.previous[0]?.connection;
    assert.ok(old);
    const ctx = system((_cmd, args) => (args.includes("du") ? { status: 0, stdout: "0\ttotal\n", stderr: "" } : undefined)).ctx;
    await updateSpace(ctx, budi, { limits: { memoryMb: 200, diskMb: 100 } });
    sizes = { u_aaaabbbbcccc: 90, u_ddddeeeeffff: 20, u_777777777777: 7 };
    const refusal = async (/** @type {Database["previous"]} */ previous) => {
      await updateDatabases(own(budi), (list) => list.map((item) => ({ ...item, previous })));
      await measureDisk(ctx, budi);
      try {
        checkDiskQuota(ctx, budi);
      } catch (error) {
        return /** @type {Error} */ (error).message;
      }
      return "";
    };
    const other = made("toko_tua", "u_777777777777");
    const later = [{ connection: old, until: "2099-02-03T04:00:00.000Z" }, { connection: other, until: "2099-01-02T03:00:00.000Z" }];
    assert.match(await refusal(later), /terpakai 117 MB dari jatah 100 MB.*27 MB di antaranya.*database sebelumnya.*berikutnya dihapus otomatis.*2099-01-02.*[Ss]ementara itu, pengelola server dapat menambah jatah/);
    // One that is over stays only while an app has its user, so it has no date.
    const over = await refusal([{ connection: old, until: "2020-01-01T00:00:00.000Z" }]);
    assert.match(over, /20 MB di antaranya.*database sebelumnya/);
    assert.doesNotMatch(over, /20\d\d-\d\d-\d\d/);
    sizes = { u_aaaabbbbcccc: 120 };
    assert.doesNotMatch(await refusal([]), /database sebelumnya/);
  });

  it("a size in the target that cannot be read refuses the plan and the move, unless the target has no limit", async () => {
    await ship("toko", budi, 4301);
    await updateDatabases(own(sari), () => [record({ links: [] })]);
    sizes = null;
    assert.equal((await planMove(system().ctx, "toko", sari)).diskOk, true);
    await updateSpace(system().ctx, sari, { limits: { memoryMb: 200, diskMb: 5000 } });
    const what = /^ukuran database di ruang tujuan tidak dapat dibaca, jadi .*[Pp]engelola server.*layanan database.*jatah disk ruang tujuan/;
    for (const work of [planMove, moveApp]) {
      await assert.rejects(work(system().ctx, "toko", sari), (/** @type {Error} */ e) => what.test(e.message) && !/coba lagi nanti|Sari|toko_db/.test(e.message) && !e.message.includes(sari));
    }
    sizes = { u_aaaabbbbcccc: 1 };
    assert.equal((await planMove(system().ctx, "toko", sari)).diskOk, true);
  });

  it("the old storage keeps the backups: no alert, no missing database, and not offered as unknown", async () => {
    await toko();
    for (const space of [budi, sari]) connectBackup(space);
    writeBackupState(spacePaths(env.paths, budi), { lastRun: null, apps: {}, databases: { dtoko0001: SUCCESS } });
    const plan = await planMove(system().ctx, "toko", sari);
    assert.equal(plan.backups, "kept-at-old");
    assert.match(plan.notes.join("\n"), /Cadangan database yang sudah ada tetap di penyimpanan ruang asal[^\n]*Cadangan pertama di ruang tujuan/);
    await move(sari);

    const health = (/** @type {string} */ space) => databaseHealth({ ...system().ctx, spaces: [space] }).backups;
    assert.deepEqual([health(budi), health(sari).map(({ id, at }) => [id, at])], [[], [["dtoko0001", null]]]);
    const overview = (/** @type {string} */ space) => /** @type {any} */ (backupOverview(own(space)));
    assert.deepEqual([overview(budi).databases, overview(budi).removed, overview(sari).databases[0].last], [undefined, undefined, null]);
    const key = `spaces/${budi}/databases/dtoko0001/2026-12-24T19-00-00Z.tar.gz.spb`;
    const s3 = /** @type {any} */ (() => ({ listObjects: async (/** @type {string} */ prefix) => [{ key, size: 5, lastModified: "" }].filter((item) => item.key.startsWith(prefix)) }));
    const terminal = { ...own(budi), s3, isTerminal: true };
    assert.deepEqual(await foundDatabases(terminal), []);
    // Removed there without ever having had a backup, it is lost but for these.
    const list = fs.readFileSync(spacePaths(env.paths, sari).databases, "utf8");
    fs.rmSync(spacePaths(env.paths, sari).databases);
    assert.deepEqual((await foundDatabases(terminal)).map(({ id, count }) => [id, count]), [["dtoko0001", 1]]);
    fs.writeFileSync(spacePaths(env.paths, sari).databases, list);
    assert.throws(() => requireReachable(terminal, "dtoko0001"), /tidak ditemukan/);
    // Back again they are its backups as before.
    await move(budi);
    assert.equal((await listDatabaseBackups({ ...own(budi), s3 }, "dtoko0001")).length, 1);
  });
});

describe("an app that has the values of a database of another space", () => {
  const PAST = "2020-01-01T00:00:00.000Z";
  const old = () => ({ connection: made("toko_lama", "u_ddddeeeeffff"), until: PAST });
  /** The nightly run of one space. */
  const night = async (/** @type {string} */ space) => {
    const fake = system();
    await pruneDatabases(inSpace(fake.ctx, space));
    return fake;
  };
  const wholeWorld = () => Object.keys(world.databases).sort();
  /** The app toko runs, without a link, on a database that is over in budi, and is in sari. */
  async function moved() {
    await ship("toko", budi, 4301);
    await updateDatabases(own(budi), () => [record({ links: [], previous: [old()] })]);
    setEnv("toko", old().connection);
    await move(sari);
  }

  it("the night does not drop what the app still uses after its move; the view says so without a name", async () => {
    await moved();
    const { logs } = await night(budi);
    assert.deepEqual(wholeWorld(), ["toko_db", "toko_lama"], logs.join("\n"));
    const view = get(own(budi), "dtoko0001");
    assert.deepEqual(view.previous.map(({ database, keptFor }) => [database, keptFor]), [["toko_lama", []]]);
    assert.equal(view.unlinkedUsers, undefined);
    assert.ok(logs.some((line) => /toko_lama, tidak dihapus: .*aplikasi lain di server ini/.test(line)), logs.join("\n"));
    const terminal = system();
    await main(["db", "previous", "toko", "--space", budi], terminal.ctx);
    assert.match(terminal.logs.join("\n"), /masa simpannya habis; tetap disimpan selama aplikasi lain di server ini masih menyebut penggunanya/);
    // An app of its own space beside it is named, the other one is not.
    await ship("kasir", budi, 4302);
    setEnv("kasir", old().connection);
    assert.deepEqual(get(own(budi), "dtoko0001").previous[0]?.keptFor, ["kasir"]);
    fs.writeFileSync(appPaths(env.paths, "kasir").env, "");
    fs.writeFileSync(appPaths(env.paths, "toko").env, "");
    await night(budi);
    assert.deepEqual(wholeWorld(), ["toko_db"]);
  });

  it("a variables file that cannot be read counts as use; the name of a user alone, which everybody can see, does not", async () => {
    await moved();
    const file = appPaths(env.paths, "toko").env;
    fs.rmSync(file);
    fs.mkdirSync(file);
    await night(budi);
    assert.ok(world.databases.toko_lama);
    fs.rmdirSync(file);
    fs.writeFileSync(file, "NAMA=u_ddddeeeeffff\n");
    await night(budi);
    assert.equal(world.databases.toko_lama, undefined);
  });

  it("an app of which the space cannot be read counts too", async () => {
    await moved();
    fs.writeFileSync(appPaths(env.paths, "toko").registration, "{rusak");
    await night(budi);
    assert.ok(world.databases.toko_lama);
  });

  it("every drop refuses, also of a database that is thought to be empty", async () => {
    await moved();
    for (const options of [{}, { onlyEmpty: true }]) assert.throws(() => dropDatabase(own(budi), old().connection, options), /masih dipakai aplikasi lain di server ini/);
    assert.deepEqual(changes, []);
  });

  it("removing the database is refused before anything changes, without naming the app or its space; the journal has the app", async () => {
    await moved();
    const before = stored(budi);
    const fake = system();
    const ctx = inSpace(fake.ctx, budi);
    for (const work of [async () => checkRemoval(ctx, { id: "dtoko0001", name: "toko" }), () => removeDatabase(ctx, { id: "dtoko0001", name: "toko" })]) {
      await assert.rejects(work, (/** @type {Error} */ e) => /database "toko_lama" masih dipakai aplikasi lain di server ini/.test(e.message) && !/Sari|aplikasi toko/.test(e.message) && !e.message.includes(sari));
    }
    assert.deepEqual([stored(budi), changes], [before, []]);
    assert.ok(fake.inputs.some((text) => /toko_lama.*: toko/.test(text)), fake.inputs.join("\n"));
    assert.doesNotMatch([...fake.logs, ...fake.inputs].join("\n"), /sandi-/);
    fs.writeFileSync(appPaths(env.paths, "toko").env, "");
    await removeDatabase(ctx, { id: "dtoko0001", name: "toko" });
    assert.deepEqual(wholeWorld(), []);
  });

  it("removing the space is refused before its apps are gone", async () => {
    await moved();
    createAppAccount(system().ctx, "kasir", { space: budi });
    await assert.rejects(removeSpace(system().ctx, budi, { withoutBackup: true }), /Database "toko" masih dipakai melalui koneksi lain atau oleh aplikasi lain di server ini/);
    assert.deepEqual([ownerOf(env.paths, "kasir"), wholeWorld()], [budi, ["toko_db", "toko_lama"]]);
  });

  it("a restore that was cut off keeps its new database while that app has it, and so does an empty one before it", async () => {
    await ship("toko", budi, 4301);
    const next = made("toko_baru", "u_444444444444");
    const switching = { ...next, kind: /** @type {const} */ ("restore"), maker: null, made: true };
    await updateDatabases(own(budi), () => [record({ links: [], switching })]);
    setEnv("toko", next);
    await move(sari);
    await finishSwitches(own(budi));
    const [after] = readDatabases(spacePaths(env.paths, budi));
    assert.deepEqual([after?.previous.map(({ connection }) => connection.database), after?.switching, wholeWorld()], [["toko_baru"], null, ["toko_baru", "toko_db"]]);
    // The switch to another one went through; the one before has no tables.
    world.databases.toko_baru = { owner: next.user, tables: 0 };
    const now = made("toko_akhir", "u_555555555555");
    await updateDatabases(own(budi), () => [record({ links: [], connection: now, previous: [{ connection: next, until: "2099-01-01T00:00:00.000Z" }], switching: { ...now, kind: "restore", maker: null, made: true } })]);
    await finishSwitches(own(budi));
    assert.ok(world.databases.toko_baru);
    assert.equal(readDatabases(spacePaths(env.paths, budi))[0]?.previous.length, 1);
  });

  it("the plan knows every database of a record: before, being filled, and to go back to", async () => {
    await ship("toko", budi, 4301);
    await ship("kasir", budi, 4302);
    const [next, back, older] = [made("baru", "u_444444444444"), made("balik", "u_555555555555"), made("tua", "u_666666666666")];
    const until = "2099-01-01T00:00:00.000Z";
    const database = record({ previous: [old()], switching: { ...next, kind: "restore", maker: null, made: true, back: { connection: back, previous: [{ connection: older, until }] } } });
    for (const connection of [old().connection, next, back, older]) {
      await updateDatabases(own(budi), () => [{ ...database, links: [] }]);
      for (const app of ["toko", "kasir"]) fs.writeFileSync(appPaths(env.paths, app).env, "");
      setEnv("toko", connection);
      assert.match((await planMove(system().ctx, "toko", sari)).notes.join("\n"), /tidak ikut pindah[^\n]*: toko\./, connection.database);
      await updateDatabases(own(budi), () => [database]);
      setEnv("kasir", connection);
      await assert.rejects(planMove(system().ctx, "toko", sari), /juga dipakai aplikasi kasir tanpa tautan/, connection.database);
    }
  });
});

describe("a move that a version without databases went on with", () => {
  /** Cut off right after app.json was written; then that version deployed the app, and only took `moving_from` away. @param {boolean} marked */
  async function finishedByOther(marked) {
    const database = await toko();
    const text = JSON.stringify({ version: 1, databases: [{ ...database, ...(marked && { arriving: { app: "toko", from: budi } }) }] });
    fs.writeFileSync(spacePaths(env.paths, sari).databases, text);
    writeMove(env.paths, "toko", { from: budi, to: sari, unlink: false });
    endMove(env.paths, "toko");
    return database;
  }

  for (const marked of [true, false]) {
    for (const order of ["source", "target"]) {
      it(`the record of the app stays and is repaired, the other one goes, and nothing is dropped; ${marked ? "with" : "without"} the mark, ${order} first`, async () => {
        const database = await finishedByOther(marked);
        assert.equal(readDatabases(spacePaths(env.paths, sari)).length, 1, "it counts where its app is");
        assert.equal(lockedVariables(spacePaths(env.paths, sari), "toko").size, 3);
        for (const space of order === "source" ? [budi, sari] : [sari, budi]) await pruneDatabases(own(space));
        assert.deepEqual([stored(budi), stored(sari), changes], [[], [database], []]);
      });
    }
  }

  it("also when the app was unlinked in its new space meanwhile", async () => {
    await finishedByOther(false);
    await updateDatabases(own(sari), (list) => list.map((item) => ({ ...item, links: [] })));
    await pruneDatabases(own(budi));
    assert.deepEqual([homes(), stored(budi), changes], [[sari], [], []]);
  });

  it("the one left behind stays while it has a database that the other does not know; the journal says so, without a password", async () => {
    const [next, back, older] = [made("baru", "u_444444444444"), made("balik", "u_555555555555"), made("tua", "u_666666666666")];
    const until = "2099-01-01T00:00:00.000Z";
    /** @type {((item: Database) => Partial<Database>)[]} */
    const later = [
      // Restored there: it uses a new one, and the one of before is in `previous`.
      (item) => ({ connection: next, previous: [...item.previous, { connection: item.connection, until }] }),
      (item) => ({ previous: [...item.previous, { connection: older, until }] }),
      () => ({ switching: { ...next, kind: "restore", maker: null, made: true } }),
      (item) => ({ switching: { ...item.connection, kind: "restore", maker: null, made: true, back: { connection: back, previous: [] } } }),
      (item) => ({ switching: { ...item.connection, kind: "restore", maker: null, made: true, back: { connection: item.connection, previous: [{ connection: older, until }] } } }),
    ];
    for (const [index, change] of later.entries()) {
      if (index === 0) await finishedByOther(false);
      const [item] = stored(sari);
      const left = { ...item, ...change(item) };
      fs.writeFileSync(spacePaths(env.paths, budi).databases, JSON.stringify({ version: 1, databases: [left] }));
      const fake = system();
      await dropStrays(inSpace(fake.ctx, budi));
      assert.deepEqual(stored(budi), [left], String(index));
      const lines = fake.inputs.filter((text) => text.includes("dtoko0001"));
      assert.equal(lines.length, 1, `${index}: ${fake.inputs.join("")}`);
      assert.match(String(lines[0]), /baru|balik|tua/);
      assert.doesNotMatch([...fake.inputs, ...fake.logs].join(""), /sandi-/);
      // Known in both: it goes, also when only the password is another one.
      const known = { ...left, connection: { ...left.connection, password: "sandi-lain" } };
      fs.writeFileSync(spacePaths(env.paths, sari).databases, JSON.stringify({ version: 1, databases: [known] }));
      await dropStrays(own(budi));
      assert.deepEqual(stored(budi), [], String(index));
      fs.writeFileSync(spacePaths(env.paths, sari).databases, JSON.stringify({ version: 1, databases: [item] }));
    }
  });

  it("a record of the same id is only taken away when the other space has it, and can be read", async () => {
    await finishedByOther(false);
    const file = spacePaths(env.paths, sari).databases;
    fs.writeFileSync(file, "{rusak");
    await pruneDatabases(own(budi));
    assert.equal(stored(budi).length, 1);
    fs.rmSync(file);
    await pruneDatabases(own(budi));
    assert.equal(stored(budi).length, 1);
  });
});

describe("errors and writes of a move", () => {
  const damaged = async () => {
    await toko();
    const { ctx } = system((cmd, args) => (cmd === "systemctl" && args[0] === "restart" ? { status: 1, stdout: "", stderr: "x" } : undefined));
    await assert.rejects(moveApp(ctx, "toko", sari), HALFWAY);
    fs.writeFileSync(spacePaths(env.paths, budi).databases, "{rusak");
  };

  it("a deployment that cannot finish the move says so without the cause, which goes to the journal", async () => {
    await damaged();
    const fake = system();
    await deploy({ ...fake.ctx, name: "toko", sha: "abcdef9", archive: makeArchive(env.root, nodeManifest("toko", { port: 4301, domains: [] }), NODE_FILES), dns: false });
    const line = fake.logs.find((text) => text.includes("belum selesai dicatat")) ?? "";
    assert.match(line, /Jalankan pemindahan sekali lagi/);
    assert.ok(!line.includes(budi) && !line.includes(env.root) && !/databases\.json/.test(line), line);
    assert.ok(fake.inputs.some((text) => text.includes("toko") && text.includes("daftar database rusak")), fake.inputs.join("\n"));
  });

  it("removing the app stops before anything is gone, without the path of the other space", async () => {
    await damaged();
    const fake = system();
    await assert.rejects(removeApp(fake.ctx, "toko", { purge: false }), (/** @type {Error} */ e) => /pemindahan aplikasi ini belum selesai/.test(e.message) && !e.message.includes(budi) && !e.message.includes(env.root));
    assert.equal(ownerOf(env.paths, "toko"), sari);
    assert.ok(fake.inputs.some((text) => text.includes("daftar database rusak")), fake.inputs.join("\n"));
  });

  it("an app.json that changes while a list is changed neither loses nor doubles a record", async () => {
    await toko();
    await updateDatabases(own(budi), (list) => {
      writeMove(env.paths, "toko", { from: budi, to: sari, unlink: false });
      return list;
    });
    assert.equal(stored(budi).length, 1);
    await updateDatabases(own(budi), (list) => {
      writeMove(env.paths, "toko", { from: sari, to: budi, unlink: false });
      return list;
    });
    assert.equal(stored(budi).length, 1);
  });
});
