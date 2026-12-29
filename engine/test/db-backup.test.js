// @ts-check
// Backup and restore of databases (lib/db-backup.js) with the PostgreSQL of db-fake.js. The dump program is replaced: a
// dump is a text with the number of tables and some rows. The real programs are in db-dump.test.js.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { gzipSync } from "node:zlib";
import { backupAllSpaces, backupOverview } from "../lib/backup-admin.js";
import { decryptFile, encryptFile, generateBackupKeys, HEADER_LENGTH } from "../lib/backup-crypto.js";
import { afterBackup, readBackupState, runBackup, runSpaceBackup, writeBackupConfig, writeBackupState } from "../lib/backup.js";
import { readDatabases, updateDatabases } from "../lib/databases.js";
import { get, list, overview, pruneDatabases } from "../lib/db-admin.js";
import {
  backupDatabase,
  checkRestoreRemoved,
  databaseHeader,
  databaseHealth,
  listDatabaseBackups,
  packed,
  removeWithBackup,
  restoreDatabase,
  restoreRemoved,
  unpack,
  verifyDatabaseBackup,
} from "../lib/db-backup.js";
import { deploy } from "../lib/deploy.js";
import { envValue } from "../lib/envfile.js";
import { DeployError, NotFoundError } from "../lib/errors.js";
import { appPaths, createAppAccount } from "../lib/registry.js";
import { DEFAULT_RETENTION } from "../lib/retention.js";
import { createSpace, setFrozen, spacePaths } from "../lib/spaces.js";
import { databaseOf, emptyWorld, fakeServer, isHealthy } from "./db-fake.js";
import { createTestEnv, fakeSystem, holdLock, makeArchive, NODE_FILES, nodeManifest, withStreams } from "./helpers.js";

/** @typedef {import("../lib/databases.js").Connection} Connection */
/** @typedef {import("../lib/databases.js").Database} Database */

const ID = "dtoko0001";
const OTHER_ID = "darsip001";
const PASSWORD = "Lama".repeat(8);
const USER = "u_aaaabbbbcccc";
/** @type {Connection} */
const OLD = { engine: "postgres", host: "127.0.0.1", port: 5432, database: "toko", user: USER, password: PASSWORD, tls: "off", ca: null, options: "" };
/** @type {Connection} */
const OUTSIDE = { ...OLD, host: "db.example.test", database: "luar", user: "pemilik", password: "s@ndi-luar" };
/** @type {Connection} */
const TARGET = { ...OUTSIDE, database: "luar_baru", password: "s@ndi-tujuan" };
const VARIABLES = /** @type {import("../lib/databases.js").Variable[]} */ ([
  { name: "DB_HOST", part: "host" },
  { name: "DB_DATABASE", part: "database" },
  { name: "DB_USERNAME", part: "user" },
  { name: "DB_PASSWORD", part: "password" },
]);
/** Of the frozen format; backup-admin.test.js compares it with what a browser computes. */
const INFO = /const INFO = Buffer\.from\("([^"]+)"\)/.exec(fs.readFileSync(new URL("../lib/backup-crypto.js", import.meta.url), "utf8"))?.[1] ?? "";
const NOW = "2026-12-24T03:00:00.000Z";
const KEY = `databases/${ID}/2026-12-24T03-00-00Z.tar.gz.spb`;

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {import("./db-fake.js").World} */
let world;
/** What is wrong with the programs, by database. @type {{ dump: Record<string, string>, load: string | null, size: number, during: () => unknown }} */
let trouble;
/** @type {ReturnType<typeof storage>} */
let s3;
/** @type {ReturnType<typeof generateBackupKeys>} */
let keys;
/** @type {string[]} */
let logs;
/** The databases that got their statistics, with the one the app used then. @type {string[]} */
let analyzed;
let budi = "";
beforeEach(async () => {
  env = createTestEnv();
  world = emptyWorld();
  trouble = { dump: {}, load: null, size: 5 * 1024 ** 2, during: () => {} };
  s3 = storage();
  keys = generateBackupKeys();
  logs = [];
  analyzed = [];
  budi = (await createSpace({ paths: env.paths, sys: fakeSystem().sys }, { name: "Budi", limits: null })).id;
});
afterEach(() => {
  mock.restoreAll();
  env.cleanup();
});

