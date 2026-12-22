// @ts-check
// Bagian cadangan yang hanya bisa dibuktikan dengan root sungguhan dan user kedua: hak user app, balapan symlink, pemilik
// berkas. Membuat user sistem, jadi hanya jalan di container sekali pakai:
//
//   docker run --rm --network none -e SHIPLITE_ROOT_TEST=1 -v "$PWD/engine:/engine:ro" \
//     -v "$PWD/panel/deploy.template.json:/panel/deploy.template.json:ro" -v "<node 24>:/opt/node:ro" \
//     ubuntu:24.04 /opt/node/bin/node --test /engine/test/backup-root.test.js
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "node:test";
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
function app(backup, name = "words") {
  createAppAccount({ paths, sys: context().sys }, name);
  const target = appPaths(paths, name);
  const release = path.join(target.releases, "r1");
  fs.mkdirSync(release, { recursive: true });
  fs.writeFileSync(path.join(release, "deploy.json"), JSON.stringify(nodeManifest(name, { shared: ["data", "a"], backup })));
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
});
