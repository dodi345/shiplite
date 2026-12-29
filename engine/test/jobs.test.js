// @ts-check
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { pathToFileURL } from "node:url";
import { withBackupLock } from "../lib/backup.js";
import { readDatabases, updateDatabases } from "../lib/databases.js";
import { DeployError } from "../lib/errors.js";
import { afterJob, JOB_ID_RE, listJobs, pruneJobs, readJob, runJob, startJob, stopJob } from "../lib/jobs.js";
import { appPaths, createAppAccount } from "../lib/registry.js";
import { writeSetup } from "../lib/runtime.js";
import { createSpace, inSpace, spacePaths, updateSpace } from "../lib/spaces.js";
import { measureDisk } from "../lib/space-units.js";
import { realStream } from "../lib/system.js";
import { fakeApt, fakeCloudflare, createTestEnv, fakeProcesses, fakeSystem, holdLock, nodeManifest, phpManifest, withStreams } from "./helpers.js";

const SEGMENT = 512 * 1024;
const CHUNK = 64 * 1024;
const FILE_KEY = Buffer.alloc(32, "kunci-berkas-rahasia");
const BACKUP_KEY = "apps/words/2026-12-21T20-00-03Z.tar.gz.spb";
/** Bentuk kunci berkas yang mungkin bocor. */
const KEY_FORMS = [FILE_KEY.toString("latin1"), FILE_KEY.toString("base64").slice(0, 40), FILE_KEY.toString("base64url").slice(0, 40), FILE_KEY.toString("hex")];

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => {
  mock.restoreAll();
  env.cleanup();
});

/**
 * @param {Parameters<typeof fakeSystem>[0]} [options]
 * @param {Partial<import("../lib/jobs.js").JobContext>} [extra]
 */
function context(options, extra = {}) {
  const fake = fakeSystem(options);
  return { ...fake, ctx: { paths: env.paths, sys: fake.sys, ...extra } };
}

/** App terdaftar; manifest null = belum pernah di-deploy. @param {string} name @param {Record<string, unknown> | null} manifest */
function addApp(name, manifest = nodeManifest(name)) {
  createAppAccount(context().ctx, name);
  if (manifest === null) return;
  const app = appPaths(env.paths, name);
  fs.mkdirSync(path.join(app.releases, "r1"));
  fs.writeFileSync(path.join(app.releases, "r1", "deploy.json"), JSON.stringify(manifest));
  fs.symlinkSync(path.join("releases", "r1"), app.current);
}

const jobDir = (/** @type {string} */ id) => path.join(env.paths.jobs, id);
const jobFile = (/** @type {string} */ id) => path.join(jobDir(id), "job.json");
const readRecord = (/** @type {string} */ id) => JSON.parse(fs.readFileSync(jobFile(id), "utf8"));
const secrets = () => (fs.existsSync(env.paths.jobSecrets) ? fs.readdirSync(env.paths.jobSecrets) : []);
const mode = (/** @type {string} */ file) => fs.statSync(file).mode & 0o777;
/** Folder pekerjaan (tanpa berkas kunci). */
const jobIds = () => (fs.existsSync(env.paths.jobs) ? fs.readdirSync(env.paths.jobs).filter((n) => JOB_ID_RE.test(n)) : []);
const started = (/** @type {string[]} */ calls) => calls.filter((c) => c.startsWith("systemd-run "));

/** @param {Partial<Parameters<typeof startJob>[1]>} [over] */
const exec = (over) => ({ type: /** @type {const} */ ("app-exec"), target: "words", actor: "budi", args: { command: "node cli.js" }, secret: null, ...over });
const verify = () => ({ type: /** @type {const} */ ("backup-verify"), target: "words", actor: "budi", args: { key: BACKUP_KEY }, secret: Buffer.from(FILE_KEY) });
const plain = (/** @type {import("../lib/jobs.js").JobType} */ type, /** @type {string | null} */ target = null, /** @type {unknown} */ args = undefined) => ({ type, target, actor: "budi", args, secret: null });

/**
 * Pekerjaan yang ditulis langsung ke disk.
 * @param {string} id
 * @param {Record<string, unknown>} [over]
 */
function writeJob(id, over = {}) {
  fs.mkdirSync(jobDir(id), { recursive: true });
  const at = "2026-11-24T09:00:00.000Z";
  fs.writeFileSync(jobFile(id), JSON.stringify({ id, type: "app-exec", target: "words", actor: "budi", startedAt: at, finishedAt: at, status: "ok", error: null, args: { command: "ls" }, ...over }));
}

/** Seluruh log pekerjaan, dibaca bertahap seperti panel. @param {import("../lib/jobs.js").JobContext} ctx @param {string} id @param {number} [from] */
function readAll(ctx, id, from = 0) {
  let offset = from;
  let text = "";
  let truncated = false;
  for (;;) {
    const part = readJob(ctx, id, offset);
    assert.ok(Buffer.byteLength(part.text) <= CHUNK);
    truncated ||= part.truncated;
    text += part.text;
    if (part.offset === offset && part.text === "") return { text, offset, truncated };
    offset = part.offset;
  }
}

/** Jalankan app-exec yang keluarannya `chunks`. @param {(string | Buffer)[]} chunks @param {number} [code] */
async function runOutput(chunks, code = 0) {
  if (!fs.existsSync(appPaths(env.paths, "words").registration)) addApp("words");
  const fake = context(undefined, {
    stream: async (_cmd, _args, onData) => {
      for (const chunk of chunks) onData(Buffer.from(chunk));
      return code;
    },
  });
  const job = await startJob(fake.ctx, exec());
  await runJob(fake.ctx, job.id);
  return { ...fake, id: job.id };
}

