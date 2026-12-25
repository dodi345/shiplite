// @ts-check
// What the monitor asks every minute about database services and databases (lib/db-health.js). The answers of systemd, the
// journal, and the servers have the form of the real ones; the proof with a real OOM kill is in the report of the release.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { updateDatabases } from "../lib/databases.js";
import { healthReport, serviceUnits } from "../lib/db-health.js";
import { createSpace, inSpace, spacePaths, updateSpace } from "../lib/spaces.js";
import { createTestEnv, fakeSystem } from "./helpers.js";

/** @typedef {import("../lib/databases.js").Database} Database */
/** @typedef {import("../lib/system.js").RunResult} RunResult */

const PASSWORD = "Sangat-Rahasia-42";
const OOM = "fe6faa94e7774663a0da52717891d8ef";
const RESTART = "5eb03494b6584870a536b337290809b3";
const PG = "postgresql@16-main.service";
const MARIA = "mariadb.service";
const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });

/** @type {ReturnType<typeof createTestEnv>} */
let env;
let budi = "";
beforeEach(async () => {
  env = createTestEnv();
  budi = (await createSpace({ paths: env.paths, sys: fakeSystem().sys }, { name: "Budi", limits: null })).id;
  put("etc/postgresql/16/main/postgresql.conf", "# port = 1\nport = 5432\t\t\t\t# (change requires restart)\n");
});
afterEach(() => env.cleanup());

/** @param {string} file @param {string} text */
function put(file, text) {
  fs.mkdirSync(path.dirname(path.join(env.root, file)), { recursive: true });
  fs.writeFileSync(path.join(env.root, file), text);
}

const OURS = { engine: "postgres", host: "127.0.0.1", port: 5432, database: "toko", user: "u_aaaaaaaaaaaa", password: PASSWORD, tls: "off", ca: null, options: "" };
const THEIRS = { ...OURS, host: "db.example.test", port: 6432, user: "pemilik" };
/** @param {Record<string, unknown>} [over] @returns {Database} */
const record = (over) =>
  /** @type {any} */ ({ id: "dtoko0001", name: "toko", origin: "created", connection: OURS, backup: false, connectionLimit: 15, createdAt: "2026-12-24T00:00:00.000Z", links: [], previous: [], pending: null, ...over });
const maria = (/** @type {Record<string, unknown>} */ over = {}) => record({ id: "dmaria001", name: "blog", connection: { ...OURS, engine: "mariadb", port: 3306, user: "u_bbbbbbbbbbbb" }, ...over });
const outside = (/** @type {Record<string, unknown>} */ over = {}) => record({ id: "dluar0001", name: "luar", origin: "connected", connection: THEIRS, connectionLimit: null, ...over });

/** @param {Database[]} databases @param {string} [space] */
const store = (databases, space = "main") => updateDatabases(inSpace({ paths: env.paths, sys: fakeSystem().sys }, space), () => databases);

/** A server; every test changes what it needs. */
function server() {
  const box = {
    /** unit → [ActiveState, MemoryCurrent] @type {Record<string, [string, string]>} */
    units: { [PG]: ["active", "52428800"], [MARIA]: ["active", "104857600"] },
    /** What systemd wrote since the start of the server. @type {{ id: string, unit: string }[]} */
    journal: [],
    /** How many of the oldest entries the journal has thrown away. */
    lost: 0,
    /** user → open connections; null = the server does not answer @type {Record<string, number> | null} */
    connections: { u_aaaaaaaaaaaa: 3, u_bbbbbbbbbbbb: 0 },
    /** Addresses that answer. */
    open: ["db.example.test 6432"],
    /** @type {string[]} */
    inputs: [],
    perl: /** @type {Partial<RunResult> | null} */ (null),
    /** How many addresses are asked before the time is over. */
    most: Infinity,
  };
  const fake = fakeSystem({
    runHook: (cmd, args, opts) => {
      if (cmd === "systemctl") {
        const asked = args.filter((arg) => arg.endsWith(".service"));
        return ok(asked.map((unit) => `Id=${unit}\nActiveState=${box.units[unit]?.[0] ?? "inactive"}\nMemoryCurrent=${box.units[unit]?.[1] ?? "[not set]"}\n`).join("\n"));
      }
      if (cmd === "journalctl") {
        const after = args.find((arg) => arg.startsWith("--after-cursor="))?.slice("--after-cursor=c".length);
        const from = Math.max(box.lost, after === undefined ? 0 : Number(after) + 1);
        return ok(box.journal.flatMap(({ id, unit }, i) => (i >= from && args.includes(`UNIT=${unit}`) ? [`${JSON.stringify({ __CURSOR: `c${i}`, UNIT: unit, MESSAGE_ID: id })}\n`] : [])).join(""));
      }
      if (cmd === "timeout") {
        const { connections } = box;
        if (connections === null) return { status: 124, stdout: "", stderr: "" };
        const input = /** @type {any} */ (opts)?.input ?? "";
        box.inputs.push(input);
        return ok(Object.entries(connections).flatMap(([user, open]) => (input.includes(`'${user}'`) ? [`${user}${args.includes("psql") ? "|" : "\t"}${open}\n`] : [])).join(""));
      }
      return undefined;
    },
    pipe: (cmd, _args, input) => {
      assert.equal(cmd, "perl");
      box.inputs.push(input);
      return box.perl ?? { stdout: input.split("\n").flatMap((line, i) => (line === "" || i >= box.most ? [] : [`${i} ${box.open.includes(line) ? 1 : 0}\n`])).join("") };
    },
  });
  /** @param {readonly (string | null)[]} [spaces] */
  const ask = (spaces = [null]) => healthReport({ paths: env.paths, sys: fake.sys, spaces });
  return { box, fake, ask };
}

