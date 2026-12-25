// @ts-check
// What an import changes in the SQL of another server, and above all what it leaves alone. Every case is read in pieces of
// several sizes, because a chunk can end anywhere. The proof with real servers is in the report of the release.
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { convertMysql, convertPostgres } from "../lib/db-convert.js";
import { sqlReader } from "../lib/db-dump.js";
import { DeployError } from "../lib/errors.js";

/** @typedef {() => ReturnType<typeof convertMysql>} Make */

/** @param {Make} make @param {string | Buffer} input @param {number} size of a chunk */
async function pass(make, input, size) {
  const bytes = Buffer.from(/** @type {any} */ (input));
  const chunks = [];
  for (let at = 0; at < bytes.length; at += size) chunks.push(bytes.subarray(at, at + size));
  const converter = make();
  const parts = [];
  for await (const part of Readable.from(chunks).compose(converter)) parts.push(part);
  return { bytes: Buffer.concat(parts), changes: { ...converter.changes } };
}

/** Sizes that cut every word, that end inside the look-ahead, and that of a real stream. */
const SIZES = [1, 7, 8191, 65_536];

/** @param {Make} make @param {string | Buffer} input @param {string | Buffer} output @param {Partial<{ collations: number, owners: number, skipped: number, schemas: number }>} [changes] */
async function becomes(make, input, output, changes = {}) {
  const wanted = Buffer.from(/** @type {any} */ (output));
  for (const size of SIZES) {
    if (size < 100 && input.length > 200_000) continue;
    const result = await pass(make, input, size);
    if (!result.bytes.equals(wanted)) assert.equal(result.bytes.toString("latin1"), wanted.toString("latin1"), `in pieces of ${size}`);
    assert.deepEqual(result.changes, { collations: 0, owners: 0, skipped: 0, schemas: 0, ...changes }, `in pieces of ${size}`);
  }
}
/** @param {Make} make @param {string | Buffer} input @param {Parameters<typeof becomes>[3]} [changes] */
const stays = (make, input, changes) => becomes(make, input, input, changes);
/** @param {Make} make @param {string} input @param {RegExp} message */
async function refused(make, input, message) {
  for (const size of SIZES) await assert.rejects(pass(make, input, size), (/** @type {Error} */ error) => (assert.ok(error instanceof DeployError), assert.match(error.message, message, `in pieces of ${size}`), true));
}

/** Every byte from 0x80 on, and those that mean something, in the form in which mysqldump writes a binary column. */
const HIGH = Buffer.from(Array.from({ length: 128 }, (_, index) => index + 128));
const mysql = () => convertMysql();
const postgres = () => convertPostgres();

