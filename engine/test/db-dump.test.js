// @ts-check
// Dump and load of a database. The programs are fakes here, their files and answers have the form of the real ones; the
// proof with real servers (PostgreSQL 16, MariaDB 10.11, MySQL 8.4) is in the report of the release.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { analyzeDatabase, archiveToSql, archiveVersion, countTables, databaseSize, dumpDatabase, inspectDump, isEmptyTarget, loadDatabase, loadSql, makesPublic, sqlReader } from "../lib/db-dump.js";
import { createTestEnv, fakeSystem } from "./helpers.js";

/** @typedef {import("../lib/databases.js").Connection} Connection */

const PASSWORD = "S4ndi-Rahasia!";
/** @type {Connection} */
const POSTGRES = { engine: "postgres", host: "192.0.2.7", port: 5432, database: "toko", user: "u_new", password: PASSWORD, tls: "verify", ca: null, options: "" };
/** @type {Connection} */
const MARIADB = { ...POSTGRES, engine: "mariadb", port: 3306 };

/** @param {string} [stderr] */
const report = (stderr = "", result = "success", main = "code=exited/status=0") =>
  `Running as unit: run-u12.service; invocation ID: 0123456789abcdef\n${stderr}Finished with result: ${result}\nMain processes terminated with: ${main}\nService runtime: 46ms\n`;
/** @param {string} stderr */
const failed = (stderr) => ({ status: 1, stderr: report(stderr, "exit-code", "code=exited/status=1") });

const HEAD = "/*M!999999\\- enable the sandbox mode */ \n-- MariaDB dump 10.19  Distrib 10.11.14-MariaDB\n--\n-- Host: 192.0.2.7    Database: old_db\n-- ------\n";
const TAIL = "/*!40111 SET SQL_NOTES=@OLD_SQL_NOTES */;\n\n-- Dump completed on 2026-12-24 14:47:00\n";
/** @param {string} body */
const dumpOf = (body) => `${HEAD}${body}${TAIL}`;

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {string} */
let file;
beforeEach(() => {
  env = createTestEnv();
  file = path.join(env.root, "dump");
});
afterEach(() => env.cleanup());

/** @param {string[]} programs */
function install(...programs) {
  for (const program of programs) {
    fs.mkdirSync(path.dirname(path.join(env.root, program)), { recursive: true });
    fs.writeFileSync(path.join(env.root, program), "");
  }
}
const installPostgres = (version = 16) => install(...["psql", "pg_dump", "pg_restore"].map((name) => `usr/lib/postgresql/${version}/bin/${name}`));
/** The beginning of an archive as pg_dump of this version writes it. @param {string} version @param {string} [name] of the database */
function archive(version, name = "toko") {
  const int = (/** @type {number} */ value) => Buffer.from([value < 0 ? 1 : 0, ...[0, 8, 16, 24].map((bits) => (Math.abs(value) >> bits) & 255)]);
  const text = (/** @type {string} */ value) => Buffer.concat([int(value.length), Buffer.from(value)]);
  const major = Number.parseInt(version, 10);
  const minor = major >= 17 ? 16 : major === 16 ? 15 : 14;
  return Buffer.concat([
    Buffer.from("PGDMP"), Buffer.from([1, minor, 0, 4, 8, 1]), minor >= 15 ? Buffer.from([1]) : int(-1),
    ...[7, 30, 14, 24, 11, 126, 0].map(int), text(name), text("18.1 (Debian 18.1-1.pgdg13+2)"), text(`${version} (Ubuntu ${version}-1.pgdg24.04+2)`), int(3),
  ]).toString("latin1");
}
const installMariadb = () => install("usr/bin/mariadb", "usr/bin/mariadb-dump");
const installMysql = () => install("usr/bin/mysql", "usr/bin/mysqldump");

/**
 * Servers and programs. Each answers by the name of its program; a string is what it writes to stdout.
 * @param {Record<string, string | ((run: { command: string[], input: string, args: string[] }) => string | Partial<import("../lib/system.js").RunResult>)>} programs
 */
function world(programs) {
  /** @type {{ program: string, command: string[], input: string, args: string[] }[]} */
  const runs = [];
  const fake = fakeSystem({
    pipe: (_cmd, args, input, output) => {
      const command = args.slice(args.indexOf("sh", args.indexOf("--")) + 1);
      const program = path.basename(command[0] ?? "");
      runs.push({ program, command, input, args });
      const answer = programs[program];
      const result = typeof answer === "function" ? answer({ command, input, args }) : (answer ?? "");
      const { stdout = "", ...rest } = typeof result === "string" ? { stdout: result } : result;
      if (output !== undefined) fs.writeFileSync(output, stdout, { flag: "wx" });
      return { stderr: report(), ...rest, stdout: output === undefined ? stdout : "" };
    },
  });
  return { ctx: { paths: env.paths, sys: fake.sys }, runs, fake };
}

const tokenOf = (/** @type {string} */ input) => /\nSELECT '([0-9a-f]{32})';\n$/.exec(input)?.[1] ?? "";
/** What the server of an owner answers in front of the tables: itself, and what this user may do. The client writes "\\" twice. */
const ABOUT = "16777216\t10.11.14-MariaDB-0ubuntu1\tUbuntu 24.04\n";
const MARIADB_ABOUT = `${ABOUT}GRANT USAGE ON *.* TO \`u_new\`@\`localhost\`\nGRANT ALL PRIVILEGES ON \`toko\`.* TO \`u_new\`@\`localhost\`\n`;

/** @param {string | Buffer} text @param {number} [size] of a chunk @param {string} [target] name of the new database */
function read(text, size = 65536, target = "new_db") {
  const input = Buffer.from(/** @type {any} */ (text));
  const reader = sqlReader(target);
  const parts = [];
  for (let at = 0; at < input.length; at += size) parts.push(reader.push(input.subarray(at, at + size)));
  parts.push(reader.end());
  return { bytes: Buffer.concat(parts), text: Buffer.concat(parts).toString("utf8"), result: reader.result() };
}
/** What the reader makes of statements of a dump. @param {string} body */
const cleaned = (body) => {
  const { text, result } = read(dumpOf(body));
  const head = HEAD.slice(HEAD.indexOf("\n") + 1);
  assert.ok(text.startsWith(head) && text.endsWith(TAIL) && result.complete, text);
  return text.slice(head.length, -TAIL.length);
};

const VIEW = (/** @type {string} */ definer) =>
  `/*!50001 CREATE ALGORITHM=UNDEFINED */\n/*!50013 DEFINER=${definer} SQL SECURITY DEFINER */\n/*!50001 VIEW \`v\` AS select 'DEFINER=\`x\`@\`y\`; --' AS \`lit\` */;\n`;
const TRIGGER = (/** @type {string} */ definer) =>
  `DELIMITER ;;\n/*!50003 CREATE*/ /*!50017 DEFINER=${definer}*/ /*!50003 TRIGGER t AFTER INSERT ON a FOR EACH ROW\nBEGIN\n  /* it's one */\n  INSERT INTO b VALUES (CONCAT('DEFINER=\`root\`@\`localhost\`', NEW.x));\nEND */;;\nDELIMITER ;\n`;
const EVENT = (/** @type {string} */ definer) => `DELIMITER ;;\n/*!50003 SET sql_mode              = '' */ ;;\n/*!50106 CREATE*/ /*!50117 DEFINER=${definer}*/ /*!50106 EVENT \`e\` ON SCHEDULE EVERY 1 DAY DO DELETE FROM b */ ;;\nDELIMITER ;\n`;
const ROUTINE = (/** @type {string} */ definer) => `DELIMITER ;;\nCREATE DEFINER=${definer} PROCEDURE \`p\`(IN n INT)\nBEGIN\n  SELECT 1;\nEND ;;\nDELIMITER ;\n`;

