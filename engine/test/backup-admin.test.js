// @ts-check
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { backupHeader, backupOverview, disconnectStorage, restoreAndStart, saveStorage, testStorage } from "../lib/backup-admin.js";
import { BackupError, objectKey, openBackup, readBackupConfig, readBackupState, restoreBackup, runBackup, verifyBackup, writeBackupConfig } from "../lib/backup.js";
import { BackupKeyError, decryptFile, decryptFileWithKey, encryptFile, generateBackupKeys, HEADER_LENGTH } from "../lib/backup-crypto.js";
import { main } from "../lib/cli.js";
import { updateDatabases } from "../lib/databases.js";
import { deploy } from "../lib/deploy.js";
import { DeployError } from "../lib/errors.js";
import { appPaths, createAppAccount } from "../lib/registry.js";
import { DEFAULT_RETENTION } from "../lib/retention.js";
import { createS3, S3Error } from "../lib/s3.js";
import { inSpace } from "../lib/spaces.js";
import { createTestEnv, fakeSystem, holdLock, makeArchive, NODE_FILES, nodeManifest, withStreams } from "./helpers.js";

const SECRET = "rahasiaR2/rahasiaR2+rahasiaR2xx=";
const STORAGE = { endpoint: "https://s3.example.com", bucket: "example-backup", accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: SECRET };
/** Ditulis ulang di sini (bukan diimpor): peramban juga memakai nilai beku ini. */
const INFO = "server-platform backup v1";
const FIXTURES = path.join(import.meta.dirname, "fixtures", "backup-v1");

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

/** Penyimpanan palsu di memori; semua permintaan dicatat di calls. */
function fakeS3() {
  /** @type {Map<string, Buffer>} */
  const objects = new Map();
  /** @type {string[]} */
  const calls = [];
  /** @param {string} key */
  const body = (key) => {
    const found = objects.get(key);
    if (!found) throw new S3Error("NoSuchKey", 404, "NoSuchKey");
    return found;
  };
  const client = /** @type {import("../lib/s3.js").S3Client} */ (/** @type {unknown} */ (withStreams({
    async putObject(/** @type {string} */ key, /** @type {Buffer} */ data) {
      calls.push(`put ${key}`);
      objects.set(key, Buffer.from(data));
    },
    async getObject(/** @type {string} */ key) {
      calls.push(`get ${key}`);
      return body(key);
    },
    async getRange(/** @type {string} */ key, /** @type {number} */ start, /** @type {number} */ end) {
      calls.push(`range ${key} ${start}-${end}`);
      return body(key).subarray(start, end + 1);
    },
    async deleteObject(/** @type {string} */ key) {
      calls.push(`delete ${key}`);
      objects.delete(key);
    },
    async listObjects(/** @type {string} */ prefix) {
      calls.push(`list ${prefix}`);
      return [...objects.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.length, lastModified: "" }));
    },
    async createBucket() {},
  })));
  return { objects, calls, client };
}

/** @param {ReturnType<typeof fakeS3>} s3 @param {Parameters<typeof fakeSystem>[0]} [options] */
function context(s3, options) {
  const fake = fakeSystem(options);
  /** @type {import("../lib/backup.js").BackupConfig[]} */
  const configs = [];
  return {
    ...fake,
    configs,
    ctx: {
      paths: env.paths,
      sys: fake.sys,
      s3: (/** @type {import("../lib/backup.js").BackupConfig} */ config) => {
        configs.push(config);
        return s3.client;
      },
    },
  };
}

function configure(keys = generateBackupKeys(), extra = {}) {
  writeBackupConfig(env.paths, { ...STORAGE, region: "auto", publicKey: keys.publicKey, includeEnv: true, retention: DEFAULT_RETENTION, ...extra });
  return keys;
}

/** App ter-deploy dengan satu berkas data. */
async function deployed(name = "words", port = 4300) {
  createAppAccount({ paths: env.paths, sys: fakeSystem().sys }, name);
  const app = appPaths(env.paths, name);
  const archive = makeArchive(env.root, nodeManifest(name, { port, backup: ["data/isi.txt"] }), NODE_FILES);
  await deploy({ paths: env.paths, sys: fakeSystem().sys, name, sha: "abcdef1234", archive, stableMs: 0 });
  fs.writeFileSync(app.env, "TOKEN=rahasia-app\n");
  fs.writeFileSync(path.join(app.shared, "data", "isi.txt"), "lama");
  return app;
}

/** App + satu cadangan; datanya sudah berubah sesudahnya. */
async function backedUp() {
  const app = await deployed();
  const keys = configure();
  const s3 = fakeS3();
  const result = (await runBackup(context(s3).ctx)).words;
  assert.equal(result?.ok, true, result?.error ?? "");
  const data = path.join(app.shared, "data", "isi.txt");
  fs.writeFileSync(data, "baru");
  s3.calls.length = 0;
  return { app, keys, s3, data, key: /** @type {string} */ (result?.key) };
}

/**
 * Yang dikerjakan peramban: kunci satu berkas dari kunci privat dan 48 byte kepalanya, hanya dengan WebCrypto.
 * @param {Buffer} header
 * @param {{ privateKey: string, publicKey: string }} keys
 */
async function browserFileKey(header, keys) {
  const raw = (/** @type {string} */ text) => Buffer.from(/** @type {string} */ (text.split("-").slice(2).join("-")), "base64url");
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), raw(keys.privateKey)]);
  const ephemeral = header.subarray(4, 36);
  const own = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "X25519" }, false, ["deriveBits"]);
  const other = await crypto.subtle.importKey("raw", ephemeral, { name: "X25519" }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "X25519", public: other }, own, 256);
  const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
  const salt = Buffer.concat([ephemeral, raw(keys.publicKey)]);
  return Buffer.from(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: Buffer.from(INFO) }, hkdf, 256));
}

