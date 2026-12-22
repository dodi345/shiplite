// @ts-check
// Socket admin agent: operasi yang hanya boleh dipakai panel (lib/agent-admin.js), batas env panel, dan bin/shiplite-agent.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { handleRequest, OPERATIONS } from "../lib/agent.js";
import { ADMIN_OPERATIONS } from "../lib/agent-admin.js";
import { generateBackupKeys, HEADER_LENGTH } from "../lib/backup-crypto.js";
import { objectKey, writeBackupConfig } from "../lib/backup.js";
import { CloudflareError } from "../lib/cloudflare.js";
import { writeDnsConfig } from "../lib/dns.js";
import { PANEL_ENV_KEYS } from "../lib/envfile.js";
import { appPaths, createAppAccount } from "../lib/registry.js";
import { DEFAULT_RETENTION } from "../lib/retention.js";
import { S3Error } from "../lib/s3.js";
import { createTestEnv, fakeCloudflare, fakeSystem, holdLock, nodeManifest } from "./helpers.js";

const IP = "203.0.113.10";
const TOKEN = "cf-token-rahasia-123";
const SECRET = "rahasiaR2/rahasiaR2+rahasiaR2xx=";
const STORAGE = { endpoint: "https://s3.example.com", bucket: "example-backup", accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: SECRET };
const FILE_KEY = crypto.createHash("sha256").update("kunci berkas uji").digest();
const BACKUP_KEY = "apps/words/2026-12-21T20-00-03Z.tar.gz.spb";
const UNKNOWN = { ok: false, error: "operasi tidak dikenal" };

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

/** Tidak ada tes di sini yang boleh menyentuh internet. */
const offline = /** @type {typeof fetch} */ (async () => {
  throw new Error("tanpa jaringan");
});

/**
 * @param {unknown} request
 * @param {Parameters<typeof fakeSystem>[0]} [options]
 * @param {Partial<import("../lib/agent.js").AgentContext>} [extra]
 */
async function call(request, options, extra = {}) {
  const fake = fakeSystem(options);
  const ctx = { paths: env.paths, sys: fake.sys, healthTimeoutMs: 5_000, stableMs: 0, admin: true, fetch: offline, detectIp: async () => IP, ...extra };
  const response = /** @type {{ ok: boolean, data?: any, error?: string }} */ (await handleRequest(request, ctx));
  return { response, fake, log: fake.logs.join("\n") };
}
const old = (/** @type {unknown} */ request) => call(request, undefined, { admin: false });

/** App terdaftar; manifest null = belum pernah di-deploy. @param {string} name @param {Record<string, unknown> | null} [manifest] */
function addApp(name, manifest = nodeManifest(name)) {
  createAppAccount({ paths: env.paths, sys: fakeSystem().sys }, name);
  const app = appPaths(env.paths, name);
  if (manifest === null) return app;
  fs.mkdirSync(path.join(app.releases, "r1"));
  fs.writeFileSync(path.join(app.releases, "r1", "deploy.json"), JSON.stringify(manifest));
  fs.symlinkSync(path.join("releases", "r1"), app.current);
  const current = { release: "r1", sha: "abcdef1234", at: "2026-11-24T09:00:00.000Z" };
  fs.writeFileSync(app.state, JSON.stringify({ name, current, previous: null, history: [] }));
  return app;
}

const restarts = (/** @type {string[]} */ calls, unit = "app@words.service") => calls.filter((c) => c === `systemctl restart ${unit}`).length;
const read = (/** @type {string} */ file) => fs.readFileSync(file, "utf8");

/** Penyimpanan palsu di memori. */
function fakeS3() {
  /** @type {Map<string, Buffer>} */
  const objects = new Map();
  const client = /** @type {import("../lib/s3.js").S3Client} */ (/** @type {unknown} */ ({
    putObject: async (/** @type {string} */ key, /** @type {Buffer} */ data) => void objects.set(key, Buffer.from(data)),
    getObject: async (/** @type {string} */ key) => objects.get(key),
    getRange: async (/** @type {string} */ key, /** @type {number} */ start, /** @type {number} */ end) => objects.get(key)?.subarray(start, end + 1),
    deleteObject: async (/** @type {string} */ key) => void objects.delete(key),
    listObjects: async (/** @type {string} */ prefix) =>
      [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.length, lastModified: "" })),
  }));
  return { objects, client };
}

const configureBackup = () =>
  writeBackupConfig(env.paths, { ...STORAGE, region: "auto", publicKey: generateBackupKeys().publicKey, includeEnv: true, retention: DEFAULT_RETENTION });

/** Pekerjaan selesai yang ditulis langsung ke disk. @param {string} id @param {Record<string, unknown>} [over] */
function writeJob(id, over = {}) {
  const dir = path.join(env.paths.jobs, id);
  fs.mkdirSync(dir, { recursive: true });
  const at = "2026-11-24T09:00:00.000Z";
  fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify({ id, type: "app-exec", target: "words", actor: "budi", startedAt: at, finishedAt: at, status: "ok", error: null, args: { command: "ls" }, ...over }));
  fs.writeFileSync(path.join(dir, "log.0"), "keluaran\n");
  return dir;
}