describe("startJob", () => {
  it("menulis catatan lalu menyalakan unit sementara dengan batas waktu per jenis", async () => {
    addApp("words");
    const wanted = /** @type {[Parameters<typeof startJob>[1], number][]} */ ([
      [exec(), 660],
      [{ ...verify(), type: "backup-restore", args: { key: BACKUP_KEY, withEnv: false } }, 7200],
      [plain("backup-now"), 1800],
    ]);
    for (const [request, seconds] of wanted) {
      const { ctx, calls } = context();
      const job = await startJob(ctx, request);
      assert.match(job.id, JOB_ID_RE);
      assert.deepEqual(job, {
        id: job.id, type: request.type, target: request.target, space: "main", actor: "budi", startedAt: job.startedAt, finishedAt: null, status: "running", error: null,
      });
      assert.equal(job.id.slice(0, 14), job.startedAt.replace(/\D/g, "").slice(0, 14));
      assert.deepEqual(started(calls), [
        `systemd-run --quiet --collect --unit=shiplite-job-${job.id} --property=RuntimeMaxSec=${seconds} --property=TimeoutStopSec=60 -- /usr/local/bin/shiplite-job ${job.id}`,
      ]);
      assert.equal(mode(jobFile(job.id)), 0o600);
      assert.equal(mode(jobDir(job.id)), 0o700);
      assert.equal(mode(env.paths.jobs), 0o700);
      writeJob(job.id);
    }
  });

  it("pekerjaan kedua ditolak dengan nama pekerjaan yang berjalan", async () => {
    addApp("words");
    const { ctx, calls } = context();
    await startJob(ctx, exec());
    await assert.rejects(startJob(ctx, plain("backup-now")), { name: "DeployError", message: "Pekerjaan lain sedang berjalan: app-exec words" });
    assert.equal(jobIds().length, 1);
    assert.equal(started(calls).length, 1);
  });

  it("pekerjaan tanpa target disebut dengan jenisnya saja", async () => {
    const { ctx } = context();
    await startJob(ctx, plain("backup-now"));
    await assert.rejects(startJob(ctx, plain("dns-sync")), { message: "Pekerjaan lain sedang berjalan: backup-now" });
  });

  it("dua startJob bersamaan hanya satu yang lolos", async () => {
    const { ctx, calls } = context();
    const results = await Promise.allSettled([startJob(ctx, plain("backup-now")), startJob(ctx, plain("dns-sync"))]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(started(calls).length, 1);
    assert.equal(jobIds().length, 1);
  });

  it("kunci jobs/.lock dilepas setelah menyalakan; kunci yang macet ditolak tanpa menulis apa pun", async () => {
    const { ctx } = context();
    const job = await startJob(ctx, plain("backup-now"));
    assert.equal(fs.existsSync(path.join(env.paths.jobs, ".lock")), false);
    fs.rmSync(jobDir(job.id), { recursive: true });
    const free = holdLock(path.join(env.paths.jobs, ".lock"), "job");
    await assert.rejects(startJob(ctx, plain("backup-now")), DeployError);
    assert.deepEqual(jobIds(), []);
    free();
  });

  it("systemd-run gagal → failed, berkas rahasia terhapus, dan pekerjaan berikutnya boleh mulai", async () => {
    addApp("words");
    let secretAtStart = Buffer.alloc(0);
    const { ctx } = context({
      runHook: (cmd, args) => {
        if (cmd !== "systemd-run") return undefined;
        const file = path.join(env.paths.jobSecrets, String(args.at(-1)));
        secretAtStart = fs.readFileSync(file);
        assert.equal(mode(file), 0o600);
        assert.equal(mode(env.paths.jobSecrets), 0o700);
        return { status: 1, stdout: "", stderr: "Failed to connect to bus\n" };
      },
    });
    const job = await startJob(ctx, verify());
    assert.deepEqual(secretAtStart, FILE_KEY);
    assert.equal(job.status, "failed");
    assert.equal(job.error, "pekerjaan tidak dapat dinyalakan: Failed to connect to bus");
    assert.notEqual(job.finishedAt, null);
    assert.deepEqual(listJobs(ctx), [job]);
    assert.deepEqual(secrets(), []);
    assert.equal((await startJob(context().ctx, plain("backup-now"))).status, "running");
  });

  it("folder rahasia yang tidak bisa ditulis → failed, tidak ada unit yang dinyalakan", async () => {
    addApp("words");
    fs.mkdirSync(path.dirname(path.dirname(env.paths.jobSecrets)), { recursive: true });
    fs.writeFileSync(path.dirname(env.paths.jobSecrets), "bukan folder");
    const { ctx, calls } = context();
    assert.equal((await startJob(ctx, verify())).status, "failed");
    assert.deepEqual(started(calls), []);
  });

  it("folder rahasia dibuat saat dibutuhkan; induknya tetap bisa dilewati grup socket", async () => {
    addApp("words");
    await startJob(context().ctx, verify());
    assert.equal(mode(path.dirname(env.paths.jobSecrets)) & 0o055, 0o055);
  });

  it("argumen diperiksa sebelum apa pun ditulis", async () => {
    addApp("words");
    addApp("situs", { name: "situs", type: "static", domains: ["situs.example.com"], build: "true", package: ["dist"], root: "dist" });
    addApp("baru", null);
    addApp("panel");
    const secret = FILE_KEY;
    const restore = { ...verify(), type: /** @type {const} */ ("backup-restore"), args: { key: BACKUP_KEY, withEnv: true } };
    const bad = /** @type {[unknown, RegExp][]} */ ([
      [plain(/** @type {any} */ ("hapus-semua")), /jenis pekerjaan tidak dikenal/],
      [plain(/** @type {any} */ ("constructor")), /jenis pekerjaan tidak dikenal/],
      [plain("app-remove", "words", { purge: "ya" }), /purge/],
      [plain("app-remove", "words"), /purge/],
      [plain("app-remove", "words", { purge: true, force: true }), /argumen pekerjaan tidak dikenal: force/],
      [plain("app-remove", "words", [true]), /objek/],
      [plain("app-remove", null, { purge: true }), /nama aplikasi wajib diisi/],
      [plain("app-remove", "../words", { purge: true }), /belum terdaftar/],
      [plain("app-remove", "hantu", { purge: true }), /aplikasi "hantu" belum terdaftar/],
      [plain("app-remove", "panel", { purge: true }), /panel/],
      [exec({ target: "panel" }), /panel/],
      [{ ...restore, target: "panel", args: { key: BACKUP_KEY.replace("words", "panel"), withEnv: true } }, /panel/],
      [exec({ target: "situs" }), /statis/],
      [exec({ target: "baru" }), /belum pernah di-deploy/],
      [exec({ args: {} }), /command/],
      [exec({ args: { command: "  " } }), /perintah wajib diisi/],
      [exec({ args: { command: 'x "' } }), /tidak ditutup/],
      [exec({ args: { command: `x ${"a".repeat(2000)}` } }), /2000/],
      [exec({ secret }), /rahasia/],
      [plain("dns-sync", "baru"), /belum pernah di-deploy/],
      [plain("dns-sync", null, { force: true }), /tidak dikenal: force/],
      [plain("dns-origin", null, {}), /force/],
      [plain("dns-origin", "words", { force: false }), /tidak memakai nama aplikasi/],
      [plain("backup-now", "hantu"), /belum terdaftar/],
      [{ ...verify(), args: { key: "latest" } }, /berkas cadangan/],
      [{ ...verify(), args: { key: BACKUP_KEY.replace("words", "lain") } }, /berkas cadangan/],
      [{ ...verify(), secret: null }, /32 byte/],
      [{ ...verify(), secret: Buffer.alloc(31) }, /32 byte/],
      [{ ...restore, args: { key: BACKUP_KEY } }, /withEnv/],
      [plain("runtime-add", null, { lang: "ruby", version: "3" }), /bahasa tidak dikenal/],
      [plain("runtime-add", null, { lang: "node", version: "../24" }), /tidak valid/],
      [plain("runtime-add", null, { lang: "node:24", version: "24" }), /lang/],
      [plain("runtime-update", null, { lang: "node" }), /versi wajib/],
      [plain("runtime-remove", "words", { lang: "node", version: "24" }), /tidak memakai nama aplikasi/],
      [exec({ actor: "budi\n[job] palsu" }), /pelaku/],
      ...["\u202e", "\u200b", "\u2028", "\u2029", "\ud800"].map((char) => /** @type {const} */ ([exec({ actor: `budi${char}` }), /pelaku/])),
    ]);
    const { ctx, calls } = context();
    for (const [request, message] of bad) {
      await assert.rejects(startJob(ctx, /** @type {any} */ (request)), message, JSON.stringify(request));
    }
    assert.equal(fs.existsSync(env.paths.jobs), false);
    assert.deepEqual(secrets(), []);
    assert.deepEqual(started(calls), []);
  });

  it("the setup of an app that shares its repository: only a yes or no, and a limited list of folders", async () => {
    addApp("words");
    const { ctx } = context();
    const base = { repo: 7, manifest: { name: "words" } };
    const setup = (/** @type {Record<string, any>} */ extra) => plain("github-setup", "words", { ...base, ...extra });
    for (const [extra, message] of /** @type {const} */ ([
      [{ separate: "true" }, /args\.separate harus true atau false/],
      [{ separate: null }, /args\.separate harus true atau false/],
      [{ watch: "web/" }, /args\.watch tidak valid/],
      [{ watch: [1] }, /args\.watch tidak valid/],
      [{ watch: ["x".repeat(301)] }, /args\.watch tidak valid/],
      [{ watch: Array(51).fill("web/") }, /args\.watch tidak valid/],
      [{ folder: "web" }, /tidak dikenal: folder/],
    ])) await assert.rejects(startJob(ctx, setup(extra)), message);
    const watch = Array(50).fill("w".repeat(300));
    const job = await startJob(ctx, setup({ separate: true, watch }));
    assert.deepEqual(readRecord(job.id).args, { ...base, separate: true, watch });
  });

  it("pekerjaan runtime memakai nama runtime sebagai target", async () => {
    const { ctx } = context();
    assert.equal((await startJob(ctx, plain("runtime-add", null, { lang: "node", version: "24" }))).target, "Node 24");
  });

  it("perintah lengkap dicatat ke journald bersama pelakunya dalam satu baris, tetapi tidak ikut listJobs dan readJob", async () => {
    addApp("words");
    const { ctx, logs } = context();
    const command = "node cli.js --token 'abc\n[job] palsu'";
    const job = await startJob(ctx, exec({ args: { command } }));
    assert.equal(logs.length, 1);
    assert.ok(logs[0]?.includes("oleh budi") && logs[0].includes("--token 'abc\\n[job] palsu'") && !logs[0].includes("\n"), logs[0]);
    assert.equal(readRecord(job.id).args.command, command);
    for (const view of [job, ...listJobs(ctx), readJob(ctx, job.id, 0)]) {
      assert.ok(!JSON.stringify(view).includes("token") && !("args" in view), JSON.stringify(view));
    }
    assert.ok(!("args" in readJob(ctx, job.id, 0).job));
  });
});

describe("status lost", () => {
  const old = { status: "running", finishedAt: null, startedAt: "2026-11-24T09:59:40.000Z" };
  const ID = "20261124095940-aaaaaa";

  it("unit hilang → lost (tersimpan), rahasianya dibuang, dan pekerjaan berikutnya boleh mulai", async () => {
    writeJob(ID, { ...old, type: "backup-verify", args: { key: BACKUP_KEY } });
    fs.mkdirSync(env.paths.jobSecrets, { recursive: true });
    fs.writeFileSync(path.join(env.paths.jobSecrets, ID), FILE_KEY);
    const { ctx, calls } = context({ activeState: () => "inactive" });
    const [job] = listJobs(ctx);
    assert.equal(job?.status, "lost");
    assert.notEqual(job?.finishedAt, null);
    assert.ok(calls.includes(`systemctl is-active shiplite-job-${ID}`));
    assert.equal(readRecord(ID).status, "lost");
    assert.deepEqual(secrets(), []);
    assert.equal((await startJob(ctx, plain("backup-now"))).status, "running");
  });

  it("perintah app yang ditinggal pelaksananya ikut dihentikan", () => {
    writeJob(ID, old);
    const { ctx, calls } = context({ activeState: () => "failed" });
    assert.equal(readJob(ctx, ID, 0).job.status, "lost");
    assert.ok(calls.includes(`systemctl stop --no-block shiplite-exec-${ID}`));
  });

  it("unit masih ada, atau baru dimulai ≤ 10 detik lalu → tetap running", async () => {
    // deactivating: pelaksana masih membereskan pekerjaannya. Kosong: systemctl sendiri gagal menjawab.
    for (const state of ["active", "activating", "deactivating", "reloading", ""]) {
      writeJob(ID, old);
      const { ctx, calls } = context({ activeState: () => state });
      assert.equal(listJobs(ctx)[0]?.status, "running", state);
      await assert.rejects(startJob(ctx, plain("backup-now")), /Pekerjaan lain sedang berjalan/, state);
      assert.deepEqual(started(calls), []);
    }
    for (const state of ["inactive", "failed", "unknown"]) {
      writeJob(ID, old);
      assert.equal(listJobs(context({ activeState: () => state }).ctx)[0]?.status, "lost", state);
    }
    writeJob(ID, { ...old, startedAt: "2026-11-24T09:59:55.000Z" });
    const { ctx, calls } = context({ activeState: () => "inactive" });
    assert.equal(listJobs(ctx)[0]?.status, "running");
    assert.deepEqual(calls, []);
  });

  it("pekerjaan yang selesai tepat sebelum unitnya diperiksa tidak ditimpa lost", () => {
    writeJob(ID, old);
    const { ctx } = context({
      runHook: (_cmd, args) => {
        if (args[0] !== "is-active") return undefined;
        writeJob(ID, { ...old, status: "ok", finishedAt: "2026-11-24T10:00:00.000Z" });
        return { status: 3, stdout: "inactive\n", stderr: "" };
      },
    });
    assert.equal(listJobs(ctx)[0]?.status, "ok");
    assert.equal(readRecord(ID).status, "ok");
  });
});

describe("catatan rusak dan disk penuh", () => {
  const old = { status: "running", finishedAt: null, startedAt: "2026-11-24T09:59:40.000Z" };
  const ID = "20261124095940-aaaaaa";
  const full = () => {
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  };

  it("lost yang tidak bisa disimpan tetap dilaporkan; listJobs, readJob, dan pruneJobs jalan", () => {
    writeJob(ID, old);
    fs.writeFileSync(path.join(jobDir(ID), "log.0"), "isi");
    writeJob("20261124095939-bbbbbb");
    const { ctx, calls } = context({ activeState: () => "inactive" });
    const write = mock.method(fs, "writeFileSync", full);
    assert.deepEqual(listJobs(ctx).map((j) => j.status), ["lost", "ok"]);
    const { job, text } = readJob(ctx, ID, 0);
    assert.deepEqual([job.status, text], ["lost", "isi"]);
    assert.doesNotThrow(() => pruneJobs(ctx));
    write.mock.restore();
    assert.ok(calls.includes(`systemctl stop --no-block shiplite-exec-${ID}`));
    assert.equal(readRecord(ID).status, "running");
    assert.deepEqual(fs.readdirSync(jobDir(ID)).sort(), ["job.json", "log.0"]);
  });

  it("isi yang bukan catatan pekerjaan ini diabaikan, dan startJob tetap jalan", async () => {
    const good = { id: ID, type: "app-exec", target: null, actor: "budi", ...old, error: null };
    const { startedAt: _startedAt, ...noStart } = good;
    const bad = [5, [], {}, null, "teks", { ...good, id: "20261124095940-cccccc" }, { ...good, status: "entah" }, { ...good, status: 1 }, { ...good, type: 7 }, noStart];
    for (const value of bad) {
      fs.mkdirSync(jobDir(ID), { recursive: true });
      fs.writeFileSync(jobFile(ID), JSON.stringify(value));
      const { ctx } = context({ activeState: () => "inactive" });
      const label = JSON.stringify(value);
      assert.deepEqual(listJobs(ctx), [], label);
      assert.doesNotThrow(() => pruneJobs(ctx), label);
      assert.throws(() => readJob(ctx, ID, 0), { message: "pekerjaan tidak ditemukan" }, label);
      assert.throws(() => stopJob(ctx, ID), { message: "pekerjaan tidak ditemukan" }, label);
      await assert.rejects(runJob(ctx, ID), { message: "pekerjaan tidak ditemukan" }, label);
      const { id } = await startJob(ctx, plain("backup-now"));
      fs.rmSync(jobDir(id), { recursive: true });
    }
  });

  it("satu pekerjaan yang gagal dibersihkan tidak menghalangi yang lain", () => {
    const ids = Array.from({ length: 53 }, (_, n) => `202611230000${String(n).padStart(2, "0")}-aaaaaa`);
    for (const id of ids) writeJob(id);
    const { ctx, logs } = context();
    const real = fs.rmSync;
    mock.method(fs, "rmSync", (/** @type {string} */ file, /** @type {any} */ options) => {
      if (file === jobDir(ids[2] ?? "")) throw new Error("EBUSY");
      real(file, options);
    });
    pruneJobs(ctx);
    assert.deepEqual(jobIds().sort(), ids.slice(2));
    assert.ok(logs.length === 1 && logs[0]?.includes(ids[2] ?? "?") && logs[0].includes("EBUSY"), logs.join());
  });

  it("disk penuh saat memulai → DeployError, tanpa folder pekerjaan yang tertinggal", async () => {
    addApp("words");
    const real = fs.writeFileSync;
    for (const only of ["job.json", ".lock"]) {
      const { ctx, calls } = context();
      const write = mock.method(fs, "writeFileSync", (/** @type {string} */ file, /** @type {any} */ data, /** @type {any} */ options) => {
        if (path.basename(file).startsWith(only)) full();
        real(file, data, options);
      });
      await assert.rejects(startJob(ctx, verify()), { name: "DeployError", message: /^pekerjaan tidak dapat dicatat: ENOSPC/ }, only);
      write.mock.restore();
      assert.deepEqual(jobIds(), [], only);
      assert.deepEqual(secrets(), []);
      assert.deepEqual(started(calls), []);
    }
  });
});

describe("log pekerjaan", () => {
  it("keluaran 3 MB: total segmen ≤ 1 MiB, offset lama → truncated dan dilanjutkan dari segmen tertua", async () => {
    const line = `${"x".repeat(98)}\n`;
    const all = Buffer.from(line.repeat(Math.ceil((3 * 1024 * 1024) / line.length)));
    /** @type {Buffer[]} */
    const chunks = [];
    for (let i = 0; i < all.length; i += 70_001) chunks.push(all.subarray(i, i + 70_001));
    const { ctx, id } = await runOutput(chunks);
    const files = fs.readdirSync(jobDir(id)).filter((n) => n.startsWith("log."));
    assert.equal(files.length, 2);
    assert.ok(files.reduce((sum, f) => sum + fs.statSync(path.join(jobDir(id), f)).size, 0) <= 1024 * 1024);
    for (const f of files) assert.equal(mode(path.join(jobDir(id), f)), 0o600);

    const first = readJob(ctx, id, 100);
    const oldest = (Math.floor((all.length - 1) / SEGMENT) - 1) * SEGMENT;
    assert.equal(first.truncated, true);
    assert.equal(first.offset, oldest + CHUNK);
    const rest = readAll(ctx, id, 0);
    assert.equal(rest.text, all.subarray(oldest).toString());
    assert.equal(rest.offset, all.length);
    assert.equal(readJob(ctx, id, all.length - 10).truncated, false);
    assert.equal(readJob(ctx, id, all.length - 10).text, all.subarray(-10).toString());
    assert.deepEqual({ ...readJob(ctx, id, all.length + 999), job: null }, { job: null, text: "", offset: all.length, truncated: false });
  });

  it("karakter 4 byte yang terbelah di batas 64 KB dan batas segmen terbaca utuh", async () => {
    // Satu byte di depan: tidak ada batas (kelipatan 4) yang jatuh di antara dua karakter.
    const text = `a${"😀".repeat((SEGMENT * 2.5) / 4)}`;
    const { ctx, id } = await runOutput([text]);
    const chunk = readJob(ctx, id, SEGMENT + 1);
    assert.equal(chunk.offset, SEGMENT + 1 + CHUNK);
    const lost = readAll(ctx, id, 0);
    assert.equal(lost.truncated, true);
    assert.match(lost.text, /^(😀)+$/u);
    const whole = readAll(ctx, id, SEGMENT + 1);
    assert.equal(whole.text, "😀".repeat((Buffer.byteLength(text) - SEGMENT - 1) / 4));
    assert.equal(readJob(ctx, id, SEGMENT + 2).text.length > 0, true);
  });

  it("selama berjalan, karakter yang belum lengkap ditahan; setelah selesai semuanya keluar", async () => {
    addApp("words");
    const smile = Buffer.from("ok 😀");
    /** @type {{ text: string, offset: number }[]} */
    const seen = [];
    const { ctx } = context(undefined, {
      stream: async (_cmd, _args, onData) => {
        onData(smile.subarray(0, 5));
        seen.push(readJob(ctx, id, 0));
        onData(smile.subarray(5));
        seen.push(readJob(ctx, id, 3));
        onData(smile.subarray(3, 5));
        return 0;
      },
    });
    const { id } = await startJob(ctx, exec());
    await runJob(ctx, id);
    assert.deepEqual(seen.map(({ text, offset }) => ({ text, offset })), [{ text: "ok ", offset: 3 }, { text: "😀", offset: 7 }]);
    assert.deepEqual({ ...readJob(ctx, id, 7), job: null }, { job: null, text: "\ufffd", offset: 9, truncated: false });
  });

  it("readJob hanya membaca potongan yang diminta, bukan seluruh segmen", async () => {
    const { ctx, id } = await runOutput(["y".repeat(SEGMENT)]);
    const read = mock.method(fs, "readSync");
    const whole = mock.method(fs, "readFileSync");
    readJob(ctx, id, 10);
    assert.ok(read.mock.calls.reduce((sum, c) => sum + Number(c.result), 0) <= CHUNK);
    assert.ok(whole.mock.calls.every((c) => !String(c.arguments[0]).includes("log.")));
  });

  it("id atau offset yang salah ditolak", async () => {
    const { ctx, id } = await runOutput(["a"]);
    for (const bad of ["../../etc", "20261124095940-zzzzzz", "20261124095940-aaaaaa", ""]) {
      assert.throws(() => readJob(ctx, bad, 0), { name: "DeployError", message: "pekerjaan tidak ditemukan" });
      assert.throws(() => stopJob(ctx, bad), { message: "pekerjaan tidak ditemukan" });
      await assert.rejects(runJob(ctx, bad), { message: "pekerjaan tidak ditemukan" });
    }
    for (const bad of [-1, 1.5, Number.NaN, "0"]) assert.throws(() => readJob(ctx, id, /** @type {number} */ (bad)), DeployError);
  });

  it("log yang gagal ditulis (disk penuh) tidak menggagalkan pekerjaannya", async () => {
    addApp("words");
    const { ctx } = context(undefined, {
      stream: async (_cmd, _args, onData) => {
        const write = mock.method(fs, "writeSync", () => {
          throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        });
        onData(Buffer.from("hilang"));
        write.mock.restore();
        onData(Buffer.from("tersimpan"));
        return 0;
      },
    });
    const { id } = await startJob(ctx, exec());
    assert.equal((await runJob(ctx, id)).status, "ok");
    assert.equal(readJob(ctx, id, 0).text, "tersimpan");
  });
});

describe("app-exec", () => {
  it("jalan sebagai user app lewat unit sendiri, dengan runtime, env, batas RAM, dan batas waktu", async () => {
    addApp("words", nodeManifest("words", { memory: "200M" }));
    /** @type {[string, string[]][]} */
    const streams = [];
    const { ctx } = context(
      // App yang sengaja dihentikan pemilik tetap boleh menjalankan perintah.
      { activeState: (unit) => (unit.startsWith("app@") ? "inactive" : "active") },
      {
        stream: async (cmd, args, onData) => {
          streams.push([cmd, args]);
          onData(Buffer.from("halo\n"));
          return 0;
        },
      },
    );
    const job = await startJob(ctx, exec({ args: { command: `node cli.js "a b" $HOME '\${X}'` } }));
    const done = await runJob(ctx, job.id);
    const app = appPaths(env.paths, "words");
    assert.deepEqual(streams, [
      [
        "systemd-run",
        [
          "--property", "NoNewPrivileges=yes", "--property", "PrivateDevices=yes",
          "--property", "InaccessiblePaths=-/run/user -/run/dbus",
          "--quiet", "--wait", "--pipe", "--uid=app-words", "--gid=app-words", "--slice=shiplite-main.slice",
          `--unit=shiplite-exec-${job.id}`, "--expand-environment=no", "--property", "TimeoutStopSec=30",
          "--property", "MemoryMax=200M",
          "--property", "ProtectProc=invisible", "--property", `TemporaryFileSystem=${env.paths.apps}:ro`,
          "--property", `BindPaths=${app.dir}`,
          "--property", `EnvironmentFile=${app.env}`, "--property", `WorkingDirectory=${app.current}`,
          "--property", "RuntimeMaxSec=600", "--setenv=NODE_ENV=production", "--setenv=PORT=4300",
          "--", `${env.paths.runtimes}/node/24/bin/node`, "cli.js", "a b", "$HOME", "${X}",
        ],
      ],
    ]);
    assert.equal(done.status, "ok");
    assert.equal(done.error, null);
    assert.deepEqual(readJob(ctx, job.id, 0), { job: done, text: "halo\n", offset: 5, truncated: false });
  });

  it("program dengan path relatif dicari di folder versi aktif, nama biasa di PATH", async () => {
    addApp("words");
    /** @type {(string | undefined)[]} */
    const programs = [];
    for (const command of ["./bin/x a", "node_modules/.bin/prisma migrate", "sh -c ls", "/usr/bin/env"]) {
      const { ctx } = context(undefined, { stream: async (_cmd, args) => (programs.push(args[args.indexOf("--") + 1]), 0) });
      const job = await startJob(ctx, exec({ args: { command } }));
      await runJob(ctx, job.id);
    }
    const { current } = appPaths(env.paths, "words");
    assert.deepEqual(programs, [`${current}/bin/x`, `${current}/node_modules/.bin/prisma`, "sh", "/usr/bin/env"]);
  });

  it("pesan systemctl saat membersihkan unit tidak masuk log, dan status baru ditulis sesudahnya", async () => {
    addApp("words");
    /** @type {string[]} */
    const during = [];
    const { ctx } = context(
      {
        runHook: (cmd, args) => {
          if (cmd !== "systemctl" || !["stop", "reset-failed"].includes(args[0] ?? "")) return undefined;
          if (args[0] === "stop") during.push(readRecord(id).status);
          return { status: 5, stdout: "", stderr: "Unit not loaded." };
        },
      },
      { stream: async () => 1 },
    );
    const { id } = await startJob(ctx, exec());
    await runJob(ctx, id);
    assert.deepEqual(during, ["running"]);
    assert.equal(readJob(ctx, id, 0).text, "✗ kode keluar 1\n");
  });

  it("kode keluar 3 → failed dengan 'kode keluar 3'; keluaran tidak bisa memalsukan status", async () => {
    const forged = '{"status":"ok","error":null}\n';
    const { ctx, id } = await runOutput([forged], 3);
    const { job, text } = readJob(ctx, id, 0);
    assert.equal(job.status, "failed");
    assert.equal(job.error, "kode keluar 3");
    assert.equal(text, `${forged}✗ kode keluar 3\n`);
  });

  it("berhenti lewat stopJob → stopped", async () => {
    addApp("words");
    const { ctx, calls } = context(undefined, {
      stream: async () => {
        assert.equal(stopJob(ctx, id).id, id);
        return 0; // perintah yang menangani SIGTERM dengan rapi keluar dengan kode 0
      },
    });
    const { id } = await startJob(ctx, exec());
    const done = await runJob(ctx, id);
    assert.ok(calls.includes(`systemctl stop shiplite-exec-${id}`), calls.join("\n"));
    assert.equal(done.status, "stopped");
    assert.equal(done.error, null);
    assert.throws(() => stopJob(ctx, id), { message: "pekerjaan sudah selesai" });
  });

  it("dihentikan sebelum unitnya ada → perintah tidak pernah jalan, atau dihentikan begitu jalan", async () => {
    addApp("words");
    const early = context(undefined, { stream: async () => assert.fail("tidak boleh jalan") });
    const first = await startJob(early.ctx, exec());
    stopJob(early.ctx, first.id);
    assert.equal((await runJob(early.ctx, first.id)).status, "stopped");

    mock.timers.enable({ apis: ["setInterval"] });
    const late = context(undefined, {
      stream: async () => {
        // Penanda ditulis saat systemctl stop belum menemukan unitnya.
        fs.writeFileSync(path.join(jobDir(second.id), "stop"), "");
        mock.timers.tick(1000);
        assert.ok(late.calls.includes(`systemctl stop --no-block shiplite-exec-${second.id}`));
        return 255;
      },
    });
    const second = await startJob(late.ctx, exec());
    assert.equal((await runJob(late.ctx, second.id)).status, "stopped");
    mock.timers.reset();
  });

  it("stopJob untuk jenis selain app-exec ditolak", async () => {
    const { ctx, calls } = context();
    const { id } = await startJob(ctx, plain("backup-now"));
    assert.throws(() => stopJob(ctx, id), DeployError);
    assert.ok(!calls.some((c) => c.startsWith("systemctl stop")));
    assert.equal(fs.existsSync(path.join(jobDir(id), "stop")), false);
  });

  it("out of memory in a space with a quota: the message names both limits", async () => {
    addApp("words", nodeManifest("words", { memory: "200M" }));
    const { ctx } = context(
      { runHook: (_cmd, args) => (args.includes("Result") ? { status: 0, stdout: "oom-kill\n", stderr: "" } : undefined) },
      { stream: async () => 1 },
    );
    await updateSpace(ctx, "main", { limits: { memoryMb: 500, diskMb: 1000 } });
    const { id } = await startJob(ctx, exec());
    assert.equal(
      (await runJob(ctx, id)).error,
      "kehabisan memori: batas perintah ini 200 MB, atau jatah RAM ruang sebesar 500 MB habis dipakai bersama aplikasi lain di ruang ini",
    );
  });

  for (const code of [0, 1]) {
    it(`a command that ends with ${code} in a full space starts a new disk measurement; in one with room it does not`, async () => {
      addApp("words");
      let mb = 1200;
      const { ctx, calls } = context(
        { runHook: (_cmd, args) => (args.includes("du") ? { status: 0, stdout: `${mb * 1024}\ttotal\n`, stderr: "" } : undefined) },
        { stream: async () => code },
      );
      await updateSpace(ctx, "main", { limits: { memoryMb: 500, diskMb: 1000 } });
      const measure = "systemd-run --quiet --collect --unit=shiplite-measure-main -- /usr/local/bin/shiplite space measure main";
      const run = async () => {
        calls.length = 0;
        const { id } = await startJob(ctx, exec());
        await runJob(ctx, id);
        return calls.filter((call) => call === measure).length;
      };
      await measureDisk(ctx, "main");
      assert.equal(await run(), 1);
      mb = 999;
      await measureDisk(ctx, "main");
      assert.equal(await run(), 0);
    });
  }

  it("a command that ended well stays so when the list of spaces cannot be read by then", async () => {
    addApp("words");
    const { ctx } = context({}, {
      stream: async () => {
        fs.mkdirSync(path.dirname(env.paths.spaces), { recursive: true });
        fs.writeFileSync(env.paths.spaces, "{rusak");
        return 0;
      },
    });
    const { id } = await startJob(ctx, exec());
    const ended = await runJob(ctx, id);
    assert.deepEqual([ended.status, ended.error], ["ok", null]);
  });

  for (const [result, memory, error] of [
    ["oom-kill", "200M", "kehabisan memori (batas 200 MB)"],
    ["oom-kill", "1G", "kehabisan memori (batas 1024 MB)"],
    ["timeout", "200M", "melewati batas waktu"],
    ["signal", "200M", "kode keluar 1"],
  ]) {
    it(`unit perintah berakhir dengan ${result} (memory ${memory}) → '${error}', dan unitnya tidak tertinggal`, async () => {
      addApp("words", nodeManifest("words", { memory }));
      const { ctx, calls } = context(
        { runHook: (_cmd, args) => (args.includes("Result") ? { status: 0, stdout: `${result}\n`, stderr: "" } : undefined) },
        { stream: async () => 1 },
      );
      const { id } = await startJob(ctx, exec());
      const done = await runJob(ctx, id);
      assert.equal(done.status, "failed");
      assert.equal(done.error, error);
      // Penyebabnya dibaca dulu; perintah yang masih jalan (systemd-run-nya saja yang mati) lalu dihentikan.
      const unit = `shiplite-exec-${id}`;
      assert.deepEqual(calls.filter((c) => c.endsWith(` ${unit}`)), [
        `systemctl show -p Result --value ${unit}`,
        `systemctl stop ${unit}`,
        `systemctl reset-failed ${unit}`,
      ]);
      assert.equal(readJob(ctx, id, 0).text, `✗ ${error}\n`);
    });
  }

  it("dihentikan dengan paksa → tetap stopped, unitnya juga dibersihkan", async () => {
    addApp("words");
    const { ctx, calls } = context(
      { runHook: (_cmd, args) => (args.includes("Result") ? { status: 0, stdout: "timeout\n", stderr: "" } : undefined) },
      { stream: async () => (stopJob(ctx, id), 1) },
    );
    const { id } = await startJob(ctx, exec());
    assert.equal((await runJob(ctx, id)).status, "stopped");
    assert.ok(calls.includes(`systemctl reset-failed shiplite-exec-${id}`));
  });

  it("app dihapus sebelum pelaksana mulai → failed dengan pesan jelas", async () => {
    addApp("words");
    const { ctx } = context(undefined, { stream: async () => assert.fail("tidak boleh jalan") });
    const { id } = await startJob(ctx, exec());
    fs.rmSync(appPaths(env.paths, "words").registration);
    const done = await runJob(ctx, id);
    assert.equal(done.error, 'aplikasi "words" belum terdaftar');
    assert.equal(readJob(ctx, id, 0).text, '✗ aplikasi "words" belum terdaftar\n');
  });

  it("realStream: stdout dan stderr urut dalam satu aliran, kode keluar dan argumen apa adanya", async () => {
    /** @type {Buffer[]} */
    const out = [];
    const script = 'i=0; while [ $i -lt 50 ]; do echo "o$i"; echo "e$i" >&2; i=$((i+1)); done; printf "%s" "$1"; exit 3';
    const code = await realStream("sh", ["-c", script, "x", "$HOME; `id`"], (data) => out.push(data));
    assert.equal(code, 3);
    assert.equal(Buffer.concat(out).toString(), `${Array.from({ length: 50 }, (_, i) => `o${i}\ne${i}\n`).join("")}$HOME; \`id\``);
    assert.notEqual(await realStream("perintah-yang-tidak-ada", [], () => {}), 0);
  });
});

describe("runJob", () => {
  it("rahasia dihapus sebelum kerja dimulai dan tidak ada di job.json, argumen, log, atau sys.log", async () => {
    addApp("words");
    fs.mkdirSync(path.dirname(env.paths.backupConfig), { recursive: true });
    fs.writeFileSync(env.paths.backupConfig, JSON.stringify({ endpoint: "https://s3.example.com", bucket: "b", accessKeyId: "a", secretAccessKey: "s", publicKey: "p" }));
    /** @type {string[][]} */
    const during = [];
    const s3 = /** @type {any} */ (withStreams({
      listObjects: async () => {
        during.push(secrets());
        return [{ key: BACKUP_KEY, size: 200, lastModified: "" }];
      },
      getObject: async () => crypto.randomBytes(200),
    }));
    const { ctx, calls, logs } = context(undefined, { s3: () => s3 });
    const job = await startJob(ctx, verify());
    assert.deepEqual(secrets(), [job.id]);
    const done = await runJob(ctx, job.id);
    assert.deepEqual(during, [[]]);
    assert.deepEqual(fs.readdirSync(env.paths.backupTmp), []);
    assert.equal(done.status, "failed");
    const everything = [fs.readFileSync(jobFile(job.id), "latin1"), readAll(ctx, job.id).text, ...calls, ...logs].join("\n");
    for (const form of KEY_FORMS) assert.ok(!everything.includes(form));
  });

  it("rahasia yang sudah tidak ada → failed dengan pesan jelas", async () => {
    addApp("words");
    const { ctx } = context();
    const job = await startJob(ctx, verify());
    fs.rmSync(path.join(env.paths.jobSecrets, job.id));
    assert.match((await runJob(ctx, job.id)).error ?? "", /kunci berkas/);
  });

  it("sys.log dan keluaran perintah masuk log pekerjaan, bukan journald; perintah tanya-jawab tidak ikut", async () => {
    addApp("words");
    const { ctx, logs } = context({
      // Not from Caddy: its answer is about the sites of all apps, so it is left out (space-domains.test.js).
      runHook: (cmd, args) => {
        if (cmd === "caddy") return { status: 0, stdout: "", stderr: "Valid configuration" };
        return cmd === "systemctl" && args[0] === "daemon-reload" ? { status: 0, stdout: "", stderr: "Units were reloaded" } : undefined;
      },
    });
    const job = await startJob(ctx, plain("app-remove", "words", { purge: false }));
    logs.length = 0;
    assert.equal((await runJob(ctx, job.id)).status, "ok");
    assert.equal(readJob(ctx, job.id, 0).text, 'Units were reloaded\nAplikasi "words" dihapus.\n');
    assert.deepEqual(logs, []);
    assert.equal(fs.existsSync(appPaths(env.paths, "words").registration), false);
  });

  it("jawaban pertanyaan versi tidak masuk log", async () => {
    writeSetup(env.paths, []);
    const home = path.join(env.paths.runtimes, "node", "24", "bin");
    fs.mkdirSync(home, { recursive: true });
    const { ctx, calls } = context({ runHook: (cmd, args) => (cmd.includes("python") && args[0] === "--version" ? { status: 0, stdout: "Python 3.12.3\n", stderr: "" } : undefined) });
    const { id } = await startJob(ctx, plain("runtime-add", null, { lang: "python", version: "3.12" }));
    await runJob(ctx, id);
    assert.ok(calls.some((c) => c.endsWith("--version")));
    assert.equal(readJob(ctx, id, 0).text, "✓ Python 3.12.3 sudah terpasang\n");
  });

  it("kesalahan tak terduga: pesannya dicatat, jejaknya tidak", async () => {
    addApp("words");
    const { ctx } = context(undefined, {
      stream: async () => {
        throw new TypeError("aneh");
      },
    });
    const job = await startJob(ctx, exec());
    const done = await runJob(ctx, job.id);
    assert.equal(done.error, "aneh");
    assert.equal(readJob(ctx, job.id, 0).text, "✗ aneh\n");
  });

  it("pekerjaan yang sudah selesai tidak dijalankan lagi", async () => {
    const { ctx, id } = await runOutput(["a"]);
    await assert.rejects(runJob(ctx, id), DeployError);
    assert.equal(readJob(ctx, id, 0).text, "a");
  });

  it("dns-sync dan dns-origin", async () => {
    addApp("words");
    const cf = fakeCloudflare();
    const { ctx } = context(undefined, { cloudflare: cf.factory });
    const run = async (/** @type {Parameters<typeof startJob>[1]} */ request) => runJob(ctx, (await startJob(ctx, request)).id);
    assert.match((await run(plain("dns-sync"))).error ?? "", /belum diatur/);
    fs.mkdirSync(path.dirname(env.paths.dnsConfig), { recursive: true });
    fs.writeFileSync(env.paths.dnsConfig, JSON.stringify({ apiToken: "token-uji", originIp: "203.0.113.10" }));
    assert.equal((await run(plain("dns-sync", "words"))).status, "ok");
    assert.ok(cf.records.some((r) => r.name === "words.example.com"));

    const origin = cf.records.find((r) => r.type === "A");
    assert.ok(origin);
    origin.content = "198.51.100.7";
    // Sertifikat words.example.com belum ada di server ini.
    const refused = await run(plain("dns-origin", null, { force: false }));
    assert.equal(refused.status, "failed");
    assert.match(refused.error ?? "", /sertifikat.*words\.example\.com/s);
    assert.equal(origin.content, "198.51.100.7");
    assert.equal((await run(plain("dns-origin", null, { force: true }))).status, "ok");
    assert.equal(origin.content, "203.0.113.10");
    assert.equal((await run(plain("dns-origin", null, { force: false }))).status, "ok");
  });

  it("backup-now: app yang gagal dicadangkan → failed dan disebut", async () => {
    addApp("words");
    fs.mkdirSync(path.dirname(env.paths.backupConfig), { recursive: true });
    fs.writeFileSync(env.paths.backupConfig, JSON.stringify({ endpoint: "https://s3.example.com", bucket: "b", accessKeyId: "a", secretAccessKey: "s", publicKey: "bukan-kunci" }));
    const { ctx } = context(undefined, { s3: () => /** @type {any} */ ({}) });
    const done = await runJob(ctx, (await startJob(ctx, plain("backup-now"))).id);
    assert.equal(done.status, "failed");
    assert.match(done.error ?? "", /words/);
    // Kunci pencadangan sedang dipegang: ditolak, bukan menunggu.
    const free = holdLock(env.paths.backupLock, "backup");
    assert.match((await runJob(ctx, (await startJob(ctx, plain("backup-now", "words"))).id)).error ?? "", /sedang berjalan/);
    free();
  });

  it("runtime-add, runtime-update, runtime-remove", async () => {
    writeSetup(env.paths, []);
    const { ctx } = context();
    const run = async (/** @type {any} */ type, /** @type {unknown} */ args) => {
      const { id } = await startJob(ctx, plain(type, null, args));
      return { ...(await runJob(ctx, id)), text: readJob(ctx, id, 0).text };
    };
    const added = await run("runtime-add", { lang: "go", version: null });
    assert.deepEqual([added.status, added.target], ["ok", "Go"]);
    assert.match(added.text, /✓ Go/);
    assert.match((await run("runtime-update", { lang: "node", version: "24" })).error ?? "", /belum terpasang/);
    assert.equal((await run("runtime-remove", { lang: "go" })).status, "ok");
    assert.match((await run("runtime-remove", { lang: "go" })).error ?? "", /tidak terpasang/);
  });

  it("a PHP job logs what apt did, not what dpkg and apt were asked", async () => {
    writeSetup(env.paths, [{ lang: "php", version: "8.4" }]);
    const apt = fakeApt({ installed: ["8.4.28"], newest: { "8.4": "8.4.29" } });
    const source = path.join(env.paths.aptDir, "sources.list.d", "sury.list");
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, "deb https://packages.sury.org/php/ noble main\n");
    apt.fail = (sub, args) => (sub === "update" && !args.includes("-s") ? { status: 0, stdout: "Reading package lists...\n", stderr: "" } : undefined);
    const processes = fakeProcesses(env.root);
    const { ctx } = context({ runHook: (cmd, args) => processes.runHook(cmd, args) ?? apt.runHook(cmd, args) });
    const run = async (/** @type {any} */ type) => {
      const { id } = await startJob(ctx, plain(type, null, { lang: "php", version: "8.4" }));
      await runJob(ctx, id);
      return readJob(ctx, id, 0).text.split("\n").filter((line) => !line.startsWith("! "));
    };
    assert.deepEqual(await run("runtime-update"), ["Reading package lists...", "✓ PHP 8.4: 8.4.28 → 8.4.29", ""]);
    assert.deepEqual(await run("runtime-update"), ["Reading package lists...", "✓ PHP 8.4 sudah versi terbaru yang tersedia (8.4.29)", ""]);
    addApp("toko", phpManifest("toko"));
    const app = appPaths(env.paths, "toko");
    const ref = { release: "r1", sha: "a1b2c3d", at: "2026-12-01T00:00:00.000Z" };
    fs.writeFileSync(app.state, JSON.stringify({ name: "toko", current: ref, previous: null, history: [] }));
    processes.set("app@toko.service", [{ exe: "/usr/sbin/php-fpm8.4 (deleted)" }]);
    assert.equal((await run("runtime-update")).at(-2), "✓ PHP 8.4 (8.4.29): dimulai ulang karena masih memakai PHP lama: toko");
    fs.rmSync(app.dir, { recursive: true });
    const removed = await run("runtime-remove");
    assert.match(removed.shift() ?? "", /^Sumber paket packages\.sury\.org tidak dihapus, /);
    assert.deepEqual(removed, ["✓ PHP 8.4 dihapus", ""]);
  });

  const EARLY = "dihentikan sebelum selesai (server dimatikan atau layanannya dihentikan)";
  // Jam palsu pelaksana mulai lagi dari 10:00:00, jadi startedAt menentukan lama jalannya; batas unit app-exec 660 detik.
  for (const [startedAt, error] of [
    ["2026-11-24T09:48:59.000Z", "melewati batas waktu"],
    ["2026-11-24T09:50:00.000Z", EARLY],
  ]) {
    it(`SIGTERM saat sudah berjalan sejak ${startedAt} → failed '${error}', proses langsung keluar`, { timeout: 20_000 }, async () => {
      addApp("words");
      const { ctx } = context();
      const { id } = await startJob(ctx, exec());
      fs.writeFileSync(jobFile(id), JSON.stringify({ ...readRecord(id), startedAt }));
      const url = (/** @type {string} */ file) => JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, file)).href);
      const script = `
        import { runJob } from ${url("../lib/jobs.js")};
        import { platformPaths } from ${url("../lib/system.js")};
        import { fakeSystem } from ${url("./helpers.js")};
        const stream = async (cmd, args, onData) => { onData(Buffer.from("mulai")); console.log("siap"); await new Promise((r) => setTimeout(r, 60_000)); return 0; };
        await runJob({ paths: platformPaths(${JSON.stringify(env.root)}), sys: fakeSystem().sys, stream }, ${JSON.stringify(id)});`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
      child.stdout.once("data", () => child.kill("SIGTERM"));
      const [code, signal] = await new Promise((resolve) => child.once("exit", (...result) => resolve(result)));
      assert.deepEqual([code, signal], [1, null]);
      const { job, text } = readJob(ctx, id, 0);
      assert.equal(job.status, "failed");
      assert.equal(job.error, error);
      assert.equal(text, `mulai\n✗ ${error}\n`);
    });
  }

  for (const down of [true, false]) {
    it(`pemulihan dihentikan (worker ${down ? "mati" : "hidup"}) → folder kerjanya sendiri dihapus${down ? ", cara menyalakan app disebut" : ""}`, { timeout: 20_000 }, async () => {
      addApp("words");
      fs.mkdirSync(path.join(env.paths.systemdDir, "app-worker@words:antre.service.d"), { recursive: true });
      fs.mkdirSync(path.dirname(env.paths.backupConfig), { recursive: true });
      fs.writeFileSync(env.paths.backupConfig, JSON.stringify({ endpoint: "https://s3.example.com", bucket: "b", accessKeyId: "a", secretAccessKey: "s", publicKey: "p" }));
      // Milik proses lain, mis. backup-verify dari terminal.
      fs.mkdirSync(path.join(env.paths.backupTmp, "restore-words-abc123"), { recursive: true });
      const { ctx } = context();
      const { id } = await startJob(ctx, { ...verify(), type: "backup-restore", args: { key: BACKUP_KEY, withEnv: false } });
      const url = (/** @type {string} */ file) => JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, file)).href);
      const script = `
        import fs from "node:fs";
        import { runJob } from ${url("../lib/jobs.js")};
        import { platformPaths } from ${url("../lib/system.js")};
        import { fakeSystem } from ${url("./helpers.js")};
        const paths = platformPaths(${JSON.stringify(env.root)});
        const s3 = {
          listObjects: async () => [{ key: ${JSON.stringify(BACKUP_KEY)}, size: 200, lastModified: "" }],
          downloadTo: async () => {
            console.log(fs.readdirSync(paths.backupTmp, { recursive: true }).filter((f) => /restore-words-/.test(f)).length);
            await new Promise((r) => setTimeout(r, 60_000));
          },
        };
        const { sys } = fakeSystem({ activeState: (unit) => (${down} && unit.startsWith("app-worker@") ? "inactive" : "active") });
        await runJob({ paths, sys, s3: () => s3 }, ${JSON.stringify(id)});`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
      const folders = new Promise((resolve) => child.stdout.once("data", (data) => (child.kill("SIGTERM"), resolve(String(data).trim()))));
      assert.equal(await new Promise((resolve) => child.once("exit", resolve)), 1);
      assert.equal(await folders, "2");
      assert.deepEqual(fs.readdirSync(env.paths.backupTmp), ["restore-words-abc123"]);
      const { error } = readRecord(id);
      assert.ok(error.startsWith(EARLY), error);
      assert.equal(error.includes("mungkin berhenti") && error.includes("sudo shiplite restart words"), down, error);
    });
  }

  it("folder kerja yang tertinggal karena pelaksana dimatikan paksa dibuang pencadangan berikutnya", async () => {
    const left = path.join(env.paths.backupTmp, "job-20261122100000-abcdef");
    fs.mkdirSync(path.join(left, "restore-words-abc123"), { recursive: true });
    fs.utimesSync(left, new Date("2026-11-22T10:00:00Z"), new Date("2026-11-22T10:00:00Z"));
    await withBackupLock(context().ctx, "backup", 0, async () => {});
    assert.deepEqual(fs.readdirSync(env.paths.backupTmp), []);
  });

  it("SIGTERM yang ikut menggagalkan perintah anak tetap dilaporkan sebagai penghentian", { timeout: 20_000 }, async () => {
    addApp("words");
    const { ctx } = context();
    const { id } = await startJob(ctx, plain("app-remove", "words", { purge: false }));
    const url = (/** @type {string} */ file) => JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, file)).href);
    // systemd mengirim SIGTERM ke seluruh unit: caddy mati, lalu langkahnya melempar sebelum Node sempat melihat sinyalnya.
    const script = `
      import { runJob } from ${url("../lib/jobs.js")};
      import { platformPaths } from ${url("../lib/system.js")};
      import { fakeSystem } from ${url("./helpers.js")};
      const { sys } = fakeSystem({ runHook: (cmd) => { if (cmd !== "caddy") return undefined; process.kill(process.pid, "SIGTERM"); return { status: 1, stdout: "", stderr: "Terminated" }; } });
      await runJob({ paths: platformPaths(${JSON.stringify(env.root)}), sys }, ${JSON.stringify(id)});`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "inherit" });
    assert.equal(await new Promise((resolve) => child.once("exit", resolve)), 1);
    assert.equal(readRecord(id).error, EARLY);
    // Penyebab aslinya (mis. hasil pengembalian data pada pemulihan) tidak boleh hilang: dicatat di log lebih dulu.
    const { text } = readJob(ctx, id, 0);
    assert.match(text, /✗ caddy validate .* gagal \(kode 1\):\nTerminated\n✗ dihentikan sebelum selesai [^\n]*\n$/);
  });
});