describe("convertMysql", () => {
  it("leaves out what is about the old server and its database, and keeps the line numbers", async () => {
    await becomes(
      mysql,
      [
        "-- MySQL dump 10.13  Distrib 8.4.13",
        "/*!40101 SET NAMES utf8mb4 */;",
        "SET @MYSQLDUMP_TEMP_LOG_BIN = @@SESSION.SQL_LOG_BIN;",
        "SET @@SESSION.SQL_LOG_BIN= 0;",
        "SET @@GLOBAL.GTID_PURGED=/*!80000 '+'*/ '3e11fa47-71ca-11e1-9e33-c80aa9429562:1-5,",
        "4e11fa47-71ca-11e1-9e33-c80aa9429562:1-77';",
        "/*!40000 DROP DATABASE IF EXISTS `toko`*/;",
        "CREATE DATABASE /*!32312 IF NOT EXISTS*/ `toko` /*!40100 DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci */;",
        "USE `toko`;",
        "ALTER DATABASE `toko` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci ;",
        "create table t (a int);",
        "-- Dump completed on 2026-12-25",
        "",
      ].join("\n"),
      ["-- MySQL dump 10.13  Distrib 8.4.13", "/*!40101 SET NAMES utf8mb4 */;", "", "", "", "", "", "", "", "", "create table t (a int);", "-- Dump completed on 2026-12-25", ""].join("\n"),
      { skipped: 7 },
    );
  });

  it("collations that only MySQL 8 has become those of MariaDB", async () => {
    await becomes(
      mysql,
      "CREATE TABLE `a` (`x` varchar(9) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin, `y` text COLLATE utf8mb4_ja_0900_as_cs) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;\n/*!50003 SET collation_connection  = UTF8MB4_0900_AI_CI */ ;\n",
      "CREATE TABLE `a` (`x` varchar(9) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin, `y` text COLLATE utf8mb4_unicode_520_ci) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;\n/*!50003 SET collation_connection  = utf8mb4_unicode_520_ci */ ;\n",
      { collations: 4 },
    );
    await stays(mysql, "CREATE TABLE `a` (`x` text COLLATE utf8mb4_unicode_ci, my_utf8mb4_0900_ai_ci int, utf8mb4_0900_ai_ci_x int);\n");
  });

  it("also between quotes behind COLLATE, and nowhere else", async () => {
    await becomes(
      mysql,
      "CREATE TABLE a (x text COLLATE 'utf8mb4_0900_as_cs', y text COLLATE \"utf8mb4_0900_bin\" COMMENT 'utf8mb4_0900_ai_ci') DEFAULT COLLATE = 'utf8mb4_0900_ai_ci' COMMENT='COLLATE utf8mb4_0900_ai_ci';\nALTER TABLE a COLLATE=`utf8mb4_0900_ai_ci`;\nSET collation_connection = 'utf8mb4_0900_ai_ci';\n",
      "CREATE TABLE a (x text COLLATE 'utf8mb4_unicode_520_ci', y text COLLATE \"utf8mb4_bin\" COMMENT 'utf8mb4_0900_ai_ci') DEFAULT COLLATE = 'utf8mb4_unicode_520_ci' COMMENT='COLLATE utf8mb4_0900_ai_ci';\nALTER TABLE a COLLATE=`utf8mb4_unicode_520_ci`;\nSET collation_connection = 'utf8mb4_unicode_520_ci';\n",
      { collations: 5 },
    );
    await stays(mysql, "UPDATE cfg SET collation_name = 'utf8mb4_0900_ai_ci', collation_connection = 'utf8mb4_0900_ai_ci';\nSET collation_name = 'utf8mb4_0900_ai_ci';\n");
    await stays(mysql, "INSERT INTO a VALUES ('COLLATE=''utf8mb4_0900_ai_ci'''), (\"COLLATE 'utf8mb4_0900_ai_ci'\");\n");
    await stays(() => convertMysql({ collations: false }), "CREATE TABLE a (x text COLLATE 'utf8mb4_0900_ai_ci');\n");
  });

  it("text that is not UTF-8 is refused with its line, unless the file names its encoding", async () => {
    const latin = (/** @type {string} */ text) => Buffer.from(text, "latin1");
    const refusedAt = async (/** @type {Buffer} */ input, /** @type {RegExp} */ message) => {
      for (const size of SIZES) await assert.rejects(pass(mysql, input, size), (/** @type {Error} */ error) => (assert.ok(error instanceof DeployError), assert.match(error.message, message, `in pieces of ${size}`), true));
    };
    const filler = `INSERT INTO t VALUES ('${"é😀".repeat(3000)}');\n`;
    await refusedAt(Buffer.concat([Buffer.from(`CREATE TABLE t (x text);\n${filler}`), latin("INSERT INTO t VALUES\n('caf\xe9'),('x');\n")]), /^baris 4: .*bukan UTF-8.*SET NAMES.*mysqldump --set-charset --hex-blob/);
    await refusedAt(latin("CREATE TABLE `t\xe9` (x int);\nSET NAMES latin1;\n"), /^baris 1: /);
    // Nothing of a comment is loaded, and it can stand in front of SET NAMES.
    await stays(mysql, latin("-- caf\xe9\n/* caf\xe9 */\n# \xe9\nSET NAMES latin1;\nINSERT INTO t VALUES ('caf\xe9');\n"));
    await stays(mysql, latin("/*!40101 SET NAMES utf8mb4 */;\nINSERT INTO t VALUES (_binary '\xe9\xff');\n"));
    await stays(mysql, filler.repeat(3));
    const row = "INSERT INTO t VALUES ('caf\xe9');\n";
    for (const named of ["SET character_set_client = latin1;\n", "/*!40101 SET @@session.character_set_client=latin1 */;\n", "SET time_zone='+00:00', NAMES latin1;\n", "SET @a = 'x', SESSION character_set_client = 'latin1';\n"]) await stays(mysql, latin(named + row));
    // It is only read here, or put back to what nobody knows.
    for (const other of ["SET @saved_cs_client = @@character_set_client;\n", "SET sql_mode = ', NAMES latin1';\n", "SET @a = 'it\\'s, NAMES latin1';\n", "SET NAMES DEFAULT;\n"]) await refusedAt(latin(other + row), /^baris 2: /);
    const around = "SET @saved = @@character_set_client;\nSET character_set_client = utf8mb4;\nCREATE TABLE t (x text);\nSET character_set_client = @saved;\n";
    await refusedAt(latin(around + row), /^baris 5: /);
    await stays(mysql, latin(`SET NAMES latin1;\n${around}${row}`));
  });

  it("a MySQL as the target keeps its collations", async () => {
    await stays(() => convertMysql({ collations: false }), "CREATE TABLE `a` (`x` text COLLATE utf8mb4_0900_ai_ci);\n");
  });

  it("owners go, wherever the statement names them", async () => {
    const owners = ["`root`@`localhost`", "`a``b@;`@`%`", "'root'@'localhost'", '"root"@"%"', "root@localhost", "CURRENT_USER", "`a_role`"];
    for (const owner of owners) {
      await becomes(
        mysql,
        `/*!50001 CREATE ALGORITHM=UNDEFINED */\n/*!50013 DEFINER=${owner} SQL SECURITY DEFINER */\n/*!50001 VIEW \`v\` AS select 1 AS \`a\` */;\nDELIMITER ;;\n/*!50003 CREATE*/ /*!50017 DEFINER=${owner}*/ /*!50003 TRIGGER t AFTER INSERT ON a FOR EACH ROW SET @x = 1 */;;\nCREATE DEFINER = ${owner} PROCEDURE p() SELECT 1 ;;\nDELIMITER ;\n`,
        "/*!50001 CREATE ALGORITHM=UNDEFINED */\n/*!50013 SQL SECURITY DEFINER */\n/*!50001 VIEW `v` AS select 1 AS `a` */;\nDELIMITER ;;\n/*!50003 CREATE*/ /*!50017 */ /*!50003 TRIGGER t AFTER INSERT ON a FOR EACH ROW SET @x = 1 */;;\nCREATE PROCEDURE p() SELECT 1 ;;\nDELIMITER ;\n",
        { owners: 3 },
      );
    }
    // In the body it is a column.
    await stays(mysql, "DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT definer FROM r WHERE DEFINER=user() AND definer = `a`.`b`; END$$\nDELIMITER ;\n");
  });

  it("rows never change, also when a statement or a string goes over many lines", async () => {
    const evil = "DEFINER=`root`@`localhost` utf8mb4_0900_ai_ci\nUSE `lain`;\nCREATE DATABASE `x`;\nDELIMITER ;;\nSET @@SESSION.SQL_LOG_BIN= 0;\n";
    for (const verb of ["INSERT INTO", "insert ignore into", "REPLACE INTO", "/*!40000 INSERT INTO"]) {
      await stays(mysql, `${verb} \`utf8mb4_0900_ai_ci\` (a, b) VALUES\n(1,'${evil}'),\n(2,'it\\'s ''${evil}\\\\'),\n(3,"${evil}\\""),\n(4, _utf8mb4 0x41 COLLATE utf8mb4_0900_ai_ci);\n`);
    }
    await stays(mysql, `CREATE TABLE \`utf8mb4_0900_ai_ci\` (\`DEFINER=\` int DEFAULT '1' COMMENT '${evil}');\n-- ${evil.split("\n")[0]}\n/* ${evil} */\n# USE x;\nCREATE TABLE b (a int /* utf8mb4_0900_ai_ci */, -- utf8mb4_0900_ai_ci\n b int);\n`);
  });

  it("bytes from 0x80 on come out as they went in", async () => {
    const row = Buffer.concat([Buffer.from("INSERT INTO `b` VALUES (_binary '"), HIGH, Buffer.from("\\0\\Z\\'\\\\\r\n"), HIGH, Buffer.from("');\n")]);
    const table = Buffer.concat([Buffer.from("CREATE TABLE `"), HIGH, Buffer.from("` ("), HIGH, Buffer.from(" int);\n")]);
    await stays(mysql, Buffer.concat([Buffer.from("SET NAMES binary;\n"), table, row]));
    await stays(postgres, Buffer.concat([Buffer.from("COPY b FROM stdin;\n"), HIGH, Buffer.from("\n\\.\nSELECT '"), HIGH, Buffer.from("', $x$"), HIGH, Buffer.from("$x$;\n")]));
  });

  it("follows the sql_mode in which a routine was made, and delimiters in lower case", async () => {
    await becomes(
      mysql,
      "/*!50003 SET sql_mode = 'ANSI_QUOTES,NO_BACKSLASH_ESCAPES' */ ;\ndelimiter //\nCREATE DEFINER=\"o\"@\"%\" PROCEDURE \"p\"() SELECT 'c:\\' AS a//\ndelimiter ;\n/*!50003 SET sql_mode = @saved */ ;\nINSERT INTO a VALUES ('\\'; USE x; ');\n",
      "/*!50003 SET sql_mode = 'ANSI_QUOTES,NO_BACKSLASH_ESCAPES' */ ;\nDELIMITER //\nCREATE PROCEDURE \"p\"() SELECT 'c:\\' AS a//\nDELIMITER ;\n/*!50003 SET sql_mode = @saved */ ;\nINSERT INTO a VALUES ('\\'; USE x; ');\n",
      { owners: 1 },
    );
  });

  it("refuses more than one database, a dump that was cut off, and an encoding that hides quotes", async () => {
    await refused(mysql, "USE `a`;\nCREATE TABLE t (x int);\nUSE `b`;\nCREATE TABLE t (x int);\n", /lebih dari satu database \(a dan b\)/);
    await refused(mysql, "CREATE DATABASE `a`;\nUSE a;\nCREATE DATABASE IF NOT EXISTS b;\n", /lebih dari satu database/);
    await refused(mysql, "-- MySQL dump 10.13\n\nCREATE TABLE t (x int);\n", /terpotong/);
    await refused(mysql, "CREATE TABLE t (x int);\nINSERT INTO t VALUES (1),\n(2", /baris 3.*terpotong/);
    await refused(mysql, "INSERT INTO t VALUES ('a;\n", /terpotong/);
    for (const text of ["/*!40101 SET NAMES gbk */", "SET character_set_client = 'gbk'", "SET time_zone='+00:00', NAMES gbk"]) await refused(mysql, `${text};\n`, /penyandian gbk/);
    // Its last line is not one inside a row.
    await refused(mysql, "-- MySQL dump 10.13\nINSERT INTO t VALUES ('\n-- Dump completed on x\n');\n", /terpotong/);
  });

  it("one statement of 40 MB on one line passes without being held", async () => {
    const row = Buffer.from(`(1,'${"x'' utf8mb4_0900_ai_ci \\' ".repeat(4000)}'),`);
    let sent = 0;
    let most = 0;
    let received = 0;
    const converter = convertMysql();
    async function* rows() {
      yield Buffer.from("INSERT INTO t VALUES ");
      for (; sent < 40 * 1024 ** 2; sent += row.length) yield row;
      yield Buffer.from("(2,'');\n");
    }
    for await (const part of Readable.from(rows()).compose(converter)) {
      received += part.length;
      most = Math.max(most, sent - received);
    }
    assert.equal(received, sent + "INSERT INTO t VALUES (2,'');\n".length);
    assert.ok(most < 2 * 1024 ** 2, `held ${most}`);
    assert.ok(converter.longest >= sent, "the size of the longest statement is known, for max_allowed_packet");
  });
});

