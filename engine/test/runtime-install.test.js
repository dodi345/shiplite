// @ts-check
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { RuntimeError } from "../lib/errors.js";
import { appPaths } from "../lib/registry.js";
import { formatRuntime, readSetup, writeSetup } from "../lib/runtime.js";
import { addRuntime, ensureRuntimes, installedFull, latestNodeVersions, listRuntimes, removeRuntime, runtimeUsers, updateRuntime } from "../lib/runtime-install.js";
import { NODE_DIST, PYTHON_PPA } from "../lib/runtime-sources.js";
import { createSpace, updateSpace } from "../lib/spaces.js";
import { realRun } from "../lib/system.js";
import { createTestEnv, fakeApt, fakeProcesses, fakeSystem, holdLock, nodeManifest, phpManifest, pythonManifest } from "./helpers.js";

/** @typedef {import("../lib/runtime.js").RuntimeSpec} RuntimeSpec */

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

/** @type {RuntimeSpec} */
const NODE24 = { lang: "node", version: "24" };
/** @type {RuntimeSpec} */
const PHP86 = { lang: "php", version: "8.6" };
/** @type {RuntimeSpec} */
const PHP84 = { lang: "php", version: "8.4" };
/** @type {RuntimeSpec} */
const PY312 = { lang: "python", version: "3.12" };

/** @param {Buffer | string} data */
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
/** @param {string} major */
const shasumsUrl = (major) => `${NODE_DIST}/latest-v${major}.x/SHASUMS256.txt`;
/** @param {string} version */
const tarballUrl = (version) => `${NODE_DIST}/v${version}/node-v${version}-linux-x64.tar.gz`;
const runtimeDir = (/** @type {string} */ lang) => path.join(env.paths.runtimes, lang);
const listDir = (/** @type {string} */ dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
const setupNames = () => readSetup(env.paths).runtimes.map(formatRuntime);

/**
 * fetch palsu: URL → isi (404 kalau tidak ada). Semua URL yang diminta dicatat.
 * @param {Record<string, string | Buffer>} [routes]
 */
function fakeFetch(routes = {}) {
  /** @type {string[]} */
  const calls = [];
  /** @type {typeof fetch} */
  const fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    const body = routes[url];
    return body === undefined ? new Response("not found", { status: 404 }) : new Response(body);
  };
  return { fetch, calls, routes };
}

/**
 * Tarball Node palsu buatan tar sungguhan (node-v<versi>-linux-x64/bin/node), lalu dijadikan patch terbaru
 * mayornya di SHASUMS256.txt.
 * @param {Record<string, string | Buffer>} routes
 * @param {string} version
 * @param {string} [sha] isi baris SHASUMS (default sha256 tarball)
 */
function nodeRelease(routes, version, sha) {
  const src = fs.mkdtempSync(path.join(env.root, "node-src-"));
  const top = `node-v${version}-linux-x64`;
  fs.mkdirSync(path.join(src, top, "bin"), { recursive: true });
  fs.writeFileSync(path.join(src, top, "bin", "node"), "#!/bin/sh\n", { mode: 0o755 });
  const file = path.join(src, "node.tar.gz");
  const result = realRun("tar", ["-czf", file, "-C", src, top]);
  if (result.status !== 0) throw new Error(result.stderr);
  const tarball = fs.readFileSync(file);
  routes[shasumsUrl(version.split(".")[0] ?? "")] = [
    `${"0".repeat(64)}  node-v${version}-darwin-arm64.tar.gz`,
    `${sha ?? sha256(tarball)}  node-v${version}-linux-x64.tar.gz`,
    `${"1".repeat(64)}  node-v${version}-linux-x64.tar.xz`,
    "",
  ].join("\n");
  routes[tarballUrl(version)] = tarball;
}

/**
 * System palsu yang menjawab `<runtimes>/node/<versi>/bin/node --version` sesuai folder versinya.
 * @param {import("./helpers.js").FakeOptions} [options]
 */
function nodeAwareSystem(options = {}) {
  return fakeSystem({
    ...options,
    runHook: (cmd, args) => {
      const m = /\/node\/(\d+\.\d+\.\d+)(?:\.tmp)?\/bin\/node$/.exec(cmd);
      if (m && args[0] === "--version") return { status: 0, stdout: `v${m[1]}\n`, stderr: "" };
      return options.runHook?.(cmd, args);
    },
  });
}

/**
 * @param {ReturnType<typeof fakeSystem>} fake
 * @param {ReturnType<typeof fakeFetch>} f
 */
const ctx = (fake, f) => ({ paths: env.paths, sys: fake.sys, fetch: f.fetch, healthTimeoutMs: 5_000, stableMs: 0 });

/**
 * App terdaftar dengan release aktif (dan sebelumnya), tanpa deploy sungguhan.
 * @param {string} name
 * @param {Record<string, unknown>} current deploy.json release aktif
 * @param {Record<string, unknown> | null} [previous] deploy.json release sebelumnya
 */
function installApp(name, current, previous = null) {
  const app = appPaths(env.paths, name);
  fs.mkdirSync(app.releases, { recursive: true });
  fs.writeFileSync(app.registration, JSON.stringify({ name }));
  /** @param {string} release @param {Record<string, unknown>} manifest */
  const release = (release, manifest) => {
    fs.mkdirSync(path.join(app.releases, release));
    fs.writeFileSync(path.join(app.releases, release, "deploy.json"), JSON.stringify(manifest));
    return { release, sha: "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0", at: "2026-12-01T00:00:00.000Z" };
  };
  const state = {
    name,
    previous: previous === null ? null : release("20261130000000-a1b2c3d4e5f6", previous),
    current: release("20261201000000-b2c3d4e5f6a7", current),
    history: [],
  };
  fs.symlinkSync(path.join(app.releases, state.current.release), app.current);
  fs.writeFileSync(app.state, JSON.stringify(state));
}

/** The owner added the PHP repository; for `ctx`. */
function suryServer() {
  const file = path.join(env.paths.aptDir, "sources.list.d", "sury.list");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "deb https://packages.sury.org/php/ noble main\n");
  return fakeFetch();
}

/** PHP 8.6 the way 0.6.0 installed it. */
function frankenphp() {
  const full = "8.6.0-frankenphp1.14.0";
  fs.mkdirSync(path.join(runtimeDir("php"), full), { recursive: true });
  for (const name of ["frankenphp", "php"]) fs.writeFileSync(path.join(runtimeDir("php"), full, name), "", { mode: 0o755 });
  fs.symlinkSync(full, path.join(runtimeDir("php"), "8.6"));
}