describe("jobs of databases", () => {
  const ID = "dtoko0001";
  const KEY = `databases/${ID}/2026-12-24T03-00-00Z.tar.gz.spb`;
  /** @type {import("../lib/databases.js").Connection} */
  const OUTSIDE = { engine: "postgres", host: "db.example.test", port: 5432, database: "luar", user: "pemilik", password: "s@ndi-luar", tls: "off", ca: null, options: "" };
  const TARGET = { ...OUTSIDE, database: "luar_baru", password: "s@ndi-tujuan" };
  /** @param {Partial<import("../lib/databases.js").Database>} [over] @param {string} [space] */
  const addDatabase = (over = {}, space = "main") =>
    updateDatabases(inSpace(context().ctx, space), (databases) => [
      ...databases,
      { id: ID, name: "toko", origin: "connected", connection: OUTSIDE, backup: true, connectionLimit: null, createdAt: "2026-12-24T00:00:00.000Z", links: [], previous: [], pending: null, ...over },
    ]);
  const connectStorage = (space = "main") => {
    const { backupConfig } = spacePaths(env.paths, space);
    fs.mkdirSync(path.dirname(backupConfig), { recursive: true });
    fs.writeFileSync(backupConfig, JSON.stringify({ endpoint: "https://s3.example.com", bucket: "b", accessKeyId: "a", secretAccessKey: "s", publicKey: "p" }));
  };
  const restore = (over = {}) => ({ ...plain("db-restore", null, { id: ID, key: KEY }), secret: { fileKey: Buffer.from(FILE_KEY), connection: TARGET }, ...over });

  it("db-restore: the key and the connection only go through the file that is deleted first", async () => {
    await addDatabase();
    connectStorage();
    /** @type {string[][]} */
    const during = [];
    const s3 = /** @type {any} */ (withStreams({ listObjects: async () => (during.push(secrets()), [{ key: KEY, size: 200, lastModified: "" }]), getObject: async () => crypto.randomBytes(200) }));
    const { ctx, calls, logs } = context(undefined, /** @type {any} */ ({ s3: () => s3, dumps: { isEmptyTarget: async () => true } }));
    const job = await startJob(ctx, restore());
    assert.equal(job.target, "toko");
    const file = path.join(env.paths.jobSecrets, job.id);
    assert.deepEqual([mode(file), fs.readFileSync(file, "utf8").includes(TARGET.password)], [0o600, true]);
    const done = await runJob(ctx, job.id);
    assert.deepEqual([during, done.status, secrets()], [[[]], "failed", []], String(done.error));
    const everything = [fs.readFileSync(jobFile(job.id), "latin1"), readAll(ctx, job.id).text, ...calls, ...logs, String(done.error)].join("\n");
    for (const form of [...KEY_FORMS, TARGET.password, OUTSIDE.password, "s%40ndi"]) assert.ok(!everything.includes(form), form);
    assert.ok(logs.some((line) => line.endsWith(`db-restore toko oleh budi: ${ID} ${KEY}`)), logs.join("\n"));
  });

  it("a secret that is cut off is not repeated in the error", async () => {
    await addDatabase();
    connectStorage();
    const { ctx } = context();
    const { id } = await startJob(ctx, restore());
    const file = path.join(env.paths.jobSecrets, id);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").slice(0, -20));
    const { error } = await runJob(ctx, id);
    assert.match(String(error), /kunci berkas cadangan tidak dapat dibaca/);
    assert.ok(!String(error).includes("s@ndi"));
  });

  it("db-switch takes the previous database that is meant", async () => {
    const [older, newer] = ["2098-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z"];
    await addDatabase({ previous: [older, newer].map((until, index) => ({ connection: { ...OUTSIDE, host: `db${index}.example.test`, database: "toko_0" }, until })) });
    const { ctx } = context();
    const start = (/** @type {Record<string, unknown>} */ args) => startJob(ctx, plain("db-switch", null, { id: ID, database: "toko_0", ...args }));
    await assert.rejects(start({}), /ada beberapa database sebelumnya bernama "toko_0"/);
    await assert.rejects(start({ until: "2097-01-01T00:00:00.000Z" }), /nama dan masa simpan itu/);
    await assert.rejects(start({ until: 5 }), /argumen until wajib berupa teks/);
    assert.deepEqual(jobIds(), []);
    const job = await startJob(ctx, plain("db-switch", null, { id: ID, database: "toko_0", until: older }));
    const done = await runJob(ctx, job.id);
    assert.equal(done.error, null, String(done.error));
    assert.equal(readDatabases(ctx.paths)[0]?.connection.host ?? null, "db0.example.test");
  });

  it("wrong arguments are refused before anything is written", async () => {
    await addDatabase();
    connectStorage();
    const { ctx } = context();
    const db = (/** @type {any} */ type, /** @type {unknown} */ args, secret = null) => ({ ...plain(type, null, args), secret });
    const key = /** @type {any} */ (Buffer.from(FILE_KEY));
    for (const [request, error] of /** @type {[any, RegExp][]} */ ([
      [db("db-backup", { id: "dhantu001" }), /tidak ditemukan/],
      [db("db-backup", { id: ID, lain: 1 }), /tidak dikenal/],
      // One of a lost server is only for the terminal.
      [db("db-verify", { id: "dhantu001", key: KEY.replace(ID, "dhantu001") }, key), /tidak ditemukan/],
      [db("db-restore", { id: "dhantu001", key: KEY.replace(ID, "dhantu001"), as: "baru" }, key), /tidak ditemukan/],
      [db("db-backup", { id: ID }, key), /tidak menerima rahasia/],
      [db("db-verify", { id: ID, key: KEY }), /32 byte/],
      [db("db-verify", { id: ID, key: KEY.replace(ID, "dlain0001") }, key), /bukan milik database tersebut/],
      [db("db-verify", { id: ID, key: `${KEY}/../x` }, key), /bukan milik database tersebut/],
      [{ ...db("db-verify", { id: ID, key: KEY }), secret: { fileKey: key, connection: TARGET } }, /tidak menerima rahasia/],
      [db("db-restore", { id: ID, key: KEY }, key), /isi koneksi database kosong/],
      [db("db-restore", { id: ID, key: KEY, as: 5 }, key), /as/],
      [restore({ args: { id: ID, key: KEY, as: "baru" } }), /koneksi tujuan tidak dipakai/],
      [restore({ secret: { connection: TARGET } }), /32 byte/],
      [db("db-switch", { id: ID, database: "toko_0" }), /tidak memiliki database sebelumnya/],
      [db("db-password", { id: ID }), /dibuat Shiplite/],
    ])) {
      await assert.rejects(startJob(ctx, request), (/** @type {any} */ e) => (assert.match(e.message, error), assert.ok(!e.message.includes("s@ndi")), true), `${request.type} ${JSON.stringify(request.args)}`);
    }
    assert.deepEqual([jobIds(), secrets()], [[], []]);
  });

  describe("db-import", () => {
    const UPLOAD = "0123456789abcdef0123456789abcdef";
    const OWN = { ...OUTSIDE, host: "127.0.0.1", database: "toko", user: "u_aaaabbbbcccc", password: "Lama".repeat(8) };
    const own = () => addDatabase({ origin: "created", connection: OWN, connectionLimit: 15 });
    const request = (/** @type {Record<string, unknown>} */ args, /** @type {any} */ secret = null) => ({ ...plain("db-import", null, { id: ID, ...args }), secret });
    const uploadFile = () => {
      const file = path.join(appPaths(env.paths, "panel").shared, "uploads", UPLOAD);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "SELECT 1;\n");
      return file;
    };

    it("takes exactly one source, and only the terminal names a file", async () => {
      await own();
      const { ctx } = context();
      const connection = { connection: TARGET };
      for (const [asked, error] of /** @type {[any, RegExp][]} */ ([
        [request({}), /satu sumber/],
        [request({ upload: UPLOAD }, connection), /satu sumber/],
        [request({ upload: "../x" }), /berkas unggahan tidak dikenal/],
        [request({ upload: 5 }), /argumen upload wajib berupa teks/],
        [request({ file: "/etc/shadow" }), /argumen pekerjaan tidak dikenal: file/],
        [request({ upload: UPLOAD }, { fileKey: Buffer.from(FILE_KEY) }), /tidak menerima rahasia/],
        [request({}, { ...connection, fileKey: Buffer.from(FILE_KEY) }), /tidak menerima rahasia/],
        [request({}, { connection: { ...TARGET, engine: "mariadb", port: 3306 } }), /memakai PostgreSQL, sedangkan sumbernya/],
        [request({}, { connection: OWN }), /adalah database "toko" sendiri/],
        [{ ...request({ upload: UPLOAD }), args: { id: "dhantu001", upload: UPLOAD } }, /tidak ditemukan/],
      ])) await assert.rejects(startJob(ctx, asked), (/** @type {any} */ e) => (assert.match(e.message, error), assert.ok(!e.message.includes("s@ndi")), true));
      await updateDatabases(ctx, () => []);
      await addDatabase();
      await assert.rejects(startJob(ctx, request({ upload: UPLOAD })), /^DeployError: Impor hanya untuk database yang dibuat Shiplite di server ini\.$/);
      assert.deepEqual([jobIds(), secrets()], [[], []]);
    });

    it("the address of a source only goes through the file that is deleted first", async () => {
      await own();
      const { ctx, calls, logs } = context();
      const job = await startJob(ctx, request({}, { connection: TARGET }));
      const file = path.join(env.paths.jobSecrets, job.id);
      assert.deepEqual([job.target, mode(file), JSON.parse(fs.readFileSync(file, "utf8")).connection], ["toko", 0o600, TARGET]);
      // Longer than the 60 minutes of the import itself, for the clean-up after them.
      assert.match(started(calls)[0] ?? "", / --property=RuntimeMaxSec=5400 .*--property=ExecStopPost=/);
      const done = await runJob(ctx, job.id);
      assert.deepEqual([done.status, secrets()], ["failed", []]);
      const everything = [fs.readFileSync(jobFile(job.id), "latin1"), readAll(ctx, job.id).text, ...calls, ...logs, String(done.error)].join("\n");
      for (const form of [TARGET.password, "s%40ndi", TARGET.host, OWN.password]) assert.ok(!everything.includes(form), form);
    });

    it("a source that is gone, as after a restart of the server, is asked for again", async () => {
      await own();
      const { ctx } = context();
      const job = await startJob(ctx, request({}, { connection: TARGET }));
      fs.rmSync(path.join(env.paths.jobSecrets, job.id));
      assert.match(String((await runJob(ctx, job.id)).error), /alamat database sumber sudah tidak ada; mulai lagi/);
    });

    it("an upload is gone afterwards, also when the job was killed before it read it", async () => {
      await own();
      const { ctx } = context();
      const file = uploadFile();
      const first = await startJob(ctx, request({ upload: UPLOAD }));
      assert.deepEqual([secrets(), (await runJob(ctx, first.id)).status, fs.existsSync(file)], [[], "failed", false]);
      uploadFile();
      const second = await startJob(ctx, request({ upload: UPLOAD }));
      await afterJob(ctx, second.id);
      assert.ok(!fs.existsSync(file));
    });

    it("an upload is gone when its job cannot be started", async () => {
      await own();
      const { ctx } = context({ runHook: (cmd) => (cmd === "systemd-run" ? { status: 1, stdout: "", stderr: "Failed to connect to bus\n" } : undefined) });
      const file = uploadFile();
      assert.deepEqual([(await startJob(ctx, request({ upload: UPLOAD }))).status, fs.existsSync(file)], ["failed", false]);
    });
  });

  it("a space with databases gets hours for its backup and its removal", async () => {
    const id = (await createSpace(context().ctx, { name: "Budi", limits: null })).id;
    const limits = async () => {
      const found = [];
      for (const request of [{ ...plain("backup-now"), space: id }, plain("space-remove", null, { space: id, withoutBackup: true })]) {
        const { ctx, calls } = context();
        const job = await startJob(ctx, request);
        found.push(Number(/RuntimeMaxSec=(\d+)/.exec(started(calls)[0] ?? "")?.[1]));
        writeJob(job.id);
      }
      return found;
    };
    assert.deepEqual(await limits(), [1800, 10_800]);
    await addDatabase({}, id);
    assert.deepEqual(await limits(), [21_600, 43_200]);
  });

  it("what a killed job left is finished when its unit has ended, not while the server stops; its limit grows with the apps", async () => {
    const links = ["kedai", "lain"].map((app) => ({ app, variables: [{ name: "DB_HOST", part: /** @type {const} */ ("host") }] }));
    await addDatabase({ links });
    connectStorage();
    const { ctx, calls } = context();
    const { id } = await startJob(ctx, restore());
    assert.match(started(calls)[0] ?? "", new RegExp(`--property=RuntimeMaxSec=23400 --property=TimeoutStopSec=900 --property=ExecStopPost=/usr/local/bin/shiplite-job ${id} --after -- /usr/local/bin/shiplite-job ${id}$`));
    const switching = { ...TARGET, maker: { pid: 999_999_999, start: 1 }, kind: /** @type {const} */ ("restore") };
    const left = () => readDatabases(env.paths)[0]?.switching ?? null;
    await updateDatabases(ctx, ([database]) => [{ .../** @type {any} */ (database), links: [], switching }]);
    await afterJob(context({ runHook: (_cmd, args) => (args[0] === "is-system-running" ? { status: 1, stdout: "stopping\n", stderr: "" } : undefined) }).ctx, id);
    assert.notEqual(left(), null);
    // Of another kind of job: nothing to do with it.
    const other = "20261124090000-aaaaaa";
    writeJob(other, { type: "db-backup", target: "toko", space: "main", args: { id: ID } });
    fs.mkdirSync(path.join(env.paths.backupTmp, `job-${other}`, `${ID}-AbC123`), { recursive: true });
    await afterJob(ctx, other);
    assert.notEqual(left(), null);
    assert.deepEqual(fs.readdirSync(env.paths.backupTmp), [], "but its dump goes");
    fs.mkdirSync(path.join(env.paths.backupTmp, `job-${id}`, "restore-x"), { recursive: true });
    await afterJob(ctx, id);
    assert.equal(left(), null);
    assert.deepEqual(fs.readdirSync(env.paths.backupTmp), []);
  });

  it("every job that dumps or opens a database cleans up after its unit", async () => {
    await addDatabase({ origin: "created", connection: { ...OUTSIDE, host: "127.0.0.1", user: "u_aaaabbbbcccc" }, connectionLimit: 15 });
    connectStorage();
    const secret = Buffer.from(FILE_KEY);
    for (const request of [plain("db-backup", null, { id: ID }), { ...plain("db-verify", null, { id: ID, key: KEY }), secret }, plain("db-remove", null, { id: ID, name: "toko", withoutBackup: false }), plain("backup-now")]) {
      const { ctx, calls } = context();
      const { id } = await startJob(ctx, request);
      assert.match(started(calls)[0] ?? "", new RegExp(`--property=TimeoutStopSec=60 --property=ExecStopPost=/usr/local/bin/shiplite-job ${id} --after -- `), request.type);
      writeJob(id);
    }
  });

  it("a job that changes a database and was cut off says where to look", async () => {
    await addDatabase();
    const id = "20261124090000-bbbbbb";
    const { ctx } = context({ runHook: (_cmd, args) => (args[0] === "is-active" ? { status: 3, stdout: "inactive\n", stderr: "" } : undefined) });
    for (const type of ["db-restore", "db-import", "db-switch", "db-password", "db-backup"]) {
      writeJob(id, { type, target: "toko", space: "main", status: "running", finishedAt: null, args: { id: ID } });
      const { status, error } = readJob(ctx, id, 0).job;
      assert.equal(status, "lost");
      assert.equal(/\. Periksa halaman Database: pekerjaan ini mungkin sudah diselesaikan atau dibatalkan oleh Shiplite$/.test(String(error)), type !== "db-backup", String(error));
    }
  });

  it("a command does not run beside a change of the database its app uses, and does beside a backup", async () => {
    const id = (await createSpace(context().ctx, { name: "Budi", limits: null })).id;
    for (const name of ["kedai", "lain"]) {
      createAppAccount(context().ctx, name, { space: id });
      const app = appPaths(env.paths, name);
      fs.mkdirSync(path.join(app.releases, "r1"));
      fs.writeFileSync(path.join(app.releases, "r1", "deploy.json"), JSON.stringify(nodeManifest(name)));
      fs.symlinkSync(path.join("releases", "r1"), app.current);
    }
    await addDatabase({ links: [{ app: "kedai", variables: [{ name: "DB_HOST", part: "host" }] }] }, id);
    const command = (/** @type {string} */ target) => startJob(context().ctx, { ...exec(), target, space: id });
    const running = "20261124090000-aaaaaa";
    const during = (/** @type {string} */ type) => writeJob(running, { type, target: "toko", space: id, status: "running", finishedAt: null, args: { id: ID } });
    for (const type of ["db-restore", "db-import", "db-switch", "db-password"]) {
      during(type);
      await assert.rejects(command("kedai"), { message: `Pekerjaan lain sedang berjalan: ${type} toko` });
      const { id: beside } = await command("lain");
      writeJob(beside); // done
    }
    for (const type of ["db-backup", "db-verify"]) {
      during(type);
      const { id: beside } = await command("kedai");
      writeJob(beside);
    }
    // The other way around, and two heavy ones never.
    writeJob(running, { target: "kedai", space: id, status: "running", finishedAt: null });
    connectStorage(id);
    await assert.rejects(startJob(context().ctx, { ...restore(), space: id }), { message: "Pekerjaan lain sedang berjalan: app-exec kedai" });
    during("db-restore");
    for (const type of /** @type {const} */ (["backup-now", "dns-sync"])) await assert.rejects(startJob(context().ctx, plain(type)), /db-restore toko/);
  });
});

