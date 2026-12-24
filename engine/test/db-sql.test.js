// @ts-check
// The statements are compared with what is sent to standard input.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { services } from "../lib/db-service.js";
import { createDatabase, databaseStats, dropDatabase, freeDatabaseName, isEmpty, setConnectionLimit, restorePackets, setPassword, withLargerPackets } from "../lib/db-sql.js";
import { DeployError } from "../lib/errors.js";
import { createTestEnv, fakeSystem, holdLock } from "./helpers.js";

/** @typedef {import("../lib/databases.js").Connection} Connection */
/** @typedef {import("../lib/system.js").RunResult} RunResult */

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

const ok = (/** @type {string} */ stdout = "") => ({ status: 0, stdout, stderr: "" });
const failed = (/** @type {string} */ stderr, status = 1) => ({ status, stdout: "", stderr });

/** @typedef {{ owner: string, tables: number, open: boolean, cut?: boolean }} FakeDatabase cut: a drop of it was cut off */

/**
 * Both servers, small: what the statements of db-sql.js make and drop is kept in `state`, so that a test can stop halfway
 * and look at what is left.
 * @param {{ databases?: string[], grants?: [string, string][], version?: string, clusters?: string,
 *   answer?: (sql: string, cmd: string, args: string[]) => RunResult | undefined }} [server] databases: of somebody else;
 *   clusters: what pg_lsclusters says
 */
function context({ databases = [], grants = [], version = "10.11.14-MariaDB-0ubuntu1", clusters = "16 main 5432 online\n", answer } = {}) {
  /** @type {{ cmd: string, args: string[], sql: string }[]} */
  const calls = [];
  const state = {
    databases: new Map(databases.map((name) => [name, /** @type {FakeDatabase} */ ({ owner: "somebody", tables: 1, open: true })])),
    grants: grants.map(([user, pattern]) => ({ user, pattern })),
    users: /** @type {Set<string>} */ (new Set()),
  };
  const { sys, logs } = fakeSystem();
  /** @param {string} text one statement @param {string} database @returns {string} output @throws {string} error of the server */
  const execute = (text, database) => {
    const of = (/** @type {RegExp} */ re) => re.exec(text)?.[1] ?? "";
    const named = of(/DATABASE (?:IF EXISTS )?["`]([^"`]+)["`]/);
    const user = of(/(u_[a-z0-9]{12})/);
    const has = (/** @type {string} */ name) => state.grants.some((grant) => grant.user === user && grant.pattern.replaceAll("\\", "") === name);
    if (text.startsWith("SELECT datname FROM pg_database")) return ["postgres", "template1", "template0", ...state.databases.keys()].join("\n");
    // The batch output of the client writes a backslash twice.
    if (text.includes("VERSION()")) return `server\t${version}\t3306`;
    if (text.startsWith("SELECT 'database'")) return ["mysql", ...state.databases.keys()].map((name) => `database\t${name}\t`).join("\n");
    if (text.startsWith("SELECT 'grant'")) return state.grants.map((grant) => `grant\t${grant.user}\t${grant.pattern.replaceAll("\\", "\\\\")}`).join("\n");
    if (text.startsWith("SELECT pg_get_userbyid(datdba), datallowconn")) {
      const found = state.databases.get(of(/datname = '([^']+)'/));
      return found === undefined ? "" : `${found.owner}|${found.open ? "t" : "f"}|${found.cut ? -2 : -1}`;
    }
    if (state.databases.get(text.startsWith("ALTER DATABASE") ? named : database)?.cut) throw "ERROR:  cannot connect to or alter invalid database";
    if (text.startsWith("SELECT pg_get_userbyid(datdba)")) return state.databases.get(database)?.owner ?? "";
    if (text.startsWith("WITH own AS")) return state.databases.get(database)?.tables ? "f" : "t";
    if (text.startsWith("SELECT IF(EXISTS (SELECT 1 FROM information_schema.tables")) return state.databases.get(of(/table_schema = '([^']+)'/))?.tables ? "f" : "t";
    if (text.startsWith("SELECT IF(EXISTS")) return has(of(/\) = '([^']+)'/)) ? user : "-";
    if (text.startsWith("SELECT 1 FROM pg_roles")) return state.users.has(user) ? "1" : "";
    if (/^CREATE (ROLE|USER)/.test(text)) state.users.add(user);
    if (/^DROP (ROLE|USER)/.test(text)) {
      state.users.delete(user);
      state.grants = state.grants.filter((grant) => grant.user !== user);
    }
    if (text.startsWith("GRANT ALL")) state.grants.push({ user, pattern: of(/ON `([^`]+)`/) });
    if (text.startsWith("CREATE DATABASE")) {
      if (state.databases.has(named)) throw text.includes("`") ? `ERROR 1007 (HY000) at line 2: Can't create database '${named}'; database exists` : `ERROR:  database "${named}" already exists`;
      state.databases.set(named, { owner: user, tables: 0, open: !text.includes("ALLOW_CONNECTIONS false") });
    }
    if (/^ALTER DATABASE .* ALLOW_CONNECTIONS true/.test(text)) /** @type {FakeDatabase} */ (state.databases.get(named)).open = true;
    if (text.startsWith("DROP DATABASE")) state.databases.delete(named);
    return "";
  };
  /** @type {import("../lib/system.js").Run} */
  sys.run = (cmd, args, opts) => {
    const sql = opts?.input ?? "";
    // What db-service.js asks to find the service; not among the calls, which are those of db-sql.js.
    if (cmd === "dpkg-query") return args.at(-1) === "postgresql*" ? ok("postgresql-16 installed 16.10-0ubuntu1\n") : failed("");
    if (cmd === "pg_lsclusters") return ok(clusters);
    if (cmd === "ss" || cmd === "systemctl") return ok("");
    if (sql.startsWith("SELECT count(*) FROM pg_database WHERE datname NOT IN")) return ok("0\n");
    calls.push({ cmd, args, sql });
    const forced = answer?.(sql, cmd, args);
    if (forced !== undefined) return forced;
    const lines = [];
    for (const text of sql.split("\n").filter((line) => line !== "")) {
      try {
        const line = execute(text, args.at(-1) ?? "");
        if (line !== "") lines.push(`${line}\n`);
      } catch (error) {
        return failed(String(error));
      }
    }
    return ok(lines.join(""));
  };
  /** Only what changes something, one statement each. */
  const changes = () => calls.flatMap((call) => call.sql.split("\n")).filter((sql) => /^(CREATE|ALTER|DROP|GRANT|REVOKE)\b/.test(sql));
  return { ctx: { paths: env.paths, sys }, calls, logs, changes, state };
}