describe("kunci satu berkas", () => {
  it("berkas dari encryptFile terbuka dengan kunci yang dihitung WebCrypto dari 48 byte kepalanya", async () => {
    const keys = generateBackupKeys();
    const src = path.join(env.root, "a.bin");
    fs.writeFileSync(src, crypto.randomBytes(200_000));
    await encryptFile(src, `${src}.spb`, keys.publicKey);
    const fileKey = await browserFileKey(fs.readFileSync(`${src}.spb`).subarray(0, HEADER_LENGTH), keys);
    const out = path.join(env.root, "b.bin");
    await decryptFileWithKey(`${src}.spb`, out, fileKey);
    assert.ok(fs.readFileSync(src).equals(fs.readFileSync(out)));
    assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  });

  it("fixture emas SPB1 terbuka dengan kunci berkasnya", async () => {
    const read = (/** @type {string} */ name) => fs.readFileSync(path.join(FIXTURES, name), "utf8").trim();
    const sample = path.join(FIXTURES, "sample.spb");
    const fileKey = await browserFileKey(fs.readFileSync(sample).subarray(0, HEADER_LENGTH), { privateKey: read("private.txt"), publicKey: read("public.txt") });
    const out = path.join(env.root, "golden.txt");
    await decryptFileWithKey(sample, out, fileKey);
    assert.equal(fs.readFileSync(out, "utf8"), fs.readFileSync(path.join(FIXTURES, "plain.txt"), "utf8"));
  });

  it("fileKey salah atau bukan 32 byte → BackupKeyError, tidak ada berkas hasil", async () => {
    const keys = generateBackupKeys();
    const dir = path.join(env.root, "kerja");
    fs.mkdirSync(dir);
    const src = path.join(dir, "a.spb");
    fs.writeFileSync(path.join(env.root, "a"), Buffer.alloc(300_000, 7));
    await encryptFile(path.join(env.root, "a"), src, keys.publicKey);
    const right = await browserFileKey(fs.readFileSync(src).subarray(0, HEADER_LENGTH), keys);
    const bad = [crypto.randomBytes(32), right.subarray(0, 31), Buffer.concat([right, Buffer.alloc(1)]), Buffer.alloc(0), right.toString("base64"), undefined];
    for (const fileKey of bad) {
      await assert.rejects(decryptFileWithKey(src, path.join(dir, "b"), /** @type {any} */ (fileKey)), BackupKeyError);
      assert.deepEqual(fs.readdirSync(dir), ["a.spb"]);
    }
    // Terpotong: tag di ujungnya bukan tag lagi.
    fs.truncateSync(src, 200_000);
    await assert.rejects(decryptFileWithKey(src, path.join(dir, "b"), right), BackupKeyError);
    // 64 byte = kepala + tag tanpa isi.
    for (const size of [64, 63, 0]) {
      fs.truncateSync(src, size);
      const tooShort = (/** @type {unknown} */ e) => e instanceof BackupKeyError && e.message === "file backup terlalu pendek / rusak";
      await assert.rejects(decryptFileWithKey(src, path.join(dir, "b"), right), tooShort, String(size));
      await assert.rejects(decryptFile(src, path.join(dir, "b"), keys.privateKey), tooShort, String(size));
    }
    assert.deepEqual(fs.readdirSync(dir), ["a.spb"]);
  });

  it("fileKey hanya menerima kunci objek persis, bukan 'latest'", async () => {
    const { keys, s3, key } = await backedUp();
    const { ctx } = context(s3);
    const fileKey = await browserFileKey(/** @type {Buffer} */ (s3.objects.get(key)), keys);
    const verified = await verifyBackup(ctx, s3.client, "words", key, { fileKey });
    assert.deepEqual([verified.key, verified.problems], [key, []]);

    s3.objects.set(key.replace("apps/words/", "apps/words2/"), /** @type {Buffer} */ (s3.objects.get(key)));
    s3.calls.length = 0;
    const refused = ["latest", path.basename(key), key.replace("apps/words/", "apps/words2/"), key.replace("words/", "words/../words/"), key.replace("words/", "words/lain/"), `${key} `, ""];
    for (const which of refused) await assert.rejects(openBackup(ctx, s3.client, "words", which, { fileKey }), BackupError, which);
    assert.deepEqual(s3.calls, [], "ditolak sebelum menghubungi penyimpanan");
    await assert.rejects(openBackup(ctx, s3.client, "words", objectKey("words", new Date(0)), { fileKey }), /tidak ditemukan/);
    // Kunci privat (bentuk teks, dipakai CLI) tetap menerima ketiganya.
    for (const which of ["latest", path.basename(key), key]) assert.equal((await verifyBackup(ctx, s3.client, "words", which, keys.privateKey)).key, key);
  });

  it("fileKey salah: tidak ada yang diubah dan folder kerja dibersihkan; bukan 32 byte: tidak mengunduh", async () => {
    const { s3, key, data } = await backedUp();
    const { ctx, calls } = context(s3);
    await assert.rejects(restoreBackup(ctx, s3.client, "words", key, { fileKey: crypto.randomBytes(32) }, { withEnv: true }), BackupKeyError);
    s3.calls.length = 0;
    await assert.rejects(restoreBackup(ctx, s3.client, "words", key, { fileKey: Buffer.alloc(16) }, { withEnv: true }), BackupKeyError);
    assert.deepEqual(s3.calls, []);
    assert.equal(fs.readFileSync(data, "utf8"), "baru");
    assert.deepEqual(calls, []);
    assert.deepEqual(fs.readdirSync(env.paths.backupTmp), []);
  });
});