/** Storage in memory; keys without the folder of the space. */
function storage() {
  /** @type {Map<string, Buffer>} */
  const objects = new Map();
  const short = (/** @type {string} */ key) => key.replace(/^spaces\/[^/]+\//, "");
  const client = /** @type {import("../lib/s3.js").S3Client} */ (/** @type {unknown} */ (withStreams({
    putObject: async (/** @type {string} */ key, /** @type {Buffer} */ body) => void objects.set(short(key), Buffer.from(body)),
    getObject: async (/** @type {string} */ key) => /** @type {Buffer} */ (objects.get(short(key))),
    getRange: async (/** @type {string} */ key, /** @type {number} */ start, /** @type {number} */ end) => /** @type {Buffer} */ (objects.get(short(key))).subarray(start, end + 1),
    deleteObject: async (/** @type {string} */ key) => void objects.delete(short(key)),
    listObjects: async (/** @type {string} */ prefix) => {
      const folder = prefix.slice(0, prefix.length - short(prefix).length);
      return [...objects].filter(([key]) => key.startsWith(short(prefix))).map(([key, body]) => ({ key: folder + key, size: body.length, lastModified: "" }));
    },
    createBucket: async () => {},
  })));
  return { objects, client };
}

const textOf = (/** @type {number} */ tables) => `-- ${tables} tables\n${"INSERT INTO t VALUES (1);\n".repeat(20_000)}`;
const tablesIn = (/** @type {string} */ file) => Number(/^-- (\d+) tables\n/.exec(fs.readFileSync(file, "utf8"))?.[1]);
const dumps = {
  databaseSize: async () => trouble.size,
  dumpDatabase: async (/** @type {unknown} */ _ctx, /** @type {string} */ _space, /** @type {Connection} */ { database }, /** @type {string} */ file) => {
    const problem = trouble.dump[database];
    if (problem !== undefined) throw new DeployError(problem);
    const tables = world.databases[database]?.tables ?? 0;
    fs.writeFileSync(file, textOf(tables), { mode: 0o600, flag: "wx" });
    return { bytes: fs.statSync(file).size, tables, warnings: ["satu peringatan"], format: /** @type {const} */ ("pg-archive"), server: { product: /** @type {const} */ ("postgres"), version: "16.4" } };
  },
  loadDatabase: async (/** @type {unknown} */ _ctx, /** @type {string} */ _space, /** @type {Connection} */ { database }, /** @type {string} */ file) => {
    /** @type {any} */ (world.databases[database]).tables = tablesIn(file);
    await trouble.during();
    if (trouble.load !== null) throw new DeployError(trouble.load);
  },
  inspectDump: async (/** @type {unknown} */ _ctx, /** @type {string} */ _space, /** @type {string} */ file) => ({ tables: tablesIn(file), longest: 0 }),
  analyzeDatabase: async (/** @type {unknown} */ _ctx, /** @type {string} */ _space, /** @type {Connection} */ { database }) => {
    analyzed.push(`${database} ${envDatabase()}`);
    throw new DeployError("statistik tabel tidak dapat dihitung: sibuk");
  },
  isEmptyTarget: async (/** @type {unknown} */ _ctx, /** @type {string} */ _space, /** @type {Connection} */ { database }) => world.databases[database]?.tables === 0,
};

/** @param {string} [now] */
function context(now = NOW) {
  const { sys } = fakeSystem();
  const { run } = sys;
  const server = fakeServer(env.paths, () => world);
  sys.run = (cmd, args, opts) => server.run(cmd, args, opts?.input ?? "") ?? run(cmd, args, opts);
  sys.httpStatus = async () => (isHealthy(world, "kedai") ? 200 : 0);
  sys.log = (line) => logs.push(line);
  let ms = Date.parse(now);
  sys.now = () => new Date(ms);
  sys.sleep = async (n) => void (ms += n);
  return { paths: spacePaths(env.paths, budi), sys, s3: () => s3.client, dumps: /** @type {any} */ (dumps), healthTimeoutMs: 5_000, stableMs: 0, workerStableMs: 0 };
}

const paths = () => spacePaths(env.paths, budi);
const stored = () => readDatabases(paths());
const only = () => /** @type {Database} */ (stored().find(({ id }) => id === ID));
/** @param {Partial<Database>} [over] @returns {Database} */
const record = (over = {}) => ({
  id: ID, name: "toko", origin: "created", connection: OLD, backup: true, connectionLimit: 15, createdAt: "2026-12-24T00:00:00.000Z", links: [], previous: [], pending: null, ...over,
});
/** @param {Database[]} databases */
const store = (databases) => updateDatabases(context(), () => databases);
function connectStorage() {
  writeBackupConfig(paths(), { endpoint: "https://s3.example.com", bucket: "b", accessKeyId: "a", secretAccessKey: "s", region: "auto", publicKey: keys.publicKey, includeEnv: true, retention: DEFAULT_RETENTION });
}

/** The database toko with three tables, storage, and with `linked` the app kedai that uses it. @param {{ linked?: boolean }} [opts] */
async function shop({ linked = false } = {}) {
  world.databases.toko = { owner: USER, tables: 3 };
  world.users[USER] = { password: PASSWORD, limit: 15 };
  connectStorage();
  if (linked) {
    createAppAccount({ paths: env.paths, sys: context().sys }, "kedai", { space: budi });
    fs.writeFileSync(appPaths(env.paths, "kedai").env, `DB_HOST=127.0.0.1\nDB_DATABASE=toko\nDB_USERNAME=${USER}\nDB_PASSWORD=${PASSWORD}\n`, { mode: 0o600 });
    const archive = makeArchive(env.root, nodeManifest("kedai", { port: 4303 }), NODE_FILES);
    await deploy({ ...context(), paths: env.paths, name: "kedai", sha: "abcdef1", archive, dns: false });
  }
  await store([record({ links: linked ? [{ app: "kedai", variables: VARIABLES }] : [] })]);
  logs = [];
}
const envDatabase = () => (fs.existsSync(appPaths(env.paths, "kedai").env) ? envValue(fs.readFileSync(appPaths(env.paths, "kedai").env, "utf8"), "DB_DATABASE") : undefined);

/** The key of one backup, as the browser makes it. @param {string} [key] */
function fileKeyOf(key = KEY) {
  const header = /** @type {Buffer} */ (s3.objects.get(key)).subarray(0, HEADER_LENGTH);
  const raw = (/** @type {string} */ text) => Buffer.from(text.split("-").slice(2).join("-"), "base64url");
  const privateKey = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), raw(keys.privateKey)]), format: "der", type: "pkcs8" });
  const publicKey = crypto.createPublicKey({ key: { kty: "OKP", crv: "X25519", x: header.subarray(4, 36).toString("base64url") }, format: "jwk" });
  const salt = Buffer.concat([header.subarray(4, 36), raw(keys.publicKey)]);
  return { fileKey: Buffer.from(crypto.hkdfSync("sha256", crypto.diffieHellman({ privateKey, publicKey }), salt, INFO, 32)) };
}

/** Replace a backup by another archive for the same key. @param {Buffer} archive */
async function replaceBackup(archive) {
  const file = path.join(env.root, "ganti");
  fs.writeFileSync(file, archive);
  await encryptFile(file, `${file}.spb`, keys.publicKey);
  s3.objects.set(KEY, fs.readFileSync(`${file}.spb`));
}

const assertClean = () => assert.deepEqual(fs.existsSync(env.paths.backupTmp) ? fs.readdirSync(env.paths.backupTmp) : [], []);
/** Nothing is left of an attempt. */
function assertUntouched() {
  assert.deepEqual([only().connection, only().previous, only().switching ?? null], [OLD, [], null]);
  assert.deepEqual([Object.keys(world.databases), Object.keys(world.users)], [["toko"], [USER]]);
  assertClean();
}

