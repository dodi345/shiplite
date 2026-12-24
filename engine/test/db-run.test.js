// @ts-check
// Client programs of a database run in a unit without rights, inside the quota of the space. systemd-run is a fake here;
// the proof with real services is in the report of the release (release/e2e-database.sh from part 1 on).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { checkConnection, connectionArgs, readConnection, runClient } from "../lib/db-run.js";
import { createSpace } from "../lib/spaces.js";
import { realPipe } from "../lib/system.js";
import { createTestEnv, fakeSystem, mysqlGreeting, TEST_CA } from "./helpers.js";

/** @typedef {import("../lib/databases.js").Connection} Connection */

const PASSWORD = "S4ndi-Rahasia!";
/** @type {Connection} */
const POSTGRES = { engine: "postgres", host: "db.example.test", port: 5432, database: "toko", user: "u_toko", password: PASSWORD, tls: "verify", ca: null, options: "" };
/** @type {Connection} */
const MARIADB = { ...POSTGRES, engine: "mariadb", port: 3306 };

/** What systemd-run writes to stderr around the output of the program. @param {string} [stderr] */
const report = (stderr = "", result = "success", main = "code=exited/status=0") =>
  `Running as unit: run-u12.service; invocation ID: 0123456789abcdef\n${stderr}Finished with result: ${result}\nMain processes terminated with: ${main}\nService runtime: 46ms\n`;

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

/**
 * @param {Partial<Parameters<typeof runClient>[1]>} request
 * @param {NonNullable<Parameters<typeof fakeSystem>[0]>["pipe"]} [pipe]
 */
async function run(request, pipe = () => ({ stderr: report() })) {
  /** @type {{ cmd: string, args: string[], input: string }[]} */
  const started = [];
  const fake = fakeSystem({ pipe: (cmd, args, input, output, stop) => (started.push({ cmd, args, input }), pipe(cmd, args, input, output, stop)) });
  const result = await runClient({ paths: env.paths, sys: fake.sys }, { space: "main", connection: POSTGRES, argv: ["/usr/bin/psql", "-X"], limitSec: 30, ...request });
  const { cmd = "", args = [], input = "" } = started[0] ?? {};
  const end = args.indexOf("--");
  const options = args.slice(0, end);
  const properties = options.flatMap((option, i) => (option === "--property" ? [options[i + 1] ?? ""] : []));
  return { result, cmd, args, input, options, properties, command: args.slice(end + 1), fake };
}