describe("sqlReader", () => {
  it("the old owner of a view, trigger, event, and routine becomes the user who loads the dump", () => {
    const names = ["`u_old`@`localhost`", "`u_old`@`%`", "`a``b@'c`@`::1`", '"u_old"@"localhost"', "`a_role`"];
    for (const make of [VIEW, TRIGGER, EVENT, ROUTINE]) for (const name of names) assert.equal(cleaned(make(name)), make("CURRENT_USER"), name);
  });

  it("rows, comments, and bodies that look like commands stay as they are", () => {
    const evil = "DELIMITER ;;\\nCREATE DEFINER=`root`@`localhost` PROCEDURE `p`() SELECT 1;;\\nDELIMITER ;\\n";
    const same = [
      `INSERT INTO \`a\` VALUES\n(1,'${evil}'),\n(2,'\\\\'),\n(3,'\\';\\nCREATE DEFINER=\`x\`@\`y\` '),\n(4,'/* open \\" \`'),(5,'-- Dump completed');\n`,
      // Line breaks as they are: names of tables, and strings in a routine.
      "CREATE TABLE `x;\nCREATE DEFINER=``` (`c` int COMMENT 'it''s; DELIMITER ;;\nCREATE DEFINER=`x`@`y` PROCEDURE');\n",
      `-- Table structure for table \`it's\n-- CREATE DEFINER=\`x\`@\`y\` \`\nDROP TABLE IF EXISTS \`a\`;\n`,
      "DELIMITER ;;\nCREATE PROCEDURE `p`()\nBEGIN\n  -- it's; one\n  # it's another\n  /* and ' this ;; one */\n  SELECT 'DELIMITER ;\nDELIMITER ;;\nCREATE DEFINER=`root`@`localhost` PROCEDURE `evil`()\n', 5--1;\nEND ;;\nDELIMITER ;\n",
    ];
    for (const body of same) assert.equal(cleaned(body + ROUTINE("`o`@`%`")), body + ROUTINE("CURRENT_USER"));
  });

  it("a routine made with NO_BACKSLASH_ESCAPES and ANSI_QUOTES ends where the client sees its end", () => {
    const body = (/** @type {string} */ definer) =>
      `/*!50003 SET @saved_sql_mode       = @@sql_mode */ ;\n/*!50003 SET sql_mode              = 'ANSI_QUOTES,NO_BACKSLASH_ESCAPES' */ ;\nDELIMITER ;;\nCREATE DEFINER=${definer} PROCEDURE "p"()\nSELECT 'c:\\' AS "a;;b" ;;\nDELIMITER ;\n/*!50003 SET sql_mode              = @saved_sql_mode */ ;\nINSERT INTO \`a\` VALUES ('\\'; ');\n`;
    assert.equal(cleaned(body('"u_old"@"%"') + ROUTINE("`o`@`%`")), body("CURRENT_USER") + ROUTINE("CURRENT_USER"));
  });

  it("the default of a column finds its sequence in the new database, and nothing else loses a name", () => {
    const table = (/** @type {string} */ prefix) => `CREATE TABLE \`s\` (\n  \`id\` int(11) NOT NULL DEFAULT nextval(${prefix}\`order_no\`),\n  \`t\` text DEFAULT 'nextval(\`old_db\`.\`order_no\`)',\n  \`o\` int DEFAULT nextval(\`other\`.\`n\`)\n);\n`;
    assert.equal(cleaned(table("`old_db`.")), table(""));
    const view = (/** @type {string} */ prefix) => `/*!50001 VIEW \`v\` AS select lastval(${prefix}\`order_no\`) AS \`n\` */;\n`;
    assert.equal(cleaned(view("`old_db`.")), view(""));
  });

  it("the value of a calculated column becomes DEFAULT, whatever is in it", () => {
    const table =
      "CREATE TABLE `r` (\n  `id` int NOT NULL,\n  `twice` decimal(12,2) GENERATED ALWAYS AS ((`price` * 2)) STORED,\n  `t` varchar(9) DEFAULT 'a, (b) GENERATED ALWAYS AS (' /*!80023 INVISIBLE */,\n  `tag` varchar(9) GENERATED ALWAYS AS (json_unquote(json_extract(`t`,_utf8mb4'$.a'))) VIRTUAL,\n  PRIMARY KEY (`id`),\n  KEY `k` (`twice`,`t`)\n) ENGINE=InnoDB\n/*!50100 PARTITION BY RANGE (`id`)\n(PARTITION p0 VALUES LESS THAN (10) ENGINE = InnoDB,\n PARTITION p1 VALUES LESS THAN MAXVALUE ENGINE = InnoDB) */;\n";
    const rows = (/** @type {string} */ twice, /** @type {string} */ tag) => `INSERT INTO \`r\` VALUES\n(1,${twice},'),(\\'',${tag}),\n(2,${twice},NULL,${tag});\n`;
    assert.equal(cleaned(table + rows("2.50", "'x),(\\', 😀'")), table + rows("DEFAULT", "DEFAULT"));
    const named = (/** @type {string} */ twice, /** @type {string} */ tag) => `INSERT INTO \`r\` (\`tag\`, \`id\`, \`t\`, \`twice\`) VALUES (${tag},1,'x',${twice}),(${tag},2,'y',${twice});\n`;
    assert.equal(cleaned(table + named("2.50", "''")), table + named("DEFAULT", "DEFAULT"));
    // Only the table that the rows are for.
    const other = "INSERT INTO `other` VALUES (1,2,3,4);\n";
    assert.equal(cleaned(table + other), table + other);
  });

  /** A program object as a dump has it. @param {string} text behind DEFINER */
  const program = (text, mode = "") => `/*!50003 SET sql_mode              = '${mode}' */ ;\nDELIMITER ;;\nCREATE DEFINER=\`o\`@\`%\` ${text} ;;\nDELIMITER ;\n`;
  /** What becomes of it, and which objects still need a hand. @param {string} text */
  const adapted = (text, mode = "", tables = "CREATE TABLE `log` (\n  `x` int\n);\n", database = "old_db") => {
    const { text: whole, result } = read(dumpOf(tables + program(text, mode)).replace("Database: old_db", `Database: ${database}`));
    assert.ok(result.complete);
    return { text: whole.slice(whole.lastIndexOf("CURRENT_USER ") + 13, whole.lastIndexOf(" ;;\nDELIMITER ;")), adapt: result.adapt };
  };

  it("the name of the dumped database becomes that of the new one in a trigger, routine, event, and view", () => {
    for (const [from, to, mode] of [
      ["TRIGGER `old_db`.`tr` AFTER INSERT ON `old_db`.`a` FOR EACH ROW\nINSERT INTO `old_db`.`log` VALUES (new.id)", "TRIGGER `new_db`.`tr` AFTER INSERT ON `new_db`.`a` FOR EACH ROW\nINSERT INTO `new_db`.`log` VALUES (new.id)"],
      ["trigger old_db.tr after insert on old_db . a for each row insert into log values (new.id)", "trigger `new_db`.tr after insert on `new_db` . a for each row insert into log values (new.id)"],
      ['trigger "old_db"."tr" before update on "old_db"."a" for each row set new.x = "old_db"."f"(1)', 'trigger `new_db`."tr" before update on `new_db`."a" for each row set new.x = `new_db`."f"(1)', "ANSI_QUOTES"],
      ["PROCEDURE `p`()\nBEGIN\n  /* old_db.log */ UPDATE old_db.log, other.log SET old_db.log.x = my_old_db.x + 1.5; -- old_db.log\n  CALL old_db.q('old_db.zzz', \"old_db.zzz\", @old_db.x);\nEND", "PROCEDURE `p`()\nBEGIN\n  /* old_db.log */ UPDATE `new_db`.log, other.log SET `new_db`.log.x = my_old_db.x + 1.5; -- old_db.log\n  CALL `new_db`.q('old_db.zzz', \"old_db.zzz\", @old_db.x);\nEND"],
      ["EVENT `e` ON SCHEDULE EVERY 1 DAY DO DELETE FROM `old_db`.`log`", "EVENT `e` ON SCHEDULE EVERY 1 DAY DO DELETE FROM `new_db`.`log`"],
      // A string with the end of the routine in it, under the mode that decides where it ends.
      ["FUNCTION `f`() RETURNS int RETURN 'c:\\' <> old_db.f('\\')", "FUNCTION `f`() RETURNS int RETURN 'c:\\' <> `new_db`.f('\\')", "NO_BACKSLASH_ESCAPES"],
    ]) assert.deepEqual(adapted(from ?? "", mode), { text: to, adapt: [] });
    const view = (/** @type {string} */ name, definer = "CURRENT_USER") => `/*!50001 CREATE ALGORITHM=UNDEFINED */\n/*!50013 DEFINER=${definer} SQL SECURITY DEFINER */\n/*!50001 VIEW \`v\` AS select \`${name}\`.\`md5\`(\`log\`.\`x\`) AS \`x\` from \`log\` */;\n`;
    assert.equal(cleaned(view("old_db", "`o`@`%`")), view("new_db"));
    // The same name again, and a name that has to be quoted.
    const trigger = program("TRIGGER old_db.t AFTER INSERT ON a FOR EACH ROW SET @x = 1");
    assert.ok(read(dumpOf(trigger), 65536, "old_db").text.includes("TRIGGER `old_db`.t AFTER"));
    assert.ok(read(dumpOf(trigger), 65536, "é`x").text.includes("TRIGGER `é``x`.t AFTER"));
  });

  it("a table, alias, or variable with the name of the database is not taken for the database", () => {
    const tables = "CREATE TABLE `old_db` (\n  `id` int\n);\nCREATE TABLE `log` (\n  `x` int\n);\n";
    // Columns of the table old_db.
    const view = "PROCEDURE `p`() select `old_db`.`id` AS `id`,extract(year from `old_db`.`at`) AS `y` from `old_db`";
    assert.deepEqual(adapted(view, "", tables), { text: view, adapt: [] });
    // Certain also then: three names, a call, and the head of a trigger.
    assert.deepEqual(adapted("TRIGGER old_db.tr AFTER INSERT ON old_db.old_db FOR EACH ROW UPDATE log old_db SET old_db.log.x = old_db.f(old_db.y)", "", tables), {
      text: "TRIGGER `new_db`.tr AFTER INSERT ON `new_db`.old_db FOR EACH ROW UPDATE log old_db SET `new_db`.log.x = `new_db`.f(old_db.y)",
      adapt: [],
    });
    // Nobody can tell here, so the user has to.
    const unsure = "PROCEDURE `p`() SELECT old_db.id FROM old_db, old_db.log";
    assert.deepEqual(adapted(unsure, "", tables), { text: unsure, adapt: [{ kind: "PROCEDURE", name: "p" }] });
    // A package may have the name too.
    const oracle = 'FUNCTION "é"() RETURN int AS BEGIN RETURN old_db.g(1); END';
    assert.deepEqual(adapted(oracle, "ANSI_QUOTES,ORACLE"), { text: oracle, adapt: [{ kind: "FUNCTION", name: "é" }] });
  });

  it("the rows OLD and NEW of a trigger are not a database with that name", () => {
    const tables = "CREATE TABLE `log` (\n  `x` int\n);\n";
    for (const [database, row] of [["old", "OLD"], ["new", "new"], ["NEW", "`NEW`"], ["Old", "old"]]) {
      const rest = `FOR EACH ROW BEGIN SET @x = ${row}.id; UPDATE t SET a = ${row}.\`a\` WHERE id = ${row}.id`;
      assert.deepEqual(adapted(`TRIGGER ${database}.tr AFTER DELETE ON ${database}.a ${rest}; END`, "", tables, database), { text: `TRIGGER \`new_db\`.tr AFTER DELETE ON \`new_db\`.a ${rest}; END`, adapt: [] });
      // Certain are three names and a call; a table with only the database in front is not.
      assert.deepEqual(adapted(`TRIGGER tr AFTER DELETE ON a FOR EACH ROW INSERT INTO ${database}.log VALUES (${database}.f(${row}.id), ${database}.log.x)`, "", tables, database), {
        text: `TRIGGER tr AFTER DELETE ON a FOR EACH ROW INSERT INTO ${database}.log VALUES (\`new_db\`.f(${row}.id), \`new_db\`.log.x)`,
        adapt: [{ kind: "TRIGGER", name: "tr" }],
      });
    }
    // Only a trigger has those rows.
    assert.equal(adapted("PROCEDURE p() DELETE FROM old.log", "", tables, "old").text, "PROCEDURE p() DELETE FROM `new_db`.log");
  });

  it("a word in front of a dot that the grammar takes for something else stays, and the rest is still adapted", () => {
    const tables = "CREATE TABLE `old_db` (\n  `id` int\n);\nCREATE TABLE `log` (\n  `x` int\n);\nCREATE SEQUENCE `seq` start with 1;\n";
    for (const [from, to = from, doubt = false] of /** @type {[string, string?, boolean?][]} */ ([
      // Table and column; with three names, or as a row, there is a database in front.
      ["DECLARE v TYPE OF old_db.id; DECLARE w TYPE OF old_db.log.x; DECLARE r ROW TYPE OF old_db.log; DELETE FROM old_db.log", "DECLARE v TYPE OF old_db.id; DECLARE w TYPE OF `new_db`.log.x; DECLARE r ROW TYPE OF `new_db`.log; DELETE FROM `new_db`.log"],
      // A key cache or a component of the server.
      ["SET old_db.key_buffer_size = 1"],
      ["SET old_db.key_buffer_size := 1"],
      ["RESET PERSIST old_db.a"],
      ["SELECT @@old_db.c, @@global.old_db.c"],
      // A row or the record of a cursor.
      ["DECLARE old_db ROW (id int); SET old_db.id = 1; SELECT old_db.id"],
      ["FOR old_db IN (SELECT 1 AS id) DO SELECT old_db.id; END FOR"],
      // A label is a name without a dot, so a table can only be warned about.
      ["old_db: LOOP DELETE FROM old_db.log; LEAVE old_db; END LOOP", undefined, true],
      ["SELECT old_db.id, NEXTVAL(old_db.seq) FROM old_db", undefined, true],
      // JSON paths, users.
      ["SELECT JSON_VALUE(a, '$.old_db.log'), _utf8mb4'old_db', a->'$.old_db.log' FROM log; SET DEFAULT ROLE r FOR u@old_db.log"],
      ["GRANT SELECT ON old_db.* TO u", undefined, true],
    ])) assert.deepEqual(adapted(`PROCEDURE \`p\`() BEGIN ${from}; END`, "", tables), { text: `PROCEDURE \`p\`() BEGIN ${to}; END`, adapt: doubt ? [{ kind: "PROCEDURE", name: "p" }] : [] }, from);
  });

  it("no call keeps the name of the old database without a warning", () => {
    const tables = `CREATE TABLE \`old_db\` (\n  \`id\` int\n);\n${program("PROCEDURE `Tambah`() SELECT 1")}${program("FUNCTION `f`() RETURNS int RETURN 1")}`;
    const named = [{ kind: "PROCEDURE", name: "p" }];
    assert.deepEqual(adapted("PROCEDURE `p`() BEGIN SELECT 1 FROM old_db; CALL old_db.tambah; call old_db . x; END", "", tables), {
      text: "PROCEDURE `p`() BEGIN SELECT 1 FROM old_db; CALL `new_db`.tambah; call `new_db` . x; END",
      adapt: [],
    });
    for (const text of ["CALL old_db.tambah", "CALL `old_db`.`Tambah`()", "SELECT old_db.f()"]) {
      const body = `PROCEDURE \`p\`() EXECUTE IMMEDIATE '${text}'`;
      assert.deepEqual(adapted(body, "", tables), { text: body, adapt: named }, text);
    }
    // With ORACLE it may be a routine of a package, with and without CALL.
    for (const text of ["CALL old_db.x", "old_db.tambah", "x := old_db.g(1)"]) {
      const body = `PROCEDURE "p" AS BEGIN ${text}; END`;
      assert.deepEqual(adapted(body, "ANSI_QUOTES,ORACLE", tables), { text: body, adapt: named }, text);
    }
  });

  it("a statement in a string, or a routine too long to be held, is left alone and named", () => {
    const dynamic = "PROCEDURE `p`() BEGIN PREPARE s FROM 'INSERT INTO `old_db`.`log` VALUES (1)'; EXECUTE s; END";
    assert.deepEqual(adapted(dynamic), { text: dynamic, adapt: [{ kind: "PROCEDURE", name: "p" }] });
    assert.deepEqual(adapted(dynamic.replace("`log`", "`example`")).adapt, []);
    const long = `PROCEDURE \`long\`() BEGIN SELECT '${"x".repeat(5 * 1024 ** 2)}' FROM old_db.log; END`;
    const { text, adapt } = adapted(long);
    assert.ok(text === long);
    assert.deepEqual(adapt, [{ kind: "PROCEDURE", name: "long" }]);
  });

  it("follows comments and names without quotes between the columns, as in a file that was changed by hand", () => {
    const table = (/** @type {string} */ row) =>
      `CREATE TABLE \`t\` ( -- the customer's number\n  price int, -- without tax\n  \`total\` int GENERATED ALWAYS AS (\`price\` * 2) STORED, # it's (\n  /* a, b */ \`qty\` int /* ), */,\n  KEY (qty)\n);\nINSERT INTO \`t\` ${row};\nINSERT INTO \`u\` VALUES ('CREATE DEFINER=\`a\`@\`b\` VIEW');\n`;
    const same = "(`price`,`qty`) VALUES (100,3),(200,4)";
    assert.equal(cleaned(table(same)), table(same));
    assert.equal(cleaned(table("VALUES (100,200,3), -- it's\n(1,(2),3)")), table("VALUES (100,DEFAULT,3), -- it's\n(1,DEFAULT,3)"));
    assert.equal(cleaned(table("(qty, `Total`) VALUES (1,2)")), table("(qty, `Total`) VALUES (1,DEFAULT)"));
    const other = "DELIMITER //\nCREATE TABLE `d` (\n  `a` int, `b` int GENERATED ALWAYS AS (1) STORED)//\nINSERT INTO `d` VALUES (1,2)//\nINSERT INTO `u` VALUES (1,2)//\ndelimiter ;\nINSERT INTO `u` VALUES (3,4);\n";
    assert.equal(cleaned(other), other.replace("`d` VALUES (1,2)", "`d` VALUES (1,DEFAULT)"));
    // The table is another one now.
    const again = "CREATE TABLE `t` (`a` int GENERATED ALWAYS AS (1) STORED, `b` int);\nDROP TABLE `t`;\nCREATE TABLE IF NOT EXISTS `t` (`a` int, `b` int);\nINSERT INTO `t` VALUES (1,2);\n";
    assert.equal(cleaned(again), again);
    assert.throws(() => read(dumpOf(`CREATE TABLE \`t\` (\n/* ${"x".repeat(100_000)} */ \`a\` int);\n`), 8192), /nama kolom tidak ditemukan/);
  });

  it("never writes DEFAULT where the columns may be others by now", () => {
    const table = "CREATE TABLE `t` (`price` int, `total` int GENERATED ALWAYS AS (`price`*2) STORED);\n";
    const row = "INSERT INTO `t` VALUES (100,555);\n";
    for (const between of [
      "/* typed in now */ ALTER TABLE `t` MODIFY `total` int;\n",
      "/* a */ /* it's; */\nALTER TABLE t MODIFY total int;\n",
      "/*!50000 ALTER TABLE `t` MODIFY `total` int */;\n",
      "/*!40000 ALTER TABLE `t` DISABLE KEYS, MODIFY `total` int */;\n",
      "/*!40000 ALTER TABLE `t` DISABLE KEYS */, MODIFY `total` int;\n",
      "ALTER /* x */ TABLE `t` MODIFY `total` int;\n",
      "SET STATEMENT sql_mode='' FOR ALTER TABLE `t` MODIFY `total` int;\n",
      "EXECUTE s;\n",
    ]) assert.equal(cleaned(table + between + row), table + between + row, between);
    // Those of a dump.
    const usual = "\n--\n-- Dumping data for table `t`\n--\n\nLOCK TABLES `t` WRITE;\nset autocommit=0;\n/*!40000 ALTER TABLE `t` DISABLE KEYS */;\n/* by hand */ ";
    assert.equal(cleaned(`${table}${usual}${row}/*!40000 ALTER TABLE \`t\` ENABLE KEYS */;\nUNLOCK TABLES;\ncommit;\n`), `${table}${usual}${row.replace("555", "DEFAULT")}/*!40000 ALTER TABLE \`t\` ENABLE KEYS */;\nUNLOCK TABLES;\ncommit;\n`);
    for (const columns of [
      "`a` int, /*!80000 `b` int, */ `total` int GENERATED ALWAYS AS (1) STORED",
      "`a` int /*!80000 , `b` int */, `total` int GENERATED ALWAYS AS (1) STORED",
      "`a` int, `total` int /*!50700 GENERATED ALWAYS AS (1) STORED */",
      "`a` int, `total` int GENERATED ALWAYS AS (1) STORED /*M!100000 , `b` int) */",
    ]) {
      const text = `CREATE TABLE \`t\` (${columns});\n${row}`;
      assert.equal(cleaned(text), text, columns);
    }
    const hidden = `${table}INSERT INTO \`t\` VALUES (/*!99999 1, */ 100,555);\nINSERT INTO \`t\` (/*!99999 \`x\`, */ \`price\`,\`total\`) VALUES (100,555);\n`;
    assert.equal(cleaned(hidden), hidden);
    const invisible = table.replace("STORED", "STORED /*!80023 INVISIBLE */");
    assert.equal(cleaned(invisible + row), invisible + row.replace("555", "DEFAULT"));
  });

  it("knows a sql_mode behind a comment", () => {
    const text = "CREATE TABLE `t` (`a` text, `b` int GENERATED ALWAYS AS (1) STORED);\n/* x */ SET sql_mode = 'NO_BACKSLASH_ESCAPES';\nINSERT INTO `t` VALUES ('\\',5),('a',6);\n";
    assert.equal(cleaned(text), text.replace(",5)", ",DEFAULT)").replace(",6)", ",DEFAULT)"));
  });

  it("stops at a table with more columns than a server allows", () => {
    const table = (/** @type {number} */ count) => `CREATE TABLE \`w\` (\n${Array.from({ length: count }, (_, i) => `  \`c${i}\` int`).join(",\n")}\n);\n`;
    assert.equal(read(dumpOf(table(4096))).result.tables, 1);
    assert.throws(() => read(dumpOf(table(4097))), (/** @type {Error} */ error) => error.name === "DeployError" && /4\.?096 kolom/.test(error.message));
  });

  it("gives the same bytes for every size of chunk, also with bytes that are no text", () => {
    const long = "x),(\\'".repeat(5000);
    const binary = Buffer.from(Array.from({ length: 256 }, (_, i) => i).filter((byte) => ![0x27, 0x5c].includes(byte)));
    const table = "CREATE TABLE `r` (\n  `a` text,\n  `b` text GENERATED ALWAYS AS (`a`) STORED\n);\n";
    const row = (/** @type {string} */ b) => Buffer.concat([Buffer.from(`INSERT INTO \`r\` VALUES ('${long}`), binary, Buffer.from(`',${b}),('',${b});\n`)]);
    const all = (/** @type {string} */ definer, /** @type {string} */ b, /** @type {string} */ head) =>
      Buffer.concat([Buffer.from(head + table), row(b), Buffer.from([VIEW, TRIGGER, EVENT, ROUTINE].map((make) => make(definer).repeat(40)).join("")), row(b), Buffer.from(TAIL)]);
    const input = all("`u_old`@`localhost`", `'${long}'`, HEAD);
    const expected = all("CURRENT_USER", "DEFAULT", HEAD.slice(HEAD.indexOf("\n") + 1));
    for (const size of [input.length, 65536, 8192, 1021, 13, 1]) {
      const { bytes, result } = read(input, size);
      assert.ok(bytes.equals(expected), `chunks of ${size}`);
      assert.deepEqual([result.complete, result.tables, result.bytes], [true, 1, input.length]);
    }
  });

  it("counts tables, not views or words in a row, and knows the longest statement", () => {
    const row = `INSERT INTO \`a\` VALUES ('${"CREATE TABLE `n` (;\\n".repeat(1000)}');`;
    const { result } = read(dumpOf(`CREATE TABLE \`a\` (\`x\` int);\n${row}\n/*!50001 CREATE VIEW \`v\` AS SELECT\n 1 AS \`n\` */;\nCREATE TABLE \`b\` (\`x\` int);\n`));
    assert.deepEqual([result.tables, result.longest], [2, row.length]);
  });

  it("is complete only with the last line, outside of a string, a comment, and a routine", () => {
    const whole = dumpOf(`CREATE TABLE \`a\` (\`x\` int);\nINSERT INTO \`a\` VALUES (1);\n${ROUTINE("`o`@`%`")}`);
    assert.equal(read(whole).result.complete, true);
    for (let end = 0; end < whole.lastIndexOf("-- Dump completed") + "-- Dump completed".length; end += 1) assert.equal(read(whole.slice(0, end)).result.complete, false, JSON.stringify(whole.slice(end - 30, end)));
    const line = "\n-- Dump completed on 2026-12-24  1:02:03\n";
    for (const cut of [`INSERT INTO \`a\` VALUES ('${line}`, `SELECT 1${line}`, `DELIMITER ;;${line}`, `DELIMITER ;;\nCREATE PROCEDURE p()\nBEGIN${line}`, `SELECT \`a${line}`, `SELECT 1 /*${line}`, `${line}SELECT 1;\n`]) {
      assert.equal(read(HEAD + cut).result.complete, false, cut);
    }
  });
});

