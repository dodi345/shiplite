// @ts-check
// What a backup makes of listed folders: databases in them, their size, and databases beside them.
import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { gzipSync } from "node:zlib";
import { objectKey, openBackup, requireUnpackedRoom, restoreBackup, runBackup, verifyBackup, writeBackupConfig } from "../lib/backup.js";
import { decryptFile, encryptFile, generateBackupKeys } from "../lib/backup-crypto.js";
import { main } from "../lib/cli.js";
import { deploy } from "../lib/deploy.js";
import { appPaths } from "../lib/registry.js";
import { DEFAULT_RETENTION } from "../lib/retention.js";
import { createS3 } from "../lib/s3.js";
import { realRun } from "../lib/system.js";
import { createTestEnv, fakeSystem, makeArchive, NODE_FILES, nodeManifest, withStreams } from "./helpers.js";

const MB = 1024 * 1024;
const keys = generateBackupKeys();

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {Map<string, Buffer>} */
let objects;
/** @type {string} */
let shared;
beforeEach(() => {
  env = createTestEnv();
  objects = new Map();
});
afterEach(() => {
  mock.restoreAll();
  env.cleanup();
});

const s3 = /** @type {any} */ (withStreams({
  putObject: async (/** @type {string} */ key, /** @type {Buffer} */ body) => void objects.set(key, Buffer.from(body)),
  getObject: async (/** @type {string} */ key) => objects.get(key),
  deleteObject: async (/** @type {string} */ key) => void objects.delete(key),
  listObjects: async (/** @type {string} */ prefix) => [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, body]) => ({ key, size: body.length, lastModified: "" })),
}));

/** The app "words". @param {string[]} backup @param {string[]} [folders] */
async function setup(backup, folders = ["data"]) {
  shared = appPaths(env.paths, "words").shared;
  if (!fs.existsSync(shared)) await main(["register", "words"], { paths: env.paths, sys: fakeSystem().sys });
  const archive = makeArchive(env.root, nodeManifest("words", { shared: folders, backup }), NODE_FILES);
  await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "words", sha: crypto.randomBytes(20).toString("hex"), archive, stableMs: 0 });
  writeBackupConfig(env.paths, {
    endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com", bucket: "backup", accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: "x".repeat(30),
    region: "auto", publicKey: keys.publicKey, includeEnv: true, retention: DEFAULT_RETENTION,
  });
}

/** @param {Partial<import("../lib/backup.js").BackupContext>} [extra] */
async function backup(extra = {}) {
  objects.clear();
  const result = (await runBackup({ paths: env.paths, sys: fakeSystem().sys, s3: () => s3, ...extra })).words;
  assert.ok(result);
  assert.deepEqual(fs.readdirSync(env.paths.backupTmp), [], "nothing is left behind");
  return result;
}
const verify = () => verifyBackup({ paths: env.paths, sys: fakeSystem().sys }, s3, "words", "latest", keys.privateKey);
const restore = () => restoreBackup({ paths: env.paths, sys: fakeSystem().sys }, s3, "words", "latest", keys.privateKey, { withEnv: false });

/** The folder of the last backup, opened. */
async function unpacked() {
  const dir = fs.mkdtempSync(path.join(env.root, "isi-"));
  fs.writeFileSync(`${dir}.spb`, /** @type {Buffer} */ ([...objects.values()].at(-1)));
  await decryptFile(`${dir}.spb`, `${dir}.tgz`, keys.privateKey);
  assert.equal(realRun("tar", ["-xzf", `${dir}.tgz`, "-C", dir]).status, 0);
  return { dir, manifest: JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) };
}
/** @param {string} dir as unpacked() gave it, and changed since */
async function pack(dir) {
  const [key = ""] = objects.keys();
  assert.equal(realRun("tar", ["-czf", `${dir}.tgz`, "-C", dir, "."]).status, 0);
  await encryptFile(`${dir}.tgz`, `${dir}.spb`, keys.publicKey);
  objects.set(key, fs.readFileSync(`${dir}.spb`));
}

