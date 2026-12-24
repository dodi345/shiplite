// @ts-check
// `shiplite db …` (lib/cli-db.js). The database server here is a list of names that answers the SQL of lib/db-sql.js, and
// the unit of a connection test answers as lib/db-probe.js would.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { main, USAGE } from "../lib/cli.js";
import { readDatabases, updateDatabases } from "../lib/databases.js";
import { deploy } from "../lib/deploy.js";
import { listJobs } from "../lib/jobs.js";
import { appPaths, createAppAccount } from "../lib/registry.js";
import { createSpace, spacePaths } from "../lib/spaces.js";
import { createTestEnv, fakeSystem, makeArchive, NODE_FILES, nodeManifest } from "./helpers.js";

/** @typedef {import("../lib/system.js").RunResult} RunResult */

const SECRET = "Sangat-Rahasia-42";
const OUTSIDE = `postgresql://pemilik:${SECRET}@db.example.test:5433/luar`;

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {{ databases: Map<string, string>, roles: Set<string>, installed: boolean, loginFails: boolean }} */
let server;
let budi = "";
beforeEach(async () => {
  env = createTestEnv();
  server = { databases: new Map(), roles: new Set(), installed: true, loginFails: false };
  budi = (await createSpace({ paths: env.paths, sys: fakeSystem().sys }, { name: "Budi", limits: null })).id;
  installTool();
});
afterEach(() => env.cleanup());

const TOOL_DIR = () => path.join(env.paths.root, "usr/lib/postgresql/16/bin");
function installTool() {
  fs.mkdirSync(TOOL_DIR(), { recursive: true });
  for (const program of ["psql", "pg_dump", "pg_restore"]) fs.writeFileSync(path.join(TOOL_DIR(), program), "");
}

const ok = (/** @type {string} */ stdout = "") => ({ status: 0, stdout, stderr: "" });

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
  if (sql.includes("FROM pg_class")) return ok(`${server.databases.get(args.at(-1) ?? "")}\n0\n`);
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
 * @param {{ answers?: string[], secret?: string, health?: (url: string) => number }} [opts]
 */
