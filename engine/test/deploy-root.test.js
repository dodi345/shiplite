// @ts-check
// Deploy dengan root dan user app sungguhan: subfolder storage Laravel, dan isi paket yang hanya bisa dibuat root (node
// perangkat, setuid, capability berkas). Hanya jalan di container sekali pakai; perintahnya sama
// dengan di kepala backup-root.test.js.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { describe, it } from "node:test";
import { DeployError, deploy, rollback } from "../lib/deploy.js";
import { appPaths, createAppAccount, makeSharedParents } from "../lib/registry.js";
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

it("nested shared folders: only the last one belongs to the app, and a link it planted is not followed", { skip: ENABLED ? false : "butuh container" }, async () => {
  const env = createTestEnv();
  try {
    const { app, pack, go } = apiApp(env);
    const outside = path.join(env.root, "outside");
    sh(`mkdir -p ${outside}/files && chmod 700 ${outside}/files`);
    const manifest = (/** @type {string[]} */ shared) => JSON.stringify(binaryManifest("api", { shared }));
    const send = (/** @type {string[]} */ shared, script = "true") => go(pack(`echo '${manifest(shared)}' > deploy.json && ${script}`));
    const list = () => sh(`cd ${app.shared} && find . ! -name .env -printf '%m %u:%g %y %p\\n' | sort -k4`);

    // The app owned "public" once and prepared it.
    await send(["public"]);
    assert.equal(asApp(`ln -s ${outside} ${app.shared}/public/a && chmod 777 ${app.shared}/public`).status, 0);
    await send([]);
    await assert.rejects(send(["public/a/files"]), /shared\/public\/a bukan folder biasa/);
    assert.equal(sh(`stat -c '%a %U' ${outside}/files`), "700 root\n");
    sh(`rm ${app.shared}/public/a`);

    await send(["public/a/files"], "mkdir -p public/a/files/2024/01 public/a/files/avatars && touch public/a/files/2024/01/.gitkeep public/a/files/avatars/index.html");
    assert.equal(list(), [
      "750 root:app-api d .", "750 root:app-api d ./public", "750 root:app-api d ./public/a", "750 app-api:app-api d ./public/a/files",
      "755 app-api:app-api d ./public/a/files/2024", "755 app-api:app-api d ./public/a/files/2024/01", "755 app-api:app-api d ./public/a/files/avatars",
    ].join("\n") + "\n");
    assert.equal(sh(`find -L ${app.current}/public -maxdepth 2 ! -user root -printf '%p\\n'`), `${app.current}/public/a/files\n`);
    assert.equal(asApp(`echo isi > ${app.current}/public/a/files/2024/foto`).status, 0);
    for (const attempt of [`touch ${app.shared}/public/x`, `mv ${app.shared}/public/a/files ${app.shared}/public/a/x`, `touch ${app.current}/public/x`, `rm ${app.current}/public/a/files`]) {
      assert.notEqual(asApp(attempt).status, 0, attempt);
    }

    // Links planted inside its own folder: root makes nothing behind them.
    sh(`rm -rf ${app.shared}/public/a/files/avatars && ln -s ${outside} ${app.shared}/public/a/files/avatars && chown -h app-api:app-api ${app.shared}/public/a/files/avatars`);
    await send(["public/a/files"], "mkdir -p public/a/files/avatars/new && touch public/a/files/avatars/new/.gitkeep");
    assert.deepEqual(fs.readdirSync(outside), ["files"]);
  } finally {
    env.cleanup();
  }
});

