// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { handleRequest } from "../lib/agent.js";
import {
  BackupError,
  normalizeEndpoint,
  objectKey,
  readBackupState,
  restoreBackup,
  runBackup,
  verifyBackup,
  writeBackupConfig,
} from "../lib/backup.js";
import { BackupKeyError, decryptFile, encryptFile, generateBackupKeys, parsePrivateKey } from "../lib/backup-crypto.js";
import { main } from "../lib/cli.js";
import { deploy, rollback } from "../lib/deploy.js";
import { parseManifest } from "../lib/manifest.js";
import { appPaths, readActiveManifest } from "../lib/registry.js";
import { _isoWeek, backupTime, DEFAULT_RETENTION, planRetention } from "../lib/retention.js";
import { createS3, S3Error, signV4 } from "../lib/s3.js";
import { createTestEnv, fakeSystem, holdLock, makeArchive, NODE_FILES, nodeManifest, withStreams } from "./helpers.js";

const DAY = 86_400_000;
const SECRET = "rahasiaR2rahasiaR2rahasiaR2xx";

/** R2 palsu di memori (antarmuka S3Client). */
function fakeS3(/** @type {{ failDelete?: boolean }} */ opts = {}) {
  /** @type {Map<string, Buffer>} */
  const objects = new Map();
  /** @type {string[]} */
  const calls = [];
  return withStreams({
    objects,
    calls,
    async putObject(/** @type {string} */ key, /** @type {Buffer} */ body) {
      calls.push(`put ${key}`);
      objects.set(key, Buffer.from(body));
    },
    async getObject(/** @type {string} */ key) {
      calls.push(`get ${key}`);
      const body = objects.get(key);
      if (!body) throw new S3Error("NoSuchKey", 404, "NoSuchKey");
      return body;
    },
    async deleteObject(/** @type {string} */ key) {
      calls.push(`delete ${key}`);
      if (opts.failDelete) throw new S3Error("R2 menolak DELETE (403 AccessDenied): object locked", 403, "AccessDenied");
      objects.delete(key);
    },
    async listObjects(/** @type {string} */ prefix) {
      return [...objects.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, body]) => ({ key, size: body.length, lastModified: "" }));
    },
    async createBucket() {},
  });
}

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

/**
 * App terdaftar + ter-deploy dengan field backup, database SQLite (WAL, koneksi tetap terbuka
 * seperti app yang sedang jalan), folder uploads, dan .env.
 */
async function setupApp(name = "words") {
  await main(["register", name], { paths: env.paths, sys: fakeSystem().sys });
  const app = appPaths(env.paths, name);
  fs.writeFileSync(app.env, "TOKEN=rahasia-app\n");
  const archive = makeArchive(env.root, nodeManifest(name, { backup: ["data/app.db", "data/uploads"] }), NODE_FILES);
  await deploy({ paths: env.paths, sys: fakeSystem().sys, name, sha: "abcdef1234", archive, stableMs: 0 });
  fs.mkdirSync(path.join(app.shared, "data", "uploads"), { recursive: true });
  fs.writeFileSync(path.join(app.shared, "data", "uploads", "foto.txt"), "isi foto");
  const db = new DatabaseSync(path.join(app.shared, "data", "app.db"));
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE kata (teks TEXT); INSERT INTO kata VALUES ('halo'), ('dunia');");
  return { app, db };
}

function configure(keys = generateBackupKeys(), extra = {}) {
  writeBackupConfig(env.paths, {
    endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
    bucket: "backup",
    accessKeyId: "AKIA0123456789ABCDEF",
    secretAccessKey: SECRET,
    region: "auto",
    publicKey: keys.publicKey,
    includeEnv: true,
    retention: DEFAULT_RETENTION,
    ...extra,
  });
  return keys;
}

describe("enkripsi backup", () => {
  it("bolak-balik; kunci salah atau file diubah → gagal tanpa hasil setengah jadi", async () => {
    const keys = generateBackupKeys();
    assert.match(keys.publicKey, /^spb-pub-[A-Za-z0-9_-]{43}$/);
    assert.equal(parsePrivateKey(keys.privateKey).publicKey, keys.publicKey);
    const src = path.join(env.root, "a.bin");
    fs.writeFileSync(src, Buffer.alloc(200_000, 3));
    await encryptFile(src, `${src}.spb`, keys.publicKey);
    await decryptFile(`${src}.spb`, path.join(env.root, "b.bin"), keys.privateKey);
    assert.ok(fs.readFileSync(src).equals(fs.readFileSync(path.join(env.root, "b.bin"))));

    await assert.rejects(decryptFile(`${src}.spb`, path.join(env.root, "c.bin"), generateBackupKeys().privateKey), BackupKeyError);
    assert.equal(fs.existsSync(path.join(env.root, "c.bin")), false);
    const tampered = fs.readFileSync(`${src}.spb`);
    tampered[1000] = (tampered[1000] ?? 0) ^ 1;
    fs.writeFileSync(`${src}.spb`, tampered);
    await assert.rejects(decryptFile(`${src}.spb`, path.join(env.root, "d.bin"), keys.privateKey), BackupKeyError);
    assert.throws(() => parsePrivateKey("spb-pub-xyz"), BackupKeyError);
  });

  it("backup yang dibuat sebelum Shiplite tetap bisa dibuka (format beku)", async () => {
    // Fixture dibuat dengan lib/backup-crypto.js sebelum ganti nama; kunci khusus test, bukan kunci produksi.
    const fixtures = path.join(import.meta.dirname, "fixtures", "backup-v1");
    const privateKey = fs.readFileSync(path.join(fixtures, "private.txt"), "utf8");
    const publicKey = fs.readFileSync(path.join(fixtures, "public.txt"), "utf8").trim();
    assert.equal(parsePrivateKey(privateKey).publicKey, publicKey);
    assert.equal(fs.readFileSync(path.join(fixtures, "sample.spb")).subarray(0, 4).toString(), "SPB1");
    const out = path.join(env.root, "golden.txt");
    await decryptFile(path.join(fixtures, "sample.spb"), out, privateKey);
    assert.equal(fs.readFileSync(out, "utf8"), fs.readFileSync(path.join(fixtures, "plain.txt"), "utf8"));
  });
});

