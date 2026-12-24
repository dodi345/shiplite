import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { DatabaseVariable } from "../../web/src/api";
import { pastedDatabases, SCHEME_RE, splitDatabase } from "../../web/src/lib/env-database";
import { proposedDatabase } from "../../web/src/lib/inspection";

type Paste = {
  title: string;
  env: Record<string, string>;
  database: object | null;
  rest: string[];
};
/** The same file as the engine reads, so that both recognize the same names. */
const fixture = JSON.parse(
  readFileSync(
    new URL("../../../engine/test/fixtures/database-variables.json", import.meta.url),
    "utf8",
  ),
) as { names: { name: string; part: string | null }[]; pastes: Paste[] };

const only = (rest: string[], env: Record<string, string>) =>
  Object.fromEntries(rest.map((name) => [name, env[name]]));

describe("splitDatabase", () => {
  it.each(fixture.names)("$name is $part", ({ name, part }) => {
    const { database, rest } = splitDatabase({ [name]: "x" }, []);
    expect(database?.variables.map((variable) => variable.part) ?? [null]).toEqual([part]);
    expect(rest).toEqual(part === null ? { [name]: "x" } : {});
  });

  it.each(fixture.pastes)("$title", ({ env, database, rest }) => {
    const split = splitDatabase(env, []);
    expect(split.database).toEqual(database);
    expect(split.rest).toEqual(only(rest, env));
  });

  it("takes the names of the repository too, also those nobody else would know", () => {
    const known: DatabaseVariable[] = [{ name: "STORE_ADDRESS", part: "host" }];
    const env = { STORE_ADDRESS: "db.example.test", APP_NAME: "Toko" };
    expect(splitDatabase(env, known)).toEqual({
      database: {
        engine: null,
        variables: known,
        connection: { host: "db.example.test" },
        local: false,
        conflict: false,
      },
      rest: { APP_NAME: "Toko" },
    });
  });

  it("recognizes an address by its value, but not that of a second or a test database", () => {
    const address = "postgres://app:fake-password@db.example.test/toko";
    const env = { DIRECT_LINE: address, TEST_DATABASE_LINE: address };
    const { database, rest } = splitDatabase(env, []);
    expect(database?.variables).toEqual([{ name: "DIRECT_LINE", part: "url", scheme: "postgres" }]);
    expect(rest).toEqual({ TEST_DATABASE_LINE: address });
  });

  it("leaves SQLite and other stores alone", () => {
    const others: Record<string, string>[] = [
      { DB_CONNECTION: "sqlite", DB_DATABASE: "storage/app/database.sqlite" },
      { DATABASE_URL: "file:./dev.db" },
      { DATABASE_URL: "mongodb://localhost/toko" },
    ];
    for (const env of others) expect(splitDatabase(env, [])).toEqual({ database: null, rest: env });
  });

  it("asks which to use when parts and address name other databases on one server", () => {
    const env = {
      DB_HOST: "localhost",
      DB_PORT: "3306",
      DATABASE_URL: "mysql://a:b@127.0.0.1:3307/x",
    };
    expect(splitDatabase(env, []).database?.conflict).toBe(true);
    const same = {
      DB_HOST: "localhost",
      DB_DATABASE: "x",
      DATABASE_URL: "mysql://a:b@127.0.0.1/x",
    };
    expect(splitDatabase(same, []).database?.conflict).toBe(false);
  });

  it("carries only a scheme that the engine accepts", async () => {
    const file = new URL("../../../engine/lib/db-variables.js", import.meta.url).href;
    const engine: { SCHEME_RE: RegExp } = await import(file);
    expect(SCHEME_RE.source).toBe(engine.SCHEME_RE.source);
    const schemes = (env: Record<string, string>) =>
      splitDatabase(env, []).database?.variables.map(({ scheme }) => scheme);
    expect(schemes({ DB_CONNECTION: "PGSQL" })).toEqual(["pgsql"]);
    expect(schemes({ DB_CONNECTION: `mysql+${"x".repeat(40)}` })).toEqual([undefined]);
  });

  it("reads an IPv6 address and a password that was not encoded", () => {
    const { database } = splitDatabase(
      { DATABASE_URL: "postgres://app:p@ss/1@[::1]:5433/toko" },
      [],
    );
    expect(database).toMatchObject({
      connection: { host: "::1", port: 5433, user: "app", password: "p@ss/1", database: "toko" },
      local: true,
    });
  });
});