describe("db-health", () => {
  it("runs no command on a server without databases, also when a service is installed", async () => {
    put("etc/postgresql/16/main/conf.d/shiplite.conf", "# shiplite: installation complete\n");
    const { ask, fake } = server();
    assert.deepEqual(await ask(), { backups: [], services: [], databases: [] });
    assert.deepEqual(fake.calls, []);
  });

  it("tells how the services and all databases are", async () => {
    await store([record(), outside()]);
    await store([maria()], budi);
    const { ask, fake } = server();
    assert.deepEqual(await ask(), {
      backups: [],
      services: [
        { engine: "postgres", running: true, memoryBytes: 52428800, oomKills: 0, restarts: 0 },
        { engine: "mariadb", running: true, memoryBytes: 104857600, oomKills: 0, restarts: 0 },
      ],
      databases: [
        { id: "dtoko0001", space: "main", name: "toko", origin: "created", engine: "postgres", reachable: null, connections: 3, limit: 15 },
        { id: "dluar0001", space: "main", name: "luar", origin: "connected", engine: "postgres", reachable: true, connections: null, limit: null },
        { id: "dmaria001", space: budi, name: "blog", origin: "created", engine: "mariadb", reachable: null, connections: 0, limit: 15 },
      ],
    });
    assert.ok(!fake.calls.join("\n").includes(PASSWORD) && !fake.calls.join("\n").includes("db.example.test"));
    // Every minute, so one of each.
    assert.deepEqual(fake.calls.map((call) => call.split(" ")[0]), ["systemctl", "journalctl", "timeout", "timeout", "perl"]);
  });

  it("only connected databases: no service, unless Shiplite installed one", async () => {
    await store([outside()]);
    const { ask, fake } = server();
    assert.deepEqual((await ask()).services, []);
    assert.deepEqual(fake.calls.map((call) => call.split(" ")[0]), ["perl"]);
    put("etc/mysql/mariadb.conf.d/90-shiplite.cnf", "# shiplite: installation complete\n");
    assert.deepEqual((await ask()).services.map(({ engine }) => engine), ["mariadb"]);
  });

  it("a service that is down: its databases are not known, and the rest of the answer is there", async () => {
    await store([record(), maria(), outside()]);
    for (const state of ["failed", "inactive", "activating", "deactivating"]) {
      const { ask, box, fake } = server();
      box.units[PG] = [state, "[not set]"];
      const { services, databases } = await ask();
      assert.deepEqual([services[0]?.running, services[0]?.memoryBytes, services[1]?.running], [false, null, true], state);
      assert.deepEqual(databases.map(({ connections, reachable }) => [connections, reachable]), [[null, null], [0, null], [null, true]]);
      assert.ok(!fake.calls.some((call) => call.includes("psql")));
    }
    // It runs, but does not answer.
    const { ask, box } = server();
    box.connections = null;
    assert.deepEqual((await ask()).databases.map(({ connections }) => connections), [null, null, null]);
  });

  it("the counters survive a restart of the service and a journal that throws away old entries", async () => {
    await store([record(), maria()]);
    const { ask, box } = server();
    const counts = async () => (await ask()).services.map(({ oomKills, restarts }) => [oomKills, restarts]);
    assert.deepEqual(await counts(), [[0, 0], [0, 0]]);
    box.journal.push({ id: OOM, unit: MARIA }, { id: RESTART, unit: MARIA }, { id: OOM, unit: "app@toko.service" });
    assert.deepEqual(await counts(), [[0, 0], [1, 1]]);
    box.units[MARIA] = ["active", "1000"];
    assert.deepEqual(await counts(), [[0, 0], [1, 1]]);
    box.lost = box.journal.length;
    assert.deepEqual(await counts(), [[0, 0], [1, 1]]);
    box.journal.push({ id: OOM, unit: PG }, { id: OOM, unit: MARIA });
    assert.deepEqual(await counts(), [[1, 0], [2, 1]]);
    assert.equal(fs.statSync(env.paths.databaseHealth).mode & 0o777, 0o600);
    box.lost = box.journal.length - 1;
    await store([maria()]);
    assert.deepEqual(await counts(), [[2, 1]]);
    // A broken file is a new start.
    fs.writeFileSync(env.paths.databaseHealth, "{");
    assert.deepEqual(await counts(), [[1, 0]]);
  });

  it("with another service all entries are read again, and no counter goes back", async () => {
    await store([maria()]);
    const { ask, box } = server();
    box.journal.push({ id: OOM, unit: MARIA }, { id: OOM, unit: MARIA }, { id: OOM, unit: PG });
    await ask();
    box.lost = 1;
    await store([record(), maria()]);
    assert.deepEqual((await ask()).services.map(({ oomKills }) => oomKills), [1, 2]);
  });

  it("only believes what systemd itself wrote: an app can write the same fields into the journal", async () => {
    await store([record()]);
    const { ask, fake } = server();
    await ask();
    assert.match(fake.calls.find((call) => call.startsWith("journalctl")) ?? "", / _PID=1 /);
  });

  it("who asks about one service only does not take the entries of the other away", async () => {
    await store([record()]);
    await store([maria()], budi);
    const { ask, box } = server();
    box.journal.push({ id: OOM, unit: PG });
    await ask();
    box.journal.push({ id: OOM, unit: PG }, { id: OOM, unit: MARIA });
    await ask([budi]);
    assert.deepEqual((await ask()).services.map(({ oomKills }) => oomKills), [2, 1]);
  });

  it("asks about each address once, and does not know more than it was told", async () => {
    const closed = outside({ id: "dluar0002", name: "tutup", connection: { ...THEIRS, port: 1 } });
    await store([outside(), closed]);
    await store([outside({ id: "dluar0003" })], budi);
    const { ask, box } = server();
    const reachable = async () => (await ask()).databases.map((database) => database.reachable);
    assert.deepEqual(await reachable(), [true, false, true]);
    assert.deepEqual(box.inputs, ["db.example.test 6432\ndb.example.test 1\n"]);
    for (const perl of [{ status: 127, stdout: "" }, { stdout: "" }]) {
      box.perl = perl;
      assert.deepEqual(await reachable(), [null, null, null]);
    }
    // One that could not be asked about, beside one that could.
    box.perl = { stdout: "1 1\n" };
    assert.deepEqual(await reachable(), [null, true, null]);
  });

  it("those that were not asked in time come first in the next round, also when only a member asks in between", async () => {
    const far = (/** @type {number} */ n) => outside({ id: `dluar000${n}`, name: `luar${n}`, connection: { ...THEIRS, port: n } });
    await store([far(1), far(2), far(3)]);
    await store([far(4)], budi);
    const { ask, box } = server();
    const line = (/** @type {number} */ n) => `db.example.test ${n}\n`;
    box.perl = { stdout: "0 1\n2 0\n" };
    assert.deepEqual((await ask()).databases.map(({ reachable }) => reachable), [true, false, null, null]);
    box.perl = { stdout: "0 1\n" };
    await ask([budi]);
    await ask();
    box.perl = null;
    await ask();
    await ask();
    assert.deepEqual(box.inputs, [[1, 4, 2, 3], [4], [3, 4, 1, 2], [4, 1, 2, 3], [1, 4, 2, 3]].map((ports) => ports.map(line).join("")));
    // The counters of the services are in the same file.
    box.journal.push({ id: OOM, unit: PG });
    await store([record(), far(1)]);
    box.perl = { stdout: "" };
    assert.deepEqual((await ask()).services.map(({ oomKills }) => oomKills), [1]);
    box.lost = 1;
    assert.deepEqual((await ask()).services.map(({ oomKills }) => oomKills), [1]);
  });

  it("the spaces take turns: many dead addresses of one do not keep the others waiting", async () => {
    const dead = Array.from({ length: 300 }, (_, i) => outside({ id: `d${String(i).padStart(8, "0")}`, name: `mati${i}`, connection: { ...THEIRS, port: i + 1 } }));
    await store(dead);
    await store([outside()], budi);
    const { ask, box } = server();
    box.most = 60;
    const asked = new Set();
    for (let round = 1; round <= 6; round++) {
      const { databases } = await ask();
      assert.equal(databases.find(({ space }) => space === budi)?.reachable, true, `round ${round}`);
      for (const { id, reachable } of databases) if (reachable !== null) asked.add(id);
    }
    // And all of the others were asked as well: 59 in each round.
    assert.equal(asked.size, 301);
  });

  it("the real program opens at most 20 ports at the same time, and ends after 10 seconds", async (t) => {
    if (spawnSync("perl", ["-e", "1"]).status !== 0) return t.skip("perl is missing");
    await store([outside()]);
    const { ask, fake } = server();
    await ask();
    const program = fake.calls.find((call) => call.startsWith("perl -e "))?.slice("perl -e ".length) ?? "";
    // Instead of a real address that never answers: the look-up hangs, and writes down that it runs.
    const log = path.join(env.root, "probes");
    const hang = `no warnings; BEGIN { require Socket; *Socket::getaddrinfo = sub { return if $_[0] eq 'fast'; open my $f, '>>', '${log}'; syswrite $f, "start\\n"; sleep 100 } }\n`;
    const started = performance.now();
    const child = spawn("perl", ["-e", hang + program]);
    child.stdin.end(Array.from({ length: 100 }, (_, i) => `slow ${i + 1}\n`).join(""));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(fs.readFileSync(log, "utf8").split("\n").length - 1, 20);
    const out = await child.stdout.toArray();
    const ms = performance.now() - started;
    const lines = out.join("").trimEnd().split("\n");
    assert.ok(ms > 9000 && ms < 13_000, `${ms} ms`);
    assert.ok(lines.length >= 40 && lines.length <= 60, String(lines.length));
    assert.ok(lines.every((line) => / 0$/.test(line)));
  });

  it("a member sees the databases of their spaces only, and no service", async () => {
    await store([record(), outside()]);
    await store([maria()], budi);
    const { ask } = server();
    const { services, databases } = await ask([budi]);
    assert.deepEqual([services, databases.map(({ id, connections }) => [id, connections])], [[], [["dmaria001", 0]]]);
    assert.deepEqual((await ask([])).databases, []);
  });

  it("leaves out what is being made or removed, and a space whose list cannot be read; a frozen space is not asked about", async () => {
    await store([record({ pending: OURS }), maria()]);
    await store([outside()], budi);
    await updateSpace({ paths: env.paths, sys: fakeSystem().sys }, budi, { frozen: true });
    const { ask, fake } = server();
    assert.deepEqual((await ask()).databases.map(({ id, reachable }) => [id, reachable]), [["dmaria001", null], ["dluar0001", null]]);
    assert.ok(!fake.calls.some((call) => call.startsWith("perl")));
    fs.writeFileSync(spacePaths(env.paths, budi).databases, "{");
    assert.deepEqual((await ask()).databases.map(({ id }) => id), ["dmaria001"]);
  });
});

describe("serviceUnits", () => {
  it("the cluster of PostgreSQL is the one with the port of the databases", () => {
    put("etc/postgresql/17/kedua/postgresql.conf", "port=5433\n");
    const units = (/** @type {any[]} */ ...databases) => serviceUnits(env.paths, databases).map(({ unit }) => unit);
    assert.deepEqual(units(record()), [PG]);
    assert.deepEqual(units(record({ connection: { ...OURS, port: 5433 } })), ["postgresql@17-kedua.service"]);
    // One for the service: the first that has databases.
    assert.deepEqual(units(record(), record({ connection: { ...OURS, port: 5433 } })), [PG]);
    assert.deepEqual(units(maria({ connection: { ...OURS, engine: "mysql", port: 3306 } })), ["mysql.service"]);
    assert.deepEqual(units(outside()), []);
    fs.rmSync(path.join(env.root, "etc/postgresql"), { recursive: true });
    assert.deepEqual(units(record()), [PG]);
  });
});
