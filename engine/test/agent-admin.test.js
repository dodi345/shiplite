// @ts-check
// Socket admin agent: operasi yang hanya boleh dipakai panel (lib/agent-admin.js), batas env panel, dan bin/shiplite-agent.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { handleRequest, OPERATIONS } from "../lib/agent.js";
import { ADMIN_OPERATIONS } from "../lib/agent-admin.js";
import { callerWorkflow } from "../lib/app-admin.js";
import { generateBackupKeys, HEADER_LENGTH } from "../lib/backup-crypto.js";
import { objectKey, readBackupConfig, writeBackupConfig } from "../lib/backup.js";
import { main } from "../lib/cli.js";
import { CloudflareError } from "../lib/cloudflare.js";
import { updateDatabases } from "../lib/databases.js";
import { appComment, writeDnsConfig } from "../lib/dns.js";
import { readDnsModes, setDnsMode } from "../lib/dns-modes.js";
import { PANEL_ENV_KEYS } from "../lib/envfile.js";
import { updateFailures } from "../lib/failures.js";
import { appPaths, createAppAccount, writeAppOrigin } from "../lib/registry.js";
import { sharedSiteFile } from "../lib/sites.js";
import { DEFAULT_RETENTION } from "../lib/retention.js";
import { S3Error } from "../lib/s3.js";
import { fakeGithub, fakeInstallation, fakeRepo } from "./fixtures/github.js";
import { createTestEnv, fakeApt, fakeCloudflare, fakeSystem, holdLock, nodeManifest, withStreams } from "./helpers.js";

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
  const client = /** @type {import("../lib/s3.js").S3Client} */ (/** @type {unknown} */ (withStreams({
    putObject: async (/** @type {string} */ key, /** @type {Buffer} */ data) => void objects.set(key, Buffer.from(data)),
    getObject: async (/** @type {string} */ key) => objects.get(key),
    getRange: async (/** @type {string} */ key, /** @type {number} */ start, /** @type {number} */ end) => objects.get(key)?.subarray(start, end + 1),
    deleteObject: async (/** @type {string} */ key) => void objects.delete(key),
    listObjects: async (/** @type {string} */ prefix) =>
      [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.length, lastModified: "" })),
  })));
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
    assert.equal(ADMIN_OPERATIONS.length, 59);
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
    const [reason] = restart.error.split(". Nilai lama");
    assert.deepEqual(audit, [
      "[agent] env-set-many words TOKEN, LAIN dimulai oleh budi",
      `[agent] env-set-many words TOKEN, LAIN: restart gagal (${reason}), nilai lama dikembalikan oleh budi`,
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
    assert.deepEqual((await call({ op: "env-set-many", name: "hantu", values: { A: "1" } })).response, { ok: false, error: "aplikasi tidak terdaftar" });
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
    assert.deepEqual((await set({ A: "1" })).response, { ok: false, error: "aplikasi sedang di-deploy; coba lagi nanti" });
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
    assert.deepEqual((await call({ op: "app-rotate-key", name: "hantu" })).response, { ok: false, error: "aplikasi tidak terdaftar" });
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
      assert.deepEqual(fake.calls, ["journalctl -u app-worker@words:antrean.service -n 10 --no-pager -o json --since=@1795514401.000"], "not before the registration");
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
      manual: [],
      zoneNames: ["example.com"],
    });
    assert.deepEqual((await call({ op: "dns-origin-plan" }, undefined, extra)).response, { ok: true, data: { moves: [], notHere: [], missingCertificates: [] } });
  });

  it("IP server tidak terdeteksi → alasannya sampai, tidak ada yang disimpan", async () => {
    const detectIp = async () => Promise.reject(new CloudflareError("IP publik tidak dapat dideteksi: x", 0));
    const { response } = await call({ op: "dns-setup", token: TOKEN }, undefined, { cloudflare: fakeCloudflare().factory, detectIp });
    assert.deepEqual(response, { ok: false, error: "IP publik tidak dapat dideteksi: x" });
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

  it("db-backup-list, db-backup-header, and the jobs with the key and the target of a restore", async () => {
    configureBackup();
    const id = "dtoko0001";
    const url = "postgres://pemilik:s%40ndi-luar@db.example.test/luar";
    /** @type {import("../lib/databases.js").Connection} */
    const connection = { engine: "postgres", host: "db.example.test", port: 5432, database: "luar", user: "pemilik", password: "s@ndi-luar", tls: "off", ca: null, options: "" };
    const { sys } = fakeSystem();
    await updateDatabases({ paths: env.paths, sys }, () => [{ id, name: "arsip", origin: "connected", connection, backup: true, connectionLimit: null, createdAt: "2026-12-24T00:00:00.000Z", links: [], previous: [], pending: null }]);
    const s3 = fakeS3();
    const extra = { s3: () => s3.client };
    const key = `databases/${id}/2026-12-24T03-00-00Z.tar.gz.spb`;
    const content = crypto.randomBytes(100);
    s3.objects.set(key, content);
    assert.deepEqual((await call({ op: "db-backup-list", id }, undefined, extra)).response, { ok: true, data: [{ key, file: path.basename(key), at: "2026-12-24T03:00:00.000Z", bytes: 100 }] });
    assert.deepEqual((await call({ op: "db-backup-header", id, key }, undefined, extra)).response, { ok: true, data: { header: content.subarray(0, HEADER_LENGTH).toString("base64") } });
    for (const bad of [undefined, 5, key.replace(id, "dlain0001"), `databases/${id}/../x`]) assert.equal((await call({ op: "db-backup-header", id, key: bad }, undefined, extra)).response.ok, false, String(bad));

    const fileKey = FILE_KEY.toString("base64url");
    const target = url.replace("/luar", "/baru").replace("s%40ndi-luar", "s%40ndi-tujuan");
    for (const [request, ok] of /** @type {[object, boolean][]} */ ([
      [{ type: "db-restore", args: { id, key }, fileKey }, false],
      [{ type: "db-restore", args: { id, key }, connection: { url: target } }, false],
      [{ type: "db-restore", args: { id, key }, fileKey, connection: { url: "bukan alamat s@ndi-tujuan" } }, false],
      [{ type: "db-verify", args: { id, key }, fileKey, connection: { url: target } }, false],
      [{ type: "db-restore", args: { id, key }, fileKey, connection: { url: target } }, true],
      // Only into a database that was made here (jobs.test.js has the rest).
      [{ type: "db-import", args: { id }, connection: { url: target } }, false],
      [{ type: "db-import", args: { id, file: "/etc/shadow" } }, false],
    ])) {
      const { response, fake, log } = await call({ op: "job-start", ...request, actor: "budi" }, undefined, extra);
      assert.equal(response.ok, ok, `${JSON.stringify(request)}: ${response.error}`);
      for (const secret of [fileKey, "ndi-tujuan", "ndi-luar"]) assert.ok(!`${JSON.stringify(response)}${log}${fake.calls.join()}`.includes(secret), secret);
    }
    const [record] = fs.readdirSync(env.paths.jobs).filter((name) => /^\d/.test(name)).map((name) => fs.readFileSync(path.join(env.paths.jobs, name, "job.json"), "utf8"));
    assert.ok(record !== undefined && !/ndi-tujuan|db\.example/.test(record), record);
  });

  it("list dan status membawa bahasa, framework, dan repositori", async () => {
    addApp("lama");
    addApp("words", nodeManifest("words", { port: 4301 }));
    addApp("kosong", null);
    writeAppOrigin(env.paths, "words", { language: "node", framework: "next", repo: { id: 7, fullName: "contoh/words" } });
    const expected = {
      kosong: [null, null, null],
      lama: ["node", null, null],
      words: ["node", "next", { id: 7, fullName: "contoh/words" }],
    };
    const origin = (/** @type {any} */ app) => [app.language, app.framework, app.repo];
    const { response } = await call({ op: "list" });
    assert.deepEqual(Object.fromEntries(response.data.map((/** @type {any} */ app) => [app.name, origin(app)])), expected);
    assert.deepEqual(origin((await call({ op: "status", name: "words" })).response.data), expected.words);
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
    assert.deepEqual(
      response.data.available.flatMap((/** @type {any} */ r) => (r.lang === "php" ? [r.version] : [])),
      ["8.3", "8.4", "8.5", "8.6"],
    );
    // Tanpa jaringan tetap menjawab.
    fs.rmSync(env.paths.nodeLatest, { force: true });
    assert.equal((await call({ op: "runtime-list" })).response.data.installed[0].latest, null);
  });
});

