// @ts-check
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { handleRequest, OPERATIONS } from "../lib/agent.js";
import { main } from "../lib/cli.js";
import { writeDnsConfig } from "../lib/dns.js";
import { readPanelState } from "../lib/panel.js";
import { deploy } from "../lib/deploy.js";
import { envValueProblem, formatEnvLine, missingEnv, setEnvValue, unsetEnvValue } from "../lib/envfile.js";
import { appPaths } from "../lib/registry.js";
import {
  installCloudflared,
  createTestEnv,
  fakeSystem,
  holdLock,
  installPanelBundle,
  makeArchive,
  NODE_FILES,
  nodeManifest,
  PYTHON_FILES,
  pythonManifest,
} from "./helpers.js";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

async function registerAndDeploy(name = "words") {
  await main(["register", name], { paths: env.paths, sys: fakeSystem().sys });
  fs.writeFileSync(appPaths(env.paths, name).env, "TOKEN=rahasia-sekali\n# komentar\nLAIN=1\n");
  const archive = makeArchive(env.root, nodeManifest(name, { required_env: ["TOKEN"] }), NODE_FILES);
  await deploy({
    paths: env.paths,
    sys: fakeSystem().sys,
    name,
    sha: "abcdef1234",
    archive,
    repository: "acme/contoh",
    stableMs: 0,
  });
}

/** @param {unknown} request @param {Parameters<typeof fakeSystem>[0]} [options] */
async function call(request, options) {
  const fake = fakeSystem(options);
  const response = await handleRequest(request, { paths: env.paths, sys: fake.sys, healthTimeoutMs: 5_000, stableMs: 0 });
  return { response, fake };
}