describe("getRange", () => {
  /** @param {(init: RequestInit) => Response} answer */
  const client = (answer) => createS3(STORAGE, { fetch: /** @type {typeof fetch} */ (async (_url, init) => answer(init ?? {})) });

  it("meminta rentang yang ditandatangani dan mengembalikan isinya", async () => {
    /** @type {Record<string, string>} */
    let headers = {};
    const s3 = client((init) => {
      headers = /** @type {Record<string, string>} */ (init.headers);
      return new Response("bcd", { status: 206 });
    });
    assert.equal((await s3.getRange("apps/x", 1, 3)).toString(), "bcd");
    assert.equal(headers.range, "bytes=1-3");
    assert.match(headers.authorization ?? "", /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,/);
  });

  for (const status of [200, 206]) {
    it(`server mengirim lebih dari yang diminta (${status}) → berhenti membaca dan aliran dibatalkan`, async () => {
      let sent = 0;
      let cancelled = false;
      const body = new ReadableStream({
        pull(controller) {
          assert.ok(sent < 100, "aliran tanpa akhir terus dibaca");
          controller.enqueue(Buffer.alloc(10, 97 + sent));
          sent += 1;
        },
        cancel() {
          cancelled = true;
        },
      });
      const got = await client(() => new Response(body, { status })).getRange("apps/x", 5, 24);
      // 200 = seluruh berkas, jadi 5 byte pertama dilewati; 206 = sudah mulai dari byte ke-5.
      assert.equal(got.toString(), status === 200 ? `aaaaa${"b".repeat(10)}ccccc` : "a".repeat(10) + "b".repeat(10));
      assert.equal(cancelled, true);
      assert.ok(sent <= 5, `${sent} potongan dibaca`);
    });
  }

  it("berkas lebih pendek dari rentang → yang ada saja; status lain → S3Error", async () => {
    assert.equal((await client(() => new Response("ab", { status: 206 })).getRange("apps/x", 0, 47)).toString(), "ab");
    for (const status of [204, 304, 416, 404, 500]) {
      await assert.rejects(client(() => new Response(null, { status })).getRange("apps/x", 0, 47), S3Error, String(status));
    }
  });

  it("aliran putus di tengah → S3Error", async () => {
    const body = new ReadableStream({
      pull(controller) {
        controller.error(new Error("terminated"));
      },
    });
    await assert.rejects(client(() => new Response(body, { status: 206 })).getRange("apps/x", 0, 47), S3Error);
  });

  it("getObject: aliran putus di tengah → S3Error tanpa secret", async () => {
    const body = new ReadableStream({
      pull(controller) {
        controller.error(new Error(`terminated ${SECRET}`));
      },
    });
    await assert.rejects(
      client(() => new Response(body, { status: 200 })).getObject("apps/x"),
      (/** @type {unknown} */ e) => e instanceof S3Error && e.message === "Penyimpanan tidak dapat dihubungi: terminated <rahasia>",
    );
  });

  it("listObjects: aliran putus di tengah → S3Error tanpa secret", async () => {
    const body = new ReadableStream({
      pull(controller) {
        controller.error(new Error(`terminated ${SECRET}`));
      },
    });
    await assert.rejects(
      client(() => new Response(body, { status: 200 })).listObjects("apps/x/"),
      (/** @type {unknown} */ e) => e instanceof S3Error && e.message === "Penyimpanan tidak dapat dihubungi: terminated <rahasia>",
    );
  });
});

describe("backupHeader", () => {
  it("48 byte kepala dalam base64, tanpa mengunduh berkasnya; kuncinya cocok untuk membuka", async () => {
    const { keys, s3, key } = await backedUp();
    const { ctx } = context(s3);
    const header = Buffer.from(await backupHeader(ctx, "words", key), "base64");
    assert.ok(header.equals(/** @type {Buffer} */ (s3.objects.get(key)).subarray(0, 48)));
    assert.deepEqual(s3.calls, ["list apps/words/", `range ${key} 0-47`]);
    const verified = await verifyBackup(ctx, s3.client, "words", key, { fileKey: await browserFileKey(header, keys) });
    assert.deepEqual(verified.problems, []);
  });

  it("backupHeader menolak kunci di luar apps/<app>/ dan berkas ≤ 64 byte", async () => {
    configure();
    const s3 = fakeS3();
    const { ctx } = context(s3);
    const name = "2026-12-22T00-00-00Z.tar.gz.spb";
    const outside = [
      `apps/words2/${name}`,
      `apps/lain/${name}`,
      `apps/words/../lain/${name}`,
      `apps/words/x/${name}`,
      `/apps/words/${name}`,
      `x/apps/words/${name}`,
      name,
      "apps/words/catatan.txt",
      "apps/words/",
      "latest",
      "",
    ];
    for (const key of outside) {
      s3.objects.set(key, Buffer.alloc(100));
      await assert.rejects(backupHeader(ctx, "words", key), BackupError, key);
    }
    await assert.rejects(backupHeader(ctx, "words", /** @type {any} */ (undefined)), BackupError);
    await assert.rejects(backupHeader(ctx, "words/../lain", `apps/words/../lain/${name}`), BackupError);
    assert.deepEqual(s3.calls, []);

    const key = `apps/words/${name}`;
    await assert.rejects(backupHeader(ctx, "words", key), /tidak ditemukan/);
    for (const size of [63, 64]) {
      s3.objects.set(key, Buffer.alloc(size));
      await assert.rejects(backupHeader(ctx, "words", key), /terlalu pendek/);
    }
    s3.objects.set(key, Buffer.alloc(65));
    assert.equal(Buffer.from(await backupHeader(ctx, "words", key), "base64").length, 48);
    // Penyimpanan mengirim kurang dari yang diminta.
    s3.client.getRange = async () => Buffer.alloc(47);
    await assert.rejects(backupHeader(ctx, "words", key), /terlalu pendek/);
  });

  it("belum diatur → ditolak", async () => {
    await assert.rejects(backupHeader(context(fakeS3()).ctx, "words", objectKey("words", new Date(0))), /belum diatur/);
  });
});