describe("retensi", () => {
  const key = (/** @type {number} */ t) => objectKey("words", new Date(t));

  it("nama objek ↔ waktu; minggu ISO", () => {
    const t = Date.UTC(2026, 10, 25, 20, 0, 3);
    assert.equal(key(t), "apps/words/2026-11-25T20-00-03Z.tar.gz.spb");
    assert.equal(backupTime(key(t)), t);
    assert.equal(backupTime("apps/words/catatan.txt"), null);
    assert.equal(_isoWeek(Date.UTC(2027, 0, 3)), "2026-W53");
    assert.equal(_isoWeek(Date.UTC(2024, 11, 30)), "2025-W01");
  });

  it("400 hari backup harian → 14 hari terakhir + 8 minggu + 6 bulan; objek lain tidak disentuh", () => {
    const end = Date.UTC(2026, 10, 25, 20, 0, 0);
    const keys = Array.from({ length: 400 }, (_, i) => key(end - i * DAY));
    keys.push("apps/words/README.txt");
    const { keep, remove } = planRetention(keys, end + 3_600_000);
    assert.deepEqual(keep.slice(0, 14), keys.slice(0, 14));
    const weeks = new Set(keep.map((k) => _isoWeek(/** @type {number} */ (backupTime(k)))));
    const months = new Set(keep.map((k) => new Date(/** @type {number} */ (backupTime(k))).toISOString().slice(0, 7)));
    assert.ok(weeks.size >= 8);
    assert.ok(months.size >= 6);
    assert.ok(keep.length <= 14 + 8 + 6);
    assert.equal(keep.length + remove.length, 400);
    assert.ok(!remove.includes("apps/words/README.txt"));
    // Bulan tertua yang disimpan = backup terbaru di bulan itu.
    assert.ok(keep.includes(key(Date.UTC(2026, 5, 30, 20, 0, 0))));
  });

  it("seperti restic --keep-daily: yang dihitung hari yang punya backup, bukan hari kalender", () => {
    // Backup sempat berhenti setahun: backup lama tetap disimpan (tidak ada yang dihapus).
    const now = Date.UTC(2026, 10, 25, 21, 0, 0);
    const keys = [key(now - 3_600_000), key(Date.UTC(2025, 9, 1, 20)), key(Date.UTC(2025, 8, 1, 20))];
    assert.deepEqual(planRetention(keys, now).remove, []);
  });

  it("backup yang lebih muda dari 2 hari tidak pernah dihapus", () => {
    const now = Date.UTC(2026, 10, 25, 22, 0, 0);
    const keys = [0, 1, 2, 3, 4].map((i) => key(now - i * 3_600_000));
    assert.deepEqual(planRetention(keys, now, { daily: 1, weekly: 0, monthly: 0 }).remove, []);
  });
});

describe("deploy.json: field backup", () => {
  it("harus di dalam folder shared, relatif, tanpa ..", () => {
    assert.deepEqual(parseManifest(nodeManifest("words", { backup: ["data/app.db"] })).backup, ["data/app.db"]);
    assert.deepEqual(parseManifest(nodeManifest("words")).backup, []);
    for (const backup of [["dist/app.db"], ["/etc/passwd"], ["data/../../x"], ["data/a", "data/a"], ["data/x/"], "data/app.db"]) {
      assert.throws(() => parseManifest(nodeManifest("words", { backup })), JSON.stringify(backup));
    }
  });

  it("endpoint R2: account ID saja atau URL tanpa path", () => {
    assert.equal(normalizeEndpoint("0123456789ABCDEF0123456789abcdef"), "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com");
    assert.equal(normalizeEndpoint("https://abc.r2.cloudflarestorage.com/"), "https://abc.r2.cloudflarestorage.com");
    assert.throws(() => normalizeEndpoint("http://abc.r2.cloudflarestorage.com"), BackupError);
    assert.throws(() => normalizeEndpoint("https://abc.r2.cloudflarestorage.com/bucket"), BackupError);
  });
});

/**
 * App "words" dengan worker, database berisi 'dari-backup' yang sudah di-backup, lalu diubah jadi 'data-terbaru'.
 * @param {Record<string, { start: string[] }>} workers
 */
async function setupWorkerApp(workers) {
  await main(["register", "words"], { paths: env.paths, sys: fakeSystem().sys });
  const app = appPaths(env.paths, "words");
  fs.writeFileSync(app.env, "TOKEN=rahasia-app\n");
  const manifest = nodeManifest("words", { backup: ["data/app.db"], workers });
  await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "words", sha: "abcdef1234", archive: makeArchive(env.root, manifest, NODE_FILES), stableMs: 0 });
  const db = new DatabaseSync(path.join(app.shared, "data", "app.db"));
  db.exec("CREATE TABLE kata (teks TEXT); INSERT INTO kata VALUES ('dari-backup');");
  const keys = configure();
  const s3 = fakeS3();
  await runBackup({ paths: env.paths, sys: fakeSystem().sys, s3: () => s3 });
  db.exec("DELETE FROM kata; INSERT INTO kata VALUES ('data-terbaru');");
  db.close();
  const rows = () => {
    const current = new DatabaseSync(path.join(app.shared, "data", "app.db"), { readOnly: true });
    const all = current.prepare("SELECT teks FROM kata").all().map((r) => r.teks);
    current.close();
    return all;
  };
  return { app, keys, s3, rows };
}

/** @param {string} unit @param {string} [action] */
const failing = (unit, action = "stop") => (/** @type {string} */ cmd, /** @type {string[]} */ args) =>
  cmd === "systemctl" && args[0] === action && args[1] === unit ? { status: 1, stdout: "", stderr: `Failed to ${action} ${unit}` } : undefined;

const TWO_WORKERS = { mail: { start: ["node", "dist/server.js"] }, queue: { start: ["node", "dist/server.js"] } };