describe("batas kedua socket", () => {
  it("socket lama menolak setiap operasi admin dengan 'operasi tidak dikenal'", async () => {
    addApp("words");
    assert.equal(ADMIN_OPERATIONS.length, 18);
    assert.deepEqual(ADMIN_OPERATIONS.filter((op) => OPERATIONS.includes(op)), []);
    for (const op of ADMIN_OPERATIONS) {
      const request = { op, name: "words", values: { A: "1" }, type: "app-exec", args: { command: "ls" }, token: TOKEN };
      const { response, fake } = await old(request);
      assert.deepEqual(response, UNKNOWN, op);
      assert.deepEqual(fake.calls, [], op);
    }
    // `admin` di dalam permintaan tidak berarti apa-apa.
    assert.deepEqual((await old({ op: "version", admin: true })).response, UNKNOWN);
    assert.deepEqual((await call({ op: "version" }, undefined, { admin: /** @type {any} */ ("ya") })).response, UNKNOWN);
  });

  it("nama operasi bawaan objek dan operasi tak dikenal ditolak di socket admin", async () => {
    for (const op of ["constructor", "__proto__", "toString", "exec", "register", "agent-access", "", null, 5]) {
      assert.deepEqual((await call({ op })).response, UNKNOWN, String(op));
    }
  });

  it("socket admin melayani operasi lama juga", async () => {
    addApp("words");
    for (const op of ["list", "status", "env-keys", "restart"]) assert.equal((await call({ op, name: "words" })).response.ok, true, op);
  });

  it("socket lama menolak env-set dan env-unset untuk panel", async () => {
    const app = addApp("panel");
    fs.writeFileSync(app.env, "TELEGRAM_CHAT_ID=1\n");
    for (const request of [
      { op: "env-set", name: "panel", key: "TELEGRAM_CHAT_ID", value: "2", restart: true },
      { op: "env-set", name: "panel", key: "NODE_OPTIONS", value: "x" },
      { op: "env-unset", name: "panel", key: "TELEGRAM_CHAT_ID" },
    ]) {
      const { response, fake } = await old(request);
      assert.equal(response.ok, false);
      assert.match(String(response.error), /"panel"/);
      assert.deepEqual(fake.calls, []);
    }
    assert.equal(read(app.env), "TELEGRAM_CHAT_ID=1\n");
    // Yang hanya membaca, dan app lain, tetap seperti dulu.
    assert.equal((await old({ op: "env-keys", name: "panel" })).response.ok, true);
    addApp("words", nodeManifest("words", { port: 4301 }));
    assert.equal((await old({ op: "env-set", name: "words", key: "A", value: "1" })).response.ok, true);
  });

  it("socket admin: env panel hanya enam nama PANEL_ENV_KEYS; NODE_OPTIONS dan PANEL_DOORS_FILE ditolak; satu nama terlarang menggagalkan semuanya", async () => {
    assert.deepEqual([...PANEL_ENV_KEYS].sort(), [
      "ALERT_TIMEZONE",
      "DAILY_SUMMARY_TIME",
      "DISCORD_WEBHOOK_URL",
      "HEALTHCHECKS_PING_URL",
      "TELEGRAM_BOT_TOKEN",
      "TELEGRAM_CHAT_ID",
    ]);
    const app = addApp("panel");
    const before = "PANEL_DOORS_FILE=/x/doors.json\nTELEGRAM_CHAT_ID=1\n";
    fs.writeFileSync(app.env, before);
    for (const key of ["NODE_OPTIONS", "PANEL_DOORS_FILE", "AGENT_SOCKET", "telegram_chat_id"]) {
      for (const request of [
        { op: "env-set", name: "panel", key, value: "x", restart: true },
        { op: "env-unset", name: "panel", key, restart: true },
        { op: "env-set-many", name: "panel", values: { TELEGRAM_CHAT_ID: "2", [key]: "x" } },
      ]) {
        const { response, fake } = await call(request);
        assert.equal(response.ok, false, JSON.stringify(request));
        assert.ok(response.error?.includes(key), response.error);
        assert.deepEqual(fake.calls, []);
        assert.equal(read(app.env), before);
      }
    }
    const { response, fake } = await call({ op: "env-set-many", name: "panel", values: { TELEGRAM_CHAT_ID: "", TELEGRAM_BOT_TOKEN: "123:abc", ALERT_TIMEZONE: "" } });
    assert.deepEqual(response, { ok: true, data: { saved: ["TELEGRAM_CHAT_ID", "TELEGRAM_BOT_TOKEN", "ALERT_TIMEZONE"], restart: { ok: true } } });
    assert.equal(read(app.env), "PANEL_DOORS_FILE=/x/doors.json\nTELEGRAM_BOT_TOKEN=123:abc\n", "teks kosong menghapus variabel panel");
    assert.equal(restarts(fake.calls, "app@panel.service"), 1);
    assert.equal((await call({ op: "env-set", name: "panel", key: "TELEGRAM_CHAT_ID", value: "3" })).response.ok, true);
    assert.equal((await call({ op: "env-unset", name: "panel", key: "TELEGRAM_CHAT_ID" })).response.ok, true);
  });

  it("lima operasi menolak app 'panel'", async () => {
    addApp("panel");
    configureBackup();
    const fileKey = FILE_KEY.toString("base64url");
    const key = BACKUP_KEY.replace("words", "panel");
    for (const request of [
      { op: "app-register", name: "panel" },
      { op: "app-rotate-key", name: "panel" },
      { op: "job-start", type: "app-remove", name: "panel", args: { purge: true } },
      { op: "job-start", type: "app-exec", name: "panel", args: { command: "ls" } },
      { op: "job-start", type: "backup-restore", name: "panel", args: { key, withEnv: false }, fileKey },
    ]) {
      const { response, fake } = await call(request);
      assert.deepEqual(response, { ok: false, error: 'aplikasi "panel" diurus oleh Shiplite dan tidak dapat diubah dari sini' }, JSON.stringify(request));
      assert.deepEqual(fake.calls, []);
    }
    assert.equal(fs.existsSync(env.paths.deployAuthorizedKeys), false);
    // Pemeriksaan cadangan hanya membaca, jadi tetap boleh.
    assert.equal((await call({ op: "job-start", type: "backup-verify", name: "panel", args: { key }, fileKey })).response.ok, true);
  });
});

