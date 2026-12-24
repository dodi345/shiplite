// @ts-check
// The test of a connection. The program that runs in the unit is the real one, with a real port; psql and mariadb are
// scripts that answer as the real ones did on 2026-12-24 (PostgreSQL 16, MariaDB 10.11).
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { handleRequest } from "../lib/agent.js";
import { maskSecrets } from "../lib/agent-admin.js";
import { testConnection } from "../lib/db-probe.js";
import { realPipe } from "../lib/system.js";
import { createSpace, setFrozen } from "../lib/spaces.js";
import { createTestEnv, fakeSystem, mysqlGreeting, TEST_CA } from "./helpers.js";

/** @typedef {import("../lib/databases.js").Connection} Connection */

const PASSWORD = "S4ndi-Rahasia!";
const TOOLS = { postgres: "/usr/lib/postgresql/16/bin/psql", mariadb: "/usr/bin/mariadb", mysql: "/usr/bin/mysql" };
const PSQL_OK = "echo login; echo '16.16 (Ubuntu 16.16-0ubuntu1)'; echo t";
const MARIADB_OK = "printf 'Ssl_cipher\\tTLS_AES_256_GCM_SHA384\\n10.11.14-MariaDB-0ubuntu1\\tUbuntu 24.04\\nt\\n'";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {net.Server} */
let server;
/** @type {Set<net.Socket>} */
const sockets = new Set();
let port = 0;
/** Connections to the port. */
let opened = 0;
/** What the server says first; null = it hangs up. @type {Buffer | null} */
let greeting = null;
beforeEach(async () => {
  env = createTestEnv();
  opened = 0;
  greeting = mysqlGreeting({ tls: true });
  server = net.createServer((socket) => {
    sockets.add(socket);
    opened += 1;
    socket.on("error", () => {});
    if (greeting === null) socket.destroy();
    else socket.write(greeting);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  port = /** @type {net.AddressInfo} */ (server.address()).port;
});
afterEach(() => {
  server.close();
  for (const socket of sockets) socket.destroy();
  env.cleanup();
});

/** A client program that runs this script; it also writes down how it was started. @param {keyof typeof TOOLS} engine @param {string} script */
function install(engine, script) {
  const others = { postgres: ["pg_dump", "pg_restore"], mariadb: ["mariadb-dump"], mysql: ["mysqldump"] }[engine];
  const file = path.join(env.root, TOOLS[engine]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const other of others) fs.writeFileSync(path.join(path.dirname(file), other), "");
  fs.writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$@" > '${env.root}/args'\nenv > '${env.root}/env'\n${script}\n`, { mode: 0o755 });
}
const seen = (/** @type {"args" | "env"} */ what) => fs.readFileSync(path.join(env.root, what), "utf8").trimEnd().split("\n");

const REPORT = "Running as unit: run-u1.service\nFinished with result: success\nMain processes terminated with: code=exited/status=0\n";

/**
 * systemd-run without systemd: runs the command of the unit here, with the environment of the unit.
 * @param {{ limitMs?: number }} [change] shorter than the test itself allows
 */
const units = (change = {}) =>
  fakeSystem({
    pipe: async (_cmd, args, input) => {
      const environment = args.filter((arg) => arg.startsWith("--setenv=")).map((arg) => `${arg.slice(9)}`);
      const end = args.indexOf("--");
      const [sh = "", ...rest] = args.slice(end + 1).map((arg) => (arg === env.paths.nodeBin ? process.execPath : arg));
      const line = input.indexOf("\n") + 1;
      const question = JSON.parse(input.slice(line));
      question.command[0] = path.join(env.root, question.command[0]);
      const source = (async function* () {
        yield input.slice(0, line) + JSON.stringify({ ...question, ...change });
      })();
      return { ...(await realPipe("env", ["-i", `PATH=${process.env.PATH}`, ...environment, sh, ...rest], { source })), stderr: REPORT };
    },
  });

/** @param {Partial<Connection>} [over] @returns {Connection} */
const connection = (over = {}) => ({ engine: "postgres", host: "127.0.0.1", port, database: "toko", user: "u_toko", password: PASSWORD, tls: "off", ca: null, options: "", ...over });

/** @param {Partial<Connection>} [over] @param {ReturnType<typeof fakeSystem>} [fake] */
async function check(over, fake = units()) {
  const result = await testConnection({ paths: env.paths, sys: fake.sys }, "main", connection(over));
  assert.ok(!("missing" in result), "the client program is there");
  assert.ok(!JSON.stringify(result).includes(PASSWORD) && !fake.calls.join("\n").includes(PASSWORD));
  for (const { ms } of result.steps) assert.ok(Number.isInteger(ms) && ms >= 0, String(ms));
  return { ...result, passed: result.steps.map(({ step, ok }) => `${step} ${ok ? "ok" : "failed"}`), problem: result.steps.at(-1)?.problem ?? null };
}

const ALL_PASSED = ["address ok", "port ok", "login ok", "database ok", "create-table ok"];

describe("testConnection", () => {
  it("PostgreSQL: every step in order, with the version of the server", async () => {
    install("postgres", PSQL_OK);
    const { passed, server: found, encrypted, problem } = await check();
    assert.deepEqual([passed, found, encrypted, problem], [ALL_PASSED, { product: "postgres", version: "16.16" }, false, null]);
    assert.ok(seen("env").includes(`PGPASSWORD=${PASSWORD}`) && seen("env").includes("PGDATABASE=toko") && seen("env").includes("PGSSLMODE=disable"));
    assert.ok(seen("args").includes("--no-psqlrc") && !seen("args").some((arg) => arg.includes("toko")));
  });

  it("MariaDB and MySQL: the same, and what the server really is", async () => {
    install("mariadb", MARIADB_OK);
    const first = await check({ engine: "mysql", tls: "unverified" });
    assert.deepEqual([first.passed, first.server, first.encrypted], [ALL_PASSED, { product: "mariadb", version: "10.11.14" }, true]);
    // The server counts connections without a login, and may block this server after a number of them.
    assert.equal(opened, 1, "one connection for the port and the greeting");
    assert.ok(seen("env").includes(`MYSQL_PWD=${PASSWORD}`));
    const args = seen("args");
    assert.equal(args[0], "--no-defaults");
    for (const arg of ["--protocol=tcp", "--host=127.0.0.1", `--port=${port}`, "--user=u_toko", "--database=toko", "--local-infile=0"]) assert.ok(args.includes(arg), arg);
    install("mariadb", "printf 'Ssl_cipher\\t\\n8.4.3\\tMySQL Community Server - GPL\\nt\\n'");
    const second = await check({ engine: "mysql" });
    assert.deepEqual([second.server, second.encrypted], [{ product: "mysql", version: "8.4.3" }, false]);
  });

  it("the connection of the port step is closed before the client program works", async () => {
    const done = path.join(env.root, "done");
    install("postgres", `sleep 0.5; touch '${done}'; ${PSQL_OK}`);
    /** @type {boolean[]} */
    const late = [];
    server.on("connection", (socket) => socket.resume().on("close", () => late.push(fs.existsSync(done))));
    assert.deepEqual((await check()).passed, ALL_PASSED);
    assert.deepEqual(late, [false]);
  });

  it("a server with Ubuntu's MySQL: its own client, with the texts of that one", async () => {
    install("mysql", "printf 'Ssl_cipher\\t\\n8.0.46-0ubuntu1\\t(Ubuntu)\\nt\\n'");
    const { passed, server: found } = await check({ engine: "mysql" });
    assert.deepEqual([passed, found], [ALL_PASSED, { product: "mysql", version: "8.0.46" }]);
    const args = seen("args");
    assert.equal(args[0], "--no-defaults");
    for (const arg of ["--ssl-mode=DISABLED", "--database=toko", "--local-infile=0"]) assert.ok(args.includes(arg), arg);
    assert.ok(seen("env").includes(`MYSQL_PWD=${PASSWORD}`));
    for (const [stderr, expected] of [
      ["ERROR 1045 (28000): Access denied for user 'u_toko'@'localhost' (using password: YES)", "Nama pengguna atau kata sandi ditolak."],
      ["ERROR 2026 (HY000): SSL connection error: SSL is required but the server doesn't support it", "Layanan database tidak menyediakan sambungan terenkripsi."],
      ["ERROR 2026 (HY000): SSL connection error: error:0A000086:SSL routines::certificate verify failed", "Sertifikat layanan database tidak dikenal."],
      ["ERROR 2061 (HY000): Authentication plugin 'caching_sha2_password' reported error: Authentication requires secure connection.", "Layanan database mewajibkan sambungan terenkripsi."],
      ["ERROR 2059 (HY000): Authentication plugin 'mysql_clear_password' cannot be loaded: plugin not enabled", "Layanan database meminta kata sandi dikirim apa adanya."],
    ]) {
      fs.writeFileSync(path.join(env.root, "stderr"), stderr ?? "");
      install("mysql", `cat '${env.root}/stderr' >&2; exit 1`);
      const { problem } = await check({ engine: "mysql" });
      assert.ok(problem?.startsWith(`${expected} `), `${problem} instead of ${expected}`);
    }
  });

  it("an address on another server is checked with its certificate, also one of the user", async () => {
    install("postgres", PSQL_OK);
    install("mariadb", MARIADB_OK);
    assert.equal((await check({ tls: "verify" })).encrypted, true);
    assert.ok(seen("env").includes("PGSSLMODE=verify-full") && seen("env").includes("PGSSLROOTCERT=system"));
    await check({ tls: "verify", ca: TEST_CA });
    assert.ok(seen("env").includes("PGSSLROOTCERT=/tmp/shiplite-ca.pem"));
    await check({ engine: "mariadb", tls: "verify" });
    assert.ok(seen("args").includes("--ssl-verify-server-cert"));
    const fake = units();
    await check({ engine: "mariadb", tls: "verify", ca: TEST_CA }, fake);
    assert.ok(seen("args").includes("--ssl-ca=/tmp/shiplite-ca.pem"));
    assert.match(fake.calls[0] ?? "", / BindReadOnlyPaths=\S+:\/tmp\/shiplite-ca\.pem /);
  });

  it("a connection that was asked to be encrypted and is not, is no success", async () => {
    install("mariadb", "printf 'Ssl_cipher\\t\\n10.11.14-MariaDB\\tUbuntu\\nt\\n'");
    const { passed, problem, server: found, encrypted } = await check({ engine: "mariadb", tls: "unverified" });
    assert.deepEqual([passed, problem], [["address ok", "port ok", "login failed"], "Layanan database tidak menyediakan sambungan terenkripsi."]);
    assert.deepEqual([found, encrypted], [null, false]);
  });

  it("without a certificate check, a server without encryption never gets to the client program", async () => {
    install("mariadb", MARIADB_OK);
    greeting = mysqlGreeting({ tls: false });
    const { passed, problem, encrypted } = await check({ engine: "mysql", tls: "unverified" });
    assert.deepEqual([passed, problem, encrypted], [["address ok", "port ok", "login failed"], "Layanan database tidak menyediakan sambungan terenkripsi.", false]);
    assert.ok(!fs.existsSync(path.join(env.root, "args")));
    greeting = null;
    const other = await check({ engine: "mysql", tls: "unverified" });
    assert.match(other.problem ?? "", /^Sambungan diputus, atau yang menjawab di port \d+ bukan MariaDB atau MySQL\./);
    assert.ok(!fs.existsSync(path.join(env.root, "args")));
    greeting = mysqlGreeting({ tls: false });
    assert.equal((await check({ engine: "mysql", tls: "off" })).passed.length, 5, "asked for without encryption");
  });

  it("the cause comes from the text as it is; the password is only taken out of what is shown", async () => {
    install("postgres", `echo 'psql: error: FATAL:  password authentication failed for user "u_toko"' >&2; exit 2`);
    const fake = units();
    for (const password of ["password", "a"]) {
      const result = await testConnection({ paths: env.paths, sys: fake.sys }, "main", connection({ password }));
      const problem = "steps" in result ? (result.steps.at(-1)?.problem ?? "") : "";
      assert.match(problem, /^Nama pengguna atau kata sandi ditolak\. Jawaban aslinya: .*<rahasia>/, password);
    }
  });

  it("only the first three lines of the client program are reported", async () => {
    install("postgres", `${PSQL_OK}; i=0; while [ $i -lt 500 ]; do echo x$i; i=$((i+1)); done`);
    /** @type {string[]} */
    const answers = [];
    const fake = units();
    const { pipe } = fake.sys;
    fake.sys.pipe = async (...args) => {
      const result = await pipe(...args);
      answers.push(result.stdout);
      return result;
    };
    assert.deepEqual((await check({}, fake)).passed, ALL_PASSED);
    const report = JSON.parse(answers[0]?.trim().split("\n").at(-1) ?? "");
    assert.deepEqual([report.lines.length, report.marks.length], [3, 3]);
  });

  it("an address that does not exist, and a port that nobody opened, stop the test before the client program", async () => {
    install("postgres", PSQL_OK);
    const unknown = await check({ host: "tidak-ada.invalid" });
    assert.deepEqual(unknown.passed, ["address failed"]);
    assert.match(unknown.problem ?? "", /^Alamat tidak-ada\.invalid (?:tidak dikenal\. Periksa penulisannya|tidak dapat dicari karena layanan DNS tidak menjawab)/);
    const free = port;
    await new Promise((resolve) => server.close(resolve));
    const closed = await check({ port: free });
    assert.deepEqual([closed.passed, closed.problem], [["address ok", "port failed"], `Tidak ada layanan yang menerima sambungan di port ${free}.`]);
    assert.ok(!fs.existsSync(path.join(env.root, "args")));
  });

  it("every cause has its own sentence, with the original text after it, without the password", async () => {
    const failed = 'psql: error: connection to server at "db.example.test" (192.0.2.5), port 5432 failed: ';
    for (const [engine, stderr, step, expected] of /** @type {["postgres" | "mariadb", string, string, string][]} */ ([
      ["postgres", `${failed}FATAL:  password authentication failed for user "u_toko"`, "login", 'Nama pengguna atau kata sandi ditolak. Jawaban aslinya: FATAL: password authentication failed for user "u_toko"'],
      ["mariadb", "ERROR 1045 (28000): Access denied for user 'u_toko'@'localhost' (using password: YES)", "login", "Nama pengguna atau kata sandi ditolak. Jawaban aslinya: ERROR 1045 (28000): Access denied for user 'u_toko'@'localhost' (using password: YES)"],
      ["postgres", `${failed}FATAL:  database "toko" does not exist`, "database", 'Database toko tidak ada, atau pengguna ini tidak boleh membukanya. Jawaban aslinya: FATAL: database "toko" does not exist'],
      ["postgres", `${failed}FATAL:  permission denied for database "toko"`, "database", "Database toko tidak ada, atau pengguna ini tidak boleh membukanya."],
      ["mariadb", "ERROR 1049 (42000): Unknown database 'toko'", "database", "Database toko tidak ada, atau pengguna ini tidak boleh membukanya."],
      ["mariadb", "ERROR 1044 (42000): Access denied for user 'u_toko'@'%' to database 'toko'", "database", "Database toko tidak ada, atau pengguna ini tidak boleh membukanya."],
      ["postgres", `${failed}server does not support SSL, but SSL was required`, "login", "Layanan database tidak menyediakan sambungan terenkripsi."],
      ["mariadb", "ERROR 2026 (HY000): TLS/SSL error: SSL is required, but the server does not support it", "login", "Layanan database tidak menyediakan sambungan terenkripsi."],
      ["postgres", `${failed}FATAL:  no pg_hba.conf entry for host "192.0.2.9", user "u_toko", database "toko", no encryption`, "login", "Layanan database mewajibkan sambungan terenkripsi."],
      ["mariadb", "ERROR 3159 (HY000): Connections using insecure transport are prohibited while --require_secure_transport=ON.", "login", "Layanan database mewajibkan sambungan terenkripsi."],
      ["postgres", `${failed}FATAL:  no pg_hba.conf entry for host "192.0.2.9", user "u_toko", database "toko", SSL encryption`, "login", "Layanan database tidak mengizinkan pengguna ini masuk dari server ini."],
      ["mariadb", "ERROR 1130 (HY000): Host '192.0.2.9' is not allowed to connect to this MariaDB server", "login", "Layanan database tidak mengizinkan pengguna ini masuk dari server ini."],
      ["postgres", `${failed}SSL error: certificate verify failed`, "login", "Sertifikat layanan database tidak dikenal."],
      ["mariadb", "ERROR 2026 (HY000): TLS/SSL error: self-signed certificate in certificate chain", "login", "Sertifikat layanan database tidak dikenal."],
      ["postgres", `${failed}server certificate for "localhost" (and 1 other name) does not match host name "127.0.0.1"`, "login", "Sertifikat layanan database dibuat untuk alamat lain."],
      ["mariadb", "ERROR 2026 (HY000): TLS/SSL error: Validation of SSL server certificate failed", "login", "Sertifikat layanan database dibuat untuk alamat lain."],
      ["postgres", `${failed}FATAL:  too many connections for role "u_toko"`, "login", "Layanan database sudah mencapai batas koneksinya."],
      ["mariadb", "ERROR 1040 (08004): Too many connections", "login", "Layanan database sudah mencapai batas koneksinya."],
      ["postgres", `${failed}FATAL:  the database system is starting up`, "login", "Layanan database sedang dinyalakan atau dihentikan."],
      ["postgres", `${failed}received invalid response to SSL negotiation: J`, "login", `Sambungan diputus, atau yang menjawab di port ${port} bukan PostgreSQL.`],
      ["mariadb", "ERROR 2013 (HY000): Lost connection to server at 'handshake: reading initial communication packet', system error: 11", "login", `Sambungan diputus, atau yang menjawab di port ${port} bukan MariaDB atau MySQL.`],
      ["postgres", `${failed}authentication method requirement "!password" failed: server requested a cleartext password`, "login", "Layanan database meminta kata sandi dikirim apa adanya. Itu hanya diizinkan jika sertifikatnya diperiksa."],
      ["mariadb", "ERROR 2013 (HY000): Plugin mysql_clear_password could not be loaded: /tmp/shiplite-plugins/mysql_clear_password.so: cannot open shared object file", "login", "Layanan database meminta kata sandi dikirim apa adanya. Itu hanya diizinkan jika sertifikatnya diperiksa."],
      ["postgres", `something with ${PASSWORD}\u001b[31m in it`, "login", "Layanan database menolak sambungan. Jawaban aslinya: something with <rahasia> [31m in it"],
      ["postgres", "", "login", "Layanan database menolak sambungan."],
    ])) {
      fs.writeFileSync(path.join(env.root, "stderr"), stderr);
      install(engine, `cat '${env.root}/stderr' >&2; exit 2`);
      const { passed, problem, server: found } = await check({ engine });
      assert.deepEqual(passed, ["address ok", "port ok", ...(step === "database" ? ["login ok"] : []), `${step} failed`], stderr);
      assert.ok(problem?.startsWith(expected), `${problem} instead of ${expected}`);
      assert.equal(found, null);
    }
  });

  it("the password is gone before a long text is cut off", async () => {
    install("postgres", `printf '%s${PASSWORD}%s' '${"x".repeat(290)}' '${"y".repeat(500)}' >&2; exit 2`);
    const { problem } = await check();
    assert.ok(problem !== null && problem.length < 400 && !problem.includes(PASSWORD.slice(0, 5)), String(problem));
  });

  it("a user who may not make tables", async () => {
    const denied = "Pengguna ini tidak boleh membuat tabel di database ini.";
    for (const [script, expected] of [
      ["echo login; echo 16.16; echo 'psql:<stdin>:3: ERROR:  permission denied to create temporary tables in database \"toko\"' >&2; exit 3", `${denied} Jawaban aslinya: ERROR: permission denied to create temporary tables in database "toko"`],
      ["echo login; echo 16.16; echo f", "Pengguna ini tidak boleh membuat tabel di schema bawaan database ini."],
      // No schema at all: psql writes an empty line.
      ["echo login; echo 16.16; echo", "Pengguna ini tidak boleh membuat tabel di schema bawaan database ini."],
      ["echo login; echo 16.16; echo 'ERROR:  cannot execute CREATE TABLE in a read-only transaction' >&2; exit 3", "Database ini hanya dapat dibaca."],
    ]) {
      install("postgres", script ?? "");
      const { passed, problem, server: found } = await check();
      assert.deepEqual(passed, [...ALL_PASSED.slice(0, 4), "create-table failed"]);
      assert.ok(problem?.startsWith(expected ?? "?"), String(problem));
      assert.deepEqual(found, { product: "postgres", version: "16.16" });
    }
  });

  it("MariaDB: the statement that it repeats with an error is left out", async () => {
    const lines = ["--------------", "CREATE TEMPORARY TABLE shiplite_test (id integer)", "--------------", "", "ERROR 1044 (42000) at line 3: Access denied for user 'u_ro'@'localhost' to database 'toko'"];
    fs.writeFileSync(path.join(env.root, "stderr"), lines.join("\n"));
    install("mariadb", `printf 'Ssl_cipher\\t\\n10.11.14-MariaDB\\tUbuntu 24.04\\n'; cat '${env.root}/stderr' >&2; exit 1`);
    const { passed, problem } = await check({ engine: "mariadb" });
    assert.deepEqual(passed, [...ALL_PASSED.slice(0, 4), "create-table failed"]);
    assert.equal(problem, `Pengguna ini tidak boleh membuat tabel di database ini. Jawaban aslinya: ${lines.at(-1)}`);
  });

  it("a server that accepts the connection and then says nothing", async () => {
    const silent = "Layanan database tidak menjawab dalam 1 detik.";
    for (const [script, step, expected] of [
      ["exec sleep 60", "login", `Yang menjawab di port ${port} tidak menjawab sebagai PostgreSQL dalam 1 detik.`],
      ["echo login; exec sleep 60", "database", silent],
      ["echo login; echo 16.16; exec sleep 60", "create-table", silent],
    ]) {
      install("postgres", script ?? "");
      const start = performance.now();
      const { steps, problem } = await check({}, units({ limitMs: 1_000 }));
      assert.ok(performance.now() - start < 5_000);
      assert.equal(steps.at(-1)?.step, step);
      assert.equal(problem, expected);
    }
  });

  it("the whole test has less than 20 seconds, also when the program in the unit hangs", async () => {
    install("postgres", PSQL_OK);
    const fake = units();
    await check({}, fake);
    const [limit = 0, stop = 0] = ["RuntimeMaxSec", "TimeoutStopSec"].map((name) => Number(new RegExp(` ${name}=(\\d+) `).exec(fake.calls[0] ?? "")?.[1]));
    assert.ok(limit > 0 && limit + stop < 20, `${limit} + ${stop}`);
  });

  it("a unit that was ended from outside: the step it was in failed, and says why", async () => {
    install("postgres", PSQL_OK);
    const address = '{"part":"address","ms":3.2,"error":null}\n';
    /** @param {string} result @param {string} stdout */
    const ended = (result, stdout) =>
      fakeSystem({ pipe: () => ({ status: 1, stdout, stderr: `Running as unit: run-u1.service\nFinished with result: ${result}\nMain processes terminated with: code=killed/status=TERM\n` }) });
    const late = await check({}, ended("timeout", `${address}{"part":"po`));
    assert.deepEqual([late.passed, late.problem], [["address ok", "port failed"], "Tes melewati batas waktu."]);
    const full = await check({}, ended("oom-kill", ""));
    assert.deepEqual(full.passed, ["address failed"]);
    assert.match(full.problem ?? "", /^RAM untuk tes ini habis\. .*jatah RAM.*, atau layanan database mengirim terlalu banyak data\.$/);
    const broken = fakeSystem({ pipe: () => ({ status: 1, stderr: "Failed to connect to bus\n" }) });
    await assert.rejects(check({}, broken), { name: "DeployError", message: "tes koneksi tidak dapat dijalankan: Failed to connect to bus" });
  });

  it("without the client program: the package that has it, and nothing is started", async () => {
    const fake = units();
    for (const [engine, missing] of /** @type {[Connection["engine"], string][]} */ ([["postgres", "postgresql-client-16"], ["mariadb", "mariadb-client"], ["mysql", "mariadb-client"]])) {
      assert.deepEqual(await testConnection({ paths: env.paths, sys: fake.sys }, "main", connection({ engine })), { missing });
    }
    assert.deepEqual([fake.calls, opened], [[], 0]);
  });
});

describe("operation db-test", () => {
  /** @param {Record<string, unknown>} request @param {ReturnType<typeof fakeSystem>} [fake] */
  async function ask(request, fake = units()) {
    const response = /** @type {any} */ (await handleRequest({ op: "db-test", spaces: ["main"], ...request }, { paths: env.paths, sys: fake.sys, admin: true }));
    return { response, fake };
  }

  it("tests a connection from the request, by its parts or as an address", async () => {
    install("postgres", PSQL_OK);
    const { tls: _tls, ca: _ca, options: _options, ...parts } = connection();
    for (const given of [parts, { url: `postgres://u_toko:${encodeURIComponent(PASSWORD)}@127.0.0.1:${port}/toko?sslmode=disable` }]) {
      const { response, fake } = await ask({ connection: given });
      assert.deepEqual(response.data?.steps.map((/** @type {any} */ step) => step.ok), [true, true, true, true, true], JSON.stringify(response));
      assert.ok(!`${fake.calls}${fake.logs}`.includes(PASSWORD));
    }
  });

  it("tests a database of the space, and answers one of another space like one that does not exist", async () => {
    install("postgres", PSQL_OK);
    const { updateDatabases } = await import("../lib/databases.js");
    const { spacePaths } = await import("../lib/spaces.js");
    const { sys } = fakeSystem();
    const { id: other } = await createSpace({ paths: env.paths, sys }, { name: "Budi", limits: null });
    const database = { id: "dabcd1234", name: "toko", origin: /** @type {const} */ ("connected"), connection: connection(), backup: false, connectionLimit: null, createdAt: "2026-12-24T00:00:00.000Z", links: [], previous: [], pending: null };
    await updateDatabases({ paths: spacePaths(env.paths, other), sys }, () => [database]);
    const { response, fake } = await ask({ id: database.id, spaces: [other] });
    assert.equal(response.data?.steps.length, 5, JSON.stringify(response));
    assert.match(fake.calls[0] ?? "", new RegExp(` --slice=shiplite-${other}\\.slice `));
    for (const id of [database.id, "dzzzz0000"]) {
      const foreign = await ask({ id, spaces: ["main"] });
      assert.deepEqual([foreign.response.code, foreign.fake.calls], ["not-found", []]);
    }
  });

  it("needs one of both, and says nothing of the password when it refuses", async () => {
    for (const request of [{}, { id: "dabcd1234", connection: connection() }, { id: 5 }]) assert.equal((await ask(request)).response.ok, false);
    for (const given of [{ ...connection(), host: `x ${PASSWORD}` }, { url: `postgres://u:${PASSWORD}@@db.example.test/x` }]) {
      const { response, fake } = await ask({ connection: given });
      assert.equal(response.ok, false);
      assert.ok(!`${JSON.stringify(response)}${fake.logs}`.includes(PASSWORD));
      assert.deepEqual(fake.calls, []);
    }
  });

  it("a password never reaches an answer or the journal, also after an unexpected error", async () => {
    install("postgres", PSQL_OK);
    const special = "p@ss/w:rd#%";
    const url = `postgres://u:${encodeURIComponent(special)}@127.0.0.1:${port}/toko`;
    for (const [given, secrets] of /** @type {[object, string[]][]} */ ([
      [connection(), [PASSWORD]],
      [{ url }, [special, encodeURIComponent(special), url]],
    ])) {
      const fake = fakeSystem({
        pipe: () => {
          throw new Error(`broke on ${secrets.join(" and ")}`);
        },
      });
      const { response } = await ask({ connection: given }, fake);
      assert.deepEqual(response, { ok: false, error: "kesalahan internal agent" });
      assert.match(fake.logs.join("\n"), /broke on <rahasia>/);
      for (const secret of secrets) assert.ok(!fake.logs.join("\n").includes(secret), secret);
    }
  });

  it("maskSecrets knows the password in an address, also in one that cannot be read", () => {
    for (const [url, secret] of [
      ["postgres://u:rahasia1@db.example.test/toko", "rahasia1"],
      ["postgres://u:raha%40sia1@db.example.test/toko", "raha@sia1"],
      ["postgres://u:raha@sia/1?x@db.example.test/toko?a=b@c", "raha@sia/1?x"],
      ["postgres://u:rahasia%zz@db.example.test/toko", "rahasia%zz"],
      ["postgres://db.example.test/toko?user=u&password=rahasia%21", "rahasia!"],
      ["bukan alamat rahasia1", "bukan alamat rahasia1"],
    ]) {
      assert.equal(maskSecrets(`a ${secret} b`, { connection: { url } }), "a <rahasia> b", url);
    }
    assert.equal(maskSecrets("a rahasia1 b", { connection: { password: "rahasia1" } }), "a <rahasia> b");
    for (const connection of [null, 5, "x", [], { url: 5, password: 5 }]) assert.equal(maskSecrets("a b", { connection }), "a b");
  });

  it("is refused in a frozen space, where no app can reach anything either", async () => {
    install("postgres", PSQL_OK);
    const { sys } = fakeSystem();
    const { id } = await createSpace({ paths: env.paths, sys }, { name: "Budi", limits: null });
    await setFrozen({ paths: env.paths, sys }, id, true, () => {});
    const { response, fake } = await ask({ connection: connection(), spaces: [id] });
    assert.match(response.error, /dibekukan/);
    assert.deepEqual(fake.calls, []);
  });
});