describe("runClient", () => {
  it("runs in a unit of its own without rights, in the slice of the space, also when the space has no quota", async () => {
    const { cmd, options, properties } = await run({});
    assert.equal(cmd, "systemd-run");
    // Without --quiet: systemd-run then says why a unit ended.
    for (const option of ["--wait", "--pipe", "--collect", "--expand-environment=no", "--slice=shiplite-main.slice"]) assert.ok(options.includes(option), option);
    assert.ok(!options.includes("--quiet"));
    for (const property of [
      "DynamicUser=yes",
      "NoNewPrivileges=yes",
      "PrivateDevices=yes",
      "PrivateTmp=yes",
      "ProtectSystem=strict",
      "ProtectHome=yes",
      "ProtectProc=invisible",
      `TemporaryFileSystem=${env.paths.apps}:ro`,
      "InaccessiblePaths=-/run/dbus -/run/user -/run/shiplite -/run/postgresql -/run/mysqld -/etc/shiplite -/var/lib/shiplite",
      "RestrictSUIDSGID=yes",
      "CapabilityBoundingSet=",
      "LimitCORE=0",
      "RuntimeMaxSec=30",
    ]) {
      assert.ok(properties.includes(property), `${property}: ${properties.join(", ")}`);
    }
    // A limit of the unit itself, for a space without a quota, and a short wait for a program that ignores SIGTERM.
    assert.ok(properties.some((property) => /^MemoryMax=\d+M$/.test(property)) && properties.some((property) => /^TasksMax=\d+$/.test(property)));
    assert.ok(properties.includes("TimeoutStopSec=2"));

    const { id } = await createSpace({ paths: env.paths, sys: fakeSystem().sys }, { name: "Budi", limits: null });
    assert.ok((await run({ space: id })).options.includes(`--slice=shiplite-${id}.slice`));
  });

  it("starts nothing for a space that does not exist", async () => {
    const fake = fakeSystem();
    for (const space of ["sunknown", "panel", ""]) {
      await assert.rejects(runClient({ paths: env.paths, sys: fake.sys }, { space, connection: POSTGRES, argv: ["psql"], limitSec: 5 }), /ruang/);
    }
    assert.deepEqual(fake.calls, []);
  });

  it("the password is only in the first line of the input, and what follows reaches the program unchanged", async () => {
    const chunks = async function* () {
      yield Buffer.from("SELECT 1;\n");
      yield Buffer.from([0xff, 0x00, 0x41]);
    };
    for (const connection of [POSTGRES, MARIADB]) {
      const { args, input, command, fake } = await run({ connection, input: "SELECT 'é';\n" });
      assert.equal(input, `${PASSWORD}\nSELECT 'é';\n`);
      assert.ok(!args.join("\n").includes(PASSWORD) && !fake.logs.join("\n").includes(PASSWORD));
      assert.deepEqual(command.slice(0, 2), ["/bin/sh", "-c"]);
      assert.match(command[2] ?? "", /^IFS= read -r PGPASSWORD; MYSQL_PWD=\$PGPASSWORD; export PGPASSWORD MYSQL_PWD; exec "\$@"$/);
      assert.deepEqual(command.slice(3), ["sh", "/usr/bin/psql", "-X"]);
    }
    assert.equal((await run({ input: chunks() })).input, `${PASSWORD}\nSELECT 1;\n${Buffer.from([0xff, 0x00, 0x41])}`);
    assert.equal((await run({})).input, `${PASSWORD}\n`);
  });

  it("refuses a password with a line break, and names it without showing it", async () => {
    for (const password of ["rahasia\nSELECT 1", "rahasia\r", "raha\0sia"]) {
      const fake = fakeSystem();
      await assert.rejects(
        runClient({ paths: env.paths, sys: fake.sys }, { space: "main", connection: { ...POSTGRES, password }, argv: ["psql"], limitSec: 5 }),
        (/** @type {Error} */ error) => error.name === "DeployError" && /kata sandi/.test(error.message) && !error.message.includes("raha"),
      );
      assert.deepEqual(fake.calls, []);
    }
  });

  it("PostgreSQL gets the connection from the environment, where nothing is read as an option or an address", async () => {
    const odd = "host=192.0.2.1 dbname=x";
    const { options } = await run({ connection: { ...POSTGRES, database: odd } });
    const set = Object.fromEntries(options.filter((option) => option.startsWith("--setenv=")).map((option) => [option.slice(9, option.indexOf("=", 9)), option.slice(option.indexOf("=", 9) + 1)]));
    assert.deepEqual([set.PGHOST, set.PGPORT, set.PGUSER, set.PGDATABASE], ["db.example.test", "5432", "u_toko", odd]);
    assert.deepEqual([set.PGSSLMODE, set.PGSSLROOTCERT], ["verify-full", "system"]);
    assert.deepEqual(connectionArgs(POSTGRES), []);
    const modes = { off: "disable", unverified: "require" };
    for (const [tls, mode] of Object.entries(modes)) {
      const { options: other } = await run({ connection: { ...POSTGRES, tls: /** @type {any} */ (tls) } });
      assert.ok(other.includes(`--setenv=PGSSLMODE=${mode}`) && !other.some((option) => option.startsWith("--setenv=PGSSLROOTCERT")), tls);
    }
  });

  it("MariaDB gets the connection as options with their value attached, over TCP and without option files", () => {
    const args = connectionArgs(MARIADB);
    assert.deepEqual(args.slice(0, 5), ["--no-defaults", "--protocol=tcp", "--host=db.example.test", "--port=3306", "--user=u_toko"]);
    assert.deepEqual(args.slice(5), ["--ssl", "--ssl-verify-server-cert", "--ssl-ca=/etc/ssl/certs/ca-certificates.crt"]);
    assert.deepEqual(connectionArgs({ ...MARIADB, tls: "unverified" }).slice(5, 7), ["--ssl", "--skip-ssl-verify-server-cert"]);
    assert.deepEqual(connectionArgs({ ...MARIADB, tls: "off" }).slice(5, 6), ["--skip-ssl"]);
    assert.deepEqual(connectionArgs({ ...MARIADB, engine: "mysql" }), args);
  });

  it("MySQL's own client gets its own options, with the same protection", () => {
    const args = (/** @type {Partial<Connection>} */ over) => connectionArgs({ ...MARIADB, engine: "mysql", ...over }, "mysql");
    assert.deepEqual(args({}).slice(0, 5), connectionArgs(MARIADB).slice(0, 5));
    assert.deepEqual(args({}).slice(5), ["--ssl-mode=VERIFY_IDENTITY", "--ssl-ca=/etc/ssl/certs/ca-certificates.crt", "--enable-cleartext-plugin"]);
    assert.ok(args({ ca: TEST_CA }).includes("--ssl-ca=/tmp/shiplite-ca.pem"));
    // It sends the password as it is only when that is switched on, and insists on encryption by itself.
    assert.deepEqual(args({ tls: "unverified" }).slice(5), ["--ssl-mode=REQUIRED", "--plugin-dir=/tmp/shiplite-plugins"]);
    assert.deepEqual(args({ tls: "off" }).slice(5), ["--ssl-mode=DISABLED", "--plugin-dir=/tmp/shiplite-plugins"]);
    // The key that a server sends to encrypt the password with is not checked, so only on this server.
    assert.deepEqual(args({ tls: "off", host: "127.0.0.1" }).slice(5), ["--ssl-mode=DISABLED", "--get-server-public-key"]);
    assert.deepEqual(connectionArgs(POSTGRES, "mysql"), []);
  });

  it("a client that may end up without encryption to another server cannot send the password as it is", async () => {
    const plugins = path.join(env.root, "usr/lib/x86_64-linux-gnu/libmariadb3/plugin");
    fs.mkdirSync(plugins, { recursive: true });
    for (const name of ["mysql_clear_password.so", "dialog.so", "caching_sha2_password.so", "sha256_password.so", "client_ed25519.so"]) fs.writeFileSync(path.join(plugins, name), "");
    const mounts = (/** @type {string[]} */ properties) => properties.filter((property) => property.includes("shiplite-plugins"));
    for (const tls of /** @type {const} */ (["off", "unverified"])) {
      const connection = { ...MARIADB, tls };
      assert.equal(connectionArgs(connection).at(-1), "--plugin-dir=/tmp/shiplite-plugins", tls);
      const { properties } = await run({ connection });
      assert.deepEqual(mounts(properties), ["caching_sha2_password.so", "client_ed25519.so", "sha256_password.so"].map((name) => `BindReadOnlyPaths=${plugins}/${name}:/tmp/shiplite-plugins/${name}`), tls);
      const { options } = await run({ connection: { ...POSTGRES, tls } });
      // With sslmode=require psql itself insists on encryption.
      assert.equal(options.includes("--setenv=PGREQUIREAUTH=!password"), tls === "off", tls);
    }
    // Nobody reads along on this server, and a checked certificate cannot be left out.
    for (const connection of /** @type {Connection[]} */ ([MARIADB, { ...MARIADB, host: "127.0.0.1", tls: "off" }, { ...POSTGRES, host: "localhost", tls: "off" }])) {
      const { properties, options } = await run({ connection });
      assert.ok(!connectionArgs(connection).some((arg) => arg.startsWith("--plugin-dir")));
      assert.deepEqual([mounts(properties), options.filter((option) => option.includes("PGREQUIREAUTH"))], [[], []]);
    }
  });

  it("without a certificate check, MariaDB gets the password only from a server that offers encryption", async () => {
    /** @type {Buffer | null} */
    let greeting = null;
    let received = 0;
    const server = net.createServer((socket) => {
      socket.on("error", () => {}).on("data", (data) => (received += data.length));
      if (greeting !== null) socket.write(greeting);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
    const { port } = /** @type {net.AddressInfo} */ (server.address());
    const client = path.join(env.root, "client");
    fs.writeFileSync(client, `#!/bin/sh\necho "$MYSQL_PWD:$1:$(cat)"\n`, { mode: 0o755 });
    /** @param {Partial<Connection>} over */
    const start = (over) =>
      run({ connection: { ...MARIADB, host: "127.0.0.1", port, tls: "unverified", ...over }, argv: [client, "first"], input: "rest" }, async (_cmd, args, input) => {
        const source = (async function* () {
          yield input;
        })();
        const [sh = "", ...rest] = args.slice(args.indexOf("--") + 1).map((arg) => (arg === env.paths.nodeBin ? process.execPath : arg));
        const { status, stdout, stderr } = await realPipe(sh, rest, { source });
        return { status, stdout, stderr: report(stderr, status === 0 ? "success" : "exit-code", `code=exited/status=${status}`) };
      });
    try {
      greeting = mysqlGreeting({ tls: true });
      assert.deepEqual((await start({})).result, { status: "ok", stdout: `${PASSWORD}:first:rest\n`, stderr: "" });
      assert.equal((await start({ engine: "mysql" })).result.status, "ok");
      greeting = mysqlGreeting({ tls: false });
      assert.equal((await start({ engine: "mysql" })).result.status, "failed");
      const { result, args } = await start({});
      assert.deepEqual([result.status, result.stdout], ["failed", ""]);
      assert.match(result.stderr, /does not offer encryption/);
      assert.ok(!args.join("\n").includes(PASSWORD));
      greeting = Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n");
      assert.deepEqual([(await start({})).result.status, received], ["failed", 0]);
      const refusal = Buffer.from("xxxx\xffj\x04Host '192.0.2.9' is not allowed to connect to this MariaDB server", "latin1");
      refusal.writeUIntLE(refusal.length - 4, 0, 3);
      greeting = refusal;
      assert.match((await start({})).result.stderr, /^ERROR 1130 \(HY000\): Host '192\.0\.2\.9' is not allowed/);
      // Others check it themselves, or do not ask for it.
      for (const tls of /** @type {const} */ (["off", "verify"])) assert.equal((await start({ tls })).result.status, "ok", tls);
      await new Promise((resolve) => server.close(resolve));
      assert.deepEqual([(await start({})).result.status, (await start({})).result.stdout], ["failed", ""]);
    } finally {
      server.close();
    }
  });

  it("a program without input ends when whoever started it is gone; otherwise its own exit code counts", async () => {
    const { command } = await run({ argv: ["PROGRAM"] });
    const program = path.join(env.root, "program");
    const pid = path.join(env.root, "pid");
    const start = (/** @type {string} */ script) => {
      fs.writeFileSync(program, `#!/bin/sh\necho $$ > ${pid}\n${script}\n`, { mode: 0o755 });
      const child = spawn(command[0] ?? "", command.slice(1).map((word) => (word === "PROGRAM" ? program : word)), { stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (data) => (out += data));
      const closed = new Promise((resolve) => child.on("close", (code) => resolve([code, out])));
      child.stdin.write(`${PASSWORD}\n`);
      return { child, closed };
    };
    assert.deepEqual(await start('echo "$PGPASSWORD $(cat)"; exit 7').closed, [7, `${PASSWORD} \n`], "its input is empty, not that of the unit");
    const { child, closed } = start("exec sleep 60");
    while (!fs.existsSync(pid) || !/^\d+\n$/.test(fs.readFileSync(pid, "utf8"))) await new Promise((resolve) => setTimeout(resolve, 20));
    child.stdin.end();
    assert.notDeepEqual((await closed)[0], 0);
  });

  it("realPipe can keep the input open until the program ends", async () => {
    const source = async function* () {
      yield "a\n";
    };
    const script = "read -r one; if read -r -t 1 two; then echo more; elif [ $? -gt 128 ]; then echo open; else echo closed; fi";
    assert.equal((await realPipe("bash", ["-c", script], { source: source(), hold: true })).stdout, "open\n");
    assert.equal((await realPipe("bash", ["-c", script], { source: source() })).stdout, "closed\n");
  });

  it("a signal stops the unit, removes what it wrote, and is the reason", async () => {
    const stopping = new AbortController();
    const output = path.join(env.root, "dump");
    /** @type {string[]} */
    const asked = [];
    const fake = fakeSystem({
      runHook: (_cmd, args) => void asked.push(args.slice(0, 1).join()),
      pipe: async () => {
        fs.writeFileSync(output, "sebagian");
        stopping.abort(new Error("disk"));
        return { status: 1, stderr: "" };
      },
    });
    await assert.rejects(runClient({ paths: env.paths, sys: fake.sys }, { space: "main", connection: POSTGRES, argv: ["pg_dump"], output, limitSec: 5, signal: stopping.signal }), /^Error: disk$/);
    assert.deepEqual([asked, fs.existsSync(output)], [["kill", "stop"], false]);
  });

  it("a source that breaks off: the unit is stopped by its name", async () => {
    /** @type {string[]} */
    const asked = [];
    let missing = 2;
    const fake = fakeSystem({
      runHook: (cmd, args) => {
        asked.push([cmd, ...args].join(" "));
        // The unit may still be on its way when the source breaks off.
        return args[0] === "kill" && missing-- > 0 ? { status: 1, stdout: "", stderr: "Unit not loaded." } : undefined;
      },
      pipe: async (_cmd, _args, _input, _output, stop) => {
        await stop?.();
        throw new Error("connection lost");
      },
    });
    await assert.rejects(runClient({ paths: env.paths, sys: fake.sys }, { space: "main", connection: POSTGRES, argv: ["psql"], limitSec: 5 }), /connection lost/);
    const unit = / --unit=(shiplite-db-[0-9a-f]{12}) /.exec(fake.calls[0] ?? "")?.[1];
    const kill = `systemctl kill --kill-whom=all --signal=SIGKILL ${unit}.service`;
    assert.deepEqual(asked, [kill, kill, kill, `systemctl stop ${unit}.service`]);
    const names = await Promise.all([run({}), run({})]);
    assert.equal(new Set(names.map(({ options }) => options.find((option) => option.startsWith("--unit=")))).size, 2);
  });

  it("a unit that cannot be stopped is reported to whoever holds its input, and in the log", async () => {
    /** @param {number} killed @param {number} stopped exit codes of systemctl */
    const breakOff = async (killed, stopped) => {
      let failed = false;
      const fake = fakeSystem({
        runHook: (_cmd, args) => ({ status: args[0] === "kill" ? killed : stopped, stdout: "", stderr: "" }),
        pipe: async (_cmd, _args, _input, _output, stop) => {
          await stop?.().catch(() => (failed = true));
          throw new Error("connection lost");
        },
      });
      await assert.rejects(runClient({ paths: env.paths, sys: fake.sys }, { space: "main", connection: POSTGRES, argv: ["psql"], limitSec: 5 }), /connection lost/);
      return { failed, logs: fake.logs };
    };
    // 5: it is gone already.
    for (const stopped of [0, 5]) assert.deepEqual(await breakOff(0, stopped), { failed: false, logs: [] });
    for (const [killed, stopped] of /** @type {[number, number][]} */ ([[1, 5], [1, 1], [0, 1]])) {
      const { failed, logs } = await breakOff(killed, stopped);
      assert.deepEqual([failed, logs.length], [true, 1], `${killed} ${stopped}`);
      assert.match(logs[0] ?? "", /shiplite-db-[0-9a-f]{12} tidak dapat dihentikan/);
      assert.ok(!logs[0]?.includes(PASSWORD));
    }
  });

  it("folders with a certificate that a run left behind are removed by a later run", async () => {
    const parent = path.dirname(env.paths.jobSecrets);
    for (const name of ["db-ca-old", "db-ca-new", "jobs-old"]) fs.mkdirSync(path.join(parent, name), { recursive: true });
    const old = new Date(Date.now() - 3_600_000);
    for (const name of ["db-ca-old", "jobs-old"]) fs.utimesSync(path.join(parent, name), old, old);
    await run({});
    assert.deepEqual(fs.readdirSync(parent).sort(), ["db-ca-new", "jobs-old"]);
  });

  it("the certificate of the user is bound read-only into the unit, and gone afterwards", async () => {
    let file = "";
    const { properties } = await run({ connection: { ...POSTGRES, ca: TEST_CA } }, (_cmd, args) => {
      file = /^BindReadOnlyPaths=([^:]+):\/tmp\/shiplite-ca\.pem$/.exec(args.find((arg) => arg.startsWith("BindReadOnlyPaths=")) ?? "")?.[1] ?? "";
      assert.equal(fs.readFileSync(file, "utf8"), TEST_CA);
      // The user of the unit reads the file through the mount; the folder stays closed.
      assert.deepEqual([file, path.dirname(file)].map((entry) => fs.statSync(entry).mode & 0o777), [0o644, 0o700]);
      assert.ok(args.includes("--setenv=PGSSLROOTCERT=/tmp/shiplite-ca.pem"));
      return { stderr: report() };
    });
    assert.ok(properties.some((property) => property.startsWith("BindReadOnlyPaths=")));
    assert.ok(file !== "" && !fs.existsSync(path.dirname(file)));
    assert.ok(connectionArgs({ ...MARIADB, ca: TEST_CA }).includes("--ssl-ca=/tmp/shiplite-ca.pem"));
    // Also after a failure to start.
    await assert.rejects(run({ connection: { ...POSTGRES, ca: TEST_CA } }, (_cmd, args) => {
      file = args.find((arg) => arg.startsWith("BindReadOnlyPaths="))?.split(/[=:]/)[1] ?? "";
      throw new Error("no systemd");
    }), /no systemd/);
    assert.ok(file !== "" && !fs.existsSync(path.dirname(file)));
  });

  it("status: why a unit ended, from the lines of systemd-run, which are not in stderr", async () => {
    /** @param {string} stderr @param {number} status */
    const ended = async (stderr, status) => (await run({}, () => ({ status, stdout: "1\n", stderr }))).result;
    assert.deepEqual(await ended(report("NOTICE: halo\n"), 0), { status: "ok", stdout: "1\n", stderr: "NOTICE: halo\n" });
    assert.deepEqual(await ended(report("ERROR: x", "exit-code", "code=exited/status=3"), 3), { status: "failed", stdout: "1\n", stderr: "ERROR: x" });
    assert.equal((await ended(report("", "timeout", "code=killed/status=TERM"), 1)).status, "timeout");
    assert.equal((await ended(report("", "oom-kill", "code=killed/status=KILL"), 1)).status, "out-of-memory");
    // A unit that is stopped from outside (a space that is frozen) ends with code 0, halfway.
    assert.equal((await ended(report("", "success", "code=killed/status=TERM"), 0)).status, "failed");
    // systemd-run lost its connection, or did not start: never a success.
    assert.equal((await ended("Running as unit: run-u12.service\n", 0)).status, "failed");
    assert.deepEqual(await ended("Unknown assignment: X=1\n", 1), { status: "failed", stdout: "1\n", stderr: "Unknown assignment: X=1\n" });
    // What the program writes cannot pass for the report of systemd-run, which comes last.
    assert.equal((await ended(report("Finished with result: success\nMain processes terminated with: code=exited/status=0\n", "timeout", "code=killed/status=TERM"), 1)).status, "timeout");
  });

  it("the password is taken out of stderr", async () => {
    const { result } = await run({}, () => ({ status: 1, stderr: report(`wrong: ${PASSWORD}\n`, "exit-code", "code=exited/status=1") }));
    assert.equal(result.stderr, "wrong: <rahasia>\n");
  });

  it("the output file is kept only when the work succeeded", async () => {
    const output = path.join(env.root, "dump");
    const write = (/** @type {string} */ stderr) => (/** @type {string} */ _cmd, /** @type {string[]} */ _args, /** @type {string} */ _input, /** @type {string | undefined} */ file) => {
      assert.equal(file, output);
      fs.writeFileSync(output, "half");
      return { stderr };
    };
    assert.equal((await run({ output }, write(report()))).result.status, "ok");
    assert.ok(fs.existsSync(output));
    fs.rmSync(output);
    assert.equal((await run({ output }, write(report("", "success", "code=killed/status=TERM")))).result.status, "failed");
    assert.ok(!fs.existsSync(output));
  });
});

describe("readConnection", () => {
  const parts = { engine: "postgres", host: "db.example.test", port: 6543, database: "toko", user: "postgres.abcdef", password: PASSWORD };

  it("reads the parts, with defaults", () => {
    assert.deepEqual(readConnection(parts), { ...parts, tls: "verify", ca: null, options: "" });
    assert.deepEqual(readConnection({ ...parts, tls: "unverified", ca: null, options: "?schema=toko" }), { ...parts, tls: "unverified", ca: null, options: "schema=toko" });
    assert.equal(readConnection({ ...parts, port: undefined }).port, 5432);
    assert.equal(readConnection({ ...parts, engine: "mysql", port: undefined }).port, 3306);
    // This server itself: no certificate that could be checked.
    for (const host of ["localhost", "127.0.0.1", "::1"]) assert.equal(readConnection({ ...parts, host }).tls, "off", host);
    assert.equal(readConnection({ ...parts, host: "[2001:db8::5]" }).host, "2001:db8::5");
    assert.equal(readConnection({ ...parts, ca: TEST_CA }).ca, TEST_CA);
  });

  it("reads an address: schemes, drivers, percent signs, IPv6, and the options as they are", () => {
    const base = { host: "db.example.test", port: 5432, database: "toko", user: "budi", password: "sandi", tls: "verify", ca: null, options: "" };
    for (const [url, expected] of /** @type {[string, object][]} */ ([
      ["postgres://budi:sandi@db.example.test/toko", { engine: "postgres" }],
      ["postgresql://budi:sandi@db.example.test:6543/toko?sslmode=require&schema=public", { engine: "postgres", port: 6543, options: "sslmode=require&schema=public" }],
      ["postgresql+asyncpg://budi:sandi@db.example.test/toko", { engine: "postgres" }],
      ["mysql://budi:sandi@db.example.test/toko", { engine: "mysql", port: 3306 }],
      ["mysql+pymysql://budi:sandi@db.example.test/toko?charset=utf8mb4", { engine: "mysql", port: 3306, options: "charset=utf8mb4" }],
      ["mysql2://budi:sandi@db.example.test/toko", { engine: "mysql", port: 3306 }],
      ["MariaDB://budi:sandi@db.example.test/toko", { engine: "mariadb", port: 3306 }],
      ["  postgres://budi:sandi@db.example.test/toko\n", { engine: "postgres" }],
      ["postgres://bu%40di:p%40ss%2F%23%25:x@db.example.test/to%20ko", { engine: "postgres", user: "bu@di", password: "p@ss/#%:x", database: "to ko" }],
      ["postgres://budi:sandi@[2001:db8::5]:6543/toko", { engine: "postgres", host: "2001:db8::5", port: 6543 }],
      ["postgres://budi:sandi@localhost/toko", { engine: "postgres", host: "localhost", tls: "off" }],
    ])) {
      assert.deepEqual(readConnection({ url }), { ...base, ...expected }, url);
    }
    assert.equal(readConnection({ url: "postgres://budi:sandi@db.example.test/toko", tls: "unverified" }).tls, "unverified");
  });

  it("an option that contradicts tls is refused, and the message says what to do", () => {
    /** @param {string} option @param {string} [tls] @param {string} [host] */
    const read = (option, tls, host = "db.example.test") => readConnection({ url: `mysql://budi:sandi@${host}/toko?charset=utf8&${option}`, tls });
    const weak = ["sslmode=disable", "sslmode=allow", "SSLMODE=Prefer", "%73slmode=disable", "ssl-mode=DISABLED", "ssl_mode=PREFERRED", "ssl=false", "ssl=0", "useSSL=false", "tls=preferred"];
    const strong = ["sslmode=require", "ssl-mode=REQUIRED", "ssl=true", "useSSL=true", 'ssl={"ca":"x"}'];
    const checked = ["sslmode=verify-full", "sslmode=verify-ca", "ssl-mode=VERIFY_IDENTITY", "sslaccept=strict", 'ssl={"rejectUnauthorized":true}', "verifyServerCertificate=true", "trustServerCertificate=false", "ssl_verify_cert=true"];
    const unchecked = ["sslmode=no-verify", "tls=skip-verify", "sslaccept=accept_invalid_certs", 'ssl={"rejectUnauthorized":false}', "ssl=%7B%22rejectUnauthorized%22%3A%20false%7D", 'ssl={"ca":"eA==","rejectUnauthorized":0}'];
    // About the certificate only: also in the address of a connection without encryption.
    const anyCertificate = ["verifyServerCertificate=false", "trustServerCertificate=true", "ssl_verify_cert=false", "ssl-verify-server-cert=0", "rejectUnauthorized=false", "ssl[rejectUnauthorized]=false"];
    const refused = (/** @type {string} */ option, /** @type {string | undefined} */ tls, /** @type {RegExp} */ message, /** @type {string} */ host) =>
      assert.throws(() => read(option, tls, host), (/** @type {Error} */ error) => error.name === "DeployError" && message.test(error.message), `${option} ${tls} ${host}`);
    for (const option of weak) {
      for (const tls of [undefined, "verify", "unverified"]) refused(option, tls, /tanpa enkripsi.*[Hh]apus opsi/, "db.example.test");
      assert.equal(read(option, "off").tls, "off", option);
      assert.equal(read(option, undefined, "127.0.0.1").tls, "off", option);
    }
    for (const option of strong) {
      for (const tls of [undefined, "verify", "unverified"]) assert.ok(read(option, tls).options.endsWith(option), option);
      refused(option, "off", /mewajibkan enkripsi/, "db.example.test");
    }
    for (const option of checked) {
      for (const tls of [undefined, "verify"]) assert.equal(read(option, tls).tls, "verify", option);
      refused(option, "off", /mewajibkan enkripsi/, "db.example.test");
      for (const host of ["db.example.test", "127.0.0.1"]) refused(option, "unverified", /mewajibkan pemeriksaan sertifikat/, host);
    }
    for (const option of anyCertificate) {
      for (const tls of ["off", "unverified"]) assert.equal(read(option, tls).tls, tls, option);
      for (const tls of [undefined, "verify"]) refused(option, tls, /melewati pemeriksaan sertifikat/, "db.example.test");
      assert.equal(read(option, undefined, "127.0.0.1").tls, "off", option);
      assert.equal(read(`useSSL=true&${option}`, undefined, "127.0.0.1").tls, "unverified", option);
    }
    for (const option of unchecked) {
      assert.equal(read(option, "unverified").tls, "unverified");
      refused(option, undefined, /sertifikat/, "db.example.test");
      refused(option, "off", /mewajibkan enkripsi/, "db.example.test");
    }
    // The same for the parts, and a word that is not known says nothing.
    assert.throws(() => readConnection({ ...parts, options: "sslmode=disable" }), { name: "DeployError" });
    assert.equal(read("sslcert=x").tls, "verify");
  });

  it("refuses what cannot be read for certain, without showing any of it", () => {
    for (const url of [
      "db.example.test/toko",
      "http://budi:rahasia@db.example.test/toko",
      "mongodb+srv://budi:rahasia@db.example.test/toko",
      "postgres://budi:raha/sia@db.example.test/toko",
      "postgres://budi:raha@sia@db.example.test/toko",
      "postgres://budi:raha#sia@db.example.test/toko",
      "postgres://budi:rahasia%zz@db.example.test/toko",
      "postgres://budi:rahasia%0Aexit@db.example.test/toko",
      "postgres://budi:rahasia@db1.example.test,db2.example.test/toko",
      "postgres://budi:rahasia@%2Fvar%2Frun%2Fpostgresql/toko",
      "postgres://budi:rahasia@/toko?host=/var/run/postgresql",
      "postgres://budi:rahasia@db.example.test/",
      "postgres://:rahasia@db.example.test/toko",
      "postgres://budi:rahasia@db.example.test:99999/toko",
      "postgres://budi:rahasia@db.example.test:5432x/toko",
      "postgres://budi:rahasia@db.example.test/toko/lain",
      "postgres://budi:rahasia@db.example.test/toko#rahasia",
      "postgres://budi:rahasia@db.example.test/toko?a b",
      "postgres://db.example.test/toko?user=budi&password=rahasia",
      "postgres://budi:rahasia@db.example.test/toko?hostaddr=192.0.2.1",
      "postgres://budi:rahasia@db.example.test/toko?%68ost=192.0.2.1",
      `postgres://budi:${"rahasia".repeat(1000)}@db.example.test/toko`,
    ]) {
      assert.throws(() => readConnection({ url }), (/** @type {Error} */ error) => error.name === "DeployError" && !/raha|sia\b/.test(error.message), url);
    }
    for (const input of [undefined, null, "postgres://a:b@c/d", [], 5, {}, { url: 5 }, { url: "" }, { url: "postgres://a:b@example.test/d", host: "example.test" }]) {
      assert.throws(() => readConnection(input), { name: "DeployError" }, JSON.stringify(input));
    }
  });

  it("without tls, an address that asks for more than the default is followed", () => {
    /** @param {string} option @param {string} [host] */
    const read = (option, host = "127.0.0.1") => readConnection({ url: `postgres://budi:sandi@${host}/toko?schema=public&${option}` });
    const more = {
      unverified: ["sslmode=require", "ssl-mode=REQUIRED", "ssl=true", "useSSL=1", "sslmode=no-verify", "tls=skip-verify", "sslmode=require&sslaccept=accept_invalid_certs", 'ssl={"rejectUnauthorized":false}'],
      verify: ["sslmode=verify-ca", "sslmode=verify-full", "ssl-mode=VERIFY_CA", "ssl_mode=VERIFY_IDENTITY", "ssl=true&sslmode=verify-full", "sslaccept=strict", "verifyServerCertificate=true"],
    };
    for (const [tls, options] of Object.entries(more)) {
      for (const option of options) {
        for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
          const connection = read(option, host);
          assert.deepEqual([connection.tls, connection.options], [tls, `schema=public&${option}`], `${option} ${host}`);
        }
      }
    }
    assert.equal(readConnection({ ...parts, host: "localhost", options: "?sslmode=require" }).tls, "unverified");
    assert.equal(readConnection({ ...parts, host: "localhost", options: "sslmode=require", tls: null }).tls, "unverified");
    // The default of another server is the most there is; and what is said in the field counts.
    assert.equal(read("sslmode=require", "db.example.test").tls, "verify");
    assert.throws(() => readConnection({ ...parts, host: "localhost", options: "sslmode=require", tls: "off" }), /mewajibkan enkripsi/);
    // Two options that contradict each other.
    assert.throws(() => read("sslmode=require&ssl=false"), /tanpa enkripsi/);
    assert.throws(() => read("sslmode=verify-full&sslaccept=accept_invalid_certs"), /sertifikat/);
  });

  it("no field can be read as an option, a socket, or more than one server", () => {
    const wrong = {
      engine: ["sqlite", "", null, "__proto__"],
      host: ["", "-hx", "--help", "/var/run/postgresql", "@abstract", "a,b", "a b", "a=b", "a:5432", "db.example.test\n", "x/../y", "fe80::1%eth0", "https://db.example.test", "a".repeat(254), 5, null, "$(id)"],
      port: [0, 65536, 1.5, "5432", -1, null],
      database: ["", "-c", "--help", "a\nb", "a\0b", "a".repeat(129), 5, null],
      user: ["", "-c", "--help", "a\nb", "a".repeat(129), 5, null],
      password: ["a\nb", "a\rb", "a\0b", "a".repeat(1025), 5, null],
      tls: ["on", "", true],
      ca: ["not a certificate", "/etc/shadow", 5, TEST_CA.repeat(200), `${TEST_CA}\n-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n`],
      options: ["a b", "a\nb", "é", "a".repeat(1025), "host=x", "service=x", "sslpassword=rahasia", "socket=/run/x", "unix_socket=/run/x", "unixSocket=/run/x", "socketPath=/run/x", 5],
    };
    for (const [field, values] of Object.entries(wrong)) {
      for (const value of values) {
        assert.throws(() => readConnection({ ...parts, [field]: value }), { name: "DeployError" }, `${field} ${JSON.stringify(value).slice(0, 60)}`);
        // Also what is stored already is checked again before a program gets it.
        if (value !== null) assert.throws(() => checkConnection(/** @type {any} */ ({ ...readConnection(parts), [field]: value })), { name: "DeployError" }, `stored ${field}`);
      }
    }
    assert.doesNotThrow(() => checkConnection(readConnection({ ...parts, password: "" })));
    assert.doesNotThrow(() => checkConnection(readConnection({ ...parts, database: "nama aneh=ü'\"`$x", user: "u;x" })));
  });
});