/** Sisa unduhan dan folder sementara di /opt/runtimes. */
function leftovers() {
  const download = listDir(path.join(env.paths.runtimes, ".download"));
  const tmp = ["node", "php"].flatMap((lang) => listDir(runtimeDir(lang)).filter((n) => n.includes(".tmp")));
  return [...download, ...tmp];
}

describe("app runtime add", () => {
  it("add node: unduh, cek sha256, symlink mayor, catat di setup.json", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const fake = nodeAwareSystem();
    assert.deepEqual(await addRuntime(ctx(fake, f), NODE24), { full: "24.11.1", already: false });
    assert.deepEqual(f.calls, [shasumsUrl("24"), tarballUrl("24.11.1")]);
    assert.equal(fs.readlinkSync(path.join(runtimeDir("node"), "24")), "24.11.1");
    assert.ok(fs.existsSync(path.join(runtimeDir("node"), "24", "bin", "node")));
    assert.deepEqual(listDir(runtimeDir("node")), ["24", "24.11.1"]);
    assert.ok(fake.calls.some((c) => /\/node\/24\.11\.1(\.tmp)?\/bin\/node --version$/.test(c)));
    assert.deepEqual(setupNames(), ["node:24"]);
    assert.deepEqual(leftovers(), []);
  });

  it("add node: checksum salah ditolak, tidak ada folder atau unduhan tersisa", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1", "f".repeat(64));
    await assert.rejects(
      addRuntime(ctx(nodeAwareSystem(), f), NODE24),
      (e) => e instanceof RuntimeError && e.message === "checksum Node 24.11.1 tidak cocok; tidak dipasang",
    );
    assert.ok(f.calls.includes(tarballUrl("24.11.1")));
    assert.deepEqual(listDir(runtimeDir("node")), []);
    assert.deepEqual(leftovers(), []);
    assert.equal(fs.existsSync(env.paths.setupConfig), false);
  });

  it("add yang sudah terpasang tidak mengunduh lagi", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const c = ctx(nodeAwareSystem(), f);
    await addRuntime(c, NODE24);
    f.calls.length = 0;
    assert.deepEqual(await addRuntime(c, NODE24), { full: "24.11.1", already: true });
    assert.deepEqual(f.calls.filter((url) => !url.endsWith("/SHASUMS256.txt")), []);
    assert.deepEqual(setupNames(), ["node:24"]);
  });

  it("add php: from apt, without a folder in /opt/runtimes; recorded only when it is complete", async () => {
    const apt = fakeApt({ newest: { "8.4": "8.4.29", "8.6": "8.6.1" } });
    const c = ctx(fakeSystem({ runHook: apt.runHook }), suryServer());
    apt.fail = (sub) => (sub === "install" ? { status: 100, stdout: "", stderr: "E: No space left on device\n" } : undefined);
    await assert.rejects(addRuntime(c, PHP86), /^RuntimeError: PHP 8\.6 gagal dipasang: E: No space left on device$/);
    assert.equal(fs.existsSync(env.paths.setupConfig), false);
    apt.fail = () => undefined;
    assert.deepEqual(await addRuntime(c, PHP86), { full: "8.6.1", already: false });
    assert.deepEqual(await addRuntime(c, PHP84), { full: "8.4.29", already: false });
    assert.deepEqual(await addRuntime(c, PHP86), { full: "8.6.1", already: true });
    assert.deepEqual(setupNames(), ["php:8.4", "php:8.6"]);
    assert.deepEqual(listDir(runtimeDir("php")), []);
  });

  it("FrankenPHP from before 0.6.1 does not count as PHP 8.6", async () => {
    frankenphp();
    const apt = fakeApt({ newest: { "8.6": "8.6.1" } });
    const c = ctx(fakeSystem({ runHook: apt.runHook }), suryServer());
    assert.equal(installedFull(c, PHP86), null);
    assert.deepEqual(await addRuntime(c, PHP86), { full: "8.6.1", already: false });
  });

  it("add versi yang tidak ada di runtimes.txt ditolak sebelum mengunduh", async () => {
    const f = fakeFetch();
    await assert.rejects(addRuntime(ctx(nodeAwareSystem(), f), { lang: "node", version: "20" }), /^RuntimeError: Node 20 tidak didukung \(pilihan: 22, 24\)$/);
    assert.deepEqual(f.calls, []);
  });

  it("add python: 3.12 dari paket Ubuntu, versi lain dari PPA Canonical", async () => {
    const installed = new Set();
    const fake = fakeSystem({
      runHook: (cmd, args) => {
        const py = /\/python(3\.\d+)$/.exec(cmd);
        if (py && args[0] === "--version") {
          return installed.has(py[1]) ? { status: 0, stdout: `Python ${py[1]}.3\n`, stderr: "" } : { status: 127, stdout: "", stderr: "not found" };
        }
        if (cmd === "apt-get" && args[0] === "install") installed.add(String(args.at(-1)).replace(/^python/, ""));
        return undefined;
      },
    });
    const c = ctx(fake, fakeFetch());
    assert.deepEqual(await addRuntime(c, PY312), { full: "3.12.3", already: false });
    assert.ok(fake.calls.includes("apt-get install -y -q python3.12"));
    assert.ok(!fake.calls.some((call) => call.startsWith("add-apt-repository")));

    assert.deepEqual(await addRuntime(c, { lang: "python", version: "3.13" }), { full: "3.13.3", already: false });
    const ppa = fake.calls.indexOf(`add-apt-repository -y ${PYTHON_PPA}`);
    assert.ok(ppa >= 0 && ppa < fake.calls.indexOf("apt-get install -y -q python3.13"));
    assert.deepEqual(setupNames(), ["python:3.12", "python:3.13"]);

    const before = fake.calls.length;
    assert.deepEqual(await addRuntime(c, PY312), { full: "3.12.3", already: true });
    assert.ok(!fake.calls.slice(before).some((call) => call.startsWith("apt-get")));
  });
});