describe("backup → verify → restore (R2 palsu, SQLite sungguhan)", () => {
  it("snapshot konsisten walau database sedang dibuka; isi terenkripsi; state tercatat", async () => {
    const { db } = await setupApp();
    const keys = configure();
    const s3 = fakeS3();
    const fake = fakeSystem();
    const results = await runBackup({ paths: env.paths, sys: fake.sys, s3: () => s3 });
    const result = /** @type {import("../lib/backup.js").AppBackupResult} */ (results.words);
    assert.equal(result.ok, true, result.error ?? "");
    assert.match(/** @type {string} */ (result.key), /^apps\/words\/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.tar\.gz\.spb$/);
    const stored = /** @type {Buffer} */ (s3.objects.get(/** @type {string} */ (result.key)));
    assert.equal(stored.subarray(0, 4).toString(), "SPB1");
    assert.equal(stored.includes(Buffer.from("rahasia-app")), false);
    assert.equal(stored.includes(Buffer.from("SQLite format 3")), false);

    const state = readBackupState(env.paths);
    assert.equal(state.apps.words?.ok, true);
    assert.equal(state.apps.words?.lastSuccessAt, result.at);
    assert.equal(fs.statSync(env.paths.backupState).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(env.paths.backupTmp), [], "folder kerja dibersihkan");

    const verified = await verifyBackup({ paths: env.paths, sys: fake.sys }, s3, "words", "latest", keys.privateKey);
    assert.deepEqual(verified.problems, []);
    assert.deepEqual(
      verified.manifest.files.map((/** @type {{ path: string, sqlite: boolean }} */ f) => [f.path, f.sqlite]),
      [["data/app.db", true], ["data/uploads/", false]],
    );
    assert.equal(verified.manifest.env, true);
    assert.equal(verified.manifest.release.sha, "abcdef1234");
    db.close();
  });

  it("restore mengembalikan data; file lama disimpan; .env hanya kalau diminta; app dihentikan", async () => {
    const { app, db } = await setupApp();
    const keys = configure();
    const s3 = fakeS3();
    await runBackup({ paths: env.paths, sys: fakeSystem().sys, s3: () => s3 });
    db.exec("DELETE FROM kata; INSERT INTO kata VALUES ('rusak');");
    db.close();
    fs.writeFileSync(app.env, "TOKEN=baru\n");

    const fake = fakeSystem();
    const result = await restoreBackup({ paths: env.paths, sys: fake.sys }, s3, "words", "latest", keys.privateKey, { withEnv: false });
    assert.deepEqual(result.restored, ["data/app.db", "data/uploads"]);
    assert.ok(fake.calls.includes("systemctl stop app@words.service"));
    const restored = new DatabaseSync(path.join(app.shared, "data", "app.db"), { readOnly: true });
    assert.deepEqual(restored.prepare("SELECT teks FROM kata ORDER BY teks").all().map((r) => r.teks), ["dunia", "halo"]);
    restored.close();
    const aside = fs.readdirSync(path.join(app.shared, "data")).filter((f) => f.includes(".sebelum-restore-"));
    assert.ok(aside.some((f) => f.startsWith("app.db.sebelum-restore-")), aside.join(","));
    assert.equal(fs.readFileSync(app.env, "utf8"), "TOKEN=baru\n");

    await restoreBackup({ paths: env.paths, sys: fake.sys }, s3, "words", "latest", keys.privateKey, { withEnv: true });
    assert.equal(fs.readFileSync(app.env, "utf8"), "TOKEN=rahasia-app\n");
    assert.equal(fs.statSync(app.env).mode & 0o777, 0o600);
  });

  /** An app with nested shared folders and a backup of them. @param {string[]} backup @param {string[]} [shared] */
  async function nested(backup, shared = ["public/uploads", "public/a/files", "data"]) {
    await main(["register", "words"], { paths: env.paths, sys: fakeSystem().sys });
    const app = appPaths(env.paths, "words");
    const release = (/** @type {string[]} */ folders, /** @type {string[]} */ saved, sha = "abcdef1234") =>
      deploy({ paths: env.paths, sys: fakeSystem().sys, name: "words", sha, archive: makeArchive(env.root, nodeManifest("words", { shared: folders, backup: saved }), NODE_FILES), stableMs: 0 });
    await release(shared, backup);
    const keys = configure();
    const s3 = fakeS3();
    const save = async () => (await runBackup({ paths: env.paths, sys: fakeSystem().sys, s3: () => s3 })).words;
    const restore = (fake = fakeSystem()) => restoreBackup({ paths: env.paths, sys: fake.sys }, s3, "words", "latest", keys.privateKey, { withEnv: false });
    return { shared: app.shared, release, save, restore };
  }

  it("nested shared folders: whole folders, a file in one, and a database come back; what is above them stays that of root", async () => {
    const { shared, save, restore } = await nested(["public/uploads", "public/a/files/x/isi", "public/a/files/app.db"]);
    const db = new DatabaseSync(path.join(shared, "public/a/files/app.db"));
    db.exec("CREATE TABLE kata (teks TEXT); INSERT INTO kata VALUES ('lama')");
    fs.mkdirSync(path.join(shared, "public/a/files/x"));
    fs.writeFileSync(path.join(shared, "public/a/files/x/isi"), "lama");
    fs.writeFileSync(path.join(shared, "public/uploads/foto"), "lama");
    const saved = await save();
    assert.deepEqual([saved?.ok, saved?.warnings, saved?.captured.files], [true, [], ["public/uploads", "public/a/files/x/isi", "public/a/files/app.db", "public/a/files/app.db-wal", "public/a/files/app.db-shm", "public/a/files/app.db-journal"]]);
    db.exec("UPDATE kata SET teks = 'rusak'");
    db.close();
    fs.writeFileSync(path.join(shared, "public/uploads/foto"), "rusak");
    // Everything below the shared folders is gone, one of them with the folder above it.
    fs.rmSync(path.join(shared, "public/a"), { recursive: true });

    const fake = fakeSystem();
    assert.deepEqual((await restore(fake)).restored, ["public/uploads", "public/a/files/x/isi", "public/a/files/app.db"]);
    assert.equal(fs.readFileSync(path.join(shared, "public/uploads/foto"), "utf8"), "lama");
    assert.equal(fs.readFileSync(path.join(shared, "public/a/files/x/isi"), "utf8"), "lama");
    const back = new DatabaseSync(path.join(shared, "public/a/files/app.db"), { readOnly: true });
    assert.equal(back.prepare("SELECT teks FROM kata").get()?.teks, "lama");
    back.close();
    assert.ok(fs.readdirSync(path.join(shared, "public")).some((name) => name.startsWith("uploads.sebelum-restore-")));
    assert.ok(fake.calls.includes(`chown root:app-words ${path.join(shared, "public/a")}`));
    assert.equal(fs.statSync(path.join(shared, "public/a")).mode & 0o777, 0o750);
  });

  it("a restore of nested folders that fails halfway puts everything back", async () => {
    const { shared, save, restore } = await nested(["public/uploads", "public/a/files"]);
    for (const folder of ["public/uploads", "public/a/files"]) fs.writeFileSync(path.join(shared, folder, "isi"), "lama");
    await save();
    for (const folder of ["public/uploads", "public/a/files"]) fs.writeFileSync(path.join(shared, folder, "isi"), "baru");
    const realRename = fs.renameSync;
    const renamed = mock.method(fs, "renameSync", (/** @type {fs.PathLike} */ from, /** @type {fs.PathLike} */ to) => {
      if (from === path.join(shared, "public/a/files")) throw new Error("EBUSY: mount point");
      return realRename(from, to);
    });
    try {
      await assert.rejects(restore(), /restore gagal: EBUSY[^]*Data lama dikembalikan/);
    } finally {
      renamed.mock.restore();
    }
    for (const folder of ["public/uploads", "public/a/files"]) assert.deepEqual([fs.readFileSync(path.join(shared, folder, "isi"), "utf8"), fs.readdirSync(path.join(shared, folder))], ["baru", ["isi"]]);
    assert.deepEqual(fs.readdirSync(path.join(shared, "public")).sort(), ["a", "uploads"]);
  });

  it("a backup from before the shared folders changed: what the app may not have there is refused before anything changes", async () => {
    const { shared, release, save, restore } = await nested(["public", "data/app.db", "lain/a"], ["public", "data", "lain"]);
    fs.mkdirSync(path.join(shared, "lain/a"));
    for (const file of ["public/isi", "data/app.db", "lain/a/isi"]) fs.writeFileSync(path.join(shared, file), "lama");
    assert.deepEqual((await save())?.warnings, []);
    // Not in one step: a folder inside one that the active version writes to is refused.
    await release(["sementara"], [], "abcdef1235");
    await release(["public/uploads", "data/files", "lain/b"], [], "abcdef1236");
    for (const file of ["public/isi", "data/app.db", "lain/a/isi"]) fs.writeFileSync(path.join(shared, file), "baru");
    const fake = fakeSystem();
    await assert.rejects(restore(fake), (/** @type {Error} */ error) => {
      assert.equal(
        error.message,
        "pemulihan ditolak, data tidak diubah:\n" +
          ["public/", "data/app.db"].map((file) => `  - ${file}: tidak berada di folder shared versi yang aktif (public/uploads, data/files, lain/b)`).join("\n") +
          "\nCadangan ini dibuat saat folder shared aplikasi masih berbeda. Kembalikan aplikasi ke versi dari waktu itu (sudo shiplite rollback words, atau deploy ulang commit lama), " +
          "pulihkan cadangan ini, lalu jalankan sudo shiplite rollback words untuk memakai versi yang sekarang lagi.",
      );
      return error instanceof BackupError;
    });
    assert.deepEqual(fake.calls.filter((c) => c.startsWith("systemctl")), []);
    for (const file of ["public/isi", "data/app.db", "lain/a/isi"]) assert.equal(fs.readFileSync(path.join(shared, file), "utf8"), "baru");

    // The way out that the message names.
    await release(["public", "data", "lain"], [], "abcdef1237");
    await restore();
    await rollback({ paths: env.paths, sys: fakeSystem().sys, name: "words", stableMs: 0 });
    assert.deepEqual(readActiveManifest(env.paths, "words")?.shared, ["public/uploads", "data/files", "lain/b"]);
    for (const file of ["public/isi", "data/app.db", "lain/a/isi"]) assert.equal(fs.readFileSync(path.join(shared, file), "utf8"), "lama");
  });

  it("restore menghentikan worker; restore gagal menyalakan worker lagi", async () => {
    await main(["register", "words"], { paths: env.paths, sys: fakeSystem().sys });
    const app = appPaths(env.paths, "words");
    fs.writeFileSync(app.env, "TOKEN=rahasia-app\n");
    const manifest = nodeManifest("words", { backup: ["data/app.db"], workers: { queue: { start: ["node", "dist/server.js"] } } });
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "words", sha: "abcdef1234", archive: makeArchive(env.root, manifest, NODE_FILES), stableMs: 0 });
    const db = new DatabaseSync(path.join(app.shared, "data", "app.db"));
    db.exec("CREATE TABLE kata (teks TEXT); INSERT INTO kata VALUES ('a');");
    db.close();
    const keys = configure();
    const s3 = fakeS3();
    await runBackup({ paths: env.paths, sys: fakeSystem().sys, s3: () => s3 });

    const ok = fakeSystem();
    await restoreBackup({ paths: env.paths, sys: ok.sys }, s3, "words", "latest", keys.privateKey, { withEnv: false });
    const stopApp = ok.calls.indexOf("systemctl stop app@words.service");
    const stopWorker = ok.calls.indexOf("systemctl stop app-worker@words:queue.service");
    assert.ok(stopApp >= 0 && stopWorker > stopApp, ok.calls.join("\n"));

    // Restore gagal (folder data tidak bisa ditulis): worker dinyalakan lagi.
    fs.chmodSync(path.join(app.shared, "data"), 0o555);
    const fake = fakeSystem();
    try {
      await assert.rejects(restoreBackup({ paths: env.paths, sys: fake.sys }, s3, "words", "latest", keys.privateKey, { withEnv: false }), /restore gagal/);
    } finally {
      fs.chmodSync(path.join(app.shared, "data"), 0o755);
    }
    const startApp = fake.calls.indexOf("systemctl start app@words.service");
    const startWorker = fake.calls.indexOf("systemctl start app-worker@words:queue.service");
    assert.ok(startApp >= 0 && startWorker > startApp, fake.calls.join("\n"));
  });

  it("restore gagal di tengah: data lama dikembalikan dan app dinyalakan lagi", async () => {
    await main(["register", "words"], { paths: env.paths, sys: fakeSystem().sys });
    const app = appPaths(env.paths, "words");
    fs.writeFileSync(app.env, "TOKEN=rahasia-app\n");
    const manifest = nodeManifest("words", { shared: ["data", "media"], backup: ["data/app.db", "media/foto.txt"] });
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "words", sha: "abcdef1234", archive: makeArchive(env.root, manifest, NODE_FILES), stableMs: 0 });
    fs.mkdirSync(path.join(app.shared, "media"), { recursive: true });
    fs.writeFileSync(path.join(app.shared, "media", "foto.txt"), "foto lama");
    const db = new DatabaseSync(path.join(app.shared, "data", "app.db"));
    db.exec("CREATE TABLE kata (teks TEXT); INSERT INTO kata VALUES ('dari-backup');");
    const keys = configure();
    const s3 = fakeS3();
    await runBackup({ paths: env.paths, sys: fakeSystem().sys, s3: () => s3 });
    db.exec("DELETE FROM kata; INSERT INTO kata VALUES ('data-terbaru');");
    db.close();

    // Item kedua gagal (folder media tidak bisa ditulis) setelah app.db sudah diganti.
    const media = path.join(app.shared, "media");
    fs.chmodSync(media, 0o555);
    const fake = fakeSystem();
    try {
      await assert.rejects(
        restoreBackup({ paths: env.paths, sys: fake.sys }, s3, "words", "latest", keys.privateKey, { withEnv: false }),
        (/** @type {unknown} */ err) =>
          err instanceof BackupError && /Data lama dikembalikan/.test(err.message) && !/TIDAK/.test(err.message) && /dinyalakan lagi/.test(err.message),
      );
    } finally {
      fs.chmodSync(media, 0o755);
    }

    const stop = fake.calls.indexOf("systemctl stop app@words.service");
    const start = fake.calls.indexOf("systemctl start app@words.service");
    assert.ok(stop >= 0 && start > stop, fake.calls.join("\n"));
    const current = new DatabaseSync(path.join(app.shared, "data", "app.db"), { readOnly: true });
    assert.deepEqual(current.prepare("SELECT teks FROM kata").all().map((r) => r.teks), ["data-terbaru"]);
    current.close();
    assert.equal(fs.readFileSync(path.join(media, "foto.txt"), "utf8"), "foto lama");
    const leftovers = [...fs.readdirSync(path.join(app.shared, "data")), ...fs.readdirSync(media)].filter((f) => f.includes(".sebelum-restore-"));
    assert.deepEqual(leftovers, []);
  });

  it("restore gagal karena file lama tidak bisa dipindah (mis. mount point): file lama tidak dihapus", async () => {
    await main(["register", "words"], { paths: env.paths, sys: fakeSystem().sys });
    const app = appPaths(env.paths, "words");
    const manifest = nodeManifest("words", { shared: ["data", "media"], backup: ["data/app.db", "media/foto.txt"] });
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "words", sha: "abcdef1234", archive: makeArchive(env.root, manifest, NODE_FILES), stableMs: 0 });
    const media = path.join(app.shared, "media");
    fs.mkdirSync(media, { recursive: true });
    fs.writeFileSync(path.join(media, "foto.txt"), "foto lama");
    const db = new DatabaseSync(path.join(app.shared, "data", "app.db"));
    db.exec("CREATE TABLE kata (teks TEXT); INSERT INTO kata VALUES ('dari-backup');");
    db.close();
    const keys = configure();
    const s3 = fakeS3();
    await runBackup({ paths: env.paths, sys: fakeSystem().sys, s3: () => s3 });
    fs.writeFileSync(path.join(media, "foto.txt"), "foto terbaru");

    const realRename = fs.renameSync;
    mock.method(fs, "renameSync", (/** @type {fs.PathLike} */ from, /** @type {fs.PathLike} */ to) => {
      if (String(from).endsWith(`${path.sep}foto.txt`)) throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${from}'`), { code: "EBUSY" });
      return realRename(from, to);
    });
    const fake = fakeSystem();
    try {
      await assert.rejects(
        restoreBackup({ paths: env.paths, sys: fake.sys }, s3, "words", "latest", keys.privateKey, { withEnv: false }),
        (/** @type {unknown} */ err) => err instanceof BackupError && /EBUSY/.test(err.message) && /Data lama dikembalikan/.test(err.message),
      );
    } finally {
      mock.restoreAll();
    }

    assert.equal(fs.readFileSync(path.join(media, "foto.txt"), "utf8"), "foto terbaru");
    assert.ok(fake.calls.includes("systemctl start app@words.service"), fake.calls.join("\n"));
  });

  it("worker gagal dihentikan → data tidak disentuh, app dan semua worker dinyalakan lagi", async () => {
    const { app, keys, s3, rows } = await setupWorkerApp(TWO_WORKERS);
    const fake = fakeSystem({ runHook: failing("app-worker@words:queue.service") });
    await assert.rejects(
      restoreBackup({ paths: env.paths, sys: fake.sys }, s3, "words", "latest", keys.privateKey, { withEnv: false }),
      (/** @type {unknown} */ err) =>
        err instanceof BackupError &&
        /^restore gagal: systemctl stop app-worker@words:queue\.service gagal \(kode 1\)/.test(err.message) &&
        /\nData tidak diubah; words dinyalakan lagi\.$/.test(err.message),
    );
    assert.deepEqual(rows(), ["data-terbaru"]);
    assert.deepEqual(fs.readdirSync(path.join(app.shared, "data")).filter((f) => f.includes(".sebelum-restore-")), []);
    const at = (/** @type {string} */ call) => fake.calls.indexOf(call);
    assert.ok(at("systemctl stop app-worker@words:mail.service") > at("systemctl stop app@words.service"), fake.calls.join("\n"));
    assert.ok(at("systemctl start app@words.service") > at("systemctl stop app-worker@words:queue.service"), fake.calls.join("\n"));
    assert.ok(at("systemctl start app-worker@words:mail.service") > 0, fake.calls.join("\n"));
    assert.ok(at("systemctl start app-worker@words:queue.service") > 0, fake.calls.join("\n"));
  });

  it("restore gagal dan worker gagal dinyalakan lagi → pesan menyebut worker itu", async () => {
    const { app, keys, s3 } = await setupWorkerApp(TWO_WORKERS);
    fs.chmodSync(path.join(app.shared, "data"), 0o555);
    const fake = fakeSystem({ runHook: failing("app-worker@words:queue.service", "start") });
    try {
      await assert.rejects(
        restoreBackup({ paths: env.paths, sys: fake.sys }, s3, "words", "latest", keys.privateKey, { withEnv: false }),
        (/** @type {unknown} */ err) =>
          err instanceof BackupError &&
          /\nData lama dikembalikan; words dinyalakan lagi, tetapi worker queue gagal dinyalakan lagi \(sudo shiplite status words\)\.$/.test(err.message),
      );
    } finally {
      fs.chmodSync(path.join(app.shared, "data"), 0o755);
    }
    const both = fakeSystem({
      runHook: (cmd, args) => failing("app@words.service", "start")(cmd, args) ?? failing("app-worker@words:queue.service", "start")(cmd, args),
    });
    fs.chmodSync(path.join(app.shared, "data"), 0o555);
    try {
      await assert.rejects(
        restoreBackup({ paths: env.paths, sys: both.sys }, s3, "words", "latest", keys.privateKey, { withEnv: false }),
        /tapi words dan worker queue gagal dinyalakan lagi \(sudo shiplite status words\)\.$/,
      );
    } finally {
      fs.chmodSync(path.join(app.shared, "data"), 0o755);
    }
  });

  it("kunci privat yang bukan pasangan config ditolak sebelum mengunduh", async () => {
    await setupApp();
    configure();
    const s3 = fakeS3();
    await runBackup({ paths: env.paths, sys: fakeSystem().sys, s3: () => s3 });
    await assert.rejects(
      verifyBackup({ paths: env.paths, sys: fakeSystem().sys }, s3, "words", "latest", generateBackupKeys().privateKey),
      /bukan pasangan/,
    );
  });

  it("retensi saat unggah; gagal menghapus (bucket lock) hanya jadi catatan", async () => {
    const { db } = await setupApp();
    configure();
    const s3 = fakeS3({ failDelete: true });
    // 40 backup harian tahun lalu: lebih dari jatah 14 + 8 + 6, jadi yang tertua harus dihapus.
    for (let day = 0; day < 40; day += 1) {
      s3.objects.set(objectKey("words", new Date(Date.UTC(2025, 0, 1 + day))), Buffer.from("x"));
    }
    const results = await runBackup({ paths: env.paths, sys: fakeSystem().sys, s3: () => s3 });
    assert.ok(s3.calls.some((c) => c === `delete ${objectKey("words", new Date(Date.UTC(2025, 0, 1)))}`));
    assert.equal(results.words?.ok, true);
    assert.match(results.words?.warnings.join("\n") ?? "", /tidak dapat menghapus backup lama/);
    db.close();
  });

  it("snapshot gagal → hasil gagal tercatat, waktu berhasil terakhir dipertahankan; file hilang = catatan", async () => {
    const { app, db } = await setupApp();
    configure();
    const s3 = fakeS3();
    await runBackup({ paths: env.paths, sys: fakeSystem().sys, s3: () => s3 });
    const firstSuccess = readBackupState(env.paths).apps.words?.lastSuccessAt;
    const failed = await runBackup({
      paths: env.paths,
      sys: fakeSystem().sys,
      s3: () => s3,
      snapshot: () => ({ ok: false, error: "database disk image is malformed" }),
    });
    assert.equal(failed.words?.ok, false);
    assert.match(failed.words?.error ?? "", /snapshot SQLite gagal/);
    assert.equal(readBackupState(env.paths).apps.words?.lastSuccessAt, firstSuccess);

    db.close();
    fs.rmSync(path.join(app.shared, "data", "uploads"), { recursive: true });
    const partial = await runBackup({ paths: env.paths, sys: fakeSystem().sys, s3: () => s3 });
    assert.equal(partial.words?.ok, true);
    assert.deepEqual(partial.words?.warnings, ["data/uploads: tidak ada"]);
  });

  it("agent: status backup per app tanpa kredensial; null kalau backup belum diatur", async () => {
    const { db } = await setupApp();
    const before = await handleRequest({ op: "list" }, { paths: env.paths, sys: fakeSystem().sys });
    assert.equal(/** @type {any[]} */ (before.data)[0].backup, null);
    configure();
    await runBackup({ paths: env.paths, sys: fakeSystem().sys, s3: () => fakeS3() });
    const after = await handleRequest({ op: "list" }, { paths: env.paths, sys: fakeSystem().sys });
    const backup = /** @type {any[]} */ (after.data)[0].backup;
    assert.equal(backup.enabled, true);
    assert.equal(backup.ok, true);
    assert.ok(backup.bytes > 0);
    assert.equal(backup.warnings, 0);
    fs.rmSync(path.join(appPaths(env.paths, "words").shared, "data", "uploads"), { recursive: true });
    await runBackup({ paths: env.paths, sys: fakeSystem().sys, s3: () => fakeS3() });
    const missing = await handleRequest({ op: "list" }, { paths: env.paths, sys: fakeSystem().sys });
    assert.equal(/** @type {any[]} */ (missing.data)[0].backup.warnings, 1);
    assert.doesNotMatch(JSON.stringify(after), new RegExp(SECRET));
    db.close();
  });
});

