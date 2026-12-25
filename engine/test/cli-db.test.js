// @ts-check
// `shiplite db …` (lib/cli-db.js). The database server here is a list of names that answers the SQL of lib/db-sql.js, and
// the unit of a connection test answers as lib/db-probe.js would.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { writeBackupConfig } from "../lib/backup.js";
import { generateBackupKeys } from "../lib/backup-crypto.js";
import { main, USAGE } from "../lib/cli.js";
import { readDatabases, updateDatabases } from "../lib/databases.js";
import { deploy } from "../lib/deploy.js";
import { listJobs } from "../lib/jobs.js";
import { appPaths, createAppAccount } from "../lib/registry.js";
import { createSpace, spacePaths } from "../lib/spaces.js";
import { DEFAULT_RETENTION } from "../lib/retention.js";
import { createTestEnv, fakeSystem, makeArchive, NODE_FILES, nodeManifest, withStreams } from "./helpers.js";

/** @typedef {import("../lib/system.js").RunResult} RunResult */

const SECRET = "Sangat-Rahasia-42";
const OUTSIDE = `postgresql://pemilik:${SECRET}@db.example.test:5433/luar`;

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {{ databases: Map<string, string>, roles: Set<string>, installed: boolean, loginFails: boolean, tables: number }} */
let server;
let budi = "";
/** @type {Map<string, Buffer>} */
let objects;
/** @type {ReturnType<typeof generateBackupKeys>} */
let keys;
/** What the dump programs were asked to fill. @type {string[]} */
let loaded;
beforeEach(async () => {
  env = createTestEnv();
  server = { databases: new Map(), roles: new Set(), installed: true, loginFails: false, tables: 0 };
  budi = (await createSpace({ paths: env.paths, sys: fakeSystem().sys }, { name: "Budi", limits: null })).id;
  installTool();
  objects = new Map();
  keys = generateBackupKeys();
  loaded = [];
});
afterEach(() => env.cleanup());

const TOOL_DIR = () => path.join(env.paths.root, "usr/lib/postgresql/16/bin");
function installTool() {
  fs.mkdirSync(TOOL_DIR(), { recursive: true });
  for (const program of ["psql", "pg_dump", "pg_restore"]) fs.writeFileSync(path.join(TOOL_DIR(), program), "");
}

const ok = (/** @type {string} */ stdout = "") => ({ status: 0, stdout, stderr: "" });

/** @param {string} [space] */
function connectStorage(space = "main") {
  writeBackupConfig(spacePaths(env.paths, space), { endpoint: "https://s3.example.com", bucket: "b", accessKeyId: "a", secretAccessKey: "s", region: "auto", publicKey: keys.publicKey, includeEnv: true, retention: DEFAULT_RETENTION });
}
/** Storage in memory. */
const client = () =>
  /** @type {import("../lib/s3.js").S3Client} */ (/** @type {unknown} */ (withStreams({
    putObject: async (/** @type {string} */ key, /** @type {Buffer} */ body) => void objects.set(key, Buffer.from(body)),
    getObject: async (/** @type {string} */ key) => /** @type {Buffer} */ (objects.get(key)),
    getRange: async (/** @type {string} */ key, /** @type {number} */ start, /** @type {number} */ end) => /** @type {Buffer} */ (objects.get(key)).subarray(start, end + 1),
    deleteObject: async (/** @type {string} */ key) => void objects.delete(key),
    listObjects: async (/** @type {string} */ prefix) => [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, body]) => ({ key, size: body.length, lastModified: "" })),
    createBucket: async () => {},
  })));
const dumps = {
  databaseSize: async () => 8192,
  dumpDatabase: async (/** @type {unknown} */ _ctx, /** @type {string} */ _space, /** @type {unknown} */ _connection, /** @type {string} */ file) => {
    fs.writeFileSync(file, "isi", { mode: 0o600 });
    return { bytes: 3, tables: 0, warnings: [], format: /** @type {const} */ ("pg-archive"), server: { product: /** @type {const} */ ("postgres"), version: "16.4" } };
  },
  loadDatabase: async (/** @type {unknown} */ _ctx, /** @type {string} */ _space, /** @type {{ database: string }} */ { database }) => void loaded.push(database),
  loadSql: async (/** @type {unknown} */ _ctx, /** @type {string} */ _space, /** @type {{ database: string }} */ { database }, /** @type {AsyncIterable<Buffer>} */ source) => {
    for await (const _ of source);
    loaded.push(database);
  },
  countTables: async () => 2,
  makesPublic: async () => false,
  inspectDump: async () => ({ tables: 0, longest: 0 }),
  isEmptyTarget: async () => true,
};

/** @param {string} cmd @param {string[]} args @param {string} sql @returns {RunResult | undefined} */
function postgres(cmd, args, sql) {
  if (cmd === "dpkg-query") {
    const pattern = args.at(-1) ?? "";
    if (!server.installed || !pattern.startsWith("postgresql")) return pattern === "php8.*" ? undefined : { status: 1, stdout: "", stderr: "" };
    return ok("postgresql-16 installed 16.14-0ubuntu1\n");
  }
  if (cmd === "ss") return ok();
  if (cmd === "pg_lsclusters") return ok("16 main 5432 online postgres /var/lib/postgresql/16/main x\n");
  if (cmd !== "runuser" || !args.includes("psql")) return undefined;
  if (sql.includes("SELECT datname FROM pg_database")) return ok(["postgres", ...server.databases.keys()].map((name) => `${name}\n`).join(""));
  const created = /CREATE DATABASE "([^"]+)" OWNER "([^"]+)"/.exec(sql);
  if (created) server.databases.set(created[1] ?? "", created[2] ?? "");
  const role = /(CREATE|DROP) ROLE (?:IF EXISTS )?"([^"]+)"/.exec(sql);
  if (role) server.roles[role[1] === "CREATE" ? "add" : "delete"](role[2] ?? "");
  const asked = /FROM pg_roles WHERE rolname = '([^']+)';/.exec(sql);
  if (asked && sql.includes("SELECT 1")) return ok(server.roles.has(asked[1] ?? "") ? "1\n" : "");
  if (sql.includes("FROM pg_class")) return ok(`${server.databases.get(args.at(-1) ?? "")}\n${server.tables === 0 ? "t" : "f"}\n`);
  const dropped = /DROP DATABASE IF EXISTS "([^"]+)"/.exec(sql);
  if (dropped) server.databases.delete(dropped[1] ?? "");
  const owner = /pg_get_userbyid.*datname = '([^']+)'/.exec(sql);
  if (owner) return ok(server.databases.has(owner[1] ?? "") ? `${server.databases.get(owner[1] ?? "")}|t\n` : "");
  if (sql.includes("pg_database_size")) return ok([...sql.matchAll(/SELECT '(u_[a-z0-9]+)'/g)].map(([, user]) => `${user}|8192|2|0\n`).join(""));
  if (sql.includes("SELECT count(*) FROM pg_database")) return ok(`${server.databases.size}\n`);
  return ok();
}