describe("dumpDatabase", () => {
  const LIST = ";\n; Archive created at 2026-12-24\n;     dbname: toko\n215; 1259 16390 TABLE public a u_old\n3400; 0 16390 TABLE DATA public a u_old\n216; 1259 16391 TABLE DATA t u_old\n217; 1259 16392 VIEW public v u_old\n3401; 0 0 TABLE ATTACH public part_a u_old\n";

  it("PostgreSQL: an archive without owner and rights, whose list can be read; the tables are counted in it", async () => {
    installPostgres();
    const { ctx, runs, fake } = world({ psql: "16.16 (Ubuntu 16.16-0ubuntu1)\n", pg_dump: "PGDMP archive", pg_restore: LIST });
    const dump = await dumpDatabase(ctx, "main", POSTGRES, file);
    assert.deepEqual(dump, { bytes: 13, tables: 2, warnings: [], format: "pg-archive", server: { product: "postgres", version: "16.16" } });
    assert.equal(fs.readFileSync(file, "utf8"), "PGDMP archive");
    assert.deepEqual(runs.map(({ program }) => program), ["psql", "pg_dump", "pg_restore"]);
    const [, dumped, listed] = runs;
    assert.equal(dumped?.command[0], "/usr/lib/postgresql/16/bin/pg_dump");
    for (const option of ["--format=custom", "--no-owner", "--no-acl", "--no-tablespaces", "--no-password"]) assert.ok(dumped?.command.includes(option), option);
    assert.deepEqual([listed?.command.slice(1), listed?.input], [["--list"], "\nPGDMP archive"]);
    assert.ok(!fake.calls.join("\n").includes(PASSWORD));
    assert.deepEqual(fs.readdirSync(env.root).filter((name) => name.startsWith("dump")), ["dump"]);
  });

  it("PostgreSQL 17 and 18 need the programs of their version, an older one those of 16, and a newer one is refused", async () => {
    installPostgres();
    /** @type {[string, RegExp][]} */
    const refused = [
      ["17.2", /^Alat PostgreSQL 17 belum terpasang\. Pengelola server .*: sudo shiplite db tools 17$/],
      ["18.1", /^Alat PostgreSQL 18 belum terpasang\. Pengelola server .*: sudo shiplite db tools 18$/],
      ["19beta1", /^PostgreSQL 19 belum didukung/],
    ];
    for (const [version, message] of refused) {
      const newer = world({ psql: `${version}\n` });
      await assert.rejects(dumpDatabase(newer.ctx, "main", POSTGRES, file), (/** @type {Error} */ error) => error.name === "DeployError" && message.test(error.message), version);
      assert.deepEqual([newer.runs.length, fs.existsSync(file)], [1, false]);
    }
    installPostgres(18);
    const { ctx, runs } = world({ psql: "18.1\n", pg_dump: archive("18.1"), pg_restore: LIST });
    assert.deepEqual((await dumpDatabase(ctx, "main", POSTGRES, file)).server, { product: "postgres", version: "18.1" });
    // To ask the server something, those of 16 will do.
    assert.deepEqual(runs.map(({ command }) => command[0]), ["/usr/lib/postgresql/16/bin/psql", "/usr/lib/postgresql/18/bin/pg_dump", "/usr/lib/postgresql/18/bin/pg_restore"]);
    fs.rmSync(file);
    assert.equal((await dumpDatabase(world({ psql: "9.6.24\n", pg_dump: "x", pg_restore: LIST }).ctx, "main", POSTGRES, file)).server.version, "9.6.24");
  });

  it("MariaDB: everything that belongs to the database, as its owner, and never a tablespace", async () => {
    installMariadb();
    const { ctx, runs, fake } = world({ mariadb: MARIADB_ABOUT, "mariadb-dump": dumpOf("CREATE TABLE `a` (`x` int);\n") });
    const dump = await dumpDatabase(ctx, "main", MARIADB, file);
    assert.deepEqual([dump.tables, dump.format, dump.server, dump.warnings, dump.bytes], [1, "sql", { product: "mariadb", version: "10.11.14" }, [], fs.statSync(file).size]);
    const command = runs[1]?.command ?? [];
    assert.equal(command[0], "/usr/bin/mariadb-dump");
    for (const option of ["--no-defaults", "--user=u_new", "--single-transaction", "--quick", "--routines", "--triggers", "--events", "--no-tablespaces", "--hex-blob", "--default-character-set=utf8mb4", "--skip-add-locks"]) assert.ok(command.includes(option), option);
    assert.equal(command.at(-1), "toko");
    assert.ok(!command.some((option) => option.includes("gtid")) && !fake.calls.join("\n").includes(PASSWORD));
  });

  it("a server with Ubuntu's MySQL uses mysqldump, with the options of that program", async () => {
    installMysql();
    const { ctx, runs } = world({ mysql: "67108864\t8.4.13\tMySQL Community Server - GPL\nGRANT SHOW_ROUTINE ON *.* TO `u_new`@`%`\nGRANT ALL PRIVILEGES ON `toko`.* TO `u_new`@`%`\n", mysqldump: dumpOf("") });
    const dump = await dumpDatabase(ctx, "main", { ...MARIADB, engine: "mysql" }, file);
    assert.deepEqual(dump.server, { product: "mysql", version: "8.4.13" });
    const command = runs[1]?.command ?? [];
    assert.equal(command[0], "/usr/bin/mysqldump");
    for (const option of ["--ssl-mode=VERIFY_IDENTITY", "--no-tablespaces", "--set-gtid-purged=OFF", "--skip-column-statistics"]) assert.ok(command.includes(option), option);
  });

  it("warns about tables that are not InnoDB, with names that cannot do harm and a limited number of them", async () => {
    installMariadb();
    const names = ["log", "a\u001b[31m\u202eb", "x".repeat(200), ...Array.from({ length: 30 }, (_, i) => `t${i}`)];
    const { ctx } = world({ mariadb: `${MARIADB_ABOUT}${names.map((name) => `engine\t${name}\n`).join("")}history\tprices\n`, "mariadb-dump": dumpOf("") });
    const { warnings } = await dumpDatabase(ctx, "main", MARIADB, file);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0] ?? "", /bukan InnoDB.*: log, a \[31m b, x{64}…, t0, .*, t6, dan lainnya$/);
    assert.match(warnings[1] ?? "", /system versioning.*: prices$/);
    assert.ok(!/[\p{Cc}\p{Cf}]/u.test(warnings.join("")));
  });

  it("names the objects that keep the name of the database", async () => {
    installMariadb();
    const body = "CREATE TABLE `log` (\n  `x` int\n);\nDELIMITER ;;\nCREATE DEFINER=`o`@`%` PROCEDURE `isi`()\nBEGIN PREPARE s FROM 'DELETE FROM old_db.log'; END ;;\nDELIMITER ;\n";
    const { warnings } = await dumpDatabase(world({ mariadb: MARIADB_ABOUT, "mariadb-dump": dumpOf(body) }).ctx, "main", MARIADB, file);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /nama database.*sebelum.*dipulihkan.*: prosedur isi$/i);
  });

  it("says which right is missing, and what is not in the dump because of it", async () => {
    installMariadb();
    const most = "SELECT, INSERT, UPDATE, SHOW VIEW, EVENT, TRIGGER, EXECUTE";
    /** @param {string[]} grants @param {string} [database] */
    const missing = async (grants, database = "toko", about = ABOUT) => {
      fs.rmSync(file, { force: true });
      const { ctx, runs } = world({ mariadb: `${about}${grants.map((grant) => `${grant} TO \`u\`@\`%\`\n`).join("")}`, "mariadb-dump": dumpOf("") });
      const { warnings } = await dumpDatabase(ctx, "main", { ...MARIADB, database }, file);
      assert.match(runs[0]?.input ?? "", /\nSHOW GRANTS;\n/);
      const events = runs[1]?.command.includes("--events");
      return { rights: warnings.map((text) => /hak ([A-Z_]+)/.exec(text)?.[1]), events, warnings };
    };
    /** @param {string} right */
    const without = (right) => most.split(", ").filter((name) => name !== right).join(", ");
    for (const grants of [[`GRANT ${most} ON \`toko\`.*`], [`GRANT ${most} ON *.*`], ["GRANT USAGE ON *.*", "GRANT ALL PRIVILEGES ON `to%`.*"]]) assert.deepEqual((await missing(grants)).rights, [], grants.join());
    const trigger = await missing([`GRANT ${without("TRIGGER")} ON \`toko\`.*`, "GRANT TRIGGER ON `toko`.`a`"]);
    assert.deepEqual([trigger.rights, trigger.events], [["TRIGGER"], true]);
    assert.match(trigger.warnings[0] ?? "", /trigger/);
    // Without the right mariadb-dump would stop at the events, and the rest is worth keeping.
    const event = await missing([`GRANT ${without("EVENT")} ON \`toko\`.*`]);
    assert.deepEqual([event.rights, event.events], [["EVENT"], false]);
    const routine = await missing([`GRANT ${without("EXECUTE")} ON \`toko\`.*`]);
    assert.match(routine.warnings.join(), /^Pengguna database ini tidak memiliki hak SELECT atas tabel mysql\.proc, jadi fungsi dan prosedur milik pengguna lain/);
    assert.match((await missing([`GRANT ${without("EXECUTE")} ON \`toko\`.*`], "toko", "1\t8.4.13\tMySQL Community Server - GPL\n")).warnings.join(), /hak SHOW_ROUTINE/);
    for (const extra of ["GRANT SELECT ON `mysql`.`proc`", "GRANT SHOW_ROUTINE ON *.*", "GRANT SELECT ON *.*"]) assert.deepEqual((await missing([`GRANT ${without("EXECUTE")} ON \`toko\`.*`, extra])).rights, [], extra);
    assert.deepEqual((await missing(["GRANT ALL PRIVILEGES ON `toko`.`a`", "GRANT SELECT (`x`, `y`), UPDATE (`x`) ON `toko`.`b`", "GRANT SELECT (`db`, `name`) ON `mysql`.`proc`"])).rights, ["SELECT", "TRIGGER", "EVENT", "SELECT"]);
    // "_" stands for any character unless it is escaped, which the client writes with two backslashes.
    assert.deepEqual((await missing(["GRANT ALL PRIVILEGES ON `to\\\\_ko`.*"], "to_ko")).rights, []);
    assert.equal((await missing(["GRANT ALL PRIVILEGES ON `to\\\\_ko`.*"], "toXko")).rights.length, 4);
    assert.deepEqual((await missing([`GRANT ${most} ON *.*`, "REVOKE TRIGGER ON `toko`.*"])).rights, ["TRIGGER"]);
    const unknown = await missing([]);
    assert.deepEqual([unknown.warnings.length, unknown.events], [1, true]);
    assert.match(unknown.warnings[0] ?? "", /hak pengguna database ini tidak dapat diperiksa/i);
  });

  it("PostgreSQL: names the servers whose password it may not see, which pg_dump leaves out without a word", async () => {
    installPostgres();
    const { ctx, runs } = world({ psql: "16.16\ngudang\nharga\n", pg_dump: "PGDMP", pg_restore: "" });
    const { warnings, server } = await dumpDatabase(ctx, "main", POSTGRES, file);
    assert.match(runs[0]?.input ?? "", /\nSELECT DISTINCT srvname FROM pg_user_mappings WHERE umoptions IS NULL ORDER BY 1 LIMIT 200;\n$/);
    assert.equal(server.version, "16.16");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /user mapping.*tidak ikut dicadangkan.*: gudang, harga$/);
  });

  it("warns when a row is larger in the dump than the server accepts", async () => {
    installMariadb();
    const { ctx } = world({ mariadb: MARIADB_ABOUT.replace("16777216", "1048576"), "mariadb-dump": dumpOf(`INSERT INTO \`a\` VALUES (0x${"00".repeat(1024 ** 2)});\n`) });
    assert.match((await dumpDatabase(ctx, "main", MARIADB, file)).warnings.join(), /3 MB di dalam cadangan.*max_allowed_packet 1 MB/);
  });

  it("a dump that is not whole is no dump, and leaves no file", async () => {
    installMariadb();
    installPostgres();
    const whole = dumpOf("CREATE TABLE `a` (`x` int);\n");
    /** @type {[Connection, Parameters<typeof world>[0], RegExp][]} */
    const cases = [
      [MARIADB, { mariadb: MARIADB_ABOUT, "mariadb-dump": whole.slice(0, whole.lastIndexOf("-- Dump")) }, /tidak lengkap/],
      [MARIADB, { mariadb: MARIADB_ABOUT, "mariadb-dump": "" }, /tidak lengkap/],
      [MARIADB, { mariadb: MARIADB_ABOUT, "mariadb-dump": () => ({ ...failed("mariadb-dump: Got errno 28 on write\n"), stdout: whole }) }, /Ruang disk habis/],
      [POSTGRES, { psql: "16.1\n", pg_dump: "PG", pg_restore: () => failed("pg_restore: error: input file is too short (read 2, expected 5)\n") }, /tidak lengkap atau rusak/],
      // Stopped from outside, such as with its space: status 0 and "success".
      [POSTGRES, { psql: "16.1\n", pg_dump: () => ({ stdout: "PGDMP", stderr: report("", "success", "code=killed/status=TERM") }) }, /berhenti di tengah jalan/],
      [POSTGRES, { psql: "16.1\n", pg_dump: () => ({ stdout: "PGDMP", stderr: report("", "timeout") }) }, /batas waktu 2 jam/],
      [POSTGRES, { psql: "16.1\n", pg_dump: () => ({ stdout: "PGDMP", stderr: report("", "oom-kill") }) }, /RAM/],
    ];
    for (const [connection, programs, cause] of cases) {
      await assert.rejects(dumpDatabase(world(programs).ctx, "main", connection, file), (/** @type {Error} */ error) => error.name === "DeployError" && cause.test(error.message), String(cause));
      assert.deepEqual(fs.readdirSync(env.root).filter((name) => name.startsWith("dump")), []);
    }
  });

  it("the error has the cause, but no password, address, statement, or control character", async () => {
    installPostgres();
    const stderr = `pg_dump: warning: something\npg_dump: error: connection to server at "192.0.2.7", port 5432 failed: FATAL:  \u001b[1mpassword ${PASSWORD} of 192.0.2.7 refused\npg_dump: detail: Query was: SELECT secret\n`;
    await assert.rejects(dumpDatabase(world({ psql: "16.1\n", pg_dump: () => failed(stderr) }).ctx, "main", POSTGRES, file), (/** @type {Error} */ error) => {
      assert.equal(error.message, "database tidak dapat dicadangkan: Jawaban aslinya: FATAL: [1mpassword <rahasia> of <alamat> refused");
      return true;
    });
    await assert.rejects(dumpDatabase(world({}).ctx, "main", MARIADB, file), /belum terpasang \(mariadb-client\)/);
  });
});

