// @ts-check
// Deploy dengan root dan user app sungguhan: subfolder storage Laravel, dan isi paket yang hanya bisa dibuat root (node
// perangkat, setuid, capability berkas). Hanya jalan di container sekali pakai; perintahnya sama
// dengan di kepala backup-root.test.js.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { it } from "node:test";
import { DeployError, deploy, rollback } from "../lib/deploy.js";
import { appPaths, createAppAccount } from "../lib/registry.js";
import { realSystem } from "../lib/system.js";
import { BINARY_FILES, binaryManifest, createTestEnv, fakeSystem, makeArchive, PHP_FILES, phpManifest } from "./helpers.js";

const ENABLED = process.env.SHIPLITE_ROOT_TEST === "1" && process.getuid?.() === 0;

/** @param {string} script */
function sh(script) {
  const result = spawnSync("sh", ["-c", script], { encoding: "utf8" });
  assert.equal(result.status, 0, `${script}\n${result.stderr}`);
  return result.stdout;
}

it("Laravel: folder dibuat sebagai user app; symlink yang ditanam app tidak diikuti root", { skip: ENABLED ? false : "butuh container" }, async () => {
  const env = createTestEnv();
  try {
    sh(`chmod 755 ${env.root}`);
    const fake = fakeSystem();
    const real = realSystem();
    const { run } = fake.sys;
    fake.sys.run = (cmd, args, opts) => (["id", "useradd", "chown", "tar"].includes(cmd) ? real.run(cmd, args, opts) : run(cmd, args, opts));
    createAppAccount({ paths: env.paths, sys: fake.sys }, "toko");
    const app = appPaths(env.paths, "toko");
    const storage = path.join(app.shared, "storage");
    const go = () => deploy({ paths: env.paths, sys: fake.sys, name: "toko", sha: "abcdef1234", archive: makeArchive(env.root, phpManifest("toko", { shared: ["storage"] }), PHP_FILES), stableMs: 0 });
    const list = () => sh(`cd ${storage} && find . -printf '%m %u:%g %p\n' | sort -k3`);

    await go();
    const own = "app-toko:app-toko";
    assert.equal(list(), ["750 .", ...["app", "app/public", "framework", "framework/cache", "framework/cache/data", "framework/sessions", "framework/views", "logs"].map((d) => `755 ./${d}`)].map((l) => l.replace(" ", ` ${own} `)).join("\n") + "\n");

    const etc = path.join(env.root, "etc-root");
    fs.mkdirSync(etc);
    sh(`cd ${storage} && rm -rf framework logs && ln -s ${etc} framework && ln -s ${etc}/baru logs && chown -h ${own} framework logs`);
    fake.logs.length = 0;
    await go();
    assert.deepEqual(fs.readdirSync(etc), []);
    assert.deepEqual(
      fake.logs.filter((l) => l.includes("storage")).map((l) => l.split(" tidak dapat")[0]),
      ["framework/views", "framework/cache/data", "framework/sessions", "logs"].map((d) => `[deploy] peringatan: folder storage/${d}`),
    );
  } finally {
    env.cleanup();
  }
});

/**
 * App "api" terdaftar dan pengirim paketnya; tar, chown, id, dan useradd sungguhan.
 * @param {ReturnType<typeof createTestEnv>} env
 */