describe("runtime-list and PHP", () => {
  it("full from dpkg and latest from the lists of apt, without the network; same shape as for Node", async () => {
    fs.mkdirSync(path.dirname(env.paths.setupConfig), { recursive: true });
    fs.writeFileSync(env.paths.setupConfig, JSON.stringify({ runtimes: ["php:8.3", "php:8.4", "php:8.6"] }));
    addApp("toko", { ...nodeManifest("toko"), type: "php", php: "8.4", root: "public", start: undefined, node: undefined });
    const apt = fakeApt({ installed: ["8.3.31", "8.4.28"], newest: { "8.3": "8.3.31", "8.4": "8.4.29" } });
    const { response, fake } = await call({ op: "runtime-list" }, { runHook: apt.runHook });
    assert.deepEqual(response.data.installed, [
      { lang: "php", version: "8.3", full: "8.3.31", apps: [], latest: "8.3.31" },
      { lang: "php", version: "8.4", full: "8.4.28", apps: ["toko"], latest: "8.4.29" },
      { lang: "php", version: "8.6", full: null, apps: [], latest: null },
    ]);
    assert.ok(!fake.calls.some((line) => line.includes("apt-get")), fake.calls.join("\n"));
  });
});

describe("sambungan dan domain", () => {
  const NOW = "2026-11-24T09:30:00.000Z";
  const running = (/** @type {string} */ type) => writeJob("20261124093000-cccccc", { type, target: null, status: "running", startedAt: NOW, finishedAt: null });
  const configureDns = () => writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: IP });
  const panelDomain = (/** @type {string} */ domain) => {
    addApp("panel", null);
    fs.mkdirSync(path.dirname(env.paths.panelConfig), { recursive: true });
    fs.writeFileSync(env.paths.panelConfig, JSON.stringify({ version: 3, ip: IP, ipOpen: true, domain, access: null, tunnel: false, ipTls: "acme" }));
  };

  it("domain-mode menyimpan mode dan mencatat pelakunya; argumen salah ditolak", async () => {
    for (const request of [{}, { domain: "words.example.com" }, { mode: "auto" }, { domain: 5, mode: "auto" }, { domain: "Salah", mode: "auto" }, { domain: "words.example.com", mode: "lain" }, { domain: "words.example.com", mode: null }]) {
      const { response, log } = await call({ op: "domain-mode", ...request });
      assert.equal(response.ok, false, JSON.stringify(request));
      assert.notEqual(response.error, "kesalahan internal agent");
      assert.equal(log, "");
    }
    assert.equal(fs.existsSync(env.paths.dnsModes), false);
    for (const mode of ["manual", "auto"]) {
      const { response, fake } = await call({ op: "domain-mode", domain: "words.example.com", mode, actor: "budi" });
      assert.deepEqual(response, { ok: true, data: { domain: "words.example.com", mode } });
      assert.deepEqual(fake.logs, [`[agent] domain-mode words.example.com ${mode} oleh budi`]);
      assert.deepEqual(readDnsModes(env.paths), { "words.example.com": mode });
    }
  });

  describe("domain-check", () => {
    const resolveDns = async (/** @type {string} */ _server, /** @type {string} */ type) => (type === "A" ? [IP] : []);
    /** @type {{ close: () => void }[]} */
    let servers = [];
    afterEach(() => {
      for (const server of servers) server.close();
      servers = [];
    });
    /** @param {net.Server} server @returns {Promise<number>} port */
    const listen = async (server) => {
      servers.push(server);
      await new Promise((done) => server.listen(0, "127.0.0.1", () => done(null)));
      return /** @type {net.AddressInfo} */ (server.address()).port;
    };
    /** Server TLS dengan sertifikat uji untuk satu nama; sertifikatnya sekaligus menjadi `ca`. @param {string} name */
    const serveTls = async (name) => {
      const [key, cert] = [path.join(env.root, "uji.key"), path.join(env.root, "uji.crt")];
      const args = ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", `/CN=${name}`, "-addext", `subjectAltName=DNS:${name}`, "-keyout", key, "-out", cert];
      execFileSync("openssl", args, { stdio: "ignore" });
      /** @type {string[]} */
      const names = [];
      /** @type {tls.TlsOptions["SNICallback"]} */
      const SNICallback = (servername, done) => {
        names.push(servername);
        done(null);
      };
      const server = tls.createServer({ key: read(key), cert: read(cert), SNICallback }, (socket) => void socket.on("error", () => {}));
      server.on("tlsClientError", () => {});
      return { port: await listen(server), ca: read(cert), names };
    };
    const check = (/** @type {unknown} */ domain, /** @type {any} */ caddyTls) =>
      call({ op: "domain-check", domain }, undefined, { resolveDns, networkInterfaces: () => ({}), caddyTls });

    it("sertifikat ok hanya jika sambungan TLS sungguhan ke server ini memberi sertifikat sah untuk nama itu", async () => {
      addApp("words");
      const dns = { state: "ok", a: [IP], aaaa: [], expected: IP };
      const good = await serveTls("words.example.com");
      assert.deepEqual((await check("words.example.com", good)).response, { ok: true, data: { ...dns, certificate: "ok" } });
      assert.deepEqual(good.names, ["words.example.com"]);
      const certificate = async (/** @type {any} */ caddyTls) => (await check("words.example.com", caddyTls)).response.data.certificate;
      assert.equal(await certificate({ port: good.port }), "waiting", "penerbit tidak dipercaya");
      assert.equal(await certificate(await serveTls("lain.example.com")), "waiting", "nama lain");
      const silent = await listen(net.createServer((socket) => void socket.on("error", () => {})));
      assert.equal(await certificate({ port: silent, timeoutMs: 100 }), "waiting", "tidak menjawab");
      const closed = net.createServer();
      const port = await listen(closed);
      await new Promise((done) => closed.close(done));
      assert.equal(await certificate({ port }), "waiting", "tidak ada yang mendengarkan");
    });

    describe("app-certificates", () => {
      const AT = Date.parse("2026-11-24T10:00:00.000Z"); // the clock of fakeSystem
      /** Puts the file of the site there, as if Caddy loaded it so long ago. @param {string} file @param {number} minutes */
      const loaded = (file, minutes) => {
        fs.writeFileSync(file, "");
        activated(file, minutes);
      };
      /** @param {string} file @param {number} minutes */
      const activated = (file, minutes) => {
        if (fs.lstatSync(file, { throwIfNoEntry: false })) fs.lutimesSync(file, new Date(AT - minutes * 60_000), new Date(AT - minutes * 60_000));
      };
      const certificates = async (/** @type {string} */ name, /** @type {any} */ caddyTls) => {
        const { response, fake } = await call({ op: "app-certificates", name }, undefined, { caddyTls });
        assert.equal(response.ok, true, response.error);
        assert.deepEqual([fake.calls, fake.logs], [[], []], "no command, no line in the journal");
        return response.data.domains;
      };

      it("ready only with a valid certificate for that name; the others are waiting for 10 minutes and then failed", async () => {
        const app = addApp("words", nodeManifest("words", { domains: ["words.example.com", "lain.example.com"] }));
        const caddy = await serveTls("words.example.com");
        loaded(app.site, 9);
        const ready = { domain: "words.example.com", state: "ready", reason: null };
        assert.deepEqual(await certificates("words", caddy), [ready, { domain: "lain.example.com", state: "waiting", reason: null }]);
        assert.deepEqual(caddy.names.sort(), ["lain.example.com", "words.example.com"]);
        loaded(app.site, 11);
        activated(app.current, 5);
        assert.equal((await certificates("words", caddy))[1].state, "waiting", "a new version is active, Caddy hears of it after the health check");
        activated(app.current, 11);
        const [first, second] = await certificates("words", caddy);
        assert.deepEqual(first, ready);
        assert.equal(second.state, "failed");
        assert.match(second.reason, /tidak sah/);
      });

      it("a domain of several apps has its own file, so the time counts from there", async () => {
        const app = addApp("words", nodeManifest("words", { domains: ["words.example.com", "shop.example.com"], paths: ["/api"] }));
        activated(app.current, 30);
        loaded(sharedSiteFile(env.paths, "words.example.com"), 11);
        const states = async () => (await certificates("words", { port: 1 })).map((/** @type {any} */ d) => d.state);
        assert.deepEqual(await states(), ["failed", "waiting"], "the other domain is not known to Caddy yet");
        loaded(sharedSiteFile(env.paths, "shop.example.com"), 11);
        assert.deepEqual(await states(), ["failed", "failed"]);
      });

      it("the reason tells a missing certificate from a Caddy that does not answer, without addresses", async () => {
        const app = addApp("words");
        loaded(app.site, 11);
        activated(app.current, 11);
        const noCertificate = tls.createServer({ SNICallback: (_name, done) => done(new Error("no certificate")) });
        noCertificate.on("tlsClientError", () => {});
        const [missing] = await certificates("words", { port: await listen(noCertificate) });
        assert.equal(missing.state, "failed");
        assert.match(missing.reason, /belum terbit/);
        const [down] = await certificates("words", { port: 1 });
        assert.equal(down.state, "failed");
        assert.match(down.reason, /Caddy.*tidak menjawab/);
        assert.doesNotMatch(missing.reason + down.reason, /\d+\.\d+|:\d/);
      });

      it("all domains are asked at the same time, each with the time limit", async () => {
        const domains = Array.from({ length: 8 }, (_, i) => `d${i}.example.com`);
        loaded(addApp("words", nodeManifest("words", { domains })).site, 0);
        const port = await listen(net.createServer((socket) => void socket.on("error", () => {})));
        const start = Date.now();
        assert.deepEqual((await certificates("words", { port, timeoutMs: 300 })).map((/** @type {any} */ d) => [d.domain, d.state]), domains.map((domain) => [domain, "waiting"]));
        assert.ok(Date.now() - start < 1200, `${Date.now() - start} ms`);
      });

      it("the panel has the domain of panel.json; without domains or before the first deployment the list is empty", async () => {
        panelDomain("panel.example.com");
        loaded(env.paths.panelSite, 11);
        assert.deepEqual((await certificates("panel", { port: 1 })).map((/** @type {any} */ d) => [d.domain, d.state]), [["panel.example.com", "failed"]]);
        addApp("kosong", nodeManifest("kosong", { domains: [] }));
        addApp("baru", null);
        for (const name of ["kosong", "baru"]) assert.deepEqual(await certificates(name, { port: 1 }), [], name);
      });
    });

    it("hanya domain aplikasi aktif, domain panel, dan domain bermode manual; yang lain ditolak tanpa bertanya ke mana pun", async () => {
      addApp("words");
      panelDomain("panel.example.com");
      const { sys } = fakeSystem();
      await setDnsMode({ paths: env.paths, sys }, "lain.example.com", "auto");
      await setDnsMode({ paths: env.paths, sys }, "baru.example.com", "manual");
      const refuse = async () => assert.fail("tidak boleh bertanya");
      for (const domain of [undefined, 5, "", "lain.example.com", "x.words.example.com", "127.0.0.1", "WORDS.example.com"]) {
        const { response } = await call({ op: "domain-check", domain }, undefined, { resolveDns: refuse });
        assert.equal(response.ok, false, String(domain));
        assert.match(String(response.error), /domain/);
      }
      // Domain aplikasi baru sebelum deployment pertamanya: modenya sudah disimpan panel.
      for (const domain of ["panel.example.com", "baru.example.com"]) assert.equal((await check(domain, { port: 1 })).response.data.certificate, "waiting", domain);
    });
  });

  it("dns-test: token tersimpan saja, tanpa mengubah apa pun; masalahnya tidak memuat rahasia", async () => {
    const test = async (/** @type {any} */ extra = {}, request = {}) => {
      const { response, log } = await call({ op: "dns-test", ...request }, undefined, extra);
      assert.equal(response.ok, true, response.error);
      assert.ok(!`${JSON.stringify(response)}${log}`.includes(TOKEN));
      return response.data;
    };
    assert.deepEqual(await test(), { ok: false, problem: "Cloudflare belum dihubungkan." });
    configureDns();
    const cf = fakeCloudflare();
    assert.deepEqual(await test({ cloudflare: cf.factory }, { token: "token-dari-permintaan" }), { ok: true, problem: null });
    assert.deepEqual([cf.tokens, cf.calls], [[TOKEN], ["listZones"]]);
    const refusing = (/** @type {number} */ status) => () => ({ listZones: async () => Promise.reject(new CloudflareError(`ditolak ${TOKEN}`, status)) });
    for (const [status, pattern] of /** @type {[number, RegExp][]} */ ([[0, /tidak dapat dihubungi/], [400, /Token Cloudflare ditolak/], [401, /ditolak/], [403, /ditolak/], [500, /kode 500/]])) {
      const { ok, problem } = await test({ cloudflare: refusing(status) });
      assert.equal(ok, false);
      assert.match(problem, pattern);
    }
    assert.match((await test({ cloudflare: fakeCloudflare({ zones: [] }).factory })).problem, /tidak dapat melihat zona/);
    fs.writeFileSync(env.paths.dnsConfig, "{rusak");
    assert.match((await test()).problem, /rusak/);
  });

  it("backup-test: unggah, daftar, unduh, hapus; objek uji tidak tertinggal, juga jika gagal di tengah", async () => {
    const test = async (/** @type {any} */ client, request = {}) => {
      /** @type {any[]} */
      const configs = [];
      const { response, log } = await call({ op: "backup-test", ...request }, undefined, { s3: (config) => (configs.push(config), client) });
      assert.equal(response.ok, true, response.error);
      assert.ok(!`${JSON.stringify(response)}${log}`.includes(SECRET));
      return { ...response.data, configs };
    };
    const s3 = fakeS3();
    // Tersimpan, tetapi jawabannya hilang.
    const lostAnswer = async (/** @type {string} */ key, /** @type {Buffer} */ data) => {
      await s3.client.putObject(key, data);
      throw new S3Error("R2 tidak dapat dihubungi: aborted", 0, null);
    };
    assert.deepEqual(await test(s3.client), { ok: false, problem: "Penyimpanan cadangan belum dihubungkan.", configs: [] });
    configureBackup();
    const before = read(env.paths.backupConfig);
    const good = await test(s3.client, { storage: { ...STORAGE, bucket: "dari-permintaan" } });
    assert.deepEqual([good.ok, good.problem, good.configs.length, good.configs[0].bucket], [true, null, 1, STORAGE.bucket]);
    assert.equal(s3.objects.size, 0);
    for (const broken of [{ listObjects: async () => [] }, { getObject: async () => Buffer.from("lain") }, { getObject: async () => Promise.reject(new S3Error(SECRET, 403, "AccessDenied")) }]) {
      const { ok, problem } = await test({ ...s3.client, ...broken });
      assert.equal(ok, false);
      assert.match(problem, /tidak dapat dibaca kembali|menolak kunci akses/);
      assert.equal(s3.objects.size, 0);
    }
    assert.match((await test({ ...s3.client, putObject: lostAnswer })).problem, /tidak dapat dihubungi/);
    assert.equal(s3.objects.size, 0, "objek yang tersimpan tanpa jawaban ikut dihapus");
    for (const [status, code, pattern] of /** @type {[number, string | null, RegExp][]} */ ([
      [0, null, /tidak dapat dihubungi/],
      [403, "SignatureDoesNotMatch", /menolak kunci akses/],
      [401, null, /menolak kunci akses/],
      [404, "NoSuchBucket", /Bucket tidak ditemukan/],
      [503, null, /kode 503/],
    ])) {
      const { ok, problem } = await test({ ...s3.client, putObject: async () => Promise.reject(new S3Error(`x ${SECRET}`, status, code)) });
      assert.equal(ok, false);
      assert.match(problem, pattern);
    }
    assert.equal(read(env.paths.backupConfig), before);
    fs.writeFileSync(env.paths.backupConfig, JSON.stringify({ bucket: "b" }));
    assert.match((await test(s3.client)).problem, /rusak/);
  });

  it("dns-disconnect: token dihapus, domain otomatis menjadi manual, tidak ada panggilan ke Cloudflare", async () => {
    const record = { zoneId: "z1", id: "r1", type: "CNAME", name: "words.example.com", content: "origin.example.com", proxied: true, comment: appComment("words") };
    const cf = fakeCloudflare({ records: [record] });
    const extra = { cloudflare: cf.factory };
    addApp("words", nodeManifest("words", { domains: ["words.example.com", "sendiri.example.org"] }));
    panelDomain("panel.example.com");
    // Belum terhubung: tidak ada yang otomatis, jadi tidak ada yang diubah.
    assert.deepEqual((await call({ op: "dns-disconnect" }, undefined, extra)).response, { ok: true, data: { ok: true, affected: [] } });
    assert.deepEqual(readDnsModes(env.paths), {});

    configureDns();
    const setMode = (/** @type {string} */ domain, /** @type {"auto" | "manual"} */ mode) => setDnsMode({ paths: env.paths, sys: fakeSystem().sys }, domain, mode);
    await setMode("sendiri.example.org", "manual");
    await setMode("nanti.example.com", "auto");
    const { response, fake, log } = await call({ op: "dns-disconnect", actor: "budi" }, undefined, extra);
    const affected = ["nanti.example.com", "panel.example.com", "words.example.com"];
    assert.deepEqual(response, { ok: true, data: { ok: true, affected } });
    assert.deepEqual(fake.logs, [`[agent] dns-disconnect ${affected.join(", ")} oleh budi`]);
    assert.ok(!log.includes(TOKEN));
    assert.equal(fs.existsSync(env.paths.dnsConfig), false);
    assert.deepEqual(readDnsModes(env.paths), Object.fromEntries([...affected, "sendiri.example.org"].map((domain) => [domain, "manual"])));
    assert.deepEqual([cf.calls, cf.records], [[], [record]]);
    assert.deepEqual((await call({ op: "dns-status" })).response.data, { configured: false });

    // Token lain dipasang kemudian: domain lama tetap manual.
    configureDns();
    const status = (await call({ op: "dns-status" }, undefined, extra)).response.data;
    assert.deepEqual([status.zones, status.manual.length], [[], 2]);
    // Token yang rusak tetap dapat diputuskan; berkas mode yang rusak menahannya.
    fs.writeFileSync(env.paths.dnsConfig, "{rusak");
    fs.writeFileSync(env.paths.dnsModes, "{rusak");
    assert.match(String((await call({ op: "dns-disconnect" })).response.error), /mode DNS rusak/);
    assert.equal(fs.existsSync(env.paths.dnsConfig), true);
    fs.rmSync(env.paths.dnsModes);
    assert.equal((await call({ op: "dns-disconnect" })).response.ok, true);
    assert.equal(fs.existsSync(env.paths.dnsConfig), false);
  });

  it("backup-disconnect: kredensial dihapus, cadangan dan kunci publik tetap; menghubungkan lagi tidak memerlukan kunci baru", async () => {
    addApp("words");
    configureBackup();
    const config = /** @type {import("../lib/backup.js").BackupConfig} */ (readBackupConfig(env.paths));
    writeBackupConfig(env.paths, { ...config, includeEnv: false, retention: { ...DEFAULT_RETENTION, daily: 3 } });
    const s3 = fakeS3();
    s3.objects.set(BACKUP_KEY, Buffer.from("isi"));
    const extra = { s3: () => s3.client };
    const { response, fake } = await call({ op: "backup-disconnect", actor: "budi" }, undefined, extra);
    assert.deepEqual(response, { ok: true, data: { ok: true } });
    assert.deepEqual(fake.logs, ["[agent] backup-disconnect oleh budi"]);
    assert.equal(fs.existsSync(env.paths.backupConfig), false);
    assert.deepEqual([...s3.objects.keys()], [BACKUP_KEY]);
    const kept = read(env.paths.backupKept);
    for (const value of [SECRET, STORAGE.accessKeyId, STORAGE.bucket]) assert.ok(!kept.includes(value), value);
    assert.equal(fs.statSync(env.paths.backupKept).mode & 0o777, 0o600);
    assert.deepEqual((await call({ op: "backup-status" })).response.data, { configured: false, publicKey: config.publicKey });
    assert.equal((await call({ op: "list" })).response.data[0].backup, null, "panel tidak memperingatkan cadangan yang terlambat");

    // Timer malam tetap menyala: unitnya tidak gagal.
    const night = fakeSystem();
    assert.equal(await main(["backup-run"], { paths: env.paths, sys: night.sys }), 0);
    assert.match(night.logs.join("\n"), /belum diatur.*dilewati/);

    // Memutuskan dua kali tidak menghilangkan kuncinya.
    assert.equal((await call({ op: "backup-disconnect" })).response.ok, true);
    assert.equal((await call({ op: "backup-setup", storage: STORAGE, publicKey: null }, undefined, extra)).response.ok, true);
    const again = readBackupConfig(env.paths);
    assert.deepEqual([again?.publicKey, again?.includeEnv, again?.retention.daily], [config.publicKey, false, 3]);
    assert.equal(fs.existsSync(env.paths.backupKept), false);

    // Sebagian rusak: kunci publik yang masih sah ikut dipertahankan.
    fs.writeFileSync(env.paths.backupConfig, JSON.stringify({ publicKey: config.publicKey, retention: null }));
    assert.equal((await call({ op: "backup-disconnect" })).response.ok, true);
    assert.deepEqual((await call({ op: "backup-status" })).response.data, { configured: false, publicKey: config.publicKey });
    fs.rmSync(env.paths.backupKept);
    fs.writeFileSync(env.paths.backupConfig, JSON.stringify({ publicKey: "spb-pub-rusak" }));
    assert.equal((await call({ op: "backup-disconnect" })).response.ok, true);
    assert.equal(fs.existsSync(env.paths.backupKept), false);
    // Pengaturan yang rusak tetap dapat diputuskan.
    fs.writeFileSync(env.paths.backupConfig, "{rusak");
    assert.equal((await call({ op: "backup-disconnect" })).response.ok, true);
    assert.deepEqual((await call({ op: "backup-status" })).response.data, { configured: false });
  });

  it("memutuskan ditolak selama pekerjaan atau pencadangan memakai kredensialnya", async () => {
    configureDns();
    configureBackup();
    const kept = () => [env.paths.dnsConfig, env.paths.backupConfig].map((file) => fs.existsSync(file));
    for (const [op, types] of /** @type {[string, string[]][]} */ ([
      ["dns-disconnect", ["dns-sync", "dns-origin", "app-remove"]],
      ["backup-disconnect", ["backup-now", "backup-verify", "backup-restore", "db-backup", "db-verify", "db-restore", "db-remove"]],
    ])) {
      for (const type of types) {
        running(type);
        const { response, log } = await call({ op });
        assert.deepEqual([response, log], [{ ok: false, error: `Pekerjaan lain sedang berjalan: ${type}` }, ""]);
        assert.deepEqual(kept(), [true, true]);
      }
    }
    running("runtime-add");
    // Cadangan malam dan terminal tidak tercatat sebagai pekerjaan, tetapi memegang kunci pencadangan.
    const free = holdLock(env.paths.backupLock, "backup");
    assert.match(String((await call({ op: "backup-disconnect" })).response.error), /pencadangan.*sedang berjalan/);
    assert.deepEqual(kept(), [true, true]);
    free();
    for (const op of ["dns-disconnect", "backup-disconnect"]) assert.equal((await call({ op })).response.ok, true, op);
    assert.deepEqual(kept(), [false, false]);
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
    assert.deepEqual(await ask(["--admin"], request), { ok: false, error: "aplikasi tidak terdaftar" });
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

describe("explained failures and builds", () => {
  /** The clock of fakeSystem: GitHub refuses a server whose clock is wrong. */
  const NOW = fakeSystem().sys.now().getTime();
  /** ISO, minutes after NOW. @param {number} minutes */
  const at = (minutes) => new Date(NOW + minutes * 60_000).toISOString();
  const sys = () => ({ ...fakeSystem().sys, now: () => new Date(NOW) });
  /** @param {string} id @param {number} minutes @param {object} [over] */
  const failure = (id, minutes, over = {}) => ({
    id, at: at(minutes), source: /** @type {const} */ ("server"), sha: "abcdef1234", title: "Ubah harga", branch: null, run: null, step: null,
    rule: "ssh-key-refused", values: {}, evidence: [`baris ${id}`], count: 1, ...over,
  });
  const run = { id: 7, attempt: 1, url: "https://github.com/contoh/words/actions/runs/7" };
  const build = { ...run, status: /** @type {const} */ ("failed"), sha: "abcdef1234", title: null, startedAt: at(1) };

  /** App "words", registered at NOW, with these records. @param {ReturnType<typeof failure>[]} entries */
  async function withFailures(entries) {
    addApp("words");
    const { registration } = appPaths(env.paths, "words");
    fs.writeFileSync(registration, JSON.stringify({ ...JSON.parse(read(registration)), registered_at: at(0) }));
    await updateFailures({ paths: env.paths, sys: sys() }, "words", () => ({ build, entries }));
  }
  /** Link "words" to a repository of a connected GitHub. */
  async function linked() {
    const github = fakeGithub({ now: () => new Date(NOW), installations: [fakeInstallation([fakeRepo(7, "contoh/words")])] });
    const extra = { fetch: github.fetch };
    const { state } = (await call({ op: "github-start", owner: null, returnUrl: "https://panel.example.com/github/callback" }, undefined, extra)).response.data;
    assert.equal((await call({ op: "github-finish", code: github.newCode(), state }, undefined, extra)).response.ok, true);
    writeAppOrigin(env.paths, "words", { repo: { id: 7, fullName: "contoh/words" } });
    return github;
  }

  it("status has all of them, newest first; list and status have the open one without evidence", async () => {
    await withFailures([failure("lama", 1), failure("baru", 2, { source: "github", run, step: "Build", branch: "main", count: 3 })]);
    const status = (await call({ op: "status", name: "words" })).response.data;
    assert.deepEqual(status.failures.map((/** @type {any} */ { id, evidence }) => [id, evidence]), [["baru", ["baris baru"]], ["lama", ["baris lama"]]]);
    const { evidence: _, ...open } = status.failures[0];
    assert.deepEqual(status.failure, open);
    assert.deepEqual([open.known, open.count, open.commitTitle, open.run, open.action], [true, 3, "Ubah harga", run, { kind: "github-link", value: null, manager: false }]);
    assert.deepEqual(status.build, build);
    const [listed] = (await call({ op: "list" })).response.data;
    assert.deepEqual([listed.failure, listed.build, "failures" in listed], [open, build, false]);
  });

  it("a version that works closes it: failure is null and the list of failures stays", async () => {
    await withFailures([failure("lama", 1)]);
    const { state } = appPaths(env.paths, "words");
    const ok = { release: "r2", sha: "abcdef9", at: at(5), result: "ok" };
    fs.writeFileSync(state, JSON.stringify({ ...JSON.parse(read(state)), history: [ok] }));
    const status = (await call({ op: "status", name: "words" })).response.data;
    assert.deepEqual([status.failure, status.failures.length], [null, 1]);
    assert.equal((await call({ op: "app-build", name: "words" })).response.data.failure, null);
  });

  it("an app without records: null, null and an empty list; also with a broken file", async () => {
    addApp("words");
    for (const text of [null, "{broken", "null"]) {
      if (text !== null) fs.writeFileSync(appPaths(env.paths, "words").failures, text);
      const status = (await call({ op: "status", name: "words" })).response.data;
      assert.deepEqual([status.failure, status.build, status.failures], [null, null, []]);
      assert.deepEqual((await call({ op: "app-build", name: "words" })).response, { ok: true, data: { build: null, failure: null, refused: false } });
    }
  });

  it("app-build asks GitHub now, and answers with what is stored when that does not work", async () => {
    await withFailures([failure("lama", 1)]);
    const github = await linked();
    github.requests.length = 0;
    const known = { build, failure: (await call({ op: "status", name: "words" })).response.data.failures[0] };
    const refuse = (/** @type {number} */ status) => /** @type {typeof fetch} */ (async () => Response.json({ message: "Bad credentials" }, { status }));
    // refused: GitHub said no, so asking again soon makes no sense. Not when it could not be reached.
    for (const [fetch, refused] of /** @type {const} */ ([[offline, false], [refuse(500), false], [refuse(401), true], [refuse(403), true], [refuse(429), true]])) {
      const { response } = await call({ op: "app-build", name: "words" }, undefined, { fetch });
      assert.deepEqual(response, { ok: true, data: { ...known, refused } });
    }
    // The run that is stored is not there any more, and has ended: nothing new.
    assert.deepEqual((await call({ op: "app-build", name: "words" }, undefined, { fetch: github.fetch })).response, { ok: true, data: { ...known, refused: false } });
    assert.ok(github.requests.some(({ path }) => path === "/repositories/7/actions/workflows/deploy.yml/runs"));
  });

  it("app-build with ask: false does not go to GitHub", async () => {
    await withFailures([failure("lama", 1)]);
    const github = await linked();
    github.requests.length = 0;
    const { data } = (await call({ op: "app-build", name: "words", ask: false }, undefined, { fetch: github.fetch })).response;
    assert.deepEqual([data.build, data.failure.id, data.refused], [build, "lama", false]);
    assert.deepEqual(github.requests, []);
  });

  it("app-build: a log that is not there yet is no refusal, so the explanation is not late", async () => {
    await withFailures([]);
    const github = await linked();
    const contents = github.contents(7);
    contents.push({ ".github/workflows/deploy.yml": callerWorkflow("main") });
    const time = at(2);
    contents.runs.push({ id: 9, html_url: "https://github.com/contoh/words/actions/runs/9", status: "completed", conclusion: "failure", event: "push", head_branch: "main", head_sha: contents.refs.get("main"), head_repository: { id: 7 }, run_started_at: time, updated_at: time });
    contents.jobs[9] = [{ id: 90, name: "deploy", conclusion: "failure", steps: [] }];
    const { data } = (await call({ op: "app-build", name: "words" }, undefined, { fetch: github.fetch })).response;
    assert.ok(github.requests.some(({ path }) => path === "/repositories/7/actions/jobs/90/logs"));
    assert.deepEqual([data.failure, data.refused], [null, false]);
  });

  it("app-build: the reason of an unexpected error is in the journal only", async () => {
    await withFailures([]);
    const github = await linked();
    const contents = github.contents(7);
    contents.push({ ".github/workflows/deploy.yml": callerWorkflow("main") });
    const time = at(2);
    contents.runs.push({ id: 9, html_url: "https://github.com/contoh/words/actions/runs/9", status: "in_progress", conclusion: null, event: "push", head_branch: "main", head_sha: contents.refs.get("main"), head_repository: { id: 7 }, run_started_at: time, updated_at: time });
    // It cannot be written.
    const { failures } = appPaths(env.paths, "words");
    fs.rmSync(failures);
    fs.mkdirSync(failures);
    const { response, log } = await call({ op: "app-build", name: "words" }, undefined, { fetch: github.fetch });
    assert.deepEqual(response, { ok: true, data: { build: null, failure: null, refused: false } });
    assert.match(log, /^\[agent\] error app-build words: E/m);
  });

  it("app-build: an app that goes to another space meanwhile does not exist for the caller any more", async () => {
    await withFailures([failure("lama", 1)]);
    const github = await linked();
    const { registration } = appPaths(env.paths, "words");
    const moving = /** @type {typeof fetch} */ (async (input, init) => {
      fs.writeFileSync(registration, JSON.stringify({ ...JSON.parse(read(registration)), space: "slain1" }));
      return github.fetch(input, init);
    });
    const { response } = await call({ op: "app-build", name: "words", spaces: ["main"] }, undefined, { fetch: moving });
    assert.deepEqual(response, { ok: false, code: "not-found", error: "aplikasi tidak ditemukan" });
  });

  it("builds-watch looks at all spaces with GitHub, and says what went wrong per space", async () => {
    await withFailures([]);
    assert.deepEqual((await call({ op: "builds-watch", spaces: "*" })).response, { ok: true, data: [] });
    const github = await linked();
    assert.deepEqual((await call({ op: "builds-watch", spaces: "*" }, undefined, { fetch: github.fetch })).response.data, [{ space: "main", problem: null }]);
    const [{ space, problem }] = (await call({ op: "builds-watch", spaces: "*" })).response.data;
    assert.equal(space, "main");
    assert.equal(typeof problem, "string");
    assert.deepEqual((await call({ op: "builds-watch", spaces: ["main"] })).response, { ok: false, error: "operasi ini hanya untuk pengelola server" });
  });
});