/** @param {Partial<Connection>} [over] @returns {Connection} */
const connection = (over = {}) => ({
  engine: "postgres",
  host: "127.0.0.1",
  port: 5432,
  database: "toko_2",
  user: "u_abcdef012345",
  password: "a".repeat(32),
  tls: "off",
  ca: null,
  options: "",
  ...over,
});
const NEW_PASSWORD = "Kata0sandi1Baru2Kata0sandi1Baru2";
/** @param {string} password */
const nativeHash = (password) => {
  const sha1 = (/** @type {crypto.BinaryLike} */ data) => crypto.createHash("sha1").update(data).digest();
  return `*${sha1(sha1(password)).toString("hex").toUpperCase()}`;
};

describe("createDatabase", () => {
  it("PostgreSQL: a role with a limit, a database of its own, and nobody else may enter it", async () => {
    const { ctx, calls, changes } = context();
    const made = await createDatabase(ctx, "postgres", "toko", 15);
    assert.match(made.user, /^u_[a-z0-9]{12}$/);
    assert.match(made.password, /^[A-Za-z0-9]{32}$/);
    assert.deepEqual(made, { engine: "postgres", host: "127.0.0.1", port: 5432, database: "toko", user: made.user, password: made.password, tls: "off", ca: null, options: "" });

    const sql = changes().join("\n");
    assert.ok(sql.includes(`CREATE ROLE "${made.user}" LOGIN PASSWORD '${made.password}' CONNECTION LIMIT 15;`), sql);
    assert.ok(sql.includes(`CREATE DATABASE "toko" OWNER "${made.user}" TEMPLATE template0 ENCODING 'UTF8' ALLOW_CONNECTIONS false;`), sql);
    assert.ok(sql.includes('REVOKE CONNECT, TEMPORARY ON DATABASE "toko" FROM PUBLIC;'), sql);
    // Nobody can enter before the right of everybody is gone.
    assert.ok(sql.indexOf("REVOKE CONNECT") < sql.indexOf('ALTER DATABASE "toko" ALLOW_CONNECTIONS true;'), sql);
    // Nothing about the password in the log of the server.
    const secret = calls.find((call) => call.sql.includes(made.password))?.sql ?? "";
    for (const quiet of ["SET log_statement='none';", "SET log_min_error_statement='panic';", "SET log_min_duration_statement=-1;", "SET pg_stat_statements.track_utility='off';"]) {
      assert.ok(secret.indexOf(quiet) >= 0 && secret.indexOf(quiet) < secret.indexOf("CREATE ROLE"), quiet);
    }
    for (const { cmd, args, sql: input } of calls) {
      assert.deepEqual([cmd, ...args], ["runuser", "-u", "postgres", "--", "psql", "-XqAt", "-w", "-v", "ON_ERROR_STOP=1", "-h", "/var/run/postgresql", "-p", "5432", "-d", "postgres"]);
      assert.match(input, /^SET lc_messages='C';\nSET search_path=pg_catalog;\nSET lock_timeout='2s';\nSET statement_timeout='\d+s';\n/);
    }
  });

  it("MariaDB: the underscore in the name is no wildcard in the grant", async () => {
    const { ctx, calls, changes } = context({ databases: ["toko"] });
    const made = await createDatabase(ctx, "mariadb", "toko", 15);
    assert.deepEqual({ ...made, user: "", password: "" }, connection({ engine: "mariadb", port: 3306, user: "", password: "" }));
    const [user, grant, database] = changes();
    // Only the hash: MariaDB writes the statement as it is to its logs and its binary log.
    const by = `IDENTIFIED BY PASSWORD '${nativeHash(made.password)}'`;
    assert.equal(user, `CREATE USER '${made.user}'@'localhost' ${by}, '${made.user}'@'127.0.0.1' ${by} WITH MAX_USER_CONNECTIONS 15;`);
    // The right first: it is the proof that the database is ours, also when this process dies right after making it.
    assert.equal(grant, `GRANT ALL ON \`toko\\_2\`.* TO '${made.user}'@'localhost', '${made.user}'@'127.0.0.1';`);
    assert.equal(database, "CREATE DATABASE `toko_2` CHARACTER SET utf8mb4;");
    assert.equal(changes().length, 3);
    for (const { cmd, args, sql } of calls) {
      assert.deepEqual([cmd, ...args], ["mariadb", "--no-defaults", "--protocol=socket", "-N"]);
      assert.match(sql, /^SET SESSION lock_wait_timeout=2, SESSION innodb_lock_wait_timeout=2 \/\*M! , SESSION max_statement_time=\d+ \*\/ \/\*!50708 , SESSION max_execution_time=\d+000 \*\/;\n/);
      assert.ok(!sql.includes(made.password));
    }
  });

  it("the MySQL that is there already is used with its own client and called mysql", async () => {
    const { ctx, changes } = context({ version: "8.0.44-0ubuntu1", answer: (_sql, cmd) => (cmd === "mariadb" ? failed("spawnSync mariadb ENOENT", 127) : undefined) });
    const made = await createDatabase(ctx, "mariadb", "toko", 15);
    assert.equal(made.engine, "mysql");
    assert.ok(changes()[0]?.includes(`'${made.user}'@'localhost' IDENTIFIED BY '${made.password}'`));
    // Passes validate_password at MEDIUM, and needs no escaping in an address or in .env.
    for (const need of [/^[A-Za-z0-9_]{32}$/, /[a-z]/, /[A-Z]/, /[0-9]/, /_/]) assert.match(made.password, need);
  });

  it("PostgreSQL with several clusters: the one that db-service.js names is used, whatever sockets there are", async () => {
    const sockets = path.join(env.root, "var/run/postgresql");
    fs.mkdirSync(sockets, { recursive: true });
    for (const port of [5432, 5433, 5434]) fs.writeFileSync(path.join(sockets, `.s.PGSQL.${port}`), "");
    const { ctx, calls } = context({ clusters: "14 main 5432 online\n16 arsip 5433 online\n16 main 5434 online\n" });
    assert.equal(services(ctx)[0]?.port, 5434);
    assert.equal((await createDatabase(ctx, "postgres", "toko", 15)).port, 5434);
    assert.ok(calls.length > 0 && calls.every(({ args }) => args[args.indexOf("-p") + 1] === "5434"));
  });

  it("PostgreSQL whose port is not known: refused, not guessed", async () => {
    const { ctx, calls } = context({ clusters: "14 main 5432 online\n" });
    await assert.rejects(createDatabase(ctx, "postgres", "toko", 15), (e) => e instanceof DeployError && /port PostgreSQL .* tidak dapat ditentukan/.test(e.message));
    assert.throws(() => freeDatabaseName(ctx, "postgres", "toko"), /tidak dapat ditentukan/);
    assert.deepEqual(calls, []);
  });

  it("the connection is handed over before the first change on the server", async () => {
    const { ctx, changes } = context();
    /** @type {Connection | undefined} */
    let announced;
    const made = await createDatabase(ctx, "postgres", "toko", 15, async (next) => {
      assert.deepEqual(changes(), []);
      announced = next;
    });
    assert.deepEqual(announced, made);
    const refused = context();
    await assert.rejects(createDatabase(refused.ctx, "postgres", "toko", 15, async () => { throw new DeployError("disk penuh"); }), /disk penuh/);
    assert.deepEqual(refused.changes(), []);
  });

  for (const engine of /** @type {const} */ (["postgres", "mariadb"])) {
    it(`${engine}: refuses a name or limit that is not allowed before any command`, async () => {
      const { ctx, calls } = context();
      const names = ['a"; DROP', "a`b", "a'b", "a\\b", "a\nb", "a b", "", "_a", "-a", "mysql", "MySQL", "postgres", "template0", "template1", "sys", "information_schema", "performance_schema", "n".repeat(49), /** @type {any} */ (undefined), /** @type {any} */ (["toko"])];
      for (const name of names) {
        await assert.rejects(createDatabase(ctx, engine, name, 15), DeployError, String(name));
        assert.throws(() => freeDatabaseName(ctx, engine, name), DeployError, String(name));
      }
      for (const limit of [0, 41, 1.5, NaN, /** @type {any} */ ("15; DROP")]) await assert.rejects(createDatabase(ctx, engine, "toko", limit), /1 sampai 40/);
      await assert.rejects(createDatabase(ctx, /** @type {any} */ ("oracle"), "toko", 15), DeployError);
      assert.deepEqual(calls, []);
    });

    it(`${engine}: a step that fails takes back what was made, and its own error is reported`, async () => {
      const steps = engine === "postgres" ? ["CREATE ROLE", "CREATE DATABASE", "REVOKE"] : ["CREATE USER", "GRANT ALL", "CREATE DATABASE"];
      for (const [index, step] of steps.entries()) {
        const { ctx, state } = context({ answer: (sql) => (sql.includes(`\n${step}`) ? failed(`ERROR:  first ${index}`) : undefined) });
        await assert.rejects(createDatabase(ctx, engine, "toko", 15), (/** @type {Error} */ e) => e instanceof DeployError && e.message.includes(`first ${index}`));
        assert.deepEqual([[...state.databases.keys()], [...state.users], state.grants], [[], [], []], step);

        const stuck = context({ answer: (sql) => (sql.includes(`\n${step}`) ? failed(`ERROR:  first ${index}`) : /\n(DROP|ALTER (ROLE|USER))/.test(sql) ? failed("ERROR:  second") : undefined) });
        await assert.rejects(createDatabase(stuck.ctx, engine, "toko", 15), (/** @type {Error} */ e) => e.message.includes(`first ${index}`) && !e.message.includes("second"));
        if (index > 0) assert.match(stuck.logs.join("\n"), /tidak dapat dihapus/);
      }
    });

    it(`${engine}: a database whose making was reported as failed but did happen is taken back too`, async () => {
      const { ctx, state } = context({
        answer: (sql) => {
          if (!sql.includes("\nCREATE DATABASE")) return undefined;
          state.databases.set("toko", { owner: /** @type {string} */ ([...state.users][0]), tables: 0, open: false });
          return failed("ERROR 2013 (HY000): Lost connection to server");
        },
      });
      await assert.rejects(createDatabase(ctx, engine, "toko", 15), /Lost connection/);
      assert.deepEqual([...state.databases.keys()], []);
    });

    it(`${engine}: who loses the name to somebody else takes the next one, and leaves the other database alone`, async () => {
      let raced = 0;
      /** @type {Connection[]} */
      const announced = [];
      const { ctx, state } = context({
        answer: (sql) => {
          if (sql.includes("\nCREATE DATABASE") && raced++ === 0) state.databases.set("toko", { owner: "somebody", tables: 0, open: true });
          return undefined;
        },
      });
      const made = await createDatabase(ctx, engine, "toko", 15, async (next) => void announced.push(next));
      assert.equal(made.database, "toko_2");
      assert.deepEqual(announced.map(({ database }) => database), ["toko", "toko_2"]);
      assert.deepEqual([[...state.databases.keys()], [...state.users]], [["toko", "toko_2"], [made.user]]);
      assert.equal(state.databases.get("toko")?.owner, "somebody");
    });

    it(`${engine}: what cannot be proved to be ours after a failure costs its user, not the database`, async () => {
      const step = engine === "postgres" ? "CREATE DATABASE" : "GRANT ALL";
      const { ctx, state } = context({
        answer: (sql) => {
          if (!sql.includes(`\n${step}`)) return undefined;
          state.databases.set("toko", { owner: "somebody", tables: 0, open: true });
          return failed("ERROR:  first");
        },
      });
      await assert.rejects(createDatabase(ctx, engine, "toko", 15), /first/);
      assert.equal(state.users.size, 0);
      assert.ok(state.databases.has("toko"));
    });

    it(`${engine}: two at the same time, also from two spaces, wait for each other`, async () => {
      const { ctx, state } = context();
      ctx.sys.sleep = () => new Promise((done) => setTimeout(done, 1));
      const other = { ...ctx, paths: { ...ctx.paths, databases: "/other", databasesLock: `${ctx.paths.databasesLock}-other` } };
      const slow = () => new Promise((/** @type {(value: void) => void} */ done) => setImmediate(done));
      const made = await Promise.all([createDatabase(ctx, engine, "toko", 15, slow), createDatabase(other, engine, "toko", 15, slow)]);
      assert.deepEqual(made.map(({ database }) => database).sort(), ["toko", "toko_2"]);
      assert.equal(state.users.size, 2);
      const release = holdLock(ctx.paths.databaseServerLock, "database");
      await assert.rejects(createDatabase(ctx, engine, "toko", 15), /coba lagi nanti/);
      release();
    });

    it(`${engine}: the password is not in an error, also when the server repeats the statement`, async () => {
      let statement = "";
      const { ctx, logs, calls } = context({
        answer: (sql) => {
          if (!/\nCREATE (ROLE|USER)/.test(sql)) return undefined;
          statement = sql;
          const secret = /'([A-Za-z0-9*]{32,})'/.exec(sql)?.[1] ?? "";
          return failed(`--------------\n${sql}--------------\n\nERROR 1064 (42000) at line 1: syntax to use near '${secret.slice(0, 20)}'\nLINE 1: ${sql}`);
        },
      });
      /** @type {string} */
      let message = "";
      await assert.rejects(createDatabase(ctx, engine, "toko", 15), (/** @type {Error} */ e) => ((message = e.message), true));
      const secret = /'\*?([A-Za-z0-9]{32,})'/.exec(statement)?.[1] ?? "";
      assert.ok(secret.length >= 32);
      assert.match(message, /syntax to use near/);
      for (const text of [message, ...logs, ...calls.map(({ args }) => args.join(" "))]) assert.ok(!text.includes(secret.slice(0, 12)), text);
    });
  }
});