describe("app runtime update", () => {
  it("update node: patch baru, app pemakai di-restart", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const fake = nodeAwareSystem();
    const c = ctx(fake, f);
    await addRuntime(c, NODE24);
    installApp("lajur", nodeManifest("lajur"));
    installApp("lama", nodeManifest("lama", { node: "22" }), nodeManifest("lama"));
    installApp("toko", phpManifest("toko"));

    nodeRelease(f.routes, "24.12.0");
    assert.deepEqual(await updateRuntime(c, NODE24), { from: "24.11.1", to: "24.12.0", restarted: ["lajur"] });
    assert.equal(fs.readlinkSync(path.join(runtimeDir("node"), "24")), "24.12.0");
    assert.ok(fake.calls.includes("systemctl restart app@lajur.service"));
    assert.ok(!fake.calls.includes("systemctl restart app@lama.service"));
    assert.ok(!fake.calls.includes("systemctl restart app@toko.service"));
    assert.deepEqual(listDir(runtimeDir("node")), ["24", "24.11.1", "24.12.0"]);

    // Satu versi sebelumnya disimpan; yang lebih tua dihapus.
    nodeRelease(f.routes, "24.13.0");
    await updateRuntime(c, NODE24);
    assert.deepEqual(listDir(runtimeDir("node")), ["24", "24.12.0", "24.13.0"]);

    const restarts = fake.calls.length;
    assert.deepEqual(await updateRuntime(c, NODE24), { from: "24.13.0", to: "24.13.0", restarted: [] });
    assert.ok(!fake.calls.slice(restarts).some((call) => call.startsWith("systemctl restart")));
    assert.deepEqual(leftovers(), []);
  });

  it("an app of a frozen space is not started by an update; it gets the new version when the space is unfrozen", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const fake = nodeAwareSystem();
    const c = ctx(fake, f);
    await addRuntime(c, NODE24);
    const { id } = await createSpace(c, { name: "Budi", limits: null });
    for (const name of ["beku", "lajur"]) installApp(name, nodeManifest(name));
    fs.writeFileSync(appPaths(env.paths, "beku").registration, JSON.stringify({ name: "beku", space: id }));
    await updateSpace(c, id, { frozen: true });
    nodeRelease(f.routes, "24.12.0");
    assert.deepEqual(await updateRuntime(c, NODE24), { from: "24.11.1", to: "24.12.0", restarted: ["lajur"] });
    assert.ok(!fake.calls.some((call) => call.includes("app@beku")));
    // One that fails puts the old version back, also without the frozen app.
    nodeRelease(f.routes, "24.13.0");
    const link = path.join(runtimeDir("node"), "24");
    const ill = nodeAwareSystem({ health: () => (fs.readlinkSync(link) === "24.13.0" ? 500 : 200) });
    await assert.rejects(updateRuntime(ctx(ill, f), NODE24), /gagal di aplikasi lajur; dikembalikan ke 24\.12\.0/);
    assert.ok(!ill.calls.some((call) => call.includes("app@beku")));
    assert.equal(fs.readlinkSync(link), "24.12.0");
  });

  it("a space that is frozen during an update does not undo it for the others", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const c = ctx(nodeAwareSystem(), f);
    await addRuntime(c, NODE24);
    const { id } = await createSpace(c, { name: "Budi", limits: null });
    installApp("beku", nodeManifest("beku", { port: 4301 }));
    installApp("lajur", nodeManifest("lajur"));
    fs.writeFileSync(appPaths(env.paths, "beku").registration, JSON.stringify({ name: "beku", space: id }));
    nodeRelease(f.routes, "24.12.0");
    // Freezing stops the app while the update waits for its answer.
    const health = (/** @type {string} */ url) => {
      if (!url.includes(":4301/")) return 200;
      const file = JSON.parse(fs.readFileSync(env.paths.spaces, "utf8"));
      for (const space of file.spaces) if (space.id === id) space.frozen = true;
      fs.writeFileSync(env.paths.spaces, JSON.stringify(file));
      return 0;
    };
    assert.deepEqual(await updateRuntime(ctx(nodeAwareSystem({ health }), f), NODE24), { from: "24.11.1", to: "24.12.0", restarted: ["lajur"] });
    assert.equal(fs.readlinkSync(path.join(runtimeDir("node"), "24")), "24.12.0");
  });

  it("an update that fails is undone when the list of spaces cannot be read meanwhile", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const c = ctx(nodeAwareSystem(), f);
    await addRuntime(c, NODE24);
    await createSpace(c, { name: "Budi", limits: null });
    installApp("lajur", nodeManifest("lajur"));
    nodeRelease(f.routes, "24.12.0");
    const health = () => {
      fs.writeFileSync(env.paths.spaces, "{rusak");
      return 500;
    };
    await assert.rejects(updateRuntime(ctx(nodeAwareSystem({ health }), f), NODE24), /gagal di aplikasi lajur; dikembalikan ke 24\.11\.1/);
    assert.equal(fs.readlinkSync(path.join(runtimeDir("node"), "24")), "24.11.1");
  });

  it("a runtime that only an app of a frozen space uses cannot be removed", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const c = ctx(nodeAwareSystem(), f);
    await addRuntime(c, NODE24);
    const { id } = await createSpace(c, { name: "Budi", limits: null });
    installApp("beku", nodeManifest("beku"));
    fs.writeFileSync(appPaths(env.paths, "beku").registration, JSON.stringify({ name: "beku", space: id }));
    await updateSpace(c, id, { frozen: true });
    assert.throws(() => removeRuntime(c, NODE24), /Node 24 masih dipakai: beku \(aktif\)/);
    assert.deepEqual(listDir(runtimeDir("node")), ["24", "24.11.1"]);
    assert.deepEqual(setupNames(), ["node:24"]);
  });

  it("update node: health gagal → symlink kembali ke versi lama", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const link = path.join(runtimeDir("node"), "24");
    // panel hanya sakit dengan Node 24.12.0.
    const fake = nodeAwareSystem({ health: (url) => (url.includes(":4301/") && fs.readlinkSync(link) === "24.12.0" ? 500 : 200) });
    const c = ctx(fake, f);
    await addRuntime(c, NODE24);
    installApp("lajur", nodeManifest("lajur"));
    installApp("panel", nodeManifest("panel", { port: 4301 }));

    nodeRelease(f.routes, "24.12.0");
    await assert.rejects(
      updateRuntime(c, NODE24),
      (e) => e instanceof RuntimeError && e.message === "Node 24.12.0 gagal di aplikasi panel; dikembalikan ke 24.11.1",
    );
    assert.equal(fs.readlinkSync(link), "24.11.1");
    const count = (/** @type {string} */ unit) => fake.calls.filter((call) => call === `systemctl restart ${unit}`).length;
    assert.equal(count("app@lajur.service"), 2);
    assert.equal(count("app@panel.service"), 2);
    assert.ok(fake.logs.some((line) => line.includes("panel") && line.includes("4301")));
    assert.deepEqual(setupNames(), ["node:24"]);
  });

  it("runtime-update tidak mengubah symlink kalau satu app pemakai sedang dikunci", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const link = path.join(runtimeDir("node"), "24");
    const locks = () => ["lajur", "panel"].filter((name) => fs.existsSync(appPaths(env.paths, name).lock));
    /** @type {string[][]} */
    const held = [];
    const fake = nodeAwareSystem({
      runHook: (cmd, args) => {
        if (cmd === "systemctl" && args[0] === "restart") held.push(locks());
        return undefined;
      },
    });
    const c = ctx(fake, f);
    await addRuntime(c, NODE24);
    installApp("lajur", nodeManifest("lajur"));
    installApp("panel", nodeManifest("panel", { port: 4301 }));

    nodeRelease(f.routes, "24.12.0");
    const free = holdLock(appPaths(env.paths, "panel").lock, "deploy");
    await assert.rejects(updateRuntime(c, NODE24), /^LockBusyError: aplikasi "panel" sedang di-deploy; coba lagi nanti$/);
    assert.equal(fs.readlinkSync(link), "24.11.1");
    assert.deepEqual(held, []);
    assert.deepEqual(locks(), ["panel"], "kunci lajur dilepas lagi");

    free();
    assert.deepEqual((await updateRuntime(c, NODE24)).restarted, ["lajur", "panel"]);
    assert.equal(fs.readlinkSync(link), "24.12.0");
    assert.deepEqual(held, [["lajur", "panel"], ["lajur", "panel"]], "semua kunci dipegang sampai selesai");
    assert.deepEqual(locks(), []);
  });

  it("runtime-update: daftar app pemakai berubah selama menunggu kunci → gagal, tidak ada yang diubah", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const fake = nodeAwareSystem();
    const c = ctx(fake, f);
    await addRuntime(c, NODE24);
    installApp("lajur", nodeManifest("lajur"));
    nodeRelease(f.routes, "24.12.0");
    const lock = appPaths(env.paths, "lajur").lock;
    const free = holdLock(lock, "restart");
    fake.sys.sleep = async () => {
      installApp("baru", nodeManifest("baru", { port: 4301 }));
      free();
    };
    await assert.rejects(
      updateRuntime(c, NODE24),
      (e) => e instanceof RuntimeError && e.message === "daftar aplikasi yang memakai Node 24 berubah selama menunggu; tidak ada yang diubah, coba lagi",
    );
    assert.equal(fs.readlinkSync(path.join(runtimeDir("node"), "24")), "24.11.1");
    assert.ok(!fake.calls.some((call) => call.startsWith("systemctl")), fake.calls.join("\n"));
    assert.equal(fs.existsSync(lock), false);
  });

  describe("PHP", () => {
    const names = ["blog", "lama", "toko"];
    const FPM = "/usr/sbin/php-fpm8.4";
    const QUEUE = "app-worker@blog:queue.service";
    /**
     * Two running apps with PHP 8.4, one of them with a worker, and one that had it in the release before.
     * @param {import("./helpers.js").FakeOptions} [options]
     */
    function scene(options = {}) {
      const apt = fakeApt({ installed: ["8.4.28"], newest: { "8.4": "8.4.29" } });
      const processes = fakeProcesses(env.root);
      /** What the processes of each running service have loaded. @type {Map<string, { exe: string, maps?: string[] }>} */
      const running = new Map();
      /** @param {string} unit @param {string | null} exe null = stopped @param {string[]} [maps] */
      const put = (unit, exe, maps) => {
        if (exe === null) running.delete(unit);
        else running.set(unit, { exe, maps });
        processes.set(unit, exe === null ? [] : [{ exe, maps }]);
      };
      /** name: the only file the new packages replace; null = the programs @type {{ name: string | null }} */
      const extension = { name: null };
      /** @type {string[][]} locks held at every apt-get and restart */
      const held = [];
      const fake = fakeSystem({
        ...options,
        runHook: (cmd, args) => {
          const locks = names.filter((name) => fs.existsSync(appPaths(env.paths, name).lock));
          if (cmd === "env" || (cmd === "systemctl" && args[0] === "restart")) held.push([args.find((a) => /^(update|install|restart)$/.test(a)) ?? "", ...locks]);
          const forced = options.runHook?.(cmd, args);
          if (forced !== undefined) return forced;
          if (cmd === "systemctl" && args[0] === "restart") put(args[1] ?? "", FPM);
          const answer = processes.runHook(cmd, args) ?? apt.runHook(cmd, args);
          // The new packages replace the files; what runs keeps the deleted ones.
          if (cmd === "env" && args.includes("install") && answer?.status === 0) {
            for (const [unit, { exe, maps }] of [...running]) {
              if (!/^\/usr\/s?bin\/php[^ ]*$/.test(exe)) continue;
              if (extension.name === null) put(unit, `${exe} (deleted)`, maps);
              else put(unit, exe, maps?.map((file) => (file === extension.name ? `${file} (deleted)` : file)));
            }
          }
          return answer;
        },
      });
      installApp("toko", phpManifest("toko"));
      installApp("blog", phpManifest("blog", { port: 4801, workers: { queue: { start: ["php", "artisan", "queue:work"] } } }));
      installApp("lama", nodeManifest("lama"), phpManifest("lama"));
      fs.mkdirSync(path.join(env.paths.systemdDir, `${QUEUE}.d`), { recursive: true });
      put("app@toko.service", FPM);
      put("app@blog.service", FPM);
      put(QUEUE, "/usr/bin/php8.4");
      put("app@lama.service", "/opt/runtimes/node/24.11.1/bin/node");
      const restarts = () => fake.calls.filter((call) => call.startsWith("systemctl restart")).map((call) => call.slice("systemctl restart ".length));
      return { apt, fake, put, extension, held, restarts, c: ctx(fake, suryServer()) };
    }

    it("new packages: the apps are restarted one at a time; their locks are not held while the lists are fetched", async () => {
      const { apt, held, restarts, c } = scene();
      assert.deepEqual(await updateRuntime(c, PHP84), { from: "8.4.28", to: "8.4.29", restarted: ["blog", "toko"] });
      assert.deepEqual(restarts(), ["app@blog.service", QUEUE, "app@toko.service"]);
      const restart = ["restart", "blog", "toko"];
      assert.deepEqual(held, [["update"], ["install", "blog", "toko"], restart, restart, restart]);
      assert.equal(apt.packages.get("php8.4-redis")?.version, apt.packages.get("php8.4-fpm")?.version);
    });

    it("what is stopped stays stopped, and an app that still runs on FrankenPHP is left alone", async () => {
      const { put, restarts, c } = scene();
      put("app@blog.service", null);
      put("app@toko.service", "/opt/runtimes/php/8.6.0-frankenphp1.14.0/frankenphp");
      assert.deepEqual(await updateRuntime(c, PHP84), { from: "8.4.28", to: "8.4.29", restarted: ["blog"] });
      assert.deepEqual(restarts(), [QUEUE]);
      put(QUEUE, null);
      assert.deepEqual(await updateRuntime(c, PHP84), { from: "8.4.29", to: "8.4.29", restarted: [] });
    });

    it("nothing newer: no app is restarted, also when one is busy", async () => {
      const { apt, held, restarts, c } = scene();
      apt.newest["8.4"] = "8.4.28";
      const free = holdLock(appPaths(env.paths, "toko").lock, "deploy");
      assert.deepEqual(await updateRuntime(c, PHP84), { from: "8.4.28", to: "8.4.28", restarted: [] });
      free();
      assert.deepEqual(restarts(), []);
      assert.deepEqual(held.map(([sub]) => sub), ["update"]);
    });

    it("nothing newer, but an app still has the PHP of before: only that one is restarted", async () => {
      const { apt, put, held, restarts, c } = scene();
      apt.newest["8.4"] = "8.4.28";
      put("app@toko.service", `${FPM} (deleted)`);
      assert.deepEqual(await updateRuntime(c, PHP84), { from: "8.4.28", to: "8.4.28", restarted: ["toko"] });
      assert.deepEqual(restarts(), ["app@toko.service"]);
      assert.deepEqual(held, [["update"], ["restart", "blog", "toko"]]);
    });

    it("an app on another version of PHP is not part of it", async () => {
      const { put, restarts, c } = scene();
      installApp("kedai", phpManifest("kedai", { php: "8.3", port: 4802 }));
      put("app@kedai.service", "/usr/sbin/php-fpm8.3 (deleted)");
      assert.deepEqual((await updateRuntime(c, PHP84)).restarted, ["blog", "toko"]);
      assert.ok(!restarts().includes("app@kedai.service"));
    });

    it("only an extension is newer: the version stays the same, but the apps that loaded it get it", async () => {
      const { apt, put, extension, restarts, c } = scene();
      apt.newest["8.4"] = "8.4.28";
      apt.packages.set("php8.4-redis", { status: "installed", version: "6.1.0-1" });
      extension.name = "/usr/lib/php/20240924/redis.so";
      put("app@toko.service", FPM, ["/usr/lib/php/20240924/pdo.so", extension.name]);
      assert.deepEqual(await updateRuntime(c, PHP84), { from: "8.4.28", to: "8.4.28", restarted: ["toko"] });
      assert.deepEqual(restarts(), ["app@toko.service"]);
      assert.notEqual(apt.packages.get("php8.4-redis")?.version, "6.1.0-1");
    });

    it("an app that does not come back is named at the end; the others are restarted all the same", async () => {
      const { apt, fake, restarts, c } = scene({ health: (url) => (url.includes(":4801/") ? 500 : 200) });
      await assert.rejects(
        updateRuntime(c, PHP84),
        (e) =>
          e instanceof RuntimeError &&
          e.message ===
            "PHP 8.4.29 sudah terpasang, tetapi ada aplikasi yang gagal dimulai ulang: blog. Paket PHP tidak dapat dikembalikan ke 8.4.28. " +
              "Sesudah penyebabnya diperbaiki, jalankan: sudo shiplite restart blog",
      );
      assert.deepEqual(restarts(), ["app@blog.service", "app@toko.service"]);
      assert.ok(fake.logs.some((line) => line.startsWith("✗ blog dengan PHP 8.4.29: ")), fake.logs.join("\n"));
      assert.deepEqual(names.filter((name) => fs.existsSync(appPaths(env.paths, name).lock)), []);
      // The worker of blog was not reached: the next run finds it, although no newer package exists.
      apt.newest["8.4"] = "8.4.29";
      assert.deepEqual(await updateRuntime(c, PHP84), { from: "8.4.29", to: "8.4.29", restarted: ["blog"] });
      assert.equal(restarts().at(-1), QUEUE);
    });

    it("several apps that do not come back: a command for each, and nothing about going back when PHP was not changed", async () => {
      const { apt, put, c } = scene({ health: () => 500 });
      apt.newest["8.4"] = "8.4.28";
      for (const unit of ["app@blog.service", "app@toko.service"]) put(unit, `${FPM} (deleted)`);
      await assert.rejects(
        updateRuntime(c, PHP84),
        (e) =>
          e instanceof RuntimeError &&
          e.message ===
            "PHP 8.4.28 sudah terpasang, tetapi ada aplikasi yang gagal dimulai ulang: blog, toko. " +
              "Sesudah penyebabnya diperbaiki, jalankan: sudo shiplite restart blog && sudo shiplite restart toko",
      );
    });

    it("a busy app or a failing apt-get: nothing is restarted", async () => {
      const { apt, held, restarts, c } = scene();
      const free = holdLock(appPaths(env.paths, "toko").lock, "deploy");
      await assert.rejects(updateRuntime(c, PHP84), /^LockBusyError: aplikasi "toko" sedang di-deploy/);
      free();
      assert.deepEqual(held.map(([sub]) => sub), ["update"]);
      apt.fail = (sub, args) => (sub === "install" && !args.includes("-s") ? { status: 100, stdout: "", stderr: "E: Broken\n" } : undefined);
      await assert.rejects(updateRuntime(c, PHP84), /^RuntimeError: PHP 8\.4 gagal diperbarui: E: Broken$/);
      assert.deepEqual(restarts(), []);
    });

    /** Put blog in a frozen space, while its processes still run. @param {ReturnType<typeof scene>["c"]} c */
    const blogInSpace = async (c) => {
      const { id } = await createSpace(c, { name: "Budi", limits: null });
      fs.writeFileSync(appPaths(env.paths, "blog").registration, JSON.stringify({ name: "blog", space: id }));
      return id;
    };

    it("an app of a frozen space is left alone", async () => {
      const { restarts, c } = scene();
      await updateSpace(c, await blogInSpace(c), { frozen: true });
      assert.deepEqual((await updateRuntime(c, PHP84)).restarted, ["toko"]);
      assert.deepEqual(restarts(), ["app@toko.service"]);
    });

    it("a space that is frozen while its app starts: the workers are not started, and that is no failure", async () => {
      let freeze = () => {};
      const { restarts, c } = scene({
        health: (url) => {
          if (url.includes(":4801/")) freeze();
          return 200;
        },
      });
      const id = await blogInSpace(c);
      freeze = () => {
        const file = JSON.parse(fs.readFileSync(env.paths.spaces, "utf8"));
        for (const space of file.spaces) if (space.id === id) space.frozen = true;
        fs.writeFileSync(env.paths.spaces, JSON.stringify(file));
      };
      assert.deepEqual((await updateRuntime(c, PHP84)).restarted, ["toko"]);
      assert.deepEqual(restarts(), ["app@blog.service", "app@toko.service"]);
    });

    it("not installed: refused before apt is asked", async () => {
      const { held, c } = scene();
      await assert.rejects(updateRuntime(c, PHP86), /^RuntimeError: PHP 8\.6 belum terpasang\. Pasang: sudo shiplite runtime add php 8\.6$/);
      assert.deepEqual(held, []);
    });
  });

  it("update python ditolak (lewat apt)", async () => {
    await assert.rejects(updateRuntime(ctx(fakeSystem(), fakeFetch()), PY312), /^RuntimeError: Python diperbarui melalui apt \(sudo apt upgrade\)$/);
  });
});