describe("env-set-many", () => {
  const ORIGINAL = "TOKEN=rahasia-sekali\n# komentar\nLAIN=1\n";
  const set = (/** @type {unknown} */ values, /** @type {any} */ options = undefined) => call({ op: "env-set-many", name: "words", values, actor: "budi" }, options);

  it("satu tulis, satu restart; restart gagal → semua nilai lama kembali; belum di-deploy → restart.skipped true", async () => {
    const app = addApp("words");
    fs.writeFileSync(app.env, ORIGINAL);
    const good = await set({ LAIN: "2", BARU: "a b", KOSONG: "" });
    assert.deepEqual(good.response, { ok: true, data: { saved: ["LAIN", "BARU", "KOSONG"], restart: { ok: true } } });
    const saved = 'TOKEN=rahasia-sekali\n# komentar\nLAIN=2\nBARU="a b"\nKOSONG=\n';
    assert.equal(read(app.env), saved);
    assert.equal(fs.statSync(app.env).mode & 0o777, 0o600);
    assert.equal(restarts(good.fake.calls), 1);

    const health = () => (read(app.env).includes("rahasia-sekali") ? 200 : 0);
    const bad = await set({ TOKEN: "salah-ketik-1", LAIN: "salah-ketik-2" }, { health });
    assert.equal(bad.response.ok, true);
    assert.deepEqual(bad.response.data.saved, ["TOKEN", "LAIN"]);
    const { restart } = bad.response.data;
    assert.deepEqual([restart.ok, restart.reverted], [false, true]);
    assert.match(restart.error, /tidak menjawab.*Nilai lama dikembalikan, words sehat lagi/);
    assert.equal(read(app.env), saved);
    assert.equal(restarts(bad.fake.calls), 2);
    assert.doesNotMatch(bad.log + JSON.stringify(bad.response), /salah-ketik|rahasia-sekali/);
    const audit = bad.fake.logs.filter((line) => line.startsWith("[agent]"));
    assert.deepEqual(audit, [
      "[agent] env-set-many words TOKEN, LAIN dimulai oleh budi",
      "[agent] env-set-many words TOKEN, LAIN: restart gagal, nilai lama dikembalikan oleh budi",
      "[agent] env-set-many words TOKEN, LAIN oleh budi",
    ]);

    const fresh = addApp("baru", null);
    const skipped = await call({ op: "env-set-many", name: "baru", values: { A: "1" } });
    assert.deepEqual(skipped.response, { ok: true, data: { saved: ["A"], restart: { ok: true, skipped: true } } });
    assert.match(read(fresh.env), /^A=1$/m);
    assert.deepEqual(skipped.fake.calls.filter((c) => c.startsWith("systemctl")), []);
  });

  it("satu nilai tidak sah → tidak ada yang tertulis, pesan menyebut nama variabelnya", async () => {
    const app = addApp("words");
    fs.writeFileSync(app.env, ORIGINAL);
    /** @type {[unknown, RegExp][]} */
    const bad = [
      [{ BAIK: "1", RUSAK: "rahasia\nbaru" }, /RUSAK/],
      [{ BAIK: "1", RUSAK: "rahasia\0" }, /RUSAK/],
      [{ BAIK: "1", RUSAK: 5 }, /RUSAK/],
      [{ BAIK: "1", RUSAK: "x".repeat(8193) }, /RUSAK/],
      [{ BAIK: "1", "1SALAH": "x" }, /nama variabel/],
      [JSON.parse('{"BAIK":"1","__proto__":"x"}'), /__proto__/],
      [{ BAIK: "1", constructor: "x" }, /constructor/],
      [{ BAIK: "1", prototype: "x" }, /prototype/],
      [{}, /1 sampai 200/],
      [Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`V${i}`, ""])), /1 sampai 200/],
      [Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`V${i}`, "é".repeat(4000)])), /32 KB/],
      [["A"], /values/],
      [null, /values/],
      ["A=1", /values/],
    ];
    for (const [values, message] of bad) {
      const { response, fake, log } = await set(values);
      assert.equal(response.ok, false, JSON.stringify(values));
      assert.match(String(response.error), message);
      assert.doesNotMatch(response.error + log, /rahasia/);
      assert.equal(read(app.env), ORIGINAL);
      assert.deepEqual(fake.calls, []);
    }
    assert.deepEqual((await call({ op: "env-set-many", name: "hantu", values: { A: "1" } })).response, { ok: false, error: "app tidak terdaftar" });
    const full = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`V${i}`, "x".repeat(100)]));
    assert.equal((await set(full)).response.data.saved.length, 200);
  });

  it("pelaku sudah tercatat sebelum .env ditulis; daftar nama yang panjang dipotong tanpa kehilangan pelakunya", async () => {
    const app = addApp("words");
    fs.writeFileSync(app.env, ORIGINAL);
    const fake = fakeSystem();
    /** @type {string[]} */
    const contents = [];
    fake.sys.log = (line) => void (line.includes("dimulai oleh budi") && contents.push(read(app.env)));
    await handleRequest({ op: "env-set-many", name: "words", values: { A: "1" }, actor: "budi" }, { paths: env.paths, sys: fake.sys, stableMs: 0, admin: true });
    assert.deepEqual(contents, [ORIGINAL]);

    const { fake: many } = await set(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`NAMA_YANG_SANGAT_PANJANG_SEKALI_${"X".repeat(60)}_${i}`, "1"])));
    const lines = many.logs.filter((line) => line.startsWith("[agent]"));
    assert.equal(lines.length, 2);
    for (const line of lines) assert.ok(line.length < 4200 && line.endsWith(" oleh budi"), `${line.length}`);
  });

  it("app sibuk → ditolak, .env tidak berubah", async () => {
    const app = addApp("words");
    fs.writeFileSync(app.env, ORIGINAL);
    const free = holdLock(app.lock, "deploy");
    assert.deepEqual((await set({ A: "1" })).response, { ok: false, error: "app sedang di-deploy; coba lagi nanti" });
    free();
    assert.equal(read(app.env), ORIGINAL);
  });

  it("alasan systemctl yang gagal sampai ke panel lewat socket admin; socket lama tetap memberi teks umum", async () => {
    const app = addApp("words");
    fs.writeFileSync(app.env, ORIGINAL);
    const broken = { runHook: (/** @type {string} */ cmd, /** @type {string[]} */ args) => (cmd === "systemctl" && args[0] === "restart" ? { status: 1, stdout: "", stderr: "Unit rusak." } : undefined) };
    assert.match((await set({ A: "1" }, broken)).response.data.restart.error, /Unit rusak/);
    assert.match(String((await call({ op: "restart", name: "words" }, broken)).response.error), /Unit rusak/);
    const legacy = await call({ op: "restart", name: "words" }, broken, { admin: false });
    assert.deepEqual(legacy.response, { ok: false, error: "kesalahan internal agent" });
  });
});

