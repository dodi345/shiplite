// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { checkManifest, deployHost, registerApp, removeApp, suggestPort } from "../lib/app-admin.js";
import { main } from "../lib/cli.js";
import { deploy } from "../lib/deploy.js";
import { appPaths, currentRelease, isRegistered, listAppNames, readAppOrigin, readState, writeAppOrigin } from "../lib/registry.js";
import { createTestEnv, fakeSystem, holdLock, makeArchive, NODE_FILES, nodeManifest } from "./helpers.js";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

/** @param {import("./helpers.js").FakeOptions} [options] */
function ctx(options) {
  const fake = fakeSystem(options);
  return { paths: env.paths, sys: fake.sys, fake };
}

/**
 * Daftar (kalau belum) lalu deploy app node.
 * @param {string} name
 * @param {Record<string, unknown>} [overrides]
 */
async function deployed(name, overrides = {}, sha = "abcdef1") {
  if (!isRegistered(env.paths, name)) await registerApp(ctx(), name, {});
  const archive = makeArchive(env.root, nodeManifest(name, overrides), NODE_FILES);
  await deploy({ paths: env.paths, sys: fakeSystem().sys, name, sha, archive, stableMs: 0 });
}

/** @param {string} name */
const registration = (name) => JSON.parse(fs.readFileSync(appPaths(env.paths, name).registration, "utf8"));
const keys = () => (fs.existsSync(env.paths.deployAuthorizedKeys) ? fs.readFileSync(env.paths.deployAuthorizedKeys, "utf8") : "");
/** @param {...number} ports */
const listening = (...ports) => ({
  runHook: (/** @type {string} */ cmd) =>
    cmd === "ss"
      ? { status: 0, stdout: ports.map((p) => `LISTEN 0 511 127.0.0.1:${p} 0.0.0.0:*\n`).join(""), stderr: "" }
      : undefined,
});