/** @param {string} rel @param {string} [content] @param {string} [pragma] */
function database(rel, content = rel, pragma = "") {
  const file = path.join(shared, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`${pragma} CREATE TABLE words (text TEXT); INSERT INTO words VALUES ('${content}')`);
  return db;
}
/** @param {string} file */
function textIn(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT text FROM words").get()?.text;
  } finally {
    db.close();
  }
}
/** @param {string} rel @param {string | Buffer} [content] */
function write(rel, content = "x") {
  fs.mkdirSync(path.dirname(path.join(shared, rel)), { recursive: true });
  fs.writeFileSync(path.join(shared, rel), content);
}
/** A snapshot without a process of its own. @param {(source: string, target: string) => void} [look] */
const copying = (look = () => {}) => (/** @type {string} */ source, /** @type {string} */ target) => {
  look(source, target);
  fs.copyFileSync(source, target);
  return { ok: true, integrity: "ok" };
};
const DAMAGED = Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(5000, 7)]);

describe("databases in a folder of the backup", () => {
  it("get a snapshot like one that is listed itself; what is not a database, and what a link leads to, does not", async () => {
    await setup(["data", "data/listed.db"]);
    // Still open, so what was written is only in the -wal.
    const open = ["data/app.sqlite", "data/a/b/Mine.SQLITE3", "data/listed.db", "data/spasi ada.db3"].map((rel) => database(rel, rel, "PRAGMA journal_mode = WAL;"));
    write("data/note.db", "SQLite, but not really");
    write("data/empty.db", "");
    write("data/plain.txt");
    database("data/no-name").close();
    const outside = path.join(env.root, "outside.db");
    fs.copyFileSync(path.join(shared, "data/no-name"), outside);
    fs.symlinkSync(outside, path.join(shared, "data/link.db"));
    fs.symlinkSync("app.sqlite", path.join(shared, "data/near.db"));
    fs.chmodSync(path.join(shared, "data/app.sqlite"), 0o640);

    const result = await backup();
    assert.deepEqual([result.error, result.warnings], [null, ["data: 1 symlink keluar folder dilewati"]]);
    const { dir, manifest } = await unpacked();
    const files = path.join(dir, "files/data");
    assert.deepEqual(fs.readdirSync(files).sort(), ["a", "app.sqlite", "empty.db", "listed.db", "near.db", "no-name", "note.db", "plain.txt", "spasi ada.db3"], "no -wal and no -shm");
    for (const name of ["app.sqlite", "a/b/Mine.SQLITE3", "spasi ada.db3", "listed.db"]) assert.equal(textIn(path.join(files, name)), `data/${name}`);
    assert.equal(fs.statSync(path.join(files, "app.sqlite")).mode & 0o7777, 0o640);
    // 0.6.0 reads "files" and refuses what a "backup" in deploy.json could not name; it does not look at "databases".
    assert.deepEqual(manifest.files.map((/** @type {any} */ file) => file.path), ["data/", "data/listed.db"]);
    // Those nearest to the top come first; within one folder the order is that of the file system.
    assert.deepEqual([manifest.databases.slice(0, 2).sort(), manifest.databases.slice(2)], [["data/app.sqlite", "data/spasi ada.db3"], ["data/a/b/Mine.SQLITE3"]]);

    const checked = await verify();
    assert.deepEqual([checked.problems, checked.databases], [[], manifest.databases]);
    for (const db of open) db.close();
    fs.rmSync(path.join(shared, "data"), { recursive: true });
    await restore();
    assert.equal(textIn(path.join(shared, "data/app.sqlite")), "data/app.sqlite");
    assert.equal(fs.statSync(path.join(shared, "data/app.sqlite")).mode & 0o7777, 0o640);
    assert.equal(textIn(path.join(shared, "data/listed.db")), "data/listed.db");
  });

  it("one that is found under two listed parts, or listed itself, is taken once", async () => {
    await setup(["data", "data/sub", "data/listed.db"]);
    for (const rel of ["data/sub/app.db", "data/listed.db"]) database(rel).close();
    /** @type {string[]} */
    const taken = [];
    assert.deepEqual((await backup({ snapshot: copying((source) => void taken.push(path.relative(shared, source))) })).warnings, []);
    assert.deepEqual(taken.sort(), ["data/listed.db", "data/sub/app.db"]);
    const { dir } = await unpacked();
    assert.equal(textIn(path.join(dir, "files/data/sub/app.db")), "data/sub/app.db");
  });

  it("one of which no snapshot can be made: the plain copy, and a warning with its name", async () => {
    await setup(["data"]);
    database("data/good.db").close();
    write("data/damaged.db", DAMAGED);
    const result = await backup();
    assert.equal(result.ok, true, result.error ?? "");
    assert.deepEqual(result.warnings, [
      "data/damaged.db: snapshot SQLite gagal (file is not a database); disalin sebagai berkas biasa, sehingga isinya mungkin tidak utuh jika aplikasi sedang menulis",
    ]);
    const { dir, manifest } = await unpacked();
    assert.deepEqual(manifest.databases, ["data/good.db"]);
    assert.ok(fs.readFileSync(path.join(dir, "files/data/damaged.db")).equals(DAMAGED));
    assert.deepEqual((await verify()).problems, []);

    // Many of them do not fill the page.
    for (let i = 0; i < 6; i += 1) write(`data/x${i}.db`, DAMAGED);
    write("data/x0.db-wal", "its log");
    const many = (await backup({ snapshot: () => ({ ok: false, integrity: "row 1 missing\nfrom index" }) })).warnings;
    assert.equal(many.length, 4);
    assert.match(many[0] ?? "", /: snapshot SQLite gagal \(row 1 missing from index\); /);
    assert.equal(many[3], "5 basis data SQLite lain: snapshot SQLite gagal; disalin sebagai berkas biasa");
    assert.equal(fs.readFileSync(path.join((await unpacked()).dir, "files/data/x0.db-wal"), "utf8"), "its log");
    // Listed by its own path it is what the owner wants to be sure of.
    await setup(["data", "data/damaged.db"]);
    assert.match((await backup()).error ?? "", /^data\/damaged\.db: snapshot SQLite gagal \(file is not a database\)$/);
  });

  it("with a name that no list can show: a plain copy, and the backup can still be checked", async () => {
    await setup(["data"]);
    database("data/two\nlines.db").close();
    database("data/a\\*[b].db").close();
    const result = await backup();
    assert.deepEqual([result.error, result.warnings], [
      null,
      ["data/two lines.db: namanya memuat karakter kontrol; disalin sebagai berkas biasa, sehingga isinya mungkin tidak utuh jika aplikasi sedang menulis"],
    ]);
    const { dir, manifest } = await unpacked();
    assert.deepEqual(fs.readdirSync(path.join(dir, "files/data")).sort(), ["a\\*[b].db", "two\nlines.db"]);
    assert.deepEqual(manifest.databases, ["data/a\\*[b].db"]);
    assert.deepEqual((await verify()).problems, []);
  });

  it("whose folder the app replaces meanwhile is named in a warning; the rest is backed up", async () => {
    await setup(["data"]);
    database("data/sub/app.db").close();
    write("data/photo.jpg", "photo");
    const result = await backup({
      snapshot: (source, target) => {
        fs.copyFileSync(source, target);
        fs.rmSync(path.join(shared, "data/sub"), { recursive: true });
        write("data/sub", "a file now");
        return { ok: true };
      },
    });
    assert.deepEqual([result.error, result.warnings], [
      null,
      ["data/sub/app.db: data/sub bukan folder biasa, atau berubah selama dicadangkan; basis data ini tidak ikut dicadangkan"],
    ]);
    assert.equal(result.captured?.whole, false);
    const { dir, manifest } = await unpacked();
    assert.deepEqual([fs.readFileSync(path.join(dir, "files/data/photo.jpg"), "utf8"), manifest.databases], ["photo", []]);
  });

  it("more than the limit, or than the time for them allows: those nearest to the top, the rest as plain copies", async () => {
    await setup(["data"]);
    database("data/z.db").close();
    for (let i = 0; i < 103; i += 1) write(`data/many/${i}.db`, fs.readFileSync(path.join(shared, "data/z.db")));
    /** @type {string[]} */
    let taken = [];
    const note = (/** @type {string} */ source) => void taken.push(path.relative(shared, source));
    const result = await backup({ snapshot: copying(note) });
    assert.equal(taken.length, 100);
    assert.equal(taken[0], "data/z.db");
    const rest = (/** @type {number} */ count) => `${count} basis data SQLite lain disalin sebagai berkas biasa, karena batasnya 100 basis data dan 5 menit per aplikasi. Cantumkan yang penting di "backup" dengan jalurnya sendiri`;
    assert.deepEqual([result.ok, result.warnings], [true, [rest(4)]]);
    assert.equal(fs.readdirSync(path.join((await unpacked()).dir, "files/data/many")).length, 103);

    taken = [];
    const now = performance.now.bind(performance);
    let later = 0;
    mock.method(performance, "now", () => now() + later);
    /** @type {number[]} */
    const allowed = [];
    const slow = await backup({
      snapshot: (source, target, _user, timeoutMs = 0) => {
        later += 90_000;
        allowed.push(Math.round(timeoutMs / 1000));
        return copying(note)(source, target);
      },
    });
    assert.deepEqual(allowed, [300, 210, 120, 30]);
    assert.deepEqual([slow.ok, slow.warnings], [true, [rest(100)]]);
  });

  it("WAL, written to all the time: every backup is whole and has all that was there before", { timeout: 180_000 }, async () => {
    await setup(["data"]);
    fs.mkdirSync(path.join(shared, "data"), { recursive: true });
    const writer = fork(path.join(import.meta.dirname, "fixtures", "sqlite-writer.js"), [path.join(shared, "data/app.sqlite"), "WAL", "1", "20000"], { execArgv: ["--disable-warning=ExperimentalWarning"] });
    const answer = () => new Promise((resolve) => writer.once("message", resolve));
    try {
      await answer();
      for (let i = 0; i < 2; i += 1) {
        writer.send("rows");
        const before = Number(await answer());
        assert.deepEqual((await backup()).warnings, []);
        assert.deepEqual((await verify()).problems, []);
        const data = path.join((await unpacked()).dir, "files/data");
        // A plain copy has the -wal too, and is only damaged now and then.
        assert.deepEqual(fs.readdirSync(data), ["app.sqlite"]);
        const db = new DatabaseSync(path.join(data, "app.sqlite"), { readOnly: true });
        const [a, b] = ["a", "b"].map((table) => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n));
        assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
        db.close();
        assert.equal(a, b);
        assert.ok(Number(a) >= before, `${a} rows, ${before} were there before`);
      }
    } finally {
      writer.kill("SIGKILL");
    }
  });

  it("backup-verify names one that is damaged; a list that makes no sense does not keep anyone from restoring", async () => {
    await setup(["data"]);
    database("data/app.db").close();
    await backup();
    const { dir, manifest } = await unpacked();
    fs.writeFileSync(path.join(dir, "files/data/app.db"), DAMAGED);
    await pack(dir);
    assert.deepEqual((await verify()).problems, ["data/app.db: file is not a database"]);
    for (const [databases, problem] of /** @type {[unknown, RegExp][]} */ ([
      [["data/none.db"], /^data\/none\.db: tidak ada di arsip$/],
      [["../../../etc/passwd"], /^daftar basis data di cadangan rusak$/],
      [["data/../../x"], /^daftar basis data di cadangan rusak$/],
      [["data/a\u001b[2Jb.db"], /^daftar basis data di cadangan rusak$/],
      [["other/app.db"], /^daftar basis data di cadangan rusak$/],
      [[7], /^daftar basis data di cadangan rusak$/],
      ["data/app.db", /^daftar basis data di cadangan rusak$/],
    ])) {
      fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ ...manifest, databases }));
      await pack(dir);
      const { problems } = await verify();
      assert.equal(problems.length, 1, JSON.stringify(databases));
      assert.match(problems[0] ?? "", problem);
    }
    await restore();
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ ...manifest, databases: undefined }));
    await pack(dir);
    const { problems, databases } = await verify();
    assert.deepEqual([problems, databases], [[], []], "a backup of 0.6.0");
  });
});