describe("penyimpanan cadangan", () => {
  it("saveStorage dengan tes gagal tidak mengubah config lama; region tersimpan; bawaan 'auto'", async () => {
    const keys = configure(undefined, { includeEnv: false, retention: { daily: 3, weekly: 2, monthly: 1 } });
    const before = fs.readFileSync(env.paths.backupConfig, "utf8");
    const down = fakeS3();
    down.client.putObject = async () => {
      throw new S3Error("R2 menolak PUT (403 AccessDenied)", 403, "AccessDenied");
    };
    const next = { ...STORAGE, endpoint: "https://s3.us-west-004.example.com/", bucket: "bucket-baru", region: "us-west-004" };
    await assert.rejects(saveStorage(context(down).ctx, next, null), S3Error);
    assert.equal(fs.readFileSync(env.paths.backupConfig, "utf8"), before);

    const s3 = fakeS3();
    const c = context(s3);
    await saveStorage(c.ctx, next, null);
    assert.equal(c.configs[0]?.region, "us-west-004", "region ikut dipakai saat tes");
    assert.deepEqual(readBackupConfig(env.paths), {
      ...next,
      endpoint: "https://s3.us-west-004.example.com",
      publicKey: keys.publicKey,
      includeEnv: false,
      retention: { daily: 3, weekly: 2, monthly: 1 },
    });
    assert.equal(fs.statSync(env.paths.backupConfig).mode & 0o777, 0o600);
    assert.equal(s3.objects.size, 0, "objek tes dihapus lagi");

    for (const region of [undefined, "", " "]) {
      await saveStorage(context(fakeS3()).ctx, { ...STORAGE, region }, null);
      assert.equal(readBackupConfig(env.paths)?.region, "auto");
    }
  });

  it("saveStorage tanpa region: endpoint sama memakai region lama (juga saat tes), endpoint lain 'auto'; kosong = 'auto'", async () => {
    const cases = /** @type {const} */ ([
      [{}, "us-west-004"],
      [{ endpoint: `${STORAGE.endpoint}/` }, "us-west-004"],
      [{ endpoint: "https://lain.example.com" }, "auto"],
      [{ region: "" }, "auto"],
      [{ region: "eu-central-1" }, "eu-central-1"],
    ]);
    for (const [change, region] of cases) {
      configure(undefined, { region: "us-west-004" });
      const c = context(fakeS3());
      await saveStorage(c.ctx, { ...STORAGE, ...change }, null);
      assert.deepEqual([c.configs[0]?.region, readBackupConfig(env.paths)?.region], [region, region], JSON.stringify(change));
    }
  });

  it("config lama tanpa region tetap terbaca sebagai 'auto'", async () => {
    configure(undefined, { region: undefined });
    assert.equal("region" in JSON.parse(fs.readFileSync(env.paths.backupConfig, "utf8")), false);
    assert.equal(readBackupConfig(env.paths)?.region, "auto");
  });

  it("mengganti penyimpanan dengan publicKey null memakai kunci lama; tanpa config lama → ditolak", async () => {
    const s3 = fakeS3();
    await assert.rejects(saveStorage(context(s3).ctx, STORAGE, null), DeployError);
    assert.deepEqual(s3.calls, [], "ditolak sebelum tes koneksi");
    assert.equal(fs.existsSync(env.paths.backupConfig), false);

    const first = generateBackupKeys();
    await saveStorage(context(s3).ctx, STORAGE, first.publicKey);
    assert.deepEqual(readBackupConfig(env.paths), { ...STORAGE, region: "auto", publicKey: first.publicKey, includeEnv: true, retention: DEFAULT_RETENTION });
    await saveStorage(context(s3).ctx, { ...STORAGE, bucket: "bucket-baru" }, null);
    assert.equal(readBackupConfig(env.paths)?.publicKey, first.publicKey);
    const second = generateBackupKeys();
    await saveStorage(context(s3).ctx, STORAGE, second.publicKey);
    assert.equal(readBackupConfig(env.paths)?.publicKey, second.publicKey);
  });

  it("kunci publik atau isian salah → ditolak sebelum tes koneksi; pesannya tidak memuat isian", async () => {
    const keys = configure();
    const s3 = fakeS3();
    const { ctx } = context(s3);
    for (const bad of ["", "x", keys.privateKey, `${keys.publicKey}A`]) await assert.rejects(saveStorage(ctx, STORAGE, bad), BackupKeyError);
    const wrong = [
      { endpoint: "http://s3.example.com" },
      { endpoint: "https://s3.example.com/bucket" },
      { bucket: "Salah_" },
      { accessKeyId: "pendek" },
      { secretAccessKey: `${SECRET}\n!` },
      { region: "us west" },
      { region: "a\r\nx-amz-acl: public-read" },
      ...["endpoint", "bucket", "accessKeyId", "secretAccessKey", "region"].map((field) => ({ [field]: 5 })),
      { endpoint: undefined },
      { secretAccessKey: undefined },
    ];
    for (const change of wrong) {
      const error = await saveStorage(ctx, /** @type {any} */ ({ ...STORAGE, ...change }), null).then(
        () => assert.fail(JSON.stringify(change)),
        (e) => e,
      );
      assert.ok(error instanceof DeployError || error instanceof BackupError, `${JSON.stringify(change)}: ${error}`);
      assert.ok(!error.message.includes(SECRET));
    }
    await assert.rejects(testStorage(ctx, /** @type {any} */ (null)), BackupError);
    assert.deepEqual(s3.calls, []);
  });

  it("testStorage: isi atau daftar yang tidak cocok ditolak; gagal menghapus hanya jadi catatan", async () => {
    const lost = fakeS3();
    lost.client.listObjects = async () => [];
    await assert.rejects(testStorage(context(lost).ctx, STORAGE), /objek tes tidak muncul di daftar bucket/);
    const changed = fakeS3();
    changed.client.getObject = async () => Buffer.from("lain");
    await assert.rejects(testStorage(context(changed).ctx, STORAGE), /isi objek tes berbeda/);
    const locked = fakeS3();
    locked.client.deleteObject = async () => {
      throw new S3Error("object locked", 403, "AccessDenied");
    };
    const c = context(locked);
    await testStorage(c.ctx, STORAGE);
    assert.deepEqual(c.logs, ["! objek tes tidak dapat dihapus (bucket lock?): object locked"]);
    assert.equal(fs.existsSync(env.paths.backupConfig), false);
  });
});

