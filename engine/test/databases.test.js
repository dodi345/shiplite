// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { registerApp } from "../lib/app-admin.js";
import { databasesOfApp, lockedVariables, readDatabases, requireDatabase, updateDatabases } from "../lib/databases.js";
import { DeployError, NotFoundError } from "../lib/errors.js";
import { appPaths } from "../lib/registry.js";
import { createSpace, inSpace, MAIN_SPACE } from "../lib/spaces.js";
import { createTestEnv, fakeSystem, holdLock } from "./helpers.js";

/** @typedef {import("../lib/databases.js").Database} Database */

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {{ paths: import("../lib/system.js").PlatformPaths, sys: import("../lib/system.js").System }} */
let ctx;
beforeEach(() => {
  env = createTestEnv();
  ctx = { paths: env.paths, sys: fakeSystem().sys };
});
afterEach(() => env.cleanup());

const PASSWORD = "Rahasia0".repeat(4);
const CONNECTION = /** @type {const} */ ({
  engine: "postgres",
  host: "127.0.0.1",
  port: 5432,
  database: "toko",
  user: "u_abcdef012345",
  password: PASSWORD,
  tls: "off",
  ca: null,
  options: "",
});
/** @param {Partial<Database> & Record<string, unknown>} [over] @returns {Database} */
const database = (over = {}) => ({
  id: "dabc12345",
  name: "toko",
  origin: "created",
  connection: CONNECTION,
  backup: true,
  connectionLimit: 15,
  createdAt: "2026-12-24T03:00:00.000Z",
  links: [],
  previous: [],
  pending: null,
  ...over,
});
/** @param {string} app @param {...string} names */
const link = (app, ...names) => ({ app, variables: names.map((name) => ({ name, part: /** @type {const} */ ("host") })) });

/** @param {string} text @param {string} [file] */
const put = (text, file = env.paths.databases) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
/** @param {string} [file] */
const stored = (file = env.paths.databases) => JSON.parse(fs.readFileSync(file, "utf8"));
/** @param {unknown[]} databases @param {Record<string, unknown>} [more] */
const file = (databases, more = {}) => JSON.stringify({ version: 1, databases, ...more });

