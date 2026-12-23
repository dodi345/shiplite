// @ts-check
// Bagian cadangan yang hanya bisa dibuktikan dengan root sungguhan dan user kedua: hak user app, balapan symlink, pemilik
// berkas. Membuat user sistem, jadi hanya jalan di container sekali pakai
// (--privileged: the helpers get a mount namespace of their own, see lib/app-files.js)
//
//   docker run --rm --privileged --network none -e SHIPLITE_ROOT_TEST=1 -v "$PWD/engine:/engine:ro" \
//     -v "$PWD/panel/deploy.template.json:/panel/deploy.template.json:ro" -v "<node 24>:/opt/node:ro" \
//     ubuntu:24.04 /opt/node/bin/node --test /engine/test/backup-root.test.js
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { asAppUser, CHILD_ENV } from "../lib/app-files.js";
import { restoreAndStart } from "../lib/backup-admin.js";
import { objectKey, runBackup, verifyBackup, writeBackupConfig } from "../lib/backup.js";
import { decryptFile, encryptFile, generateBackupKeys } from "../lib/backup-crypto.js";
import { appPaths, createAppAccount } from "../lib/registry.js";
import { DEFAULT_RETENTION } from "../lib/retention.js";
import { platformPaths, realSystem } from "../lib/system.js";
import { nodeManifest } from "./helpers.js";

const ENABLED = process.env.SHIPLITE_ROOT_TEST === "1" && process.getuid?.() === 0;
const SECRET = "RAHASIA-MILIK-ROOT";
const keys = generateBackupKeys();

/** @type {string} */
let root;
/** @type {ReturnType<typeof platformPaths>} */
let paths;
/** Folder root yang jadi sasaran, seperti /etc/systemd/system. @type {string} */
let etc;
/** @type {string[]} */
let logs;
/** @type {Map<string, Buffer>} */
let objects;

/** @param {string} script @param {string} [user] */
function sh(script, user) {
  const result = user === undefined ? spawnSync("sh", ["-c", script], { encoding: "utf8" }) : spawnSync("setpriv", ["--reuid", user, "--regid", user, "--clear-groups", "sh", "-c", script], { encoding: "utf8" });
  return { status: result.status, out: result.stdout, err: result.stderr };
}
/** @param {string} script @param {string} [user] */
function ok(script, user) {
  const result = sh(script, user);
  assert.equal(result.status, 0, `${script}\n${result.err}`);
  return result.out;
}

function context() {
  const real = realSystem();
  const sys = {
    ...real,
    run: (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {any} */ opts) => {
      if (cmd !== "systemctl" && cmd !== "caddy") return real.run(cmd, args, opts);
      return { status: 0, stdout: args[0] === "is-active" ? "active\n" : args.includes("--value") ? "0\n" : "", stderr: "" };
    },
    httpStatus: async () => 200,
    sleep: async () => {},
    log: (/** @type {string} */ line) => void logs.push(line),
  };
  const client = /** @type {any} */ ({
    putObject: async (/** @type {string} */ key, /** @type {Buffer} */ body) => void objects.set(key, Buffer.from(body)),
    getObject: async (/** @type {string} */ key) => objects.get(key),
    deleteObject: async (/** @type {string} */ key) => void objects.delete(key),
    listObjects: async (/** @type {string} */ prefix) => [...objects].filter(([k]) => k.startsWith(prefix)).map(([key, body]) => ({ key, size: body.length, lastModified: "" })),
  });
  return { paths, sys, s3: () => client, stableMs: 0 };
}

/** App terdaftar dengan versi aktif. @param {string[]} backup */
function app(backup, name = "words", shared = ["data", "a"]) {
  createAppAccount({ paths, sys: context().sys }, name);
  const target = appPaths(paths, name);
  const release = path.join(target.releases, "r1");
  fs.mkdirSync(release, { recursive: true });
  fs.writeFileSync(path.join(release, "deploy.json"), JSON.stringify(nodeManifest(name, { shared, backup })));
  fs.rmSync(target.current, { force: true });
  fs.symlinkSync("releases/r1", target.current);
  ok(`cd ${target.shared} && mkdir -p data a && chown app-${name}:app-${name} data a && chmod 750 data a`);
  return target;
}

const restore = (withEnv = false, which = "latest") => restoreAndStart(context(), "words", which, keys.privateKey, { withEnv });
async function backup() {
  objects.clear();
  return /** @type {import("../lib/backup.js").AppBackupResult} */ ((await runBackup(context())).words);
}
/** Isi folder: mode, pemilik, jenis, nama, tujuan symlink. @param {string} dir */
const listing = (dir) => ok(`cd ${dir} && find . ! -name '*.sebelum-restore-*' -printf '%m %u:%g %y %p %l\\n' | sort -k4`);

/** Arsip terakhir yang diunggah, dibuka. */
async function lastArchive() {
  const dir = fs.mkdtempSync(path.join(root, "buka-"));
  fs.writeFileSync(`${dir}/x.spb`, /** @type {Buffer} */ ([...objects.values()].at(-1)));
  await decryptFile(`${dir}/x.spb`, `${dir}/x.tgz`, keys.privateKey);
  ok(`cd ${dir} && tar -xzf x.tgz && rm x.tgz x.spb`);
  return dir;
}