describe("archives of PostgreSQL 17 and 18", () => {
  it("know which pg_dump made them", () => {
    for (const version of ["14.20", "16.16", "17.6", "18.1"]) {
      fs.writeFileSync(file, archive(version), "latin1");
      assert.equal(archiveVersion(file), Number.parseInt(version, 10), version);
    }
    const whole = archive("18.1", "x".repeat(63));
    for (const text of ["", "PG", "PGDMP archive", "-- PostgreSQL database dump\n", whole.slice(0, 60), whole.slice(0, whole.indexOf("18.1 (Ubuntu")), archive("18.1", "x".repeat(9000))]) {
      fs.writeFileSync(file, text, "latin1");
      assert.equal(archiveVersion(file), null);
    }
  });

  it("are read and loaded with the programs of that version", async () => {
    installPostgres();
    fs.writeFileSync(file, archive("18.1"), "latin1");
    const { ctx, runs } = world({ psql: "18.3\n" });
    for (const work of [() => inspectDump(ctx, "main", file, "pg-archive"), () => loadDatabase(ctx, "main", POSTGRES, file, "pg-archive")]) {
      await assert.rejects(work(), /^DeployError: Alat PostgreSQL 18 belum terpasang\. Pengelola server/);
    }
    assert.deepEqual(runs, []);
    installPostgres(18);
    await inspectDump(ctx, "main", file, "pg-archive");
    await loadDatabase(ctx, "main", POSTGRES, file, "pg-archive");
    assert.deepEqual(runs.map(({ command }) => command[0]), ["/usr/lib/postgresql/18/bin/pg_restore", "/usr/lib/postgresql/16/bin/psql", "/usr/lib/postgresql/18/bin/pg_restore"]);
  });

  it("do not go into an older server, which does not know their settings", async () => {
    installPostgres();
    installPostgres(18);
    fs.writeFileSync(file, archive("18.1"), "latin1");
    const { ctx, runs } = world({ psql: "16.16\n" });
    await assert.rejects(loadDatabase(ctx, "main", POSTGRES, file, "pg-archive"), /^DeployError: cadangan tidak dapat dimasukkan ke database: isinya dari PostgreSQL 18, sedangkan layanan tujuan PostgreSQL 16\.16/);
    assert.equal(runs.length, 1);
  });
});