describe("penyimpanan yang diputuskan, dari terminal", () => {
  const ANSWERS = [STORAGE.endpoint, STORAGE.bucket, STORAGE.accessKeyId, "SUDAH"];
  /** @param {string[]} args @param {ReturnType<typeof context>} [c] */
  async function cli(args, c = context(fakeS3())) {
    const queue = [...ANSWERS];
    const code = await main(args, { ...c.ctx, ask: async () => queue.shift() ?? "", readSecret: async () => SECRET });
    return { code, logs: c.logs, configs: c.configs };
  }

  it("backup-status menyebut --keep-key; backup-setup biasa memperingatkan tentang kunci lama sebelum meminta SUDAH", async () => {
    assert.deepEqual((await cli(["backup-status"])).logs, ["Backup belum diatur: sudo shiplite backup-setup"]);
    const { publicKey } = configure();
    await disconnectStorage(context(fakeS3()).ctx);
    assert.deepEqual((await cli(["backup-status"])).logs, ["Backup belum diatur: sudo shiplite backup-setup --keep-key"]);

    const plain = await cli(["backup-setup"]);
    assert.equal(plain.code, 0, plain.logs.join("\n"));
    const warned = plain.logs.findIndex((line) => line.includes("kunci privat lama") && line.includes("sudo shiplite backup-setup --keep-key"));
    assert.ok(warned >= 0 && warned < plain.logs.findIndex((line) => line.includes("SUDAH")), plain.logs.join("\n"));
    assert.notEqual(readBackupConfig(env.paths)?.publicKey, publicKey);
    // Kunci lama sudah diganti dengan sadar: tidak diperingatkan lagi.
    assert.doesNotMatch((await cli(["backup-setup"])).logs.join("\n"), /kunci privat lama/);
  });

  it("--keep-key memakai kunci dan region lama untuk endpoint yang sama; endpoint lain = auto", async () => {
    for (const [endpoint, region] of [[STORAGE.endpoint, "us-west-004"], ["https://lain.example.com", "auto"]]) {
      const { publicKey } = configure(undefined, { endpoint, region: "us-west-004" });
      await disconnectStorage(context(fakeS3()).ctx);
      const { code, logs, configs } = await cli(["backup-setup", "--keep-key"]);
      assert.equal(code, 0, logs.join("\n"));
      const config = readBackupConfig(env.paths);
      assert.deepEqual([config?.publicKey, config?.region, configs[0]?.region], [publicKey, region, region]);
    }
  });

  it("--region is tested and stored, also instead of the region known for that endpoint; without a value or a wrong one nothing is asked", async () => {
    const { publicKey } = configure(undefined, { endpoint: STORAGE.endpoint, region: "us-west-004" });
    const { code, logs, configs } = await cli(["backup-setup", "--keep-key", "--region", "ap-southeast-3"]);
    assert.equal(code, 0, logs.join("\n"));
    const config = readBackupConfig(env.paths);
    assert.deepEqual([config?.publicKey, config?.region, configs[0]?.region], [publicKey, "ap-southeast-3", "ap-southeast-3"]);
    for (const args of [["--region"], ["--region", "--keep-key"], ["--region", "AP Selatan"]]) {
      const wrong = await cli(["backup-setup", ...args]);
      assert.equal(wrong.code, 1, args.join(" "));
      assert.deepEqual(wrong.logs, ["✗ region: huruf kecil, angka, '-' (kosong = auto)"], args.join(" "));
    }
    assert.equal(readBackupConfig(env.paths)?.region, "ap-southeast-3");
  });

  it("menyimpan dan memutuskan menunggu kunci pencadangan; tes koneksi tidak memegangnya", async () => {
    const { publicKey } = configure();
    const before = fs.readFileSync(env.paths.backupConfig, "utf8");
    const free = holdLock(env.paths.backupLock, "backup");
    const s3 = fakeS3();
    await assert.rejects(saveStorage(context(s3).ctx, { ...STORAGE, bucket: "bucket-baru" }, null), /pencadangan sedang berjalan; coba lagi nanti/);
    assert.equal(s3.calls.length, 4, "tes koneksi tetap jalan");
    await assert.rejects(disconnectStorage(context(s3).ctx), /pencadangan sedang berjalan/);
    assert.equal(fs.readFileSync(env.paths.backupConfig, "utf8"), before);
    free();
    // Diputuskan selagi tes koneksi berjalan: kunci lamanya tetap ditemukan.
    const c = context(s3);
    const { getObject } = s3.client;
    s3.client.getObject = async (key) => {
      assert.equal(fs.existsSync(env.paths.backupLock), false);
      await disconnectStorage(context(s3).ctx);
      return getObject(key);
    };
    await saveStorage(c.ctx, STORAGE, null);
    assert.equal(readBackupConfig(env.paths)?.publicKey, publicKey);
    assert.equal(fs.existsSync(env.paths.backupKept), false);
  });

  it("backup-run: penyimpanan diputuskan selagi menunggu kunci = dilewati, keluar 0; backup-now tetap galat", async () => {
    configure();
    const free = holdLock(env.paths.backupLock, "backup");
    const c = context(fakeS3());
    c.ctx.sys.sleep = async () => {
      fs.rmSync(env.paths.backupConfig, { force: true });
      free();
    };
    const { code, logs } = await cli(["backup-run"], c);
    assert.deepEqual([code, logs], [0, ["Backup belum diatur (sudo shiplite backup-setup); dilewati."]]);
    assert.equal((await cli(["backup-now"])).code, 1);
  });
});

describe("backupOverview", () => {
  const NEXT = "Wed 2026-12-23 03:00:00 WIB";
  /** @param {{ status: number, stdout: string }} answer */
  const timer = (answer) => ({
    runHook: (/** @type {string} */ _cmd, /** @type {string[]} */ args) => (args.includes("NextElapseUSecRealtime") ? { stderr: "", ...answer } : undefined),
  });

  it("belum diatur", () => {
    assert.deepEqual(backupOverview(context(fakeS3()).ctx), { configured: false });
  });

  it("isi config tanpa kredensial, app beserta alasan tidak dicadangkan, tanpa jaringan", async () => {
    const { keys, s3 } = await backedUp();
    const sys = fakeSystem().sys;
    createAppAccount({ paths: env.paths, sys }, "baru");
    createAppAccount({ paths: env.paths, sys }, "situs");
    const site = { name: "situs", type: "static", domains: ["situs.example.com"], package: ["dist"], root: "dist" };
    await deploy({ paths: env.paths, sys, name: "situs", sha: "abcdef1234", archive: makeArchive(env.root, site, { "dist/index.html": "hai" }), stableMs: 0 });
    await deployed("lain", 4301);

    const c = context(s3, timer({ status: 0, stdout: `${NEXT}\n` }));
    const state = readBackupState(env.paths);
    assert.deepEqual(backupOverview(c.ctx), {
      configured: true,
      endpointHost: "s3.example.com",
      bucket: "example-backup",
      region: "auto",
      publicKey: keys.publicKey,
      includeEnv: true,
      retention: DEFAULT_RETENTION,
      // systemctl mencetak jam server, tanpa zona yang bisa dibaca peramban.
      nextRunAt: new Date(2026, 11, 23, 3, 0, 0).toISOString(),
      lastRun: state.lastRun,
      apps: [
        { name: "baru", planned: false, reason: "no-backup", last: null, unlisted: [] },
        { name: "lain", planned: true, reason: null, last: null, unlisted: [] },
        { name: "situs", planned: false, reason: "static", last: null, unlisted: [] },
        { name: "words", planned: true, reason: null, last: state.apps.words, unlisted: [] },
      ],
    });
    assert.notEqual(state.lastRun, null);
    assert.deepEqual(s3.calls, []);
    assert.deepEqual(c.configs, []);
  });

  it("shared folders with data that the backup leaves out are named; caches and logs are not", async () => {
    configure();
    createAppAccount({ paths: env.paths, sys: fakeSystem().sys }, "words");
    const release = async (/** @type {string} */ sha, /** @type {object} */ folders) => {
      const archive = makeArchive(env.root, nodeManifest("words", { port: 4300, ...folders }), NODE_FILES);
      await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "words", sha, archive, stableMs: 0 });
      const view = backupOverview(context(fakeS3()).ctx);
      return view.configured && view.apps[0]?.unlisted;
    };
    const shared = ["data", "uploads", "cache", "storage/logs", "runtime/uploads"];
    assert.deepEqual(await release("abcdef1", { shared, backup: ["data/isi.txt"] }), ["uploads", "runtime/uploads"]);
    assert.deepEqual(await release("abcdef2", { shared }), ["data", "uploads", "runtime/uploads"]);
    assert.deepEqual(await release("abcdef3", { shared: ["data", "tmp"], backup: ["data"] }), []);
  });

  it("jadwal tidak bisa dibaca → null", () => {
    configure();
    for (const answer of [{ status: 1, stdout: NEXT }, { status: 0, stdout: "\n" }, { status: 0, stdout: "n/a\n" }, { status: 127, stdout: "" }]) {
      const view = backupOverview(context(fakeS3(), timer(answer)).ctx);
      assert.equal(view.configured && view.nextRunAt, null, JSON.stringify(answer));
    }
  });
});

