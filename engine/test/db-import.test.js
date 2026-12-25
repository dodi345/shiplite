// @ts-check
// Import of existing data (lib/db-import.js) with the PostgreSQL of db-fake.js. The client programs are replaced by ones
// that keep what they are given; the converters have their own tests, and so do the commands (db-dump.test.js).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { gzipSync } from "node:zlib";
import { readDatabases, updateDatabases } from "../lib/databases.js";
import { copyFrom, dropUpload, importFile, importUpload } from "../lib/db-import.js";
import { deploy } from "../lib/deploy.js";
import { envValue } from "../lib/envfile.js";
import { DeployError } from "../lib/errors.js";
import { thisProcess } from "../lib/lock.js";
import { PANEL_NAME } from "../lib/panel.js";
import { appPaths, createAppAccount } from "../lib/registry.js";
import { createSpace, setFrozen, spacePaths } from "../lib/spaces.js";
import { emptyWorld, fakeServer, installClients, isHealthy } from "./db-fake.js";
import { createTestEnv, fakeSystem, makeArchive, NODE_FILES, nodeManifest } from "./helpers.js";

/** @typedef {import("../lib/databases.js").Connection} Connection */
/** @typedef {import("../lib/databases.js").Database} Database */

const ID = "dtoko0001";
const PASSWORD = "Lama".repeat(8);
const USER = "u_aaaabbbbcccc";
/** @type {Connection} */
const OLD = { engine: "postgres", host: "127.0.0.1", port: 5432, database: "toko", user: USER, password: PASSWORD, tls: "off", ca: null, options: "" };
/** @type {Connection} */
const SOURCE = { ...OLD, host: "db.example.test", database: "luar", user: "pemilik", password: "s@ndi-luar" };
const VARIABLES = /** @type {import("../lib/databases.js").Variable[]} */ ([
  { name: "DB_HOST", part: "host" },
  { name: "DB_DATABASE", part: "database" },
  { name: "DB_USERNAME", part: "user" },
  { name: "DB_PASSWORD", part: "password" },
]);
const UPLOAD = "0123456789abcdef0123456789abcdef";
const SQL = "SET client_encoding = 'UTF8';\nCREATE TABLE a (x int);\nALTER TABLE a OWNER TO budi;\nCOPY a (x) FROM stdin;\n1\n\\.\nCREATE TABLE b (x int);\nGRANT ALL ON a TO budi;\n";
const MYSQL = "-- MySQL dump 10.13  Distrib 8.4.0\n/*!40101 SET NAMES utf8mb4 */;\nCREATE TABLE `a` (`x` int);\n-- Dump completed on 2026-12-24\n";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {import("./db-fake.js").World} */
let world;
/** @type {string[]} */
let logs;
/** What went into a database, as SQL or as an archive. @type {string[]} */
let loaded;
/** @type {{ load: string | null, size: number, dump: string | null, during: () => unknown }} */
let trouble;
let budi = "";
beforeEach(async () => {
  env = createTestEnv();
  world = emptyWorld();
  logs = [];
  loaded = [];
  trouble = { load: null, size: 5 * 1024 ** 2, dump: null, during: () => {} };
  budi = (await createSpace({ paths: env.paths, sys: fakeSystem().sys }, { name: "Budi", limits: null })).id;
  installClients(env.root);
  world.databases.toko = { owner: USER, tables: 3 };
  world.users[USER] = { password: PASSWORD, limit: 15 };
});
afterEach(() => {
  mock.restoreAll();
  env.cleanup();
});