/** What the unit of a connection test writes. */
function probe() {
  const reports = [
    { part: "address", ms: 1, error: null },
    { part: "port", ms: 1, error: null },
    server.loginFails
      ? { part: "client", ms: 5, error: "EXIT", lines: [], marks: [], stderr: 'password authentication failed for user "x"' }
      : { part: "client", ms: 5, error: null, lines: ["u_x", "16.14", "t"], marks: [1, 2, 3], stderr: "" },
  ];
  return { status: 0, stdout: reports.map((report) => JSON.stringify(report)).join("\n"), stderr: "Finished with result: success\nMain processes terminated with: code=exited/status=0\n" };
}

/**
 * Runs `shiplite …` and keeps what it printed, asked, and logged.
 * @param {string[]} argv
 * @param {{ answers?: string[], secret?: string, secrets?: string[], health?: (url: string) => number }} [opts] secrets: one for each question
 */
async function run(argv, { answers = [], secret = "", secrets, health } = {}) {
  const fake = fakeSystem({ health, pipe: (cmd) => (cmd === "systemd-run" ? probe() : {}) });
  const { run: original } = fake.sys;
  fake.sys.run = (cmd, args, opts) => {
    // apt, however it is started
    if (args.includes("install") && args.includes("postgresql-client-16")) installTool();
    return postgres(cmd, args, opts?.input ?? "") ?? original(cmd, args, opts);
  };
  /** @type {string[]} */
  const prompts = [];
  const code = await main(argv, /** @type {Parameters<typeof main>[1]} */ (/** @type {unknown} */ ({
    s3: client,
    dumps,
    paths: env.paths,
    sys: fake.sys,
    ask: async () => answers.shift() ?? "",
    readSecret: async (/** @type {string | undefined} */ prompt) => {
      prompts.push(prompt ?? "");
      return secrets === undefined ? secret : (secrets.shift() ?? "");
    },
  })));
  return { code, out: fake.logs.join("\n"), calls: fake.calls, prompts };
}

/** @param {string[]} argv @param {Parameters<typeof run>[1]} [opts] */
async function succeeds(argv, opts) {
  const result = await run(argv, opts);
  assert.equal(result.code, 0, result.out);
  return result;
}
/** @param {string[]} argv @param {Parameters<typeof run>[1]} [opts] */
async function fails(argv, opts) {
  const result = await run(argv, opts);
  assert.equal(result.code, 1, result.out);
  return result;
}

const stored = (space = "main") => readDatabases(spacePaths(env.paths, space));
const passwordOf = (space = "main") => String(stored(space)[0]?.connection.password);
const envText = () => fs.readFileSync(appPaths(env.paths, "toko").env, "utf8");

/** @param {string} text of .env @param {string} [space] */
async function addApp(text, space = "main") {
  const { sys } = fakeSystem();
  createAppAccount({ paths: env.paths, sys }, "toko", { space });
  fs.writeFileSync(appPaths(env.paths, "toko").env, text, { mode: 0o600 });
  const archive = makeArchive(env.root, nodeManifest("toko"), NODE_FILES);
  await deploy({ paths: env.paths, sys, name: "toko", sha: "abcdef1", archive, dns: false, healthTimeoutMs: 5_000, stableMs: 0, workerStableMs: 0 });
}

describe("help and arguments", () => {
  it("names only the commands that exist", () => {
    for (const sub of ["install", "uninstall", "list", "create", "connect", "link", "unlink", "test", "show", "backup", "backups", "restore", "verify", "auto-backup", "previous", "password", "remove", "tools", "import", "copy"]) assert.match(USAGE, new RegExp(`db ${sub}\\b`), sub);
  });

  it("refuses a password or an address as an argument, without repeating it", async () => {
    for (const argv of [["connect", "luar", OUTSIDE], ["create", "toko", SECRET], ["connect", "luar", `--password=${SECRET}`], ["link", "toko", "web", "--url", OUTSIDE], ["show", "toko", `--show-password=${SECRET}`], ["show", "toko", `--sandi=${SECRET}`]]) {
      const { out } = await fails(["db", ...argv]);
      assert.match(out, /tidak boleh ditulis sebagai argumen/, argv.join(" "));
      assert.ok(!out.includes(SECRET), out);
    }
  });

  it("refuses --space where the whole server is meant, and unknown subcommands and options", async () => {
    assert.match((await fails(["db", "install", "postgres", "--space", "Budi"])).out, /--space tidak berlaku untuk perintah "db install"/);
    assert.match((await fails(["db", "impor", "toko"])).out, /pemakaian: sudo shiplite db install \|/);
    assert.match((await fails(["db", "list", "--semua"])).out, /pemakaian: sudo shiplite db list/);
  });
});

describe("services", () => {
  it("installing shows the RAM figures and asks for consent below the limit", async () => {
    server.installed = false;
    fs.mkdirSync(path.join(env.paths.root, "proc"), { recursive: true });
    fs.writeFileSync(path.join(env.paths.root, "proc/meminfo"), "MemAvailable:     204800 kB\n");
    const { out, calls } = await fails(["db", "install", "postgres"], { answers: ["tidak"] });
    assert.match(out, /RAM tersedia sekarang 200 MB; sesudah memasang PostgreSQL kira-kira 128 MB/);
    assert.match(out, /dibatalkan/);
    assert.ok(!calls.some((call) => call.startsWith("apt-get")));
    assert.deepEqual(listJobs({ paths: env.paths, sys: fakeSystem().sys }), []);
  });

  it("uninstalling a service with databases is refused before anything is asked", async () => {
    const marker = path.join(env.paths.root, "etc/postgresql/16/main/conf.d/shiplite.conf");
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, "# shiplite: installation complete\n");
    server.databases.set("toko", "u_toko");
    const { out } = await fails(["db", "uninstall", "postgres"], { answers: ["postgres"] });
    assert.match(out, /PostgreSQL masih berisi 1 database/);
    assert.doesNotMatch(out, /Ketik postgres/);
    assert.deepEqual(listJobs({ paths: env.paths, sys: fakeSystem().sys }), []);
  });

  it("uninstalling needs the name of the engine typed", async () => {
    assert.match((await fails(["db", "uninstall", "postgres"], { answers: ["ya"] })).out, /konfirmasi tidak cocok/);
  });
});

