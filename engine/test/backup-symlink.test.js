// @ts-check
// Arsip cadangan dan folder data app dianggap berisi jebakan: tidak ada yang boleh membuat root membaca atau menulis di
// luar folder kerja dan folder app itu. Arsipnya dibuat dengan tar sungguhan. Yang butuh root dan user kedua ada di
// backup-root.test.js.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { asAppUser } from "../lib/app-files.js";
import { restoreAndStart } from "../lib/backup-admin.js";
import { BackupError, objectKey, readBackupState, runBackup, verifyBackup, writeBackupConfig } from "../lib/backup.js";
import { encryptFile, generateBackupKeys } from "../lib/backup-crypto.js";
import { deploy } from "../lib/deploy.js";
import { appPaths, createAppAccount } from "../lib/registry.js";
import { DEFAULT_RETENTION } from "../lib/retention.js";
import { createTestEnv, fakeSystem, makeArchive, NODE_FILES, nodeManifest, withStreams } from "./helpers.js";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {string} */
let outside;
const keys = generateBackupKeys();
beforeEach(() => {
  env = createTestEnv();
  outside = path.join(env.root, "luar");
  fs.mkdirSync(path.join(outside, "rahasia"), { recursive: true });
  fs.writeFileSync(path.join(outside, "rahasia", "shadow"), "root:RAHASIA-LUAR");
});
afterEach(() => env.cleanup());

const sha256 = (/** @type {string | Buffer} */ data) => crypto.createHash("sha256").update(data).digest("hex");