/** @param {Connection} next @param {string} text */
async function put({ database }, text) {
  await trouble.during();
  if (trouble.load !== null) throw new DeployError(trouble.load);
  loaded.push(text);
  /** @type {any} */ (world.databases[database]).tables = text.match(/CREATE TABLE/g)?.length ?? 0;
}
/** An archive that names its version, with a text behind it. @param {number} major @param {string} [text] */
function archive(major, text = "CREATE TABLE a; CREATE TABLE b;") {
  const int = (/** @type {number} */ value) => Buffer.from([0, value & 255, value >> 8, 0, 0]);
  const string = (/** @type {string} */ value) => Buffer.concat([int(value.length), Buffer.from(value)]);
  return Buffer.concat([Buffer.from("PGDMP"), Buffer.from([1, 15, 0, 4, 8, 1, 1]), ...[1, 1, 1, 1, 1, 1, 0].map(int), string("luar"), string("x"), string(`${major}.1`), Buffer.from(text)]);
}
const dumps = {
  databaseSize: async () => trouble.size,
  dumpDatabase: async (/** @type {unknown} */ _ctx, /** @type {string} */ _space, /** @type {Connection} */ { engine }, /** @type {string} */ file) => {
    if (trouble.dump !== null) throw new DeployError(trouble.dump);
    fs.writeFileSync(file, engine === "postgres" ? archive(16) : MYSQL);
    return { bytes: 100, tables: 2, warnings: ["satu peringatan"], format: "pg-archive", server: { product: "postgres", version: "16.4" } };
  },
  loadSql: async (/** @type {unknown} */ _ctx, /** @type {string} */ _space, /** @type {Connection} */ next, /** @type {AsyncIterable<Buffer>} */ source) => {
    const chunks = [];
    for await (const chunk of source) chunks.push(chunk);
    await put(next, Buffer.concat(chunks).toString("latin1"));
  },
  loadDatabase: async (/** @type {unknown} */ _ctx, /** @type {string} */ _space, /** @type {Connection} */ next, /** @type {string} */ file) => put(next, fs.readFileSync(file, "latin1")),
  archiveToSql: async (/** @type {unknown} */ _ctx, /** @type {string} */ _space, /** @type {string} */ _file, /** @type {string} */ output) => fs.writeFileSync(output, `SET transaction_timeout = 0;\n${SQL}`),
  countTables: async (/** @type {unknown} */ _ctx, /** @type {string} */ _space, /** @type {Connection} */ { database }) => world.databases[database]?.tables ?? 0,
  analyzeDatabase: async () => {},
  makesPublic: async (/** @type {unknown} */ _ctx, /** @type {string} */ _space, /** @type {string} */ file) => fs.readFileSync(file, "latin1").includes("SCHEMA public"),
  isEmptyTarget: async (/** @type {unknown} */ _ctx, /** @type {string} */ _space, /** @type {Connection} */ { database }) => world.databases[database]?.tables === 0,
};

function context() {
  const { sys } = fakeSystem();
  const { run } = sys;
  const server = fakeServer(env.paths, () => world);
  const own = { status: 0, stdout: `${process.getuid?.()}\n`, stderr: "" };
  sys.run = (cmd, args, opts) => (cmd === "id" && args[1] === `app-${PANEL_NAME}` ? own : (server.run(cmd, args, opts?.input ?? "") ?? run(cmd, args, opts)));
  sys.httpStatus = async () => (isHealthy(world, "kedai") ? 200 : 0);
  sys.log = (line) => logs.push(line);
  let ms = Date.parse("2026-12-24T03:00:00.000Z");
  sys.now = () => new Date(ms);
  sys.sleep = async (n) => void (ms += n);
  return { paths: spacePaths(env.paths, budi), sys, dumps: /** @type {any} */ (dumps), healthTimeoutMs: 5_000, stableMs: 0, workerStableMs: 0 };
}

const only = () => /** @type {Database} */ (readDatabases(spacePaths(env.paths, budi)).find(({ id }) => id === ID));
/** @param {Partial<Database>} [over] @returns {Database} */
const record = (over = {}) => ({
  id: ID, name: "toko", origin: "created", connection: OLD, backup: true, connectionLimit: 15, createdAt: "2026-12-24T00:00:00.000Z", links: [], previous: [], pending: null, ...over,
});
/** @param {Partial<Database>} [over] */
const store = (over) => updateDatabases(context(), () => [record(over)]);
async function linked() {
  createAppAccount({ paths: env.paths, sys: context().sys }, "kedai", { space: budi });
  fs.writeFileSync(appPaths(env.paths, "kedai").env, `DB_HOST=127.0.0.1\nDB_DATABASE=toko\nDB_USERNAME=${USER}\nDB_PASSWORD=${PASSWORD}\n`, { mode: 0o600 });
  await deploy({ ...context(), paths: env.paths, name: "kedai", sha: "abcdef1", archive: makeArchive(env.root, nodeManifest("kedai", { port: 4303 }), NODE_FILES), dns: false });
  await store({ links: [{ app: "kedai", variables: VARIABLES }] });
  logs = [];
}
const envDatabase = () => envValue(fs.readFileSync(appPaths(env.paths, "kedai").env, "utf8"), "DB_DATABASE");
/** @param {string | Buffer} content @param {string} [name] */
function write(content, name = "data.sql") {
  const file = path.join(env.root, name);
  fs.writeFileSync(file, content);
  return file;
}
const uploads = () => path.join(appPaths(env.paths, PANEL_NAME).shared, "uploads");
/** @param {string | Buffer} content */
function upload(content) {
  fs.mkdirSync(uploads(), { recursive: true });
  const file = path.join(uploads(), UPLOAD);
  fs.writeFileSync(file, content);
  return file;
}
function assertUntouched() {
  assert.deepEqual([Object.keys(world.databases), Object.keys(world.users)], [["toko"], [USER]]);
  assert.deepEqual([only().connection, only().previous, only().switching ?? null], [OLD, [], null]);
  assertClean();
}
const assertClean = () => assert.deepEqual(fs.existsSync(env.paths.backupTmp) ? fs.readdirSync(env.paths.backupTmp) : [], []);