async function run(argv, { answers = [], secret = "", health } = {}) {
  const fake = fakeSystem({ health, pipe: (cmd) => (cmd === "systemd-run" ? probe() : {}) });
  const { run: original } = fake.sys;
  fake.sys.run = (cmd, args, opts) => {
    // apt, however it is started
    if (args.includes("install") && args.includes("postgresql-client-16")) installTool();
    return postgres(cmd, args, opts?.input ?? "") ?? original(cmd, args, opts);
  };
  /** @type {string[]} */
  const prompts = [];
  const code = await main(argv, {
    paths: env.paths,
    sys: fake.sys,
    ask: async () => answers.shift() ?? "",
    readSecret: async (prompt) => {
      prompts.push(prompt ?? "");
      return secret;
    },
  });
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
    for (const sub of ["install", "uninstall", "list", "create", "connect", "link", "unlink", "test", "show", "remove"]) assert.match(USAGE, new RegExp(`db ${sub}\\b`), sub);
    assert.doesNotMatch(USAGE, /db (backup|restore|import|password)\b/);
  });

  it("refuses a password or an address as an argument, without repeating it", async () => {
    for (const argv of [["connect", "luar", OUTSIDE], ["create", "toko", SECRET], ["connect", "luar", `--password=${SECRET}`], ["link", "toko", "web", "--url", OUTSIDE], ["show", "toko", `--sandi=${SECRET}`]]) {
      const { out } = await fails(["db", ...argv]);
      assert.match(out, /tidak boleh ditulis sebagai argumen/, argv.join(" "));
      assert.ok(!out.includes(SECRET), out);
    }
  });

  it("refuses --space where the whole server is meant, and unknown subcommands and options", async () => {
    assert.match((await fails(["db", "install", "postgres", "--space", "Budi"])).out, /--space tidak berlaku untuk perintah "db install"/);
    assert.match((await fails(["db", "backup", "toko"])).out, /pemakaian: sudo shiplite db install \|/);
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

describe("create, list, show, and test", () => {
  it("makes a database, says it is not backed up, tests it, and never prints the password", async () => {
    const created = await succeeds(["db", "create", "toko"]);
    assert.match(created.out, /✓ Database PostgreSQL "toko" dibuat/);
    assert.match(created.out, /belum dicadangkan/);
    assert.match(created.out, /✓ Boleh membuat tabel/);
    assert.match(created.out, /Berikutnya: sudo shiplite db link toko <aplikasi>/);
    const listed = await succeeds(["db", "list"]);
    assert.match(listed.out, /^NAMA\s+ID\s+JENIS\s+ASAL\s+UKURAN\s+KONEKSI\s+APLIKASI$/m);
    assert.match(listed.out, /^toko\s+d[a-z0-9]{8}\s+PostgreSQL\s+dibuat di sini\s+8 KB\s+2\/15\s+-$/m);
    const password = passwordOf();
    for (const out of [created.out, listed.out, (await succeeds(["db", "test", "toko"])).out]) assert.ok(!out.includes(password), out);
  });

  it("says under which name it is listed when the name is taken in the space", async () => {
    await succeeds(["db", "create", "toko"]);
    const { out } = await succeeds(["db", "create", "toko"]);
    assert.match(out, /Nama "toko" sudah dipakai di ruang ini, jadi database ini dicatat sebagai "toko_2"/);
    assert.match(out, /sudo shiplite db link toko_2 <aplikasi>/);
  });

  it("shows the address without the password unless --sandi is given", async () => {
    await succeeds(["db", "create", "toko"]);
    const password = passwordOf();
    const hidden = await succeeds(["db", "show", "toko"]);
    assert.match(hidden.out, /^Alamat\s+postgresql:\/\/u_[a-z0-9]+@127\.0\.0\.1:5432\/toko$/m);
    assert.ok(!hidden.out.includes(password));
    const shown = await succeeds(["db", "show", "toko", "--sandi"]);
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
  it("asks for the address without showing it, and stores only what passes the test or --tetap", async () => {
    server.loginFails = true;
    const refused = await fails(["db", "connect", "luar", "--tls", "off"], { secret: OUTSIDE });
    assert.match(refused.out, /tidak ada yang disimpan/);
    assert.deepEqual(stored(), []);
    const kept = await succeeds(["db", "connect", "luar", "--tls", "off", "--tetap"], { secret: OUTSIDE });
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
  it("proposes the variables of the app, asks, and keeps another value unless --ganti", async () => {
    await succeeds(["db", "create", "toko"]);
    await addApp("LAIN=tetap\nDB_HOST=lama.example.test\nDB_PASSWORD=\n");
    assert.match((await fails(["db", "link", "toko", "toko"], { answers: [""] })).out, /dibatalkan/);
    const taken = await fails(["db", "link", "toko", "toko"], { answers: ["ya"] });
    assert.match(taken.out, /DB_HOST.*tambahkan --ganti/s);
    assert.doesNotMatch(taken.out, /lama\.example/);
    const linked = await succeeds(["db", "link", "toko", "toko", "--ganti"], { answers: ["ya"] });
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
    await succeeds(["db", "link", "toko", "toko", "--url", "DATABASE_URL", "--db", "--ganti"]);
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
    await succeeds(["db", "unlink", "toko", "toko", "--simpan-variabel"]);
    assert.match(envText(), /^DATABASE_URL=/m);
    await succeeds(["db", "link", "toko", "toko", "--url", "DATABASE_URL", "--ganti"]);
    await succeeds(["db", "unlink", "toko", "toko"], { answers: ["toko"] });
    assert.doesNotMatch(envText(), /DATABASE_URL/);
  });
});

describe("remove", () => {
  it("needs --tanpa-cadangan and the name, and refuses a linked database", async () => {
    await succeeds(["db", "create", "toko"]);
    assert.match((await fails(["db", "remove", "toko"])).out, /--tanpa-cadangan/);
    assert.match((await fails(["db", "remove", "toko", "--tanpa-cadangan"], { answers: ["salah"] })).out, /konfirmasi tidak cocok/);
    await addApp("LAIN=tetap\n");
    await succeeds(["db", "link", "toko", "toko", "--url", "DATABASE_URL"]);
    assert.match((await fails(["db", "remove", "toko", "--tanpa-cadangan"])).out, /masih dipakai aplikasi toko/);
    await succeeds(["db", "unlink", "toko", "toko"], { answers: ["toko"] });
    await succeeds(["db", "remove", "toko", "--tanpa-cadangan"], { answers: ["toko"] });
    assert.deepEqual(stored(), []);
    assert.equal(server.databases.size, 0);
  });

  it("a connected database only leaves the list", async () => {
    await succeeds(["db", "connect", "luar", "--tls", "off"], { secret: OUTSIDE });
    const { out } = await succeeds(["db", "remove", "luar"], { answers: ["luar"] });
    assert.match(out, /dikeluarkan dari daftar/);
    assert.deepEqual(stored(), []);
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
    assert.match(listed, /db remove toko --tanpa-cadangan.*--lupakan/);
    const shown = (await succeeds(["db", "show", "toko"])).out;
    assert.match(shown, /^Status\s+gagal dihapus: server menolak/m);
    assert.doesNotMatch(shown, /^Alamat|--sandi/m);
    for (const argv of [["show", "toko", "--sandi"], ["test", "toko"]]) {
      assert.match((await fails(["db", ...argv])).out, /hanya dapat dihapus sekali lagi atau dilupakan/, argv.join(" "));
    }
  });

  it("remove tries the drop again", async () => {
    await marked();
    await succeeds(["db", "remove", "toko", "--tanpa-cadangan"], { answers: ["toko"] });
    assert.deepEqual(stored(), []);
    assert.equal(server.databases.size, 0);
  });

  it("remove --lupakan takes it off the list and says what stays on the server", async () => {
    await marked();
    assert.match((await fails(["db", "remove", "toko", "--lupakan"], { answers: ["salah"] })).out, /konfirmasi tidak cocok/);
    const { out } = await succeeds(["db", "remove", "toko", "--lupakan"], { answers: ["toko"] });
    assert.match(out, /Database toko dan penggunanya u_[a-z0-9]+ tetap ada di server ini/);
    assert.deepEqual(stored(), []);
    assert.equal(server.databases.size, 1);
  });

  it("--lupakan is refused for a healthy database that was made here, and with --tanpa-cadangan", async () => {
    await succeeds(["db", "create", "toko"]);
    assert.match((await fails(["db", "remove", "toko", "--lupakan"], { answers: ["toko"] })).out, /--lupakan hanya untuk database yang gagal dihapus/);
    assert.match((await fails(["db", "remove", "toko", "--lupakan", "--tanpa-cadangan"], { answers: ["toko"] })).out, /pilih salah satu/);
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
      assert.deepEqual(argumentsOf(command), ["shiplite", "db", "show", name, "--sandi"], command);
      assert.ok(!fs.existsSync(path.join(env.root, "kena")), command);
    }
  });

  it("a name that would be read as an option is replaced by the ID", async () => {
    await succeeds(["db", "create", "toko"]);
    await renamed("--sandi");
    const id = stored()[0]?.id ?? "";
    const { out } = await succeeds(["db", "show", id]);
    assert.ok(out.includes(`sudo shiplite db show ${id} --sandi`), out);
  });

  it("name their space, so that a copied line never reaches the database of the same name in the main space", async () => {
    await succeeds(["db", "create", "toko"]);
    await succeeds(["db", "create", "toko", "--space", "Budi"]);
    const shown = (await succeeds(["db", "show", "toko", "--space", "Budi"])).out;
    const show = /^Dengan kata sandi: (sudo .*)$/m.exec(shown)?.[1] ?? "";
    assert.deepEqual(argumentsOf(show), ["shiplite", "db", "show", "toko", "--sandi", "--space", budi]);
    server.loginFails = true;
    const retry = /Ulangi: (sudo .*)$/m.exec((await fails(["db", "create", "gudang", "--space", "Budi"])).out)?.[1] ?? "";
    assert.deepEqual(argumentsOf(retry), ["shiplite", "db", "test", "gudang", "--space", budi]);

    await updateDatabases({ paths: spacePaths(env.paths, budi), sys: fakeSystem().sys }, (list) =>
      list.map((database) => ({ ...database, pending: { ...database.connection, maker: null, kept: "server menolak" } })),
    );
    const listed = (await succeeds(["db", "list", "--space", "Budi"])).out;
    const [removal = "", forgetting = ""] = [...listed.split("\n").find((line) => line.startsWith("! toko"))?.matchAll(/sudo shiplite db remove [^,]*/g) ?? []].map(([line]) => line);
    for (const [line, flag] of [[removal, "--tanpa-cadangan"], [forgetting, "--lupakan"]]) {
      assert.deepEqual(argumentsOf(line ?? ""), ["shiplite", "db", "remove", "toko", flag, "--space", budi], line);
    }
    const inShow = (await succeeds(["db", "show", "toko", "--space", "Budi"])).out;
    assert.match(inShow, new RegExp(`sudo shiplite db remove toko --tanpa-cadangan --space ${budi}`));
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
    assert.ok(out.includes(`sudo shiplite db show ${id} --sandi`), out);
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
    await succeeds(["db", "remove", "toko", "--tanpa-cadangan", "--space", "Budi"], { answers: ["toko"] });
    assert.deepEqual(stored(budi), []);
    assert.deepEqual(listJobs({ paths: env.paths, sys: fakeSystem().sys }).map(({ type, space, status }) => [type, space, status]), [["db-remove", budi, "ok"]]);
  });
});