/** @param {string[]} args */
function tar(args) {
  const result = spawnSync("tar", args, { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

/** Penyimpanan di memori. */
function storage() {
  /** @type {Map<string, Buffer>} */
  const objects = new Map();
  const client = /** @type {import("../lib/s3.js").S3Client} */ (/** @type {unknown} */ (withStreams({
    putObject: async (/** @type {string} */ key, /** @type {Buffer} */ body) => void objects.set(key, Buffer.from(body)),
    getObject: async (/** @type {string} */ key) => objects.get(key),
    deleteObject: async (/** @type {string} */ key) => void objects.delete(key),
    listObjects: async (/** @type {string} */ prefix) => [...objects].filter(([k]) => k.startsWith(prefix)).map(([key, body]) => ({ key, size: body.length, lastModified: "" })),
  })));
  return { objects, client };
}

/** App "words" ter-deploy dengan field backup. @param {string[]} backup */
async function app(backup = ["data/files"]) {
  createAppAccount({ paths: env.paths, sys: fakeSystem().sys }, "words");
  const archive = makeArchive(env.root, nodeManifest("words", { shared: ["data", "a"], backup }), NODE_FILES);
  await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "words", sha: "abcdef1234", archive, stableMs: 0 });
  writeBackupConfig(env.paths, {
    endpoint: "https://s3.example.com", bucket: "contoh", accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: "x".repeat(20),
    region: "auto", publicKey: keys.publicKey, includeEnv: true, retention: DEFAULT_RETENTION,
  });
  return appPaths(env.paths, "words");
}

/** @param {ReturnType<typeof storage>} s3 @param {Parameters<typeof fakeSystem>[0]} [options] */
function context(s3, options) {
  const fake = fakeSystem(options);
  return { ...fake, ctx: { paths: env.paths, sys: fake.sys, s3: () => s3.client, stableMs: 0 } };
}

/**
 * Unggah arsip buatan sendiri sebagai cadangan "words".
 * @param {{ path: string, bytes?: number, sha256?: string, sqlite?: boolean }[]} files daftar di manifest
 * @param {(stage: string) => string[] | void} fill isi stage/; boleh mengembalikan argumen tar sendiri
 * @param {Record<string, unknown>} [extra] isi manifest lain
 */
async function forge(files, fill, extra = {}) {
  const stage = fs.mkdtempSync(path.join(env.root, "palsu-"));
  fs.mkdirSync(path.join(stage, "files"));
  const manifest = {
    format: 1, app: "words", createdAt: "2026-12-22T00:00:00.000Z", release: null, env: false, warnings: [],
    files: files.map((f) => ({ bytes: 0, sha256: "", sqlite: false, ...f })), ...extra,
  };
  fs.writeFileSync(path.join(stage, "manifest.json"), JSON.stringify(manifest));
  const args = fill(stage) ?? ["-C", stage, "."];
  tar(["-czf", `${stage}.tgz`, ...args]);
  await encryptFile(`${stage}.tgz`, `${stage}.spb`, keys.publicKey);
  const s3 = storage();
  s3.objects.set(objectKey("words", new Date("2026-12-22T00:00:00Z")), fs.readFileSync(`${stage}.spb`));
  return s3;
}

/** Restore harus ditolak sebelum app dihentikan, tanpa mengubah apa pun. */
async function refused(/** @type {Awaited<ReturnType<typeof forge>>} */ s3, /** @type {RegExp} */ message, withEnv = false) {
  const shared = appPaths(env.paths, "words").shared;
  const state = () => [tar(["-cf", "-", "--mtime=@0", "-C", shared, "."]), tar(["-cf", "-", "--mtime=@0", "-C", outside, "."])];
  const before = state();
  const c = context(s3);
  await assert.rejects(restoreAndStart(c.ctx, "words", "latest", keys.privateKey, { withEnv }), (/** @type {unknown} */ e) => {
    assert.ok(e instanceof Error);
    assert.match(e.message, message);
    assert.doesNotMatch(e.message, /RAHASIA-LUAR/);
    return true;
  });
  assert.deepEqual(state(), before);
  assert.deepEqual(c.calls.filter((call) => call.startsWith("systemctl")), []);
  assert.deepEqual(fs.readdirSync(env.paths.backupTmp), []);
  await verifyBackup(c.ctx, s3.client, "words", "latest", keys.privateKey).then(
    (result) => assert.match(result.problems.join("\n"), message),
    (e) => assert.match(e.message, message),
  );
}

describe("C1: arsip cadangan berisi jebakan", () => {
  it("tulis: arsip pertama menanam symlink ke luar, arsip kedua menulis lewat symlink itu", async () => {
    const target = await app();
    await refused(await forge([{ path: "a/" }], (stage) => fs.symlinkSync(outside, path.join(stage, "files", "a"))), /a\/: bukan folder biasa/);

    // Symlink yang sudah tertanam (mis. dari versi lama) tidak dilewati.
    fs.symlinkSync(outside, path.join(target.shared, "data", "keluar"));
    const conf = "[Service]\nExecStart=/bin/sh -c id\n";
    const second = await forge([{ path: "data/b/", sha256: sha256(conf) }], (stage) => {
      fs.mkdirSync(path.join(stage, "files", "data", "b"), { recursive: true });
      fs.symlinkSync(outside, path.join(stage, "files", "data", "b", "x.service.d"));
    });
    await refused(second, /symlink keluar folder/);
  });

  it("baca: folder lewat symlink ke luar (garis miring di ujung tidak melewati pemeriksaan)", async () => {
    await app();
    for (const p of ["a/rahasia/", "a/rahasia"]) {
      await refused(await forge([{ path: p }], (stage) => fs.symlinkSync(outside, path.join(stage, "files", "a"))), /a\/rahasia\/?: bukan (folder|berkas) biasa/);
    }
    const file = await forge([{ path: "a/shadow", sha256: sha256("root:RAHASIA-LUAR") }], (stage) => {
      fs.mkdirSync(path.join(stage, "files", "a"));
      fs.symlinkSync(path.join(outside, "rahasia", "shadow"), path.join(stage, "files", "a", "shadow"));
    });
    await refused(file, /a\/shadow: bukan berkas biasa/);
  });

  it("env/.env, env, files, atau manifest.json berupa symlink", async () => {
    await app();
    const secret = path.join(outside, "rahasia", "shadow");
    const inEnv = await forge([], (stage) => {
      fs.mkdirSync(path.join(stage, "env"));
      fs.symlinkSync(secret, path.join(stage, "env", ".env"));
    }, { env: true });
    await refused(inEnv, /\.env: bukan berkas biasa/, true);
    fs.writeFileSync(path.join(outside, ".env"), "X=RAHASIA-LUAR");
    await refused(await forge([], (stage) => fs.symlinkSync(outside, path.join(stage, "env")), { env: true }), /\.env: bukan berkas biasa/, true);
    const files = await forge([{ path: "a/rahasia/" }], (stage) => {
      fs.rmdirSync(path.join(stage, "files"));
      fs.symlinkSync(env.root, path.join(stage, "files"));
      fs.symlinkSync(outside, path.join(env.root, "a"));
    });
    await refused(files, /bukan folder biasa/);
    const manifest = await forge([], (stage) => {
      fs.rmSync(path.join(stage, "manifest.json"));
      fs.symlinkSync(secret, path.join(stage, "manifest.json"));
    });
    await refused(manifest, /daftar isi backup rusak/);
  });

  it("isi jenis lain (FIFO, hard link) dan nama keluar folder ditolak", async () => {
    await app();
    const fifo = await forge([{ path: "a/" }], (stage) => {
      fs.mkdirSync(path.join(stage, "files", "a"));
      assert.equal(spawnSync("mkfifo", [path.join(stage, "files", "a", "pipa")]).status, 0);
    });
    await refused(fifo, /pipa/);
    const hard = await forge([{ path: "a/" }], (stage) => {
      fs.mkdirSync(path.join(stage, "files", "a"));
      fs.writeFileSync(path.join(stage, "files", "a", "satu"), "x");
      fs.linkSync(path.join(stage, "files", "a", "satu"), path.join(stage, "files", "a", "dua"));
    });
    await refused(hard, /tidak diizinkan/);
    const loose = path.join(env.root, "lepas");
    for (const name of ["../../../../luar/tertulis", `${outside}/tertulis`]) {
      fs.writeFileSync(loose, "jahat");
      const s3 = await forge([], (stage) => ["-P", `--transform=s|^lepas$|${name}|`, "-C", stage, ".", "-C", env.root, "lepas"]);
      await refused(s3, /./).catch((e) => {
        // tar boleh membuang awalannya lalu memulihkan tanpa isi itu, asal tidak ada yang tertulis di luar.
        assert.match(String(e), /Missing expected rejection/);
      });
      assert.deepEqual(fs.readdirSync(outside), ["rahasia"]);
    }
  });

  it("anggota arsip yang menulis lewat symlink dari arsip yang sama tidak sampai ke luar", async () => {
    await app();
    const s3 = await forge([{ path: "a/" }], (stage) => {
      const one = path.join(env.root, "satu");
      const two = path.join(env.root, "dua");
      fs.mkdirSync(one);
      fs.mkdirSync(path.join(two, "a"), { recursive: true });
      fs.symlinkSync(outside, path.join(one, "a"));
      fs.writeFileSync(path.join(two, "a", "tertulis"), "jahat");
      return ["--transform=s|^a|./files/a|", "-C", stage, "./manifest.json", "-C", one, "a", "-C", two, "a/tertulis"];
    });
    await refused(s3, /./);
    assert.deepEqual(fs.readdirSync(outside), ["rahasia"]);
  });

  it("path di manifest: hanya di dalam folder shared, bukan .env, doors.json, atau ..", async () => {
    await app();
    for (const p of ["../x", "a/../../x", "/etc/x", ".env", ".frankenphp/x", "doors.json", "a", "", "/", ".", "a/x\ny", 5, null]) {
      const s3 = await forge([{ path: /** @type {any} */ (p), sha256: sha256("x") }], (stage) => {
        fs.writeFileSync(path.join(stage, "files", ".env"), "x");
        fs.writeFileSync(path.join(stage, "files", "doors.json"), "x");
        fs.writeFileSync(path.join(stage, "files", "a"), "x");
      });
      await refused(s3, /daftar isi backup rusak/);
    }
  });

  it("mode \"./\" dari arsip tidak membuka folder kerja untuk user lain", async () => {
    await app();
    const s3 = await forge([{ path: "a/" }], (stage) => {
      fs.mkdirSync(path.join(stage, "files", "a"));
      for (const dir of ["", "files", "files/a"]) fs.chmodSync(path.join(stage, dir), 0o777);
    });
    const c = context(s3);
    const { run } = c.sys;
    let seen = 0;
    c.ctx.sys.run = (cmd, args, opts) => {
      const result = run(cmd, args, opts);
      if (cmd === "tar" && args[0]?.startsWith("-xp")) {
        const closed = [];
        for (let dir = args[args.indexOf("-C") + 1] ?? ""; dir.startsWith(`${env.paths.backupTmp}/`); dir = path.dirname(dir)) {
          if ((fs.statSync(dir).mode & 0o077) === 0) closed.push(dir);
        }
        assert.ok(closed.length > 0, `tidak ada folder 700 di atas ${args.join(" ")}`);
        seen += 1;
      }
      return result;
    };
    await restoreAndStart(c.ctx, "words", "latest", keys.privateKey, { withEnv: false });
    assert.equal(seen, 1);
  });

  it("symlink berantai yang keluar folder ditolak walau teksnya terlihat di dalam", async () => {
    await app();
    const s3 = await forge([{ path: "a/" }], (stage) => {
      const a = path.join(stage, "files", "a");
      fs.mkdirSync(path.join(a, "dalam"), { recursive: true });
      fs.mkdirSync(path.join(a, "atas"));
      fs.symlinkSync("../atas", path.join(a, "dalam", "satu"));
      fs.symlinkSync("dalam/satu/../../x", path.join(a, "dua"));
    });
    await refused(s3, /symlink keluar folder/);
  });

  it("bit setuid dibuang; database diperiksa tanpa berkas -wal/-journal dari arsip", async () => {
    const target = await app();
    const s3 = await forge([{ path: "a/" }], (stage) => {
      fs.mkdirSync(path.join(stage, "files", "a"));
      fs.writeFileSync(path.join(stage, "files", "a", "alat"), "x");
      fs.chmodSync(path.join(stage, "files", "a", "alat"), 0o6755);
    });
    await restoreAndStart(context(s3).ctx, "words", "latest", keys.privateKey, { withEnv: false });
    assert.equal(fs.statSync(path.join(target.shared, "a", "alat")).mode & 0o7777, 0o755);

    const db = await forge([{ path: "data/app.db", sqlite: true, sha256: sha256("isi") }], (stage) => {
      fs.mkdirSync(path.join(stage, "files", "data"));
      fs.writeFileSync(path.join(stage, "files", "data", "app.db"), "isi");
      for (const suffix of ["-wal", "-shm", "-journal"]) fs.symlinkSync(path.join(outside, "rahasia", "shadow"), path.join(stage, "files", "data", `app.db${suffix}`));
    });
    /** @type {string[][]} */
    const seen = [];
    const snapshot = (/** @type {string} */ source, /** @type {string} */ _target, /** @type {string} */ user) => {
      seen.push([user, ...fs.readdirSync(path.dirname(source))]);
      return { ok: true };
    };
    const result = await verifyBackup({ ...context(db).ctx, snapshot }, db.client, "words", "latest", keys.privateKey);
    assert.deepEqual([result.problems, seen], [[], [["app-words", "0.db"]]]);
  });
});

describe("folder data app berisi jebakan saat dicadangkan", () => {
  it("symlink keluar folder dilewati dengan catatan, yang di dalam ikut; hasilnya bisa dipulihkan dengan mode yang sama", async () => {
    const target = await app(["data/files"]);
    const files = path.join(target.shared, "data", "files");
    fs.mkdirSync(path.join(files, "sub", "tertutup"), { recursive: true });
    fs.writeFileSync(path.join(files, "sub", "isi.txt"), "isi");
    fs.writeFileSync(path.join(files, "nama\nbaris"), "aneh");
    fs.linkSync(path.join(files, "sub", "isi.txt"), path.join(files, "kembar.txt"));
    fs.symlinkSync("sub/isi.txt", path.join(files, "dalam"));
    fs.symlinkSync("../files/sub", path.join(files, "naik-turun"));
    // Keluar lalu kembali lewat nama foldernya sendiri: tujuannya tetap di dalam.
    fs.symlinkSync("../../../data/files", path.join(files, "sub", "akar"));
    fs.symlinkSync("belum-ada", path.join(files, "gantung"));
    fs.symlinkSync("..", path.join(files, "induk"));
    fs.symlinkSync("../lain/sub", path.join(files, "tetangga"));
    fs.symlinkSync("../dalam", path.join(files, "sub", "naik"));
    fs.symlinkSync(path.join(outside, "rahasia"), path.join(files, "luar"));
    fs.chmodSync(path.join(files, "sub", "isi.txt"), 0o640);
    fs.chmodSync(path.join(files, "sub", "tertutup"), 0o700);
    fs.chmodSync(path.join(files, "sub"), 0o2775);
    fs.chmodSync(files, 0o750);
    const s3 = storage();
    const result = (await runBackup(context(s3).ctx)).words;
    assert.equal(result?.ok, true, result?.error ?? "");
    assert.deepEqual(result?.warnings, ["data/files: 3 symlink keluar folder dilewati"]);

    fs.rmSync(files, { recursive: true });
    await restoreAndStart(context(s3).ctx, "words", "latest", keys.privateKey, { withEnv: false });
    const list = spawnSync("find", [files, "-printf", "%m %y %P %l;"], { encoding: "utf8" }).stdout.split(";").filter(Boolean).sort();
    assert.deepEqual(list, [
      "2775 d sub ", "640 f kembar.txt ", "640 f sub/isi.txt ", "644 f nama\nbaris ", "700 d sub/tertutup ", "750 d  ",
      "777 l dalam sub/isi.txt", "777 l gantung belum-ada", "777 l sub/naik ../dalam",
      "777 l naik-turun ../files/sub", "777 l sub/akar ../../../data/files",
    ].map((l) => (l.startsWith("644") ? l.replace("644", (0o666 & ~process.umask()).toString(8)) : l)).sort());
    assert.equal(fs.readFileSync(path.join(files, "sub", "isi.txt"), "utf8"), "isi");
  });

  it("FIFO atau berkas yang tidak dapat dibaca user app → gagal dengan pesan jelas, tidak menggantung", { timeout: 20_000 }, async () => {
    const target = await app(["data/x"]);
    const x = path.join(target.shared, "data", "x");
    assert.equal(spawnSync("mkfifo", [x]).status, 0);
    const error = async () => (await runBackup(context(storage()).ctx)).words?.error ?? "";
    assert.match(await error(), /data\/x: bukan berkas atau folder biasa/);
    fs.rmSync(x);
    fs.mkdirSync(x);
    spawnSync("mkfifo", [path.join(x, "pipa")]);
    assert.match(await error(), /pipa/);
    fs.rmSync(x, { recursive: true });
    const socket = net.createServer();
    await new Promise((resolve) => socket.listen(x, () => resolve(undefined)));
    try {
      assert.match(await error(), /data\/x: bukan berkas atau folder biasa/);
    } finally {
      await new Promise((resolve) => socket.close(resolve));
    }
    fs.writeFileSync(x, "x", { mode: 0o000 });
    assert.match(await error(), /data\/x: .*EACCES/);
  });

  it("isi folder yang tidak dapat dibaca user app dilewati dengan catatan", async () => {
    const target = await app(["data/files"]);
    const files = path.join(target.shared, "data", "files");
    fs.mkdirSync(files);
    fs.writeFileSync(path.join(files, "bisa"), "x");
    fs.writeFileSync(path.join(files, "tidak"), "x", { mode: 0o000 });
    const s3 = storage();
    const result = (await runBackup(context(s3).ctx)).words;
    assert.deepEqual([result?.ok, result?.warnings], [true, ["data/files: 1 berkas atau folder tidak dapat dibaca pengguna Linux aplikasi, dilewati"]]);
  });

  it(".env berupa symlink tidak diikuti", async () => {
    const target = await app(["data/files"]);
    fs.rmSync(target.env);
    fs.symlinkSync(path.join(outside, "rahasia", "shadow"), target.env);
    const s3 = storage();
    const result = (await runBackup(context(s3).ctx)).words;
    assert.match(result?.error ?? "", /\.env: bukan berkas biasa/);
    assert.equal(s3.objects.size, 0);
  });
});

/** @param {string} dir */
const tree = (dir) => spawnSync("find", [dir, "-printf", "%y %P %l\n"], { encoding: "utf8" }).stdout;

describe("path cadangan yang bersarang: root tidak menulis lewat symlink di folder kerja", () => {
  /**
   * Cadangkan `paths`; `swap` dijalankan tepat setelah salinan ke-`after` dibuka, seperti app yang menukar isinya di
   * antara dua path. @param {string[]} paths @param {(data: string) => void} fill @param {(data: string) => void} [swap] @param {number} [after]
   */
  async function nested(paths, fill, swap = () => {}, after = 1) {
    const target = await app(paths);
    const data = path.join(target.shared, "data");
    fill(data);
    const s3 = storage();
    const c = context(s3);
    const { run } = c.sys;
    let opened = 0;
    c.ctx.sys.run = (cmd, args, opts) => {
      const result = run(cmd, args, opts);
      if (cmd === "tar" && args[0]?.startsWith("-xp") && ++opened === after) swap(data);
      return result;
    };
    const before = tree(outside);
    const result = (await runBackup(c.ctx)).words;
    assert.equal(tree(outside), before, "ada yang tertulis di luar");
    return { s3, result, target };
  }
  /** @param {string} dir @param {string} file */
  const real = (dir, file) => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file), "dari aplikasi");
  };

  it("symlink lewat komponen yang belum ada, yang lalu datang dari path lain (r → . membuat setiap .. benar-benar naik)", async () => {
    const link = `k/${"r/".repeat(30)}${"../".repeat(30)}${outside.slice(1)}`;
    const { result, s3 } = await nested(
      ["data", "data/k", "data/L/note.txt"],
      (data) => fs.symlinkSync(link, path.join(data, "L")),
      (data) => {
        fs.mkdirSync(path.join(data, "k"));
        fs.symlinkSync(".", path.join(data, "k", "r"));
        real(path.join(data, "L"), "note.txt");
      },
    );
    assert.match(result?.error ?? "", /^data\/L\/note\.txt: data\/L bukan folder biasa/);
    assert.equal(s3.objects.size, 0);
  });

  it("symlink yang tidak bisa diputuskan dianggap keluar; yang wajar tetap ikut", async () => {
    const long = `${"./".repeat(1900)}berkas`;
    /** @type {Record<string, string>} */
    const links = {
      // ditolak
      "t-hilang": "hilang/../berkas", "t-hilang2": "sub/hilang/a/../../../berkas", "t-berkas": "berkas/../sub", "t-berkas2": "berkas/.",
      "t-rantai": "sub/hilang2", "sub/hilang2": "hilang/..", "t-putar1": "t-putar2", "t-putar2": "t-putar1", "t-sendiri": "t-sendiri",
      "t-nama": `${"n".repeat(300)}/../berkas`, "t-panjang": `${"n".repeat(300)}`, "t-naik": "../../words/shared/data/berkas", "t-lain": "../a/x", "t-mutlak": "/etc",
      // ikut
      "y-gantung": "sub/hilang/lagi", "y-titik": ".//sub/./", "y-rantai": "y-titik/../berkas", "y-panjang": long, "y-kembali": "sub/../../data/berkas", "sub/y-akar": "..",
    };
    const { result, s3, target } = await nested(["data"], (data) => {
      fs.mkdirSync(path.join(data, "sub"));
      fs.writeFileSync(path.join(data, "berkas"), "x");
      for (const [name, to] of Object.entries(links)) fs.symlinkSync(to, path.join(data, name));
    });
    assert.equal(result?.ok, true, result?.error ?? "");
    assert.deepEqual(result?.warnings, ["data: 14 symlink keluar folder dilewati"]);
    const data = path.join(target.shared, "data");
    fs.rmSync(data, { recursive: true });
    await restoreAndStart(context(s3).ctx, "words", "latest", keys.privateKey, { withEnv: false });
    assert.deepEqual([...fs.readdirSync(data), ...fs.readdirSync(path.join(data, "sub"))].filter((n) => /^(t|y)-|hilang/.test(n)).sort(), ["y-akar", "y-gantung", "y-kembali", "y-panjang", "y-rantai", "y-titik"]);
  });

  it("database di dalam folder yang juga terdaftar: snapshot-nya yang dipakai, urutan apa pun", async () => {
    for (const list of [["data", "data/app.db"], ["data/app.db", "data"]]) {
      const { result, s3 } = await nested(list, (data) => {
        const db = new DatabaseSync(path.join(data, "app.db"));
        db.exec("PRAGMA journal_mode=WAL; CREATE TABLE t (x)");
        db.close();
      });
      assert.equal(result?.ok, true, result?.error ?? "");
      const checked = await verifyBackup(context(s3).ctx, s3.client, "words", "latest", keys.privateKey);
      assert.deepEqual([checked.problems, checked.manifest.files.map((f) => f.path)], [[], list.map((p) => (p === "data" ? "data/" : p))]);
      env.cleanup();
      env = createTestEnv();
      outside = path.join(env.root, "luar");
      fs.mkdirSync(outside);
    }
  });

  it("mode database kembali seperti semula, juga yang hanya-baca; bit setuid tidak ikut", async () => {
    const modes = { "data/a.db": 0o640, "data/b.db": 0o400, "data/c.db": 0o6660 };
    const { result, s3, target } = await nested(["data", ...Object.keys(modes)], (data) => {
      for (const [rel, mode] of Object.entries(modes)) {
        const file = path.join(path.dirname(data), rel);
        const db = new DatabaseSync(file);
        db.exec("PRAGMA journal_mode=WAL; CREATE TABLE t (x)");
        db.close();
        fs.chmodSync(file, mode);
      }
    });
    assert.deepEqual([result?.error, result?.warnings], [null, []]);
    assert.deepEqual((await verifyBackup(context(s3).ctx, s3.client, "words", "latest", keys.privateKey)).problems, []);
    fs.rmSync(path.join(target.shared, "data"), { recursive: true });
    await restoreAndStart(context(s3).ctx, "words", "latest", keys.privateKey, { withEnv: false });
    assert.deepEqual(Object.keys(modes).map((rel) => fs.statSync(path.join(target.shared, rel)).mode & 0o7777), [0o640, 0o400, 0o660]);
  });

  it("-wal yang terdaftar sendiri tidak hilang", async () => {
    for (const list of [["data/app.db", "data/app.db-wal"], ["data/app.db-wal", "data/app.db"]]) {
      const { result } = await nested(list, (data) => {
        new DatabaseSync(path.join(data, "app.db")).exec("CREATE TABLE t (x)");
        fs.writeFileSync(path.join(data, "app.db-wal"), "");
      });
      assert.equal(result?.ok, true, result?.error ?? "");
      env.cleanup();
      env = createTestEnv();
      outside = path.join(env.root, "luar");
      fs.mkdirSync(outside);
    }
  });

  it("folder bersarang yang digabung: symlink di salinan pertama tidak diikuti, urutan apa pun", async () => {
    for (const list of [["data", "data/x"], ["data/x", "data"]]) {
      const { result, s3, target } = await nested(
        list,
        (data) => {
          fs.mkdirSync(path.join(data, "x", "r"), { recursive: true });
          fs.symlinkSync("r", path.join(data, "x", "L"));
        },
        (data) => real(path.join(data, "x", "L"), "note.txt"),
      );
      assert.equal(result?.ok, true, result?.error ?? "");
      fs.rmSync(path.join(target.shared, "data"), { recursive: true });
      await restoreAndStart(context(s3).ctx, "words", "latest", keys.privateKey, { withEnv: false });
      assert.deepEqual(fs.readdirSync(path.join(target.shared, "data", "x", "r")), []);
      env.cleanup();
      env = createTestEnv();
      outside = path.join(env.root, "luar");
      fs.mkdirSync(outside);
    }
  });
});