describe("tools", () => {
  it("installs the programs for PostgreSQL 17 or 18 as a job of the server", async () => {
    const { calls } = await succeeds(["db", "tools", "18"]);
    assert.ok(calls.some((call) => call.endsWith("install --no-install-recommends --no-remove postgresql-client-18 libpq5")), calls.join("\n"));
    const [job] = listJobs({ paths: env.paths, sys: fakeSystem().sys });
    assert.deepEqual([job?.type, job?.target, job?.space, job?.status], ["db-tools", "PostgreSQL 18", null, "ok"]);
  });

  it("clean is no job, and does nothing without a repository", async () => {
    const { calls } = await succeeds(["db", "tools", "clean"]);
    assert.ok(!calls.some((call) => call.includes("apt-get")));
    assert.deepEqual(listJobs({ paths: env.paths, sys: fakeSystem().sys }), []);
  });

  it("knows no other version", async () => {
    for (const version of ["16", "19", "18.1", " 18", "0x12", "postgresql-client-18"]) {
      const { out, calls } = await fails(["db", "tools", version]);
      assert.match(out, /harus 17 atau 18/);
      assert.ok(!calls.some((call) => call.includes("apt-get")));
    }
    assert.match((await fails(["db", "tools", "18", "--space", "Budi"])).out, /--space tidak berlaku/);
  });
});

describe("create, list, show, and test", () => {
  it("makes a database, says that storage is missing, tests it, and never prints the password", async () => {
    const created = await succeeds(["db", "create", "toko"]);
    assert.match(created.out, /✓ Database PostgreSQL "toko" dibuat/);
    assert.match(created.out, /Penyimpanan cadangan ruang ini belum diatur.*sudo shiplite backup-setup/);
    assert.match(created.out, /✓ Boleh membuat tabel/);
    assert.match(created.out, /Berikutnya: sudo shiplite db link toko <aplikasi>/);
    const listed = await succeeds(["db", "list"]);
    assert.match(listed.out, /^NAMA\s+ID\s+JENIS\s+ASAL\s+UKURAN\s+KONEKSI\s+APLIKASI\s+CADANGAN$/m);
    assert.match(listed.out, /^toko\s+d[a-z0-9]{8}\s+PostgreSQL\s+dibuat di sini\s+8 KB\s+2\/15\s+-\s+belum pernah$/m);
    const password = passwordOf();
    for (const out of [created.out, listed.out, (await succeeds(["db", "test", "toko"])).out]) assert.ok(!out.includes(password), out);
  });

  it("says under which name it is listed when the name is taken in the space", async () => {
    await succeeds(["db", "create", "toko"]);
    const { out } = await succeeds(["db", "create", "toko"]);
    assert.match(out, /Nama "toko" sudah dipakai di ruang ini, jadi database ini dicatat sebagai "toko_2"/);
    assert.match(out, /sudo shiplite db link toko_2 <aplikasi>/);
  });

  it("shows the address without the password unless --show-password is given", async () => {
    await succeeds(["db", "create", "toko"]);
    const password = passwordOf();
    const hidden = await succeeds(["db", "show", "toko"]);
    assert.match(hidden.out, /^Alamat\s+postgresql:\/\/u_[a-z0-9]+@127\.0\.0\.1:5432\/toko$/m);
    assert.ok(!hidden.out.includes(password));
    const shown = await succeeds(["db", "show", "toko", "--show-password"]);
    assert.ok(shown.out.includes(`:${password}@127.0.0.1:5432/toko`), shown.out);
    assert.ok(shown.calls.some((call) => /^logger .*db-reveal toko/.test(call)));
    assert.ok(!shown.calls.join("\n").includes(password));
  });

  it("installs the missing client program as a job, then tests", async () => {
    fs.rmSync(TOOL_DIR(), { recursive: true });
    const { out } = await succeeds(["db", "create", "toko"]);
    assert.match(out, /belum terpasang; dipasang sekarang/);
    assert.match(out, /✓ Boleh membuat tabel/);
    assert.deepEqual(listJobs({ paths: env.paths, sys: fakeSystem().sys }).map(({ type, status, space }) => [type, status, space]), [["db-tools", "ok", "main"]]);
  });

  it("a failed test leaves the database, with the command to try again", async () => {
    server.loginFails = true;
    const { out } = await fails(["db", "create", "toko"]);
    assert.match(out, /database sudah dibuat, tetapi tes koneksinya gagal\. Ulangi: sudo shiplite db test toko/);
    assert.equal(stored().length, 1);
  });
});

describe("connect", () => {
  it("asks for the address without showing it, and stores only what passes the test or --force", async () => {
    server.loginFails = true;
    const refused = await fails(["db", "connect", "luar", "--tls", "off"], { secret: OUTSIDE });
    assert.match(refused.out, /tidak ada yang disimpan/);
    assert.deepEqual(stored(), []);
    const kept = await succeeds(["db", "connect", "luar", "--tls", "off", "--force"], { secret: OUTSIDE });
    assert.equal(kept.prompts.length, 1);
    assert.match(kept.prompts[0] ?? "", /tidak tampil/);
    assert.equal(stored()[0]?.connection.password, SECRET);
    for (const out of [refused.out, kept.out, (await succeeds(["db", "list"])).out]) assert.ok(!out.includes(SECRET), out);
  });

  it("marks a database on this server for backup, and one elsewhere not", async () => {
    await succeeds(["db", "connect", "luar", "--tls", "off"], { secret: OUTSIDE });
    await succeeds(["db", "connect", "sini"], { secret: `postgresql://pemilik:${SECRET}@127.0.0.1:5432/sini` });
    assert.deepEqual(stored().map(({ name, backup }) => [name, backup]), [["luar", false], ["sini", true]]);
  });

  it("refuses a name that is taken before the address is asked", async () => {
    await succeeds(["db", "create", "toko"]);
    const { out, prompts } = await fails(["db", "connect", "toko"], { secret: OUTSIDE });
    assert.match(out, /nama "toko" sudah dipakai database lain di ruang ini/);
    assert.deepEqual(prompts, []);
  });

  it("an empty address or an unreadable certificate stores nothing", async () => {
    assert.match((await fails(["db", "connect", "luar"])).out, /alamat database wajib diisi/);
    assert.match((await fails(["db", "connect", "luar", "--ca", "/tidak/ada"], { secret: OUTSIDE })).out, /berkas sertifikat/);
    assert.deepEqual(stored(), []);
  });
});