describe("app runtime remove", () => {
  it("remove ditolak kalau dipakai release aktif atau release sebelumnya", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const c = ctx(nodeAwareSystem(), f);
    await addRuntime(c, NODE24);
    installApp("lama", nodeManifest("lama", { node: "22" }), nodeManifest("lama"));
    installApp("lajur", nodeManifest("lajur"));
    installApp("panel", nodeManifest("panel"), nodeManifest("panel"));
    assert.deepEqual(runtimeUsers(env.paths, NODE24), [
      { app: "lajur", where: "aktif" },
      { app: "lama", where: "sebelumnya" },
      { app: "panel", where: "aktif" },
      { app: "panel", where: "sebelumnya" },
    ]);
    assert.throws(
      () => removeRuntime(c, NODE24),
      (e) => e instanceof RuntimeError && e.message === "Node 24 masih dipakai: lajur (aktif), panel (aktif), lama (sebelumnya)",
    );
    assert.deepEqual(listDir(runtimeDir("node")), ["24", "24.11.1"]);
    assert.deepEqual(setupNames(), ["node:24"]);
  });

  it("remove runtime yang tidak dipakai: folder, symlink, dan setup.json", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    nodeRelease(f.routes, "22.20.0");
    const c = ctx(nodeAwareSystem(), f);
    await addRuntime(c, NODE24);
    await addRuntime(c, { lang: "node", version: "22" });
    removeRuntime(c, NODE24);
    assert.deepEqual(listDir(runtimeDir("node")), ["22", "22.20.0"]);
    assert.deepEqual(setupNames(), ["node:22"]);
  });

  it("remove php: refused while an app uses it; then only the packages of that version go", async () => {
    const apt = fakeApt({ installed: ["8.4.29", "8.6.1"] });
    const fake = fakeSystem({ runHook: apt.runHook });
    const c = ctx(fake, fakeFetch());
    writeSetup(env.paths, [PHP84, PHP86]);
    installApp("toko", phpManifest("toko"));
    assert.throws(() => removeRuntime(c, PHP84), /^RuntimeError: PHP 8\.4 masih dipakai: toko \(aktif\)$/);
    assert.ok(!fake.calls.some((call) => call.includes("apt-get")));
    removeRuntime(c, PHP86);
    assert.deepEqual(setupNames(), ["php:8.4"]);
    assert.equal(installedFull(c, PHP84), "8.4.29");
    assert.equal(installedFull(c, PHP86), null);
    assert.throws(() => removeRuntime(c, PHP86), /^RuntimeError: PHP 8\.6 tidak terpasang$/);
  });

  it("remove php: apt-get fails, and it stays recorded", () => {
    const apt = fakeApt({ installed: ["8.4.29"] });
    apt.fail = (sub, args) => (sub === "remove" && !args.includes("-s") ? { status: 100, stdout: "", stderr: "E: Broken\n" } : undefined);
    writeSetup(env.paths, [PHP84]);
    assert.throws(() => removeRuntime(ctx(fakeSystem({ runHook: apt.runHook }), fakeFetch()), PHP84), /^RuntimeError: PHP 8\.4 gagal dihapus: E: Broken$/);
    assert.deepEqual(setupNames(), ["php:8.4"]);
  });

  it("remove python 3.12 ditolak", () => {
    const fake = fakeSystem();
    assert.throws(
      () => removeRuntime(ctx(fake, fakeFetch()), PY312),
      (e) => e instanceof RuntimeError && e.message === "Python 3.12 bawaan Ubuntu tidak dapat dihapus",
    );
    assert.ok(!fake.calls.some((call) => call.startsWith("apt-get")));
  });
});