/** The same numbers every time. @param {number} seed */
function dice(seed) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const upTo = (/** @type {number} */ most) => Math.floor(next() * (most + 1));
  /** @template T @param {T[]} list @returns {T} */
  const one = (list) => /** @type {T} */ (list[upTo(list.length - 1)]);
  return { upTo, one, isLucky: (/** @type {number} */ chance) => next() < chance };
}

describe("sqlReader in front of convertMysql, as for a file of mysqldump", () => {
  /** What was added by hand, or by another program. */
  const COMMENTS = ["", "", " -- the customer's number", " -- a, b); (", " # it's ` \" , (", " /* it's ), GENERATED ALWAYS AS ( */", " --\tone; two//", ""];
  const BEFORE = ["", "", "/* typed in now */ ", "/* it's; ` */\n", "/**/", "/* a */ -- b's\n/* ALTER TABLE t0 */"];
  const VALUES = ["1", "-2", "NULL", "3.5", "'x'", "''", "'it''s, (\\'); //'", "'-- no'", "'/* no'", "'# DEFAULT'", "\"a ' b\"", "'CREATE DEFINER=`a`@`b` VIEW'", "_binary 'é😀;'", "(1 - -2)", "'baris\ndua'"];
  const TYPES = ["int", "decimal(10,2) DEFAULT '1,(2)'", "varchar(9) COMMENT 'it''s, ('", "enum('a,b','c)')", "text"];

  /** One file, and the same with DEFAULT for each value of a column that the server calculates. @param {number} seed */
  function file(seed) {
    const { upTo, one, isLucky } = dice(seed);
    let given = "";
    let wanted = "";
    let calculated = 0;
    const add = (/** @type {string} */ text, other = text) => {
      given += text;
      wanted += other;
    };
    add("-- MySQL dump 10.13  Distrib 8.4.13\n-- Host: localhost    Database: lama\n/*!40101 SET NAMES utf8mb4 */;\n");
    for (let table = 0; table <= upTo(2); table += 1) {
      const end = one([";", ";", "//", "$$", ";;"]);
      if (end !== ";") add(`${one(["DELIMITER", "delimiter"])} ${end}\n`);
      const columns = Array.from({ length: 1 + upTo(5) }, (_, index) => ({ name: one([`\`a${index}\``, `\`it's${index}\``, `\`x,(${index}\``, `\`\`\`${index}\``, `harga${index}`]), isCalculated: isLucky(0.35) }));
      const isHidden = isLucky(0.1);
      const lines = columns.map(({ name, isCalculated }) => `  ${name} ${isCalculated ? `int GENERATED ALWAYS AS (${one(["1 + (2)", "concat('),', `a`)"])}) ${one(["STORED", "VIRTUAL", "VIRTUAL /*!80023 INVISIBLE */"])}` : one(TYPES)}`);
      const keys = isLucky(0.5) ? ["  KEY `k` (`a0`,`b`)"] : [];
      // Whose value is whose is not known then, so none is changed.
      if (isHidden) {
        lines.push("  /*!50000 `h` int GENERATED ALWAYS AS (1) STORED */");
        for (const column of columns) column.isCalculated = false;
      }
      const all = [...lines, ...keys];
      add(`${one(BEFORE)}CREATE TABLE \`t${table}\` (${one(COMMENTS)}\n${all.map((line, index) => `${line}${index + 1 < all.length ? "," : ""}${one(COMMENTS)}`).join("\n")}\n) ENGINE=InnoDB${end}\n`);
      if (isLucky(0.3)) add(`${one(BEFORE)}/*!40000 ALTER TABLE \`t${table}\` DISABLE KEYS */ ${end}\n`);
      for (let insert = 0; insert <= upTo(2); insert += 1) {
        const isNamed = isHidden || isLucky(0.5);
        if (isLucky(0.15)) {
          const name = `\`t${table}\``;
          const { name: column } = one(columns);
          add(`${one(BEFORE)}${one([`ALTER TABLE ${name} MODIFY ${column} int`, `/*!50000 ALTER TABLE ${name} MODIFY ${column} int */ `, `ALTER /* x */ TABLE ${name} MODIFY ${column} int`])}${end}\n`);
          for (const each of columns) each.isCalculated = false;
        }
        if (isLucky(0.1)) add(`${one(BEFORE)}SET sql_mode = 'NO_BACKSLASH_ESCAPES'${end}\nINSERT INTO \`u\` VALUES ('\\', 1)${end}\n${one(BEFORE)}SET sql_mode = ''${end}\n`);
        const order = isNamed ? columns.filter(() => isLucky(0.8)) : columns;
        const used = order.length === 0 ? columns : order;
        add(`${one(BEFORE)}INSERT INTO \`t${table}\` ${isNamed ? `(${used.map(({ name }) => name).join(isLucky(0.5) ? ", " : ",")}) ` : ""}VALUES `);
        for (let row = 0; row <= upTo(3); row += 1) {
          add(`${row === 0 ? "" : ","}(`);
          for (const [index, { isCalculated }] of used.entries()) {
            const value = one(VALUES);
            add(index === 0 ? "" : ",");
            add(value, isCalculated ? "DEFAULT" : value);
            if (isCalculated) calculated += 1;
          }
          add(")");
        }
        add(`${end}\n`);
      }
      if (isLucky(0.4)) add(`CREATE DEFINER=\`root\`@\`localhost\` PROCEDURE \`p${table}\`() SELECT 'it''s' -- it's${end === ";" ? "" : ";"}\n${end}\n`);
      if (end !== ";") add("DELIMITER ;\n");
    }
    add("-- Dump completed on 2026-12-25\n");
    return { given, wanted, calculated };
  }

  it("changes only the values of calculated columns, in 400 files with comments and delimiters of all kinds", async () => {
    let some = 0;
    for (let seed = 1; seed <= 400; seed += 1) {
      const { given, wanted, calculated } = file(seed);
      const reader = sqlReader("baru");
      const input = Buffer.from(given);
      const size = seed % 5 === 0 ? 37 : 65_536;
      const parts = [];
      for (let at = 0; at < input.length; at += size) parts.push(reader.push(input.subarray(at, at + size)));
      const read = Buffer.concat([...parts, reader.end()]);
      const [both, alone] = [await pass(mysql, read, 65_536), await pass(mysql, wanted, 65_536)];
      assert.equal(both.bytes.toString(), alone.bytes.toString(), `file ${seed}:\n${given}`);
      assert.equal(reader.result().values, calculated, `file ${seed}`);
      if (calculated > 0) some += 1;
    }
    assert.ok(some > 150, `${some}`);
  });
});