describe("app dan manifest", () => {
  it("app-register dan app-rotate-key: private key hanya di jawaban", async () => {
    const made = await call({ op: "app-register", name: "words", port: 4555, actor: "budi" });
    assert.equal(made.response.ok, true, made.response.error);
    const { privateKey, hostKey, ...rest } = made.response.data;
    assert.deepEqual(rest, { name: "words", host: IP, port: 4555 });
    assert.match(privateKey, /BEGIN OPENSSH PRIVATE KEY/);
    assert.match(hostKey, /^ssh-ed25519 /);
    assert.ok(made.fake.logs.includes("[agent] app-register words oleh budi"), made.log);

    const again = await call({ op: "app-register", name: "words" });
    assert.deepEqual(again.response, { ok: false, error: 'aplikasi "words" sudah terdaftar' });

    const rotated = await call({ op: "app-rotate-key", name: "words", actor: "budi" });
    assert.deepEqual(Object.keys(rotated.response.data).sort(), ["host", "hostKey", "name", "port", "privateKey"]);
    assert.notEqual(rotated.response.data.privateKey, privateKey);
    assert.ok(rotated.fake.logs.includes("[agent] app-rotate-key words oleh budi"));
    assert.doesNotMatch(made.log + rotated.log, /PRIVATE KEY/);
    // Alamat tidak diketahui: null, bukan kegagalan (key sudah berganti).
    const unknown = await call({ op: "app-rotate-key", name: "words" }, undefined, { detectIp: async () => Promise.reject(new Error("x")) });
    assert.equal(unknown.response.data.host, null);
  });

  it("nama atau port salah ditolak; ganti key app yang tidak terdaftar tidak membuat app", async () => {
    for (const request of [{ name: "Salah" }, { name: "../x" }, {}, { name: ["words"] }, { name: "words", port: 80 }, { name: "words", port: "4500" }]) {
      assert.equal((await call({ op: "app-register", ...request })).response.ok, false, JSON.stringify(request));
    }
    assert.deepEqual((await call({ op: "app-rotate-key", name: "hantu" })).response, { ok: false, error: "app tidak terdaftar" });
    assert.equal(fs.existsSync(appPaths(env.paths, "hantu").dir), false);
    assert.equal(fs.existsSync(appPaths(env.paths, "words").dir), false);
  });

  it("manifest-check: hasil checkManifest", async () => {
    const { response } = await call({ op: "manifest-check", manifest: nodeManifest("words") });
    assert.deepEqual(response, { ok: true, data: { problems: [], port: 4300, runtime: { lang: "node", version: "24", installed: false } } });
    assert.ok((await call({ op: "manifest-check", manifest: {} })).response.data.problems.length > 0);
    assert.equal((await call({ op: "manifest-check" })).response.ok, true);
  });

  it("list dan status membawa versi runtime dari manifest", async () => {
    addApp("words");
    addApp("situs", { name: "situs", type: "static", domains: ["situs.example.com"], build: "npm run build", output: "dist" });
    addApp("kosong", null);
    const { response } = await call({ op: "list" });
    assert.deepEqual(response.data.map((/** @type {any} */ a) => [a.name, a.runtime]), [
      ["kosong", null],
      ["situs", null],
      ["words", { lang: "node", version: "24" }],
    ]);
    assert.deepEqual((await old({ op: "status", name: "words" })).response.data.runtime, { lang: "node", version: "24" });
  });
});