describe("app runtime ensure (install.sh)", () => {
  /** @param {string} labels */
  const notComplete = (labels) =>
    `Runtime ini belum terpasang: ${labels}. Shiplite sendiri sudah terpasang, dan aplikasi yang sedang berjalan tetap berjalan. ` +
    "Untuk melanjutkan, jalankan: sudo shiplite runtime ensure";

  it("ensure tanpa setup.json dan tanpa daftar: node:24 dan python:3.12 (server lama)", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const fake = nodeAwareSystem();
    assert.deepEqual(await ensureRuntimes(ctx(fake, f), null), ["Node 24"]);
    assert.equal(fs.readlinkSync(path.join(runtimeDir("node"), "24")), "24.11.1");
    assert.deepEqual(JSON.parse(fs.readFileSync(env.paths.setupConfig, "utf8")), { runtimes: ["node:24", "python:3.12"] });
    // Python 3.12 bawaan Ubuntu sudah ada: tidak dipasang ulang.
    assert.ok(!fake.calls.some((call) => call.startsWith("apt-get")));
  });

  it("ensure tanpa setup.json dengan daftar kosong: tidak memasang apa pun (--runtime none)", async () => {
    const f = fakeFetch();
    const fake = fakeSystem();
    assert.deepEqual(await ensureRuntimes(ctx(fake, f), []), []);
    assert.deepEqual(f.calls, []);
    assert.ok(!fake.calls.some((call) => call.startsWith("apt-get")));
    assert.deepEqual(JSON.parse(fs.readFileSync(env.paths.setupConfig, "utf8")), { runtimes: [] });
    assert.deepEqual(listDir(env.paths.runtimes), []);
  });

  it("ensure tidak mencopot runtime yang tidak disebut", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const c = ctx(nodeAwareSystem(), f);
    await addRuntime(c, NODE24);
    f.calls.length = 0;
    assert.deepEqual(await ensureRuntimes(c, [PY312]), []);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(setupNames(), ["node:24", "python:3.12"]);
    assert.equal(fs.readlinkSync(path.join(runtimeDir("node"), "24")), "24.11.1");
  });

  it("ensure: entri setup.json yang belum terpasang dan tidak didukung lagi dilewati dengan peringatan", async () => {
    const f = fakeFetch();
    const fake = fakeSystem();
    writeSetup(env.paths, [{ lang: "php", version: "8.2" }]); // not in runtimes.txt
    assert.deepEqual(await ensureRuntimes(ctx(fake, f), null), []);
    assert.deepEqual(f.calls, []);
    assert.ok(
      fake.logs.includes("! PHP 8.2 tercatat tetapi tidak terpasang dan tidak didukung lagi; dilewati. Hapus: sudo shiplite runtime remove php 8.2"),
      fake.logs.join("\n"),
    );
    // Tetap tercatat (pilihan pemilik); `list` menampilkannya sebagai belum terpasang.
    assert.deepEqual(setupNames(), ["php:8.2"]);
    // Yang diminta langsung (--runtime) tetap gagal keras.
    await assert.rejects(ensureRuntimes(ctx(fake, f), [{ lang: "php", version: "8.2" }]), /^RuntimeError: Runtime ini belum terpasang: PHP 8\.2\./);
    assert.equal(fake.logs.at(-1), "✗ PHP 8.2 tidak didukung (pilihan: 8.3, 8.4, 8.5, 8.6)");
    // Jalan keluarnya bekerja walau tidak ada yang terpasang.
    removeRuntime(ctx(fake, f), { lang: "php", version: "8.2" });
    assert.deepEqual(setupNames(), []);
  });

  it("ensure on a server of 0.6.0: PHP 8.6 comes from apt, FrankenPHP stays while an app runs with it", async () => {
    frankenphp();
    writeSetup(env.paths, [PHP86]);
    const app = appPaths(env.paths, "toko");
    installApp("toko", phpManifest("toko", { php: "8.6" }));
    fs.mkdirSync(path.dirname(app.dropIn), { recursive: true });
    fs.writeFileSync(app.dropIn, `[Service]\nExecStart=${runtimeDir("php")}/8.6/frankenphp run\n`);
    const apt = fakeApt({ newest: { "8.6": "8.6.1" } });
    const fake = fakeSystem({ runHook: apt.runHook });
    const c = ctx(fake, suryServer());
    assert.deepEqual(await ensureRuntimes(c, null), ["PHP 8.6"]);
    assert.ok(!fake.calls.some((call) => call.includes("app@toko")), "the app is not touched");
    assert.deepEqual(listDir(runtimeDir("php")), ["8.6", "8.6.0-frankenphp1.14.0"]);
    fs.writeFileSync(app.dropIn, "[Service]\nExecStart=/usr/bin/php8.6 server.php\n");
    assert.deepEqual(await ensureRuntimes(c, null), []);
    assert.equal(fs.existsSync(runtimeDir("php")), false);
  });

  it("ensure: PHP that cannot be installed is an error, stays recorded, and FrankenPHP stays", async () => {
    frankenphp();
    writeSetup(env.paths, [PHP86]);
    const apt = fakeApt();
    apt.fail = (sub) => (sub === "update" ? { status: 100, stdout: "", stderr: "E: Broken\n" } : undefined);
    const fake = fakeSystem({ runHook: apt.runHook });
    await assert.rejects(ensureRuntimes(ctx(fake, suryServer()), null), (e) => e instanceof RuntimeError && e.message === notComplete("PHP 8.6"));
    assert.equal(fake.logs.at(-1), "✗ PHP 8.6 gagal dipasang: E: Broken");
    assert.deepEqual(setupNames(), ["php:8.6"]);
    assert.deepEqual(listDir(runtimeDir("php")), ["8.6", "8.6.0-frankenphp1.14.0"]);
  });

  it("ensure tries every runtime, says which ones are missing, and the next run continues with those", async () => {
    writeSetup(env.paths, [{ lang: "node", version: "22" }, NODE24, PHP84, PHP86]);
    const apt = fakeApt({ newest: { "8.4": "8.4.29", "8.6": "8.6.1" } });
    apt.fail = (sub, args) => (args.includes("php8.4-cli") ? { status: 100, stdout: "", stderr: "E: Broken\n" } : undefined);
    const f = suryServer();
    nodeRelease(f.routes, "22.24.0");
    const fake = nodeAwareSystem({ runHook: apt.runHook });
    const c = ctx(fake, f);
    await assert.rejects(ensureRuntimes(c, null), (e) => e instanceof RuntimeError && e.message === notComplete("Node 24, PHP 8.4"));
    const results = () => fake.logs.splice(0).filter((line) => /^[✓✗]/.test(line));
    assert.deepEqual(results(), [
      "✓ Node 22 terpasang",
      `✗ ${shasumsUrl("24")} tidak dapat diunduh (HTTP 404)`,
      "✗ PHP 8.4 gagal dipasang: E: Broken",
      "✓ PHP 8.6 terpasang",
    ]);
    assert.deepEqual(setupNames(), ["node:22", "node:24", "php:8.4", "php:8.6"]);
    nodeRelease(f.routes, "24.11.1");
    apt.fail = () => undefined;
    assert.deepEqual(await ensureRuntimes(c, null), ["Node 24", "PHP 8.4"]);
    assert.deepEqual(results(), ["✓ Node 24 terpasang", "✓ PHP 8.4 terpasang"]);
  });

  it("list: versi lengkap dan app pemakai", async () => {
    const f = fakeFetch();
    nodeRelease(f.routes, "24.11.1");
    const c = ctx(nodeAwareSystem(), f);
    await addRuntime(c, NODE24);
    // node:24 tidak tercatat di setup.json tapi ada di /opt/runtimes: tetap tampil.
    writeSetup(env.paths, [PY312, { lang: "go", version: null }]);
    installApp("lajur", nodeManifest("lajur"));
    installApp("lama", nodeManifest("lama", { node: "22" }), nodeManifest("lama"));
    installApp("tools", pythonManifest("tools"));
    assert.deepEqual(listRuntimes(c), [
      { spec: NODE24, full: "24.11.1", apps: ["lajur", "lama (sebelumnya)"] },
      { spec: PY312, full: "3.12.3", apps: ["tools"] },
      { spec: { lang: "go", version: null }, full: null, apps: [] },
    ]);
  });
});

