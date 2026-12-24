// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { suggestDatabase, variablePart, variableValues } from "../lib/db-variables.js";
import { detect, filesToRead } from "../lib/detect.js";
import { readRepo } from "../lib/detect-repo.js";
import { readCatalog } from "../lib/runtime.js";

/** @typedef {import("../lib/databases.js").Connection} Connection */
/** @typedef {import("../lib/databases.js").Variable} Variable */

const fixture = JSON.parse(fs.readFileSync(new URL("fixtures/database-variables.json", import.meta.url), "utf8"));
/** @param {Record<string, string>} files */
const treeOf = (files) => Object.entries(files).map(([path, content]) => ({ path, size: content.length }));
/** @param {Record<string, string>} files */
const suggest = (files) => suggestDatabase(readRepo({ tree: treeOf(files), files, catalog: readCatalog() }));

describe("suggestDatabase", () => {
  for (const { title, files, expected } of fixture.recognition) {
    it(title, () => assert.deepEqual(suggest(files), expected));
  }

  it("reads the files it needs, and detect answers the same suggestion", () => {
    for (const { files, expected } of fixture.recognition) {
      const read = Object.fromEntries(filesToRead(treeOf(files)).map((path) => [path, files[path]]));
      assert.deepEqual(detect({ tree: treeOf(files), files: read, catalog: readCatalog() }).database, expected);
    }
  });

  it("gives out no value of the example except the database name, the engine, and the address scheme", () => {
    const answer = JSON.stringify(suggest({
      ".env.example":
        "DB_CONNECTION=mysql\nDB_HOST=secret-host.example.test\nDB_PORT=3999\nDB_USERNAME=secret-user\nDB_PASSWORD=secret-password\n" +
        "DATABASE_URL=mysql://secret-user:secret/pa@ss?word@secret-host.example.test:3999/toko?key=secret-query\n",
    }));
    assert.doesNotMatch(answer, /secret|3999|pa@ss/);
  });

  it("an address without a user part never turns a password into a database name", () => {
    assert.equal(suggest({ ".env.example": "DATABASE_URL=postgres://host.example.test/a/b\n" }).name, null);
  });

  it("built-in database names are not suggested", () => {
    for (const name of ["postgres", "mysql", "information_schema"]) {
      assert.equal(suggest({ ".env.example": `DB_CONNECTION=mysql\nDB_DATABASE=${name}\n` }).name, null, name);
    }
  });

  it("SQLAlchemy without an example keeps the driver in the address", () => {
    assert.deepEqual(suggest({ "requirements.txt": "SQLAlchemy==2.0\nPyMySQL\n" }).variables, [{ name: "DATABASE_URL", part: "url", scheme: "mysql+pymysql" }]);
  });

  it("libraries of both engines decide nothing", () => {
    const answer = suggest({ "package.json": JSON.stringify({ dependencies: { pg: "1", mysql2: "1" } }) });
    assert.deepEqual(answer, { engine: null, name: null, variables: [], evidence: null });
  });
});

describe("variablePart", () => {
  it("names of the shared fixture", () => {
    for (const { name, part } of fixture.names) assert.equal(variablePart(name), part, name);
  });

  it("every variable of the shared pastes is known by name, and the rest is not", () => {
    for (const { title, database, rest } of fixture.pastes) {
      for (const { name, part } of database?.variables ?? []) assert.equal(variablePart(name), part, `${title}: ${name}`);
      for (const name of rest) assert.equal(variablePart(name), null, `${title}: ${name}`);
    }
  });
});

/** @param {Partial<Connection>} [over] @returns {Connection} */
const connection = (over) => ({
  engine: "postgres", host: "127.0.0.1", port: 5432, database: "toko", user: "u_abc", password: "Abc123", tls: "off", ca: null, options: "", ...over,
});
const url = (/** @type {string} */ scheme) => /** @type {Variable[]} */ ([{ name: "DATABASE_URL", part: "url", scheme }]);

describe("variableValues", () => {
  it("separate parts", () => {
    const variables = /** @type {Variable[]} */ (
      ["connection", "host", "port", "database", "user", "password"].map((part) => ({ name: `DB_${part.toUpperCase()}`, part }))
    );
    assert.deepEqual(variableValues(connection(), variables), {
      DB_CONNECTION: "pgsql", DB_HOST: "127.0.0.1", DB_PORT: "5432", DB_DATABASE: "toko", DB_USER: "u_abc", DB_PASSWORD: "Abc123",
    });
  });

  it("MariaDB is mysql unless the repository writes mariadb", () => {
    const value = (/** @type {Partial<Variable>} */ over) =>
      variableValues(connection({ engine: "mariadb" }), [{ name: "DB_CONNECTION", part: "connection", ...over }]).DB_CONNECTION;
    assert.deepEqual([value({}), value({ scheme: "mariadb" }), value({ scheme: "pgsql" })], ["mysql", "mariadb", "mysql"]);
  });

  it("the address keeps the scheme of the repository and the query", () => {
    assert.equal(variableValues(connection(), url("postgres")).DATABASE_URL, "postgres://u_abc:Abc123@127.0.0.1:5432/toko");
    assert.equal(
      variableValues(connection({ options: "schema=public" }), url("postgresql")).DATABASE_URL,
      "postgresql://u_abc:Abc123@127.0.0.1:5432/toko?schema=public",
    );
    assert.match(String(variableValues(connection({ options: "?schema=public" }), url("postgres")).DATABASE_URL), /\/toko\?schema=public$/);
    assert.match(String(variableValues(connection({ engine: "mariadb", port: 3306 }), url("mysql+pymysql")).DATABASE_URL), /^mysql\+pymysql:\/\/u_abc:/);
  });

  it("a scheme of the other engine, or none, falls back to the default", () => {
    assert.match(String(variableValues(connection({ engine: "mariadb" }), url("postgres")).DATABASE_URL), /^mysql:\/\//);
    assert.match(String(variableValues(connection(), [{ name: "DATABASE_URL", part: "url" }]).DATABASE_URL), /^postgresql:\/\//);
  });

  it("a password with special characters is encoded in the address and left as it is elsewhere", () => {
    const values = variableValues(connection({ password: "a@b/c#d%e:f?", host: "2001:db8::1" }), [
      ...url("postgres"), { name: "DB_PASSWORD", part: "password" },
    ]);
    assert.equal(values.DB_PASSWORD, "a@b/c#d%e:f?");
    assert.equal(values.DATABASE_URL, "postgres://u_abc:a%40b%2Fc%23d%25e%3Af%3F@[2001:db8::1]:5432/toko");
    assert.equal(decodeURIComponent(new URL(String(values.DATABASE_URL)).password), "a@b/c#d%e:f?");
  });
});

it("suggests a scheme only in the form that a link accepts", () => {
  /** @param {string} example */
  const schemes = (example) =>
    suggest({ ".env.example": example }).variables.map(({ scheme }) => scheme);
  assert.deepEqual(schemes("DATABASE_URL=MySQL://u:p@localhost/toko\n"), ["mysql"]);
  assert.deepEqual(schemes("DB_CONNECTION=MariaDB\nDB_HOST=localhost\n"), ["mariadb", undefined]);
  for (const long of [`DB_CONNECTION=mysql+${"a".repeat(400)}\nDB_HOST=localhost\n`, "DB_CONNECTION=mysql+<teks>\nDB_HOST=localhost\n"]) {
    assert.deepEqual(schemes(long), [undefined, undefined], long.slice(0, 40));
  }
  assert.deepEqual(schemes(`DATABASE_URL=mysql+${"a".repeat(60)}://localhost/toko\n`), [undefined]);
});