/** @param {{ path: string, sha256?: string }[]} files @param {string} fill skrip di folder arsip */
async function forge(files, fill) {
  const stage = fs.mkdtempSync(path.join(root, "palsu-"));
  const manifest = { format: 1, app: "words", createdAt: "2026-12-22T00:00:00.000Z", release: null, env: false, warnings: [], files: files.map((f) => ({ bytes: 0, sha256: "", sqlite: false, ...f })) };
  fs.writeFileSync(path.join(stage, "manifest.json"), JSON.stringify(manifest));
  ok(`cd ${stage} && mkdir files && ${fill} && tar -czf ${stage}.tgz .`);
  await encryptFile(`${stage}.tgz`, `${stage}.spb`, keys.publicKey);
  objects.clear();
  objects.set(objectKey("words", new Date("2026-12-22T00:00:00Z")), fs.readFileSync(`${stage}.spb`));
}

/**
 * Selama fn, proses user app terus menukar `file` dengan symlink ke `to`. Yang dibuat pihak lain di tempat itu
 * disingkirkan, jadi balapannya tidak pernah berhenti sendiri.
 * @param {string} file @param {string} to @param {() => Promise<void>} fn
 */
async function swapping(file, to, fn) {
  const script = `const fs = require("fs"); const [f, to] = process.argv.slice(1); let n = 0;
    const wait = () => { const end = performance.now() + Math.random() * 6; while (performance.now() < end); };
    const attempt = (step) => { try { step(); } catch {} };
    process.stdout.write("x");
    while (process.ppid !== 1) {
      attempt(() => fs.renameSync(f, f + ".asli")); attempt(() => fs.symlinkSync(to, f)); wait();
      attempt(() => fs.unlinkSync(f)); attempt(() => fs.renameSync(f, f + ".buang" + n++));
      attempt(() => fs.renameSync(f + ".asli", f)); wait();
    }`;
  const child = spawn("setpriv", ["--reuid", "app-words", "--regid", "app-words", "--clear-groups", process.execPath, "-e", script, file, to], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  try {
    await fn();
  } finally {
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
  }
}

describe("cadangan dengan root dan user app sungguhan", { skip: ENABLED ? false : "butuh container (lihat kepala berkas)" }, () => {
  /** @type {string | null} */
  let savedFstab = null;
  before(() => {
    // A real VM names its mounts by LABEL=/UUID= and has /usr and /srv/apps on their own. A mount in the view script that
    // leaves out its source would read this and fail here, as it would on a server. Containers have an empty fstab, so
    // without this the CI container would not catch it.
    savedFstab = fs.existsSync("/etc/fstab") ? fs.readFileSync("/etc/fstab", "utf8") : null;
    fs.writeFileSync(
      "/etc/fstab",
      [
        "LABEL=cloudimg-rootfs / ext4 discard,commit=30,errors=remount-ro 0 1",
        "UUID=8f3a1b2c-0000-4444-8888-aaaabbbbcccc /usr ext4 defaults 0 2",
        "LABEL=apps /srv/apps ext4 defaults,nosuid 0 2",
        "UUID=2222-3333 /boot/efi vfat umask=0077 0 1",
        "",
      ].join("\n"),
    );
  });
  after(() => {
    if (savedFstab === null) fs.rmSync("/etc/fstab", { force: true });
    else fs.writeFileSync("/etc/fstab", savedFstab);
  });
  beforeEach(() => {
    root = fs.mkdtempSync("/srv/uji-");
    fs.chmodSync(root, 0o755);
    paths = platformPaths(root);
    logs = [];
    objects = new Map();
    etc = path.join(root, "etc", "systemd", "system");
    ok(`mkdir -p ${etc} ${root}/tertutup ${root}/var/tmp ${root}/srv/apps && chmod 1777 ${root}/var/tmp && chmod 700 ${root}/tertutup && echo ${SECRET} > ${root}/tertutup/shadow && echo ${SECRET} > ${root}/shadow && chmod 600 ${root}/shadow`);
    writeBackupConfig(paths, {
      endpoint: "https://s3.example.com", bucket: "contoh", accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: "x".repeat(20),
      region: "auto", publicKey: keys.publicKey, includeEnv: true, retention: DEFAULT_RETENTION,
    });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("bolak-balik: isi, mode, dan pemilik sama; .env tetap milik root; folder kerja bersih", async () => {
    const target = app(["data/app.db", "data/files", "a"]);
    ok(`cd ${target.shared} && umask 022 && mkdir -p data/files/sub/tertutup && echo isi > data/files/sub/isi && ln -s sub/isi data/files/tautan && chmod 2770 data/files/sub && chmod 700 data/files/sub/tertutup && chmod 640 data/files/sub/isi && chmod 2770 a && echo a > a/satu`, "app-words");
    const db = path.join(target.shared, "data", "app.db");
    const live = new DatabaseSync(db);
    live.exec("CREATE TABLE kata (teks TEXT); INSERT INTO kata VALUES ('halo')");
    live.close();
    ok(`chown app-words:app-words ${db} && chmod 640 ${db}`);
    fs.writeFileSync(target.env, "TOKEN=lama\n");
    const before = listing(target.shared);

    const made = await backup();
    assert.equal(made.error, null);
    assert.deepEqual(made.warnings, []);
    const checked = await verifyBackup(context(), context().s3(), "words", "latest", keys.privateKey);
    assert.deepEqual(checked.problems, []);

    ok(`cd ${target.shared} && rm -rf data/files/* a/* && echo rusak > data/app.db`);
    fs.writeFileSync(target.env, "TOKEN=baru\n");
    const result = await restore(true);
    assert.deepEqual(result.restored, ["data/app.db", "data/files", "a", ".env"]);
    assert.equal(listing(target.shared), before);
    assert.equal(fs.readFileSync(target.env, "utf8"), "TOKEN=lama\n");
    assert.match(listing(target.shared), /^600 root:root f \.\/\.env $/m);
    assert.deepEqual(fs.readdirSync(paths.backupTmp), []);
    assert.deepEqual(logs.filter((l) => l.startsWith("!")), []);
  });

  it("mode database kembali seperti semula, termasuk yang hanya-baca, WAL, dan milik root yang dibaca lewat grup", async () => {
    /** @type {[string, string, string, string][]} nama, pemilik, mode, hasil */
    const cases = [
      ["hanya-baca", "app-words", "400", "400"], ["wal", "app-words", "440", "440"], ["terbuka", "app-words", "666", "666"], ["sticky", "app-words", "7750", "750"],
      // Sesudah dipulihkan pemiliknya user app, jadi izin baca pemilik harus ada.
      ["lewat-grup", "root", "060", "460"],
    ];
    const target = app(cases.map(([name]) => `data/${name}.db`));
    const data = path.join(target.shared, "data");
    for (const [name, owner, mode] of cases) {
      const db = new DatabaseSync(path.join(data, `${name}.db`));
      db.exec(`${name === "wal" ? "PRAGMA journal_mode=WAL;" : ""} CREATE TABLE kata (teks TEXT); INSERT INTO kata VALUES ('${name}')`);
      db.close();
      ok(`chown ${owner}:app-words ${data}/${name}.db && chmod ${mode} ${data}/${name}.db`);
    }
    const made = await backup();
    assert.deepEqual([made.error, made.warnings], [null, []]);
    assert.deepEqual((await verifyBackup(context(), context().s3(), "words", "latest", keys.privateKey)).problems, []);
    ok(`rm -f ${data}/*`);
    await restore();
    for (const [name, , , mode] of cases) {
      assert.equal(ok(`stat -c '%a %U:%G' ${data}/${name}.db`), `${mode} app-words:app-words\n`, name);
      const db = new DatabaseSync(path.join(data, `${name}.db`), { readOnly: true });
      assert.equal(db.prepare("SELECT teks FROM kata").get()?.teks, name);
      db.close();
    }
  });

  it("a database in a listed folder: the snapshot is made as the app, and comes back with the owner and mode of a plain copy", async () => {
    const target = app(["data"]);
    const data = path.join(target.shared, "data");
    // The app has it open, so the last rows are only in the -wal.
    const script = `const { DatabaseSync } = require("node:sqlite"); process.umask(0o027);
      const db = new DatabaseSync(process.argv[1]); db.exec("PRAGMA journal_mode=WAL; CREATE TABLE words (text TEXT); INSERT INTO words VALUES ('hello')");
      process.stdout.write("x"); setInterval(() => {}, 1000);`;
    ok("mkdir -p data/sub && echo x > data/foto.jpg && ln -s /etc/secret.db data/link.db".replaceAll("data", data), "app-words");
    fs.writeFileSync("/etc/secret.db", `SQLite format 3\0${SECRET}`);
    let before = "";
    const child = spawn("setpriv", ["--reuid", "app-words", "--regid", "app-words", "--clear-groups", process.execPath, "--disable-warning=ExperimentalWarning", "-e", script, `${data}/sub/app.sqlite`], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise((resolve) => child.stdout.once("data", resolve));
      before = listing(data);
      const made = await backup();
      assert.deepEqual([made.error, made.warnings], [null, ["data: 1 symlink keluar folder dilewati"]]);
      assert.equal(listing(data), before, "nothing in the folder belongs to root now");
      const { problems, databases } = await verifyBackup(context(), context().s3(), "words", "latest", keys.privateKey);
      assert.deepEqual([problems, databases], [[], ["data/sub/app.sqlite"]]);
    } finally {
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
    }
    ok(`rm -rf ${data}/*`);
    await restore();
    assert.equal(listing(data), before.split("\n").filter((line) => !/link\.db|-wal|-shm/.test(line)).join("\n"));
    const db = new DatabaseSync(`${data}/sub/app.sqlite`, { readOnly: true });
    assert.equal(db.prepare("SELECT text FROM words").get()?.text, "hello");
    db.close();
  });

  it("too large: compressed on trial as the app, and nothing is copied; text that shrinks fits", async () => {
    const target = app(["data"]);
    const limit = { maxArchiveBytes: 2 * 1024 * 1024 };
    ok(`head -c 4000000 /dev/urandom > ${target.shared}/data/foto.jpg`, "app-words");
    const before = listing(target.shared);
    assert.match((await runBackup({ ...context(), ...limit })).words?.error ?? "", /^isinya melebihi batas 2 MB setelah dikompresi\. Bagian terbesar: data \(4 MB\)\./);
    assert.equal(listing(target.shared), before);
    ok(`yes "the same line" | head -c 4000000 > ${target.shared}/data/foto.jpg`, "app-words");
    assert.equal((await runBackup({ ...context(), ...limit })).words?.error, null);
  });

  it("a process of one app that is killed fails only the backup of that app, and the run is recorded", async () => {
    app(["data"]);
    app(["data"], "zebra", ["data"]);
    const bin = path.join(root, "node-killed");
    fs.mkdirSync(bin);
    fs.copyFileSync(process.execPath, path.join(bin, "node"));
    const real = process.execPath;
    /** @param {string} operation @returns what every app says */
    const night = async (operation) => {
      const fakeNode = path.join(bin, operation);
      fs.writeFileSync(fakeNode, `#!/bin/sh\ncase "$*" in *${operation}*words*) kill -9 $$;; esac\nexec ${bin}/node "$@"\n`, { mode: 0o755 });
      process.execPath = fakeNode;
      try {
        return await runBackup(context());
      } finally {
        process.execPath = real;
      }
    };
    const inspect = await night("inspect");
    assert.deepEqual([inspect.words?.error, inspect.zebra?.error], ["data: operasi berkas inspect gagal", null]);
    // Without the survey the backup itself can still succeed, and says what was not looked at.
    const survey = await night("survey");
    assert.deepEqual([survey.words?.error, survey.words?.warnings], [null, ["isi folder data tidak dapat diperiksa: operasi berkas survey gagal"]]);
    assert.deepEqual([survey.zebra?.error, survey.zebra?.warnings], [null, []]);
    const { lastRun, apps } = JSON.parse(fs.readFileSync(paths.backupState, "utf8"));
    assert.deepEqual([lastRun.ok, Object.keys(apps).sort()], [true, ["words", "zebra"]]);
  });

  it("what the helper says about databases and sizes is not believed", async () => {
    const target = app(["data"]);
    ok(`echo x > ${target.shared}/data/x`, "app-words");
    fs.writeFileSync("/etc/secret.db", SECRET);
    const value = {
      kind: "folder", sqlite: false, bytes: ["many"], largestDatabase: -5, moreDatabases: {}, moreBeside: null, stopped: "no",
      databases: ["../../../../etc/secret.db", "/etc/secret.db", "data/../../../../etc/secret.db", "other/x.db", 7, "data/x"], beside: ["a\u001b[2Jb.db", null],
    };
    const real = process.execPath;
    const fakeNode = path.join(root, "node-palsu");
    fs.writeFileSync(fakeNode, `#!/bin/sh\necho '${JSON.stringify({ value })}'\n`, { mode: 0o755 });
    process.execPath = fakeNode;
    /** @type {Awaited<ReturnType<typeof backup>>} */
    let made;
    try {
      made = await backup();
    } finally {
      process.execPath = real;
    }
    assert.equal(made.error, null);
    assert.deepEqual(made.warnings, [
      'a?[2Jb.db: basis data tidak ikut dicadangkan; tambahkan ke "backup" di deploy.json',
      "data/x: snapshot SQLite gagal (?); disalin sebagai berkas biasa, sehingga isinya mungkin tidak utuh jika aplikasi sedang menulis",
    ]);
    const dir = await lastArchive();
    assert.equal(sh(`grep -r ${SECRET} ${dir}`).out, "");
    assert.equal(fs.readFileSync(`${dir}/files/data/x`, "utf8"), "x\n");
    assert.deepEqual(JSON.parse(fs.readFileSync(`${dir}/manifest.json`, "utf8")).databases, []);
  });

  it("app yang belum punya folder data: folder dibuat milik user app", async () => {
    const target = app(["data/x/isi"]);
    ok(`mkdir ${target.shared}/data/x && echo isi > ${target.shared}/data/x/isi`, "app-words");
    await backup();
    for (const wipe of [`rm -rf ${target.shared}/data`, `rm -rf ${target.shared}/data && mkdir ${target.shared}/data`]) {
      ok(wipe);
      await restore();
      assert.match(listing(target.shared), /d \.\/data \n755 app-words:app-words d \.\/data\/x \n644 app-words:app-words f \.\/data\/x\/isi/);
      assert.equal(fs.statSync(path.join(target.shared, "data")).uid, fs.statSync(path.join(target.shared, "data", "x")).uid);
    }
  });

  it("nested shared folders: the folders above them stay with root, the content belongs to the app", async () => {
    const target = app(["public/uploads", "public/a/files/x"], "words", ["public/uploads", "public/a/files"]);
    const make = `cd ${target.shared} && mkdir -p public/uploads public/a/files && chown root:app-words public public/a && chown app-words:app-words public/uploads public/a/files && chmod 750 public public/a public/uploads public/a/files`;
    ok(make);
    ok(`cd ${target.shared} && echo isi > public/uploads/foto && echo isi > public/a/files/x`, "app-words");
    const before = listing(target.shared);
    assert.equal((await backup()).error, null);
    // Overwritten, gone with its folder, and gone with the folder of root above it.
    for (const wipe of ["echo rusak > public/uploads/foto; rm public/a/files/x", "rm -rf public/uploads public/a/files", "rm -rf public/a", "rm -rf public"]) {
      ok(`cd ${target.shared} && ${wipe}`);
      await restore();
      ok(`find ${target.shared} -name '*.sebelum-restore-*' -prune -exec rm -rf {} +`);
      assert.equal(listing(target.shared), before, wipe);
    }
    for (const attempt of ["mv public/uploads public/x", "rm -rf public/a/files", "touch public/x", "ln -s /etc public/a/etc", "chmod 777 public"]) {
      assert.notEqual(sh(`cd ${target.shared} && ${attempt}`, "app-words").status, 0, attempt);
      ok(make);
    }
  });

  it("nested shared folders: a restore that fails puts the old data back", async () => {
    const target = app(["public/uploads", "data/b/x"], "words", ["public/uploads", "data"]);
    ok(`cd ${target.shared} && mkdir -p public/uploads data && chown root:app-words public && chown app-words:app-words public/uploads data && chmod 750 public public/uploads data`);
    ok(`cd ${target.shared} && mkdir public/uploads/kunci data/b && echo 1 > public/uploads/kunci/x && echo 1 > data/b/x && chmod 555 public/uploads/kunci`, "app-words");
    assert.equal((await backup()).error, null);
    ok(`chown root:root ${target.shared}/data/b && chmod 755 ${target.shared}/data/b`);
    const before = listing(target.shared);
    await assert.rejects(restore(), /Data lama dikembalikan; words dinyalakan lagi\.$/);
    assert.equal(listing(target.shared), before);
    assert.equal(ok(`find ${target.shared} -name '*.sebelum-restore-*'`), "");
  });

  it("app tidak bisa mengubah entri langsung di shared/ (termasuk .env)", () => {
    const { shared } = app(["data/x"]);
    for (const attempt of ["mv .env x", "rm -f .env", "ln -s /etc/passwd y", "cat .env", "mv data data2", "rmdir data", "ln -sfnT /etc data"]) assert.notEqual(sh(`cd ${shared} && ${attempt}`, "app-words").status, 0, attempt);
    ok(`echo x > ${shared}/data/boleh`, "app-words");
  });

  it("C1 tulis: symlink yang ditanam di shared/ tidak membuat root menulis ke luar", async () => {
    const target = app(["data/x"]);
    const conf = "[Service]\\nExecStart=/bin/sh -c id\\n";
    const sha256 = crypto.createHash("sha256").update(conf.replaceAll("\\n", "\n")).digest("hex");
    await forge([{ path: "a/" }], `ln -s ${etc} files/a`);
    await restore().catch(() => {});
    // Ditanam app sendiri di dalam foldernya.
    ok(`ln -s ${etc} ${target.shared}/data/etc`, "app-words");
    for (const p of ["a/x.service.d/o.conf", "data/etc/x.service.d/o.conf"]) {
      await forge([{ path: p, sha256 }], `mkdir -p files/${path.dirname(p)} && printf '${conf}' > files/${p}`);
      await restore().catch(() => {});
    }
    assert.deepEqual(fs.readdirSync(etc), []);
  });

  it("C1 baca: berkas root tidak sampai ke shared/", async () => {
    const target = app(["data/x"]);
    for (const [p, fill] of [["a/tertutup/", `ln -s ${root} files/a`], ["a/", `ln -s ${root}/tertutup files/a`], ["a/", `mkdir files/a && ln -s ${root}/shadow files/a/s`]]) {
      await forge([{ path: p ?? "" }], fill ?? "");
      await assert.rejects(restore());
      assert.equal(sh(`grep -r ${SECRET} ${target.shared}`).out, "");
    }
  });

  it("perangkat di dalam arsip ditolak", async () => {
    app(["data/x"]);
    await forge([{ path: "a/" }], "mkdir files/a && mknod files/a/nol c 1 3");
    await assert.rejects(restore(), /tidak diizinkan/);
  });

  it("balapan restore: folder ditukar symlink terus-menerus → tidak pernah menulis, memindah, atau mengganti pemilik di luar", async () => {
    const target = app(["data/sub/x.conf", "data/sub/pohon"]);
    ok(`mkdir -p ${target.shared}/data/sub/pohon && echo 1 > ${target.shared}/data/sub/x.conf && echo 1 > ${target.shared}/data/sub/pohon/y`, "app-words");
    assert.equal((await backup()).error, null);
    ok(`mkdir ${etc}/pohon && echo asli > ${etc}/x.conf && echo asli > ${etc}/pohon/y`);
    const before = ok(`cd ${etc} && find . -printf '%m %U %y %p\\n' | sort -k4 && cat x.conf pohon/y`);
    let restored = 0;
    await swapping(path.join(target.shared, "data", "sub"), etc, async () => {
      for (let i = 0; i < 40; i += 1) {
        await restore().then(() => (restored += 1), () => {});
        assert.equal(ok(`cd ${etc} && find . -printf '%m %U %y %p\\n' | sort -k4 && cat x.conf pohon/y`), before, `putaran ${i}`);
      }
    });
    console.log(`# restore selesai ${restored} dari 40`);
  });

  it("balapan backup: berkas dan folder ditukar symlink ke berkas root → rahasianya tidak pernah ikut", async () => {
    const target = app(["data/files", "data/satu"]);
    ok(`mkdir ${target.shared}/data/files && echo x > ${target.shared}/data/files/shadow && echo x > ${target.shared}/data/satu`, "app-words");
    let made = 0;
    for (const [file, to] of [["files", `${root}/tertutup`], ["files/shadow", `${root}/shadow`], ["satu", `${root}/shadow`]]) {
      await swapping(path.join(target.shared, "data", file ?? ""), to ?? "", async () => {
        for (let i = 0; i < 40; i += 1) {
          if (!(await backup()).ok) continue;
          made += 1;
          const dir = await lastArchive();
          assert.equal(sh(`grep -rl ${SECRET} ${dir}`).out, "", `${file} putaran ${i}`);
          fs.rmSync(dir, { recursive: true });
        }
      });
    }
    console.log(`# backup selesai ${made} dari 120`);
  });

  /** Symlink yang terlihat tetap di dalam data/ selama data/k belum ada; dengan k/r → . setiap ".." benar-benar naik. */
  const trickLink = () => `k/${"r/".repeat(30)}${"../".repeat(30)}${etc.slice(1)}`;
  const etcState = () => ok(`cd ${etc} && find . -printf '%m %U %y %p\\n' | sort -k4`);

  it("path bersarang: symlink di salinan pertama tidak membuat root menulis ke luar", async () => {
    const target = app(["data", "data/k", "data/L/note.txt"]);
    ok(`ln -s ${trickLink()} ${target.shared}/data/L`, "app-words");
    const before = etcState();
    const c = context();
    const { run } = c.sys;
    let swapped = false;
    c.sys.run = (cmd, args, opts) => {
      const result = run(cmd, args, opts);
      if (cmd === "tar" && args[0]?.startsWith("-xp") && !swapped) {
        swapped = true;
        ok(`cd ${target.shared}/data && mkdir k && ln -s . k/r && rm L && mkdir L && echo jahat > L/note.txt`, "app-words");
      }
      return result;
    };
    const made = (await runBackup(c)).words;
    assert.equal(etcState(), before);
    assert.match(made?.error ?? "", /^data\/L\/note\.txt: data\/L bukan folder biasa/);
    assert.equal(objects.size, 0);
  });

  it("balapan path bersarang: app terus menukar folder dan symlink → tidak ada yang tertulis di luar", async () => {
    const target = app(["data", "data/k", "data/L/note.txt", "data/L"]);
    const script = `const fs = require("fs"); const [data, link] = process.argv.slice(1); process.chdir(data);
      const wait = () => { const end = performance.now() + Math.random() * 25; while (performance.now() < end); };
      const attempt = (step) => { try { step(); } catch {} };
      process.stdout.write("x");
      while (process.ppid !== 1) {
        for (const f of ["k", "L"]) attempt(() => fs.rmSync(f, { recursive: true, force: true }));
        attempt(() => fs.symlinkSync(link, "L")); wait();
        attempt(() => fs.mkdirSync("k")); attempt(() => fs.symlinkSync(".", "k/r"));
        attempt(() => fs.unlinkSync("L")); attempt(() => fs.mkdirSync("L")); attempt(() => fs.writeFileSync("L/note.txt", "jahat")); wait();
      }`;
    const before = etcState();
    const child = spawn("setpriv", ["--reuid", "app-words", "--regid", "app-words", "--clear-groups", process.execPath, "-e", script, path.join(target.shared, "data"), trickLink()], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((resolve) => child.stdout.once("data", resolve));
    /** @type {Record<string, number>} */
    const outcomes = {};
    try {
      for (let i = 0; i < 150; i += 1) {
        const made = await backup();
        const outcome = made.ok ? "selesai" : (made.error ?? "").includes("bukan folder biasa, atau berubah") ? "symlink di stage ditolak" : "gagal lain";
        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
        assert.equal(etcState(), before, `putaran ${i}`);
      }
    } finally {
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
    }
    console.log(`# path bersarang ${JSON.stringify(outcomes)}`);
  });

  it("yang tidak bisa dibaca app tidak masuk cadangannya", async () => {
    const target = app(["data/files"]);
    ok(`mkdir ${target.shared}/data/files && echo x > ${target.shared}/data/files/biasa`, "app-words");
    ok(`cp ${root}/shadow ${target.shared}/data/files/milik-root && chmod 600 ${target.shared}/data/files/milik-root`);
    const made = await backup();
    assert.deepEqual([made.ok, made.warnings], [true, ["data/files: 1 berkas atau folder tidak dapat dibaca user app, dilewati"]]);
    assert.deepEqual(fs.readdirSync(path.join(await lastArchive(), "files", "data", "files")), ["biasa"]);
  });

  it("restore gagal di tengah: data lama kembali dengan pemilik yang sama", async () => {
    const target = app(["a", "data/b/x"]);
    ok(`echo cadangan > ${target.shared}/a/satu && mkdir ${target.shared}/data/b && echo cadangan > ${target.shared}/data/b/x`, "app-words");
    assert.equal((await backup()).error, null);
    ok(`echo terbaru > ${target.shared}/a/satu`, "app-words");
    ok(`chown root:root ${target.shared}/data/b && chmod 755 ${target.shared}/data/b`);
    const before = listing(target.shared);
    await assert.rejects(restore(), /EACCES[^]*Data lama dikembalikan; words dinyalakan lagi\.$/);
    assert.equal(listing(target.shared), before);
    assert.equal(ok(`cat ${target.shared}/a/satu`), "terbaru\n");
    assert.equal(ok(`find ${target.shared} -name '*.sebelum-restore-*'`), "");
  });

  it("jawaban pembantu dari proses user app tidak dipercaya root", async () => {
    // Proses user app bisa men-ptrace pembantu yang jalan sebagai user yang sama, jadi jawabannya bisa apa saja.
    const target = app(["data/x"]);
    ok(`echo x > ${target.shared}/data/x`, "app-words");
    assert.equal((await backup()).error, null);
    ok(`echo asli > ${etc}/x.conf`);
    const c = context();
    const palsu = { dest: path.join(target.shared, "zz"), ours: true, moved: [[path.join(etc, "tertulis"), path.join(etc, "x.conf")]], error: "gagal" };
    const real = process.execPath;
    const fakeNode = path.join(root, "node-palsu");
    fs.writeFileSync(fakeNode, `#!/bin/sh\necho '${JSON.stringify({ value: palsu })}'\n`, { mode: 0o755 });
    process.execPath = fakeNode;
    try {
      await assert.rejects(restoreAndStart(c, "words", "latest", keys.privateKey, { withEnv: false }), /restore gagal: gagal/);
    } finally {
      process.execPath = real;
    }
    assert.deepEqual(fs.readdirSync(etc), ["x.conf"]);
  });

  it("selama restore, user lain tidak bisa membaca data dari folder kerja; .env tidak pernah terbuka", async () => {
    const target = app(["data/x"]);
    ok(`echo x > ${target.shared}/data/x`, "app-words");
    assert.equal((await backup()).error, null);
    const c = context();
    const { run } = c.sys;
    ok("id lain 2>/dev/null || useradd lain");
    /** @type {string[]} */
    const readable = [];
    c.sys.run = (cmd, args, opts) => {
      const result = run(cmd, args, opts);
      if (cmd === "tar") for (const file of ok(`find ${paths.backupTmp} -type f`).split("\n").filter(Boolean)) if (sh(`cat ${file}`, "lain").status === 0) readable.push(file);
      return result;
    };
    await restoreAndStart(c, "words", "latest", keys.privateKey, { withEnv: true });
    assert.deepEqual(readable, []);
    await runBackup(c);
    assert.deepEqual(readable, []);
  });

  it("restore gagal setelah memasang folder berisi subfolder hanya-baca → tetap bisa dikembalikan", async () => {
    const target = app(["a", "data/sub", "data/b/x"]);
    ok(`cd ${target.shared} && mkdir -p a/kunci data/sub/kunci data/b && echo 1 > a/kunci/x && echo 1 > data/sub/kunci/x && echo 1 > data/b/x && chmod 555 a/kunci data/sub/kunci`, "app-words");
    assert.equal((await backup()).error, null);
    ok(`chown root:root ${target.shared}/data/b && chmod 755 ${target.shared}/data/b`);
    const before = listing(target.shared);
    await assert.rejects(restore(), /Data lama dikembalikan; words dinyalakan lagi\.$/);
    assert.equal(listing(target.shared), before);
  });

  it("folder kerja yang dibuat user lain lebih dulu ditolak", async () => {
    const target = app(["data/x"]);
    ok(`echo x > ${target.shared}/data/x`, "app-words");
    for (const trap of [`mkdir ${paths.backupTmp}`, `ln -s ${etc} ${paths.backupTmp}`]) {
      ok(trap, "app-words");
      assert.match((await backup()).error ?? "", /folder kerja pencadangan tidak aman/);
      ok(`rm -rf ${paths.backupTmp}`);
    }
    assert.deepEqual(fs.readdirSync(etc), []);
  });

  /** Another app on the server, with code that everybody on the host may read. */
  function neighbour() {
    createAppAccount({ paths, sys: context().sys }, "korban");
    ok(`mkdir -p ${paths.apps}/korban/current && echo KODE-KORBAN > ${paths.apps}/korban/current/server.js && mkdir -p /run/dbus /run/user && touch /run/dbus/system_bus_socket`);
  }

  it("a folder above a declared path is swapped for a symlink to the other apps: their files are never in the backup", async () => {
    neighbour();
    const target = app(["data/sub/korban", "data/sub/korban/app.db"]);
    ok(`mkdir -p ${target.shared}/data/sub/korban/current && echo sendiri > ${target.shared}/data/sub/korban/current/server.js`, "app-words");
    const live = new DatabaseSync(path.join(target.shared, "data", "sub", "korban", "app.db"));
    live.exec("CREATE TABLE kata (teks TEXT)");
    live.close();
    const other = new DatabaseSync(path.join(paths.apps, "korban", "app.db"));
    other.exec("CREATE TABLE kata (teks TEXT); INSERT INTO kata VALUES ('KODE-KORBAN')");
    other.close();
    ok(`chown app-words:app-words ${target.shared}/data/sub/korban/app.db && chmod 644 ${paths.apps}/korban/app.db`);
    /** @type {Record<string, number>} */
    const outcomes = {};
    await swapping(path.join(target.shared, "data", "sub"), paths.apps, async () => {
      for (let i = 0; i < 60; i += 1) {
        const made = await backup();
        const outcome = made.ok ? "made" : (made.error ?? "").includes("adalah symlink") ? "refused by the check" : "failed later";
        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
        if (!made.ok) continue;
        const dir = await lastArchive();
        assert.equal(sh(`grep -rl KODE-KORBAN ${dir}`).out, "", `round ${i}`);
        fs.rmSync(dir, { recursive: true });
      }
    });
    console.log(`# swapped above a declared path ${JSON.stringify(outcomes)}`);
  });

  /**
   * While fn runs, a process of the app looks at the machine through /proc/<pid>/root of every other process.
   * @param {() => Promise<void>} fn
   * @returns {Promise<Set<string>>} what it saw: apps, open doors, processes of others
   */
  async function spying(fn) {
    const script = `const fs = require("fs"); const [apps] = process.argv.slice(1); const seen = new Set();
      const list = (dir) => { try { return fs.readdirSync(dir); } catch { return null; } };
      process.on("SIGTERM", () => { fs.writeSync(1, JSON.stringify([...seen])); process.exit(0); });
      fs.writeSync(1, "x");
      const look = () => {
        for (const pid of list("/proc") ?? []) {
          if (!/^[0-9]+$/.test(pid) || pid === String(process.pid)) continue;
          for (const door of ["root", "cwd"]) {
            const at = "/proc/" + pid + "/" + door;
            const found = list(at + apps);
            if (found === null) continue;
            seen.add("apps: " + found.sort().join(" "));
            for (const dir of ["/run/dbus", "/run/user"]) if (list(at + dir) !== null) seen.add("open: " + dir);
            if (fs.existsSync(at + "/proc/1")) seen.add("open: processes of others");
            const extra = (list(at + "/dev") ?? []).filter((name) => !["null", "random", "urandom"].includes(name));
            if (extra.length > 0) seen.add("open: devices");
          }
        }
        setImmediate(look);
      };
      look();`;
    const child = spawn("setpriv", ["--reuid", "app-words", "--regid", "app-words", "--clear-groups", process.execPath, "-e", script, paths.apps], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (data) => void (out += data));
    await new Promise((resolve) => child.stdout.once("data", resolve));
    try {
      await fn();
    } finally {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("close", resolve));
    }
    return new Set(JSON.parse(out.slice(1)));
  }

  it("/proc/<pid>/root of a helper shows the app nothing but its own view: backup, verify, restore", async () => {
    neighbour();
    const target = app(["data/app.db", "data/files", "a"]);
    ok(`mkdir ${target.shared}/data/files && echo x > ${target.shared}/data/files/isi && echo x > ${target.shared}/a/isi`, "app-words");
    const live = new DatabaseSync(path.join(target.shared, "data", "app.db"));
    live.exec("CREATE TABLE kata (teks TEXT)");
    live.close();
    ok(`chown app-words:app-words ${target.shared}/data/app.db`);
    const seen = await spying(async () => {
      for (let i = 0; i < 8; i += 1) {
        assert.equal((await backup()).error, null);
        assert.deepEqual((await verifyBackup(context(), context().s3(), "words", "latest", keys.privateKey)).problems, []);
        await restore();
        ok(`rm -rf ${target.shared}/*.sebelum-restore-* ${target.shared}/data/*.sebelum-restore-*`);
      }
    });
    assert.deepEqual([...seen], ["apps: words"]);
  });

  it("/proc/<pid>/root of a helper, kept open until after its end, shows nothing more: no folder of the server is under its mounts", async () => {
    neighbour();
    const target = app(["data/isi"]);
    // The kernel takes the mounts of a view away when its last process ends; who holds a folder of it sees what was below.
    const script = `const fs = require("fs"); const [apps] = process.argv.slice(1); const kept = [];
      const list = (dir) => { try { return fs.readdirSync(dir); } catch { return null; } };
      const words = (pid) => { try { return fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\\0"); } catch { return []; } };
      fs.writeSync(1, "x");
      let pid;
      while ((pid = (list("/proc") ?? []).find((p) => /^[0-9]+$/.test(p) && words(p)[0] === "sleep")) === undefined);
      for (const dir of ["", "/..", ...(list("/proc/" + pid + "/root") ?? []).map((name) => "/" + name), apps, apps + "/..", apps + "/words", apps + "/words/.."])
        for (const door of ["root", "cwd"]) try { kept.push([door + dir, fs.openSync("/proc/" + pid + "/" + door + dir, fs.constants.O_DIRECTORY)]); } catch {}
      while (fs.existsSync("/proc/" + pid));
      setTimeout(() => {
        const seen = {};
        for (const [name, fd] of kept) for (const up of ["", "/..", "/../..", "/../../..", "/../../../.."]) {
          const at = "/proc/self/fd/" + fd + up;
          for (const dir of [apps, "/var", "/root", "/run/dbus", "/run/user", "/home"]) if ((list(at + dir) ?? []).some((entry) => entry !== "words")) seen[name + up + " " + dir] = list(at + dir);
        }
        const files = [];
        const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (files.length > 9) return; else if (e.isDirectory()) walk(dir + "/" + e.name); else if (!e.isSymbolicLink()) files.push(e.name); };
        walk("/proc/self/fd/" + kept.find(([name]) => name === "root")[1]);
        fs.writeSync(1, JSON.stringify({ kept: kept.length, seen, files: files.sort() }));
      }, 200);`;
    const child = spawn("setpriv", ["--reuid", "app-words", "--regid", "app-words", "--clear-groups", process.execPath, "-e", script, paths.apps], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (data) => void (out += data));
    await new Promise((resolve) => child.stdout.once("data", resolve));
    const ended = new Promise((resolve) => child.once("close", resolve));
    assert.equal(asAppUser(realSystem(), target).run("sleep", ["2"]).status, 0);
    await ended;
    const { kept, seen, files } = JSON.parse(out.slice(1));
    assert.ok(kept >= 2, `${kept} folders were held`);
    assert.deepEqual(seen, {});
    assert.deepEqual(files, ["null", "random", "urandom"], "empty files where the devices were, and nothing else below the mounts");
  });

  it("a backup runs on a server whose fstab names the root by label and puts /usr and /srv/apps on their own partition", async () => {
    // /etc/fstab here is the VM-like one from `before`. A view-script mount that omitted its source would read it and fail.
    assert.match(fs.readFileSync("/etc/fstab", "utf8"), /LABEL=cloudimg-rootfs \/ /);
    const target = app(["data/isi"]);
    ok(`echo x > ${target.shared}/data/isi`, "app-words");
    assert.equal((await backup()).error, null);
    assert.deepEqual((await verifyBackup(context(), context().s3(), "words", "latest", keys.privateKey)).problems, []);
    await restore();
  });

  it("when the view cannot be made, the backup and the restore fail with a clear reason and touch nothing", async () => {
    const target = app(["data/isi"]);
    ok(`echo lama > ${target.shared}/data/isi`, "app-words");
    assert.equal((await backup()).error, null);
    ok(`echo baru > ${target.shared}/data/isi`, "app-words");
    const before = listing(target.shared);
    // As in a container that may not mount: root, but without the right to it.
    const refused = path.join(root, "tidak-boleh");
    fs.mkdirSync(refused);
    fs.writeFileSync(path.join(refused, "unshare"), "#!/bin/sh\nexec setpriv --bounding-set=-sys_admin --inh-caps=-sys_admin -- /usr/bin/unshare \"$@\"\n", { mode: 0o755 });
    const { PATH } = CHILD_ENV;
    CHILD_ENV.PATH = `${refused}:${PATH}`;
    try {
      const kept = new Map(objects);
      const made = await backup();
      objects = kept;
      assert.equal(made.ok, false);
      assert.match(made.error ?? "", /tidak dapat dipisahkan dari aplikasi lain/);
      await assert.rejects(restore(), /tidak dapat dipisahkan dari aplikasi lain/);
    } finally {
      CHILD_ENV.PATH = PATH;
    }
    assert.equal(listing(target.shared), before);
    assert.equal(ok(`cat ${target.shared}/data/isi; find ${target.shared} -name '*.sebelum-restore-*'`), "baru\n");
  });
});