describe("the active version can write to its data, whatever failed or was undone before", { skip: ENABLED ? false : "butuh container" }, () => {
  /** A deployment and its shared folders, or a rollback and those of the version that is active after it. @type {[string, [string, string[]][]][]} */
  const sequences = [
    ["a nested folder in the folder of the version before", [["ok", ["data"]], ["ok", []], ["fails", ["data/uploads"]], ["back", ["data"]]]],
    ["wider, back, a deployment that fails, and back again", [["ok", ["public/uploads"]], ["ok", ["public"]], ["back", ["public/uploads"]], ["fails", ["public/uploads"]], ["back", ["public"]]]],
    ["three levels: the folder in between too", [["ok", ["public"]], ["ok", []], ["fails", ["public/a/files"]], ["back", ["public"]]]],
    ["three levels, wider without a failure", [["ok", ["public/a/files"]], ["ok", ["public"]]]],
    ["a restore closes the folders as well", [["ok", ["public/uploads"]], ["ok", ["public"]], ["back", ["public/uploads"]], ["restore", ["public/uploads"]], ["back", ["public"]]]],
    ["a rollback that fails", [["ok", ["public"]], ["ok", ["other"]], ["fails", ["public/a/files"]], ["back fails", ["other"]], ["back", ["public"]], ["back fails", ["public"]]]],
    ["inside the folder of the active version", [["ok", ["data"]], ["refused", ["data/uploads"]], ["fails", ["other"]]]],
  ];
  for (const [title, steps] of sequences) {
    it(title, async () => {
      const env = createTestEnv();
      try {
        const { app, sys, pack, go, back, answer } = apiApp(env);
        /** @type {string[]} */
        let active = [];
        for (const [i, [what, shared]] of steps.entries()) {
          const at = `step ${i + 1}: ${what} ${JSON.stringify(shared)}`;
          answer(what.endsWith("fails") ? 500 : 200);
          if (what === "restore") makeSharedParents(sys, app, shared[0] ?? "");
          else if (what === "back") await back();
          else if (what === "back fails") await assert.rejects(back(), /menjawab HTTP 500/, at);
          else {
            const sent = go(pack(`echo '${JSON.stringify(binaryManifest("api", { shared }))}' > deploy.json`));
            if (what === "ok") await sent;
            else await assert.rejects(sent, what === "fails" ? /menjawab HTTP 500/ : /berada di dalam/, at);
          }
          if (what === "ok" || what === "back" || what === "back fails") active = shared;
          assert.deepEqual(JSON.parse(fs.readFileSync(path.join(app.current, "deploy.json"), "utf8")).shared, active, at);
          for (const folder of active) {
            const inner = sh(`cd ${app.shared} && find ${folder} -type d`).trim().split("\n");
            for (const dir of inner) assert.deepEqual([dir, asApp(`touch ${app.current}/${dir}/t && rm ${app.current}/${dir}/t`).stderr], [dir, ""], at);
          }
          assert.notEqual(asApp(`touch ${app.shared}/t`).status, 0, at);
        }
      } finally {
        env.cleanup();
      }
    });
  }
});

it("a rollback changes the owner of nothing that the app could have put there", { skip: ENABLED ? false : "butuh container" }, async () => {
  const env = createTestEnv();
  try {
    const { app, pack, go, back } = apiApp(env);
    const outside = path.join(env.root, "outside");
    const disk = path.join(env.root, "disk");
    sh(`mkdir -m 700 ${outside} ${disk}`);
    const send = (/** @type {string[]} */ shared) => go(pack(`echo '${JSON.stringify(binaryManifest("api", { shared }))}' > deploy.json`));
    const owner = (/** @type {string} */ dir) => sh(`stat -c '%a %U' ${dir}`).trim();
    await send(["public/uploads"]);
    await send(["public"]);
    // The app owns the folder above it, so there can be a link at any moment.
    assert.equal(asApp(`cd ${app.shared}/public && rmdir uploads && ln -s ${outside} uploads`).status, 0);
    await back();
    assert.equal(owner(outside), "700 root");
    // The same link in a folder that is closed again.
    await back();
    sh(`chown root:app-api ${app.shared}/public && chmod 750 ${app.shared}/public`);
    await back();
    assert.equal(owner(outside), "700 root");
    assert.equal(owner(`${app.shared}/public`), "750 root", "no folder above it is given away or closed");
    // Directly in shared/ only root can make a link: a larger disk.
    sh(`rm ${app.shared}/public/uploads && ln -s ${disk} ${app.shared}/files`);
    await send(["files"]);
    await send([]);
    sh(`chown root:root ${disk}`);
    await back();
    assert.equal(owner(disk), "750 app-api");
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
  let health = 200;
  const fake = fakeSystem({ health: () => health });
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
    sys: fake.sys,
    /** What the health check of the next versions answers. @param {number} status */
    answer(status) {
      health = status;
    },
    /** @param {string} script dijalankan di folder isi paket @param {string} [tarOptions] */
    pack(script, tarOptions = "") {
      const src = fs.mkdtempSync(path.join(env.root, "isi-"));
      fs.writeFileSync(path.join(src, "deploy.json"), JSON.stringify(binaryManifest("api")));
      for (const [file, content] of Object.entries(BINARY_FILES)) fs.writeFileSync(path.join(src, file), content, { mode: 0o755 });
      sh(`chmod 755 ${src} && cd ${src} && ${script} && tar -czf ${src}.tgz ${tarOptions} .`);
      return `${src}.tgz`;
    },
    back: () => rollback({ paths: env.paths, sys: fake.sys, name: "api", stableMs: 0, healthTimeoutMs: 3000 }),
    /** @param {string} archive @param {typeof unpacked} [hook] */
    go(archive, hook = () => {}) {
      unpacked = hook;
      return deploy({ paths: env.paths, sys: fake.sys, name: "api", sha: "abcdef1234", archive, stableMs: 0, healthTimeoutMs: 3000 });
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