describe("logs", () => {
  it("list dan status membawa nama worker manifest aktif; logs menerima setiap nama itu", async () => {
    addApp("words", nodeManifest("words", { workers: { surel: { start: ["node", "s.js"] }, "antrean-2": { start: ["node", "w.js"] } } }));
    addApp("polos", nodeManifest("polos", { port: 4301 }));
    addApp("situs", { name: "situs", type: "static", domains: ["situs.example.com"], build: "npm run build", output: "dist" });
    addApp("kosong", null);
    // Sisa worker lama yang drop-in-nya masih ada tidak ikut.
    fs.mkdirSync(path.join(env.paths.systemdDir, "app-worker@words:lama.service.d"), { recursive: true });
    for (const admin of [true, false]) {
      const { response } = await call({ op: "list" }, undefined, { admin });
      assert.deepEqual(response.data.map((/** @type {any} */ a) => [a.name, a.workers]), [
        ["kosong", []],
        ["polos", []],
        ["situs", []],
        ["words", ["antrean-2", "surel"]],
      ]);
      const { workers } = (await call({ op: "status", name: "words" }, undefined, { admin })).response.data;
      assert.deepEqual(workers, ["antrean-2", "surel"]);
      for (const worker of workers) {
        const logs = await call({ op: "logs", name: "words", worker }, undefined, { admin });
        assert.equal(logs.response.ok, true, worker);
        assert.ok(logs.fake.calls[0]?.startsWith(`journalctl -u app-worker@words:${worker}.service `));
      }
    }
  });

  it("logs worker yang tidak dikenal ditolak; worker yang ada membaca unit worker itu", async () => {
    addApp("words", nodeManifest("words", { workers: { antrean: { start: ["node", "w.js"] } } }));
    // Sisa worker lama yang drop-in-nya masih ada bukan bagian dari manifest aktif.
    fs.mkdirSync(path.join(env.paths.systemdDir, "app-worker@words:lama.service.d"), { recursive: true });
    for (const admin of [true, false]) {
      for (const worker of ["lama", "hantu", "", "../x", 5, ["antrean"], "constructor"]) {
        const { response, fake } = await call({ op: "logs", name: "words", worker }, undefined, { admin });
        assert.deepEqual(response, { ok: false, error: "worker tidak dikenal" }, String(worker));
        assert.deepEqual(fake.calls, []);
      }
      const { response, fake } = await call({ op: "logs", name: "words", worker: "antrean", lines: 10 }, undefined, { admin });
      assert.equal(response.ok, true);
      assert.deepEqual(fake.calls, ["journalctl -u app-worker@words:antrean.service -n 10 --no-pager -o json"]);
    }
  });
});