describe("convertPostgres", () => {
  it("leaves out owners, rights, and what only a newer server knows, and keeps the line numbers", async () => {
    await becomes(
      postgres,
      [
        "--\n-- PostgreSQL database dump\n--\n",
        "\\restrict abcDEF123",
        "SET statement_timeout = 0;",
        "SET transaction_timeout = 0;",
        "CREATE DATABASE toko WITH TEMPLATE = template0 OWNER = budi;",
        "ALTER DATABASE toko OWNER TO budi;",
        "\\connect toko",
        "CREATE FUNCTION public.f(a text DEFAULT ';'::text) RETURNS int LANGUAGE sql AS $_$ SELECT 1; $_$;",
        "ALTER FUNCTION public.f(a text) OWNER TO budi;",
        'ALTER TABLE ONLY public."a;b"',
        '    OWNER TO "Budi;x";',
        "ALTER TABLE ONLY public.t ADD CONSTRAINT t_pkey PRIMARY KEY (id);",
        "GRANT SELECT(a,b) ON TABLE public.t TO \"x;y\";",
        "REVOKE ALL ON SCHEMA public\n FROM PUBLIC;",
        "ALTER DEFAULT PRIVILEGES FOR ROLE budi IN SCHEMA public GRANT ALL ON TABLES TO budi;",
        "--\n-- PostgreSQL database dump complete\n--\n",
        "\\unrestrict abcDEF123\n",
      ].join("\n"),
      [
        "--\n-- PostgreSQL database dump\n--\n",
        "",
        "SET statement_timeout = 0;",
        "",
        "",
        "",
        "",
        "CREATE FUNCTION public.f(a text DEFAULT ';'::text) RETURNS int LANGUAGE sql AS $_$ SELECT 1; $_$;",
        "",
        "",
        "",
        "ALTER TABLE ONLY public.t ADD CONSTRAINT t_pkey PRIMARY KEY (id);",
        "",
        "\n",
        "",
        "--\n-- PostgreSQL database dump complete\n--\n",
        "\n",
      ].join("\n"),
      { owners: 5, skipped: 4 },
    );
  });

  it("an owner goes only from a statement that says nothing else", async () => {
    const owners = [
      "ALTER TABLE a OWNER TO b;",
      'ALTER TABLE IF EXISTS ONLY public."a;b" * OWNER TO "Budi;x";',
      "alter table rename owner to b ;",
      "ALTER TABLE owner OWNER TO CURRENT_USER;",
      "ALTER MATERIALIZED VIEW x.v OWNER TO b;",
      "ALTER FOREIGN TABLE x.v OWNER TO b;",
      'ALTER FUNCTION public.f(a text, b numeric(10,2), VARIADIC "T;("[]) OWNER TO b;',
      "ALTER AGGREGATE public.agg(*) OWNER TO b;",
      "ALTER OPERATOR public.=== (a, b) OWNER TO b;",
      "ALTER OPERATOR CLASS public.c USING btree OWNER TO b;",
      "ALTER TEXT SEARCH CONFIGURATION public.c OWNER TO b;",
      "ALTER LARGE OBJECT 1234 OWNER TO b;",
      "ALTER SCHEMA public OWNER TO b;",
      "ALTER TYPE t\n    OWNER TO b;",
    ];
    for (const text of owners) await becomes(postgres, `${text}\nSELECT 1;\n`, `${"\n".repeat(text.split("\n").length)}SELECT 1;\n`, { owners: 1 });
    // Whatever else is changed is never lost: the server does it, or refuses it with its line.
    for (const text of [
      "ALTER TABLE car RENAME COLUMN owner TO holder;",
      "ALTER TABLE car RENAME owner TO holder;",
      "ALTER TABLE car RENAME CONSTRAINT owner TO holder;",
      "ALTER TYPE car RENAME ATTRIBUTE owner TO holder;",
      "ALTER TABLE a ADD x int, OWNER TO b;",
      "ALTER TABLE a OWNER TO b, ADD x int;",
      "ALTER TABLE a ALTER x SET DEFAULT 1, OWNER TO b;",
      'ALTER TABLE a RENAME "owner" TO b;',
      "ALTER TABLE a.--OWNER TO b;\nt ADD x int;",
      "ALTER FUNCTION f(a --) OWNER TO b;\n int) RENAME TO g;",
      "ALTER TABLE a /* x */ OWNER TO b;",
    ]) await stays(postgres, `${text}\n`);
  });

  it("the schema public, which every database has, may be made again", async () => {
    await becomes(postgres, 'CREATE SCHEMA public;\ncreate schema "public" ;\nCREATE SCHEMA toko;\n', 'CREATE SCHEMA IF NOT EXISTS public;\ncreate schema IF NOT EXISTS "public" ;\nCREATE SCHEMA toko;\n', { schemas: 2 });
    await stays(postgres, "CREATE SCHEMA IF NOT EXISTS public;\nCREATE SCHEMA publication;\nCREATE SCHEMA public2;\nSELECT 'CREATE SCHEMA public;';\n");
  });

  it("rows of COPY, dollar quotes, strings, and comments never change", async () => {
    const evil = "GRANT ALL ON t TO x;\nSET transaction_timeout = 0;\nALTER TABLE a OWNER TO b;\n\\connect lain\n\\! id\n";
    const same = [
      `COPY public.t (a, b) FROM stdin;\n1\t${evil}\\\\.\n\\.x\n \\.\n\\N\tit's $$ "\n\\.\nSELECT 1;\n`,
      "COPY t FROM stdin;\n\\.\n",
      "copy \"a FROM stdin\" (b) from STDIN with (format csv);\n\"x\ny\"\n\\.\nSELECT 1;\n",
      `CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $_$\nBEGIN\n${evil}$$ $a$ $_ $\nEND $_$;\n`,
      `DO $$ ${evil}$x$ ' $$;\nSELECT $1$2, a$b$c;\n`,
      `SELECT '${evil}\\', E'it\\'s \\\\\n${evil}', "${evil}""\\", e'\\'', 'a''b\\';\n`,
      "SELECT E'a'\n  'b\\'; GRANT x TO y; ';\n",
      `/* ${evil} /* nested */ ${evil} */ SELECT 1 -- it's ${evil.split("\n")[0]}\n;\n`,
      "ALTER TABLE t ALTER c SET DEFAULT ' OWNER TO b';\nALTER TABLE t ALTER c SET DEFAULT 'x OWNER TO b;';\n",
      "COPY t TO stdout;\nSELECT 1;\n",
    ];
    for (const text of same) await stays(postgres, text);
  });

  it("a string without escapes ends at its quote, and one of an old server does not", async () => {
    await becomes(postgres, "SELECT 'c:\\';\nGRANT a TO b;\n", "SELECT 'c:\\';\n\n", { owners: 1 });
    await stays(postgres, "SET standard_conforming_strings = off;\nSELECT 'it\\'s; GRANT a TO b; ';\n");
  });

  it("refuses every other command of psql, with its line", async () => {
    await refused(postgres, "SELECT 1;\n\\! id\n", /^baris 2: .*\\!/);
    await refused(postgres, "SELECT 1 \\gexec\n", /^baris 1: .*\\gexec/);
    for (const command of ["\\copy t from program 'id'", "\\i /etc/passwd", "\\o |id", "\\set x `id`", "\\\\", "\\.", "\\connectx a", "SELECT 1\\;"]) await refused(postgres, `SELECT 1;\n${command}\n`, /^baris 2: perintah psql/);
    await refused(postgres, "COPY t FROM stdin; \\! id\n\\.\n", /^baris 1: /);
    await refused(postgres, "COPY t FROM stdin;\n1\n\\.\n\\! id\n", /^baris 4: /);
    // Nothing of the file goes into a message as it is.
    await refused(postgres, `\\${"x".repeat(5000)}\n`, /^baris 1: .{1,200}$/);
  });

  it("refuses more than one database, all of a server, a dump that was cut off, and an encoding that hides quotes", async () => {
    await refused(postgres, "\\connect a\nCREATE TABLE t (x int);\n\\connect b\nCREATE TABLE t (x int);\n", /lebih dari satu database/);
    await refused(postgres, "--\n-- PostgreSQL database cluster dump\n--\n", /pg_dumpall/);
    await refused(postgres, "--\n-- PostgreSQL database dump\n--\nCREATE TABLE t (x int);\n", /terpotong/);
    await refused(postgres, "COPY t FROM stdin;\n1\n2\n", /terpotong/);
    await refused(postgres, "DO $$ BEGIN;\n", /terpotong/);
    await refused(postgres, "SELECT 1", /terpotong/);
    await refused(postgres, "SET client_encoding = 'SJIS';\n", /SJIS/);
  });

  it("rows of many MB pass without being held", async () => {
    let sent = 0;
    let received = 0;
    let most = 0;
    async function* rows() {
      yield Buffer.from("COPY t FROM stdin;\n");
      const line = Buffer.from("x".repeat(200_000));
      for (; sent < 40 * 1024 ** 2; sent += line.length) yield line;
      yield Buffer.from("\n\\.\n");
    }
    for await (const part of Readable.from(rows()).compose(convertPostgres())) {
      received += part.length;
      most = Math.max(most, sent - received);
    }
    assert.equal(received, sent + "COPY t FROM stdin;\n\n\\.\n".length);
    assert.ok(most < 2 * 1024 ** 2, `held ${most}`);
  });
});