describe("the archive", () => {
  it("tar can read it: the manifest first, then the dump, and nothing else", async () => {
    await shop();
    assert.equal((await backupDatabase(context(), ID)).ok, true);
    const encrypted = path.join(env.root, "a.spb");
    fs.writeFileSync(encrypted, /** @type {Buffer} */ (s3.objects.get(KEY)));
    await decryptFile(encrypted, path.join(env.root, "a.tar.gz"), keys.privateKey);
    const out = path.join(env.root, "out");
    fs.mkdirSync(out);
    const listed = spawnSync("tar", ["-tzf", path.join(env.root, "a.tar.gz")], { encoding: "utf8" });
    assert.deepEqual([listed.stdout, listed.stderr], ["manifest.json\ndump.pgdump\n", ""]);
    assert.equal(spawnSync("tar", ["-xzf", path.join(env.root, "a.tar.gz"), "-C", out]).status, 0);
    const text = fs.readFileSync(path.join(out, "dump.pgdump"));
    assert.equal(text.toString(), textOf(3));
    const manifest = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
    assert.deepEqual(manifest, {
      version: 1,
      kind: "database",
      id: ID,
      name: "toko",
      engine: "postgres",
      server: { product: "postgres", version: "16.4" },
      createdAt: NOW,
      size: 5 * 1024 ** 2,
      dump: { file: "dump.pgdump", format: "pg-archive", bytes: text.length, sha256: crypto.createHash("sha256").update(text).digest("hex"), tables: 3 },
    });
  });

  /** @param {Partial<import("../lib/db-backup.js").Manifest["dump"]>} [over] */
  function sample(over = {}) {
    const file = path.join(env.root, "dump.sql");
    fs.writeFileSync(file, "isi dump");
    const dump = { file: "dump.sql", format: /** @type {const} */ ("sql"), bytes: 8, sha256: crypto.createHash("sha256").update("isi dump").digest("hex"), tables: 1, ...over };
    return { file, manifest: /** @type {any} */ ({ version: 1, kind: "database", id: ID, name: "toko", engine: "mariadb", server: { product: "mariadb", version: "10.11.8" }, createdAt: NOW, dump }) };
  }
  /** @param {AsyncIterable<Buffer>} source */
  const collect = async (source) => {
    const chunks = [];
    for await (const chunk of source) chunks.push(chunk);
    return Buffer.concat(chunks);
  };

  it("a dump that is not what its manifest says ends the upload with an error", async () => {
    for (const over of [{ bytes: 9 }, { bytes: 7 }, { sha256: "0".repeat(64) }]) {
      const { file, manifest } = sample(over);
      await assert.rejects(collect(packed(manifest, file)), /berubah selama diunggah/);
    }
  });

  it("what is not exactly our archive is refused, and leaves no dump", async () => {
    const { file, manifest } = sample();
    const good = await collect(packed(manifest, file));
    const dir = path.join(env.root, "kerja");
    fs.mkdirSync(dir);
    const archive = path.join(env.root, "arsip");
    const open = (/** @type {Buffer} */ content) => (fs.writeFileSync(archive, content), unpack(archive, dir, ID, () => {}));
    /** @param {any} other */
    const withManifest = async (other) => {
      const text = { ...manifest, ...other };
      // packed itself uses the real dump; only the manifest differs.
      return collect(packed({ ...text, dump: { ...manifest.dump, ...other.dump } }, file));
    };
    const made = (/** @type {string[]} */ names, content = "isi dump", /** @type {"link" | "symlink" | null} */ link = null) => {
      const folder = fs.mkdtempSync(path.join(env.root, "tar-"));
      for (const name of names) fs.writeFileSync(path.join(folder, name), name === "manifest.json" ? JSON.stringify(manifest) : content);
      if (link !== null) fs.rmSync(path.join(folder, "dump.sql"));
      if (link === "symlink") fs.symlinkSync("/etc/hostname", path.join(folder, "dump.sql"));
      if (link === "link") fs.linkSync(path.join(folder, "manifest.json"), path.join(folder, "dump.sql"));
      return spawnSync("tar", ["-cz", "-C", folder, ...names]).stdout;
    };
    /** @type {[string, Buffer, RegExp][]} */
    const cases = [
      ["no gzip", Buffer.from("bukan gzip"), /^arsip berisi /],
      ["cut off", good.subarray(0, good.length - 20), /^arsip berisi /],
      ["empty", gzipSync(""), /^arsip berisi /],
      ["an app", made(["dump.sql"]), /^arsip berisi /],
      ["another content", made(["manifest.json", "dump.sql"], "isi lain"), /^cadangan bermasalah: checksum/],
      ["longer than the manifest says", made(["manifest.json", "dump.sql"], "isi dump dan lebih"), /^arsip berisi /],
      ["shorter than the manifest says", made(["manifest.json", "dump.sql"], "isi"), /^arsip berisi /],
      ["a symbolic link", made(["manifest.json", "dump.sql"], "", "symlink"), /^arsip berisi /],
      ["a hard link", made(["manifest.json", "dump.sql"], "", "link"), /^arsip berisi /],
      ["one file more", made(["manifest.json", "dump.sql", "lain"]), /^arsip berisi berkas lain/],
      ["another id", await withManifest({ id: OTHER_ID }), /^cadangan bermasalah: isinya milik database lain/],
      ["a newer version", await withManifest({ version: 2 }), /versi Shiplite yang lebih baru/],
      ["another kind", await withManifest({ kind: "app" }), /^daftar isi backup rusak/],
      ["another engine", await withManifest({ engine: "postgres" }), /^daftar isi backup rusak/],
      ["a time with a command", await withManifest({ createdAt: "2026\n12" }).catch(() => Buffer.alloc(0)), /^(daftar isi backup rusak|arsip berisi)/],
    ];
    for (const [name, content, message] of cases) {
      await assert.rejects(open(content), (/** @type {Error} */ error) => (assert.match(error.message, message, name), true), name);
      assert.deepEqual(fs.readdirSync(dir), [], name);
    }
    assert.equal(fs.readFileSync((await open(made(["manifest.json", "dump.sql"]))).file, "utf8"), "isi dump", "an archive of tar itself works");
  });
});