describe("CLI backup", () => {
  /**
   * @param {string[]} answers
   * @param {ReturnType<typeof fakeS3>} s3
   */
  function cliCtx(answers, s3, fake = fakeSystem()) {
    const queue = [...answers];
    return {
      fake,
      ctx: {
        paths: env.paths,
        sys: fake.sys,
        ask: async () => queue.shift() ?? "",
        readSecret: async () => SECRET,
        s3: () => s3,
      },
    };
  }

  it("backup-setup: tes koneksi, kunci privat tampil sekali, secret R2 tidak pernah tampil, config 600", async () => {
    const s3 = fakeS3();
    const { ctx, fake } = cliCtx(["0123456789abcdef0123456789abcdef", "example-backup", "AKIA0123456789ABCDEF", "sudah"], s3);
    assert.equal(await main(["backup-setup"], ctx), 0, fake.logs.join("\n"));
    const config = JSON.parse(fs.readFileSync(env.paths.backupConfig, "utf8"));
    assert.equal(config.bucket, "example-backup");
    assert.match(config.publicKey, /^spb-pub-/);
    assert.equal(fs.statSync(env.paths.backupConfig).mode & 0o777, 0o600);
    const logs = fake.logs.join("\n");
    assert.doesNotMatch(logs, new RegExp(SECRET));
    assert.equal(logs.match(/spb-priv-/g)?.length, 1);
    const privateKey = /** @type {string} */ (/spb-priv-[A-Za-z0-9_-]{43}/.exec(logs)?.[0]);
    assert.equal(parsePrivateKey(privateKey).publicKey, config.publicKey);
    assert.deepEqual(
      s3.calls.map((c) => c.split(" ")[0]),
      ["put", "get", "delete"],
    );

    // Setup ulang dengan --keep-key: kunci publik sama, kunci privat tidak ditampilkan.
    const again = cliCtx(["0123456789abcdef0123456789abcdef", "example-backup", "AKIA0123456789ABCDEF"], fakeS3());
    assert.equal(await main(["backup-setup", "--keep-key"], again.ctx), 0);
    assert.equal(JSON.parse(fs.readFileSync(env.paths.backupConfig, "utf8")).publicKey, config.publicKey);
    assert.doesNotMatch(again.fake.logs.join("\n"), /spb-priv-/);
  });

  it("backup-setup: tanpa SUDAH → config tidak disimpan", async () => {
    const { ctx } = cliCtx(["0123456789abcdef0123456789abcdef", "example-backup", "AKIA0123456789ABCDEF", "nanti"], fakeS3());
    assert.equal(await main(["backup-setup"], ctx), 1);
    assert.equal(fs.existsSync(env.paths.backupConfig), false);
  });

  it("backup-status: app tanpa apa pun untuk di-backup tidak tampil sebagai 'belum pernah'", async () => {
    const { db } = await setupApp();
    db.close();
    configure();
    await main(["register", "situs"], { paths: env.paths, sys: fakeSystem().sys });
    const archive = makeArchive(env.root, { name: "situs", type: "static", domains: ["situs.example.com"], package: ["dist"], root: "dist" }, { "dist/index.html": "hai" });
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "situs", sha: "abcdef1234", archive, stableMs: 0 });
    const { ctx, fake } = cliCtx([], fakeS3());
    assert.equal(await main(["backup-status"], ctx), 0);
    const logs = fake.logs.join("\n");
    assert.match(logs, /situs\s+- tidak ada yang dicadangkan \(situs statis\)/);
    assert.match(logs, /words\s+belum pernah/);
  });

  it("backup-run tanpa config = dilewati (timer tidak gagal); backup-now tanpa config = error", async () => {
    const { ctx, fake } = cliCtx([], fakeS3());
    assert.equal(await main(["backup-run"], ctx), 0);
    assert.match(fake.logs.join("\n"), /dilewati/);
    assert.equal(await main(["backup-now"], ctx), 1);
  });

  it("backup-now + backup-verify + backup-restore lewat CLI (kunci dari --key-file)", async () => {
    const { db } = await setupApp();
    const keys = configure();
    db.close();
    const s3 = fakeS3();
    const keyFile = path.join(env.root, "kunci.txt");
    fs.writeFileSync(keyFile, `${keys.privateKey}\n`);
    const now = cliCtx([], s3);
    assert.equal(await main(["backup-now"], now.ctx), 0, now.fake.logs.join("\n"));
    assert.match(now.fake.logs.join("\n"), /✓ words/);
    const verify = cliCtx([], s3);
    assert.equal(await main(["backup-verify", "words", "--key-file", keyFile], verify.ctx), 0, verify.fake.logs.join("\n"));
    assert.match(verify.fake.logs.join("\n"), /lolos integrity_check/);
    const cancel = cliCtx(["bukan"], s3);
    assert.equal(await main(["backup-restore", "words", "--key-file", keyFile], cancel.ctx), 1);
    const restore = cliCtx(["words"], s3);
    assert.equal(await main(["backup-restore", "words", "latest", "--key-file", keyFile], restore.ctx), 0, restore.fake.logs.join("\n"));
    assert.ok(restore.fake.calls.includes("systemctl restart app@words.service"));
  });

  it("kunci cadangan: backup-now langsung ditolak, backup-run menunggu paling lama 30 menit", async () => {
    const { db } = await setupApp();
    configure();
    db.close();
    const s3 = fakeS3();
    const free = holdLock(env.paths.backupLock, "backup");
    /** @param {string} command @param {() => void} [onSleep] */
    const attempt = async (command, onSleep) => {
      const fake = fakeSystem();
      let ms = 0;
      fake.sys.sleep = async (n) => {
        ms += n;
        onSleep?.();
      };
      const code = await main([command], cliCtx([], s3, fake).ctx);
      return { code, ms, logs: fake.logs.join("\n") };
    };
    assert.deepEqual(await attempt("backup-now"), { code: 1, ms: 0, logs: "✗ pencadangan lain sedang berjalan" });
    assert.deepEqual(await attempt("backup-run"), { code: 1, ms: 30 * 60_000, logs: "✗ pencadangan lain sedang berjalan" });
    assert.deepEqual(s3.calls, []);
    const waited = await attempt("backup-run", free);
    assert.equal(waited.code, 0, waited.logs);
    assert.equal(waited.ms, 500);
    assert.match(waited.logs, /✓ words/);
    assert.equal(fs.existsSync(env.paths.backupLock), false);
  });

  it("unit backup malam: batas waktu mencakup 30 menit menunggu kunci", () => {
    const unit = fs.readFileSync(new URL("../systemd/shiplite-backup.service", import.meta.url), "utf8");
    assert.match(unit, /^TimeoutStartSec=3h$/m);
    // A process of one app that runs out of memory must not end the backup of the others.
    assert.match(unit, /^OOMPolicy=continue$/m);
  });

  it("backup-restore memegang satu kunci dari data diganti sampai app sehat; app sibuk = data tidak disentuh", async () => {
    const { db } = await setupApp();
    const keys = configure();
    db.close();
    const s3 = fakeS3();
    const keyFile = path.join(env.root, "kunci.txt");
    fs.writeFileSync(keyFile, `${keys.privateKey}\n`);
    assert.equal(await main(["backup-now"], cliCtx([], s3).ctx), 0);
    const lock = appPaths(env.paths, "words").lock;

    const free = holdLock(lock, "deploy");
    const busy = cliCtx(["words"], s3);
    assert.equal(await main(["backup-restore", "words", "latest", "--key-file", keyFile], busy.ctx), 1);
    assert.match(busy.fake.logs.join("\n"), /✗ aplikasi sedang di-deploy; coba lagi nanti/);
    assert.deepEqual(busy.fake.calls, []);
    free();

    /** @type {string[]} */
    const seen = [];
    const fake = fakeSystem({
      runHook: (cmd, args) => {
        if (cmd === "systemctl" && ["stop", "restart"].includes(args[0] ?? "")) seen.push(`${args[0]} ${fs.readFileSync(lock, "utf8")}`);
        return undefined;
      },
    });
    assert.equal(await main(["backup-restore", "words", "latest", "--key-file", keyFile], cliCtx(["words"], s3, fake).ctx), 0, fake.logs.join("\n"));
    assert.deepEqual(seen.map((s) => s.replace(/\{.*"kind":"(\w+)".*\}/, "$1")), ["stop restore", "restart restore"]);
    assert.equal(fs.existsSync(lock), false);
  });

  it("backup-restore: data pulih tapi app tidak sehat → worker tidak dibiarkan mati, dan dilaporkan", async () => {
    const { keys, s3, rows } = await setupWorkerApp(TWO_WORKERS);
    const keyFile = path.join(env.root, "kunci.txt");
    fs.writeFileSync(keyFile, `${keys.privateKey}\n`);
    const fake = fakeSystem({ activeState: (unit) => (unit === "app@words.service" ? "failed" : "active") });
    const restore = cliCtx(["words"], s3, fake);
    assert.equal(await main(["backup-restore", "words", "latest", "--key-file", keyFile], restore.ctx), 1);
    assert.deepEqual(rows(), ["dari-backup"]);
    const restart = fake.calls.indexOf("systemctl restart app@words.service");
    assert.ok(restart >= 0, fake.calls.join("\n"));
    for (const worker of ["mail", "queue"]) {
      assert.ok(fake.calls.lastIndexOf(`systemctl start app-worker@words:${worker}.service`) > restart, fake.calls.join("\n"));
    }
    assert.match(
      fake.logs.join("\n"),
      /✗ app@words\.service crash saat start\nData sudah dipulihkan, tetapi words belum sehat; worker dinyalakan lagi \(sudo shiplite status words\)\./,
    );

    const failed = fakeSystem({
      activeState: (unit) => (unit === "app@words.service" ? "failed" : "active"),
      runHook: failing("app-worker@words:queue.service", "start"),
    });
    assert.equal(await main(["backup-restore", "words", "latest", "--key-file", keyFile], cliCtx(["words"], s3, failed).ctx), 1);
    assert.match(failed.logs.join("\n"), /Data sudah dipulihkan, tetapi words belum sehat; worker queue gagal dinyalakan lagi \(sudo shiplite status words\)\./);
  });

  it("backup-setup: urutan dan isi teks persis, termasuk catatan objek tes yang tidak bisa dihapus", async () => {
    const { ctx, fake } = cliCtx(["0123456789abcdef0123456789abcdef", "example-backup", "AKIA0123456789ABCDEF", "sudah"], fakeS3({ failDelete: true }));
    assert.equal(await main(["backup-setup"], ctx), 0);
    assert.deepEqual(
      fake.logs.map((l) => l.replace(/spb-priv-[A-Za-z0-9_-]{43}/, "<privat>").replace(env.root, "")),
      [
        "Endpoint S3 (https://…; untuk Cloudflare R2 cukup account ID):",
        "Nama bucket:",
        "Access Key ID:",
        "Mengetes koneksi ke penyimpanan…",
        "! objek tes tidak dapat dihapus (bucket lock?): R2 menolak DELETE (403 AccessDenied): object locked",
        "✓ Penyimpanan dapat diunggah, didaftar, dan diunduh",
        [
          "",
          "================ KUNCI PRIVAT BACKUP (tampil sekali) ================",
          "<privat>",
          "=====================================================================",
          "Simpan SEKARANG di pengelola kata sandi. Kunci ini tidak disimpan di server.",
          "Tanpa kunci ini, backup tidak dapat dibuka (restore tidak mungkin).",
          "",
          "Ketik SUDAH setelah kunci tersimpan (selain itu = batal, config tidak disimpan):",
        ].join("\n"),
        "✓ Config disimpan di /etc/shiplite/backup.json (hanya root).",
        "Backup otomatis setiap hari 03:00 WIB. Backup pertama sekarang: sudo shiplite backup-now",
      ],
    );
  });

  it("backup-setup: isian salah berhenti di pertanyaannya; tes gagal tidak mengubah config", async () => {
    const good = ["0123456789abcdef0123456789abcdef", "example-backup", "AKIA0123456789ABCDEF"];
    /** @param {string[]} answers @param {string[]} [args] @param {Record<string, unknown>} [extra] */
    const last = async (answers, args = [], extra = {}) => {
      const { ctx, fake } = cliCtx(answers, fakeS3());
      assert.equal(await main(["backup-setup", ...args], { ...ctx, ...extra }), 1);
      return [fake.logs.length, fake.logs.at(-1)];
    };
    assert.deepEqual(await last(["salah"]), [2, "✗ endpoint harus URL https://<account-id>.r2.cloudflarestorage.com atau account ID"]);
    assert.deepEqual(await last([good[0] ?? "", "Salah_"]), [3, "✗ nama bucket: huruf kecil, angka, '-' (3–63 karakter)"]);
    assert.deepEqual(await last([good[0] ?? "", "example-backup", "pendek"]), [4, "✗ Access Key ID tidak valid"]);
    assert.deepEqual(await last(good, [], { readSecret: async () => "pendek" }), [4, "✗ Secret Access Key tidak valid"]);
    assert.deepEqual(await last(good, ["--keep-key"]), [1, "✗ --keep-key: belum ada config backup sebelumnya"]);
    assert.deepEqual(await last(good, ["--public-key", "x"]), [1, "✗ kunci publik harus diawali spb-pub-"]);
    const lost = { ...fakeS3(), listObjects: async () => [] };
    assert.deepEqual(await last(good, [], { s3: () => lost }), [5, "✗ objek tes tidak muncul di daftar bucket"]);
    const changed = { ...fakeS3(), getObject: async () => Buffer.from("lain") };
    assert.deepEqual((await last(good, [], { s3: () => ({ ...changed, listObjects: async (/** @type {string} */ p) => [{ key: `${p}2026-11-24T10-00-01-000Z.txt`, size: 1, lastModified: "" }] }) }))[1], "✗ isi objek tes berbeda saat diunduh");
    assert.equal(fs.existsSync(env.paths.backupConfig), false);
  });

  it("backup-setup: region lama dipakai lagi kalau endpoint sama; endpoint lain = auto", async () => {
    const same = "0123456789abcdef0123456789abcdef";
    for (const [endpoint, region] of [[same, "us-west-004"], ["https://s3.example.com", "auto"]]) {
      configure(undefined, { region: "us-west-004" });
      const s3 = fakeS3();
      /** @type {string[]} */
      const regions = [];
      const { ctx, fake } = cliCtx([endpoint ?? "", "example-backup", "AKIA0123456789ABCDEF"], s3);
      const code = await main(["backup-setup", "--keep-key"], { ...ctx, s3: (config) => (regions.push(config.region), s3) });
      assert.equal(code, 0, fake.logs.join("\n"));
      assert.deepEqual([regions, JSON.parse(fs.readFileSync(env.paths.backupConfig, "utf8")).region], [[region], region]);
      assert.doesNotMatch(fake.logs.join("\n"), /region/i);
    }
  });

  it("backup-restore saat pencadangan berjalan: menunggu 60 detik lalu ditolak, app tidak dihentikan", async () => {
    const { db } = await setupApp();
    const keys = configure();
    db.close();
    const s3 = fakeS3();
    const keyFile = path.join(env.root, "kunci.txt");
    fs.writeFileSync(keyFile, `${keys.privateKey}\n`);
    assert.equal(await main(["backup-now"], cliCtx([], s3).ctx), 0);
    const free = holdLock(env.paths.backupLock, "backup");
    const fake = fakeSystem();
    let ms = 0;
    fake.sys.sleep = async (n) => void (ms += n);
    assert.equal(await main(["backup-restore", "words", "--key-file", keyFile], cliCtx(["words"], s3, fake).ctx), 1);
    free();
    assert.equal(fake.logs.at(-1), "✗ pencadangan sedang berjalan; coba lagi nanti");
    assert.deepEqual([ms, fake.calls], [60_000, []]);
  });

  it("backup-status, backup-verify, backup-restore: teks persis", async () => {
    const { db } = await setupApp();
    const keys = configure();
    db.close();
    await main(["register", "baru"], { paths: env.paths, sys: fakeSystem().sys });
    const s3 = fakeS3();
    const keyFile = path.join(env.root, "kunci.txt");
    fs.writeFileSync(keyFile, `${keys.privateKey}\n`);
    const timer = { runHook: (/** @type {string} */ _cmd, /** @type {string[]} */ args) => (args.includes("NextElapseUSecRealtime") ? { status: 0, stdout: "Wed 2026-11-25 03:00:00 WIB\n", stderr: "" } : undefined) };
    /** @param {string[]} argv @param {string[]} [answers] */
    const lines = async (argv, answers = []) => {
      const { ctx, fake } = cliCtx(answers, s3, fakeSystem(timer));
      assert.equal(await main(argv, ctx), 0, fake.logs.join("\n"));
      return fake.logs.map((l) => l.replace(/\d{4}-\d\d-\d\dT\d\d[:-]\d\d[:-]\d\d(\.\d{3})?Z/g, "<waktu>").replace(/\b\d+ KB/, "<n> KB"));
    };
    await lines(["backup-now"]);
    assert.deepEqual(await lines(["backup-status"]), [
      "Penyimpanan: 0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com / backup",
      `Kunci publik: ${keys.publicKey.slice(0, 20)}…  ·  .env ikut: ya`,
      "Retensi: 14 harian, 8 mingguan, 6 bulanan",
      "Jadwal berikutnya: Wed 2026-11-25 03:00:00 WIB",
      '  baru             - tidak ada yang dicadangkan (isi "backup" di deploy.json)',
      "  words            ✓ <waktu>  <n> KB",
    ]);
    assert.deepEqual(await lines(["backup-verify", "words", "--key-file", keyFile]), [
      "<waktu>.tar.gz.spb: dibuat <waktu>, versi abcdef1",
      "  data/app.db (SQLite) <n> KB",
      "  data/uploads/  <n> KB",
      "  .env",
      "✓ Backup dapat dibuka, checksum cocok, SQLite lolos integrity_check.",
    ]);
    assert.deepEqual(await lines(["backup-restore", "words", "--with-env", "--key-file", keyFile], ["words"]), [
      'Data words akan diganti dengan backup "latest" (termasuk .env). Aplikasi dihentikan sebentar. File lama disimpan sebagai *.sebelum-restore-*.',
      "Ketik nama aplikasi (words) untuk lanjut:",
      "✓ Dipulihkan dari <waktu>.tar.gz.spb: data/app.db, data/uploads, .env",
      "[deploy] sehat: http://127.0.0.1:4300/api/health",
      "words berjalan lagi dan sehat ✅",
    ]);
  });
});