describe("link and unlink", () => {
  it("proposes the variables of the app, asks, and keeps another value unless --replace", async () => {
    await succeeds(["db", "create", "toko"]);
    await addApp("LAIN=tetap\nDB_HOST=lama.example.test\nDB_PASSWORD=\n");
    assert.match((await fails(["db", "link", "toko", "toko"], { answers: [""] })).out, /dibatalkan/);
    const taken = await fails(["db", "link", "toko", "toko"], { answers: ["ya"] });
    assert.match(taken.out, /DB_HOST.*tambahkan --replace/s);
    assert.doesNotMatch(taken.out, /lama\.example/);
    const linked = await succeeds(["db", "link", "toko", "toko", "--replace"], { answers: ["ya"] });
    assert.match(linked.out, /akan diisi: DB_HOST, DB_PASSWORD/);
    assert.match(linked.out, /✓ Database "toko" terhubung ke aplikasi toko/);
    assert.match(linked.out, /dimulai ulang dan sehat/);
    assert.doesNotMatch(linked.out, /\[agent\]/);
    assert.ok(!linked.out.includes(passwordOf()));
    assert.match(envText(), /^DB_HOST=127\.0\.0\.1$/m);
    assert.ok(envText().includes(passwordOf()));
  });

  it("takes the names that are given, and keeps the word of the address", async () => {
    await succeeds(["db", "create", "toko"]);
    await addApp("LAIN=tetap\nDATABASE_URL=postgres://lama\n");
    await succeeds(["db", "link", "toko", "toko", "--url", "DATABASE_URL", "--db", "--replace"]);
    assert.match(envText(), /^DATABASE_URL=postgres:\/\/u_/m);
    assert.match(envText(), /^DB_CONNECTION=pgsql$/m);
    assert.match(envText(), /^DB_DATABASE=toko$/m);
  });

  it("without a known variable, names the options", async () => {
    await succeeds(["db", "create", "toko"]);
    await addApp("LAIN=tetap\n");
    assert.match((await fails(["db", "link", "toko", "toko"])).out, /--url DATABASE_URL, atau --db/);
  });

  it("unlinks with the name of the app typed, or keeps the values", async () => {
    await succeeds(["db", "create", "toko"]);
    await addApp("LAIN=tetap\n");
    await succeeds(["db", "link", "toko", "toko", "--url", "DATABASE_URL"]);
    assert.match((await fails(["db", "unlink", "toko", "toko"], { answers: ["salah"] })).out, /dibatalkan/);
    await succeeds(["db", "unlink", "toko", "toko", "--keep-variables"]);
    assert.match(envText(), /^DATABASE_URL=/m);
    await succeeds(["db", "link", "toko", "toko", "--url", "DATABASE_URL", "--replace"]);
    await succeeds(["db", "unlink", "toko", "toko"], { answers: ["toko"] });
    assert.doesNotMatch(envText(), /DATABASE_URL/);
  });
});

describe("remove", () => {
  it("without storage needs --without-backup; asks the name, and refuses a linked database", async () => {
    await succeeds(["db", "create", "toko"]);
    assert.match((await fails(["db", "remove", "toko"])).out, /penyimpanan cadangan ruang ini belum diatur.*tambahkan --without-backup/);
    assert.match((await fails(["db", "remove", "toko", "--without-backup"], { answers: ["salah"] })).out, /konfirmasi tidak cocok/);
    await addApp("LAIN=tetap\n");
    await succeeds(["db", "link", "toko", "toko", "--url", "DATABASE_URL"]);
    assert.match((await fails(["db", "remove", "toko", "--without-backup"])).out, /masih dipakai aplikasi toko/);
    await succeeds(["db", "unlink", "toko", "toko"], { answers: ["toko"] });
    await succeeds(["db", "remove", "toko", "--without-backup"], { answers: ["toko"] });
    assert.deepEqual(stored(), []);
    assert.equal(server.databases.size, 0);
  });

  it("names the apps that are not linked but still have its user, before the name is asked", async () => {
    await succeeds(["db", "create", "toko"]);
    await addApp(`DB_USERNAME=${stored()[0]?.connection.user}\n`);
    const warning = /! Aplikasi toko tidak tertaut, tetapi .*tidak dapat lagi memakai database ini setelah dihapus/;
    assert.match((await fails(["db", "remove", "toko", "--without-backup"], { answers: ["salah"] })).out, warning);
    assert.equal(stored().length, 1);
    assert.match((await succeeds(["db", "remove", "toko", "--without-backup"], { answers: ["toko"] })).out, warning);
    assert.deepEqual(stored(), []);
  });

  it("a connected database only leaves the list", async () => {
    await succeeds(["db", "connect", "luar", "--tls", "off"], { secret: OUTSIDE });
    const { out } = await succeeds(["db", "remove", "luar"], { answers: ["luar"] });
    assert.match(out, /dikeluarkan dari daftar/);
    assert.deepEqual(stored(), []);
  });
});