describe("restoreAndStart", () => {
  it("memulihkan dengan kunci berkas, menyalakan app, memegang kunci app selama itu", async () => {
    const { app, keys, s3, key, data } = await backedUp();
    fs.writeFileSync(app.env, "TOKEN=baru\n");
    /** @type {string[]} */
    const held = [];
    const c = context(s3, {
      runHook: (cmd, args) => {
        if (cmd === "systemctl" && ["stop", "restart"].includes(args[0] ?? "")) held.push(`${args[0]} ${JSON.parse(fs.readFileSync(app.lock, "utf8")).kind}`);
        return undefined;
      },
    });
    const fileKey = await browserFileKey(/** @type {Buffer} */ (s3.objects.get(key)), keys);
    const result = await restoreAndStart(c.ctx, "words", key, { fileKey }, { withEnv: true });
    assert.deepEqual([result.key, result.restored, result.started], [key, ["data/isi.txt", ".env"], true]);
    assert.equal(fs.readFileSync(data, "utf8"), "lama");
    assert.equal(fs.readFileSync(app.env, "utf8"), "TOKEN=rahasia-app\n");
    assert.deepEqual(held, ["stop restore", "restart restore"]);
    assert.equal(fs.existsSync(app.lock), false);
    const output = [...c.logs, ...c.calls].join("\n");
    for (const encoding of /** @type {const} */ (["hex", "base64", "base64url"])) assert.ok(!output.includes(fileKey.toString(encoding)));
  });

  it("the variables of its databases are put back from the list before the app starts, also with the old .env", async () => {
    const { app, keys, s3 } = await backedUp();
    const own = inSpace(context(s3).ctx, "main");
    /** @type {import("../lib/databases.js").Connection} */
    const connection = { engine: "postgres", host: "127.0.0.1", port: 5432, database: "toko", user: "u_aaaabbbbcccc", password: "sandi-sekarang", tls: "off", ca: null, options: "" };
    const variables = [{ name: "TOKEN", part: /** @type {const} */ ("password") }, { name: "DB_HOST", part: /** @type {const} */ ("host") }];
    const record = { id: "dtoko0001", name: "toko", origin: /** @type {const} */ ("created"), connection, backup: true, connectionLimit: 15, createdAt: "2026-12-24T00:00:00.000Z", links: [{ app: "words", variables }], previous: [], pending: null };
    await updateDatabases(own, () => [record]);
    for (const withEnv of [true, false]) {
      fs.writeFileSync(app.env, "TOKEN=salah\nLAIN=tetap\n");
      /** .env at each start. @type {string[]} */
      const started = [];
      const c = context(s3, { runHook: (cmd, args) => void (cmd === "systemctl" && args[0] === "restart" && started.push(fs.readFileSync(app.env, "utf8"))) });
      await restoreAndStart(c.ctx, "words", "latest", keys.privateKey, { withEnv });
      assert.deepEqual(started, [`TOKEN=sandi-sekarang\n${withEnv ? "" : "LAIN=tetap\n"}DB_HOST=127.0.0.1\n`]);
      assert.match(c.logs.join("\n"), /Variabel database dipasang lagi.*TOKEN, DB_HOST/);
      assert.doesNotMatch([...c.logs, ...c.calls].join("\n"), /sandi-sekarang/);
    }
    // A list that cannot be read stops the restore before anything changes.
    fs.writeFileSync(own.paths.databases, "{rusak");
    fs.writeFileSync(app.env, "TOKEN=salah\n");
    const c = context(s3);
    await assert.rejects(restoreAndStart(c.ctx, "words", "latest", keys.privateKey, { withEnv: true }), /database/);
    assert.deepEqual([fs.readFileSync(app.env, "utf8"), c.calls.filter((call) => call.startsWith("systemctl"))], ["TOKEN=salah\n", []]);
  });

  for (const restart of [0, 1]) {
    it(`the disk use of the space is measured after the data was restored (restart of the app ends with ${restart})`, async () => {
      const { keys, s3, data } = await backedUp();
      /** Content of the data at each measurement. @type {string[]} */
      const seen = [];
      const c = context(s3, {
        runHook: (cmd, args) => {
          if (args.includes("du")) seen.push(fs.readFileSync(data, "utf8"));
          return cmd === "systemctl" && args[0] === "restart" && restart !== 0 ? { status: restart, stdout: "", stderr: "gagal" } : undefined;
        },
      });
      const failed = await restoreAndStart(c.ctx, "words", "latest", keys.privateKey, { withEnv: false }).then(() => false, () => true);
      assert.deepEqual([failed, seen], [restart !== 0, ["lama"]]);
    });
  }

  it("restoreAndStart app yang belum pernah di-deploy memulihkan data tanpa mencoba start", async () => {
    const { app, keys, s3, data } = await backedUp();
    // Dihapus tanpa --purge lalu didaftarkan lagi: tidak ada versi aktif.
    fs.rmSync(app.registration);
    createAppAccount({ paths: env.paths, sys: fakeSystem().sys }, "words");
    const c = context(s3);
    const result = await restoreAndStart(c.ctx, "words", "latest", keys.privateKey, { withEnv: false });
    assert.equal(result.started, false);
    assert.equal(fs.readFileSync(data, "utf8"), "lama");
    assert.deepEqual(c.calls.filter((call) => call.startsWith("systemctl")), []);
  });

  it("app sibuk, tidak terdaftar, atau cadangan belum diatur → tidak ada yang disentuh", async () => {
    const { app, keys, s3, data } = await backedUp();
    const c = context(s3);
    const free = holdLock(app.lock, "deploy");
    await assert.rejects(restoreAndStart(c.ctx, "words", "latest", keys.privateKey, { withEnv: false }), /aplikasi sedang di-deploy/);
    free();
    await assert.rejects(restoreAndStart(c.ctx, "tidak-ada", "latest", keys.privateKey, { withEnv: false }), /belum terdaftar/);
    await assert.rejects(restoreAndStart(c.ctx, "../apps/words", "latest", keys.privateKey, { withEnv: false }), /belum terdaftar/);
    fs.rmSync(env.paths.backupConfig);
    await assert.rejects(restoreAndStart(c.ctx, "words", "latest", keys.privateKey, { withEnv: false }), /backup belum diatur/);
    assert.deepEqual([s3.calls, c.calls, fs.readFileSync(data, "utf8")], [[], [], "baru"]);
  });

  it("pencadangan sedang berjalan → menunggu paling lama 60 detik lalu ditolak; tidak ada yang dihentikan atau diunduh", async () => {
    const { app, keys, s3, data } = await backedUp();
    /** @param {string} kind @param {() => void} [onSleep] */
    const attempt = async (kind, onSleep) => {
      const free = holdLock(env.paths.backupLock, kind);
      const c = context(s3);
      let ms = 0;
      c.sys.sleep = async (n) => {
        ms += n;
        assert.equal(JSON.parse(fs.readFileSync(app.lock, "utf8")).kind, "restore", "kunci app dipegang lebih terlebih dahulu");
        if (onSleep) free();
      };
      const error = await restoreAndStart({ ...c.ctx, stableMs: 0 }, "words", "latest", keys.privateKey, { withEnv: false }).then(() => null, (e) => e);
      free();
      return { error, ms, calls: c.calls };
    };
    for (const [kind, message] of [["backup", "pencadangan sedang berjalan; coba lagi nanti"], ["restore", "pemulihan lain sedang berjalan; coba lagi nanti"]]) {
      const busy = await attempt(kind ?? "");
      assert.ok(busy.error instanceof DeployError);
      assert.deepEqual([busy.error.message, busy.ms, busy.calls, s3.calls], [message, 60_000, [], []]);
      assert.equal(fs.readFileSync(data, "utf8"), "baru");
      assert.equal(fs.existsSync(app.lock), false);
    }
    const waited = await attempt("backup", () => {});
    assert.deepEqual([waited.error, waited.ms], [null, 500]);
    assert.equal(fs.readFileSync(data, "utf8"), "lama");
  });

  it("kunci cadangan dipegang selama data diganti: pencadangan yang mulai saat itu ditolak atau menunggu; lepas sebelum app dinyalakan", async () => {
    const { keys, s3 } = await backedUp();
    /** @type {string[]} */
    const seen = [];
    /** @type {Promise<unknown>[]} */
    const backups = [];
    const c = context(s3, {
      runHook: (cmd, args) => {
        if (cmd !== "systemctl" || !["stop", "restart"].includes(args[0] ?? "")) return undefined;
        const held = fs.existsSync(env.paths.backupLock);
        seen.push(`${args[0]} ${held ? JSON.parse(fs.readFileSync(env.paths.backupLock, "utf8")).kind : "bebas"}`);
        if (args[0] === "stop") backups.push(runBackup(context(s3).ctx).then(() => "jalan", (e) => e.message));
        return undefined;
      },
    });
    await restoreAndStart(c.ctx, "words", "latest", keys.privateKey, { withEnv: false });
    assert.deepEqual(seen, ["stop restore", "restart bebas"]);
    assert.deepEqual(await Promise.all(backups), ["pemulihan sedang berjalan; coba lagi nanti"]);
    assert.equal(fs.existsSync(env.paths.backupLock), false);

    const free = holdLock(env.paths.backupLock, "restore");
    const night = context(s3);
    night.sys.sleep = async () => free();
    assert.equal((await runBackup(night.ctx, { waitMs: 30 * 60_000 })).words?.ok, true);
  });

  it("restore gagal → kunci cadangan dilepas", async () => {
    const { s3, key } = await backedUp();
    await assert.rejects(restoreAndStart(context(s3).ctx, "words", key, { fileKey: crypto.randomBytes(32) }, { withEnv: false }), BackupKeyError);
    assert.equal(fs.existsSync(env.paths.backupLock), false);
  });

  it("data pulih tapi app tidak sehat → pesan yang sama dengan CLI", async () => {
    const { keys, s3, data } = await backedUp();
    const c = context(s3, { activeState: () => "failed" });
    await assert.rejects(
      restoreAndStart(c.ctx, "words", "latest", keys.privateKey, { withEnv: false }),
      (/** @type {unknown} */ error) =>
        error instanceof BackupError &&
        error.message === "app@words.service crash saat start\nData sudah dipulihkan, tetapi words belum sehat (sudo shiplite status words).",
    );
    assert.equal(fs.readFileSync(data, "utf8"), "lama");
  });
});