describe("backup", () => {
  it("records the result, shows it, and leaves nothing behind", async () => {
    await shop();
    const result = await backupDatabase(context(), ID);
    assert.deepEqual({ ...result, bytes: 0 }, { at: NOW, ok: true, key: KEY, bytes: 0, warnings: ["satu peringatan"], error: null, lastSuccessAt: NOW, name: "toko" });
    assert.equal(result.bytes, s3.objects.get(KEY)?.length);
    assert.deepEqual([...s3.objects.keys()], [KEY]);
    assert.ok(!KEY.includes("toko/"), "the name is not in the key");
    assertClean();
    const { databases, lastRun } = readBackupState(paths());
    assert.equal(databases?.[ID]?.key, KEY);
    assert.equal(lastRun, null, "one database is not a run of the space");
    assert.equal(get(context(), ID).lastBackup?.key, KEY);
    assert.deepEqual(overview({ ...context(), paths: env.paths }).databases.map(({ lastBackup }) => lastBackup), [{ ok: true, at: NOW }]);
    assert.ok(!logs.join("\n").includes(PASSWORD));
  });

  it("a dump that fails is no success: no object, and the last success stays known", async () => {
    await shop();
    await backupDatabase(context(), ID);
    trouble.dump.toko = "database tidak dapat dicadangkan: prosesnya berhenti di tengah jalan.";
    const failed = await backupDatabase(context("2026-12-25T03:00:00.000Z"), ID);
    assert.deepEqual([failed.ok, failed.key, failed.error, failed.lastSuccessAt], [false, null, trouble.dump.toko, NOW]);
    assert.deepEqual([...s3.objects.keys()], [KEY]);
    assertClean();
  });

  it("needs 1.2 times the size of the database on the disk, and says the numbers", async () => {
    await shop();
    trouble.size = 100 * 1024 ** 3;
    mock.method(fs, "statfsSync", () => ({ bavail: 110 * 1024 ** 2, bsize: 1024 }));
    const { error } = await backupDatabase(context(), ID);
    assert.equal(error, "ruang disk tidak cukup untuk mencadangkan database: perlu 120,2 GB (1,2 × ukuran database 100,0 GB, ditambah 200 MB yang tetap kosong), tersedia 110,0 GB. Kosongkan disk server");
    assert.equal(s3.objects.size, 0);
    trouble.size = 90 * 1024 ** 3;
    assert.equal((await backupDatabase(context(), ID)).ok, true);
    // A small one also on a disk that is almost full.
    trouble.size = 1024 ** 2;
    mock.method(fs, "statfsSync", () => ({ bavail: 3 * 1024, bsize: 1024 }));
    assert.equal((await backupDatabase(context(), ID)).ok, true);
  });

  it("text can be larger than the database: MariaDB needs twice its size", async () => {
    await shop();
    trouble.size = 100 * 1024 ** 3;
    mock.method(fs, "statfsSync", () => ({ bavail: 190 * 1024 ** 2, bsize: 1024 }));
    await store([record({ connection: { ...OLD, engine: "mariadb", port: 3306 } })]);
    assert.match((await backupDatabase(context(), ID)).error ?? "", /perlu 200,2 GB \(2 × ukuran database 100,0 GB, ditambah 200 MB yang tetap kosong\)/);
  });

  it("a dump that uses up the disk after all is stopped, and leaves nothing", async () => {
    await shop();
    let free = 1024 ** 2;
    mock.method(fs, "statfsSync", () => ({ bavail: free, bsize: 1024 }));
    const ctx = context();
    ctx.dumps = {
      ...dumps,
      dumpDatabase: async (/** @type {any[]} */ ...[, , , file, { signal }]) => {
        fs.writeFileSync(file, "sebagian");
        free = 150 * 1024;
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      },
    };
    const { ok, error } = await backupDatabase(ctx, ID);
    assert.deepEqual([ok, error], [false, "pencadangan dihentikan sebelum disk server penuh: tersisa 150 MB, padahal 200 MB harus tetap kosong. Kosongkan disk server"]);
    assert.equal(s3.objects.size, 0);
    assertClean();
  });

  it("a state that cannot be read is set aside and named, not written over as if there was none", async () => {
    await shop();
    const file = paths().backupState;
    const aside = () => fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith("backup-state.json.rusak-"));
    // The first run of a space has none, which is no damage.
    fs.rmSync(file, { force: true });
    await runSpaceBackup(context());
    assert.deepEqual(aside(), []);
    for (const [at, text] of /** @type {const} */ ([["2026-12-25T03:00:00.000Z", '{"apps": {}, "removedDatabases": [{"id": "dsisa'], ["2026-12-26T03:00:00.000Z", "[]"]])) {
      fs.writeFileSync(file, text, { mode: 0o644 });
      logs = [];
      await runSpaceBackup(context(at));
      const kept = path.join(path.dirname(file), aside().at(-1) ?? "");
      assert.deepEqual([fs.readFileSync(kept, "utf8"), fs.statSync(kept).mode & 0o777], [text, 0o600]);
      assert.match(logs.join("\n"), /^! Catatan cadangan rusak.*backup-state\.json\.rusak-2026-12-2/m);
      assert.equal(readBackupState(paths()).databases?.[ID]?.ok, true);
    }
    assert.equal(aside().length, 2);
  });

  it("unfinished uploads are cleaned up only for databases of this space", async () => {
    await shop();
    writeBackupState(paths(), { lastRun: null, apps: {}, removedDatabases: [{ id: OTHER_ID, name: "arsip", engine: "postgres", removedAt: NOW }] });
    const keyOf = (/** @type {string} */ id) => KEY.replace(ID, id);
    /** @type {string[]} */
    const taken = [];
    const abortUploads = async (/** @type {string} */ prefix, /** @type {number} */ _age, /** @type {(key: string) => boolean} */ isOurs) => {
      // The client of a space gives the whole key; storageClient takes its folder off.
      taken.push(...[ID, OTHER_ID, "dlama0001"].map(keyOf).filter((key) => prefix.endsWith("databases/") && isOurs(prefix.slice(0, -"databases/".length) + key)));
      return 0;
    };
    await runSpaceBackup({ ...context(), s3: () => ({ ...s3.client, abortUploads }) });
    assert.deepEqual(taken, [ID, OTHER_ID].map(keyOf));
  });

  it("a look at the disk that fails is skipped", async () => {
    await shop();
    let looks = 0;
    mock.method(fs, "statfsSync", () => {
      if (looks++ === 2) throw new Error("EIO");
      return { bavail: 1024 ** 2, bsize: 1024 };
    });
    const ctx = context();
    ctx.dumps = {
      ...dumps,
      dumpDatabase: async (/** @type {any[]} */ ...args) => {
        looks = 2;
        while (looks < 4) await new Promise((resolve) => setTimeout(resolve, 50));
        return /** @type {any} */ (dumps.dumpDatabase)(...args);
      },
    };
    assert.deepEqual([(await backupDatabase(ctx, ID)).ok, looks >= 4], [true, true]);
  });

  it("who takes the backup lock removes every dump that a killed run left, also in the folder of a job; other folders keep their day", async () => {
    await shop();
    const { backupTmp } = env.paths;
    const names = [`${ID}-AbC123`, `job-20261224160945-8c9696/${ID}-xYz789`, `restore-${ID}-AbC123`, "toko-AbC123", "job-20261224160945-8c9696/restore-x-AbC123"];
    const make = () => names.forEach((name) => fs.mkdirSync(path.join(backupTmp, name), { recursive: true }));
    const left = () => names.filter((name) => fs.existsSync(path.join(backupTmp, name)));
    fs.mkdirSync(backupTmp, { recursive: true });
    make();
    assert.equal((await backupDatabase(context(), ID)).ok, true);
    assert.deepEqual(left(), names.slice(2));
    // Also for a run in the folder of its own job.
    make();
    const ctx = context();
    const work = path.join(backupTmp, "job-20261224170000-aaaaaa");
    assert.equal((await backupDatabase({ ...ctx, paths: { ...ctx.paths, backupTmp: work } }, ID)).ok, true);
    assert.deepEqual(left(), names.slice(2));
    // When the nightly unit has ended, however that was; not beside a run that goes on.
    make();
    const free = holdLock(env.paths.backupLock, "backup");
    await afterBackup(context());
    assert.equal(left().length, names.length);
    free();
    await afterBackup(context());
    assert.deepEqual([left(), fs.existsSync(env.paths.backupLock)], [names.slice(2), false]);
  });

  it("the database that waited longest goes first", async () => {
    await shop();
    const ids = [ID, OTHER_ID, "dbaru0001"];
    await store(ids.map((id) => record({ id, name: id, connection: { ...OLD, database: id } })));
    const result = (/** @type {string} */ at) => ({ at, ok: false, key: null, bytes: null, warnings: [], error: "x", lastSuccessAt: null });
    writeBackupState(paths(), { lastRun: null, apps: {}, databases: { [ID]: result("2026-12-23T00:00:00.000Z"), [OTHER_ID]: result("2026-12-22T00:00:00.000Z") } });
    const { databases } = await runSpaceBackup(context());
    assert.deepEqual(Object.values(databases).map(({ name }) => name), ["dbaru0001", OTHER_ID, ID]);
  });

  /**
   * Nights of the space with the apps kedai and warung and the databases toko and arsip, in which `large` takes up all the
   * time that is left: what the state says at that moment is all that stays.
   * @param {string} large
   * @param {{ withDatabases?: boolean }} [options]
   * @returns {Promise<string[][]>} per night what was stored
   */
  async function cutOff(large, { withDatabases = true } = {}) {
    await shop();
    await store(!withDatabases ? [] : [record(), record({ id: OTHER_ID, name: "arsip", connection: { ...OLD, database: "arsip" } })]);
    for (const [name, port] of /** @type {const} */ ([["kedai", 4303], ["warung", 4304]])) {
      createAppAccount({ paths: env.paths, sys: context().sys }, name, { space: budi });
      fs.writeFileSync(appPaths(env.paths, name).env, "A=1\n", { mode: 0o600 });
      const ctx = context();
      ctx.sys.httpStatus = async () => 200;
      const archive = makeArchive(env.root, nodeManifest(name, { port }), NODE_FILES);
      await deploy({ ...ctx, paths: env.paths, name, sha: "abcdef1", archive, dns: false });
    }
    const nights = [];
    for (const day of [24, 25, 26, 27]) {
      /** @type {string[]} */
      const saved = [];
      /** @type {string | null} */
      let state = null;
      const uploadStream = async (/** @type {string} */ key, /** @type {any} */ body) => {
        const name = key.split("/").at(-2) ?? "";
        if (state === null && name === large) state = fs.existsSync(paths().backupState) ? fs.readFileSync(paths().backupState, "utf8") : "{}";
        if (state !== null) throw new Error("terputus");
        saved.push(name);
        return s3.client.uploadStream(key, body);
      };
      const ctx = context(`2026-12-${day}T03:00:00.000Z`);
      const { now } = ctx.sys;
      let passed = 0;
      ctx.sys.now = () => new Date(now().getTime() + (passed += 1_000));
      await runSpaceBackup({ ...ctx, s3: () => ({ ...s3.client, uploadStream }) });
      assert.ok(state !== null, `${large} had its turn on night ${day}`);
      fs.writeFileSync(paths().backupState, state);
      nights.push(saved);
    }
    return nights;
  }

  it("an app that takes up every night does not keep the apps behind it from theirs, also where there is no database", async () => {
    assert.deepEqual(await cutOff("kedai", { withDatabases: false }), [[], ["warung"], ["warung"], ["warung"]]);
    assert.deepEqual(Object.keys(readBackupState(paths()).apps), ["warung"]);
    // After a whole night there is nothing to remember.
    await runSpaceBackup(context("2026-12-28T03:00:00.000Z"));
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(paths().backupState, "utf8"))).sort(), ["apps", "lastRun"]);
  });

  it("a backup of one app by hand leaves nothing about turns behind", async () => {
    await cutOff("kedai", { withDatabases: false });
    fs.rmSync(paths().backupState);
    await runBackup({ ...context(), paths: env.paths }, { app: "warung" });
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(paths().backupState, "utf8"))).sort(), ["apps", "lastRun"]);
  });

  it("a database that takes up every night does not keep the others from theirs, nor the apps", async () => {
    const nights = await cutOff(ID);
    assert.deepEqual(nights.map((saved) => saved.toSorted()), [["kedai", "warung"], [OTHER_ID, "kedai", "warung"], [OTHER_ID, "kedai", "warung"], [OTHER_ID, "kedai", "warung"]]);
    // It is no result: nobody is told that there was one.
    const state = readBackupState(paths());
    assert.deepEqual([Object.keys(state.databases ?? {}), Object.keys(state.apps).sort()], [[OTHER_ID], ["kedai", "warung"]]);
    assert.ok(!JSON.stringify([backupOverview(context()), overview(context())]).includes("attempts"));
    // After a whole night there is nothing to remember.
    await runSpaceBackup(context("2026-12-28T03:00:00.000Z"));
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(paths().backupState, "utf8"))).sort(), ["apps", "databases", "lastRun"]);
  });

  it("an app that takes up every night does not keep the databases from theirs, nor the other apps", async () => {
    const all = [ID, OTHER_ID, "warung"].sort();
    assert.deepEqual((await cutOff("kedai")).map((saved) => saved.toSorted()), [[], all, all, all]);
  });

  it("a night that did not get the lock is a failure that shows, until the next run", async () => {
    await shop();
    const night = (/** @type {string} */ now) => backupAllSpaces({ ...context(now), paths: env.paths }, { waitMs: 0 });
    assert.equal(await night("2026-12-24T03:00:00.000Z"), true, logs.join("\n"));
    const free = holdLock(env.paths.backupLock, "restore");
    assert.equal(await night("2026-12-25T03:00:00.000Z"), false);
    free();
    const status = () => /** @type {any} */ (backupOverview(context())).lastRun;
    assert.deepEqual(Object.keys(status()), ["at", "ok"]);
    assert.equal(status().ok, false);
    // A backup of one database is not the run of the space.
    await backupDatabase(context(), ID);
    assert.equal(status().ok, false);
    assert.equal(await night("2026-12-26T03:00:00.000Z"), true);
    assert.equal(status().ok, true);
    assert.deepEqual(fs.readdirSync(path.dirname(paths().backupState)).filter((name) => name.includes("missed")), []);
  });

  it("a missed night that cannot be written down does not keep the next space from its turn", async () => {
    await shop();
    await createSpace({ paths: env.paths, sys: context().sys }, { name: "Sari", limits: null }).then(({ id }) => fs.copyFileSync(paths().backupConfig, spacePaths(env.paths, id).backupConfig));
    fs.mkdirSync(`${paths().backupState}.missed`, { recursive: true });
    const free = holdLock(env.paths.backupLock, "restore");
    assert.equal(await backupAllSpaces({ ...context(), paths: env.paths }, { waitMs: 0 }), false);
    free();
    const log = logs.join("\n");
    assert.match(log, new RegExp(`^! Malam yang terlewat di ruang ${budi} tidak dapat dicatat: `, "m"));
    assert.match(log, /^✗ Ruang "Budi": .*\n[^]*^✗ Ruang "Sari": /m);
  });

  it("a run of the space has its databases, also without apps; one that fails does not stop the next", async () => {
    await shop();
    world.databases.arsip = { owner: USER, tables: 1 };
    const more = (/** @type {string} */ id, /** @type {string} */ name, over = {}) => record({ id, name, connection: { ...OLD, database: name }, ...over });
    await store([record(), more(OTHER_ID, "arsip"), more("dtanpa001", "tanpa", { backup: false }), more("dluar0001", "luar", { origin: "connected", connection: OUTSIDE, connectionLimit: null })]);
    trouble.dump.toko = "tidak dapat";
    const { apps, databases, problem } = await runSpaceBackup(context());
    assert.deepEqual([apps, problem], [{}, null]);
    assert.deepEqual(Object.entries(databases).map(([id, { ok, name }]) => [id, ok, name]), [[ID, false, "toko"], [OTHER_ID, true, "arsip"], ["dluar0001", true, "luar"]]);
    assert.equal(readBackupState(paths()).lastRun?.ok, false);
    assert.ok(logs.includes("✗ database toko: tidak dapat"));
    // Everything that would be lost with the space: not the one of somebody else.
    trouble.dump = {};
    await store([more("dtanpa001", "tanpa", { backup: false }), more("dluar0001", "luar", { origin: "connected", connection: OUTSIDE, connectionLimit: null, backup: false })]);
    assert.deepEqual(Object.keys((await runSpaceBackup(context(), { everything: true })).databases), ["dtanpa001"]);
    assert.deepEqual(Object.keys(readBackupState(paths()).databases ?? {}), ["dluar0001", "dtanpa001"], "of those that are gone nothing is reported");
  });

  it("the nightly run covers a space with only databases, and fails when one fails", async () => {
    await shop();
    const night = () => backupAllSpaces({ ...context(), paths: env.paths }, { waitMs: 0 });
    assert.equal(await night(), true, logs.join("\n"));
    assert.ok(s3.objects.has(KEY));
    trouble.dump.toko = "tidak dapat";
    assert.equal(await night(), false);
  });

  it("a list that cannot be read is a failure, not a night without databases", async () => {
    await shop();
    fs.writeFileSync(paths().databases, "{rusak");
    const { problem } = await runSpaceBackup(context());
    assert.ok(problem);
    assert.equal(readBackupState(paths()).lastRun?.ok, false);
    assert.equal(/** @type {any} */ (backupOverview(context())).configured, true);
  });

  it("retention per database; those of a removed one stay", async () => {
    await shop();
    const day = (/** @type {string} */ id, /** @type {number} */ n) => `databases/${id}/${new Date(Date.parse(NOW) - n * 86_400_000).toISOString().slice(0, 19).replace(/:/g, "-")}Z.tar.gz.spb`;
    for (let n = 1; n < 300; n += 1) for (const id of [ID, "dhilang01"]) s3.objects.set(day(id, n), Buffer.alloc(1));
    await backupDatabase(context(), ID);
    const count = (/** @type {string} */ id) => [...s3.objects.keys()].filter((key) => key.includes(id)).length;
    assert.ok(count(ID) < 29 && count(ID) >= 14, `${count(ID)}`);
    assert.equal(count("dhilang01"), 299);
  });

  it("an old backup that cannot be deleted is a warning", async () => {
    await shop();
    s3.client.listObjects = async () => {
      throw new Error("tidak boleh membaca daftar");
    };
    const result = await backupDatabase(context(), ID);
    assert.deepEqual([result.ok, result.warnings.length], [true, 2]);
  });

  it("the state can be read without the new fields, and keeps them", async () => {
    writeBackupState(paths(), { lastRun: null, apps: {} });
    assert.deepEqual(readBackupState(paths()), { lastRun: null, apps: {} });
    const removed = [{ id: ID, name: "toko", engine: /** @type {const} */ ("postgres"), removedAt: NOW }];
    writeBackupState(paths(), { lastRun: null, apps: {}, removedDatabases: removed });
    connectStorage();
    await runSpaceBackup(context());
    assert.deepEqual(readBackupState(paths()).removedDatabases, removed);
  });
});