describe("backups", () => {
  /** @param {string} [space] */
  async function backedUp(space = "main") {
    connectStorage(space);
    const where = space === "main" ? [] : ["--space", space];
    await succeeds(["db", "create", "toko", ...where]);
    return succeeds(["db", "backup", "toko", ...where]);
  }

  it("backs up, lists the backups, and shows the last one in the list", async () => {
    const made = await backedUp();
    assert.match(made.out, /✓ database toko .*→ databases\/d[a-z0-9]{8}\//);
    assert.match((await succeeds(["db", "list"])).out, /^toko\s.*✓ \d{4}-\d\d-\d\dT/m);
    const listed = (await succeeds(["db", "backups", "toko"])).out;
    assert.match(listed, /\.tar\.gz\.spb$/m);
    assert.match(listed, /Pulihkan yang terbaru: sudo shiplite db restore toko$/m);
    assert.deepEqual(listJobs({ paths: env.paths, sys: fakeSystem().sys }).map(({ type, status }) => [type, status]), [["db-backup", "ok"]]);
  });

  it("without storage, nothing starts", async () => {
    await succeeds(["db", "create", "toko"]);
    assert.match((await fails(["db", "backup", "toko"])).out, /belum diatur/);
    assert.deepEqual(listJobs({ paths: env.paths, sys: fakeSystem().sys }), []);
  });

  it("verifies a backup with the key of that file, and loads nothing", async () => {
    await backedUp();
    const done = await succeeds(["db", "verify", "toko"], { secret: keys.privateKey });
    assert.match(done.out, /✓ Cadangan dapat dibuka dan isinya utuh/);
    assert.ok(!done.out.includes(keys.privateKey) && !done.calls.join("\n").includes(keys.privateKey));
    assert.deepEqual([loaded, listJobs({ paths: env.paths, sys: fakeSystem().sys }).filter(({ type }) => type === "db-verify").map(({ status }) => status)], [[], ["ok"]]);
    const file = path.join(env.root, "kunci");
    fs.writeFileSync(file, generateBackupKeys().privateKey);
    assert.match((await fails(["db", "verify", "toko", "latest", "--key-file", file])).out, /bukan pasangan kunci publik/);
  });

  it("switches the daily backup on and off", async () => {
    connectStorage();
    await succeeds(["db", "connect", "luar", "--tls", "off"], { secret: OUTSIDE });
    const on = await succeeds(["db", "auto-backup", "luar", "on"]);
    assert.match(on.out, /✓ Database "luar" dicadangkan setiap hari/);
    assert.equal(stored()[0]?.backup, true);
    assert.ok(on.calls.some((call) => /^logger .*db-update luar/.test(call)));
    assert.match((await succeeds(["db", "auto-backup", "luar", "off"])).out, /tidak lagi dicadangkan setiap hari/);
    assert.equal(stored()[0]?.backup, false);
    for (const argv of [["luar"], ["luar", "ya"]]) assert.match((await fails(["db", "auto-backup", ...argv])).out, /pemakaian: sudo shiplite db auto-backup <nama> on\|off/);
  });

  it("restores into a new database after the name is typed, with a key that is never shown", async () => {
    await backedUp();
    await addApp("LAIN=tetap\n");
    await succeeds(["db", "link", "toko", "toko", "--url", "DATABASE_URL"]);
    const before = stored()[0]?.connection.database;
    server.tables = 2;
    const refused = await fails(["db", "restore", "toko"], { answers: ["salah"], secret: keys.privateKey });
    assert.match(refused.out, /aplikasi toko dialihkan/);
    assert.deepEqual(refused.prompts, []);
    const done = await succeeds(["db", "restore", "toko", "latest"], { answers: ["toko"], secret: keys.privateKey });
    assert.match(done.out, /✓ Database "toko" dipulihkan\.\nDatabase sebelumnya: sudo shiplite db previous toko$/m);
    assert.doesNotMatch(done.out, /\[agent\]/);
    assert.notEqual(stored()[0]?.connection.database, before);
    assert.deepEqual(loaded, [stored()[0]?.connection.database]);
    for (const secret of [keys.privateKey, passwordOf()]) assert.ok(!done.out.includes(secret) && !done.calls.join("\n").includes(secret));

    const listed = (await succeeds(["db", "previous", "toko"])).out;
    assert.match(listed, new RegExp(`^${before} di 127\\.0\\.0\\.1:\\d+: disimpan sampai .*sudo shiplite db previous toko ${before}$`, "m"));
    await succeeds(["db", "previous", "toko", String(before)], { answers: ["toko"] });
    assert.equal(stored()[0]?.connection.database, before);
  });

  it("of two previous databases with one name it asks which one, or takes --until", async () => {
    await succeeds(["db", "connect", "luar", "--tls", "off"], { secret: OUTSIDE });
    const [older, newer] = ["2098-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z"];
    const reset = () =>
      updateDatabases({ paths: spacePaths(env.paths, "main"), sys: fakeSystem().sys }, (list) =>
        list.map((item) => ({ ...item, connection: { ...item.connection, host: "db.example.test" }, previous: [older, newer].map((until, index) => ({ connection: { ...item.connection, host: `db${index}.example.test`, database: "neondb" }, until })) })),
      );
    await reset();
    const listed = (await succeeds(["db", "previous", "luar"])).out;
    assert.match(listed, new RegExp(`^neondb di db0\\.example\\.test:\\d+: disimpan sampai ${older}\\. Pakai kembali: sudo shiplite db previous luar neondb --until ${older}$`, "m"));
    const host = () => stored()[0]?.connection.host;
    for (const answer of ["", "0", "3", "satu"]) {
      const { out } = await fails(["db", "previous", "luar", "neondb"], { answers: [answer, "luar"] });
      assert.match(out, /1\. db1\.example\.test:\d+, disimpan sampai 2099.*\n2\. db0\.example\.test:\d+, disimpan sampai 2098/);
      assert.match(out, /nomor itu tidak ada dalam daftar; tidak ada yang diubah/);
    }
    assert.match((await fails(["db", "previous", "luar", "neondb", "--until", "2097-01-01T00:00:00.000Z"])).out, /nama dan masa simpan itu/);
    assert.match((await fails(["db", "previous", "luar", "--until", older])).out, /pemakaian: sudo shiplite db previous/);
    assert.equal(host(), "db.example.test");
    const chosen = await succeeds(["db", "previous", "luar", "neondb"], { answers: ["2", "luar"] });
    assert.match(chosen.out, /memakai kembali database "neondb" di db0\.example\.test/);
    assert.equal(host(), "db0.example.test");
    await reset();
    await succeeds(["db", "previous", "luar", "neondb", "--until", newer], { answers: ["luar"] });
    assert.equal(host(), "db1.example.test");
  });

  for (const space of ["main", "Budi"]) {
    it(`the backups of a server that was lost: found, verified and restored as a new database (space ${space})`, async () => {
      const where = space === "main" ? [] : ["--space", space];
      const own = space === "main" ? "main" : budi;
      connectStorage(own);
      await succeeds(["db", "create", "toko", ...where]);
      await succeeds(["db", "backup", "toko", ...where]);
      const old = stored(own)[0]?.id ?? "";
      const none = "Tidak ada cadangan database milik server atau ruang lain di penyimpanan ini.";
      assert.ok((await succeeds(["db", "backups", "--found", ...where])).out.includes(none), "its own are not");
      // Removed here with its backups kept: on the list already.
      await succeeds(["db", "remove", "toko", ...where], { answers: ["toko"] });
      assert.ok((await succeeds(["db", "backups", "--found", ...where])).out.includes(none));
      // The new server knows nothing.
      fs.rmSync(spacePaths(env.paths, own).backupState);
      const kept = new Map(objects);
      objects.set("databases/bukan-kami/2026-12-24T03-00-00Z.tar.gz.spb", Buffer.alloc(9));
      const found = (await succeeds(["db", "backups", "--found", ...where])).out;
      assert.match(found, new RegExp(`^ID +CADANGAN +TERBARU +TOTAL\\n${old} +\\d +\\d{4}-\\d\\d-\\d\\dT[^ ]+ +\\S+ \\S+$`, "m"));
      const option = own === "main" ? "" : ` --space ${budi}`;
      assert.ok(found.includes(`sudo shiplite db verify ${old} latest --key-file <berkas>${option}`), found);
      assert.ok(found.includes(`sudo shiplite db restore ${old} --as <nama baru> --key-file <berkas>${option}`), found);
      assert.ok(!found.includes("bukan-kami") && !found.includes("toko"));
      const file = path.join(env.root, "kunci");
      fs.writeFileSync(file, keys.privateKey);
      const verified = (await succeeds(["db", "verify", old, "latest", "--key-file", file, ...where])).out;
      assert.match(verified, /Isinya database "toko" dari PostgreSQL 16\.4[^]*✓ Cadangan dapat dibuka dan isinya utuh/);
      assert.match((await fails(["db", "restore", old, "--key-file", file, ...where])).out, new RegExp(`sudo shiplite db restore ${old} --as <nama baru>${option}`));
      const restored = await succeeds(["db", "restore", old, "--as", "toko_baru", "--key-file", file, ...where], { answers: ["toko_baru"] });
      assert.match(restored.out, /✓ Database "toko_baru" dibuat dari cadangan/);
      const [made] = stored(own);
      assert.deepEqual([stored(own).length, made?.name, made?.id === old, loaded], [1, "toko_baru", false, [made?.connection.database]]);
      // A backup after it leaves the old folder alone, and it is still found.
      await succeeds(["db", "backup", "toko_baru", ...where]);
      for (const [key, body] of kept) assert.ok(objects.get(key)?.equals(body), key);
      const again = (await succeeds(["db", "backups", "--found", ...where])).out;
      assert.ok(again.includes(old) && !again.includes(String(made?.id)));
    });
  }

  it("an id of another space, or one without backups, is not found; no other command takes an id that was found", async () => {
    connectStorage();
    connectStorage(budi);
    await succeeds(["db", "create", "toko", "--space", budi]);
    await succeeds(["db", "backup", "toko", "--space", budi]);
    const theirs = stored(budi)[0]?.id ?? "";
    // As if a copy of it were in the storage of this space.
    const copy = (/** @type {string} */ id) => {
      for (const [key, body] of [...objects]) if (key.includes(theirs)) objects.set(`databases/${id}/${path.basename(key)}`, body);
    };
    copy(theirs);
    const attempts = (/** @type {string} */ id) => [["backups", id], ["verify", id], ["restore", id, "--as", "baru"]];
    for (const id of [theirs, "dzzzzzzz9"]) for (const args of attempts(id)) assert.match((await fails(["db", ...args], { answers: ["baru"], secret: keys.privateKey })).out, /tidak ditemukan|--as hanya untuk/);
    // Also when it was removed there.
    await succeeds(["db", "remove", "toko", "--space", budi], { answers: ["toko"] });
    for (const args of attempts(theirs)) assert.match((await fails(["db", ...args], { answers: ["baru"], secret: keys.privateKey })).out, /tidak ditemukan|--as hanya untuk/);
    assert.ok(!(await succeeds(["db", "backups", "--found"])).out.includes(theirs));
    copy("dlama0001");
    for (const sub of ["backup", "show", "test", "remove", "password", "previous"]) assert.match((await fails(["db", sub, "dlama0001"])).out, /tidak ditemukan/, sub);
    // A file of another database under a found id.
    assert.match((await fails(["db", "verify", "dlama0001"], { secret: keys.privateKey })).out, /isinya milik database lain/);
    for (const args of [["backups"], ["backups", "toko", "--found"]]) assert.match((await fails(["db", ...args])).out, /pemakaian: sudo shiplite db backups/);
  });

  it("refuses the private key of another pair, from a file, and changes nothing", async () => {
    await backedUp();
    const file = path.join(env.root, "kunci");
    fs.writeFileSync(file, `${generateBackupKeys().privateKey}\n`);
    const { out, prompts } = await fails(["db", "restore", "toko", "--key-file", file], { answers: ["toko"] });
    assert.match(out, /bukan pasangan kunci publik/);
    assert.deepEqual(prompts, []);
    assert.deepEqual([loaded, listJobs({ paths: env.paths, sys: fakeSystem().sys }).filter(({ type }) => type === "db-restore")], [[], []]);
  });

  it("asks for the empty database of a connected one without showing it", async () => {
    connectStorage();
    await succeeds(["db", "connect", "luar", "--tls", "off"], { secret: OUTSIDE });
    await succeeds(["db", "backup", "luar"]);
    const target = `postgresql://pemilik:${SECRET}@db.example.test:5433/kosong`;
    const done = await succeeds(["db", "restore", "luar", "--tls", "off"], { answers: ["luar"], secrets: [target, keys.privateKey] });
    assert.match(done.out, /database lain yang kosong/);
    assert.equal(stored()[0]?.connection.database, "kosong");
    assert.deepEqual(loaded, ["kosong"]);
    assert.ok(!done.out.includes(SECRET), done.out);
  });

  it("removes with a last backup, and makes the database again with --as, in its space", async () => {
    await backedUp(budi);
    const removed = await succeeds(["db", "remove", "toko", "--space", "Budi"], { answers: ["toko"] });
    assert.match(removed.out, /Cadangan terakhir dibuat lebih dahulu/);
    const [, id = ""] = new RegExp(`sudo shiplite db restore (d[a-z0-9]{8}) --as <nama baru> --space ${budi}`).exec(removed.out) ?? [];
    assert.ok(id, removed.out);
    assert.deepEqual(stored(budi), []);
    const where = ["--space", "Budi"];
    assert.match((await succeeds(["db", "list", ...where])).out, /Sudah dihapus, cadangannya masih ada: toko/);
    assert.match((await succeeds(["db", "backups", "toko", ...where])).out, /--as <nama baru>/);
    assert.match((await fails(["db", "restore", "toko", ...where])).out, /sudah dihapus.*--as <nama baru>/);
    await succeeds(["db", "restore", id, "--as", "gudang", ...where], { answers: ["gudang"], secret: keys.privateKey });
    assert.deepEqual(stored(budi).map(({ name }) => name), ["gudang"]);
  });

  it("changes the password after the name is typed", async () => {
    await succeeds(["db", "create", "toko"]);
    const before = passwordOf();
    await fails(["db", "password", "toko"], { answers: ["ya"] });
    assert.equal(passwordOf(), before);
    const done = await succeeds(["db", "password", "toko"], { answers: ["toko"] });
    assert.notEqual(passwordOf(), before);
    assert.ok(!done.out.includes(passwordOf()) && !done.out.includes(before), done.out);
  });
});

describe("import and copy", () => {
  const jobs = () => listJobs({ paths: env.paths, sys: fakeSystem().sys }).filter(({ type }) => type === "db-import");
  const file = () => {
    const name = path.join(env.root, "data.sql");
    fs.writeFileSync(name, "CREATE TABLE a (x int);\nCREATE TABLE b (x int);\n");
    return name;
  };

  it("loads a file into a new database after the name is typed, and leaves the file", async () => {
    await succeeds(["db", "create", "toko", "--space", "Budi"]);
    const name = file();
    server.tables = 1;
    assert.match((await fails(["db", "import", "toko", name, "--space", "Budi"], { answers: ["ya"] })).out, /konfirmasi tidak cocok/);
    assert.deepEqual([stored(budi)[0]?.connection.database, jobs()], ["toko", []]);
    server.tables = 0;
    const { out } = await succeeds(["db", "import", "toko", name, "--space", "Budi"], { answers: ["toko"] });
    assert.match(out, /Impor selesai: 2 tabel\./);
    assert.match(out, /disimpan 7 hari/);
    assert.deepEqual([stored(budi)[0]?.connection.database, loaded, fs.existsSync(name)], ["toko_2", ["toko_2"], true]);
    assert.deepEqual(jobs().map(({ target, space, status }) => [target, space, status]), [["toko", budi, "ok"]]);
    assert.ok(!out.includes(passwordOf(budi)));
  });

  it("refuses what is not a file before anything is typed", async () => {
    await succeeds(["db", "create", "toko"]);
    const link = path.join(env.root, "tautan");
    fs.symlinkSync(file(), link);
    for (const [name, message] of /** @type {[string, RegExp][]} */ ([[path.join(env.root, "tidak-ada"), /tidak ditemukan/], [env.root, /harus berkas biasa/], [link, /bukan tautan/], ["/dev/zero", /harus berkas biasa/]])) {
      const { out } = await fails(["db", "import", "toko", name], { answers: ["toko"] });
      assert.match(out, message);
      assert.doesNotMatch(out, /Ketik nama/);
    }
    assert.deepEqual(jobs(), []);
  });

  it("copies another database, of which the address is asked without showing it", async () => {
    await succeeds(["db", "create", "toko"]);
    const { out, prompts, calls } = await succeeds(["db", "copy", "toko", "--tls", "off"], { secret: OUTSIDE, answers: ["toko"] });
    assert.match(prompts[0] ?? "", /tidak tampil/);
    assert.match(out, /Impor selesai: 2 tabel\./);
    assert.deepEqual([stored()[0]?.connection.database, loaded], ["toko_2", ["toko_2"]]);
    for (const text of [out, calls.join("\n"), JSON.stringify(jobs())]) assert.ok(!text.includes(SECRET), text);
    server.loginFails = true;
    assert.match((await fails(["db", "copy", "toko", "--tls", "off"], { secret: OUTSIDE, answers: ["toko"] })).out, /tes koneksi database sumber gagal/);
    assert.equal(jobs().length, 1);
  });

  it("reads the address and the name from a pipe, one line each", () => {
    const script = `import { pipedLine } from ${JSON.stringify(new URL("../lib/cli.js", import.meta.url).href)}; console.log(JSON.stringify([pipedLine(), pipedLine(), pipedLine(), pipedLine()]))`;
    const out = execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script], { input: "postgresql://é@x\r\ntoko\nakhir", encoding: "utf8" });
    assert.deepEqual(JSON.parse(out), ["postgresql://é@x", "toko", "akhir", ""]);
  });

  it("is only for a database that was made here", async () => {
    await succeeds(["db", "connect", "luar", "--tls", "off"], { secret: OUTSIDE });
    for (const args of [["import", "luar", file()], ["copy", "luar"]]) {
      const { out, prompts } = await fails(["db", ...args], { secret: OUTSIDE, answers: ["luar"] });
      assert.match(out, /Impor hanya untuk database yang dibuat Shiplite di server ini\./);
      assert.deepEqual(prompts, []);
    }
  });
});