describe("readDatabases and updateDatabases", () => {
  it("without a file the list is empty, and neither reading nor an empty change writes one", async () => {
    assert.deepEqual(readDatabases(env.paths), []);
    await updateDatabases(ctx, (list) => list);
    assert.equal(fs.existsSync(env.paths.databases), false);
  });

  it("what is written is read back; the file is for root alone and nothing else stays beside it", async () => {
    const full = database({
      links: [{ app: "words", variables: [{ name: "DATABASE_URL", part: "url", scheme: "postgres" }] }],
      previous: [{ connection: { ...CONNECTION, database: "toko_2" }, until: "2026-12-31T03:00:00.000Z" }],
      pending: { ...CONNECTION, database: "toko_3" },
    });
    await updateDatabases(ctx, (list) => [...list, full]);
    assert.deepEqual(readDatabases(env.paths), [full]);
    assert.equal(stored().version, 1);
    assert.equal(fs.statSync(env.paths.databases).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(env.paths.databases)), ["databases.json"]);
    assert.equal(fs.existsSync(env.paths.databasesLock), false);
  });

  it("a file that was readable for others is not after a change", async () => {
    put(file([database()]));
    fs.chmodSync(env.paths.databases, 0o644);
    await updateDatabases(ctx, ([first]) => [{ .../** @type {Database} */ (first), name: "lain" }]);
    assert.equal(fs.statSync(env.paths.databases).mode & 0o777, 0o600);
  });

  it("fields of a later version survive a change, in the file and in an entry", async () => {
    put(file([database({ later: { a: 1 } })], { extra: [2] }));
    await updateDatabases(ctx, ([first]) => {
      const { id, name, origin, connection, backup, connectionLimit, createdAt, links, previous, pending } = /** @type {Database} */ (first);
      return [{ id, name: `${name} baru`, origin, connection, backup, connectionLimit, createdAt, links, previous, pending }];
    });
    assert.deepEqual(stored(), { version: 1, databases: [database({ name: "toko baru", later: { a: 1 } })], extra: [2] });
  });

  it("switching is kept, and a file from before it is read and stays as it is", async () => {
    const old = file([database()]);
    put(old);
    assert.equal(readDatabases(env.paths)[0]?.switching ?? null, null);
    await updateDatabases(ctx, (list) => list);
    assert.equal(fs.readFileSync(env.paths.databases, "utf8"), old);
    const switching = /** @type {const} */ ({ ...CONNECTION, database: "toko_2", kind: "restore", maker: null });
    await updateDatabases(ctx, (list) => list.map((item) => ({ ...item, switching })));
    assert.deepEqual(readDatabases(env.paths), [database({ switching })]);
  });

  /** @type {[string, string][]} */
  const broken = [
    ["not JSON", `{"databases":[{"password":"${PASSWORD}"`],
    ["empty file", ""],
    ["null", "null"],
    ["a list", "[]"],
    ["no version", JSON.stringify({ databases: [] })],
    ["a later version", JSON.stringify({ version: 2, databases: [] })],
    ["no databases", JSON.stringify({ version: 1 })],
    ["an entry that is not an object", file([null])],
    ["an id that is not one of ours", file([database({ id: "../x" })])],
    ["the same id twice", file([database(), database({ name: "lain" })])],
    ["an unknown origin", file([database({ origin: /** @type {any} */ ("lain") })])],
    ["an unknown engine", file([database({ connection: { ...CONNECTION, engine: /** @type {any} */ ("oracle") } })])],
    ["a port that is no port", file([database({ connection: { ...CONNECTION, port: 0 } })])],
    ["a password with a line break", file([database({ connection: { ...CONNECTION, password: `${PASSWORD}\nx` } })])],
    ["no previous", file([database({ previous: /** @type {any} */ (undefined) })])],
    ["no pending", file([database({ pending: /** @type {any} */ (undefined) })])],
    ["a broken previous connection", file([database({ previous: [{ connection: /** @type {any} */ ({}), until: "2026-12-31T03:00:00.000Z" }] })])],
    ["a broken connection in switching", file([database({ switching: /** @type {any} */ ({ kind: "restore", maker: null }) })])],
    ["a way back without a connection", file([database({ switching: /** @type {any} */ ({ ...CONNECTION, kind: "restore", maker: null, back: { previous: [] } }) })])],
    ["an unknown kind of switching", file([database({ switching: /** @type {any} */ ({ ...CONNECTION, kind: "lain", maker: null }) })])],
    ["a name with a control character", file([database({ name: "to\nko" })])],
    ["a variable that is no variable", file([database({ links: [link("words", "DB HOST")] })])],
    ["one variable of one app in two databases", file([database({ links: [link("words", "DB_HOST")] }), database({ id: "dabc12346", links: [link("words", "DB_HOST")] })])],
  ];
  for (const [what, text] of broken) {
    it(`refuses a file with ${what}, names the file but no password, and leaves it as it is`, async () => {
      put(text);
      const refused = (/** @type {unknown} */ e) => {
        assert.ok(e instanceof DeployError);
        assert.ok(e.message.includes(env.paths.databases), e.message);
        assert.ok(!e.message.includes("Rahasia"), e.message);
        return true;
      };
      assert.throws(() => readDatabases(env.paths), refused);
      assert.throws(() => lockedVariables(env.paths, "words"), refused);
      await assert.rejects(updateDatabases(ctx, () => []), refused);
      assert.equal(fs.readFileSync(env.paths.databases, "utf8"), text);
      assert.equal(fs.existsSync(env.paths.databasesLock), false);
    });
  }

  it("a change that is not valid, or that throws, writes nothing", async () => {
    await updateDatabases(ctx, () => [database()]);
    const before = fs.readFileSync(env.paths.databases, "utf8");
    await assert.rejects(updateDatabases(ctx, () => [database({ connectionLimit: 0 })]), DeployError);
    await assert.rejects(updateDatabases(ctx, () => [database(), database()]), DeployError);
    await assert.rejects(
      updateDatabases(ctx, () => {
        throw new DeployError("tidak jadi");
      }),
      /tidak jadi/,
    );
    assert.equal(fs.readFileSync(env.paths.databases, "utf8"), before);
  });

  it("changes at the same time are all kept", async () => {
    const ids = Array.from({ length: 8 }, (_, i) => `dabc1234${i}`);
    await Promise.all(ids.map((id) => updateDatabases(ctx, (list) => [...list, database({ id })])));
    assert.deepEqual(readDatabases(env.paths).map((d) => d.id).sort(), ids);
  });

  it("while another process changes the list, a change waits and then gives up", async () => {
    const release = holdLock(env.paths.databasesLock, "database");
    await assert.rejects(updateDatabases(ctx, () => [database()]), /daftar database sedang diubah proses lain/);
    release();
    await updateDatabases(ctx, () => [database()]);
    assert.equal(readDatabases(env.paths).length, 1);
  });
});