describe("server, DNS, cadangan, runtime", () => {
  it("checks dan version", async () => {
    const { response } = await call({ op: "checks" });
    assert.equal(response.ok, true);
    for (const check of response.data) {
      assert.ok(["ok", "warn", "fail", "skip"].includes(check.status), JSON.stringify(check));
      assert.ok(typeof check.name === "string" && typeof check.label === "string");
      assert.equal("check" in check, false);
    }
    fs.mkdirSync(env.paths.libDir, { recursive: true });
    fs.writeFileSync(env.paths.versionFile, "0.4.0\n");
    assert.deepEqual((await call({ op: "version" })).response, { ok: true, data: { version: "0.4.0", commit: null, latest: null } });
  });

  it("dns-setup menguji token dulu; dns-status dan dns-origin-plan", async () => {
    assert.deepEqual((await call({ op: "dns-status" })).response, { ok: true, data: { configured: false } });
    const cf = fakeCloudflare();
    const extra = { cloudflare: cf.factory };
    const down = fakeCloudflare({ down: true, downMessage: `ditolak: ${TOKEN}` });
    const failed = await call({ op: "dns-setup", token: TOKEN }, undefined, { cloudflare: down.factory });
    assert.equal(failed.response.ok, false);
    assert.doesNotMatch(failed.response.error + failed.log, new RegExp(TOKEN));
    for (const request of [{}, { token: "" }, { token: 5 }, { token: TOKEN, originIp: "bukan-ip" }, { token: TOKEN, originIp: 5 }]) {
      assert.equal((await call({ op: "dns-setup", ...request }, undefined, extra)).response.ok, false, JSON.stringify(request));
    }
    assert.equal(fs.existsSync(env.paths.dnsConfig), false, "tidak ada yang disimpan");

    const done = await call({ op: "dns-setup", token: TOKEN, actor: "budi" }, undefined, extra);
    assert.deepEqual(done.response, { ok: true, data: { zones: [{ name: "example.com", status: "active" }], originIp: IP } });
    assert.ok(done.fake.logs.includes("[agent] dns-setup oleh budi"), done.log);
    assert.doesNotMatch(done.log + JSON.stringify(done.response), new RegExp(TOKEN));
    assert.equal(JSON.parse(read(env.paths.dnsConfig)).originIp, IP);
    assert.equal((await call({ op: "dns-setup", token: TOKEN, originIp: "198.51.100.20" }, undefined, extra)).response.data.originIp, "198.51.100.20");
    // Ganti token saja: IP yang tersimpan dipertahankan, tanpa mendeteksi.
    const detectIp = async () => assert.fail("tidak perlu mendeteksi IP");
    const kept = await call({ op: "dns-setup", token: "cf-token-lain-456" }, undefined, { ...extra, detectIp });
    assert.equal(kept.response.data.originIp, "198.51.100.20");
    assert.deepEqual(JSON.parse(read(env.paths.dnsConfig)), { apiToken: "cf-token-lain-456", originIp: "198.51.100.20" });
    // Config yang rusak dapat diperbaiki dari panel.
    fs.writeFileSync(env.paths.dnsConfig, "{rusak");
    assert.equal((await call({ op: "dns-setup", token: TOKEN }, undefined, extra)).response.data.originIp, IP);
    assert.equal((await call({ op: "dns-setup", token: TOKEN, originIp: "198.51.100.20" }, undefined, extra)).response.ok, true);

    addApp("words");
    const status = await call({ op: "dns-status" }, undefined, extra);
    assert.deepEqual(status.response.data, {
      configured: true,
      originIp: "198.51.100.20",
      zones: [
        {
          name: "example.com",
          status: "active",
          ssl: "strict",
          origin: { kind: "missing", ip: null },
          domains: [{ domain: "words.example.com", app: "words", state: "create", reason: null }],
        },
      ],
      outside: [],
    });
    assert.deepEqual((await call({ op: "dns-origin-plan" }, undefined, extra)).response, { ok: true, data: { moves: [], notHere: [], missingCertificates: [] } });
  });

  it("IP server tidak terdeteksi → alasannya sampai, tidak ada yang disimpan", async () => {
    const detectIp = async () => Promise.reject(new CloudflareError("IP publik tidak bisa dideteksi: x", 0));
    const { response } = await call({ op: "dns-setup", token: TOKEN }, undefined, { cloudflare: fakeCloudflare().factory, detectIp });
    assert.deepEqual(response, { ok: false, error: "IP publik tidak bisa dideteksi: x" });
    assert.equal(fs.existsSync(env.paths.dnsConfig), false);
  });

  it("backup-status, backup-setup, backup-list, backup-header", async () => {
    addApp("words");
    assert.deepEqual((await call({ op: "backup-status" })).response, { ok: true, data: { configured: false } });
    const s3 = fakeS3();
    const extra = { s3: () => s3.client };
    const { publicKey } = generateBackupKeys();
    for (const request of [{ storage: STORAGE }, { storage: STORAGE, publicKey: null }, { publicKey }, { storage: "x", publicKey }, { storage: STORAGE, publicKey: 5 }]) {
      const { response, log } = await call({ op: "backup-setup", ...request }, undefined, extra);
      assert.equal(response.ok, false, JSON.stringify(request));
      assert.ok(!`${response.error}${log}`.includes(SECRET));
    }
    assert.equal(fs.existsSync(env.paths.backupConfig), false);
    const setup = await call({ op: "backup-setup", storage: STORAGE, publicKey, actor: "budi" }, undefined, extra);
    assert.deepEqual(setup.response, { ok: true, data: { ok: true } });
    assert.ok(setup.fake.logs.includes("[agent] backup-setup oleh budi"), setup.log);
    assert.ok(!setup.log.includes(SECRET));

    const status = await call({ op: "backup-status" });
    assert.equal(status.response.data.configured, true);
    assert.equal(status.response.data.publicKey, publicKey);
    assert.ok(!JSON.stringify(status.response).includes(SECRET));

    const key = objectKey("words", new Date("2026-12-21T20:00:03Z"));
    const content = crypto.randomBytes(100);
    s3.objects.set(key, content);
    assert.deepEqual((await call({ op: "backup-list", name: "words" }, undefined, extra)).response, {
      ok: true,
      data: [{ key, file: path.basename(key), at: "2026-12-21T20:00:03.000Z", bytes: 100 }],
    });
    assert.deepEqual((await call({ op: "backup-header", name: "words", key }, undefined, extra)).response, {
      ok: true,
      data: { header: content.subarray(0, HEADER_LENGTH).toString("base64") },
    });
    for (const bad of [undefined, 5, key.replace("words", "lain"), "apps/words/../x"]) {
      assert.equal((await call({ op: "backup-header", name: "words", key: bad }, undefined, extra)).response.ok, false, String(bad));
    }
    const refused = /** @type {any} */ ({ listObjects: async () => Promise.reject(new S3Error("ditolak (403)", 403, "AccessDenied")) });
    assert.deepEqual((await call({ op: "backup-list", name: "words" }, undefined, { s3: () => refused })).response, { ok: false, error: "ditolak (403)" });
  });

  it("runtime-list: terpasang + katalog", async () => {
    const node = path.join(env.paths.runtimes, "node");
    fs.mkdirSync(path.join(node, "24.11.1", "bin"), { recursive: true });
    fs.writeFileSync(path.join(node, "24.11.1", "bin", "node"), "");
    fs.symlinkSync("24.11.1", path.join(node, "24"));
    addApp("words");
    const index = /** @type {typeof fetch} */ (async () => new Response(JSON.stringify([{ version: "v24.12.0" }])));
    const { response } = await call({ op: "runtime-list" }, undefined, { fetch: index });
    assert.deepEqual(response.data.installed, [{ lang: "node", version: "24", full: "24.11.1", apps: ["words"], latest: "24.12.0" }]);
    assert.ok(response.data.available.some((/** @type {any} */ r) => r.lang === "php" && r.version === "8.6"));
    assert.deepEqual(response.data.available.filter((/** @type {any} */ r) => r.lang === "go"), [{ lang: "go", version: null }]);
    // Tanpa jaringan tetap menjawab.
    fs.rmSync(env.paths.nodeLatest, { force: true });
    assert.equal((await call({ op: "runtime-list" })).response.data.installed[0].latest, null);
  });
});