describe("freeDatabaseName", () => {
  for (const engine of /** @type {const} */ (["postgres", "mariadb"])) {
    it(`${engine}: a name used by anybody on the server gets a number, whatever its case`, () => {
      const free = (/** @type {string[]} */ databases, wanted = "toko") => freeDatabaseName(context({ databases }).ctx, engine, wanted);
      assert.equal(free([]), "toko");
      assert.equal(free(["toko"]), "toko_2");
      assert.equal(free(["TOKO", "toko_2"]), "toko_3");
      assert.equal(free(["toko"], "Toko"), "Toko_2");
      assert.equal(free(["toko_2"]), "toko");
      const long = "n".repeat(48);
      assert.equal(free([long], long), `${"n".repeat(46)}_2`);
    });
  }

  it("mariadb: a name to which others hold a right already is taken", () => {
    const free = (/** @type {[string, string][]} */ grants, wanted = "toko_2") => freeDatabaseName(context({ grants }).ctx, "mariadb", wanted);
    // Left by a database that was dropped by hand, or written without escaping.
    assert.equal(free([["lama", "toko\\_2"]]), "toko_2_2");
    assert.equal(free([["lama", "toko_2"]], "tokoX2"), "tokoX2_2");
    assert.equal(free([["lama", "toko\\_2"]], "tokoX2"), "tokoX2");
    // A right to everything is that of an administrator; to a part, it is somebody's who would get in.
    assert.equal(free([["admin", "%"]]), "toko_2");
    assert.equal(free([["hosting", "tok%"]], "kasir"), "kasir");
    assert.throws(() => free([["hosting", "toko%"]]), /pilih nama lain/);
  });

  it("a wait that is too long is told as such", () => {
    for (const [engine, text] of /** @type {const} */ ([["postgres", "ERROR:  canceling statement due to lock timeout"], ["mariadb", "ERROR 1205 (HY000) at line 2: Lock wait timeout exceeded; try restarting transaction"]])) {
      assert.throws(() => freeDatabaseName(context({ answer: () => failed(text) }).ctx, engine, "toko"), /sedang dipakai.*coba lagi/);
    }
  });

  it("mariadb: a name that everybody has a right to is refused, not tried forever", () => {
    assert.throws(() => freeDatabaseName(context({ grants: [["", "test\\_%"]] }).ctx, "mariadb", "test_a"), /pilih nama lain/);
    assert.throws(() => freeDatabaseName(context({ grants: [["PUBLIC", "%"]] }).ctx, "mariadb", "toko"), /pilih nama lain/);
  });

  it("a server that does not answer is an error, not a free name", () => {
    for (const engine of /** @type {const} */ (["postgres", "mariadb"])) {
      const { ctx } = context({ answer: () => failed("ERROR 2002 (HY000): Can't connect to local server") });
      assert.throws(() => freeDatabaseName(ctx, engine, "toko"), /Can't connect/);
    }
  });
});

describe("changing and dropping", () => {
  it("setPassword", () => {
    const pg = context();
    setPassword(pg.ctx, connection({ port: 5433 }), NEW_PASSWORD);
    assert.deepEqual(pg.changes(), [`ALTER ROLE "u_abcdef012345" PASSWORD '${NEW_PASSWORD}';`]);
    assert.ok(pg.calls[0]?.sql.includes("SET log_statement='none';"));
    assert.ok(pg.calls[0]?.args.includes("5433"));
    const maria = context();
    setPassword(maria.ctx, connection({ engine: "mariadb" }), NEW_PASSWORD);
    const by = `IDENTIFIED BY PASSWORD '${nativeHash(NEW_PASSWORD)}'`;
    assert.deepEqual(maria.changes(), [`ALTER USER 'u_abcdef012345'@'localhost' ${by}, 'u_abcdef012345'@'127.0.0.1' ${by};`]);
    for (const password of ["short", `${"a".repeat(31)}'`, `${"a".repeat(32)}\n`]) assert.throws(() => setPassword(pg.ctx, connection(), password), DeployError);
    assert.equal(pg.calls.length, 1);
  });

  it("a password that the rules of the server do not allow is told as such, without the password", () => {
    const refuse = (/** @type {string} */ text) => context({ answer: () => failed(text) }).ctx;
    const mysql = connection({ engine: "mysql" });
    assert.throws(() => setPassword(refuse("ERROR 1819 (HY000) at line 2: Your password does not satisfy the current policy requirements"), mysql, NEW_PASSWORD), /validate_password/);
    const strict = "ERROR 1290 (HY000) at line 2: The MariaDB server is running with the --strict-password-validation option so it cannot execute this statement";
    assert.throws(() => setPassword(refuse(strict), connection({ engine: "mariadb" }), NEW_PASSWORD), /strict_password_validation/);
  });

  it("setConnectionLimit", () => {
    const pg = context();
    setConnectionLimit(pg.ctx, connection(), 20);
    assert.deepEqual(pg.changes(), ['ALTER ROLE "u_abcdef012345" CONNECTION LIMIT 20;']);
    const maria = context();
    setConnectionLimit(maria.ctx, connection({ engine: "mariadb" }), 20);
    assert.deepEqual(maria.changes(), ["ALTER USER 'u_abcdef012345'@'localhost', 'u_abcdef012345'@'127.0.0.1' WITH MAX_USER_CONNECTIONS 20;"]);
    assert.throws(() => setConnectionLimit(pg.ctx, connection(), 41), /1 sampai 40/);
  });

  for (const engine of /** @type {const} */ (["postgres", "mariadb"])) {
    it(`${engine}: what createDatabase made is dropped completely, and dropping it again is no error`, async () => {
      const server = context({ databases: ["lain"] });
      const made = await createDatabase(server.ctx, engine, "toko", 15);
      assert.equal(dropDatabase(server.ctx, made), true);
      assert.equal(dropDatabase(server.ctx, made), true);
      assert.deepEqual([[...server.state.databases.keys()], [...server.state.users], server.state.grants], [["lain"], [], []]);
    });

    it(`${engine}: a creation that died at any step leaves nothing after a drop, and costs nobody else a database`, async () => {
      const steps = engine === "postgres" ? ["CREATE ROLE", "CREATE DATABASE", "REVOKE"] : ["CREATE USER", "GRANT ALL", "CREATE DATABASE"];
      for (const step of [...steps, "never"]) {
        for (const taken of [false, true]) {
          /** @type {Connection[]} */
          const announced = [];
          let dead = false;
          const server = context({
            answer: (sql) => {
              dead ||= sql.includes(`\n${step}`);
              return dead ? failed("killed") : undefined;
            },
          });
          await createDatabase(server.ctx, engine, "toko", 15, async (next) => void announced.push(next)).catch(() => {});
          const [pending] = announced;
          assert.ok(pending);
          // Somebody else makes one with that name before the clean-up.
          const theirs = taken && !server.state.databases.has("toko");
          if (theirs) server.state.databases.set("toko", { owner: "somebody", tables: 3, open: true });
          const { ctx } = Object.assign(server, { ctx: { ...server.ctx, sys: { ...server.ctx.sys } } });
          dead = false;
          const clean = context();
          clean.state.databases = server.state.databases;
          clean.state.users = server.state.users;
          clean.state.grants = server.state.grants;
          assert.equal(dropDatabase({ ...ctx, sys: clean.ctx.sys }, pending, { onlyEmpty: true }), !theirs, `${step} ${taken}`);
          assert.deepEqual([...clean.state.databases.keys()], theirs ? ["toko"] : [], `${step} ${taken}`);
        }
      }
    });

    it(`${engine}: a database of somebody else with that name stays, and our user too, so that this can be repeated`, () => {
      const server = context({ databases: ["toko_2"], grants: [["u_zzzzzzzzzzzz", "toko\\_2"]] });
      server.state.users.add("u_abcdef012345");
      assert.equal(dropDatabase(server.ctx, connection({ engine })), false);
      assert.deepEqual([[...server.state.databases.keys()], [...server.state.users]], [["toko_2"], ["u_abcdef012345"]]);
      assert.equal(server.logs.length, 1);
      server.state.databases.delete("toko_2");
      assert.equal(dropDatabase(server.ctx, connection({ engine })), true);
      assert.equal(server.state.users.size, 0);
    });

    it(`${engine}: with onlyEmpty, a database that holds tables stays as it is, with its user`, async () => {
      const server = context();
      const made = await createDatabase(server.ctx, engine, "toko", 15);
      /** @type {FakeDatabase} */ (server.state.databases.get("toko")).tables = 2;
      const before = server.changes().length;
      assert.equal(dropDatabase(server.ctx, made, { onlyEmpty: true }), false);
      assert.equal(server.changes().length, before);
      assert.equal(dropDatabase(server.ctx, made), true);
      assert.equal(server.state.databases.size, 0);
    });
  }

  it("MariaDB: the right of our user is the proof; a right of another app is against it, and for a database never used that of anybody", () => {
    /** @type {[[string, string][], boolean, boolean][]} rights, dropped, dropped with onlyEmpty */
    const cases = [
      [[], false, false],
      [[["u_abcdef012345", "toko\\_2"]], true, true],
      [[["u_abcdef012345", "toko\\_2"], ["admin", "%"]], true, true],
      [[["u_abcdef012345", "toko\\_2"], ["laporan", "toko\\_2"]], true, false],
      [[["u_abcdef012345", "toko\\_2"], ["hosting", "toko%"]], true, false],
      [[["u_abcdef012345", "toko\\_2"], ["u_zzzzzzzzzzzz", "toko\\_2"]], false, false],
      [[["u_abcdef012345", "toko"]], false, false],
    ];
    for (const [grants, used, unused] of cases) {
      for (const onlyEmpty of [false, true]) {
        const gone = onlyEmpty ? unused : used;
        const { ctx, state } = context({ databases: ["toko_2"], grants });
        /** @type {FakeDatabase} */ (state.databases.get("toko_2")).tables = onlyEmpty ? 0 : 1;
        state.users.add("u_abcdef012345");
        const what = `${JSON.stringify(grants)} ${onlyEmpty}`;
        assert.equal(dropDatabase(ctx, connection({ engine: "mariadb" }), { onlyEmpty }), gone, what);
        assert.deepEqual([state.databases.has("toko_2"), state.users.has("u_abcdef012345")], [!gone, !gone], what);
      }
    }
  });

  it("MariaDB: the user is locked out first, and is dropped last, when nothing is left that it proves", () => {
    let waits = 1;
    const { ctx, calls } = context({
      databases: ["toko_2"],
      grants: [["u_abcdef012345", "toko\\_2"]],
      answer: (sql) => {
        if (sql.includes("PROCESSLIST")) return ok("7\n8\n");
        // One session ends by itself in the meantime.
        if (sql.includes("KILL 7")) return failed("ERROR 1094 (HY000) at line 2: Unknown thread id: 7");
        // The other one is still taking back its transaction.
        if (sql.includes("\nDROP DATABASE") && waits-- > 0) return failed("ERROR 1205 (HY000) at line 2: Lock wait timeout exceeded; try restarting transaction");
        return undefined;
      },
    });
    assert.equal(dropDatabase(ctx, connection({ engine: "mariadb" })), true);
    const order = calls.map(({ sql }) => /\n(ALTER USER IF EXISTS .* ACCOUNT LOCK|KILL 8|DROP DATABASE|DROP USER)/.exec(sql)?.[1]?.replace(/ IF .* /, " ")).filter((step) => step !== undefined);
    assert.deepEqual(order, ["ALTER USER LOCK", "KILL 8", "DROP DATABASE", "KILL 8", "DROP DATABASE", "DROP USER", "KILL 8"]);
  });

  it("MariaDB: when the database cannot be dropped, the proof stays for the next attempt", () => {
    const { ctx, state } = context({
      databases: ["toko_2"],
      grants: [["u_abcdef012345", "toko\\_2"]],
      answer: (sql) => (sql.includes("\nDROP DATABASE") ? failed("ERROR 1205 (HY000): Lock wait timeout exceeded") : undefined),
    });
    assert.throws(() => dropDatabase(ctx, connection({ engine: "mariadb" })), /coba lagi/);
    assert.equal(state.grants.length, 1);
  });

  it("only a short wait for a lock is tried again, never a statement that used up its own time", () => {
    /** @type {[Connection["engine"], string, string, number][]} engine, statement, error of the server, tries */
    const cases = [
      ["mariadb", "\nDROP DATABASE", "ERROR 1205 (HY000) at line 2: Lock wait timeout exceeded; try restarting transaction", 5],
      ["mariadb", "\nDROP DATABASE", "ERROR 1969 (70100) at line 2: Query execution was interrupted (max_statement_time exceeded)", 1],
      ["mariadb", "\nDROP DATABASE", "ERROR 2013 (HY000) at line 2: Lost connection to server during query", 1],
      ["postgres", "NOLOGIN;", "ERROR:  canceling statement due to lock timeout", 5],
      ["postgres", "NOLOGIN;", "ERROR:  canceling statement due to statement timeout", 1],
      ["postgres", "\nDROP DATABASE", "ERROR:  canceling statement due to statement timeout", 1],
    ];
    for (const [engine, statement, error, tries] of cases) {
      const { ctx, calls, state } = context({ grants: [["u_abcdef012345", "toko\\_2"]], answer: (sql) => (sql.includes(statement) ? failed(error) : undefined) });
      state.databases.set("toko_2", { owner: "u_abcdef012345", tables: 1, open: true });
      state.users.add("u_abcdef012345");
      assert.throws(() => dropDatabase(ctx, connection({ engine })), DeployError);
      assert.equal(calls.filter(({ sql }) => sql.includes(statement)).length, tries, `${engine} ${error}`);
      assert.deepEqual([state.databases.size, state.users.size], [1, 1], "what is left can be dropped later");
    }
  });

  it("PostgreSQL: the sessions of the role end before it is locked out, again when one holds that up", async () => {
    let waits = 2;
    const server = context({ answer: (sql) => (sql.includes("NOLOGIN") && waits-- > 0 ? failed("ERROR:  canceling statement due to lock timeout") : undefined) });
    const made = await createDatabase(server.ctx, "postgres", "toko", 15);
    const from = server.calls.length;
    assert.equal(dropDatabase(server.ctx, made), true);
    const after = server.calls.slice(from).map(({ sql }) => sql);
    const out = after.filter((sql) => sql.includes("NOLOGIN"));
    assert.equal(out.length, 3);
    for (const sql of out) assert.match(sql, new RegExp(`pg_terminate_backend[^\n]*usename = '${made.user}'[^\n]*\nALTER ROLE "${made.user}" NOLOGIN;\nSELECT[^\n]*pg_terminate_backend`));
    assert.ok(after.findIndex((sql) => sql.includes("\nDROP DATABASE")) > after.lastIndexOf(out.at(-1) ?? ""));
    assert.match(after.join(""), /ALTER DATABASE "toko" IS_TEMPLATE false;[^]*\nDROP DATABASE IF EXISTS "toko" WITH \(FORCE\);/);
    // Stopping it halfway breaks the database, so only the wait for a lock is short.
    assert.match(after.find((sql) => sql.includes("\nDROP DATABASE")) ?? "", /SET lock_timeout='2s';\nSET statement_timeout='1800s';\nDROP DATABASE/);
  });

  it("PostgreSQL: a drop that was cut off can be repeated, also of a database that was never used", async () => {
    for (const onlyEmpty of [false, true]) {
      const server = context();
      const made = await createDatabase(server.ctx, "postgres", "toko", 15);
      /** @type {FakeDatabase} */ (server.state.databases.get("toko")).cut = true;
      assert.equal(dropDatabase(server.ctx, made, { onlyEmpty }), true);
      assert.deepEqual([server.state.databases.size, server.state.users.size], [0, 0]);
    }
  });

  it("PostgreSQL: nothing found at a port that is not that of the service any more is no proof that it is gone", async () => {
    const moved = context({ clusters: "16 arsip 5432 online\n16 main 5434 online\n" });
    for (const onlyEmpty of [false, true]) {
      assert.throws(() => dropDatabase(moved.ctx, connection({ port: 5432 }), { onlyEmpty }), (e) => e instanceof DeployError && /5432/.test(e.message) && /5434/.test(e.message));
    }
    assert.deepEqual(moved.changes(), []);
    assert.equal(dropDatabase(moved.ctx, connection({ port: 5434 })), true);
    // What is found there is dropped there: the other cluster is not asked.
    const there = context({ clusters: "16 arsip 5432 online\n16 main 5434 online\n" });
    there.state.databases.set("toko_2", { owner: "u_abcdef012345", tables: 1, open: true });
    there.state.users.add("u_abcdef012345");
    assert.equal(dropDatabase(there.ctx, connection({ port: 5432 })), true);
    assert.equal(there.state.databases.size, 0);
  });

  it("PostgreSQL: a role that something depends on is cleaned up where that is; what cannot go can never come in again", async () => {
    for (const helps of [true, false]) {
      let cleaned = false;
      const server = context({
        answer: (sql) => {
          if (sql.includes("pg_shdepend")) return ok("f|postgres\nf|toko_lain\nt|induk\nf|odd=name host=x\nf|a|b\n");
          if (sql.includes("DROP OWNED")) cleaned = helps;
          if (sql.includes("\nDROP ROLE") && !cleaned) return failed('ERROR:  role "u_x" cannot be dropped because some objects depend on it');
          return undefined;
        },
      });
      const made = await createDatabase(server.ctx, "postgres", "toko", 15);
      assert.equal(dropDatabase(server.ctx, made), true);
      const owned = server.calls.filter(({ sql }) => sql.includes(`\nDROP OWNED BY "${made.user}";`)).map(({ args }) => args.at(-1));
      // Not where it owns something: the tables it made in a database that stays would go.
      assert.deepEqual(owned, ["postgres", "toko_lain"]);
      assert.equal(server.changes().includes(`ALTER ROLE "${made.user}" NOLOGIN PASSWORD NULL;`), !helps);
      assert.equal(server.logs.length, helps ? 0 : 1);
    }
  });

  it("nothing is run for a connection that Shiplite cannot have made", () => {
    const bad = [
      { user: "postgres" }, { user: "root" }, { user: `u_abcdef01234'` }, { database: "mysql" }, { database: 'a"b' }, { database: "" },
      { host: "db.example.com" }, { port: /** @type {any} */ ("5432 -c x") }, { engine: /** @type {any} */ ("oracle") },
    ];
    for (const over of bad) {
      const { ctx, calls } = context();
      const it = connection(over);
      for (const act of [() => dropDatabase(ctx, it), () => setPassword(ctx, it, NEW_PASSWORD), () => setConnectionLimit(ctx, it, 5), () => isEmpty(ctx, it)]) {
        assert.throws(act, /bukan database yang dibuat Shiplite/, JSON.stringify(over));
      }
      assert.equal(databaseStats(ctx, [it]).size, 0);
      assert.deepEqual(calls, []);
    }
  });
});

describe("databaseStats and isEmpty", () => {
  const pg = [connection(), connection({ database: "arsip", user: "u_bbbbbbbbbbbb" })];
  const maria = connection({ engine: "mariadb", port: 3306, user: "u_cccccccccccc" });

  it("asks each server once; a server that does not answer leaves its databases out", () => {
    const both = context({ answer: (_sql, cmd) => (cmd === "mariadb" ? ok("u_cccccccccccc\t16384\t2\t0\n") : ok("u_abcdef012345|7500000|0|0\nu_bbbbbbbbbbbb|8000000|3|0\n")) });
    assert.deepEqual([...databaseStats(both.ctx, [...pg, maria])], [
      ["u_abcdef012345", { bytes: 7500000, connections: 0 }],
      ["u_bbbbbbbbbbbb", { bytes: 8000000, connections: 3 }],
      ["u_cccccccccccc", { bytes: 16384, connections: 2 }],
    ]);
    assert.equal(both.calls.length, 2);
    const down = context({ answer: (_sql, cmd) => (cmd === "mariadb" ? failed("ERROR 2002") : ok("u_abcdef012345|1|0|0\n")) });
    assert.deepEqual([...databaseStats(down.ctx, [...pg, maria]).keys()], ["u_abcdef012345"]);
    const none = context();
    assert.equal(databaseStats(none.ctx, []).size, 0);
    assert.deepEqual(none.calls, []);
  });

  it("one size that fails does not hide the others, and a table that could not be read makes the size unknown", () => {
    const { ctx, calls } = context({ answer: (_sql, cmd) => (cmd === "mariadb" ? ok("u_cccccccccccc\t16384\t2\t1\nu_dddddddddddd\t5\t0\t0\n") : ok("u_bbbbbbbbbbbb|8000000|3|0\n")) });
    const stats = databaseStats(ctx, [...pg, maria, { ...maria, database: "lain", user: "u_dddddddddddd" }]);
    assert.deepEqual([...stats.keys()], ["u_bbbbbbbbbbbb", "u_dddddddddddd"]);
    // The clients go on after an error.
    assert.ok(calls.find(({ cmd }) => cmd === "runuser")?.sql.startsWith("\\set ON_ERROR_STOP off\n"));
    assert.ok(calls.find(({ cmd }) => cmd === "mariadb")?.args.includes("--force"));
  });

  it("sizes are only asked for what belongs to the user of the connection", () => {
    const { ctx, calls } = context();
    databaseStats(ctx, [...pg, maria]);
    assert.match(calls.find(({ cmd }) => cmd === "runuser")?.sql ?? "", /datname = 'toko_2' AND pg_get_userbyid\(datdba\) = 'u_abcdef012345';/);
    assert.match(calls.find(({ cmd }) => cmd === "mariadb")?.sql ?? "", /mysql\.db WHERE User = 'u_cccccccccccc' AND [^;]* = 'toko_2'/);
  });

  it("isEmpty looks inside that database, and a server that does not answer is not empty", async () => {
    for (const engine of /** @type {const} */ (["postgres", "mariadb"])) {
      const { ctx, calls, state } = context();
      const made = await createDatabase(ctx, engine, "toko", 15);
      assert.equal(isEmpty(ctx, made), true);
      if (engine === "postgres") assert.deepEqual(calls.at(-1)?.args.slice(-2), ["-d", "toko"]);
      /** @type {FakeDatabase} */ (state.databases.get("toko")).tables = 3;
      assert.equal(isEmpty(ctx, made), false);
      assert.throws(() => isEmpty(context({ answer: () => failed("ERROR 2002") }).ctx, connection({ engine })), DeployError);
      assert.throws(() => isEmpty(context({ answer: () => ok("") }).ctx, connection({ engine })), DeployError);
      // Not told about a database of another user, empty or not.
      assert.throws(() => isEmpty(ctx, { ...made, user: "u_zzzzzzzzzzzz" }), /bukan milik/);
    }
  });
});

describe("withLargerPackets", () => {
  const MB = 1024 ** 2;
  /** MariaDB with its limit; `installed` = by Shiplite. */
  function maria({ installed = true, busy = false } = {}) {
    const server = { packet: 16 * MB, sets: /** @type {number[]} */ ([]) };
    const made = context({
      answer: (sql) => {
        if (sql.includes("SELECT @@GLOBAL.max_allowed_packet")) return ok(`${server.packet}\n`);
        const [, value] = /SET GLOBAL max_allowed_packet=(\d+);/.exec(sql) ?? [];
        if (value === undefined) return undefined;
        if (busy && server.sets.length > 0) return failed("ERROR 2002 (HY000): Can't connect to local server");
        server.packet = Number(value);
        server.sets.push(server.packet);
        return ok();
      },
    });
    const { run } = made.ctx.sys;
    made.ctx.sys.run = (cmd, args, opts) => (cmd === "dpkg-query" && args.at(-1)?.startsWith("mariadb") ? ok("mariadb-server installed 1:10.11.14-0ubuntu1\n") : run(cmd, args, opts));
    if (installed) {
      const file = path.join(env.root, "etc/mysql/mariadb.conf.d/90-shiplite.cnf");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "# shiplite: installation complete\n");
    }
    return { ...made, server };
  }

  it("raises the limit to what is needed for as long as the work takes, also when that fails", async () => {
    const { ctx, server } = maria();
    assert.equal(await withLargerPackets(ctx, 40 * MB + 5, async () => server.packet), 42 * MB);
    assert.equal(server.packet, 16 * MB);
    await assert.rejects(withLargerPackets(ctx, 20 * MB, async () => Promise.reject(new Error("gagal"))), /^Error: gagal$/);
    assert.deepEqual(server.sets, [42 * MB, 16 * MB, 21 * MB, 16 * MB]);
  });

  it("changes nothing when it is enough, or when somebody else installed the service", async () => {
    for (const [installed, need] of /** @type {const} */ ([[true, 15 * MB], [false, 40 * MB]])) {
      const { ctx, server } = maria({ installed });
      if (!installed) fs.rmSync(path.join(env.root, "etc/mysql"), { recursive: true, force: true });
      assert.equal(await withLargerPackets(ctx, need, async () => "selesai"), "selesai");
      assert.deepEqual(server.sets, []);
    }
  });

  it("refuses more than the server can bear, before the work", async () => {
    const { ctx, server } = maria();
    await assert.rejects(withLargerPackets(ctx, 300 * MB, async () => assert.fail("no work")), /baris sebesar 300 MB.*paling besar 256 MB/);
    assert.deepEqual(server.sets, []);
  });

  it("a server that is gone afterwards does not hide how the work ended", async () => {
    const { ctx, logs } = maria({ busy: true });
    assert.equal(await withLargerPackets(ctx, 40 * MB, async () => "selesai"), "selesai");
    assert.match(logs.join("\n"), /max_allowed_packet.*belum dapat dikembalikan ke 16 MB.*Dicoba lagi/);
  });

  const note = () => path.join(env.root, "run/shiplite/max-allowed-packet.json");

  it("what a killed process left raised is put back by the next one, and the note goes", async () => {
    const { ctx, server } = maria();
    let inside = "";
    await withLargerPackets(ctx, 40 * MB, async () => void (inside = fs.readFileSync(note(), "utf8")));
    assert.equal(fs.existsSync(note()), false);
    const killed = () => {
      server.packet = 41 * MB;
      fs.writeFileSync(note(), inside.replace(/"pid":\d+/, '"pid":999999999'));
    };
    killed();
    restorePackets(ctx);
    assert.deepEqual([server.packet, fs.existsSync(note())], [16 * MB, false]);
    // The next load knows the value from before the killed one.
    killed();
    assert.equal(await withLargerPackets(ctx, 50 * MB, async () => server.packet), 51 * MB);
    assert.deepEqual([server.packet, fs.existsSync(note())], [16 * MB, false]);
    // Changed by somebody, or by a restart of the service: then it is theirs.
    killed();
    server.packet = 64 * MB;
    restorePackets(ctx);
    assert.deepEqual([server.packet, fs.existsSync(note())], [64 * MB, false]);
  });

  it("stays raised while another load still runs", async () => {
    const { ctx, server } = maria();
    await withLargerPackets(ctx, 40 * MB, async () => {
      await withLargerPackets(ctx, 20 * MB, async () => {});
      await withLargerPackets(ctx, 60 * MB, async () => {});
      restorePackets(ctx);
      assert.equal(server.packet, 61 * MB);
    });
    assert.equal(server.packet, 16 * MB);
  });

  it("without a note nothing is asked", () => {
    const { ctx, calls } = maria();
    restorePackets(ctx);
    assert.deepEqual(calls, []);
  });
});