describe("databases of one space", () => {
  /** @type {typeof ctx} */
  let budi;
  beforeEach(async () => {
    budi = inSpace(ctx, (await createSpace(ctx, { name: "Budi", limits: null })).id);
    await registerApp(ctx, "words", {});
    await registerApp(ctx, "kasir", { space: budi.paths.databases.split("/").at(-2) });
  });

  it("another space than main has its own file and never sees those of main", async () => {
    await updateDatabases(ctx, () => [database()]);
    await updateDatabases(budi, () => [database({ id: "dbudi0000", name: "kasir" })]);
    assert.match(budi.paths.databases, /\/etc\/shiplite\/spaces\/s[a-z0-9]{5}\/databases\.json$/);
    assert.deepEqual(readDatabases(ctx.paths).map((d) => d.id), ["dabc12345"]);
    assert.deepEqual(readDatabases(budi.paths).map((d) => d.id), ["dbudi0000"]);
    assert.deepEqual(readDatabases(inSpace(budi, MAIN_SPACE).paths).map((d) => d.id), ["dabc12345"]);
  });

  it("a database of another space is answered like one that does not exist", async () => {
    await updateDatabases(ctx, () => [database()]);
    assert.equal(requireDatabase(ctx.paths, "dabc12345").name, "toko");
    const missing = (/** @type {unknown} */ e) => e instanceof NotFoundError && e.message === "database tidak ditemukan";
    assert.throws(() => requireDatabase(budi.paths, "dabc12345"), missing);
    assert.throws(() => requireDatabase(budi.paths, "dzzzzzzzz"), missing);
    assert.throws(() => requireDatabase(ctx.paths, /** @type {any} */ (undefined)), missing);
  });

  it("databases and locked variables of an app", async () => {
    await registerApp(ctx, "admin", {});
    await updateDatabases(ctx, () => [
      database({ links: [link("words", "DB_HOST", "DB_PORT"), link("admin", "DB_HOST")] }),
      database({ id: "dabc12346", name: "arsip", links: [link("words", "ARSIP_HOST")] }),
      database({ id: "dabc12347", name: "sepi" }),
    ]);
    assert.deepEqual(databasesOfApp(ctx.paths, "words").map((d) => d.id), ["dabc12345", "dabc12346"]);
    assert.deepEqual(databasesOfApp(ctx.paths, "admin").map((d) => d.id), ["dabc12345"]);
    assert.deepEqual([...lockedVariables(ctx.paths, "words")], [["DB_HOST", "dabc12345"], ["DB_PORT", "dabc12345"], ["ARSIP_HOST", "dabc12346"]]);
    assert.deepEqual([...lockedVariables(ctx.paths, "admin")], [["DB_HOST", "dabc12345"]]);
    assert.deepEqual([...lockedVariables(ctx.paths, "lain")], []);
  });

  it("an app that is in another space by now is not returned, and its link is not lost by a change", async () => {
    const both = [link("kasir", "DB_HOST"), link("words", "DB_HOST")];
    put(file([database({ links: both })]));
    assert.deepEqual(requireDatabase(ctx.paths, "dabc12345").links.map((l) => l.app), ["words"]);
    assert.deepEqual(databasesOfApp(ctx.paths, "kasir"), []);
    assert.equal(lockedVariables(ctx.paths, "kasir").size, 0);
    await updateDatabases(ctx, (list) => list.map((d) => ({ ...d, links: [], name: "baru" })));
    assert.equal(stored().databases[0].name, "baru");
    assert.deepEqual(stored().databases[0].links, [link("kasir", "DB_HOST")]);
  });

  it("a link to an app whose space cannot be determined, or that is gone, stays visible", () => {
    put(file([database({ links: [link("words", "DB_HOST"), link("hilang", "DB_HOST")] })]));
    fs.writeFileSync(appPaths(env.paths, "words").registration, "{rusak");
    assert.deepEqual(requireDatabase(ctx.paths, "dabc12345").links.map((l) => l.app), ["words", "hilang"]);
  });
});