describe("pastedDatabases", () => {
  const at = (rest: string) => `postgresql://app:fake-password@${rest}`;
  const one = (names: string[], alike: string[] = []) => ({ names, alike });

  it("DB_* and DATABASE_URL or DB_URL are two forms of one database when they do not contradict", () => {
    const parts = { DB_HOST: "localhost", DB_DATABASE: "toko" };
    for (const name of ["DATABASE_URL", "DB_URL"])
      expect(pastedDatabases({ ...parts, [name]: at("127.0.0.1/toko") }, [])).toEqual([
        one(["DB_HOST", "DB_DATABASE", name]),
      ]);
  });

  it("two addresses are one database only if they say the same", () => {
    const pair = (a: string, b: string) => pastedDatabases({ DATABASE_URL: a, DIRECT_URL: b }, []);
    const both = [one(["DATABASE_URL", "DIRECT_URL"])];
    const apart = [one(["DATABASE_URL"]), one(["DIRECT_URL"])];
    expect(pair(at("db.example.test/toko?schema=public"), at("db.example.test:5432/toko"))).toEqual(
      both,
    );
    expect(pair(at("db.example.test:6543/toko"), at("db.example.test:5432/toko"))).toEqual(apart);
    // An address without a port means the usual one.
    expect(pair(at("db.example.test:6543/toko"), at("db.example.test/toko"))).toEqual(apart);
    expect(pair(at("db1.example.test/toko"), at("db2.example.test/toko"))).toEqual(apart);
    expect(pair(at("db.example.test/toko"), "postgres://reader@db.example.test/toko")).toEqual(
      apart,
    );
  });

  it("other lines whose values agree are of the same database, but not another form of it", () => {
    const docker = {
      POSTGRES_USER: "app",
      POSTGRES_PASSWORD: "fake-password",
      POSTGRES_DB: "toko",
    };
    const env = { ...docker, DATABASE_URL: at("db:5432/toko") };
    expect(pastedDatabases(env, [])).toEqual([one(["DATABASE_URL"], Object.keys(docker))]);
    expect(splitDatabase(env, []).database?.conflict).toBe(false);
    for (const other of [
      { POSTGRES_USER: "admin" },
      { POSTGRES_PASSWORD: "fake-other" },
      { POSTGRES_DB: "arsip" },
    ])
      expect(pastedDatabases({ ...env, ...other }, [])).toHaveLength(2);

    const laravel = { DB_CONNECTION: "mysql", DB_HOST: "mysql", DB_DATABASE: "toko" };
    expect(pastedDatabases({ ...laravel, MYSQL_DATABASE: "toko" }, [])).toEqual([
      one(Object.keys(laravel), ["MYSQL_DATABASE"]),
    ]);
    expect(pastedDatabases({ ...laravel, MYSQL_DATABASE: "arsip" }, [])).toHaveLength(2);
    // What only the others say is still known of the database.
    const split = splitDatabase({ DB_DATABASE: "toko", MYSQL_HOST: "db.example.test" }, []);
    expect(split.database).toMatchObject({
      engine: "mysql",
      connection: { host: "db.example.test", database: "toko" },
      local: false,
      conflict: false,
    });
  });

  it("a container name can be this server, but two names are two servers", () => {
    const urls = (a: string, b: string) =>
      pastedDatabases({ DATABASE_URL: at(`${a}/toko`), DIRECT_URL: at(`${b}/toko`) }, []);
    expect(urls("db", "analytics-db")).toHaveLength(2);
    expect(urls("db", "localhost")).toHaveLength(1);
    expect(urls("127.0.0.1", "localhost")).toHaveLength(1);
    const parts = { DB_HOST: "db", DB_DATABASE: "toko" };
    const beside = (host: string) => ({ ...parts, DATABASE_URL: at(`${host}/toko`) });
    expect(splitDatabase(beside("analytics-db"), []).database?.conflict).toBe(true);
    expect(splitDatabase(beside("127.0.0.1"), []).database?.conflict).toBe(false);
  });

  it("two families are two databases, and lines without a value are none", () => {
    const env = { PGHOST: "localhost", PGDATABASE: "toko", MYSQL_HOST: "localhost" };
    expect(pastedDatabases(env, [])).toEqual([one(["MYSQL_HOST"]), one(["PGHOST", "PGDATABASE"])]);
    const empty = { ...env, MYSQL_HOST: "" };
    expect(pastedDatabases(empty, [])).toEqual([one(["PGHOST", "PGDATABASE"])]);
    expect(splitDatabase(empty, []).database).toMatchObject({
      engine: "postgres",
      conflict: false,
    });
    const parts = { DB_HOST: "localhost", DATABASE_URL: "" };
    expect(pastedDatabases(parts, [])).toEqual([one(["DB_HOST", "DATABASE_URL"])]);
    // An example that is not filled in yet still shows the names.
    expect(pastedDatabases({ DB_HOST: "", DATABASE_URL: "" }, [])).toEqual([
      one(["DB_HOST", "DATABASE_URL"]),
    ]);
  });
});

describe("proposedDatabase", () => {
  const asked = (engine: "postgres" | "mysql" | null, name: string | null) => ({
    database: { engine, name, variables: [], evidence: null },
  });

  it("proposes MariaDB for a MySQL app, and none without a database server", () => {
    expect(proposedDatabase(asked("mysql", "toko"))).toEqual({ engine: "mariadb", name: "toko" });
    expect(proposedDatabase(asked("postgres", null))).toEqual({ engine: "postgres", name: "" });
    expect(proposedDatabase(asked(null, null))).toBeNull();
    expect(proposedDatabase({})).toBeNull();
  });
});