describe("a database that the server refused to drop", () => {
  const REASON = "server menolak menghapusnya";
  /** As db-admin leaves it: the record stays, with the reason. */
  async function marked() {
    await succeeds(["db", "create", "toko"]);
    await updateDatabases({ paths: spacePaths(env.paths, "main"), sys: fakeSystem().sys }, (list) =>
      list.map((database) => ({ ...database, pending: { ...database.connection, maker: null, kept: REASON } })),
    );
  }

  it("list and show say its state and the reason, and give no address", async () => {
    await marked();
    const listed = (await succeeds(["db", "list"])).out;
    assert.match(listed, /^NAMA\s.*\sSTATUS$/m);
    assert.match(listed, /^toko\s.*\sgagal dihapus$/m);
    assert.ok(listed.includes(`! toko: ${REASON}`), listed);
    assert.match(listed, /db remove toko --without-backup.*--forget/);
    const shown = (await succeeds(["db", "show", "toko"])).out;
    assert.match(shown, /^Status\s+gagal dihapus: server menolak/m);
    assert.doesNotMatch(shown, /^Alamat|--show-password/m);
    for (const argv of [["show", "toko", "--show-password"], ["test", "toko"]]) {
      assert.match((await fails(["db", ...argv])).out, /hanya dapat dihapus sekali lagi atau dilupakan/, argv.join(" "));
    }
  });

  it("remove tries the drop again", async () => {
    await marked();
    await succeeds(["db", "remove", "toko", "--without-backup"], { answers: ["toko"] });
    assert.deepEqual(stored(), []);
    assert.equal(server.databases.size, 0);
  });

  it("remove --forget takes it off the list and says what stays on the server", async () => {
    await marked();
    assert.match((await fails(["db", "remove", "toko", "--forget"], { answers: ["salah"] })).out, /konfirmasi tidak cocok/);
    const { out } = await succeeds(["db", "remove", "toko", "--forget"], { answers: ["toko"] });
    assert.match(out, /Database toko dan penggunanya u_[a-z0-9]+ tetap ada di server ini/);
    assert.deepEqual(stored(), []);
    assert.equal(server.databases.size, 1);
  });

  it("--forget is refused for a healthy database that was made here, and with --without-backup", async () => {
    await succeeds(["db", "create", "toko"]);
    assert.match((await fails(["db", "remove", "toko", "--forget"], { answers: ["toko"] })).out, /--forget hanya untuk database yang gagal dihapus/);
    assert.match((await fails(["db", "remove", "toko", "--forget", "--without-backup"], { answers: ["toko"] })).out, /pilih salah satu/);
    assert.equal(stored().length, 1);
  });
});