describe("list with PHP", () => {
  it("the full version from dpkg; a version that is not complete shows as not installed", () => {
    frankenphp(); // the link 8.6 of 0.6.0 is not a runtime any more
    writeSetup(env.paths, [PHP84, { lang: "php", version: "8.3" }]);
    installApp("toko", phpManifest("toko"));
    const apt = fakeApt({ installed: ["8.3.31", "8.4.29"] });
    apt.packages.delete("php8.3-gd");
    assert.deepEqual(listRuntimes(ctx(fakeSystem({ runHook: apt.runHook }), fakeFetch())), [
      { spec: { lang: "php", version: "8.3" }, full: null, apps: [] },
      { spec: PHP84, full: "8.4.29", apps: ["toko"] },
    ]);
  });
});

describe("latestNodeVersions", () => {
  const INDEX = `${NODE_DIST}/index.json`;
  const index = (/** @type {string[]} */ ...versions) => JSON.stringify(versions.map((version) => ({ version })));

  function scene() {
    const f = fakeFetch({ [INDEX]: index("v25.2.0", "v24.12.0", "v24.9.0", "v22.21.1", "v18.20.8") });
    let now = Date.parse("2026-12-22T00:00:00.000Z");
    const sys = { ...fakeSystem().sys, now: () => new Date(now) };
    return { f, ctx: { paths: env.paths, sys, fetch: f.fetch }, later: (/** @type {number} */ hours) => (now += hours * 3_600_000) };
  }

  it("dua kali dalam 24 jam → satu fetch, juga untuk mayor yang belum pernah diminta", async () => {
    const s = scene();
    assert.deepEqual(await latestNodeVersions(s.ctx, ["24"]), { 24: "24.12.0" });
    s.later(23);
    assert.deepEqual(await latestNodeVersions(s.ctx, ["22", "25", "26"]), { 22: "22.21.1", 25: "25.2.0", 26: null });
    assert.deepEqual(s.f.calls, [INDEX]);
  });

  it("lewat 24 jam → diambil lagi", async () => {
    const s = scene();
    await latestNodeVersions(s.ctx, ["24"]);
    s.later(25);
    s.f.routes[INDEX] = index("v24.13.0");
    assert.deepEqual(await latestNodeVersions(s.ctx, ["24"]), { 24: "24.13.0" });
  });

  it("fetch gagal: null tanpa cache, nilai lama kalau ada; tidak melempar", async () => {
    const s = scene();
    const good = s.f.routes[INDEX] ?? "";
    delete s.f.routes[INDEX];
    assert.deepEqual(await latestNodeVersions(s.ctx, ["24"]), { 24: null });
    s.later(1);
    s.f.routes[INDEX] = good;
    await latestNodeVersions(s.ctx, ["24"]);
    s.later(48);
    for (const bad of ["<html>", "[]"]) {
      s.f.routes[INDEX] = bad;
      assert.deepEqual(await latestNodeVersions(s.ctx, ["24"]), { 24: "24.12.0" });
      s.later(1);
    }
    const offline = /** @type {typeof fetch} */ (
      async () => {
        throw new Error("ENOTFOUND");
      }
    );
    assert.deepEqual(await latestNodeVersions({ ...s.ctx, fetch: offline }, ["24"]), { 24: "24.12.0" });
  });

  it("fetch gagal → tidak dicoba lagi selama 10 menit; nilai lama dan waktu berhasil terakhir tetap", async () => {
    const s = scene();
    await latestNodeVersions(s.ctx, ["24"]);
    const { at } = JSON.parse(fs.readFileSync(env.paths.nodeLatest, "utf8"));
    s.later(25);
    delete s.f.routes[INDEX];
    assert.deepEqual(await latestNodeVersions(s.ctx, ["24"]), { 24: "24.12.0" });
    assert.equal(JSON.parse(fs.readFileSync(env.paths.nodeLatest, "utf8")).at, at);
    s.f.routes[INDEX] = index("v24.13.0");
    s.later(9 / 60);
    assert.deepEqual(await latestNodeVersions(s.ctx, ["24"]), { 24: "24.12.0" });
    assert.equal(s.f.calls.length, 2);
    s.later(2 / 60);
    assert.deepEqual(await latestNodeVersions(s.ctx, ["24"]), { 24: "24.13.0" });
    assert.equal(s.f.calls.length, 3);
  });

  it("fetch pertama gagal tanpa cache → jedanya juga berlaku", async () => {
    const s = scene();
    delete s.f.routes[INDEX];
    assert.deepEqual(await latestNodeVersions(s.ctx, ["24"]), { 24: null });
    assert.deepEqual(await latestNodeVersions(s.ctx, ["24"]), { 24: null });
    assert.equal(s.f.calls.length, 1);
  });

  it("node-latest.json rusak → diambil lagi dan ditulis ulang", async () => {
    for (const bad of ["", "{", "null", "[]", '{"at":5,"majors":{"24":"24.0.0"}}', '{"at":"2026-12-22T00:00:00.000Z","majors":null}', '{"at":"kemarin","majors":{"24":"24.0.0"}}']) {
      const s = scene();
      fs.mkdirSync(path.dirname(env.paths.nodeLatest), { recursive: true });
      fs.writeFileSync(env.paths.nodeLatest, bad);
      assert.deepEqual(await latestNodeVersions(s.ctx, ["24"]), { 24: "24.12.0" }, bad);
      assert.equal(JSON.parse(fs.readFileSync(env.paths.nodeLatest, "utf8")).majors["24"], "24.12.0", bad);
    }
  });

  it("waktu di masa depan (jam server pernah salah) tidak menahan pengambilan", async () => {
    const s = scene();
    fs.mkdirSync(path.dirname(env.paths.nodeLatest), { recursive: true });
    const future = "2030-01-01T00:00:00.000Z";
    fs.writeFileSync(env.paths.nodeLatest, JSON.stringify({ at: future, majors: { 24: "24.0.0" }, failedAt: future }));
    assert.deepEqual(await latestNodeVersions(s.ctx, ["24"]), { 24: "24.12.0" });
    assert.equal(JSON.parse(fs.readFileSync(env.paths.nodeLatest, "utf8")).at, "2026-12-22T00:00:00.000Z");
  });
});