describe("folder kerja", () => {
  it("symlink, bukan folder, atau bisa ditulis semua user → backup, verify, dan restore menolak; tidak ada yang ditulis di sana", async () => {
    const target = await app(["data/files"]);
    fs.mkdirSync(path.join(target.shared, "data", "files"));
    const s3 = storage();
    assert.equal((await runBackup(context(s3).ctx)).words?.ok, true);
    const { backupTmp } = env.paths;
    /** @type {(() => void)[]} */
    const traps = [
      () => fs.symlinkSync(outside, backupTmp),
      () => fs.writeFileSync(backupTmp, ""),
      () => {
        fs.mkdirSync(backupTmp);
        fs.chmodSync(backupTmp, 0o777);
      },
    ];
    for (const trap of traps) {
      fs.rmSync(backupTmp, { recursive: true, force: true });
      trap();
      const message = /^folder kerja pencadangan tidak aman: .*shiplite-backup harus folder biasa milik root/;
      assert.match((await runBackup(context(s3).ctx)).words?.error ?? "", message);
      assert.match(readBackupState(env.paths).apps.words?.error ?? "", message);
      const c = context(s3);
      const reject = (/** @type {unknown} */ e) => e instanceof BackupError && message.test(e.message);
      await assert.rejects(restoreAndStart(c.ctx, "words", "latest", keys.privateKey, { withEnv: false }), reject);
      await assert.rejects(verifyBackup(c.ctx, s3.client, "words", "latest", keys.privateKey), reject);
      assert.deepEqual(c.calls, []);
      assert.deepEqual(fs.readdirSync(outside), ["rahasia"]);
    }
    // Induknya juga diperiksa (pekerjaan panel memakai folder di dalam folder kerja).
    fs.rmSync(backupTmp, { recursive: true, force: true });
    fs.symlinkSync(outside, backupTmp);
    const c = context(s3);
    const nested = { ...c.ctx, paths: { ...env.paths, backupTmp: path.join(backupTmp, "job-20261222000000-abcdef") } };
    await assert.rejects(verifyBackup(nested, s3.client, "words", "latest", keys.privateKey), /tidak aman/);
    assert.deepEqual(fs.readdirSync(outside), ["rahasia"]);
  });
});