describe("restore: app gagal dihentikan", () => {
  it("systemctl stop mengembalikan gagal → app dinyalakan lagi, data tidak diubah", async () => {
    const { keys, s3, data } = await backedUp();
    const c = context(s3, {
      runHook: (cmd, args) => (cmd === "systemctl" && args[0] === "stop" ? { status: 1, stdout: "", stderr: "Job failed" } : undefined),
    });
    await assert.rejects(
      restoreAndStart(c.ctx, "words", "latest", keys.privateKey, { withEnv: false }),
      (/** @type {unknown} */ e) =>
        e instanceof BackupError &&
        e.message === "restore gagal: systemctl stop app@words.service gagal (kode 1):\nJob failed\nData tidak diubah; words dinyalakan lagi.",
    );
    assert.deepEqual(c.calls.filter((call) => /^systemctl (stop|start)/.test(call)), ["systemctl stop app@words.service", "systemctl start app@words.service"]);
    assert.equal(fs.readFileSync(data, "utf8"), "baru");
  });
});

describe("sisa folder kerja", () => {
  const HOUR = 3_600_000;

  /** @param {string} name @param {number} hours umur menurut jam sys @param {Date} now */
  function leftover(name, hours, now) {
    const dir = path.join(env.paths.backupTmp, name);
    fs.mkdirSync(path.join(dir, "isi", "files"), { recursive: true });
    fs.writeFileSync(path.join(dir, "isi", "files", "app.db"), "data pelanggan");
    const time = new Date(now.getTime() - hours * HOUR);
    fs.utimesSync(dir, time, time);
  }
  const left = () => fs.readdirSync(env.paths.backupTmp).sort();

  it("sisa lebih dari 24 jam dihapus oleh backup dan restore; yang baru, nama asing, dan symlink dibiarkan", async () => {
    const { keys, s3 } = await backedUp();
    const outside = path.join(env.root, "luar");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "penting.txt"), "jangan dihapus");
    const old = new Date(Date.parse("2026-11-01T00:00:00Z"));
    const restore = context(s3);
    const backup = context(s3);
    for (const run of [() => restoreAndStart({ ...restore.ctx, stableMs: 0 }, "words", "latest", keys.privateKey, { withEnv: false }), () => runBackup(backup.ctx)]) {
      const now = fakeSystem().sys.now();
      leftover("words-Ab12Cd", 25, now);
      leftover("restore-words-Zz09Yy", 25, now);
      leftover("app-lama-Ab12Cd", 24 * 30, now);
      fs.symlinkSync(outside, path.join(env.paths.backupTmp, "words-Ab12Cd", "isi", "tautan"));
      const time = new Date(now.getTime() - 25 * HOUR);
      fs.utimesSync(path.join(env.paths.backupTmp, "words-Ab12Cd"), time, time);
      const kept = ["restore-words-Muda00", "words-Tautan", "catatan", "words-Ab12Cd.bak", "Words-Ab12Cd"];
      leftover("restore-words-Muda00", 23, now);
      for (const name of kept.slice(2)) leftover(name, 25, now);
      fs.symlinkSync(outside, path.join(env.paths.backupTmp, "words-Tautan"));
      fs.lutimesSync(path.join(env.paths.backupTmp, "words-Tautan"), old, old);
      await run();
      assert.deepEqual(left(), kept.toSorted());
      assert.deepEqual(fs.readdirSync(outside), ["penting.txt"]);
      for (const name of kept) fs.rmSync(path.join(env.paths.backupTmp, name), { recursive: true });
    }
    assert.deepEqual([...restore.logs, ...backup.logs].filter((l) => /folder|sisa/.test(l)), []);
  });

  it("tidak dihapus kalau kuncinya sedang dipegang; folder kerja yang ternyata symlink tidak disentuh", async () => {
    const { s3 } = await backedUp();
    const now = fakeSystem().sys.now();
    leftover("words-Ab12Cd", 25, now);
    const free = holdLock(env.paths.backupLock, "backup");
    await assert.rejects(runBackup(context(s3).ctx));
    free();
    assert.deepEqual(left(), ["words-Ab12Cd"]);

    const real = path.join(env.root, "asli");
    fs.renameSync(env.paths.backupTmp, real);
    fs.symlinkSync(real, env.paths.backupTmp);
    await runBackup(context(s3).ctx);
    assert.ok(fs.existsSync(path.join(real, "words-Ab12Cd")));
  });

  it("gagal dihapus → dicatat, pencadangan tetap jalan", async () => {
    const { s3 } = await backedUp();
    leftover("words-Ab12Cd", 25, fakeSystem().sys.now());
    const files = path.join(env.paths.backupTmp, "words-Ab12Cd", "isi", "files");
    fs.chmodSync(files, 0o555);
    const c = context(s3);
    try {
      assert.equal((await runBackup(c.ctx)).words?.ok, true);
    } finally {
      fs.chmodSync(files, 0o755);
    }
    assert.match(c.logs[0] ?? "", /^! folder .*words-Ab12Cd tidak dapat dihapus \(.+\); hapus secara manual$/);
  });
});