describe("registerApp", () => {
  it("mengembalikan key, host key, dan alamat tanpa mencatat private key ke log", async () => {
    const c = ctx();
    const result = await registerApp(c, "words", {});
    assert.match(result.privateKey, /BEGIN OPENSSH PRIVATE KEY/);
    assert.match(result.hostKey, /^ssh-ed25519 \S+$/);
    assert.deepEqual(result.addresses, ["203.0.113.10", "10.0.0.5"]);
    assert.equal(result.name, "words");
    assert.equal(result.port, null);
    assert.deepEqual(c.fake.logs, []);
    assert.equal("reserved_port" in registration("words"), false);
    assert.match(keys(), / deploy-words\n$/);
  });

  it("registerApp menyimpan reserved_port di app.json; port yang dipakai atau dipesan app lain ditolak", async () => {
    await deployed("aktif", { port: 4500 });
    assert.equal((await registerApp(ctx(), "satu", { port: 4501 })).port, 4501);
    assert.equal(registration("satu").reserved_port, 4501);
    const before = keys();
    await assert.rejects(registerApp(ctx(), "dua", { port: 4500 }), /port 4500 sudah dipakai aplikasi "aktif"/);
    await assert.rejects(registerApp(ctx(), "dua", { port: 4501 }), /port 4501 sudah dipesan aplikasi "satu"/);
    await assert.rejects(registerApp(ctx(), "dua", { port: 80 }), /port: bilangan bulat 1024–65535/);
    assert.equal(fs.existsSync(appPaths(env.paths, "dua").dir), false);
    assert.equal(keys(), before);
    // Ganti key tidak mengubah pesanan port.
    assert.equal((await registerApp(ctx(), "satu", { rotateKey: true })).port, 4501);
    assert.equal(registration("satu").reserved_port, 4501);
  });

  it("sesudah deploy, port manifest yang berlaku, bukan pesanan", async () => {
    await registerApp(ctx(), "satu", { port: 4501 });
    await deployed("satu", { port: 4502 });
    assert.equal((await registerApp(ctx(), "dua", { port: 4501 })).port, 4501);
    await assert.rejects(registerApp(ctx(), "tiga", { port: 4502 }), /sudah dipakai aplikasi "satu"/);
  });

  it("dua pendaftaran bersamaan dengan port yang sama: hanya satu yang berhasil", async () => {
    const results = await Promise.allSettled([
      registerApp(ctx(), "satu", { port: 4500 }),
      registerApp(ctx(), "dua", { port: 4500 }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(keys().trim().split("\n").length, 1);
  });

  it("ganti key saat app dihapus bersamaan: key tidak ditambahkan lagi", async () => {
    await registerApp(ctx(), "words", {});
    for (const purge of [false, true]) {
      if (!isRegistered(env.paths, "words")) await registerApp(ctx(), "words", {});
      const free = holdLock(env.paths.keysLock, "keys");
      const waiter = ctx();
      waiter.sys.sleep = () => new Promise((resolve) => setTimeout(resolve, 5));
      // Penghapusan antre di kunci keys lebih dulu, lalu ganti key.
      const removing = ctx();
      /** @type {Promise<unknown> | undefined} */
      let rotating;
      removing.sys.sleep = async () => {
        rotating ??= assert.rejects(registerApp(waiter, "words", { rotateKey: true }), /aplikasi "words" belum terdaftar/);
        free();
      };
      await removeApp(removing, "words", { purge });
      await rotating;
      assert.doesNotMatch(keys(), /deploy-words/);
      assert.equal(isRegistered(env.paths, "words"), false);
    }
  });
});

describe("registerApp yang gagal di tengah", () => {
  const fails = (/** @type {string} */ match) => ({
    runHook: (/** @type {string} */ cmd, /** @type {string[]} */ args) =>
      [cmd, ...args].join(" ").startsWith(match) ? { status: 1, stdout: "", stderr: "gagal uji" } : undefined,
  });
  const retry = async () => {
    assert.equal(isRegistered(env.paths, "words"), false);
    assert.doesNotMatch(keys(), /deploy-words/);
    assert.equal(suggestPort(ctx()), 4500);
    assert.equal((await registerApp(ctx(), "words", { port: 4500 })).port, 4500);
    assert.match(keys(), / deploy-words\n$/);
  };

  it("ssh-keygen gagal: tidak ada yang terdaftar, lalu percobaan biasa berhasil", async () => {
    await assert.rejects(registerApp(ctx(fails("ssh-keygen")), "words", { port: 4500 }), /gagal uji/);
    assert.equal(fs.existsSync(appPaths(env.paths, "words").dir), false);
    await retry();
  });

  it("host key tidak ada: tidak ada yang terdaftar, lalu percobaan biasa berhasil", async () => {
    const saved = fs.readFileSync(env.paths.hostKey, "utf8");
    fs.rmSync(env.paths.hostKey);
    await assert.rejects(registerApp(ctx(), "words", { port: 4500 }), /ENOENT/);
    assert.equal(fs.existsSync(appPaths(env.paths, "words").dir), false);
    fs.writeFileSync(env.paths.hostKey, saved);
    await retry();
  });

  it("authorized_keys gagal ditulis: app.json dibatalkan, data dan .env tetap", async () => {
    const app = appPaths(env.paths, "words");
    fs.mkdirSync(`${app.shared}/data`, { recursive: true });
    fs.writeFileSync(app.env, "TOKEN=lama\n");
    await assert.rejects(registerApp(ctx(fails("chown -h deploy:deploy")), "words", { port: 4500 }), /gagal uji/);
    assert.equal(fs.readFileSync(app.env, "utf8"), "TOKEN=lama\n");
    assert.ok(fs.existsSync(`${app.shared}/data`));
    await retry();
  });

  it("ganti key yang gagal ditulis tidak membatalkan pendaftaran", async () => {
    await registerApp(ctx(), "words", {});
    const before = keys();
    await assert.rejects(registerApp(ctx(fails("chown -h deploy:deploy")), "words", { rotateKey: true }), /gagal uji/);
    assert.equal(isRegistered(env.paths, "words"), true);
    assert.equal(keys(), before);
  });
});

describe("suggestPort", () => {
  it("suggestPort: terkecil ≥ 4500 yang tidak dipakai manifest aktif, tidak dipesan, dan tidak didengarkan (ss -H -ltn)", async () => {
    assert.equal(suggestPort(ctx()), 4500);
    await deployed("aktif", { port: 4500 });
    await registerApp(ctx(), "pesan", { port: 4501 });
    const c = ctx(listening(4502));
    assert.equal(suggestPort(c), 4503);
    assert.ok(c.fake.calls.includes("ss -H -ltn"));
  });
});

describe("checkManifest", () => {
  const draft = (/** @type {Record<string, unknown>} */ overrides = {}) => {
    const { port: _port, ...rest } = nodeManifest("baru");
    return { ...rest, ...overrides };
  };

  it("checkManifest: service tanpa port mendapat usulan port dan tanpa masalah; domain bentrok dan port yang dipesan app lain dilaporkan", async () => {
    await deployed("aktif", { port: 4500 });
    await registerApp(ctx(), "pesan", { port: 4501 });
    const raw = draft();
    const ok = checkManifest(ctx(), raw);
    assert.deepEqual(ok.problems, []);
    assert.equal(ok.port, 4502);
    assert.equal("port" in raw, false);

    const clash = checkManifest(ctx(), draft({ domains: ["aktif.example.com"], port: 4501 }));
    assert.deepEqual(clash.problems, ['domain aktif.example.com sudah dipakai aplikasi "aktif"', 'port 4501 sudah dipesan aplikasi "pesan"']);
    assert.equal(clash.port, 4501);
    assert.deepEqual(checkManifest(ctx(), draft({ port: 4500 })).problems, ['port 4500 sudah dipakai aplikasi "aktif"']);
    // Pesanan milik app itu sendiri bukan bentrok.
    assert.deepEqual(checkManifest(ctx(), nodeManifest("pesan", { port: 4501 })).problems, []);
  });

  it("checkManifest: runtime yang belum terpasang → installed: false, bukan masalah", () => {
    const missing = checkManifest(ctx(), draft());
    assert.deepEqual(missing.problems, []);
    assert.deepEqual(missing.runtime, { lang: "node", version: "24", installed: false });
    fs.mkdirSync(`${env.paths.runtimes}/node/24/bin`, { recursive: true });
    fs.writeFileSync(`${env.paths.runtimes}/node/24/bin/node`, "");
    assert.equal(checkManifest(ctx(), draft()).runtime?.installed, true);
  });

  it("isi yang salah menjadi daftar masalah, tidak pernah melempar", () => {
    for (const raw of [null, undefined, [], "x", 5, {}, { type: { toString: 1 }, x: 1 }, draft({ workers: [null], domains: 3 })]) {
      const result = checkManifest(ctx(), raw);
      assert.ok(result.problems.length > 0, JSON.stringify(raw));
      assert.ok(result.problems.every((p) => typeof p === "string" && !p.includes("\n")));
      assert.equal(result.runtime, null);
    }
    assert.deepEqual(checkManifest(ctx(), { type: { toString: 1 }, x: 1 }).problems, ["deploy.json tidak dapat diperiksa"]);
    const two = checkManifest(ctx(), draft({ health: "x", memory: "x" }));
    assert.equal(two.problems.length, 2);
    assert.equal(two.port, 4500);
  });

  it("tanpa port, app yang sudah terdaftar diusulkan port miliknya sendiri", async () => {
    await registerApp(ctx(), "baru", { port: 4700 });
    assert.equal(checkManifest(ctx(), draft()).port, 4700);
    await deployed("baru", { port: 4800 });
    const active = checkManifest(ctx(), draft());
    assert.deepEqual([active.port, active.problems], [4800, []]);
  });

  it("nama panel adalah masalah", () => {
    assert.match(checkManifest(ctx(), nodeManifest("panel")).problems.join("\n"), /panel/);
  });
});

describe("pendaftaran ulang", () => {
  async function reRegistered() {
    await deployed("words", { port: 4500 });
    await deployed("words", { port: 4500 }, "abcdef2");
    const app = appPaths(env.paths, "words");
    fs.writeFileSync(app.env, "TOKEN=lama\n");
    const history = readState(app, "words").history;
    assert.notEqual(readState(app, "words").previous, null);
    await removeApp(ctx(), "words", { purge: false });
    await registerApp(ctx(), "words", {});
    return { app, history };
  }

  it("mendaftar ulang tanpa purge: current dilepas, state.current dan previous null, history dan .env utuh", async () => {
    const { app, history } = await reRegistered();
    assert.equal(currentRelease(app), null);
    assert.deepEqual(readState(app, "words"), { name: "words", current: null, previous: null, history });
    assert.equal(fs.readFileSync(app.env, "utf8"), "TOKEN=lama\n");
  });

  it("mendaftar ulang: rollback ditolak, deploy pertama jalan dan previous null", async () => {
    const { app } = await reRegistered();
    const c = ctx();
    assert.equal(await main(["rollback", "words"], { paths: env.paths, sys: c.sys }), 1);
    assert.match(c.fake.logs.join("\n"), /tidak ada release sebelumnya/);
    await deployed("words", { port: 4500 }, "abcdef3");
    assert.equal(readState(app, "words").current?.sha, "abcdef3");
    assert.equal(readState(app, "words").previous, null);
  });

  it("mendaftar ulang lalu env-set tidak mencoba me-restart layanan yang tidak ada", async () => {
    const { app } = await reRegistered();
    const c = ctx();
    assert.equal(await main(["env-set", "words", "TOKEN"], { paths: env.paths, sys: c.sys, readSecret: async () => "baru" }), 0);
    assert.equal(fs.readFileSync(app.env, "utf8"), "TOKEN=baru\n");
    assert.deepEqual(c.fake.calls.filter((call) => call.startsWith("systemctl")), []);
    assert.equal(await main(["restart", "words"], { paths: env.paths, sys: c.sys }), 1);
    assert.match(c.fake.logs.join("\n"), /belum pernah di-deploy/);
  });
});

describe("removeApp", () => {
  /** @param {(target: string) => void} onDelete dipanggil untuk folder yang disingkirkan, sebelum dihapus */
  async function purge(onDelete) {
    await deployed("words");
    const real = fs.rmSync;
    const spy = mock.method(fs, "rmSync", (/** @type {string} */ target, /** @type {fs.RmOptions} */ options) => {
      if (target.startsWith(`${env.paths.apps}/.hapus-words-`) && options.recursive) onDelete(target);
      return real(target, options);
    });
    const c = ctx();
    try {
      await removeApp(c, "words", { purge: true });
    } finally {
      spy.mock.restore();
    }
    return c;
  }

  it("removeApp --purge menyingkirkan folder di dalam kunci, menghapusnya sesudah kunci keys lepas", async () => {
    const app = appPaths(env.paths, "words");
    /** @type {boolean[][]} */
    const seen = [];
    const c = await purge((target) =>
      seen.push([fs.existsSync(app.dir), fs.existsSync(env.paths.keysLock), fs.existsSync(path.join(env.paths.apps, path.relative(env.paths.apps, target).split("/")[0] ?? "", ".deploy.lock"))]),
    );
    assert.ok(seen.length > 0);
    // Its lock is there until the end: that is how `periksa` knows that somebody is deleting it.
    for (const each of seen) assert.deepEqual(each, [false, false, true]);
    assert.deepEqual(fs.readdirSync(env.paths.apps), []);
    assert.ok(c.fake.calls.includes("userdel app-words"));
    assert.deepEqual(c.fake.logs.filter((l) => l.includes("dihapus")), ['Aplikasi "words" dihapus.']);
  });

  it("folder yang tidak dapat dihapus: hanya peringatan, app sudah tidak ada", async () => {
    let left = "";
    const c = await purge((target) => {
      left = path.join(env.paths.apps, path.relative(env.paths.apps, target).split("/")[0] ?? "");
      throw new Error("EBUSY uji");
    });
    assert.ok(fs.existsSync(left));
    assert.equal(fs.existsSync(appPaths(env.paths, "words").dir), false);
    assert.deepEqual(listAppNames(env.paths), []);
    assert.ok(c.fake.logs.some((l) => l.startsWith("! ") && l.includes(left) && l.includes("EBUSY uji")), c.fake.logs.join("\n"));
    assert.ok(c.fake.logs.includes('Aplikasi "words" dihapus.'));
  });

  it("crontab user app ikut dihapus, dengan dan tanpa --purge, sesudah layanannya berhenti; milik user lain tetap", async () => {
    fs.mkdirSync(env.paths.cronSpool, { recursive: true });
    const other = `${env.paths.cronSpool}/app-lain`;
    fs.writeFileSync(other, "* * * * * true\n");
    for (const [name, purge] of /** @type {[string, boolean][]} */ ([["words", false], ["kata", true]])) {
      await deployed(name);
      const mine = `${env.paths.cronSpool}/app-${name}`;
      fs.writeFileSync(mine, "* * * * * /srv/apps/words/shared/data/x\n");
      const c = ctx();
      /** @type {boolean[]} */
      const atStop = [];
      const { run } = c.sys;
      c.sys.run = (cmd, args, opts) => {
        if (cmd === "systemctl" && args[0] === "disable") atStop.push(fs.existsSync(mine));
        return run(cmd, args, opts);
      };
      await removeApp(c, name, { purge });
      assert.deepEqual(atStop, [true]);
      assert.equal(fs.existsSync(mine), false);
      assert.equal(fs.existsSync(other), true);
    }
  });

  it("linger user app dihapus dan `systemd --user`-nya dihentikan, sebelum userdel; tanpa linger tidak ada yang dipanggil", async () => {
    fs.mkdirSync(env.paths.lingerDir, { recursive: true });
    const other = `${env.paths.lingerDir}/budi`;
    fs.writeFileSync(other, "");
    for (const [name, purge] of /** @type {[string, boolean][]} */ ([["words", false], ["kata", true]])) {
      await deployed(name);
      const mine = `${env.paths.lingerDir}/app-${name}`;
      fs.writeFileSync(mine, "");
      const c = ctx();
      await removeApp(c, name, { purge });
      assert.equal(fs.existsSync(mine), false);
      const stop = c.fake.calls.indexOf(`loginctl terminate-user app-${name}`);
      assert.ok(stop > c.fake.calls.indexOf(`systemctl disable --now --quiet app@${name}.service`), c.fake.calls.join("\n"));
      if (purge) assert.ok(stop < c.fake.calls.indexOf(`userdel app-${name}`));
    }
    assert.ok(fs.existsSync(other));
    await deployed("biasa");
    const c = ctx();
    await removeApp(c, "biasa", { purge: true });
    assert.ok(!c.fake.calls.some((call) => call.startsWith("loginctl")));
  });

  it("app tidak terdaftar ditolak; tanpa authorized_keys tidak ada yang dibuat", async () => {
    await assert.rejects(removeApp(ctx(), "tidak-ada", { purge: true }), /aplikasi "tidak-ada" belum terdaftar/);
    await assert.rejects(removeApp(ctx(), "../etc", { purge: true }), /belum terdaftar/);
    await registerApp(ctx(), "words", {});
    fs.rmSync(env.paths.deployAuthorizedKeys);
    await removeApp(ctx(), "words", { purge: false });
    assert.equal(fs.existsSync(env.paths.deployAuthorizedKeys), false);
  });
});

describe("deployHost", () => {
  it("deployHost memakai ip panel.json; kosong → detectIp; gagal deteksi → null", async () => {
    const detect = async () => "198.51.100.7";
    assert.equal(await deployHost({ ...ctx(), detectIp: detect }), "198.51.100.7");
    fs.mkdirSync(env.paths.panelConfig.replace(/\/[^/]+$/, ""), { recursive: true });
    const state = { version: 3, ip: "203.0.113.10", ipOpen: true, domain: null, access: null, tunnel: false, ipTls: "acme" };
    fs.writeFileSync(env.paths.panelConfig, JSON.stringify(state));
    assert.equal(await deployHost({ ...ctx(), detectIp: detect }), "203.0.113.10");
    fs.writeFileSync(env.paths.panelConfig, JSON.stringify({ ...state, ip: null, ipOpen: false }));
    assert.equal(await deployHost({ ...ctx(), detectIp: detect }), "198.51.100.7");
    assert.equal(await deployHost({ ...ctx(), detectIp: async () => Promise.reject(new Error("putus")) }), null);
  });
});

describe("teks register di CLI", () => {
  it("sama persis dengan 0.3: daftar baru dan --rotate-key", async () => {
    const hostKey = fs.readFileSync(env.paths.hostKey, "utf8").trim().split(/\s+/).slice(0, 2).join(" ");
    for (const [args, first, last] of [
      [["register", "words"], 'Aplikasi "words" terdaftar.', "Berikutnya: sudo shiplite env words   (isi .env), lalu push repo-nya."],
      [["register", "words", "--rotate-key"], 'Kunci deployment baru untuk "words" (kunci lama tidak berlaku lagi).', ""],
    ]) {
      const c = ctx();
      assert.equal(await main(/** @type {string[]} */ (args), { paths: env.paths, sys: c.sys }), 0);
      const text = c.fake.logs.join("\n");
      const key = /-----BEGIN[\s\S]+-----END OPENSSH PRIVATE KEY-----/.exec(text)?.[0] ?? "";
      assert.equal(c.fake.logs.length, 1);
      assert.equal(
        text,
        [
          first,
          "",
          "Isi 3 secret ini di GitHub: repo → Settings → Secrets and variables → Actions → New repository secret.",
          "Private key hanya tampil SEKALI dan tidak disimpan di server.",
          "",
          "DEPLOY_HOST     = IP publik VM ini (salah satu dari: 203.0.113.10, 10.0.0.5)",
          `DEPLOY_HOST_KEY = ${hostKey}`,
          "DEPLOY_SSH_KEY  = (salin semua baris di bawah, termasuk BEGIN/END)",
          key,
          "",
          last,
        ].join("\n"),
      );
      assert.equal("reserved_port" in registration("words"), false);
    }
  });
});

describe("asal aplikasi di app.json", () => {
  const NONE = { language: null, framework: null, repo: null };
  /** @param {string} name @param {Record<string, unknown>} fields */
  const addFields = (name, fields) =>
    fs.writeFileSync(appPaths(env.paths, name).registration, JSON.stringify({ ...registration(name), ...fields }));
  /** @param {string} name @param {Record<string, unknown>} manifest release aktif buatan */
  const activate = (name, manifest) => {
    const app = appPaths(env.paths, name);
    const release = `${app.releases}/r1`;
    fs.mkdirSync(release, { recursive: true });
    fs.writeFileSync(`${release}/deploy.json`, JSON.stringify({ name, ...manifest }));
    fs.symlinkSync(release, app.current);
  };

  it("app.json lama tanpa bidang baru tetap terbaca", async () => {
    await registerApp(ctx(), "satu", { port: 4501 });
    assert.deepEqual(readAppOrigin(env.paths, "satu"), NONE);
    assert.equal(registration("satu").reserved_port, 4501);
    assert.deepEqual(readAppOrigin(env.paths, "tidak-ada"), NONE);
  });

  it("app lama: bahasa dari manifest aktif", async () => {
    const service = { domains: [], port: 4500, package: ["x"] };
    const binary = { ...service, type: "binary", start: ["./x"] };
    for (const [name, manifest, language] of /** @type {[string, Record<string, unknown>, string][]} */ ([
      ["a-node", { ...service, type: "node", node: "24", start: ["node", "x"] }, "node"],
      ["a-php", { ...service, type: "php", php: "8.6", root: "x" }, "php"],
      ["a-python", { ...service, type: "python", python: "3.12", start: ["python", "x.py"] }, "python"],
      ["a-static", { type: "static", domains: ["a.example.com"], package: ["x"] }, "static"],
      ["a-go", { ...binary, go: "1.27" }, "go"],
      ["a-rust", { ...binary, rust: "1.90" }, "rust"],
      ["a-bun", { ...binary, bun: "1.5" }, "bun"],
      ["a-lain", binary, "other"],
    ])) {
      await registerApp(ctx(), name, {});
      activate(name, manifest);
      assert.deepEqual(readAppOrigin(env.paths, name), { ...NONE, language }, name);
    }
  });

  it("writeAppOrigin menyimpan bidang yang disebut saja; isi app.json lain tetap, juga sesudah ganti key", async () => {
    await registerApp(ctx(), "satu", { port: 4501 });
    const repo = { id: 123, fullName: "contoh/toko-web" };
    writeAppOrigin(env.paths, "satu", { language: "bun", repo });
    writeAppOrigin(env.paths, "satu", { framework: "elysia" });
    assert.deepEqual(readAppOrigin(env.paths, "satu"), { language: "bun", framework: "elysia", repo });
    await registerApp(ctx(), "satu", { rotateKey: true });
    assert.equal(registration("satu").reserved_port, 4501);
    assert.deepEqual(readAppOrigin(env.paths, "satu"), { language: "bun", framework: "elysia", repo });
    writeAppOrigin(env.paths, "satu", { repo: null });
    assert.deepEqual(readAppOrigin(env.paths, "satu"), { language: "bun", framework: "elysia", repo: null });
    assert.throws(() => writeAppOrigin(env.paths, "tidak-ada", { language: "go" }), /belum terdaftar/);
    assert.equal(fs.existsSync(appPaths(env.paths, "tidak-ada").dir), false);
  });

  it("writeAppOrigin menolak nilai yang tidak valid tanpa mengubah berkas", async () => {
    await registerApp(ctx(), "satu", {});
    writeAppOrigin(env.paths, "satu", { language: "go" });
    const before = fs.readFileSync(appPaths(env.paths, "satu").registration, "utf8");
    for (const patch of [{ language: "cobol" }, { framework: "rails" }, { repo: { id: 1 } }, { language: "bun", repo: { id: 0, fullName: "a/b" } }]) {
      assert.throws(() => writeAppOrigin(env.paths, "satu", /** @type {any} */ (patch)), /tidak valid/, JSON.stringify(patch));
    }
    assert.equal(fs.readFileSync(appPaths(env.paths, "satu").registration, "utf8"), before);
    writeAppOrigin(env.paths, "satu", { language: null });
    assert.equal(registration("satu").language, null);
  });

  it("nilai tidak dikenal di app.json dibaca null, tidak pernah galat", async () => {
    await registerApp(ctx(), "satu", {});
    addFields("satu", { language: "cobol", framework: "rails", repo: { id: "1", fullName: "a/b" } });
    assert.deepEqual(readAppOrigin(env.paths, "satu"), NONE);
    for (const repo of [{ id: 1 }, { id: -1, fullName: "a/b" }, { id: 1, fullName: "a b/c" }, { id: 1, fullName: "a" }, "a/b", []]) {
      addFields("satu", { repo });
      assert.equal(readAppOrigin(env.paths, "satu").repo, null, JSON.stringify(repo));
    }
    addFields("satu", { repo: { id: 7, fullName: "contoh/api", token: "x" } });
    assert.deepEqual(readAppOrigin(env.paths, "satu").repo, { id: 7, fullName: "contoh/api" });
    fs.writeFileSync(appPaths(env.paths, "satu").registration, "bukan json");
    assert.deepEqual(readAppOrigin(env.paths, "satu"), NONE);
  });
});