describe("list, header, verify and health", () => {
  it("only for ids of this space", async () => {
    await shop();
    await backupDatabase(context(), ID);
    s3.objects.set(`databases/${ID}/catatan.txt`, Buffer.alloc(1));
    assert.deepEqual((await listDatabaseBackups(context(), ID)).map(({ key }) => key), [KEY]);
    assert.equal(await databaseHeader(context(), ID, KEY), s3.objects.get(KEY)?.subarray(0, HEADER_LENGTH).toString("base64"));
    await assert.rejects(databaseHeader(context(), ID, KEY.replace(ID, OTHER_ID)), /bukan milik database tersebut/);
    for (const work of [listDatabaseBackups(context(), OTHER_ID), databaseHeader(context(), OTHER_ID, KEY), verifyDatabaseBackup(context(), OTHER_ID, KEY, fileKeyOf())]) {
      await assert.rejects(work, NotFoundError);
    }
  });

  it("verify opens it without a database; what is wrong begins like that of an app", async () => {
    await shop();
    await backupDatabase(context(), ID);
    const before = structuredClone(world);
    const { manifest } = await verifyDatabaseBackup(context(), ID, KEY, fileKeyOf());
    assert.equal(manifest.dump.tables, 3);
    assert.equal((await verifyDatabaseBackup(context(), ID, "latest", keys.privateKey)).key, KEY);
    assert.deepEqual(world, before);
    await assert.rejects(verifyDatabaseBackup(context(), ID, KEY, { fileKey: crypto.randomBytes(32) }), /^Error: tidak dapat dibuka: /);
    await assert.rejects(verifyDatabaseBackup(context(), ID, "latest", fileKeyOf()), /bukan milik database tersebut/);
    const ctx = context();
    ctx.dumps = { ...dumps, inspectDump: async () => ({ tables: 2, longest: 0 }) };
    await assert.rejects(verifyDatabaseBackup(ctx, ID, KEY, fileKeyOf()), /^Error: cadangan bermasalah: /);
    ctx.dumps = { ...dumps, inspectDump: async () => Promise.reject(new DeployError("isi cadangan tidak lengkap: baris penutupnya tidak ada")) };
    await assert.rejects(verifyDatabaseBackup(ctx, ID, KEY, fileKeyOf()), /^Error: cadangan bermasalah: /);
    ctx.dumps = { ...dumps, inspectDump: async () => Promise.reject(new DeployError("RAM untuk pekerjaan ini habis.")) };
    await assert.rejects(verifyDatabaseBackup(ctx, ID, KEY, fileKeyOf()), /^DeployError: RAM/);
    assertClean();
  });

  it("health: the planned ones of the spaces of the caller, with storage", async () => {
    const ask = (/** @type {(string | null)[]} */ spaces) => databaseHealth({ ...context(), paths: env.paths, spaces }).backups;
    assert.deepEqual(ask([null]), []);
    await shop();
    const never = { space: budi, id: ID, name: "toko", ok: null, at: null, lastSuccessAt: null, error: null };
    assert.deepEqual([ask([null]), ask([budi]), ask(["main"])], [[never], [never], []]);
    await backupDatabase(context(), ID);
    trouble.dump.toko = "tidak dapat";
    await backupDatabase(context("2026-12-25T03:00:00.000Z"), ID);
    assert.deepEqual(ask([budi]), [{ ...never, ok: false, at: "2026-12-25T03:00:00.000Z", lastSuccessAt: NOW, error: "tidak dapat" }]);
    await store([record({ backup: false })]);
    assert.deepEqual(ask([budi]), []);
    await store([record()]);
    fs.rmSync(paths().backupConfig);
    assert.deepEqual(ask([budi]), []);
  });
});