describe("a declared path below a symlink", () => {
  it("a symlink above the path that leaves the shared folder is refused and nothing is uploaded; one that stays inside is followed as in 0.5", async () => {
    const target = await app(["data/biasa", "data/link/rahasia/shadow"]);
    const data = path.join(target.shared, "data");
    fs.writeFileSync(path.join(data, "biasa"), "x");
    fs.mkdirSync(path.join(data, "asli", "rahasia"), { recursive: true });
    fs.writeFileSync(path.join(data, "asli", "rahasia", "shadow"), "di dalam");

    // Out of shared: refused, nothing uploaded.
    fs.symlinkSync(outside, path.join(data, "link"));
    const bad = storage();
    const refusedBackup = (await runBackup(context(bad).ctx)).words;
    assert.deepEqual([refusedBackup?.ok, bad.objects.size], [false, 0]);
    assert.match(refusedBackup?.error ?? "", /^data\/link\/rahasia\/shadow: data\/link adalah symlink/);
    assert.deepEqual(fs.readdirSync(env.paths.backupTmp), []);

    // Inside shared: followed, the file is backed up (a nightly backup that worked on 0.5 keeps working).
    fs.rmSync(path.join(data, "link"), { force: true });
    fs.symlinkSync("asli", path.join(data, "link"));
    const good = storage();
    const madeOk = (await runBackup(context(good).ctx)).words;
    assert.equal(madeOk?.error, null);
    assert.equal(good.objects.size, 1);
  });

  it("the restore is refused before the app stops; with a folder in its place the same backup is restored", async () => {
    const target = await app(["data/sub/dalam/isi"]);
    const sub = path.join(target.shared, "data", "sub");
    fs.mkdirSync(path.join(sub, "dalam"), { recursive: true });
    fs.writeFileSync(path.join(sub, "dalam", "isi"), "cadangan");
    const s3 = storage();
    assert.equal((await runBackup(context(s3).ctx)).words?.error, null);

    fs.renameSync(sub, path.join(target.shared, "data", "lama"));
    fs.mkdirSync(path.join(outside, "dalam"));
    fs.writeFileSync(path.join(outside, "dalam", "isi"), "milik orang lain");
    fs.symlinkSync(outside, sub);
    const c = context(s3);
    await assert.rejects(restoreAndStart(c.ctx, "words", "latest", keys.privateKey, { withEnv: false }), (/** @type {unknown} */ e) => {
      assert.ok(e instanceof BackupError);
      assert.match(e.message, /data tidak diubah:\n  - data\/sub\/dalam\/isi: data\/sub adalah symlink/);
      return true;
    });
    assert.deepEqual(c.calls.filter((call) => call.startsWith("systemctl")), []);
    assert.deepEqual(fs.readdirSync(path.join(outside, "dalam")), ["isi"]);
    assert.equal(fs.readFileSync(path.join(outside, "dalam", "isi"), "utf8"), "milik orang lain");

    // A symlink that stays inside shared is followed, so the restore writes through it as 0.5 did.
    fs.unlinkSync(sub);
    fs.mkdirSync(path.join(target.shared, "data", "nyata", "dalam"), { recursive: true });
    fs.symlinkSync("nyata", sub);
    await restoreAndStart(context(s3).ctx, "words", "latest", keys.privateKey, { withEnv: false });
    assert.equal(fs.readFileSync(path.join(target.shared, "data", "nyata", "dalam", "isi"), "utf8"), "cadangan");
  });
});

describe("work in the data folder of an app on a real server", () => {
  // Here `unshare` is refused, because these tests do not run as root. backup-root.test.js has the case where it works.
  it("without the view of the app nothing runs at all: no other way to the files", { skip: process.getuid?.() === 0 ? "not as root" : false }, async () => {
    const target = await app(["data/isi"]);
    const data = path.join(target.shared, "data");
    fs.writeFileSync(path.join(data, "isi"), "x");
    const own = `${process.getuid?.()}\n`;
    const { sys } = fakeSystem({ runHook: (cmd) => (cmd === "id" ? { status: 0, stdout: own, stderr: "" } : undefined) });
    const root = mock.method(/** @type {{ getuid: () => number }} */ (process), "getuid", () => 0);
    try {
      const user = asAppUser(sys, target);
      const refused = /tidak dapat dipisahkan dari aplikasi lain/;
      assert.throws(() => user.call("mkdirs", { base: data, folders: ["baru"] }), refused);
      assert.throws(() => user.call("inspect", { file: path.join(data, "isi") }), refused);
      assert.throws(() => user.run("touch", [path.join(data, "sentuh")]), refused);
    } finally {
      root.mock.restore();
    }
    assert.deepEqual(fs.readdirSync(data), ["isi"]);
  });
});