describe("suggested commands", () => {
  /** The arguments a shell gives `sudo` for this line, without running anything else in it. */
  const argumentsOf = (/** @type {string} */ command) =>
    execFileSync("sh", ["-c", `sudo() { printf '%s\\0' "$@"; }; ${command}`], { cwd: env.root, encoding: "utf8" }).split("\0").slice(0, -1);
  /** @param {string} name */
  const renamed = (name) =>
    updateDatabases({ paths: spacePaths(env.paths, "main"), sys: fakeSystem().sys }, (list) => list.map((database) => ({ ...database, name })));

  it("a name chosen by a user never becomes a command of its own", async () => {
    await succeeds(["db", "create", "toko"]);
    for (const name of ["a$(touch kena)", "a`touch kena`", "a'; touch kena; '", "dua kata", 'kutip"$HOME\\']) {
      await renamed(name);
      const command = /^Dengan kata sandi: (sudo .*)$/m.exec((await succeeds(["db", "show", stored()[0]?.id ?? ""])).out)?.[1] ?? "";
      assert.deepEqual(argumentsOf(command), ["shiplite", "db", "show", name, "--show-password"], command);
      assert.ok(!fs.existsSync(path.join(env.root, "kena")), command);
    }
  });

  it("a name that would be read as an option is replaced by the ID", async () => {
    await succeeds(["db", "create", "toko"]);
    await renamed("--show-password");
    const id = stored()[0]?.id ?? "";
    const { out } = await succeeds(["db", "show", id]);
    assert.ok(out.includes(`sudo shiplite db show ${id} --show-password`), out);
  });

  it("name their space, so that a copied line never reaches the database of the same name in the main space", async () => {
    await succeeds(["db", "create", "toko"]);
    await succeeds(["db", "create", "toko", "--space", "Budi"]);
    const shown = (await succeeds(["db", "show", "toko", "--space", "Budi"])).out;
    const show = /^Dengan kata sandi: (sudo .*)$/m.exec(shown)?.[1] ?? "";
    assert.deepEqual(argumentsOf(show), ["shiplite", "db", "show", "toko", "--show-password", "--space", budi]);
    server.loginFails = true;
    const retry = /Ulangi: (sudo .*)$/m.exec((await fails(["db", "create", "gudang", "--space", "Budi"])).out)?.[1] ?? "";
    assert.deepEqual(argumentsOf(retry), ["shiplite", "db", "test", "gudang", "--space", budi]);

    await updateDatabases({ paths: spacePaths(env.paths, budi), sys: fakeSystem().sys }, (list) =>
      list.map((database) => ({ ...database, pending: { ...database.connection, maker: null, kept: "server menolak" } })),
    );
    const listed = (await succeeds(["db", "list", "--space", "Budi"])).out;
    const [removal = "", forgetting = ""] = [...listed.split("\n").find((line) => line.startsWith("! toko"))?.matchAll(/sudo shiplite db remove [^,]*/g) ?? []].map(([line]) => line);
    for (const [line, flag] of [[removal, "--without-backup"], [forgetting, "--forget"]]) {
      assert.deepEqual(argumentsOf(line ?? ""), ["shiplite", "db", "remove", "toko", flag, "--space", budi], line);
    }
    const inShow = (await succeeds(["db", "show", "toko", "--space", "Budi"])).out;
    assert.match(inShow, new RegExp(`sudo shiplite db remove toko --without-backup --space ${budi}`));
    // As copied from the list: only the database of that space goes.
    const { out } = await succeeds(argumentsOf(removal).slice(1), { answers: ["toko"] });
    assert.match(out, /HAPUS database "toko" di ruang "Budi"/);
    assert.equal(stored().length, 1);
    assert.deepEqual(stored(budi).map(({ name }) => name), ["gudang"]);
  });

  it("a database that is not found is looked up in the same space", async () => {
    assert.match((await fails(["db", "test", "toko", "--space", "Budi"])).out, new RegExp(`sudo shiplite db list --space ${budi}`));
    assert.match((await succeeds(["db", "list", "--space", "Budi"])).out, new RegExp(`sudo shiplite db create <nama> --space ${budi}`));
  });

  it("a name with :// is replaced by the ID, because it would be refused as an argument", async () => {
    await succeeds(["db", "create", "toko"]);
    await renamed("http://toko");
    const id = stored()[0]?.id ?? "";
    const { out } = await succeeds(["db", "show", id]);
    assert.ok(out.includes(`sudo shiplite db show ${id} --show-password`), out);
  });

  it("after connecting, the next command is safe to copy", async () => {
    const name = "a$(touch kena) `x` 'y'";
    const { out } = await succeeds(["db", "connect", name, "--tls", "off"], { secret: OUTSIDE });
    const command = /^Berikutnya: (sudo .*) <aplikasi>$/m.exec(out)?.[1] ?? "";
    assert.deepEqual(argumentsOf(command), ["shiplite", "db", "link", name], command);
    assert.ok(!fs.existsSync(path.join(env.root, "kena")));
  });
});