describe("rahasia penyimpanan", () => {
  it("secretAccessKey tidak muncul di backupOverview maupun pesan error", async (t) => {
    await deployed();
    configure();
    assert.ok(!JSON.stringify(backupOverview(context(fakeS3()).ctx)).includes(SECRET));
    assert.ok(!JSON.stringify(backupOverview(context(fakeS3()).ctx)).includes(STORAGE.accessKeyId));

    const escaped = SECRET.replaceAll("+", "&#43;").replaceAll("/", "&#x2F;");
    const echoes = [
      `<Error><Code>AccessDenied</Code><Message>secret ${SECRET} salah</Message></Error>`,
      `<Error><Code>${SECRET}</Code><Message>x</Message></Error>`,
      `<Error><Code>X</Code><Message>${escaped}</Message></Error>`,
      `<Error><Code>X</Code><Message>${encodeURIComponent(SECRET)}</Message></Error>`,
    ];
    const key = objectKey("words", new Date(0));
    let answer = "";
    const server = http.createServer((req, res) => void req.resume().on("end", () => res.writeHead(403).end(answer)));
    t.after(() => (server.closeAllConnections(), server.close()));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
    const endpoint = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (server.address()).port}`;
    for (const echo of echoes) {
      answer = echo;
      const fake = fakeSystem();
      const ctx = {
        paths: env.paths,
        sys: fake.sys,
        s3: (/** @type {import("../lib/s3.js").S3Config} */ config, /** @type {Parameters<typeof createS3>[1]} */ deps) => createS3({ ...config, endpoint }, deps),
      };
      const errors = await Promise.all(
        [testStorage(ctx, STORAGE), saveStorage(ctx, STORAGE, null), backupHeader(ctx, "words", key)].map((p) => p.then(() => assert.fail("harus gagal"), (e) => e)),
      );
      await runBackup(ctx);
      const text = [...errors.flatMap((e) => [e.message, String(e.code)]), ...fake.logs, JSON.stringify(backupOverview(ctx))].join("\n");
      for (const form of [SECRET, encodeURIComponent(SECRET)]) assert.ok(!text.includes(form), echo);
    }
    // Koneksi gagal dengan pesan yang memuat secret.
    const offline = createS3(STORAGE, { fetch: async () => Promise.reject(new Error(`gagal ${SECRET}`)) });
    const error = await offline.getRange(key, 0, 47).catch((e) => e);
    assert.ok(error instanceof S3Error && !error.message.includes(SECRET));
  });
});