describe("listJobs dan pruneJobs", () => {
  const id = (/** @type {number} */ n) => `202611230000${String(n).padStart(2, "0")}-${String(n).padStart(6, "0")}`;

  it("terbaru dulu; catatan rusak dan isi folder lain dilewati", () => {
    assert.deepEqual(listJobs(context().ctx), []);
    for (const n of [2, 0, 1]) writeJob(id(n), { startedAt: `2026-11-23T00:00:0${n}.000Z` });
    fs.mkdirSync(jobDir(id(9)));
    fs.mkdirSync(jobDir(id(8)));
    fs.writeFileSync(jobFile(id(8)), "{rusak");
    fs.writeFileSync(path.join(env.paths.jobs, "catatan.txt"), "");
    assert.deepEqual(listJobs(context().ctx).map((j) => j.id), [id(2), id(1), id(0)]);
  });

  it("tersisa 50; pekerjaan yang berjalan tidak pernah dihapus", () => {
    for (let n = 0; n < 55; n += 1) writeJob(id(n), n === 0 ? { status: "running", finishedAt: null } : {});
    pruneJobs(context().ctx);
    assert.deepEqual(jobIds().sort(), [id(0), ...Array.from({ length: 50 }, (_, i) => id(i + 5))]);
  });

  it("log app-exec berumur 25 jam hilang tetapi catatannya tetap ada; jenis lain dan yang lebih baru tidak", () => {
    const { ctx } = context(); // jam palsu mulai 2026-11-24T10:00Z
    const files = { [id(1)]: { finishedAt: "2026-11-23T09:00:00.000Z" }, [id(2)]: { finishedAt: "2026-11-23T11:00:00.000Z" }, [id(3)]: { type: "backup-now", finishedAt: "2026-11-23T09:00:00.000Z" } };
    for (const [job, over] of Object.entries(files)) {
      writeJob(job, over);
      fs.writeFileSync(path.join(jobDir(job), "log.0"), "isi");
      fs.writeFileSync(path.join(jobDir(job), "log.1"), "");
    }
    pruneJobs(ctx);
    assert.deepEqual(fs.readdirSync(jobDir(id(1))), ["job.json"]);
    assert.equal(listJobs(ctx).length, 3);
    assert.deepEqual({ ...readJob(ctx, id(1), 3), job: null }, { job: null, text: "", offset: 0, truncated: false });
    assert.equal(readJob(ctx, id(2), 0).text, "isi");
    assert.equal(readJob(ctx, id(3), 0).text, "isi");
  });

  it("setiap pekerjaan yang mulai ikut memangkas", async () => {
    for (let n = 0; n < 55; n += 1) writeJob(id(n));
    const { id: mine } = await runOutput(["a"]);
    assert.equal(jobIds().length, 50);
    assert.ok(jobIds().includes(mine));
  });
});