function apiApp(env) {
  sh(`chmod 755 ${env.root}`);
  const fake = fakeSystem();
  const real = realSystem();
  const { run } = fake.sys;
  /** @type {(dir: string) => void} dipanggil tepat sesudah tar */
  let unpacked = () => {};
  fake.sys.run = (cmd, args, opts) => {
    if (!["id", "useradd", "chown", "tar"].includes(cmd)) return run(cmd, args, opts);
    const result = real.run(cmd, args, opts);
    if (cmd === "tar") unpacked(args[args.indexOf("-C") + 1] ?? "");
    return result;
  };
  createAppAccount({ paths: env.paths, sys: fake.sys }, "api");
  const app = appPaths(env.paths, "api");
  return {
    app,
    /** @param {string} script dijalankan di folder isi paket @param {string} [tarOptions] */
    pack(script, tarOptions = "") {
      const src = fs.mkdtempSync(path.join(env.root, "isi-"));
      fs.writeFileSync(path.join(src, "deploy.json"), JSON.stringify(binaryManifest("api")));
      for (const [file, content] of Object.entries(BINARY_FILES)) fs.writeFileSync(path.join(src, file), content, { mode: 0o755 });
      sh(`chmod 755 ${src} && cd ${src} && ${script} && tar -czf ${src}.tgz ${tarOptions} .`);
      return `${src}.tgz`;
    },
    back: () => rollback({ paths: env.paths, sys: fake.sys, name: "api", stableMs: 0 }),
    /** @param {string} archive @param {typeof unpacked} [hook] */
    go(archive, hook = () => {}) {
      unpacked = hook;
      return deploy({ paths: env.paths, sys: fake.sys, name: "api", sha: "abcdef1234", archive, stableMs: 0 });
    },
  };
}

/** Jalankan sebagai user app; status dan keluaran apa adanya. @param {string} script */
const asApp = (script) => spawnSync("setpriv", ["--reuid", "app-api", "--regid", "app-api", "--clear-groups", "sh", "-c", script], { encoding: "utf8" });

it("node perangkat dan FIFO di paket: ditolak, dihapus, dan tidak pernah terjangkau app selama diekstrak", { skip: ENABLED ? false : "butuh container" }, async () => {
  const env = createTestEnv();
  try {
    const { app, pack, go } = apiApp(env);
    /** @type {[string, string][]} */
    const cases = [
      ["mknod disk b 254 0", "disk (perangkat blok)"],
      ["mkdir -p a/b && mknod -m 666 a/b/nol c 1 5", "a/b/nol (perangkat karakter)"],
      ["mkfifo pipa", "pipa (FIFO)"],
    ];
    for (const [script, shown] of cases) {
      const node = shown.split(" ")[0] ?? "";
      let seen = false;
      await assert.rejects(
        go(pack(script), (dir) => {
          // Bukti bahwa tar memang membuatnya, dan bahwa app tidak bisa sampai ke sana.
          seen = fs.lstatSync(path.join(dir, node), { throwIfNoEntry: false }) !== undefined;
          assert.notEqual(asApp(`ls ${dir}`).status, 0);
        }),
        (/** @type {Error} */ e) => e instanceof DeployError && e.message.includes(shown),
      );
      assert.ok(seen, script);
      assert.deepEqual(fs.readdirSync(app.releases), []);
    }
  } finally {
    env.cleanup();
  }
});

it("rollback ke release lama yang berisi node perangkat ditolak; tanpa node itu diterima", { skip: ENABLED ? false : "butuh container" }, async () => {
  const env = createTestEnv();
  try {
    const { app, pack, go, back } = apiApp(env);
    await go(pack("true"));
    const first = fs.realpathSync(app.current);
    await go(pack("true"));
    const active = fs.readlinkSync(app.current);
    sh(`mknod ${first}/disk b 254 0`);
    await assert.rejects(back(), (/** @type {Error} */ e) => e instanceof DeployError && e.message.includes("disk (perangkat blok)"));
    assert.equal(fs.readlinkSync(app.current), active);
    sh(`rm ${first}/disk && cp /usr/bin/id ${first}/suid && chmod 4755 ${first}/suid`);
    await back();
    assert.equal(fs.realpathSync(app.current), first);
  } finally {
    env.cleanup();
  }
});