describe("a file", () => {
  it("goes into a new database, which the apps then use; the old one is kept", async () => {
    await linked();
    const file = write(SQL);
    await importFile(context(), ID, file, { actor: "terminal" });
    const { connection, previous } = only();
    assert.deepEqual([connection.database, previous[0]?.connection, envDatabase(), isHealthy(world, "kedai")], ["toko_2", OLD, "toko_2", true]);
    assert.deepEqual(loaded, ["SET client_encoding = 'UTF8';\nCREATE TABLE a (x int);\n\nCOPY a (x) FROM stdin;\n1\n\\.\nCREATE TABLE b (x int);\n\n"]);
    assert.equal(logs.at(-1), "Impor selesai: 2 tabel. 2 baris pemilik dan hak akses dilewati.");
    assert.ok(fs.existsSync(file), "it is the owner's");
    for (const secret of [PASSWORD, connection.password]) assert.ok(!logs.join("\n").includes(secret));
    assertClean();
  });

  it("without tables before, and without apps: nothing is kept", async () => {
    /** @type {any} */ (world.databases.toko).tables = 0;
    await store();
    await importFile(context(), ID, write("CREATE TABLE a (x int);\n"));
    assert.deepEqual([only().connection.database, only().previous, Object.keys(world.databases)], ["toko_2", [], ["toko_2"]]);
    assert.equal(logs.at(-1), "Impor selesai: 1 tabel.");
  });

  it("is known by what is in it, not by its name", async () => {
    await store();
    const cases = /** @type {[string | Buffer, string][]} */ ([
      [gzipSync(SQL), "data.txt"],
      [`\ufeff${SQL}`, "bom.zip"],
      [archive(16), "data.sql"],
      [gzipSync(archive(16)), "data.sql.gz"],
      [archive(18), "data"],
    ]);
    fs.cpSync(path.join(env.root, "usr/lib/postgresql/16"), path.join(env.root, "usr/lib/postgresql/18"), { recursive: true });
    for (const [content, name] of cases) {
      await importFile(context(), ID, write(content, name));
      assert.match(logs.at(-1) ?? "", /^Impor selesai: 2 tabel\./, name);
      assertClean();
    }
    assert.ok(loaded[1]?.startsWith("SET client_encoding"), "without the mark");
    assert.deepEqual([loaded[2], loaded[3]], [archive(16).toString("latin1"), archive(16).toString("latin1")]);
    assert.ok(loaded[4]?.startsWith("\nSET client_encoding"), "as SQL, without what an older server does not know");
  });

  it("tells everything that was adapted", async () => {
    await store();
    await importFile(context(), ID, write("CREATE SCHEMA public;\nCREATE TABLE a (x int);\nALTER TABLE a OWNER TO b;\n\\connect lama\n"));
    assert.deepEqual(logs.slice(-2), ["1 perintah tentang server atau nama database lama dilewati.", "Impor selesai: 1 tabel. 1 baris pemilik dan hak akses dilewati, skema public yang sudah ada dipakai."]);
    assert.equal(loaded.at(-1), "CREATE SCHEMA IF NOT EXISTS public;\nCREATE TABLE a (x int);\n\n\n");
  });

  it("an archive that makes the schema public goes in as SQL, because every database has that schema", async () => {
    await store();
    await importFile(context(), ID, write(archive(16, "CREATE SCHEMA public; CREATE TABLE a;")));
    assert.ok(loaded[0]?.includes("COPY a (x) FROM stdin;"), "what archiveToSql wrote");
    assertClean();
  });

  it("that cannot be imported is refused with the reason, before anything is made", async () => {
    await store();
    const tar = Buffer.alloc(1024);
    tar.write("toc.dat");
    tar.write("ustar", 257);
    /** @type {[string | Buffer, RegExp][]} */
    const cases = [
      ["", /berkas impor itu kosong/],
      [gzipSync(""), /berkas impor itu kosong/],
      ["PK\x03\x04abc", /\.zip tidak dapat diimpor/],
      [gzipSync("PK\x03\x04abc"), /\.zip tidak dapat diimpor/],
      ["BZh91AY", /\.bz2/],
      [Buffer.from("\xfd7zXZ\0", "latin1"), /\.xz/],
      [Buffer.from("\x28\xb5\x2f\xfd", "latin1"), /\.zst/],
      ["SQLite format 3\0", /SQLite/],
      [tar, /arsip tar/],
      [gzipSync(gzipSync(SQL)), /dikompresi dua kali/],
      [Buffer.from(`\ufeff${SQL}`, "utf16le"), /UTF-16/],
      [Buffer.from(SQL, "utf16le"), /UTF-16/],
      ["\x7fELF\0\0\0", /jenis berkas ini tidak dikenal/],
      [MYSQL, /ekspor MySQL atau MariaDB, sedangkan database ini memakai PostgreSQL/],
      ["CREATE TABLE `a` (`x` int) ENGINE=InnoDB;\n", /ekspor MySQL atau MariaDB/],
      [gzipSync(SQL).subarray(0, 60), /rusak atau terpotong/],
      [`${SQL}\\! id\n`, /baris 9: perintah psql/],
      [`${SQL}CREATE TABLE c (`, /baris 9: berkas berakhir di tengah perintah/],
      [archive(18), /^DeployError: Alat PostgreSQL 18 belum terpasang\. Pengelola server/],
      [archive(19), /PostgreSQL 19 belum didukung/],
    ];
    for (const [content, message] of cases) {
      await assert.rejects(importFile(context(), ID, write(content)), (/** @type {Error} */ error) => error instanceof DeployError && message.test(String(error)) , String(message));
      assertUntouched();
    }
    assert.deepEqual(loaded, []);
  });

  it("of PostgreSQL is refused for a MariaDB, also as an archive", async () => {
    await store({ connection: { ...OLD, engine: "mariadb", port: 3306 } });
    const { sys, ...rest } = context();
    const { run } = sys;
    sys.run = (cmd, args, opts) => (cmd === "dpkg-query" ? { status: 0, stdout: "mariadb-server installed 1:10.11\n", stderr: "" } : run(cmd, args, opts));
    // The service is not what this is about, so only the text of the refusal counts when it gets that far.
    for (const content of [SQL, archive(16)]) await assert.rejects(importFile({ ...rest, sys }, ID, write(content)), /DeployError/);
    assert.deepEqual(loaded, []);
  });

  it("has to be a regular file", async () => {
    await store();
    const link = path.join(env.root, "tautan");
    fs.symlinkSync(write(SQL), link);
    const pipe = path.join(env.root, "pipa");
    spawnSync("mkfifo", [pipe]);
    await assert.rejects(importFile(context(), ID, link), /bukan tautan/);
    for (const file of [pipe, env.root, "/dev/zero"]) await assert.rejects(importFile(context(), ID, file), /harus berkas biasa/);
    await assert.rejects(importFile(context(), ID, path.join(env.root, "tidak-ada")), /tidak ditemukan/);
    assertUntouched();
  });

  it("that does not load, has no tables, or does not suit the app: the app keeps its database", async () => {
    await linked();
    trouble.load = "isinya tidak dapat dimasukkan ke database: Galat pertama di baris 3.";
    await assert.rejects(importFile(context(), ID, write(SQL)), /baris 3/);
    assertUntouched();
    trouble.load = null;
    await assert.rejects(importFile(context(), ID, write("SELECT 1;\n")), /tidak ada satu tabel pun/);
    assertUntouched();
    world.sick.kedai = ["toko_2"];
    await assert.rejects(importFile(context(), ID, write(SQL)), /Nilai lama dikembalikan/);
    assertUntouched();
    assert.deepEqual([envDatabase(), isHealthy(world, "kedai")], ["toko", true]);
  });

  it("that changes while it is imported is refused", async () => {
    await store();
    const file = write(SQL);
    const { dumps: programs, ...rest } = context();
    const loadSql = async (/** @type {any[]} */ ...args) => {
      fs.truncateSync(file, 10);
      return programs.loadSql(...args);
    };
    await assert.rejects(importFile({ ...rest, dumps: { ...programs, loadSql } }, ID, file), /berubah saat dibaca/);
    assertUntouched();
  });

  it("with contents that do not fit on the disk is refused before a database is made, however small it is", async () => {
    await store();
    const bomb = write(gzipSync(Buffer.concat([Buffer.from("SELECT 1;\n"), Buffer.alloc(200 * 1024 ** 2, " ")])));
    assert.ok(fs.statSync(bomb).size < 1024 ** 2);
    mock.method(fs, "statfsSync", () => ({ bavail: 500 * 1024, bsize: 1024 }));
    await assert.rejects(importFile(context(), ID, bomb), /ruang disk tidak cukup untuk impor: .*isi berkas paling sedikit 128 MB/);
    await assert.rejects(importFile(context(), ID, write(gzipSync(Buffer.concat([archive(16), Buffer.alloc(200 * 1024 ** 2)])))), /ruang disk tidak cukup/);
    assertUntouched();
  });

  it("stops when others fill the disk meanwhile", async () => {
    await store();
    let free = 5 * 1024 ** 2;
    mock.method(fs, "statfsSync", () => ({ bavail: free, bsize: 1024 }));
    const { dumps: programs, ...rest } = context();
    const loadSql = (/** @type {any} */ _c, /** @type {any} */ _s, /** @type {any} */ _n, /** @type {any} */ _source, /** @type {{ signal: AbortSignal }} */ { signal }) =>
      new Promise((_, reject) => {
        free = 100 * 1024;
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    await assert.rejects(importFile({ ...rest, dumps: { ...programs, loadSql } }, ID, write(SQL)), /impor dihentikan sebelum disk server penuh/);
    assertUntouched();
  });
});

describe("MySQL", () => {
  const GENERATED = "CREATE TABLE `t` (`a` int, `b` int GENERATED ALWAYS AS (`a`) STORED);\nINSERT INTO `t` VALUES (1,1);\nCREATE DEFINER=`x`@`y` VIEW `v` AS SELECT 1 FROM `lama`.`t`;\n";
  /** @type {Connection} */
  const MARIADB = { ...OLD, engine: "mariadb", port: 3306 };

  it("only a file of mysqldump or mariadb-dump is read for what these write", async () => {
    // No MariaDB here, so what goes into it is looked at on the way.
    /** @type {string[]} */
    const seen = [];
    const { dumps: programs, ...rest } = context();
    const loadSql = async (/** @type {unknown} */ _c, /** @type {unknown} */ _s, /** @type {unknown} */ _n, /** @type {AsyncIterable<Buffer>} */ source) => {
      const chunks = [];
      for await (const chunk of source) chunks.push(chunk);
      seen.push(Buffer.concat(chunks).toString());
      throw new DeployError("sudah dilihat");
    };
    const { run } = rest.sys;
    const ok = (/** @type {string} */ stdout) => ({ status: 0, stdout, stderr: "" });
    rest.sys.run = (cmd, args, opts) => {
      const sql = opts?.input ?? "";
      if (cmd === "dpkg-query" && args.at(-1)?.startsWith("mariadb")) return ok("mariadb-server installed 1:10.11.14-0ubuntu1\n");
      if (cmd === "systemctl" && args[0] === "is-active") return ok("active\n");
      if (cmd !== "mariadb") return run(cmd, args, opts);
      return ok(sql.includes("VERSION()") ? "server\t10.11.14-MariaDB\t3306\ndatabase\ttoko\t\n" : sql.includes("@@port") ? "3306\t1\n" : "");
    };
    await store({ connection: MARIADB });
    const head = "-- MariaDB dump 10.19  Distrib 10.11.14-MariaDB\n--\n-- Host: localhost    Database: lama\n";
    const tail = "-- Dump completed on 2026-12-25\n";
    for (const text of [`-- phpMyAdmin SQL Dump\n${GENERATED}`, `${head}${GENERATED}${tail}`]) {
      await assert.rejects(importFile({ ...rest, dumps: { ...programs, loadSql, isEmptyTarget: async () => true } }, ID, write(text)), /sudah dilihat/);
    }
    const plain = GENERATED.replace("DEFINER=`x`@`y` ", "");
    assert.equal(seen[0], `-- phpMyAdmin SQL Dump\n${plain}`);
    assert.equal(seen[1], `${head}${plain.replace("(1,1)", "(1,DEFAULT)").replace("`lama`", "`toko_2`")}${tail}`);
  });
});

describe("what a killed import left", () => {
  const LEFT = "restore-dlain0001-AbC123";
  /** @param {string} name @param {unknown} owner */
  function leave(name, owner) {
    const dir = path.join(env.paths.backupTmp, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o711 });
    fs.writeFileSync(path.join(dir, "copy.dump"), "isi database");
    if (owner !== undefined) fs.writeFileSync(path.join(dir, "import.json"), JSON.stringify(owner));
    return dir;
  }

  it("goes with the next one, of any database; what still runs or is no import stays", async () => {
    await store();
    const dead = leave(LEFT, { pid: 999_999_999, start: 1 });
    const running = leave("restore-dlain0002-AbC123", thisProcess());
    const other = leave("restore-dlain0003-AbC123", undefined);
    await importFile(context(), ID, write(SQL));
    assert.deepEqual([dead, running, other].map((dir) => fs.existsSync(dir)), [false, true, true]);
    leave(LEFT, { pid: 999_999_999, start: 1 });
    // A job has a folder of its own in there.
    const { paths, ...rest } = context();
    const work = path.join(paths.backupTmp, "job-20261225000000-abcdef");
    fs.mkdirSync(work, { mode: 0o711 });
    await copyFrom({ ...rest, paths: { ...paths, backupTmp: work } }, ID, SOURCE);
    assert.deepEqual([fs.existsSync(dead), fs.readdirSync(work)], [false, []]);
  });
});

describe("the time of a job", { timeout: 60_000 }, () => {
  const HOUR = 60 * 60_000;
  /** A context whose clock can be moved, and which finds out at once that it was. @param {Record<string, any>} [programs] */
  function timed(programs = {}) {
    const ctx = context();
    let late = 0;
    const { now } = ctx.sys;
    ctx.sys.now = () => new Date(now().getTime() + late);
    return { ctx: { ...ctx, dumps: /** @type {any} */ ({ ...dumps, ...programs }) }, pass: (/** @type {number} */ ms) => void (late += ms) };
  }
  /** A program that never ends by itself. */
  const endless = (/** @type {() => void} */ started) => (/** @type {any[]} */ ...args) => {
    started();
    const { signal } = args.at(-1);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  };

  it("is at most 60 minutes for a file: the program is stopped, nothing is left, and the message names the command", async () => {
    await linked();
    const { ctx, pass } = timed({ loadSql: endless(() => pass(HOUR)), loadDatabase: endless(() => pass(HOUR)) });
    const text = `impor dihentikan karena belum selesai dalam 60 menit; data aplikasi tidak berubah. Dari terminal server, impor tidak dibatasi waktu: sudo shiplite db import ${ID} <berkas> --space ${budi}`;
    for (const content of [SQL, archive(16)]) {
      upload(content);
      await assert.rejects(importUpload(ctx, ID, UPLOAD), { name: "DeployError", message: text });
      assertUntouched();
      assert.deepEqual([envDatabase(), isHealthy(world, "kedai"), fs.readdirSync(uploads())], ["toko", true, []]);
    }
  });

  it("counts while a file is only read, too, which gives a timer no turn", async () => {
    await store();
    const { ctx, pass } = timed();
    const { readSync } = fs;
    mock.method(fs, "readSync", (/** @type {Parameters<typeof readSync>} */ ...args) => {
      pass(HOUR / 4);
      return readSync(...args);
    });
    await assert.rejects(importFile(ctx, ID, write("SELECT 1;\n".repeat(400_000))), /^DeployError: impor dihentikan karena belum selesai dalam 60 menit/);
    assert.ok(!logs.some((line) => /dapat dibaca sampai akhir/.test(line)), "stopped in the first pass");
    assertUntouched();
  });

  it("is the same for a copy, from the source until it is loaded", async () => {
    await store();
    const text = `penyalinan dihentikan karena belum selesai dalam 60 menit; data aplikasi tidak berubah. Dari terminal server, penyalinan tidak dibatasi waktu: sudo shiplite db copy ${ID} --space ${budi}`;
    for (const program of ["dumpDatabase", "loadDatabase"]) {
      const { ctx, pass } = timed({ [program]: endless(() => pass(HOUR)) });
      await assert.rejects(copyFrom(ctx, ID, SOURCE), { name: "DeployError", message: text }, program);
      assertUntouched();
    }
  });

  it("does not end the change of the apps to a database that was filled in time", async () => {
    await linked();
    const { ctx, pass } = timed({ countTables: async () => (pass(2 * HOUR), 2) });
    await importFile(ctx, ID, write(SQL));
    assert.deepEqual([envDatabase(), isHealthy(world, "kedai")], ["toko_2", true]);
  });

  it("counts for the statistics, too, which have a short limit of their own; without them the import is done", async () => {
    await linked();
    /** @type {unknown[]} */
    const limits = [];
    const analyzeDatabase = endless(() => pass(HOUR));
    const { ctx, pass } = timed({
      analyzeDatabase: (/** @type {any[]} */ ...args) => {
        limits.push(args.at(-1).limitSec);
        return analyzeDatabase(...args);
      },
    });
    await importFile(ctx, ID, write(SQL));
    assert.deepEqual([envDatabase(), isHealthy(world, "kedai"), limits], ["toko_2", true, [300]]);
    assert.ok(logs.some((line) => /^! statistik tabel tidak selesai dihitung\. Aplikasi dapat lambat/.test(line)) && !logs.some((line) => /60 menit/.test(line)), logs.join("\n"));
  });

  it("has no end in the terminal", async () => {
    await store();
    trouble.during = async () => {
      pass(30 * HOUR);
      await new Promise((resolve) => setTimeout(resolve, 1200)); // two looks
    };
    const { ctx, pass } = timed();
    await importFile({ ...ctx, isTerminal: true }, ID, write(SQL));
    await copyFrom({ ...ctx, isTerminal: true }, ID, SOURCE);
    assert.equal(only().connection.database, "toko_3");
  });
});

describe("the disk quota of the space", () => {
  /** @param {{ memoryMb: number, diskMb: number } | null} limits @param {number} usedMb */
  function quota(limits, usedMb) {
    const list = JSON.parse(fs.readFileSync(env.paths.spaces, "utf8"));
    list.spaces.find((/** @type {{ id: string }} */ { id }) => id === budi).limits = limits;
    fs.writeFileSync(env.paths.spaces, JSON.stringify(list));
    const file = path.join(env.paths.spacesState, budi, "disk.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ diskMb: usedMb, databases: {}, at: "2026-12-24T02:00:00.000Z" }));
  }
  /** What is run to measure. */
  function watched() {
    const ctx = context();
    /** @type {string[]} */
    const measured = [];
    const { run } = ctx.sys;
    ctx.sys.run = (cmd, args, opts) => {
      if (args.includes("du")) measured.push(cmd);
      // The last measurement counts when this fails.
      return args.includes("du") ? { status: 1, stdout: "", stderr: "du: gagal" } : run(cmd, args, opts);
    };
    return { ctx, measured };
  }

  it("at 100%: nothing is read, made or asked of the source; an upload is gone", async () => {
    await linked();
    quota({ memoryMb: 200, diskMb: 500 }, 500);
    const { ctx, measured } = watched();
    const never = { databaseSize: () => assert.fail("asked the source") };
    const full = /^DeployError: jatah disk habis: terpakai 500 MB dari jatah 500 MB/;
    await assert.rejects(importFile(ctx, ID, write(SQL)), full);
    upload(SQL);
    await assert.rejects(importUpload(ctx, ID, UPLOAD), full);
    await assert.rejects(copyFrom({ ...ctx, dumps: /** @type {any} */ ({ ...dumps, ...never }) }, ID, SOURCE), full);
    assert.deepEqual([loaded, fs.readdirSync(uploads()), measured.length], [[], [], 3]);
    assertUntouched();
  });

  it("afterwards the space is measured in a unit of its own; not when it failed, or when nobody looks at the use", async () => {
    await linked();
    const started = async (/** @type {(ctx: ReturnType<typeof context>) => Promise<unknown>} */ work) => {
      const { ctx } = watched();
      /** @type {string[]} */
      const units = [];
      const { run } = ctx.sys;
      ctx.sys.run = (cmd, args, opts) => (args.includes("measure") ? (units.push(args.slice(-3).join(" ")), { status: 1, stdout: "", stderr: "x" }) : run(cmd, args, opts));
      await work(ctx);
      return units;
    };
    const imported = (/** @type {ReturnType<typeof context>} */ ctx) => importFile(ctx, ID, write(SQL));
    assert.deepEqual(await started(imported), [], "no quota, never measured");
    quota(null, 5);
    assert.deepEqual(await started(imported), [`space measure ${budi}`], "measured before");
    assert.match(String(logs.at(-1)), /^Impor selesai/, "the panel shows the last line");
    quota({ memoryMb: 200, diskMb: 500 }, 5);
    fs.rmSync(path.join(env.paths.spacesState, budi, "disk.json"));
    assert.deepEqual(await started((ctx) => copyFrom(ctx, ID, SOURCE)), [`space measure ${budi}`], "with a quota");
    assert.deepEqual(await started((ctx) => assert.rejects(importFile(ctx, ID, write("")))), []);
  });

  it("with room it is imported; without a quota nothing is measured", async () => {
    await linked();
    quota({ memoryMb: 200, diskMb: 500 }, 499);
    await importFile(watched().ctx, ID, write(SQL));
    assert.equal(only().connection.database, "toko_2");
    quota(null, 9_999);
    const { ctx, measured } = watched();
    await importFile(ctx, ID, write(SQL));
    assert.deepEqual([only().connection.database, measured], ["toko_3", []]);
  });
});

describe("who may import", () => {
  it("only into a database that was made here, in a space that is not frozen, and one at a time", async () => {
    const file = write(SQL);
    const both = async (/** @type {RegExp} */ message) => {
      await assert.rejects(importFile(context(), ID, file), message);
      await assert.rejects(copyFrom(context(), ID, SOURCE), message);
    };
    await store({ origin: "connected", connection: { ...SOURCE, database: "lain" }, connectionLimit: null });
    await both(/^DeployError: Impor hanya untuk database yang dibuat Shiplite di server ini\.$/);
    await store({ pending: OLD });
    await both(/DeployError/);
    await store();
    await setFrozen({ paths: env.paths, sys: context().sys }, budi, true, () => {});
    await both(/sedang dibekukan/);
    assert.deepEqual(loaded, []);
  });
});

describe("an upload", () => {
  it("is gone when it was imported, and when it was not", async () => {
    await store();
    const file = upload(SQL);
    trouble.during = () => assert.ok(!fs.existsSync(file), "already while it is loaded, in case this is killed");
    await importUpload(context(), ID, UPLOAD, { actor: "budi" });
    assert.match(logs.at(-1) ?? "", /^Impor selesai: 2 tabel/);
    for (const content of ["", "PK\x03\x04", `${SQL}\\! id\n`]) {
      upload(content);
      await assert.rejects(importUpload(context(), ID, UPLOAD), DeployError);
      assert.ok(!fs.existsSync(file));
    }
    await store({ origin: "connected", connection: SOURCE, connectionLimit: null });
    upload(SQL);
    await assert.rejects(importUpload(context(), ID, UPLOAD), /Impor hanya untuk/);
    assert.ok(!fs.existsSync(file));
  });

  it("is only a file of the panel in its own folder, of at most 100 MB", async () => {
    await store();
    const file = upload(SQL);
    const { sys, ...rest } = context();
    const { run } = sys;
    const other = { ...rest, sys: { ...sys, run: /** @type {typeof run} */ ((cmd, args, opts) => (cmd === "id" ? { status: 0, stdout: "4321\n", stderr: "" } : run(cmd, args, opts))) } };
    await assert.rejects(importUpload(other, ID, UPLOAD), /bukan milik panel/);
    upload("");
    fs.truncateSync(file, 100 * 1024 ** 2 + 1);
    await assert.rejects(importUpload(context(), ID, UPLOAD), /lebih besar dari 100 MB/);
    const secret = write(SQL, "rahasia");
    fs.symlinkSync(secret, file);
    await assert.rejects(importUpload(context(), ID, UPLOAD), /bukan tautan/);
    assert.deepEqual([fs.existsSync(secret), fs.lstatSync(file, { throwIfNoEntry: false })], [true, undefined], "the link goes, not what it names");
    for (const name of ["../../rahasia", "", UPLOAD.toUpperCase(), `${UPLOAD}/`, 7]) await assert.rejects(importUpload(context(), ID, /** @type {any} */ (name)), /tidak dikenal/);
    await assert.rejects(importUpload(context(), ID, UPLOAD), /tidak ditemukan/);
    // The folder itself.
    fs.mkdirSync(path.join(env.root, "lain"));
    fs.writeFileSync(path.join(env.root, "lain", UPLOAD), SQL);
    fs.rmSync(uploads(), { recursive: true });
    fs.symlinkSync(path.join(env.root, "lain"), uploads());
    await assert.rejects(importUpload(context(), ID, UPLOAD), /tidak ditemukan/);
    dropUpload(context(), UPLOAD);
    assert.ok(fs.existsSync(path.join(env.root, "lain", UPLOAD)));
    assertUntouched();
  });

  it("that is a folder is refused without a path, also when its job never read it", async () => {
    await store();
    fs.mkdirSync(path.join(uploads(), UPLOAD), { recursive: true });
    await assert.rejects(importUpload(context(), ID, UPLOAD), { name: "DeployError", message: "berkas impor harus berkas biasa, bukan folder, tautan, atau perangkat" });
    dropUpload(context(), UPLOAD);
    fs.rmdirSync(path.join(uploads(), UPLOAD));
    // Something that stays there after it was read could be read twice.
    const file = upload(SQL);
    mock.method(fs, "rmSync", () => {
      throw Object.assign(new Error(`EPERM: operation not permitted, unlink '/proc/self/fd/9/${UPLOAD}'`), { code: "EPERM" });
    });
    await assert.rejects(importUpload(context(), ID, UPLOAD), { name: "DeployError", message: "berkas unggahan tidak dapat dihapus dari folder unggahan; hubungi pengelola server" });
    assert.ok(fs.existsSync(file));
  });

  it("of a job that never read it can be dropped, and it does not matter when it is gone", async () => {
    dropUpload(context(), UPLOAD);
    const file = upload(SQL);
    dropUpload(context(), UPLOAD);
    dropUpload(context(), UPLOAD);
    assert.ok(!fs.existsSync(file));
  });
});

describe("a copy", () => {
  it("of a database on another server goes the same way", async () => {
    await linked();
    await copyFrom(context(), ID, SOURCE, { actor: "terminal" });
    assert.deepEqual([only().connection.database, only().previous[0]?.connection, envDatabase()], ["toko_2", OLD, "toko_2"]);
    assert.deepEqual([loaded, logs.at(-1)], [[archive(16).toString("latin1")], "Impor selesai: 2 tabel."]);
    assert.ok(logs.includes("! satu peringatan"));
    assert.ok(!logs.join("\n").includes(SOURCE.password));
    assertClean();
  });

  it("that cannot be made leaves everything as it was", async () => {
    await store();
    await assert.rejects(copyFrom(context(), ID, { ...SOURCE, engine: "mysql", port: 3306 }), /memakai PostgreSQL, sedangkan sumbernya MySQL atau MariaDB/);
    await assert.rejects(copyFrom(context(), ID, { ...OLD, host: "localhost", user: "lain" }), /adalah database "toko" sendiri/);
    trouble.size = 40 * 1024 ** 3;
    mock.method(fs, "statfsSync", () => ({ bavail: 30 * 1024 ** 2, bsize: 1024 }));
    await assert.rejects(copyFrom(context(), ID, SOURCE), /ruang disk tidak cukup untuk menyalin database/);
    trouble.size = 0;
    trouble.dump = "database sumber tidak dapat disalin: Kata sandi ditolak.";
    await assert.rejects(copyFrom(context(), ID, SOURCE), /Kata sandi ditolak/);
    trouble.dump = null;
    trouble.load = "gagal";
    await assert.rejects(copyFrom(context(), ID, SOURCE), /gagal/);
    assertUntouched();
  });
});