describe("spaces", () => {
  it("works in the space of --space, and in that of the app for link", async () => {
    const created = await succeeds(["db", "create", "toko", "--space", "Budi"]);
    // Completed with an app of another space, the copied line is refused.
    assert.ok(created.out.includes(`Berikutnya: sudo shiplite db link toko <aplikasi> --space ${budi}`), created.out);
    assert.equal(stored(budi).length, 1);
    assert.match((await succeeds(["db", "list"])).out, /Belum ada database/);
    assert.match((await fails(["db", "test", "toko"])).out, /tidak ditemukan/);
    await addApp("LAIN=tetap\n", budi);
    assert.match((await fails(["db", "link", "toko", "toko", "--url", "DATABASE_URL", "--space", "main"])).out, /tidak berada di ruang/);
    await succeeds(["db", "link", "toko", "toko", "--url", "DATABASE_URL"]);
    await succeeds(["db", "unlink", "toko", "toko"], { answers: ["toko"] });
    await succeeds(["db", "remove", "toko", "--without-backup", "--space", "Budi"], { answers: ["toko"] });
    assert.deepEqual(stored(budi), []);
    assert.deepEqual(listJobs({ paths: env.paths, sys: fakeSystem().sys }).map(({ type, space, status }) => [type, space, status]), [["db-remove", budi, "ok"]]);
  });
});