describe("pekerjaan", () => {
  const fileKey = FILE_KEY.toString("base64url");

  it("job-start, job-list, job-get, job-stop", async () => {
    addApp("words");
    const start = await call({ op: "job-start", type: "app-exec", name: "words", args: { command: "node cli.js" }, actor: "budi" });
    assert.equal(start.response.ok, true, start.response.error);
    const job = start.response.data;
    assert.deepEqual([job.type, job.target, job.actor, job.status], ["app-exec", "words", "budi", "running"]);
    assert.equal(start.fake.logs.length, 1, "dicatat sekali saja, oleh lib/jobs.js");
    assert.match(start.log, /app-exec words oleh budi: "node cli\.js"/);
    assert.deepEqual((await call({ op: "job-list" })).response.data.map((/** @type {any} */ j) => j.id), [job.id]);
    const chunk = await call({ op: "job-get", id: job.id });
    assert.deepEqual([chunk.response.data.job.id, chunk.response.data.text, chunk.response.data.offset, chunk.response.data.truncated], [job.id, "", 0, false]);
    const stop = await call({ op: "job-stop", id: job.id, actor: "budi" });
    assert.equal(stop.response.data.id, job.id);
    assert.ok(stop.fake.logs.includes(`[agent] job-stop ${job.id} oleh budi`), stop.log);
    for (const request of [{ op: "job-get", id: "../x" }, { op: "job-get" }, { op: "job-get", id: job.id, offset: -1 }, { op: "job-get", id: job.id, offset: "0" }, { op: "job-stop", id: "x\noleh root" }]) {
      const { response, fake } = await call(request);
      assert.equal(response.ok, false, JSON.stringify(request));
      assert.deepEqual(fake.logs, []);
    }
  });

  it("jenis, nama, dan argumen yang salah ditolak; pekerjaan runtime tanpa nama", async () => {
    addApp("words");
    for (const request of [
      { type: "constructor" },
      { type: 5 },
      {},
      { type: "app-exec", args: { command: "ls" } },
      { type: "app-exec", name: "hantu", args: { command: "ls" } },
      { type: "app-exec", name: "words", args: { command: "x".repeat(2001) } },
      { type: "app-exec", name: "words", args: { command: "ls", lain: 1 } },
      { type: "app-exec", name: "words", args: { command: "ls" }, fileKey },
      { type: "runtime-add", name: "words", args: { lang: "node", version: "24" } },
    ]) {
      const { response, fake } = await call({ op: "job-start", ...request });
      assert.equal(response.ok, false, JSON.stringify(request));
      assert.deepEqual(fake.calls.filter((c) => c.startsWith("systemd-run")), []);
    }
    const { response } = await call({ op: "job-start", type: "runtime-add", args: { lang: "node", version: "24" } });
    assert.equal(response.data.target, "Node 24");
  });

  it("fileKey: tepat 32 byte base64url, ditulis hanya ke tmpfs, tidak pernah dicatat", async () => {
    addApp("words");
    const verify = { op: "job-start", type: "backup-verify", name: "words", args: { key: BACKUP_KEY } };
    for (const bad of [undefined, null, 5, "", `${fileKey}=`, `${fileKey} `, FILE_KEY.toString("hex"), FILE_KEY.subarray(1).toString("base64url"), "*".repeat(43), [fileKey]]) {
      const { response, log } = await call({ ...verify, fileKey: bad });
      assert.equal(response.ok, false, String(bad));
      if (typeof bad === "string" && bad.length > 10) assert.ok(!`${response.error}${log}`.includes(bad));
    }
    const { response, log } = await call({ ...verify, fileKey, actor: "budi" });
    assert.equal(response.ok, true, response.error);
    assert.ok(fs.readFileSync(path.join(env.paths.jobSecrets, response.data.id)).equals(FILE_KEY));
    assert.match(log, /backup-verify words oleh budi/);
    for (const form of [fileKey, FILE_KEY.toString("hex"), FILE_KEY.toString("base64")]) assert.ok(!`${log}${JSON.stringify(response)}`.includes(form));
  });

  it("'list' lewat socket admin memangkas log app-exec yang lewat 24 jam", async () => {
    // Jam palsu: 2026-11-24T10:00Z.
    const stale = writeJob("20261122090000-aaaaaa", { startedAt: "2026-11-22T09:00:00.000Z", finishedAt: "2026-11-22T09:00:00.000Z" });
    const fresh = writeJob("20261124090000-bbbbbb");
    await old({ op: "list" });
    assert.equal(fs.existsSync(path.join(stale, "log.0")), true, "socket lama tidak menyentuh pekerjaan");
    assert.equal((await call({ op: "list" })).response.ok, true);
    assert.equal(fs.existsSync(path.join(stale, "log.0")), false);
    assert.equal(fs.existsSync(path.join(fresh, "log.0")), true);
  });

  it("pemangkasan yang gagal tidak menggagalkan 'list'", async () => {
    addApp("words");
    fs.mkdirSync(path.dirname(env.paths.jobs), { recursive: true });
    fs.writeFileSync(env.paths.jobs, "bukan folder");
    const { response, log } = await call({ op: "list" });
    assert.equal(response.ok, true);
    assert.equal(response.data.length, 1);
    assert.match(log, /pekerjaan lama/);
  });
});