describe("a large backup", () => {
  const noise = (/** @type {number} */ bytes) => crypto.randomBytes(bytes);
  const workDir = () => path.join(env.paths.backupTmp, fs.readdirSync(env.paths.backupTmp)[0] ?? "");
  /** Files in the work folder whose name ends so. @param {string} name */
  const inWork = (name) => fs.readdirSync(workDir(), { recursive: true, encoding: "utf8" }).filter((file) => path.basename(file).endsWith(name));

  it("is uploaded in parts, downloaded and verified", async () => {
    await setup(["data"]);
    const file = path.join(shared, "data/video.bin");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, noise(20 * MB));
    const stored = path.join(env.root, "stored");
    fs.mkdirSync(stored);
    /** @type {number[]} */
    const sent = [];
    // A storage that keeps the parts as files, so that nothing large is in memory.
    const server = http.createServer(async (req, res) => {
      const query = new URL(req.url ?? "", "http://x").searchParams;
      const part = query.get("partNumber");
      if (part !== null) {
        const name = path.join(stored, part.padStart(3, "0"));
        await pipeline(req, fs.createWriteStream(name));
        sent.push(fs.statSync(name).size);
        return void res.writeHead(200, { etag: `"${part}"` }).end();
      }
      req.resume();
      if (req.method === "POST") return void res.end(query.has("uploads") ? "<UploadId>u1</UploadId>" : "<CompleteMultipartUploadResult></CompleteMultipartUploadResult>");
      if (query.has("uploads")) return void res.end();
      const names = fs.readdirSync(stored).sort();
      const total = sent.reduce((sum, bytes) => sum + bytes, 0);
      if (query.has("list-type")) return void res.end(`<Contents><Key>${objectKey("words", new Date(0))}</Key><Size>${total}</Size></Contents>`);
      res.writeHead(200, { "content-length": total });
      await pipeline(async function* () {
        for (const name of names) yield* fs.createReadStream(path.join(stored, name));
      }, res);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
    try {
      const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
      const client = createS3({ endpoint: `http://127.0.0.1:${port}`, bucket: "b", accessKeyId: "a", secretAccessKey: "s" });
      const result = await backup({ s3: () => client });
      assert.deepEqual([result.error, result.warnings], [null, []]);
      assert.ok((result.bytes ?? 0) > 20 * MB);
      assert.equal(sent.reduce((sum, bytes) => sum + bytes, 0), result.bytes);
      assert.deepEqual(sent.slice(0, -1), [8 * MB, 8 * MB]);
      const { problems } = await verifyBackup({ paths: env.paths, sys: fakeSystem().sys }, client, "words", "latest", keys.privateKey);
      assert.deepEqual(problems, []);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("an archive that changes or ends early while it is uploaded is no backup", async () => {
    await setup(["data"]);
    write("data/a.jpg", noise(MB));
    assert.equal((await backup()).error, null);
    /** @type {[string, (file: string) => void][]} */
    const changes = [
      ["shorter", (file) => fs.truncateSync(file, 500_000)],
      ["longer", (file) => fs.appendFileSync(file, "more")],
      ["other content", (file) => fs.writeFileSync(file, noise(fs.statSync(file).size))],
    ];
    for (const [what, change] of changes) {
      const result = await backup({
        s3: () => ({ ...s3, uploadStream: async (/** @type {string} */ key, /** @type {AsyncIterable<Buffer>} */ source) => {
          return s3.uploadStream(key, (async function* () {
            let count = 0;
            for await (const chunk of source) {
              yield chunk;
              count += 1;
              // The second one is the first of the archive itself.
              if (count === 2) change(path.join(workDir(), inWork(".tar.gz")[0] ?? ""));
            }
          })());
        } }),
      });
      assert.deepEqual([result.ok, result.key, result.error], [false, null, "arsip berubah selama diunggah"], what);
      assert.equal(objects.size, 0);
    }
  });

  it("one that is too large for the encryption is refused before anything is uploaded", async () => {
    await setup(["data"]);
    write("data/a.txt", "x");
    let isAsked = false;
    const { sys } = fakeSystem({ runHook: (cmd, args) => {
      if (cmd !== "tar" || args[0] !== "-czf") return undefined;
      // Only its length: nothing is written to the disk.
      fs.writeFileSync(args[1] ?? "", "");
      fs.truncateSync(args[1] ?? "", 2 ** 36);
      return { status: 0, stdout: "", stderr: "" };
    } });
    const result = await backup({ sys, s3: () => ({ ...s3, uploadStream: async () => void (isAsked = true) }) });
    assert.match(result.error ?? "", /^arsip cadangan berukuran 64,0 GB, melebihi batas 64 GB untuk satu berkas\. Bagian terbesar: data /);
    assert.equal(isAsked, false);
  });

  it("whose contents do not fit on the disk is refused before it is unpacked, however small it is itself", async () => {
    await setup(["data"]);
    write("data/zeros", Buffer.alloc(60 * MB));
    assert.ok(((await backup()).bytes ?? 0) < MB);
    let free = 100 * MB;
    mock.method(fs, "statfsSync", () => ({ bavail: free / 4096, bsize: 4096 }));
    const made = mock.method(fs, "mkdirSync");
    await assert.rejects(verify(), /^Error: ruang disk tidak cukup untuk membuka cadangan: isinya lebih dari 50 MB, tersedia 100 MB\. Kosongkan disk server$/);
    assert.ok(!made.mock.calls.some(({ arguments: [dir] }) => path.basename(String(dir)) === "isi"));
    assert.deepEqual(fs.readdirSync(env.paths.backupTmp), []);
    free = 130 * MB;
    assert.deepEqual((await verify()).problems, []);
  });

  it("requireUnpackedRoom: the number of bytes; a damaged archive is an error", async () => {
    const file = path.join(env.root, "a.gz");
    fs.writeFileSync(file, Buffer.concat([gzipSync(Buffer.alloc(3 * MB)), gzipSync(Buffer.alloc(MB))]));
    assert.equal(await requireUnpackedRoom(file, env.root), 4 * MB);
    fs.truncateSync(file, 100);
    await assert.rejects(requireUnpackedRoom(file, env.root), /^Error: arsip tidak dapat dibaca: /);
  });

  it("of the copies, only those still needed are on the disk", async () => {
    await setup(["data"]);
    for (const name of ["a", "b", "c"]) database(`data/${name}.db`).close();
    /** @type {string[]} */
    const seen = [];
    const result = await backup({
      snapshot: (source, target) => {
        seen.push(...inWork(".db").map((file) => path.dirname(file)));
        fs.copyFileSync(source, target);
        return { ok: true };
      },
      s3: () => ({ ...s3, putObject: async (/** @type {string} */ key, /** @type {Buffer} */ body) => {
        assert.deepEqual([inWork(".db"), inWork("manifest.json"), inWork(".tar.gz").length, inWork(".spb")], [[], [], 1, []]);
        return s3.putObject(key, body);
      } }),
    });
    assert.equal(result.error, null);
    assert.equal(new Set(seen).has("snap"), false, "a snapshot goes as soon as it was fetched");
  });

  it("nor does a snapshot that failed stay there, or in backup-verify the copy of a database that was checked", async () => {
    await setup(["data"]);
    for (const name of ["a", "b", "c"]) database(`data/${name}.db`).close();
    /** @type {string[][]} */
    const before = [];
    const failing = await backup({
      snapshot: (_source, target) => {
        before.push(fs.readdirSync(path.dirname(target)));
        for (const suffix of ["", "-journal"]) fs.writeFileSync(target + suffix, "half");
        return { ok: false, error: "disk full" };
      },
      s3: () => ({ ...s3, putObject: async (/** @type {string} */ key, /** @type {Buffer} */ body) => {
        before.push(fs.readdirSync(path.join(workDir(), "snap")));
        return s3.putObject(key, body);
      } }),
    });
    assert.equal(failing.warnings.length, 3);
    assert.deepEqual(before, [[], [], [], []]);

    await backup();
    /** @type {number[]} */
    const checking = [];
    const verified = await verifyBackup({ paths: env.paths, sys: fakeSystem().sys, snapshot: () => {
      checking.push(fs.readdirSync(workDir()).filter((name) => name.startsWith("cek-")).length);
      return { ok: true };
    } }, s3, "words", "latest", keys.privateKey);
    assert.deepEqual([verified.problems, checking], [[], [1, 1, 1]]);
  });

  it("the log of a database, which keeps its largest size, is not in the backup", async () => {
    await setup(["data"]);
    database("data/app.db", "words", "PRAGMA journal_mode = WAL;").close();
    write("data/app.db-wal", noise(5 * MB));
    const made = await backup();
    assert.deepEqual([made.error, made.warnings], [null, []]);
    assert.deepEqual(fs.readdirSync(path.join((await unpacked()).dir, "files/data")), ["app.db"]);

    // Listed by its own path, only the database itself is copied: twice, and its snapshot.
    await setup(["data/app.db"]);
    write("data/app.db-wal", noise(5 * MB));
    mock.method(fs, "statfsSync", () => ({ bavail: 1024, bsize: 4096 }));
    assert.equal((await backup()).error, null);
  });

  it("is refused when the disk has no room for the copies; a small one still goes on an almost full disk", async () => {
    await setup(["data"]);
    write("data/uploads/a.jpg", noise(3 * MB));
    let free = 0;
    mock.method(fs, "statfsSync", () => ({ bavail: free / 4096, bsize: 4096 }));
    const copy = mock.method(fs, "copyFileSync");
    for (free of [0, 5 * MB, 11 * MB]) {
      assert.match((await backup()).error ?? "", /^ruang disk tidak cukup untuk membuat cadangan: perlu 1[23] MB, tersedia \d+ MB\. Bagian terbesar: data \([34] MB\)\. Kosongkan disk server, atau keluarkan bagian itu dari "backup" di deploy\.json$/);
    }
    assert.equal(copy.mock.callCount(), 0);
    free = 13 * MB;
    assert.equal((await backup()).error, null);

    // Databases take one more copy: the snapshot.
    fs.rmSync(path.join(shared, "data"), { recursive: true });
    const db = database("data/app.db");
    db.exec("CREATE TABLE blobs (b BLOB); INSERT INTO blobs VALUES (randomblob(4000000))");
    db.close();
    free = 20 * MB;
    assert.match((await backup()).error ?? "", /^ruang disk tidak cukup/);
    free = 30 * MB;
    assert.equal((await backup()).error, null);

    // Nothing but .env.
    fs.rmSync(path.join(shared, "data"), { recursive: true });
    fs.writeFileSync(appPaths(env.paths, "words").env, "TOKEN=x\n");
    free = 0;
    assert.equal((await backup()).error, null);
  });

  it("a folder of which the size could not be found out in time is not copied blindly", async () => {
    await setup(["data"]);
    for (let i = 0; i < 5; i += 1) write(`data/${i}/a.jpg`, noise(MB));
    const now = performance.now.bind(performance);
    let calls = 0;
    mock.method(performance, "now", () => now() + (calls++ > 6 ? 61_000 : 0));
    let free = 0;
    mock.method(fs, "statfsSync", () => ({ bavail: free / 4096, bsize: 4096 }));
    const copy = mock.method(fs, "copyFileSync");
    for (free of [0, 4 * MB, 10 * MB]) {
      calls = 0;
      assert.match((await backup()).error ?? "", /^ruang disk tidak cukup untuk membuat cadangan/, String(free));
    }
    assert.equal(copy.mock.callCount(), 0);
    calls = 0;
    free = 21 * MB;
    const { error, warnings } = await backup();
    assert.deepEqual([error, warnings], [null, ["pemeriksaan isi folder data dihentikan sesudah 60 detik, sehingga basis data SQLite di dalamnya mungkin disalin sebagai berkas biasa"]]);
  });

  it("is only downloaded when the disk has room for it and for the archive in it, and neither stays beside the contents", async () => {
    await setup(["data"]);
    write("data/a.jpg", noise(3 * MB));
    await backup();
    let free = 11 * MB;
    const disk = mock.method(fs, "statfsSync", () => ({ bavail: free / 4096, bsize: 4096 }));
    await assert.rejects(verify(), /^Error: ruang disk tidak cukup untuk membuka cadangan: perlu 13 MB, tersedia 11 MB\. Kosongkan disk server$/);
    assert.deepEqual(fs.readdirSync(env.paths.backupTmp), []);
    free = 13 * MB;
    assert.deepEqual((await verify()).problems, []);
    disk.mock.restore();
    const opened = await openBackup({ paths: env.paths, sys: fakeSystem().sys }, s3, "words", "latest", keys.privateKey);
    assert.deepEqual(fs.readdirSync(opened.work), ["isi"]);
    fs.rmSync(opened.work, { recursive: true });
  });
});

describe("a folder with very many files or folders", () => {
  // The nightly backup may use 300 MB in all, and an upload folder can have a million files.
  for (const [what, count] of /** @type {["files" | "folders", number][]} */ ([["files", 60_000], ["folders", 15_000]])) it(`${what}: is looked at with little memory, listed or not`, () => {
    const data = path.join(env.root, "many", "data");
    fs.mkdirSync(data, { recursive: true });
    for (let i = 0; i < count; i += 1) {
      if (what === "folders") fs.mkdirSync(path.join(data, `${i}`));
      else fs.closeSync(fs.openSync(path.join(data, `${i}.jpg`), "w"));
    }
    const script = path.join(import.meta.dirname, "..", "lib", "app-files.js");
    for (const parts of [["data"], []]) {
      const args = JSON.stringify({ base: path.dirname(data), parts, folders: ["data"], maxDatabases: 100, ms: 60_000 });
      const { status, stdout } = spawnSync(process.execPath, ["--max-old-space-size=8", script, "survey", args], { encoding: "utf8" });
      assert.equal(status, 0, `listed: ${parts.length > 0}`);
      assert.equal(JSON.parse(stdout).value.stopped, false);
    }
  });
});

describe("a database beside the listed parts", () => {
  const LEFT_OUT = 'basis data tidak ikut dicadangkan; tambahkan ke "backup" di deploy.json';

  it("is named in a warning, but not one in a folder for caches, logs or logins", async () => {
    await setup(["writable/uploads"], ["writable", "sessions", "other"]);
    write("writable/uploads/a.jpg");
    for (const rel of ["writable/database.db", "writable/cache/x.db", "writable/logs/2026/y.sqlite", "sessions/z.db", "writable/uploads/in.db", "writable/session/s.db"]) database(rel).close();
    write("writable/fake.db", "not one");
    fs.symlinkSync("database.db", path.join(shared, "writable/link.db"));
    const result = await backup();
    assert.deepEqual([result.ok, result.warnings], [true, [`writable/database.db: ${LEFT_OUT}`]]);
    for (const rel of ["other/a.db", "other/b.db", "other/sub/c.db", "other/sub/d\ne.db"]) database(rel).close();
    // Within one folder the order is that of the file system.
    const inOrder = async () => (await backup()).warnings.map((text) => text.replace("other/b.db, other/a.db", "other/a.db, other/b.db"));
    assert.deepEqual(await inOrder(), [`writable/database.db, other/a.db, other/b.db, dan 2 lainnya: ${LEFT_OUT}`]);
    // What a restore put aside is an old copy, not data that is missing.
    for (const rel of ["other/app.sebelum-restore-20261224-010203/a.db", "other/sub/x.sebelum-restore-20261224-010203/y/b.db"]) database(rel).close();
    assert.deepEqual(await inOrder(), [`writable/database.db, other/a.db, other/b.db, dan 2 lainnya: ${LEFT_OUT}`]);
    // Also when only the variables are backed up.
    await setup([], ["writable"]);
    fs.writeFileSync(appPaths(env.paths, "words").env, "TOKEN=x\n");
    assert.deepEqual((await backup()).warnings, [`writable/database.db, writable/uploads/in.db: ${LEFT_OUT}`]);
  });
});