it("setuid, setgid, capability berkas, dan hard link-nya tidak memberi app hak root", { skip: ENABLED ? false : "butuh container" }, async () => {
  const env = createTestEnv();
  // setxattr/getxattr lewat perl: container polos tidak punya setcap/getcap.
  const setcap = `perl -e 'my ($f, $n, $v) = ("cap", "security.capability", pack("V5", 0x02000001, 0x80, 0, 0, 0)); syscall(188, $f, $n, $v, length $v, 0) == 0 or die $!'`;
  const hasCap = (/** @type {string} */ file) =>
    sh(`perl -e 'my ($f, $n, $v) = ("${file}", "security.capability", "\\0" x 64); print syscall(191, $f, $n, $v, 64) > 0 ? "ya" : "tidak"'`);
  try {
    const { app, pack, go } = apiApp(env);
    const script = `for f in suid sgid cap; do cp /usr/bin/id $f; done; ln suid hard && chmod 6755 suid && chmod 2755 sgid && mkdir -m 7777 folder && ${setcap}`;
    const archive = pack(script, "--xattrs --xattrs-include=security.capability");
    const src = archive.slice(0, -4);
    // Bukti bahwa sumbernya memang berbahaya.
    assert.equal(asApp(`${src}/suid -u`).stdout, "0\n");
    assert.equal(hasCap(`${src}/cap`), "ya");
    await go(archive);
    assert.equal(sh(`find -L ${app.current} -perm /7000`), "");
    assert.equal(sh(`find -L ${app.current} ! -user root`), "");
    assert.equal(hasCap(`${app.current}/cap`), "tidak");
    const uid = asApp("id -u").stdout;
    const gid = asApp("id -g").stdout;
    assert.notEqual(uid, "0\n");
    for (const file of ["suid", "hard", "sgid", "cap"]) {
      assert.equal(asApp(`${app.current}/${file} -u`).stdout, uid, file);
      assert.equal(asApp(`${app.current}/${file} -g`).stdout, gid, file);
    }
  } finally {
    env.cleanup();
  }
});

it("hard link dan tulisan lewat symlink tidak keluar dari folder paket", { skip: ENABLED ? false : "butuh container" }, async () => {
  const env = createTestEnv();
  /** Satu entri tar. @param {string} name @param {string} type @param {string} link @param {string} body */
  const entry = (name, type, link, body = "") => {
    const h = Buffer.alloc(512);
    const put = (/** @type {number} */ at, /** @type {string} */ text) => h.write(text, at, "latin1");
    put(0, name);
    put(100, "0000644\0" + "0000000\0" + "0000000\0" + `${body.length.toString(8).padStart(11, "0")}\0` + "00000000000\0" + "        ");
    put(156, type);
    put(157, link);
    put(257, "ustar\x0000");
    put(148, `${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\0 `);
    const data = Buffer.alloc(Math.ceil(body.length / 512) * 512);
    data.write(body, "latin1");
    return Buffer.concat([h, data]);
  };
  try {
    const { app, go } = apiApp(env);
    const outside = path.join(env.root, "luar");
    sh(`mkdir -m 700 ${outside} && echo RAHASIA > ${outside}/shadow && chmod 600 ${outside}/shadow`);
    const before = sh(`stat -c '%a %h %U %Y' ${outside}/shadow`);
    /** @type {Buffer[][]} */
    const cases = [
      [entry("keluar", "1", `${outside}/shadow`)],
      [entry("keluar", "1", `../../../../../../../../../../..${outside}/shadow`)],
      [entry("tautan", "2", outside), entry("keluar", "1", "tautan/shadow")],
      [entry("tautan", "2", outside), entry("tautan/shadow", "0", "", "ditimpa")],
    ];
    for (const entries of cases) {
      const archive = path.join(env.root, "buatan.tgz");
      const manifest = entry("deploy.json", "0", "", JSON.stringify(binaryManifest("api")));
      fs.writeFileSync(archive, zlib.gzipSync(Buffer.concat([manifest, entry("api", "0", "", "x"), ...entries, Buffer.alloc(1024)])));
      await assert.rejects(go(archive), /tar .* gagal/);
      assert.deepEqual(fs.readdirSync(app.releases), []);
      assert.equal(fs.readFileSync(`${outside}/shadow`, "utf8"), "RAHASIA\n");
      assert.equal(sh(`stat -c '%a %h %U %Y' ${outside}/shadow`), before);
    }
  } finally {
    env.cleanup();
  }
});