describe("audit dan rahasia", () => {
  it("setiap operasi admin yang mengubah sesuatu mencatat 'oleh <pelaku>'; kunci SSH, token, fileKey, dan nilai env tidak ada di log", async () => {
    const s3 = fakeS3();
    const extra = { cloudflare: fakeCloudflare().factory, s3: () => s3.client };
    const fileKey = FILE_KEY.toString("base64url");
    writeJob("20261124090000-bbbbbb", { status: "running", finishedAt: null });
    /** @type {string[]} */
    const logs = [];
    /** @type {string[]} */
    const secrets = [TOKEN, SECRET, fileKey, "nilai-env-rahasia"];
    for (const request of [
      { op: "app-register", name: "words" },
      { op: "app-rotate-key", name: "words" },
      { op: "env-set-many", name: "words", values: { KUNCI_A: "nilai-env-rahasia", KUNCI_B: "nilai-env-rahasia" } },
      { op: "dns-setup", token: TOKEN },
      { op: "backup-setup", storage: STORAGE, publicKey: generateBackupKeys().publicKey },
      { op: "job-stop", id: "20261124090000-bbbbbb" },
      { op: "job-start", type: "backup-verify", name: "words", args: { key: BACKUP_KEY }, fileKey },
    ]) {
      if (request.op === "job-start") fs.rmSync(env.paths.jobs, { recursive: true });
      const { response, fake, log } = await call({ ...request, actor: "budi" }, undefined, extra);
      assert.equal(response.ok, true, `${request.op}: ${response.error}`);
      // env-set-many: satu baris sebelum mulai, satu setelah selesai.
      assert.equal(fake.logs.filter((line) => line.endsWith(" oleh budi")).length, request.op === "env-set-many" ? 2 : 1, `${request.op}: ${log}`);
      if (response.data.privateKey) secrets.push(response.data.privateKey.split("\n")[1]);
      logs.push(log);
    }
    for (const secret of secrets) assert.ok(!logs.join("\n").includes(secret), secret);
    assert.ok(logs.join("\n").includes("[agent] env-set-many words KUNCI_A, KUNCI_B oleh budi"));
  });

  it("nama pelaku yang aneh tidak bisa memalsukan baris log", async () => {
    addApp("words");
    for (const actor of ["budi\n[agent] palsu", "a\u001b[31m", "x".repeat(81), "", 5, undefined]) {
      const { fake } = await call({ op: "env-set-many", name: "words", values: { A: "1" }, actor });
      assert.ok(fake.logs.includes("[agent] env-set-many words A oleh tanpa-nama"), fake.logs.join("|"));
      assert.ok(fake.logs.every((line) => !line.includes("\n")));
    }
  });

  it("kesalahan tak terduga: teks umum di jawaban, rinciannya di journald tanpa rahasia", async () => {
    const cloudflare = () => {
      throw new TypeError(`rusak ${TOKEN}`);
    };
    const { response, log } = await call({ op: "dns-setup", token: TOKEN }, undefined, { cloudflare: /** @type {any} */ (cloudflare) });
    assert.deepEqual(response, { ok: false, error: "kesalahan internal agent" });
    assert.match(log, /\[agent\] error: rusak <rahasia>/);
    assert.ok(!log.includes(TOKEN));
  });
});

describe("bin/shiplite-agent", () => {
  /**
   * Proses agent sungguhan di belakang socket Unix (stdin dan stdout = koneksi, seperti systemd Accept=yes).
   * @param {string[]} args argumen node
   * @param {(client: net.Socket) => void} use
   */
  async function serve(args, use) {
    const socketPath = path.join(env.root, "uji.sock");
    /** @type {{ code: number | null, signal: string | null, err: string }} */
    const result = await new Promise((resolve, reject) => {
      const server = net.createServer({ pauseOnConnect: true }, (socket) => {
        const child = spawn(process.execPath, args, { stdio: [socket, socket, "pipe"] });
        let err = "";
        child.stderr?.on("data", (d) => (err += d));
        child.on("error", reject);
        child.on("spawn", () => socket.destroy());
        child.on("close", (code, signal) => {
          server.close();
          resolve({ code, signal, err });
        });
      });
      server.listen(socketPath, () => use(net.createConnection(socketPath)));
    });
    return result;
  }
  const BIN = path.resolve(import.meta.dirname, "../bin/shiplite-agent");
  /** @param {string[]} args @param {string} text */
  async function ask(args, text) {
    let answer = "";
    await serve([BIN, ...args], (client) => {
      client.setEncoding("utf8");
      client.on("data", (d) => (answer += d));
      client.on("error", () => {});
      client.write(text);
    });
    return JSON.parse(answer);
  }

  it("--admin membuka operasi admin; tanpa itu operasinya tidak dikenal", async () => {
    // manifest-check dengan isi salah tidak membaca apa pun di luar folder app.
    const request = `${JSON.stringify({ op: "manifest-check", manifest: null })}\n`;
    assert.deepEqual(await ask([], request), UNKNOWN);
    assert.equal((await ask(["--admin"], request)).ok, true);
  });

  it("32 KB nilai env yang seluruhnya perlu di-escape muat hanya lewat socket admin", async () => {
    const values = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`V${i}`, "\u0001".repeat(8100)]));
    const request = `${JSON.stringify({ op: "env-set-many", name: "tidak-ada-di-sini", values })}\n`;
    assert.ok(request.length > 190_000);
    assert.deepEqual(await ask(["--admin"], request), { ok: false, error: "app tidak terdaftar" });
    assert.deepEqual(await ask([], request), { ok: false, error: "permintaan terlalu besar" });
    assert.deepEqual(await ask(["--admin"], "x".repeat(300_000)), { ok: false, error: "permintaan terlalu besar" });
  });

  it("panel yang mati sebelum jawaban tiba tidak menghentikan agent di tengah pekerjaannya", async () => {
    const marker = path.join(env.root, "selesai");
    const io = pathToFileURL(path.resolve(import.meta.dirname, "../lib/agent-io.js")).href;
    const script = `
      import fs from "node:fs";
      import { serveRequest } from ${JSON.stringify(io)};
      serveRequest({ maxBytes: 1000, handle: async (request) => {
        await new Promise((r) => setTimeout(r, 400));
        fs.writeFileSync(${JSON.stringify(marker)}, request.op);
        return { ok: true, data: "x".repeat(500_000) };
      } });`;
    const result = await serve(["--input-type=module", "-e", script], (client) => {
      client.on("error", () => {});
      client.write('{"op":"uji"}\n', () => setTimeout(() => client.destroy(), 100));
    });
    assert.equal(read(marker), "uji");
    assert.deepEqual([result.code, result.signal, result.err], [0, null, ""]);
  });
});