describe("klien S3 (SigV4, fetch palsu)", () => {
  const config = {
    endpoint: "https://akun.r2.cloudflarestorage.com",
    bucket: "backup",
    accessKeyId: "AKIA0123456789ABCDEF",
    secretAccessKey: SECRET,
  };

  it("tanda tangan: scope, header bertanda tangan, deterministik", () => {
    const req = {
      method: "GET",
      host: "akun.r2.cloudflarestorage.com",
      path: "/backup/apps/a%20b",
      query: { prefix: "apps/", "list-type": "2" },
      headers: {},
      payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      accessKeyId: config.accessKeyId,
      secretAccessKey: SECRET,
      region: "auto",
      date: new Date("2026-11-25T20:00:00Z"),
    };
    const a = signV4(req);
    assert.equal(a["x-amz-date"], "20261125T200000Z");
    assert.match(a.authorization ?? "", /^AWS4-HMAC-SHA256 Credential=AKIA0123456789ABCDEF\/20261125\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
    assert.equal(signV4(req).authorization, a.authorization);
    assert.notEqual(signV4({ ...req, path: "/backup/apps/lain" }).authorization, a.authorization);
  });

  it("cocok dengan botocore (AWS CLI v2): vector diambil dari request asli CLI", () => {
    // aws s3api get-object --bucket backup --key "apps/a b+c/2026-11-25T20-00-03Z.tar.gz.spb"
    //   --endpoint-url http://127.0.0.1:35465 --region auto  (kredensial contoh dari dokumentasi AWS)
    const signed = signV4({
      method: "GET",
      host: "127.0.0.1:35465",
      path: "/backup/apps/a%20b%2Bc/2026-11-25T20-00-03Z.tar.gz.spb",
      query: {},
      headers: { "x-amz-checksum-mode": "ENABLED" },
      payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      accessKeyId: "AKIDEXAMPLE0123456789",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      region: "auto",
      date: new Date("2026-11-25T04:51:33Z"),
    });
    assert.match(signed.authorization ?? "", /SignedHeaders=host;x-amz-checksum-mode;x-amz-content-sha256;x-amz-date,/);
    assert.match(signed.authorization ?? "", /Signature=d7f056697f0bc98e9b61ef242e3f308a9f706dedfb0c8cc933fc7885d684c794$/);
  });

  it("daftar objek mengikuti halaman; entitas XML; error tanpa secret", async () => {
    /** @type {string[]} */
    const urls = [];
    const pages = [
      "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok/1</NextContinuationToken><Contents><Key>apps/a&amp;b.spb</Key><Size>10</Size><LastModified>x</LastModified></Contents></ListBucketResult>",
      "<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>apps/c.spb</Key><Size>20</Size><LastModified>y</LastModified></Contents></ListBucketResult>",
    ];
    const s3 = createS3(config, {
      fetch: async (url, init) => {
        urls.push(String(url));
        assert.match(String(/** @type {Record<string, string>} */ (init?.headers).authorization), /^AWS4-HMAC-SHA256 /);
        return new Response(pages.shift() ?? "", { status: 200 });
      },
    });
    assert.deepEqual(
      (await s3.listObjects("apps/")).map((o) => [o.key, o.size]),
      [["apps/a&b.spb", 10], ["apps/c.spb", 20]],
    );
    assert.match(urls[1] ?? "", /continuation-token=tok%2F1/);

    const denied = createS3(config, {
      fetch: async () => new Response(`<Error><Code>AccessDenied</Code><Message>key ${SECRET} salah</Message></Error>`, { status: 403 }),
    });
    const error = await denied.putObject("apps/x", Buffer.from("x")).catch((e) => e);
    assert.ok(error instanceof S3Error);
    assert.equal(error.status, 403);
    assert.doesNotMatch(error.message, new RegExp(SECRET));
  });
});