describe("restore", () => {
  /** A backup with three tables, of a database that has seven now. */
  async function backedUp(opts = { linked: true }) {
    await shop(opts);
    await backupDatabase(context(), ID);
    /** @type {any} */ (world.databases.toko).tables = 7;
    logs = [];
  }

  it("into a new database, which the apps then use; the old one is kept", async () => {
    await backedUp();
    await restoreDatabase(context(), ID, KEY, fileKeyOf(), null, { actor: "budi" });
    const { connection, previous, name } = only();
    assert.deepEqual([name, connection.database, previous[0]?.connection], ["toko", "toko_2", OLD]);
    assert.deepEqual([world.databases.toko_2?.tables, world.databases.toko?.tables], [3, 7]);
    assert.deepEqual([envDatabase(), databaseOf(world, "kedai"), isHealthy(world, "kedai")], ["toko_2", "toko_2", true]);
    assert.deepEqual(analyzed, ["toko_2 toko"], "before an app uses it, and a failure of that is no failure of the restore");
    assertClean();
    for (const secret of [PASSWORD, connection.password]) assert.ok(!logs.join("\n").includes(secret));
    // Again: named after the first one, not after the last restore.
    await restoreDatabase(context(), ID, KEY, fileKeyOf(), null);
    assert.equal(only().connection.database, "toko_3");
  });

  it("after a restore or a removal the space is measured, but not for a database on another server", async () => {
    await backedUp({ linked: false });
    /** @type {string[]} */
    let units = [];
    const watched = () => {
      const ctx = context();
      const { run } = ctx.sys;
      ctx.sys.run = (cmd, args, opts) => (args.includes("measure") ? (units.push(args.slice(-3).join(" ")), { status: 0, stdout: "", stderr: "" }) : run(cmd, args, opts));
      return ctx;
    };
    const taken = () => {
      const before = units;
      units = [];
      return before;
    };
    await restoreDatabase(watched(), ID, KEY, fileKeyOf(), null);
    assert.deepEqual(taken(), [], "never measured, no quota");
    const file = path.join(env.paths.spacesState, budi, "disk.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ diskMb: 5, at: NOW }));
    const once = [`space measure ${budi}`];
    await restoreDatabase(watched(), ID, KEY, fileKeyOf(), null);
    assert.deepEqual(taken(), once);
    await removeWithBackup(watched(), { id: ID, name: "toko", withoutBackup: false });
    assert.deepEqual(taken(), once);
    await restoreRemoved(watched(), ID, KEY, fileKeyOf(), "toko-baru");
    assert.deepEqual(taken(), once);
    await store([record({ origin: "connected", connectionLimit: null, connection: { ...OLD, host: "db.example.test" } })]);
    await removeWithBackup(watched(), { id: ID, name: "toko", withoutBackup: true });
    assert.deepEqual(taken(), []);
  });

  it("refused at 100% of the disk quota before the backup is fetched, also as a new database; without a quota nothing is measured", async () => {
    await backedUp({ linked: false });
    createAppAccount({ paths: env.paths, sys: context().sys }, "kedai", { space: budi });
    const quota = (/** @type {{ memoryMb: number, diskMb: number } | null} */ limits) => {
      const list = JSON.parse(fs.readFileSync(env.paths.spaces, "utf8"));
      list.spaces.find((/** @type {{ id: string }} */ { id }) => id !== "main").limits = limits;
      fs.writeFileSync(env.paths.spaces, JSON.stringify(list));
    };
    let measured = 0;
    const watched = () => {
      const ctx = context();
      const { run } = ctx.sys;
      ctx.sys.run = (cmd, args, opts) => (args.includes("du") ? (measured++, { status: 0, stdout: `${500 * 1024}\ttotal\n`, stderr: "" }) : run(cmd, args, opts));
      return ctx;
    };
    const full = /^DeployError: jatah disk habis: terpakai 500 MB dari jatah 500 MB/;
    const never = { ...watched(), s3: () => /** @type {any} */ ({}) }; // nothing can be asked of it
    const key = fileKeyOf();
    quota({ memoryMb: 200, diskMb: 500 });
    await assert.rejects(restoreDatabase(never, ID, KEY, key, null), full);
    assertUntouched();
    quota(null);
    measured = 0;
    await restoreDatabase(watched(), ID, KEY, key, null);
    assert.equal(measured, 0);
    // Of a database that was removed.
    await removeWithBackup(watched(), { id: ID, name: "toko", withoutBackup: false });
    quota({ memoryMb: 200, diskMb: 500 });
    await assert.rejects(restoreRemoved(never, ID, KEY, key, "toko-baru"), full);
    assert.deepEqual(stored(), []);
    quota(null);
    measured = 0;
    await restoreRemoved(watched(), ID, KEY, fileKeyOf(), "toko-baru");
    assert.equal(measured, 0);
    assertClean();
  });

  it("a wrong key or a damaged backup: no database is made", async () => {
    await backedUp();
    await assert.rejects(restoreDatabase(context(), ID, KEY, { fileKey: crypto.randomBytes(32) }, null), /tidak dapat dibuka/);
    await replaceBackup(gzipSync("lain").subarray(0, 12));
    await assert.rejects(verifyDatabaseBackup(context(), ID, KEY, fileKeyOf()), /^Error: arsip berisi /);
    await replaceBackup(gzipSync("lain"));
    await assert.rejects(restoreDatabase(context(), ID, KEY, fileKeyOf(), null), /arsip berisi/);
    assertUntouched();
    assert.equal(envDatabase(), "toko");
  });

  it("loading that fails: the new database goes, and .env was never touched", async () => {
    await backedUp();
    const env1 = fs.statSync(appPaths(env.paths, "kedai").env).mtimeMs;
    trouble.load = "cadangan tidak dapat dimasukkan ke database: Ruang disk habis.";
    await assert.rejects(restoreDatabase(context(), ID, KEY, fileKeyOf(), null), /Ruang disk habis/);
    assertUntouched();
    assert.equal(fs.statSync(appPaths(env.paths, "kedai").env).mtimeMs, env1);
  });

  it("an app that does not run with it: everything is as it was", async () => {
    await backedUp();
    world.sick.kedai = ["toko_2"];
    await assert.rejects(restoreDatabase(context(), ID, KEY, fileKeyOf(), null), /Nilai lama dikembalikan/);
    assertUntouched();
    assert.deepEqual([envDatabase(), isHealthy(world, "kedai")], ["toko", true]);
  });

  it("holds no lock of an app or of the backups while the database is filled", async () => {
    await backedUp();
    /** @type {boolean[]} */
    const held = [];
    trouble.during = () => held.push(...[appPaths(env.paths, "kedai").lock, env.paths.backupLock].map((file) => fs.existsSync(file)));
    await restoreDatabase(context(), ID, KEY, fileKeyOf(), null);
    assert.deepEqual(held, [false, false]);
    const free = holdLock(env.paths.backupLock, "backup");
    await assert.rejects(restoreDatabase(context(), ID, KEY, fileKeyOf(), null), /pencadangan sedang berjalan; coba lagi nanti/);
    free();
  });

  it("a small archive with contents that do not fit on the disk is refused before it is unpacked", async () => {
    await backedUp();
    await replaceBackup(gzipSync(Buffer.alloc(40 * 1024 ** 2)));
    mock.method(fs, "statfsSync", () => ({ bavail: 30 * 1024, bsize: 1024 }));
    const message = /ruang disk tidak cukup untuk membuka cadangan: isinya lebih dari 15 MB, tersedia 30 MB/;
    await assert.rejects(verifyDatabaseBackup(context(), ID, KEY, fileKeyOf()), message);
    await assert.rejects(restoreDatabase(context(), ID, KEY, fileKeyOf(), null), message);
    assertUntouched();
  });

  it("needs room for the dump and the new database", async () => {
    await backedUp();
    s3.objects.clear();
    trouble.size = 40 * 1024 ** 3;
    await backupDatabase(context(), ID);
    mock.method(fs, "statfsSync", () => ({ bavail: 30 * 1024 ** 2, bsize: 1024 }));
    await assert.rejects(restoreDatabase(context(), ID, KEY, fileKeyOf(), null), /ruang disk tidak cukup untuk memulihkan database: perlu 41,2 GB \(isi cadangan 1 MB, database baru sekitar 40,0 GB, catatan transaksi 1,0 GB, ditambah 200 MB yang tetap kosong\), tersedia 30,0 GB/);
    assertUntouched();
  });

  it("is refused in a frozen space", async () => {
    await backedUp();
    await setFrozen({ paths: env.paths, sys: context().sys }, budi, true, () => {});
    await assert.rejects(restoreDatabase(context(), ID, KEY, fileKeyOf(), null), /sedang dibekukan/);
    assert.equal((await backupDatabase(context(), ID)).ok, true, "a backup is not");
  });

  it("a connected one needs an empty target of its own kind, and gets no new database", async () => {
    await backedUp({ linked: false });
    world.databases.luar = { owner: "pemilik", tables: 7 };
    await store([record({ origin: "connected", connection: OUTSIDE, connectionLimit: null })]);
    const restore = (/** @type {Connection | null} */ target) => restoreDatabase(context(), ID, KEY, fileKeyOf(), target);
    await assert.rejects(restore(null), /isi koneksi database kosong/);
    await assert.rejects(restore({ ...OUTSIDE, user: "lain" }), /sedang memakai database itu/);
    await assert.rejects(restore({ ...TARGET, engine: "mariadb" }), /jenis database tujuan harus sama/);
    world.databases.luar_baru = { owner: "pemilik", tables: 1 };
    const downloadTo = s3.client.downloadTo.bind(s3.client);
    s3.client.downloadTo = async () => assert.fail("nothing is downloaded for a database that is not empty");
    await assert.rejects(restore(TARGET), /sudah berisi tabel/);
    const target = /** @type {any} */ (world.databases.luar_baru);
    target.tables = 0;
    s3.client.downloadTo = async (key, file) => {
      target.tables = 2; // somebody uses it meanwhile
      return downloadTo(key, file);
    };
    await assert.rejects(restore(TARGET), /sudah berisi tabel/);
    assert.deepEqual([target.tables, only().connection, only().switching ?? null], [2, OUTSIDE, null]);
    s3.client.downloadTo = downloadTo;
    target.tables = 0;
    // Its data is not on this server, so the disk quota of the space says nothing about it.
    const list = JSON.parse(fs.readFileSync(env.paths.spaces, "utf8"));
    list.spaces.find((/** @type {{ id: string }} */ { id }) => id === budi).limits = { memoryMb: 200, diskMb: 500 };
    fs.writeFileSync(env.paths.spaces, JSON.stringify(list));
    createAppAccount({ paths: env.paths, sys: context().sys }, "kedai", { space: budi });
    const ctx = context();
    const { run } = ctx.sys;
    ctx.sys.run = (cmd, args, opts) => (args.includes("du") ? { status: 0, stdout: `${500 * 1024}\ttotal\n`, stderr: "" } : run(cmd, args, opts));
    await restoreDatabase(ctx, ID, KEY, fileKeyOf(), TARGET);
    assert.deepEqual([only().connection, only().previous[0]?.connection, world.databases.luar_baru?.tables], [TARGET, OUTSIDE, 3]);
    assert.deepEqual(Object.keys(world.databases), ["toko", "luar", "luar_baru"]);
    await store([record()]);
    await assert.rejects(restore(TARGET), /koneksi tujuan tidak dipakai/);
  });

  it("a target that Shiplite has already is refused after the login, and again when it was taken meanwhile", async () => {
    await backedUp({ linked: false });
    world.databases.luar = { owner: "pemilik", tables: 7 };
    world.databases.luar_baru = { owner: "pemilik", tables: 0 };
    const lent = record({ id: OTHER_ID, name: "segar", connection: TARGET });
    const own = record({ origin: "connected", connection: OUTSIDE, connectionLimit: null });
    await store([own, lent]);
    const taken = /^DeployError: database itu sudah dikelola Shiplite di server ini; pakai database lain$/;
    const restore = () => restoreDatabase(context(), ID, KEY, fileKeyOf(), TARGET);
    const downloadTo = s3.client.downloadTo.bind(s3.client);
    s3.client.downloadTo = async () => assert.fail("nothing is downloaded for it");
    await assert.rejects(restore(), taken);
    assert.equal(only().connection.database, "luar");
    await updateDatabases({ ...context(), paths: env.paths }, () => [lent]);
    await store([own]);
    await assert.rejects(restore(), taken, "in another space");
    // Without a login it is not said.
    /** @type {any} */ (world.databases.luar_baru).tables = 1;
    await assert.rejects(restore(), /sudah berisi tabel/);
    /** @type {any} */ (world.databases.luar_baru).tables = 0;
    await updateDatabases({ ...context(), paths: env.paths }, () => []);
    s3.client.downloadTo = async (key, file) => {
      await updateDatabases({ ...context(), paths: env.paths }, () => [lent]);
      return downloadTo(key, file);
    };
    await assert.rejects(restore(), taken);
    assert.deepEqual([only().connection, only().switching ?? null, world.databases.luar_baru?.tables], [OUTSIDE, null, 0]);
    assertClean();
  });

  it("killed while the database is filled: the next night drops it", async () => {
    await backedUp();
    const maker = { pid: 999_999_999, start: 1 };
    const next = { ...OLD, database: "toko_2", user: "u_ddddeeeeffff" };
    world.databases.toko_2 = { owner: next.user, tables: 2 };
    world.users[next.user] = { password: PASSWORD, limit: 15 };
    await store([{ ...only(), switching: { ...next, maker, kind: "restore", made: true } }]);
    await pruneDatabases(context());
    assertUntouched();
  });
});

describe("removing", () => {
  const args = { id: ID, name: "toko", withoutBackup: false };
  const remove = (over = {}) => removeWithBackup(context(), { ...args, ...over });

  it("a last backup first, then it can be restored as a new one under another id", async () => {
    await shop();
    await remove();
    assert.deepEqual([stored(), world.databases], [[], {}]);
    const removed = { id: ID, name: "toko", engine: "postgres", removedAt: NOW };
    assert.deepEqual(/** @type {any} */ (backupOverview(context())).removed, [removed]);
    assert.deepEqual((await listDatabaseBackups(context(), ID)).map(({ key }) => key), [KEY]);
    await verifyDatabaseBackup(context(), ID, KEY, fileKeyOf());

    // Before the job starts: not every name for people can be that of a database on the server.
    assert.throws(() => checkRestoreRemoved(context(), ID, "Toko Baru"), /^DeployError: nama database: 1–48 huruf, angka/);
    assert.equal(checkRestoreRemoved(context(), ID, " toko-baru "), "toko-baru");
    trouble.load = "RAM habis.";
    await assert.rejects(restoreRemoved(context(), ID, KEY, fileKeyOf(), "toko-baru"), /RAM habis/);
    assert.deepEqual([stored(), world.databases, readBackupState(paths()).removedDatabases], [[], {}, [removed]], "also what was filled is gone");
    trouble.load = null;
    const view = await restoreRemoved(context(), ID, KEY, fileKeyOf(), "toko-baru");
    assert.notEqual(view.id, ID);
    assert.deepEqual([view.name, view.links, view.lastBackup, world.databases["toko-baru"]?.tables], ["toko-baru", [], null, 3]);
    assert.deepEqual(readBackupState(paths()).removedDatabases, []);
    assert.ok(s3.objects.has(KEY));
    await assert.rejects(listDatabaseBackups(context(), ID), NotFoundError);
    assertClean();
  });

  it("stops when the last backup fails or cannot be made, and names the way without", async () => {
    await shop();
    trouble.dump.toko = "tidak dapat";
    await assert.rejects(remove(), /^DeployError: cadangan terakhir gagal, jadi database "toko" tidak dihapus: tidak dapat\. .*tanpa cadangan$/);
    fs.rmSync(paths().backupConfig);
    await assert.rejects(remove(), /belum diatur.*tanpa cadangan$/);
    assert.equal(stored().length, 1);
    assert.equal(readBackupState(paths()).removedDatabases, undefined);
    await assert.rejects(remove({ name: "tokoo" }), /nama yang diketik/);
    await remove({ withoutBackup: true });
    assert.deepEqual([stored(), world.databases], [[], {}]);
    assert.equal(readBackupState(paths()).removedDatabases, undefined, "there is no backup of it");
  });

  it("without a last one, an earlier backup keeps it on the list", async () => {
    await shop();
    await backupDatabase(context(), ID);
    await remove({ withoutBackup: true });
    assert.deepEqual(readBackupState(paths()).removedDatabases?.map(({ id }) => id), [ID]);
  });

  it("while its removal is not finished it is not listed as removed; again needs no second backup", async () => {
    await shop();
    const ctx = context();
    const { run } = ctx.sys;
    ctx.sys.run = (cmd, argv, opts) => (opts?.input?.includes("DROP DATABASE") ? { status: 1, stdout: "", stderr: "ERROR: busy" } : run(cmd, argv, opts));
    await assert.rejects(removeWithBackup(ctx, args), /belum terhapus seluruhnya/);
    assert.deepEqual(/** @type {any} */ (backupOverview(context())).removed, undefined);
    assert.equal(list(context())[0]?.removalProblem, "penghapusannya belum selesai");
    trouble.dump.toko = "tidak dapat dibaca lagi";
    await remove();
    assert.deepEqual([stored(), /** @type {any} */ (backupOverview(context())).removed.length], [[], 1]);
  });

  it("a connected one only leaves the list, without a backup", async () => {
    await shop();
    await store([record({ origin: "connected", connection: OUTSIDE, connectionLimit: null })]);
    await remove();
    assert.deepEqual([stored(), s3.objects.size], [[], 0]);
  });
});

it("one that is gone before its turn is no failure of the run", async () => {
  await shop();
  const { apps, databases } = await runSpaceBackup(context(), { database: OTHER_ID });
  assert.deepEqual([apps, databases], [{}, {}]);
});