it("a request does not load the jobs: every one is a process of its own", () => {
  const loaded = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { registerHooks } from "node:module";
    registerHooks({ load: (url, context, next) => (console.log(url), next(url, context)) });
    await import(${JSON.stringify(new URL("../lib/agent.js", import.meta.url).href)});
  `], { encoding: "utf8" });
  assert.equal(loaded.status, 0, loaded.stderr);
  assert.match(loaded.stdout, /lib\/agent\.js/);
  assert.doesNotMatch(loaded.stdout, /lib\/(jobs|space-admin|github-setup)\.js/);
});

describe("agent: permintaan yang ditolak", () => {
  it("operasi di luar daftar, bukan objek, atau app tidak terdaftar", async () => {
    assert.deepEqual(OPERATIONS, [
      "list",
      "status",
      "logs",
      "restart",
      "rollback",
      "env-keys",
      "env-set",
      "env-unset",
      "panel-doors",
      "panel-domain",
      "panel-access",
      "panel-ip",
      "panel-tunnel",
    ]);
    assert.equal(OPERATIONS.length, 13);
    for (const request of [null, [], "list", { op: "exec", name: "words" }, { op: "register", name: "x" }, { op: "env-get" }]) {
      const { response } = await call(request);
      assert.equal(response.ok, false, JSON.stringify(request));
    }
    const { response } = await call({ op: "status", name: "hantu" });
    assert.deepEqual(response, { ok: false, error: "aplikasi tidak terdaftar" });
  });

  it("komentar kepala shiplite-agent@.service menyebut semua operasi agent", () => {
    const text = fs.readFileSync(new URL("../systemd/shiplite-agent@.service", import.meta.url), "utf8");
    const header = text.split("[Unit]")[0] ?? "";
    const listed = [...header.matchAll(/[a-z]+(?:-[a-z]+)*/g)].map((m) => m[0]);
    assert.deepEqual(OPERATIONS.filter((op) => !listed.includes(op)), []);
  });

  it("nama variabel dan nilai env divalidasi", async () => {
    await registerAndDeploy();
    for (const request of [
      { op: "env-set", name: "words", key: "1SALAH", value: "x" },
      { op: "env-set", name: "words", key: "A B", value: "x" },
      { op: "env-set", name: "words", key: "OK", value: "baris\nbaru" },
      { op: "env-set", name: "words", key: "OK", value: 5 },
      { op: "env-unset", name: "words", key: "../x" },
    ]) {
      const { response } = await call(request);
      assert.equal(response.ok, false, JSON.stringify(request));
    }
  });
});

describe("agent: baris log tidak bisa dipalsukan", () => {
  const FORGED = "x\n[agent] restart words oleh admin";
  const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

  it("field yang tidak dipakai operasinya tidak dicatat, di kedua socket", async () => {
    await registerAndDeploy();
    installPanelBundle(env.paths);
    const deployed = { paths: env.paths, sys: fakeSystem().sys, env: {}, detectIp: async () => "203.0.113.10" };
    assert.equal(await main(["panel-deploy", "--ip", "203.0.113.10"], deployed), 0);
    for (const admin of [false, true]) {
      /** @type {[Record<string, unknown>, string][]} */
      const cases = [
        [{ op: "restart", name: "words", key: FORGED }, "[agent] restart words oleh budi"],
        [{ op: "panel-domain", domain: null, name: FORGED, key: FORGED }, "[agent] panel-domain oleh budi"],
        [{ op: "panel-ip", open: true, name: FORGED, key: FORGED }, "[agent] panel-ip open=true oleh budi"],
        [{ op: "panel-access", off: true, name: FORGED, key: FORGED }, "[agent] panel-access oleh budi"],
        [{ op: "env-set", name: "words", key: "A", value: "1" }, "[agent] env-set words A oleh budi"],
      ];
      for (const [request, expected] of cases) {
        const fake = fakeSystem();
        const response = await handleRequest({ ...request, actor: "budi" }, { paths: env.paths, sys: fake.sys, stableMs: 0, admin });
        assert.equal(response.ok, true, JSON.stringify([request, response]));
        assert.equal(fake.logs.filter((line) => line.startsWith("[agent]")).at(-1), expected);
        assert.ok(!fake.logs.join("").includes("admin"), fake.logs.join("|"));
      }
    }
  });

  it("baris kesalahan: karakter kontrol, pemisah baris Unicode, dan bidi ditulis sebagai kode; panjangnya dibatasi", async () => {
    await registerAndDeploy();
    const nasty = `${FORGED}\r\u001b[2J\u0085\u2028\u2029\u202e\u2066\u200f`;
    const runHook = (/** @type {string} */ cmd) => {
      if (cmd === "systemctl") throw new Error(nasty + "z".repeat(50_000));
      return undefined;
    };
    for (const request of [
      { op: "restart", name: "words" },
      { op: "env-set", name: "words", key: "A", value: "1", restart: true },
    ]) {
      const { fake } = await call(request, { runHook });
      const lines = fake.logs.filter((line) => line.startsWith("[agent] error"));
      assert.ok(lines.length > 0, fake.logs.join("|").slice(0, 300));
      for (const line of lines) {
        assert.doesNotMatch(line, UNSAFE);
        assert.ok(line.includes("\\u{a}[agent] restart words oleh admin\\u{d}\\u{1b}[2J\\u{85}\\u{2028}\\u{2029}\\u{202e}\\u{2066}\\u{200f}"), line.slice(0, 300));
        assert.ok(line.length < 4200, String(line.length));
      }
    }
  });
});

describe("agent: state.json yang rusak", () => {
  it("satu app dengan state.json rusak tidak menggagalkan list, status, atau app lain", async () => {
    await registerAndDeploy();
    await main(["register", "rusak"], { paths: env.paths, sys: fakeSystem().sys });
    const { state } = appPaths(env.paths, "rusak");
    const ref = { release: "r1", sha: "abcdef1", at: "2026-11-24T09:00:00.000Z" };
    /** @type {[unknown, unknown, unknown[]][]} isi, current, history */
    const cases = [
      [null, null, []],
      [5, null, []],
      [[], null, []],
      [{ current: "r1", previous: 5, history: "x" }, null, []],
      [{ current: { release: 1, sha: "a", at: "b" }, previous: [], history: { 0: ref, length: 1 } }, null, []],
      [{ current: ref, history: [null, 5, "x", [], { ...ref }, { ...ref, result: "aneh" }, { ...ref, sha: null, result: "ok" }, { ...ref, result: "ok" }] }, ref, [{ ...ref, result: "ok" }]],
      [{ current: { ...ref, title: 5, repository: null }, history: [{ ...ref, result: "failed", error: { a: 1 } }] }, ref, [{ ...ref, result: "failed" }]],
    ];
    for (const [content, current, history] of cases) {
      fs.writeFileSync(state, JSON.stringify(content));
      const label = JSON.stringify(content);
      const { response } = await call({ op: "list" });
      assert.equal(response.ok, true, label);
      const [broken, words] = /** @type {any[]} */ (response.data);
      assert.deepEqual([broken.name, broken.current, broken.previous, broken.lastDeploy], ["rusak", current, null, history.at(-1) ?? null], label);
      assert.equal(words.current.sha, "abcdef1234");
      const status = await call({ op: "status", name: "rusak" });
      assert.deepEqual(/** @type {any} */ (status.response.data).history, history, label);
    }
  });
});

describe("agent: operasi", () => {
  it("list dan status: info app + properti systemd + repo commit, tanpa isi env", async () => {
    await registerAndDeploy();
    const { response } = await call({ op: "list" });
    assert.equal(response.ok, true);
    const [app] = /** @type {any[]} */ (response.data);
    assert.equal(app.name, "words");
    assert.equal(app.port, 4300);
    assert.equal(app.current.sha, "abcdef1234");
    assert.equal(app.current.repository, "acme/contoh");
    assert.equal(app.lastDeploy.result, "ok");
    assert.equal(app.lastDeploy.sha, "abcdef1234");
    assert.equal(app.unit.active, "active");
    assert.equal(app.unit.memoryBytes, 52428800);
    assert.doesNotMatch(JSON.stringify(response), /rahasia/);

    const status = await call({ op: "status", name: "words" });
    assert.equal(/** @type {any} */ (status.response.data).history.at(-1).result, "ok");
  });

  it("list dan status membawa judul commit di current, lastDeploy, dan history", async () => {
    await main(["register", "words"], { paths: env.paths, sys: fakeSystem().sys });
    const archive = makeArchive(env.root, nodeManifest("words"), { ...NODE_FILES, ".shiplite-commit": "Tambah halaman bantuan\n" });
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "words", sha: "abcdef1234", archive, stableMs: 0 });
    const [app] = /** @type {any[]} */ ((await call({ op: "list" })).response.data);
    assert.equal(app.current.title, "Tambah halaman bantuan");
    assert.equal(app.lastDeploy.title, "Tambah halaman bantuan");
    const status = /** @type {any} */ ((await call({ op: "status", name: "words" })).response.data);
    assert.equal(status.history.at(-1).title, "Tambah halaman bantuan");
  });

  it("app python tampil seperti app node: port, health, batas RAM, properti systemd", async () => {
    await main(["register", "tools"], { paths: env.paths, sys: fakeSystem().sys });
    const archive = makeArchive(env.root, pythonManifest("tools", { memory: "350M" }), PYTHON_FILES);
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "tools", sha: "abcdef1234", archive, stableMs: 0 });
    const { response } = await call({ op: "list" });
    const [app] = /** @type {any[]} */ (response.data);
    assert.equal(app.type, "python");
    assert.equal(app.port, 4700);
    assert.equal(app.health, "/api/health");
    assert.equal(app.memoryLimit, "350M");
    assert.equal(app.unit.active, "active");
  });

  it("env-keys: nama variabel + yang wajib belum diisi, tanpa nilai", async () => {
    await registerAndDeploy();
    const { response } = await call({ op: "env-keys", name: "words" });
    assert.deepEqual(response, { ok: true, data: { keys: ["TOKEN", "LAIN"], required: ["TOKEN"], missing: [], locked: {} } });
  });

  it("env-set mengganti/menambah, env-unset menghapus; file tetap 600; dicatat tanpa nilai", async () => {
    await registerAndDeploy();
    const file = appPaths(env.paths, "words").env;
    const set = await call({ op: "env-set", name: "words", key: "TOKEN", value: "baru dengan spasi", actor: "admin" });
    assert.equal(set.response.ok, true);
    await call({ op: "env-set", name: "words", key: "BARU", value: "x" });
    await call({ op: "env-unset", name: "words", key: "LAIN" });
    assert.equal(fs.readFileSync(file, "utf8"), 'TOKEN="baru dengan spasi"\n# komentar\nBARU=x\n');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.match(set.fake.logs.join("\n"), /\[agent\] env-set words TOKEN oleh admin/);
    assert.doesNotMatch(set.fake.logs.join("\n"), /spasi/);
  });

  describe("env-set/env-unset dengan restart: true (dipakai panel)", () => {
    const ORIGINAL = "TOKEN=rahasia-sekali\n# komentar\nLAIN=1\n";
    // App palsu yang hanya sehat kalau .env berisi token yang benar.
    const healthyWithToken = () => ({
      health: () => (fs.readFileSync(appPaths(env.paths, "words").env, "utf8").includes("rahasia-sekali") ? 200 : 0),
    });
    const restarts = (/** @type {string[]} */ calls) => calls.filter((c) => c === "systemctl restart app@words.service").length;

    it("restart sehat → nilai baru tetap, hasil restart dikembalikan", async () => {
      await registerAndDeploy();
      const { response, fake } = await call({ op: "env-set", name: "words", key: "BARU", value: "x", restart: true }, healthyWithToken());
      assert.deepEqual(response, { ok: true, data: { key: "BARU", restart: { ok: true } } });
      assert.equal(fs.readFileSync(appPaths(env.paths, "words").env, "utf8"), `${ORIGINAL}BARU=x\n`);
      assert.equal(restarts(fake.calls), 1);
    });

    it("restart gagal → isi .env lama dikembalikan persis, app di-restart lagi dan sehat", async () => {
      await registerAndDeploy();
      const { response, fake } = await call(
        { op: "env-set", name: "words", key: "TOKEN", value: "salah-ketik", restart: true, actor: "admin" },
        healthyWithToken(),
      );
      assert.equal(response.ok, true);
      const result = /** @type {any} */ (response.data).restart;
      assert.equal(result.ok, false);
      assert.equal(result.reverted, true);
      assert.match(result.error, /tidak menjawab/);
      assert.match(result.error, /nilai lama dikembalikan, words sehat lagi/i);
      assert.equal(fs.readFileSync(appPaths(env.paths, "words").env, "utf8"), ORIGINAL);
      assert.equal(fs.statSync(appPaths(env.paths, "words").env).mode & 0o777, 0o600);
      assert.equal(restarts(fake.calls), 2);
      assert.match(fake.logs.join("\n"), /env-set words TOKEN.*dikembalikan/);
      assert.doesNotMatch(fake.logs.join("\n"), /salah-ketik|rahasia-sekali/);
    });

    it("env-unset yang membuat app gagal → variabel dikembalikan", async () => {
      await registerAndDeploy();
      const { response } = await call({ op: "env-unset", name: "words", key: "TOKEN", restart: true }, healthyWithToken());
      assert.equal(/** @type {any} */ (response.data).restart.reverted, true);
      assert.equal(fs.readFileSync(appPaths(env.paths, "words").env, "utf8"), ORIGINAL);
    });

    it("tetap tidak sehat dengan nilai lama → nilai lama tetap dipasang, pesan menyebut app masih bermasalah", async () => {
      await registerAndDeploy();
      const { response } = await call({ op: "env-set", name: "words", key: "LAIN", value: "2", restart: true }, { health: () => 0 });
      const result = /** @type {any} */ (response.data).restart;
      assert.equal(result.reverted, true);
      assert.match(result.error, /tetap tidak sehat/);
      assert.equal(fs.readFileSync(appPaths(env.paths, "words").env, "utf8"), ORIGINAL);
    });

    it("app belum pernah di-deploy → nilai disimpan tanpa restart (tidak dikembalikan)", async () => {
      await main(["register", "words"], { paths: env.paths, sys: fakeSystem().sys });
      const { response, fake } = await call({ op: "env-set", name: "words", key: "TOKEN", value: "x", restart: true });
      assert.deepEqual(response, { ok: true, data: { key: "TOKEN", restart: { ok: true, skipped: true } } });
      assert.match(fs.readFileSync(appPaths(env.paths, "words").env, "utf8"), /^TOKEN=x$/m);
      assert.equal(restarts(fake.calls), 0);
      const unset = await call({ op: "env-unset", name: "words", key: "TOKEN", restart: true });
      assert.deepEqual(unset.response, { ok: true, data: { key: "TOKEN", restart: { ok: true, skipped: true } } });
    });
  });

  it("env-set saat app sedang di-deploy: error 'app sedang di-deploy', isi .env tidak berubah, tidak ada systemctl restart", async () => {
    await registerAndDeploy();
    const app = appPaths(env.paths, "words");
    const before = fs.readFileSync(app.env, "utf8");
    const free = holdLock(app.lock, "deploy");
    for (const request of [
      { op: "env-set", name: "words", key: "TOKEN", value: "nilai-baru", restart: true },
      { op: "env-set", name: "words", key: "TOKEN", value: "nilai-baru" },
      { op: "env-unset", name: "words", key: "TOKEN", restart: true },
      { op: "restart", name: "words" },
    ]) {
      const { response, fake } = await call(request);
      assert.deepEqual(response, { ok: false, error: "aplikasi sedang di-deploy; coba lagi nanti" }, JSON.stringify(request));
      assert.equal(fs.readFileSync(app.env, "utf8"), before);
      assert.ok(!fake.calls.some((c) => c.startsWith("systemctl")), fake.calls.join("\n"));
    }
    free();
    assert.equal((await call({ op: "env-set", name: "words", key: "TOKEN", value: "nilai-baru", restart: true })).response.ok, true);
    assert.equal(fs.existsSync(app.lock), false);
  });

  it("env-set yang menunggu kunci memakai isi .env terbaru, dan satu kunci dipegang sampai restart selesai", async () => {
    await registerAndDeploy();
    const app = appPaths(env.paths, "words");
    const free = holdLock(app.lock, "env");
    /** @type {string[]} */
    const kinds = [];
    const fake = fakeSystem({
      runHook: (cmd, args) => {
        if (cmd === "systemctl" && args[0] === "restart") kinds.push(JSON.parse(fs.readFileSync(app.lock, "utf8")).kind);
        return undefined;
      },
    });
    let first = true;
    fake.sys.sleep = async () => {
      if (first) {
        fs.appendFileSync(app.env, "DARI_LAIN=1\n");
        free();
      }
      first = false;
    };
    const response = await handleRequest(
      { op: "env-set", name: "words", key: "BARU", value: "x", restart: true },
      { paths: env.paths, sys: fake.sys, healthTimeoutMs: 5_000, stableMs: 0 },
    );
    assert.deepEqual(response, { ok: true, data: { key: "BARU", restart: { ok: true } } });
    assert.match(fs.readFileSync(app.env, "utf8"), /^DARI_LAIN=1\nBARU=x$/m);
    assert.deepEqual(kinds, ["env"]);
  });

  it("restart dan rollback memakai alur deploy yang sama (health check)", async () => {
    await registerAndDeploy();
    const restart = await call({ op: "restart", name: "words" });
    assert.equal(restart.response.ok, true);
    assert.ok(restart.fake.calls.includes("systemctl restart app@words.service"));
    const failing = await call({ op: "restart", name: "words" }, { health: () => 0 });
    assert.equal(failing.response.ok, false);
    const rollback = await call({ op: "rollback", name: "words" });
    assert.deepEqual(rollback.response, { ok: false, error: "tidak ada release sebelumnya untuk rollback" });
  });

  it("logs: entri journald (JSON) → waktu, prioritas, pesan", async () => {
    await registerAndDeploy();
    const fake = fakeSystem();
    const original = fake.sys.run;
    /** @type {string[]} */
    const journal = [];
    fake.sys.run = (cmd, args, opts) =>
      cmd === "journalctl" && journal.push(args.join(" "))
        ? {
            status: 0,
            stderr: "",
            stdout: `${JSON.stringify({ __REALTIME_TIMESTAMP: "1795600000000000", PRIORITY: "3", MESSAGE: "gagal konek" })}\nbukan json\n`,
          }
        : original(cmd, args, opts);
    const response = await handleRequest({ op: "logs", name: "words", lines: 5000 }, { paths: env.paths, sys: fake.sys });
    assert.deepEqual(response, {
      ok: true,
      data: [{ time: new Date(1795600000000).toISOString(), priority: 3, message: "gagal konek" }],
    });
    assert.ok(journal[0]?.startsWith("-u app@words.service -n 1000 "));
  });
});

describe("env file", () => {
  it("formatEnvLine: nilai biasa tanpa kutip, nilai khusus dengan kutip dan escape", () => {
    assert.equal(formatEnvLine("A", "https://x.y/z"), "A=https://x.y/z");
    assert.equal(formatEnvLine("A", "https://x.y/z?q=1"), 'A="https://x.y/z?q=1"');
    assert.equal(formatEnvLine("A", "abc-123"), "A=abc-123");
    assert.equal(formatEnvLine("A", 'a "b" \\c'), 'A="a \\"b\\" \\\\c"');
  });

  it("setEnvValue mempertahankan baris lain; nilai dobel digabung jadi satu", () => {
    assert.equal(setEnvValue("A=1\nB=2\nA=3\n", "A", "9"), "A=9\nB=2\n");
    assert.equal(setEnvValue("", "A", "1"), "A=1\n");
    assert.equal(unsetEnvValue("A=1\n\nB=2\n", "A"), "\nB=2\n");
    assert.equal(unsetEnvValue("A=1\n", "A"), "");
  });

  it("nilai kosong atau kutip kosong = belum diisi; validasi tanpa membocorkan nilai", () => {
    assert.deepEqual(missingEnv('A=""\nB=\'\'\nC=x\n', ["A", "B", "C"]), ["A", "B"]);
    assert.equal(envValueProblem("A", "x".repeat(9000))?.includes("x".repeat(20)), false);
  });
});

describe("CLI: env-set, env-unset, agent-access", () => {
  it("env-set membaca nilai dari stdin (tidak tampil), env-unset menghapus", async () => {
    await registerAndDeploy();
    const fake = fakeSystem();
    const ctx = { paths: env.paths, sys: fake.sys, readSecret: async () => "nilai-rahasia" };
    assert.equal(await main(["env-set", "words", "API_KEY"], ctx), 0);
    assert.match(fs.readFileSync(appPaths(env.paths, "words").env, "utf8"), /^API_KEY=nilai-rahasia$/m);
    assert.doesNotMatch(fake.logs.join("\n"), /nilai-rahasia/);
    assert.equal(await main(["env-unset", "words", "API_KEY"], ctx), 0);
    assert.doesNotMatch(fs.readFileSync(appPaths(env.paths, "words").env, "utf8"), /API_KEY/);
    assert.equal(await main(["env-set", "words", "BAD KEY"], ctx), 1);
  });

  it("agent-access menambahkan user app ke grup platform-agent", async () => {
    await registerAndDeploy();
    const fake = fakeSystem();
    assert.equal(await main(["agent-access", "words"], { paths: env.paths, sys: fake.sys }), 0);
    assert.deepEqual(fake.calls.filter((c) => c.startsWith("usermod")), ["usermod -aG platform-agent app-words"], "grup socket admin tidak pernah diberikan");
    assert.equal(await main(["agent-access", "hantu"], { paths: env.paths, sys: fakeSystem().sys }), 1);
  });
});

describe("agent: pintu masuk panel", () => {
  const IP = "203.0.113.10";
  const AUD = "aud-uji-0123456789abcdef";

  /** @param {string[]} args */
  async function deployPanel(args = ["--ip", IP]) {
    installPanelBundle(env.paths);
    const fake = fakeSystem();
    const code = await main(["panel-deploy", ...args], { paths: env.paths, sys: fake.sys, env: {}, detectIp: async () => IP });
    assert.equal(code, 0, fake.logs.join("\n"));
  }

  it("agent panel-doors memuat dnsAuto", async () => {
    assert.deepEqual((await call({ op: "panel-doors" })).response, {
      ok: true,
      data: { ip: null, ipOpen: false, domain: null, access: null, tunnel: false, dnsAuto: false },
    });
    await deployPanel();
    assert.deepEqual((await call({ op: "panel-doors" })).response, {
      ok: true,
      data: { ip: IP, ipOpen: true, domain: null, access: null, tunnel: false, dnsAuto: false },
    });
    writeDnsConfig(env.paths, { apiToken: "cf-token", originIp: IP });
    const { response } = await call({ op: "panel-doors" });
    assert.equal(response.ok && response.data.dnsAuto, true);
  });

  it("list: panel memakai domain dari panel.json (manifest aktif panel tanpa domain)", async () => {
    await deployPanel(["--ip", IP, "--domain", "panel.example.com"]);
    const panelOf = async () => /** @type {any[]} */ ((await call({ op: "list" })).response.data).find((a) => a.name === "panel");
    assert.deepEqual((await panelOf()).domains, ["panel.example.com"]);
    await call({ op: "panel-domain", domain: null });
    assert.deepEqual((await panelOf()).domains, []);
  });

  it("panel-domain: pasang, lepas, input salah", async () => {
    await deployPanel();
    const set = await call({ op: "panel-domain", domain: "Panel.Example.com", actor: "budi" });
    assert.deepEqual(set.response, { ok: true, data: { ip: IP, ipOpen: true, domain: "panel.example.com", access: null, tunnel: false, dnsAuto: false } });
    assert.ok(set.fake.logs.some((line) => line.includes("[agent] panel-domain") && line.includes("oleh budi")), set.fake.logs.join("\n"));
    const gone = await call({ op: "panel-domain", domain: null });
    assert.deepEqual(gone.response, { ok: true, data: { ip: IP, ipOpen: true, domain: null, access: null, tunnel: false, dnsAuto: false } });
    for (const domain of [undefined, 5, true, "bukan domain"]) {
      const { response } = await call({ op: "panel-domain", domain });
      assert.equal(response.ok, false, String(domain));
    }
    assert.deepEqual((await call({ op: "panel-domain" })).response, { ok: false, error: "domain harus berupa teks atau null" });
  });

  it("agent panel-domain saat Access aktif ditolak; panel-access tanpa aud ditolak", async () => {
    await deployPanel(["--ip", IP, "--domain", "panel.example.com"]);
    for (const bad of [{}, { teamDomain: "tim" }, { aud: AUD }, { teamDomain: "tim", aud: "pendek" }, { teamDomain: 1, aud: AUD }, { off: false }, { off: "true" }]) {
      const { response } = await call({ op: "panel-access", ...bad });
      assert.equal(response.ok, false, JSON.stringify(bad));
    }
    assert.deepEqual((await call({ op: "panel-access", teamDomain: "tim" })).response, {
      ok: false,
      error: "aud wajib diisi (8–128 karakter: huruf, angka, - atau _)",
    });
    assert.equal(readPanelState(env.paths)?.access, null);

    const on = await call({ op: "panel-access", teamDomain: "tim", aud: AUD });
    assert.deepEqual(on.response, {
      ok: true,
      data: { ip: IP, ipOpen: false, domain: "panel.example.com", access: { teamDomain: "tim.cloudflareaccess.com", aud: AUD }, tunnel: false, dnsAuto: false },
    });
    const moved = await call({ op: "panel-domain", domain: "baru.example.com" });
    assert.equal(moved.response.ok, false);
    assert.match(String(!moved.response.ok && moved.response.error), /Access/);

    const off = await call({ op: "panel-access", off: true });
    assert.deepEqual(off.response, { ok: true, data: { ip: IP, ipOpen: false, domain: "panel.example.com", access: null, tunnel: false, dnsAuto: false } });
  });

  it("agent panel-ip open saat Access aktif ditolak; tutup tanpa domain ditolak", async () => {
    await deployPanel();
    const noDomain = await call({ op: "panel-ip", open: false });
    assert.deepEqual(noDomain.response, {
      ok: false,
      error: "akses melalui alamat IP tidak dapat dinonaktifkan dari panel selama belum ada domain panel (panel akan terkunci)",
    });
    for (const open of [undefined, "ya", 1, null]) assert.equal((await call({ op: "panel-ip", open })).response.ok, false, String(open));
    assert.deepEqual((await call({ op: "panel-ip", open: true })).response, {
      ok: true,
      data: { ip: IP, ipOpen: true, domain: null, access: null, tunnel: false, dnsAuto: false },
    });

    await call({ op: "panel-domain", domain: "panel.example.com" });
    const closed = await call({ op: "panel-ip", open: false, actor: "budi" });
    assert.deepEqual(closed.response, { ok: true, data: { ip: IP, ipOpen: false, domain: "panel.example.com", access: null, tunnel: false, dnsAuto: false } });
    assert.ok(closed.fake.logs.some((line) => line.startsWith("[agent] panel-ip open=false oleh ")), closed.fake.logs.join("\n"));

    await call({ op: "panel-access", teamDomain: "tim", aud: AUD });
    const open = await call({ op: "panel-ip", open: true });
    assert.deepEqual(open.response, {
      ok: false,
      error: "Access aktif: akses melalui alamat IP hanya dapat diaktifkan dari terminal (sudo shiplite panel-ip on)",
    });
  });

  it("agent panel-tunnel: open wajib boolean; tidak menunggu tunnel; perubahan dicatat", async () => {
    await deployPanel();
    installCloudflared(env.paths);
    for (const open of [undefined, "ya", 1, null]) {
      assert.deepEqual((await call({ op: "panel-tunnel", open })).response, { ok: false, error: "open harus true atau false" }, String(open));
    }
    const fake = fakeSystem();
    /** @type {number[]} */
    const sleeps = [];
    fake.sys.sleep = async (ms) => {
      sleeps.push(ms);
    };
    const response = await handleRequest({ op: "panel-tunnel", open: true, actor: "budi" }, { paths: env.paths, sys: fake.sys });
    assert.deepEqual(response, { ok: true, data: { ip: IP, ipOpen: true, domain: null, access: null, tunnel: true, dnsAuto: false } });
    assert.deepEqual(sleeps, []);
    assert.ok(fake.logs.includes("[agent] panel-tunnel open=true oleh budi"), fake.logs.join("\n"));
    const closed = await call({ op: "panel-tunnel", open: false });
    assert.deepEqual(closed.response, { ok: true, data: { ip: IP, ipOpen: true, domain: null, access: null, tunnel: false, dnsAuto: false } });
  });

  it("agent panel-tunnel memakai aturan panel: Access aktif menolak buka, pintu terakhir tidak bisa ditutup", async () => {
    await deployPanel(["--ip", IP, "--domain", "panel.example.com"]);
    installCloudflared(env.paths);
    await call({ op: "panel-access", teamDomain: "tim", aud: AUD });
    assert.deepEqual((await call({ op: "panel-tunnel", open: true })).response, {
      ok: false,
      error: "Access aktif: akses melalui tunnel hanya dapat diaktifkan dari terminal (sudo shiplite panel-tunnel on)",
    });
    await call({ op: "panel-access", off: true });
    await call({ op: "panel-tunnel", open: true });
    await call({ op: "panel-domain", domain: null });
    assert.deepEqual((await call({ op: "panel-tunnel", open: false })).response, {
      ok: false,
      error: "akses melalui tunnel tidak dapat dinonaktifkan dari panel selama belum ada jalur akses lain",
    });
  });

  it("panel belum dipasang: panel-domain/-access/-ip ditolak dengan petunjuk", async () => {
    for (const request of [{ op: "panel-domain", domain: null }, { op: "panel-access", off: true }, { op: "panel-ip", open: true }, { op: "panel-tunnel", open: true }]) {
      assert.deepEqual((await call(request)).response, { ok: false, error: "panel belum dipasang: sudo shiplite panel-deploy" });
    }
  });
});