describe("messages", () => {
  /** @param {string} stderr */
  const said = async (stderr, connection = MARIADB) => {
    installMariadb();
    installPostgres();
    fs.writeFileSync(file, dumpOf(""));
    const answer = () => failed(stderr);
    let message = "";
    await assert.rejects(loadDatabase(world({ mariadb: answer, pg_restore: answer }).ctx, "main", connection, file, connection === MARIADB ? "sql" : "pg-archive"), (/** @type {Error} */ error) => ((message = error.message), true));
    return message.replace(/^.*?: (Jawaban aslinya: )?/, "");
  };

  it("have nothing of a row or a statement", async () => {
    assert.equal(await said("ERROR 1062 (23000) at line 9: Duplicate entry 'budi@example.test' for key 'PRIMARY'\n"), "ERROR 1062 (23000) at line 9: Duplicate entry '…' for key 'PRIMARY'");
    assert.equal(await said("ERROR 1062 (23000) at line 9: Duplicate entry 'a' for key 'b' for key 'PRIMARY'\n"), "ERROR 1062 (23000) at line 9: Duplicate entry '…' for key 'PRIMARY'");
    assert.match(await said("ERROR 1062 (23000) at line 9: Duplicate entry 'budi\nrahasia' for key 'PRIMARY'\n"), /Duplicate entry '…$/);
    assert.match(await said("ERROR 1064 (42000) at line 2: You have an error in your SQL syntax; the right syntax to use near 'budi' at line 1\n"), /the right syntax to use near '…$/);
    assert.match(await said("ERROR 1064 (42000) at line 2: You have an error; near 'budi\nERROR: rahasia' at line 1\n"), /near '…$/);
    assert.match(await said("ERROR 1366 (22007) at line 2: Incorrect integer value: 'budi' for column `d`.`t`.`a` at row 1\n"), /Incorrect integer value: '…' for column `d`/);
    // The client repeats the statement in front of the error.
    assert.equal(await said("--------------\nINSERT INTO t VALUES ('x: error: budi')\n--------------\n\nERROR 1146 (42S02) at line 1: Table 't' doesn't exist\n"), "ERROR 1146 (42S02) at line 1: Table 't' doesn't exist");
    const pg = (/** @type {string} */ text) => said(text, POSTGRES);
    assert.equal(await pg('pg_restore: error: COPY failed for table "t": ERROR:  duplicate key value violates unique constraint "t_pkey"\nDETAIL:  Key (e)=(budi) already exists.\nCONTEXT:  COPY t, line 2\n'), 'COPY failed for table "t": ERROR: duplicate key value violates unique constraint "t_pkey"');
    assert.match(await pg('pg_restore: error: COPY failed for table "t": ERROR:  invalid input syntax for type integer: "budi"\nCONTEXT:  COPY t, line 1, column a: "budi"\n'), /invalid input syntax for type integer: "…"$/);
    assert.match(await pg("something else\nDETAIL:  Key (e)=(budi)\nCONTEXT:  COPY t: budi\npg_restore: detail: budi\nCommand was: budi\n"), /^something else$/);
  });

  it("a word such as warning in the name of a table does not hide the error, and a warning is not the error", async () => {
    assert.match(await said("mysql: [Warning] Using a password\nWARNING: option --x: error: y\nERROR 1146 (42S02) at line 1: Table 'd.warning' doesn't exist\n"), /^ERROR 1146.*d\.warning/);
    assert.match(await said('pg_restore: warning: errors ignored: 1\npg_restore: error: relation "warning" does not exist\n', POSTGRES), /^relation "warning"/);
  });

  it("know the cause from what the server told pg_dump, without a row", async () => {
    const table = 'pg_dump: error: Dumping the contents of table "t" failed: PQgetResult() failed.\n';
    const answer = 'Dumping the contents of table "t" failed: PQgetResult() failed.';
    const tail = "pg_dump: detail: Command was: COPY public.t (a) TO stdout;\n";
    const pg = (/** @type {string} */ text) => said(text, POSTGRES);
    assert.equal(await pg(`${table}pg_dump: detail: Error message from server: ERROR:  could not write to file "base/x": No space left on device\n${tail}`), `Ruang disk habis. Jawaban aslinya: ${answer}`);
    assert.equal(await pg(`${table}pg_dump: detail: Error message from server: ERROR:  invalid input syntax for type json: "No space left on device"\n${tail}`), `${answer} ERROR: invalid input syntax for type json: "…"`);
    assert.equal(await pg(`${table}pg_dump: detail: Command was: COPY "No space left on device"\n`), answer);
  });

  it("have the reason of the server when pg_dump only names the table, and nothing of a row", async () => {
    const table = 'pg_dump: error: Dumping the contents of table "t" failed: PQgetResult() failed.';
    const reason = async (/** @type {string} */ text) => {
      const message = await said(`${table}\npg_dump: detail: Error message from server: ${text}\npg_dump: detail: Command was: COPY public.t (budi) TO stdout;\n`, POSTGRES);
      assert.ok(!message.includes("budi"), message);
      return message.replace('Dumping the contents of table "t" failed: PQgetResult() failed. ', "");
    };
    assert.equal(await reason("ERROR:  missing chunk number 0 for toast value 16400 in pg_toast_16397"), "ERROR: missing chunk number 0 for toast value 16400 in pg_toast_16397");
    assert.equal(await reason('ERROR:  could not open file "base/16384/16397": No such file or directory'), 'ERROR: could not open file "base/16384/16397": No such file or directory');
    for (const [text, shown] of [
      ['invalid input syntax for type integer: "budi"', 'invalid input syntax for type integer: "…"'],
      ['invalid input syntax for type json: "budi\nbudi: x" at y', 'invalid input syntax for type json: "…"'],
      ['malformed array literal: "budi"', 'malformed array literal: "…"'],
      ['date/time field value out of range: "budi"', 'date/time field value out of range: "…"'],
      ['value "budi" is out of range for type integer', 'value "…" is out of range for type integer'],
      ['invalid value "budi "x"" for "YYYY"', 'invalid value "…" for "YYYY"'],
      ["duplicate key value violates unique constraint \"t_pkey\"\nDETAIL:  Key (e)=(budi) already exists.", 'duplicate key value violates unique constraint "t_pkey"'],
    ]) assert.equal(await reason(`ERROR:  ${text}`), `ERROR: ${shown}`);
    // The address and the length are kept in hand here too.
    assert.equal(await reason(`FATAL:  ${POSTGRES.host} is gone`), "FATAL: <alamat> is gone");
    assert.ok((await reason(`ERROR:  ${"x".repeat(5000)}`)).length <= 300);
  });

  it("a connection that was cut off is only perhaps about a row that is too large", async () => {
    assert.match(await said("ERROR 2006 (HY000) at line 5: MySQL server has gone away\n"), /^Sambungan.*terputus.*[Mm]ungkin.*max_allowed_packet/);
    assert.match(await said("ERROR 1153 (08S01) at line 35: Got a packet bigger than 'max_allowed_packet' bytes\n"), /^Ada baris yang lebih besar/);
  });
});

describe("loadDatabase", () => {
  it("PostgreSQL: everything in one transaction, stopping at the first error", async () => {
    installPostgres();
    fs.writeFileSync(file, "PGDMP archive");
    const { ctx, runs, fake } = world({});
    await loadDatabase(ctx, "main", POSTGRES, file, "pg-archive");
    assert.equal(runs.length, 1);
    for (const option of ["--dbname=", "--single-transaction", "--exit-on-error", "--no-owner", "--no-acl"]) assert.ok(runs[0]?.command.includes(option), option);
    assert.equal(runs[0]?.input, `${PASSWORD}\nPGDMP archive`);
    assert.ok(!fake.calls.join("\n").includes(PASSWORD));
    const extension = 'pg_restore: error: could not execute query: ERROR:  permission denied to create extension "postgis"\nHINT:  Must be superuser\nCommand was: CREATE EXTENSION\n';
    await assert.rejects(loadDatabase(world({ pg_restore: () => failed(extension) }).ctx, "main", POSTGRES, file, "pg-archive"), /hanya dapat dipasang admin.*"postgis"$/);
  });

  it("MariaDB: the client obeys nothing in the dump, and only its answer behind the dump counts", async () => {
    installMariadb();
    fs.writeFileSync(file, dumpOf(`${ROUTINE("`u_old`@`localhost`")}DELIMITER ;;\nCREATE DEFINER=\`o\`@\`%\` TRIGGER old_db.t AFTER INSERT ON a FOR EACH ROW SET @x = 1 ;;\nDELIMITER ;\n`));
    const { ctx, runs, fake } = world({ mariadb: ({ input }) => `${tokenOf(input)}\n` });
    await loadDatabase(ctx, "main", MARIADB, file, "sql");
    const { command = [], input = "" } = runs[0] ?? {};
    for (const option of ["--database=toko", "--binary-mode", "--comments", "--local-infile=0", "--batch", "--default-character-set=utf8mb4"]) assert.ok(command.includes(option), option);
    assert.ok(!command.includes("--force"));
    assert.ok(input.startsWith(`${PASSWORD}\n-- MariaDB dump`) && input.includes("CREATE DEFINER=CURRENT_USER PROCEDURE") && !input.includes("u_old") && input.includes("TRIGGER `toko`.t AFTER"));
    assert.ok(!fake.calls.join("\n").includes(tokenOf(input)));
    // The end of the input alone looks like success too.
    await assert.rejects(loadDatabase(world({ mariadb: "" }).ctx, "main", MARIADB, file, "sql"), /berhenti di tengah jalan/);
    await assert.rejects(loadDatabase(world({ mariadb: ({ input: sent }) => ({ ...failed("ERROR 1419 (HY000) at line 3: You do not have the SUPER privilege\n"), stdout: `${tokenOf(sent)}\n` }) }).ctx, "main", MARIADB, file, "sql"), /log_bin_trust_function_creators/);
  });

  it("a dump that was cut off never gets the statement that is asked for", async () => {
    installMariadb();
    const whole = dumpOf("INSERT INTO `a` VALUES (1);\n");
    fs.writeFileSync(file, whole.slice(0, whole.indexOf("-- Dump completed")));
    let ended = false;
    const { ctx } = world({ mariadb: () => ((ended = true), "") });
    await assert.rejects(loadDatabase(ctx, "main", MARIADB, file, "sql"), /tidak lengkap/);
    assert.equal(ended, false);
  });

  it("refuses the dump of another product", async () => {
    await assert.rejects(loadDatabase(world({}).ctx, "main", MARIADB, file, "pg-archive"), /untuk PostgreSQL/);
    await assert.rejects(loadDatabase(world({}).ctx, "main", POSTGRES, file, "sql"), /untuk MariaDB atau MySQL/);
  });
});

describe("makesPublic", () => {
  it("looks for the schema public in the list of an archive, and leaves no file", async () => {
    installPostgres();
    fs.writeFileSync(file, archive("16.1"));
    const list = path.join(env.root, "daftar");
    const asked = (/** @type {string} */ lines) => makesPublic(world({ pg_restore: `;\n; Archive created\n${lines}` }).ctx, "main", file, list);
    assert.equal(await asked("6; 2615 2200 SCHEMA - public pg_database_owner\n215; 1259 16390 TABLE public a u_old\n"), true);
    assert.equal(await asked("6; 2615 16400 SCHEMA - toko u_old\n3400; 0 0 COMMENT - SCHEMA public x\n215; 1259 16390 TABLE public a u_old\n"), false);
    assert.ok(!fs.existsSync(list));
  });
});

describe("loadSql", () => {
  const sql = async function* () {
    yield Buffer.from("SELECT 1;\n");
    yield Buffer.from("SELECT 2;\n");
  };
  const warned = (/** @type {string} */ input) => ({ stderr: `psql:<stdin>:4: WARNING:  ${/RAISE WARNING '([0-9a-f]{32})'/.exec(input)?.[1]}\n${report()}` });

  it("PostgreSQL: psql obeys no command in it, and only its answer behind everything counts", async () => {
    installPostgres();
    const { ctx, runs, fake } = world({ psql: ({ input }) => warned(input) });
    await loadSql(ctx, "main", POSTGRES, sql());
    await loadSql(ctx, "main", POSTGRES, sql());
    const words = runs.map(({ command }) => {
      for (const option of ["--no-psqlrc", "--single-transaction", "--set=ON_ERROR_STOP=1"]) assert.ok(command.includes(option), option);
      assert.equal(command.at(-1), "--file=-");
      return /^--command=\\restrict ([0-9a-f]{32})$/.exec(command.at(-2) ?? "")?.[1];
    });
    assert.ok(words[0] !== undefined && words[0] !== words[1], "nobody can know it");
    assert.ok(runs[0]?.input.startsWith(`${PASSWORD}\nSELECT 1;\nSELECT 2;\n`) && !runs[0]?.input.includes(words[0]));
    assert.ok(!fake.calls.join("\n").includes(PASSWORD));
    await assert.rejects(loadSql(world({ psql: "" }).ctx, "main", POSTGRES, sql()), /berhenti di tengah jalan/);
    await assert.rejects(loadSql(world({ psql: () => failed("invalid command \\restrict\n") }).ctx, "main", POSTGRES, sql()), /Perbarui paket postgresql-client-16/);
  });

  it("MariaDB: the client obeys nothing in it either", async () => {
    installMariadb();
    const { ctx, runs } = world({ mariadb: ({ input }) => `${tokenOf(input)}\n` });
    await loadSql(ctx, "main", MARIADB, sql());
    for (const option of ["--binary-mode", "--local-infile=0"]) assert.ok(runs[0]?.command.includes(option), option);
    await assert.rejects(loadSql(world({ mariadb: "" }).ctx, "main", MARIADB, sql()), /berhenti di tengah jalan/);
  });

  it("may take days in the terminal, and two hours in a job", async () => {
    installPostgres();
    const { ctx, runs } = world({ psql: ({ input }) => warned(input) });
    await loadSql(ctx, "main", POSTGRES, sql());
    const terminal = { ...ctx, isTerminal: true };
    await loadSql(terminal, "main", POSTGRES, sql());
    assert.deepEqual(runs.map(({ args }) => args.find((arg) => arg.startsWith("RuntimeMaxSec="))), ["RuntimeMaxSec=7200", "RuntimeMaxSec=604800"]);
  });

  it("says in which line of the file the first error is, unless nobody has that file", async () => {
    installPostgres();
    installMariadb();
    const pg = world({ psql: () => failed('psql:<stdin>:12: ERROR:  relation "x" does not exist\npsql:<stdin>:13: ERROR:  later\n') });
    await assert.rejects(loadSql(pg.ctx, "main", POSTGRES, sql()), /^DeployError: isinya tidak dapat dimasukkan ke database: Galat pertama di baris 12\./);
    await assert.rejects(loadSql(pg.ctx, "main", POSTGRES, sql(), { hasLines: false }), (/** @type {Error} */ error) => !/baris|stdin/.test(error.message));
    const mariadb = world({ mariadb: () => failed("ERROR 1064 (42000) at line 7: You have an error in your SQL syntax\n") });
    await assert.rejects(loadSql(mariadb.ctx, "main", MARIADB, sql()), /Galat pertama di baris 7\./);
    const command = world({ mariadb: () => failed("ERROR at line 8: Unknown command '\\!'.\n") });
    await assert.rejects(loadSql(command.ctx, "main", MARIADB, sql()), /Galat pertama di baris 8\./);
  });

  it("throws what the source throws, and why it was stopped", async () => {
    installPostgres();
    const broken = async function* () {
      yield Buffer.from("SELECT 1;\n");
      throw new Error("baris 2: tidak");
    };
    await assert.rejects(loadSql(world({}).ctx, "main", POSTGRES, broken()), /baris 2: tidak/);
    fs.writeFileSync(file, "PGDMP archive");
    for (const program of ["psql", "pg_restore"]) {
      const stopping = new AbortController();
      const { signal } = stopping;
      const { ctx } = world({ [program]: () => (stopping.abort(new Error("disk penuh")), failed("")) });
      await assert.rejects(program === "psql" ? loadSql(ctx, "main", POSTGRES, sql(), { signal }) : loadDatabase(ctx, "main", POSTGRES, file, "pg-archive", { signal }), /disk penuh/);
    }
  });
});

describe("archiveToSql and countTables", () => {
  it("write the SQL of an archive with the programs of its version, without a login", async () => {
    installPostgres();
    installPostgres(17);
    fs.writeFileSync(file, archive("17.6"), "latin1");
    const { ctx, runs } = world({ pg_restore: "SELECT 1;\n" });
    await archiveToSql(ctx, "main", file, `${file}.sql`);
    assert.equal(fs.readFileSync(`${file}.sql`, "utf8"), "SELECT 1;\n");
    const { command = [], input = "" } = runs[0] ?? {};
    assert.equal(command[0], "/usr/lib/postgresql/17/bin/pg_restore");
    for (const option of ["--file=-", "--no-owner", "--no-acl"]) assert.ok(command.includes(option), option);
    assert.ok(input.startsWith("\nPGDMP"));
    await assert.rejects(archiveToSql(world({ pg_restore: () => failed("pg_restore: error: could not read from input file: end of file\n") }).ctx, "main", file, `${file}.lain`), /^DeployError: arsip PostgreSQL tidak dapat dibaca/);
    assert.ok(!fs.existsSync(`${file}.lain`));
  });

  it("count the tables as the owner", async () => {
    installPostgres();
    installMariadb();
    const { ctx } = world({ psql: "42\n", mariadb: "7\n" });
    assert.deepEqual([await countTables(ctx, "main", POSTGRES), await countTables(ctx, "main", MARIADB)], [42, 7]);
    await assert.rejects(countTables(world({ psql: "banyak\n" }).ctx, "main", POSTGRES), /tidak dikenal/);
  });
});

describe("databaseSize", () => {
  it("adds up what the server says now, not what MySQL remembers", async () => {
    installPostgres();
    installMariadb();
    const mariadb = world({ mariadb: "1048576\n" });
    assert.equal(await databaseSize(mariadb.ctx, "main", MARIADB), 1048576);
    // Only MySQL 8 reads the first statement; MariaDB takes it for a comment.
    assert.equal(
      mariadb.runs[0]?.input,
      `${PASSWORD}\n/*!80000 SET SESSION information_schema_stats_expiry = 0 */;\nSELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) FROM information_schema.tables WHERE table_schema = DATABASE();\n`,
    );
    const postgres = world({ psql: "7500000\n" });
    assert.equal(await databaseSize(postgres.ctx, "main", POSTGRES), 7500000);
    assert.equal(postgres.runs[0]?.input, `${PASSWORD}\nSELECT pg_database_size(current_database());\n`);
    for (const answer of ["", "NULL\n", "-1\n"]) await assert.rejects(databaseSize(world({ psql: answer }).ctx, "main", POSTGRES), /tidak dikenal/);
  });
});

it("analyzeDatabase: only PostgreSQL needs it", async () => {
  installPostgres();
  installMariadb();
  const { ctx, runs } = world({ psql: "" });
  await analyzeDatabase(ctx, "main", MARIADB);
  assert.equal(runs.length, 0);
  await analyzeDatabase(ctx, "main", POSTGRES);
  assert.deepEqual(runs.map(({ input }) => input), [`${PASSWORD}\nANALYZE;\n`]);
  await analyzeDatabase(ctx, "main", POSTGRES, { limitSec: 300 });
  assert.deepEqual(runs.map(({ args }) => args.find((arg) => arg.startsWith("RuntimeMaxSec="))), ["RuntimeMaxSec=1800", "RuntimeMaxSec=300"]);
  await assert.rejects(analyzeDatabase(ctx, "main", POSTGRES, { signal: AbortSignal.abort(new Error("cukup")) }), /cukup/);
  await assert.rejects(analyzeDatabase(world({ psql: () => failed("ERROR:  canceling statement\n") }).ctx, "main", POSTGRES), /statistik tabel/);
});

describe("inspectDump and isEmptyTarget", () => {
  it("a dump can be read without a database", async () => {
    installPostgres();
    fs.writeFileSync(file, dumpOf("CREATE TABLE `a` (`x` int);\n"));
    const { ctx, runs } = world({ pg_restore: "1; 1259 5 TABLE public a u\n" });
    assert.equal((await inspectDump(ctx, "main", file, "sql")).tables, 1);
    assert.equal(runs.length, 0);
    assert.equal((await inspectDump(ctx, "main", file, "pg-archive")).tables, 1);
  });

  it("asks the server as the owner, and does not take an unknown answer for yes", async () => {
    installPostgres();
    installMariadb();
    for (const [connection, program] of /** @type {const} */ ([[POSTGRES, "psql"], [MARIADB, "mariadb"]])) {
      assert.equal(await isEmptyTarget(world({ [program]: "t\n" }).ctx, "main", connection), true);
      assert.equal(await isEmptyTarget(world({ [program]: "f\n" }).ctx, "main", connection), false);
      await assert.rejects(isEmptyTarget(world({ [program]: "" }).ctx, "main", connection), /tidak dapat diperiksa/);
      await assert.rejects(isEmptyTarget(world({ [program]: () => failed("ERROR 1045 (28000): Access denied\n") }).ctx, "main", connection), /Access denied/);
    }
  });
});
