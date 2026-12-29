// @ts-check
// Uploads and downloads of any size: against a real HTTP server that behaves like the multipart part of S3.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { readBackupState, runBackup, storageClient, writeBackupConfig, writeBackupState } from "../lib/backup.js";
import { decryptFile, encryptStream, generateBackupKeys } from "../lib/backup-crypto.js";
import { DEFAULT_RETENTION } from "../lib/retention.js";
import { createS3, S3Error } from "../lib/s3.js";
import { createSpace, MAIN_SPACE, spacePaths } from "../lib/spaces.js";
import { createTestEnv, fakeSystem } from "./helpers.js";

const MB = 1024 * 1024;
const DAY = 86_400_000;
const SECRET = "rahasiaR2/rahasiaR2+rahasiaR2xx";
const NOW = Date.parse("2026-12-24T10:00:00.000Z");

/** @typedef {{ method: string, url: string, key: string, query: URLSearchParams, headers: http.IncomingHttpHeaders, body: Buffer, socket: import("node:net").Socket }} Seen */
/** @typedef {(req: Seen, res: http.ServerResponse) => boolean | void} Hook true = it has answered */

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {http.Server | https.Server} */
let server;
/** @type {Seen[]} */
let seen;
/** @type {Map<string, Buffer>} */
let objects;
/** @type {Map<string, { key: string, initiated: string, parts: Map<number, Buffer> }>} */
let uploads;
/** @type {Hook} */
let hook;
/** Pauses between two attempts. @type {number[]} */
let pauses;
/** Before the head of a request has been read as a whole. @type {(req: http.IncomingMessage, res: http.ServerResponse) => boolean | void} */
let early;

/** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
async function answer(req, res) {
  if (early(req, res)) return;
  /** @type {Buffer[]} */
  const chunks = [];
  try {
    for await (const chunk of req) chunks.push(chunk);
  } catch {
    return; // the client went away
  }
  const url = new URL(req.url ?? "", "http://x");
  const body = Buffer.concat(chunks);
  const key = decodeURIComponent(url.pathname).replace(/^\/ember\/?/, "");
  const one = { method: req.method ?? "", url: req.url ?? "", key, query: url.searchParams, headers: req.headers, body, socket: req.socket };
  seen.push(one);
  if (hook(one, res)) return;
  const id = url.searchParams.get("uploadId") ?? "";
  const md5 = crypto.createHash("md5").update(body).digest("base64");
  if (req.headers["x-amz-content-sha256"] !== crypto.createHash("sha256").update(body).digest("hex")) return void res.writeHead(400).end("<Error><Code>XAmzContentSHA256Mismatch</Code></Error>");
  if (req.method === "PUT" && req.headers["content-md5"] !== md5) return void res.writeHead(400).end("<Error><Code>BadDigest</Code></Error>");
  if (req.method === "POST" && url.searchParams.has("uploads")) {
    const uploadId = `id/${uploads.size + 1}+x`;
    uploads.set(uploadId, { key, initiated: new Date(NOW).toISOString(), parts: new Map() });
    return void res.end(`<?xml version="1.0"?><InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
  }
  if (id !== "" && uploads.get(id)?.key !== key) return void res.writeHead(404).end("<Error><Code>NoSuchUpload</Code></Error>");
  if (req.method === "PUT" && id !== "") {
    uploads.get(id)?.parts.set(Number(url.searchParams.get("partNumber")), body);
    return void res.writeHead(200, { etag: `"${md5}"` }).end();
  }
  if (req.method === "POST") {
    const { parts } = /** @type {{ parts: Map<number, Buffer> }} */ (uploads.get(id));
    const wanted = [...body.toString().matchAll(/<Part><PartNumber>(\d+)<\/PartNumber><ETag>&quot;([^&]+)&quot;<\/ETag><\/Part>/g)];
    const list = wanted.map(([, number, etag]) => {
      const part = parts.get(Number(number));
      return part && crypto.createHash("md5").update(part).digest("base64") === etag ? part : null;
    });
    if (list.length !== parts.size || list.includes(null)) return void res.writeHead(400).end("<Error><Code>InvalidPart</Code></Error>");
    objects.set(key, Buffer.concat(/** @type {Buffer[]} */ (list)));
    uploads.delete(id);
    return void res.end(`<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Key>${key}</Key></CompleteMultipartUploadResult>`);
  }
  if (req.method === "DELETE" && id !== "") return void (uploads.delete(id), res.writeHead(204).end());
  if (req.method === "PUT") return void (objects.set(key, body), res.end());
  if (req.method === "GET" && url.searchParams.has("uploads")) {
    const prefix = url.searchParams.get("prefix") ?? "";
    // One per page: the client has to follow the markers.
    const all = [...uploads].filter(([, upload]) => upload.key.startsWith(prefix));
    const from = all.findIndex(([uploadId]) => uploadId === url.searchParams.get("upload-id-marker")) + 1;
    const page = all.slice(from, from + 1);
    const more = from + 1 < all.length;
    const next = more ? `<NextKeyMarker>${page[0]?.[1].key}</NextKeyMarker><NextUploadIdMarker>${page[0]?.[0]}</NextUploadIdMarker>` : "";
    return void res.end(`<ListMultipartUploadsResult xmlns="x"><IsTruncated>${more}</IsTruncated>${next}${page.map(([uploadId, upload]) => `<Upload><Key>${upload.key}</Key><UploadId>${uploadId}</UploadId><Initiated>${upload.initiated}</Initiated></Upload>`).join("")}</ListMultipartUploadsResult>`);
  }
  if (req.method === "GET" && key === "") {
    const prefix = url.searchParams.get("prefix") ?? "";
    return void res.end(`<ListBucketResult>${[...objects].filter(([name]) => name.startsWith(prefix)).map(([name, { length }]) => `<Contents><Key>${name}</Key><Size>${length}</Size></Contents>`).join("")}</ListBucketResult>`);
  }
  const found = objects.get(key);
  if (req.method === "HEAD") return void res.writeHead(found ? 200 : 404, found && { "content-length": found.length }).end();
  if (req.method === "GET" && found) return void res.writeHead(200, { "content-length": found.length }).end(found);
  res.writeHead(404).end("<Error><Code>NoSuchKey</Code></Error>");
}

/** @param {http.Server | https.Server} started */
async function listen(started) {
  server = started;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  return /** @type {import("node:net").AddressInfo} */ (server.address()).port;
}

let port = 0;
beforeEach(async () => {
  env = createTestEnv();
  seen = [];
  objects = new Map();
  uploads = new Map();
  hook = () => {};
  early = () => {};
  pauses = [];
  port = await listen(http.createServer((req, res) => void answer(req, res)));
});
afterEach(() => {
  server.closeAllConnections();
  server.close();
  env.cleanup();
});

/** @param {{ timeoutMs?: number, maxParts?: number }} [deps] */
const client = (deps = {}) =>
  createS3({ endpoint: `http://127.0.0.1:${port}`, bucket: "ember", accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: SECRET }, { now: () => new Date(NOW), sleep: async (ms) => void pauses.push(ms), ...deps });

/** In pieces that never end where a part ends. @param {Buffer} data @returns {AsyncGenerator<Buffer>} */
async function* pieces(data) {
  for (let at = 0; at < data.length; at += 70_001) yield data.subarray(at, at + 70_001);
}
const requests = () => seen.map(({ method, query, body }) => `${method}${query.has("uploads") ? " uploads" : ""}${query.has("partNumber") ? ` ${query.get("partNumber")}` : ""}${query.has("uploadId") ? " id" : ""} ${body.length}`);
const isPart = (/** @type {Seen} */ req, number = 2) => req.query.get("partNumber") === String(number);

describe("uploadStream", () => {
  for (const [what, bytes] of /** @type {const} */ ([["nothing", 0], ["a little", 1000], ["exactly 8 MB", 8 * MB]])) it(`${what}: one PUT`, async () => {
    const data = crypto.randomBytes(bytes);
    assert.deepEqual(await client().uploadStream("apps/a b.spb", pieces(data)), { bytes });
    assert.deepEqual(requests(), [`PUT ${bytes}`]);
    assert.equal(seen[0]?.headers["content-length"], String(bytes));
    assert.ok(objects.get("apps/a b.spb")?.equals(data));
  });

  it("20 MB: parts of 8, 8 and 4 MB with Content-MD5, signed, over one connection", async () => {
    const data = crypto.randomBytes(20 * MB);
    assert.deepEqual(await client().uploadStream("apps/x.spb", pieces(data)), { bytes: 20 * MB });
    assert.deepEqual(requests().map((line) => line.replace(/^(POST id) \d+$/, "$1")), ["POST uploads 0", `PUT 1 id ${8 * MB}`, `PUT 2 id ${8 * MB}`, `PUT 3 id ${4 * MB}`, "POST id"]);
    for (const { headers } of seen.slice(1, 4)) assert.match(String(headers.authorization), /SignedHeaders=content-md5;host;x-amz-content-sha256;x-amz-date,/);
    assert.equal(new Set(seen.map(({ socket }) => socket)).size, 1);
    assert.ok(objects.get("apps/x.spb")?.equals(data));
    assert.equal(uploads.size, 0);
  });

  it("16 MB: the last part may be a whole one, and there is no empty one", async () => {
    await client().uploadStream("apps/x.spb", pieces(Buffer.alloc(16 * MB, 1)));
    assert.deepEqual(requests().slice(1, -1), [`PUT 1 id ${8 * MB}`, `PUT 2 id ${8 * MB}`]);
  });

  for (const [what, fail] of /** @type {[string, Hook][]} */ ([
    ["answered 500", (_, res) => void res.writeHead(500).end("<Error><Code>InternalError</Code></Error>")],
    ["cut off", (req) => void req.socket.destroy()],
    ["damaged on the way", (_, res) => void res.writeHead(400).end("<Error><Code>BadDigest</Code></Error>")],
  ])) it(`a part that is ${what} is sent again, with growing pauses`, async () => {
    const data = crypto.randomBytes(20 * MB);
    let failures = 4;
    hook = (req, res) => {
      if (!isPart(req) || failures-- <= 0) return;
      fail(req, res);
      return true;
    };
    await client().uploadStream("apps/x.spb", pieces(data));
    assert.ok(objects.get("apps/x.spb")?.equals(data));
    assert.equal(seen.filter((req) => isPart(req)).length, 5);
    assert.equal(pauses.length, 4);
    assert.ok(pauses.every((ms, i) => ms > (pauses[i - 1] ?? 0)), String(pauses));
  });

  it("after five times the upload is aborted, and the first error is the one that is told", async () => {
    let attempt = 0;
    hook = (req, res) => {
      if (!isPart(req)) return;
      attempt += 1;
      res.writeHead(attempt === 1 ? 503 : 500).end(`<Error><Code>Try${attempt}</Code><Message>key ${SECRET} is busy</Message></Error>`);
      return true;
    };
    const error = await client().uploadStream("apps/x.spb", pieces(Buffer.alloc(20 * MB))).catch((e) => e);
    assert.ok(error instanceof S3Error);
    assert.deepEqual([error.status, error.code, attempt], [503, "Try1", 5]);
    assert.ok(!error.message.includes(SECRET), error.message);
    assert.equal(seen.at(-1)?.method, "DELETE");
    assert.deepEqual([uploads.size, objects.size], [0, 0]);
  });

  it("a refusal is not tried again, also when it comes before the part was read", async () => {
    let refusals = 0;
    early = (req, res) => {
      if (!req.url?.includes("partNumber=1&")) return;
      refusals += 1;
      res.writeHead(403).end("<Error><Code>AccessDenied</Code></Error>");
      return true;
    };
    await assert.rejects(client({ timeoutMs: 5000 }).uploadStream("apps/x.spb", pieces(Buffer.alloc(20 * MB))), (/** @type {any} */ e) => e.code === "AccessDenied");
    assert.equal(refusals, 1);
    assert.equal(uploads.size, 0, "aborted");
  });

  it("a storage that says no and stops reading does not hold up the next attempt", { timeout: 30_000 }, async () => {
    let busy = 1;
    early = (req) => {
      if (!req.url?.includes("partNumber=1&") || busy-- <= 0) return;
      req.socket.write("HTTP/1.1 503 Slow Down\r\ncontent-length: 0\r\n\r\n");
      return true;
    };
    await client({ timeoutMs: 60_000 }).uploadStream("apps/x.spb", pieces(Buffer.alloc(9 * MB)));
    assert.equal(objects.get("apps/x.spb")?.length, 9 * MB);
  });

  it("a storage that does not answer counts as cut off", async () => {
    let silent = 1;
    hook = (req) => isPart(req, 1) && silent-- > 0;
    await client({ timeoutMs: 300 }).uploadStream("apps/x.spb", pieces(Buffer.alloc(9 * MB)));
    assert.equal(pauses.length, 1);
    assert.equal(objects.get("apps/x.spb")?.length, 9 * MB);
  });

  for (const [what, body] of [["<Error>", "<?xml version=\"1.0\"?>\n<Error><Code>InternalError</Code><Message>again</Message></Error>"], ["something else", "<html></html>"]]) it(`Complete answered 200 with ${what} is a failure`, async () => {
    hook = (req, res) => {
      if (req.method !== "POST" || !req.query.has("uploadId")) return;
      res.writeHead(200).end(body);
      return true;
    };
    await assert.rejects(client().uploadStream("apps/x.spb", pieces(Buffer.alloc(9 * MB))), S3Error);
    assert.equal(seen.at(-1)?.method, "DELETE");
    assert.deepEqual([uploads.size, objects.size], [0, 0]);
  });

  const isComplete = (/** @type {Seen} */ req) => req.method === "POST" && req.query.has("uploadId");
  it("a Complete that fails and succeeds later is a success", async () => {
    let failures = 2;
    hook = (req, res) => {
      if (!isComplete(req) || failures-- <= 0) return;
      res.end("<Error><Code>InternalError</Code></Error>");
      return true;
    };
    assert.deepEqual(await client().uploadStream("apps/x.spb", pieces(Buffer.alloc(9 * MB))), { bytes: 9 * MB });
    assert.deepEqual([objects.get("apps/x.spb")?.length, pauses.length], [9 * MB, 2]);
  });

  it("a Complete that worked while its answer was lost is a success only when the object is there as a whole", async () => {
    for (const [size, isThere] of /** @type {[number, boolean][]} */ ([[9 * MB, true], [9 * MB - 1, false], [-1, false]])) {
      let first = true;
      hook = (req) => {
        if (!isComplete(req) || !first) return;
        first = false;
        uploads.clear();
        if (size >= 0) objects.set(req.key, Buffer.alloc(size));
        req.socket.destroy();
        return true;
      };
      const done = client().uploadStream("apps/x.spb", pieces(Buffer.alloc(9 * MB)));
      if (isThere) assert.deepEqual(await done, { bytes: 9 * MB });
      else await assert.rejects(done, /^Error: Penyimpanan tidak dapat dihubungi/, String(size));
      objects.clear();
    }
    // Not after a first answer that says so: then something else removed the upload.
    hook = (req) => void (isComplete(req) && (uploads.clear(), objects.set(req.key, Buffer.alloc(9 * MB))));
    await assert.rejects(client().uploadStream("apps/x.spb", pieces(Buffer.alloc(9 * MB))), (/** @type {any} */ e) => e.code === "NoSuchUpload");
  });

  it("says who it is with a fixed name, also through fetch", async () => {
    await client().uploadStream("apps/x", pieces(Buffer.alloc(9 * MB)));
    await client().listObjects("apps/");
    assert.deepEqual([...new Set(seen.map(({ headers }) => headers["user-agent"]))], ["shiplite"]);
  });

  it("a source that breaks off aborts the upload with its own error; nothing is sent when it does so at once", async () => {
    const broken = async function* (/** @type {number} */ bytes) {
      yield* pieces(Buffer.alloc(bytes));
      throw new Error("tar stopped");
    };
    await assert.rejects(client().uploadStream("apps/x.spb", broken(17 * MB)), /^Error: tar stopped$/);
    assert.equal(seen.at(-1)?.method, "DELETE");
    assert.deepEqual([uploads.size, objects.size], [0, 0]);
    seen.length = 0;
    await assert.rejects(client().uploadStream("apps/x.spb", broken(MB)), /tar stopped/);
    assert.deepEqual(seen, []);
  });

  it("an upload that cannot be aborted still ends with the error of the upload, and the source is closed", async () => {
    let closed = false;
    const source = async function* () {
      try {
        yield* pieces(Buffer.alloc(20 * MB));
      } finally {
        closed = true;
      }
    };
    hook = (req, res) => {
      if (!req.query.has("uploadId")) return;
      res.writeHead(403).end(`<Error><Code>${req.method}</Code></Error>`);
      return true;
    };
    await assert.rejects(client().uploadStream("apps/x.spb", source()), (/** @type {any} */ e) => e.code === "PUT");
    assert.equal(closed, true);
  });

  it("more parts than S3 allows are refused before the storage does so; exactly as many are not", async () => {
    const s3 = client({ maxParts: 2 });
    await s3.uploadStream("apps/x.spb", pieces(Buffer.alloc(16 * MB)));
    objects.clear();
    seen.length = 0;
    await assert.rejects(s3.uploadStream("apps/x.spb", pieces(Buffer.alloc(16 * MB + 1))), /melebihi batas penyimpanan: 2 bagian dari 8 MB/);
    assert.equal(seen.filter((req) => req.query.has("partNumber")).length, 2);
    assert.deepEqual([uploads.size, objects.size], [0, 0]);
  });
});

describe("downloadTo", () => {
  it("writes a file only root can read; a file that is there is never replaced", async () => {
    const data = crypto.randomBytes(20 * MB);
    objects.set("apps/x.spb", data);
    const file = path.join(env.root, "x.spb");
    await client().downloadTo("apps/x.spb", file);
    assert.ok(fs.readFileSync(file).equals(data));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    fs.writeFileSync(file, "mine");
    await assert.rejects(client().downloadTo("apps/x.spb", file), /EEXIST/);
    assert.equal(fs.readFileSync(file, "utf8"), "mine");
  });

  it("cut off, silent or refused: an S3Error, and no file", async () => {
    const file = path.join(env.root, "x.spb");
    /** @type {[Hook, RegExp][]} */
    const cases = [
      [(req, res) => void (res.writeHead(200, { "content-length": 10 * MB }), res.write(Buffer.alloc(3 * MB), () => req.socket.destroy())), /^Penyimpanan tidak dapat dihubungi/],
      [(_, res) => void (res.writeHead(200, { "content-length": 10 * MB }), res.write(Buffer.alloc(MB))), /^Penyimpanan tidak dapat dihubungi: tidak ada jawaban/],
      [(_, res) => void res.writeHead(403).end(`<Error><Code>AccessDenied</Code><Message>${SECRET}</Message></Error>`), /^Penyimpanan menolak GET \(403 AccessDenied\): <rahasia>$/],
      [(_, res) => void res.writeHead(206).end("half"), /206/],
    ];
    for (const [fail, message] of cases) {
      hook = (req, res) => (fail(req, res), true);
      await assert.rejects(client({ timeoutMs: 300 }).downloadTo("apps/x.spb", file), (/** @type {any} */ e) => e instanceof S3Error && message.test(e.message));
      assert.equal(fs.existsSync(file), false, String(message));
    }
  });

  it("nobody listens: an S3Error with a reason", async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await assert.rejects(client().downloadTo("apps/x.spb", path.join(env.root, "x")), (/** @type {any} */ e) => e instanceof S3Error && e.status === 0 && /ECONNREFUSED/.test(e.message));
  });
});

/** @param {string} key @param {number} age @param {string} [id] */
const leftover = (key, age, id = `id-${key}`) => void uploads.set(id, { key, initiated: new Date(NOW - age).toISOString(), parts: new Map() });

describe("abortUploads", () => {
  it("only those older than a day, over several pages", async () => {
    leftover("apps/a/1", DAY + 1000);
    leftover("apps/a/2", DAY - 1000);
    leftover("apps/b/3", 40 * DAY);
    leftover("other/4", 40 * DAY);
    uploads.set("id-5", { key: "apps/c/5", initiated: "a day that nobody can read", parts: new Map() });
    assert.equal(await client().abortUploads("apps/", DAY), 2);
    assert.deepEqual([...uploads.values()].map(({ key }) => key), ["apps/a/2", "other/4", "apps/c/5"]);
  });

  it("one that is gone meanwhile is no failure; a refusal is", async () => {
    leftover("apps/a/1", 2 * DAY);
    leftover("apps/a/2", 2 * DAY);
    hook = (req) => void (req.method === "DELETE" && req.key === "apps/a/1" && uploads.delete("id-apps/a/1"));
    assert.equal(await client().abortUploads("apps/", DAY), 1);
    hook = (_, res) => (res.writeHead(501).end("<Error><Code>NotImplemented</Code></Error>"), true);
    await assert.rejects(client().abortUploads("apps/", DAY), (/** @type {any} */ e) => e.code === "NotImplemented");
  });

  it("one that may not be aborted does not keep the others, and is told in the end", async () => {
    for (const name of ["1", "2", "3"]) leftover(`apps/a/${name}`, 2 * DAY);
    hook = (req, res) => {
      if (req.method !== "DELETE" || req.key !== "apps/a/1") return;
      res.writeHead(403).end("<Error><Code>AccessDenied</Code></Error>");
      return true;
    };
    await assert.rejects(client().abortUploads("apps/", DAY), (/** @type {any} */ e) => e.code === "AccessDenied");
    assert.deepEqual([...uploads.values()].map(({ key }) => key), ["apps/a/1"]);
  });

  it("with a filter only the keys it accepts", async () => {
    leftover("apps/a/1", 2 * DAY);
    leftover("apps/a/2", 2 * DAY);
    assert.equal(await client().abortUploads("apps/", DAY, (key) => key === "apps/a/2"), 1);
    assert.deepEqual([...uploads.values()].map(({ key }) => key), ["apps/a/1"]);
  });

  it("a storage that ignores the prefix does not make us abort the uploads of others", async () => {
    leftover("other/4", 40 * DAY);
    hook = (req, res) => {
      if (req.method !== "GET") return;
      res.end("<ListMultipartUploadsResult><Upload><Key>other/4</Key><UploadId>id-other/4</UploadId><Initiated>2020-01-01T00:00:00.000Z</Initiated></Upload></ListMultipartUploadsResult>");
      return true;
    };
    assert.equal(await client().abortUploads("apps/", DAY), 0);
    assert.equal(uploads.size, 1);
  });
});

/** The configuration of one space, for the server above. @param {string} [id] */
function configure(id = MAIN_SPACE) {
  const paths = id === MAIN_SPACE ? env.paths : spacePaths(env.paths, id);
  const keys = generateBackupKeys();
  const config = { endpoint: "https://s3.example.com", bucket: "ember", accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: SECRET, region: "auto", publicKey: keys.publicKey, includeEnv: true, retention: DEFAULT_RETENTION };
  fs.mkdirSync(path.dirname(paths.backupConfig), { recursive: true });
  writeBackupConfig(paths, config);
  return { paths, config, keys };
}

describe("the space in the storage", () => {
  it("another space than main uploads, downloads and aborts in its own folder", async () => {
    const { id } = await createSpace({ paths: env.paths, sys: fakeSystem().sys }, { name: "Toko", limits: null });
    const { paths, config } = configure(id);
    const s3 = storageClient({ paths, sys: fakeSystem().sys, s3: () => client() }, config);
    await s3.uploadStream("apps/x", pieces(Buffer.from("hello")));
    assert.deepEqual([...objects.keys()], [`spaces/${id}/apps/x`]);
    const file = path.join(env.root, "x");
    await s3.downloadTo("apps/x", file);
    assert.equal(fs.readFileSync(file, "utf8"), "hello");
    leftover("apps/x", 2 * DAY);
    leftover(`spaces/${id}/apps/x`, 2 * DAY);
    assert.equal(await s3.abortUploads("apps/", DAY, (key) => key === "other"), 0);
    assert.equal(await s3.abortUploads("apps/", DAY, (key) => key === "apps/x"), 1, "the filter does not see the folder either");
    assert.deepEqual([...uploads.values()].map(({ key }) => key), ["apps/x"]);
  });

  const TIME = "2026-12-22T20-00-03Z.tar.gz.spb";
  /** This space had the database dab12cd34. @param {import("../lib/system.js").PlatformPaths} paths */
  const hadDatabase = (paths) =>
    writeBackupState(paths, { ...readBackupState(paths), removedDatabases: [{ id: "dab12cd34", name: "toko", engine: "mariadb", removedAt: "2026-12-22T20:00:03.000Z" }] });

  it("a backup clears away what a dead process left, and nothing of another program or server in the same bucket", async () => {
    const { paths } = configure();
    hadDatabase(paths);
    const others = [
      "apps/android/release.iso", "apps/words/1", `apps/words/x/${TIME}`, `apps/${TIME}`, `apps/Not_a_name/${TIME}`, `apps/words/${TIME}.part`, "apps/words/2026-12-22.tar.gz.spb",
      `databases/toko/${TIME}`, `databases/dzz98yx76/${TIME}`, "databases/dab12cd34/dump.sql", `databases/dab12cd34/x/${TIME}`, `spaces/r1a2b3/apps/words/${TIME}`,
    ];
    for (const key of [`apps/words/${TIME}`, `databases/dab12cd34/${TIME}`, ...others]) leftover(key, 2 * DAY);
    const fake = fakeSystem();
    assert.deepEqual(await runBackup({ paths, sys: fake.sys, s3: () => client() }), {});
    assert.deepEqual([...uploads.values()].map(({ key }) => key), others);
    assert.deepEqual(fake.logs, ["2 sisa unggahan yang terputus dibersihkan dari penyimpanan"]);
  });

  it("a storage that refuses that is only logged, and what may be cleared away is", async () => {
    const { paths } = configure();
    hadDatabase(paths);
    const fake = fakeSystem();
    const ctx = { paths, sys: fake.sys, s3: () => client() };
    const refuse = (/** @type {http.ServerResponse} */ res) => (res.writeHead(403).end("<Error><Code>AccessDenied</Code></Error>"), true);
    hook = (_, res) => refuse(res);
    assert.deepEqual(await runBackup(ctx), {});
    assert.deepEqual(fake.logs, ["! sisa unggahan yang terputus tidak dapat dibersihkan: Penyimpanan menolak GET (403 AccessDenied)"]);
    for (const key of [`apps/words/${TIME}`, `databases/dab12cd34/${TIME}`]) leftover(key, 2 * DAY);
    hook = (req, res) => req.method === "DELETE" && req.key.startsWith("apps/") && refuse(res);
    await runBackup(ctx);
    assert.deepEqual([...uploads.values()].map(({ key }) => key), [`apps/words/${TIME}`]);
  });

  it("the pauses between attempts are those of the system, also for a client that a test makes itself", async () => {
    const { paths, config } = configure();
    hook = (_, res) => (res.writeHead(500).end(), true);
    /** @type {number[]} */
    const slept = [];
    const sys = { ...fakeSystem().sys, sleep: async (/** @type {number} */ ms) => void slept.push(ms) };
    const local = { ...config, endpoint: `http://127.0.0.1:${port}` };
    for (const s3 of [undefined, (/** @type {any} */ given, /** @type {any} */ deps) => createS3(given, deps)]) {
      await assert.rejects(storageClient({ paths, sys, ...(s3 && { s3 }) }, local).uploadStream("apps/x", pieces(Buffer.alloc(1))), S3Error);
      assert.deepEqual(slept.splice(0), [1000, 3000, 9000, 27_000]);
    }
  });
});

describe("encryptStream", () => {
  it("makes the same format as before: decryptFile opens it, whatever the size of the pieces", async () => {
    const keys = generateBackupKeys();
    const data = crypto.randomBytes(300_000);
    for (const source of [pieces(data), pieces(Buffer.alloc(0))]) {
      const chunks = [];
      for await (const chunk of encryptStream(source, keys.publicKey)) chunks.push(chunk);
      const all = Buffer.concat(chunks);
      assert.equal(all.subarray(0, 4).toString(), "SPB1");
      if (all.length === 64) continue; // nothing in it: decryptFile calls that damaged
      assert.equal(all.length, 48 + data.length + 16);
      const file = path.join(env.root, "s.spb");
      fs.writeFileSync(file, all);
      await decryptFile(file, `${file}.out`, keys.privateKey);
      assert.ok(fs.readFileSync(`${file}.out`).equals(data));
    }
  });

  it("a source that breaks off, a wrong key, and more than AES-GCM can protect in one file are errors", async () => {
    const { publicKey } = generateBackupKeys();
    const read = async (/** @type {AsyncIterable<Buffer>} */ source, key = publicKey) => {
      for await (const _ of encryptStream(source, key));
    };
    const throwing = async function* () {
      yield Buffer.from("x");
      throw new Error("tar stopped");
    };
    await assert.rejects(read(throwing()), /tar stopped/);
    await assert.rejects(read(pieces(Buffer.from("x")), "spb-pub-x"), /kunci publik rusak/);
    const endless = async function* () {
      yield /** @type {any} */ ({ length: 2 ** 36 });
    };
    await assert.rejects(read(endless()), /melebihi batas 64 GB/);
  });
});

describe("the way to the storage", () => {
  /** The server above, but with TLS. @returns its certificate */
  async function secure() {
    const cert = path.join(env.root, "ca.crt");
    const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=s3 test", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", `${cert}.key`, "-out", cert], { encoding: "utf8" });
    assert.equal(made.status, 0, made.stderr);
    server.close();
    port = await listen(https.createServer({ key: fs.readFileSync(`${cert}.key`), cert: fs.readFileSync(cert) }, (req, res) => void answer(req, res)));
    return cert;
  }
  /** Upload, download and clean up in a process of its own. @param {Record<string, string>} extra @param {string} [before] */
  async function run(extra, before = "") {
    const script = `
      import https from "node:https";
      import { createS3 } from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../lib/s3.js")).href)};
      ${before}
      const s3 = createS3({ endpoint: "https://127.0.0.1:${port}", bucket: "ember", accessKeyId: "a", secretAccessKey: "b" }, { sleep: async () => {} });
      const source = async function* () { yield Buffer.alloc(9 * 1024 * 1024, 7); };
      await s3.uploadStream("apps/x", source());
      await s3.downloadTo("apps/x", process.argv[1]);
      await s3.abortUploads("apps/", 0);`;
    const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/proxy|^NODE_EXTRA_CA_CERTS$/i.test(name)));
    const file = path.join(env.root, `down-${crypto.randomUUID()}`);
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, file], { stdio: ["ignore", "ignore", "pipe"], env: { ...own, ...extra } });
    let text = "";
    child.stderr.on("data", (data) => (text += data));
    const code = await new Promise((resolve) => child.once("close", resolve));
    return { code, text, bytes: fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0 };
  }

  it("a certificate of its own CA is trusted through NODE_EXTRA_CA_CERTS, as with fetch, and otherwise refused", async () => {
    const cert = await secure();
    const refused = await run({});
    assert.equal(refused.code, 1);
    assert.match(refused.text, /S3Error: Penyimpanan tidak dapat dihubungi: self-signed certificate/);
    assert.equal(seen.length, 0);
    assert.deepEqual(await run({ NODE_EXTRA_CA_CERTS: cert }), { code: 0, text: "", bytes: 9 * MB });
  });

  it("goes through a proxy when fetch does, and only then; a Node that cannot do so says it", async () => {
    const NODE_EXTRA_CA_CERTS = await secure();
    let tunnels = 0;
    const proxy = http.createServer();
    proxy.on("connect", (_req, socket) => {
      tunnels += 1;
      const through = net.connect(port, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 OK\r\n\r\n");
        through.pipe(socket).pipe(through);
      });
      for (const one of [through, socket]) one.on("error", () => {});
    });
    await new Promise((resolve) => proxy.listen(0, "127.0.0.1", () => resolve(undefined)));
    try {
      const { port: at } = /** @type {import("node:net").AddressInfo} */ (proxy.address());
      const through = { NODE_EXTRA_CA_CERTS, HTTPS_PROXY: `http://127.0.0.1:${at}` };
      const good = { code: 0, text: "", bytes: 9 * MB };
      assert.deepEqual([await run(through), tunnels], [good, 0]);
      const { code, bytes, text } = await run({ ...through, NODE_USE_ENV_PROXY: "1" });
      assert.deepEqual([code, bytes, tunnels], [0, 9 * MB, 3], text); // one for each of the three
      const old = await run({ ...through, NODE_USE_ENV_PROXY: "1" }, "https.globalAgent = new https.Agent();"); // as in Node 24.0
      assert.equal(old.code, 1);
      assert.match(old.text, /S3Error: Node\.js v[\d.]+ tidak dapat memakai proxy untuk cadangan; perbarui Node\.js ke 24\.5 atau yang lebih baru/);
      assert.equal(tunnels, 3);
      // It only matters when the proxy is meant for this storage. As in fetch, http_proxy also serves https.
      const { HTTPS_PROXY, ...rest } = { ...through, NODE_USE_ENV_PROXY: "1" };
      for (const NO_PROXY of ["127.0.0.1", `example.com, 127.0.0.1:${port}`, "*", "*.0.1", ".0.0.1"]) {
        assert.equal((await run({ ...rest, HTTPS_PROXY, NO_PROXY }, "https.globalAgent = new https.Agent();")).code, 0, NO_PROXY);
      }
      assert.equal(tunnels, 3);
      for (const extra of /** @type {Record<string, string>[]} */ ([{ HTTPS_PROXY, NO_PROXY: "127.0.0.1:1,0.0.1,example.com" }, { HTTP_PROXY: HTTPS_PROXY }])) {
        assert.match((await run({ ...rest, ...extra }, "https.globalAgent = new https.Agent();")).text, /tidak dapat memakai proxy/, JSON.stringify(extra));
      }
      const http = await run({ ...rest, HTTP_PROXY: HTTPS_PROXY });
      assert.deepEqual([http.code, tunnels], [0, 6], http.text);
    } finally {
      proxy.closeAllConnections();
      proxy.close();
    }
  });

  it("a server that takes no connection is given up soon", { timeout: 20_000 }, async () => {
    // TLS that never answers: for the client the connection is not there yet.
    /** @type {import("node:net").Socket[]} */
    const sockets = [];
    const silent = net.createServer((socket) => void sockets.push(socket.on("error", () => {})));
    await new Promise((resolve) => silent.listen(0, "127.0.0.1", () => resolve(undefined)));
    try {
      const { port: at } = /** @type {import("node:net").AddressInfo} */ (silent.address());
      const s3 = createS3({ endpoint: `https://127.0.0.1:${at}`, bucket: "b", accessKeyId: "a", secretAccessKey: SECRET }, { sleep: async (ms) => void pauses.push(ms), connectMs: 200 });
      const isLate = (/** @type {any} */ e) => e instanceof S3Error && e.message === "Penyimpanan tidak dapat dihubungi: tidak tersambung dalam 0,2 detik";
      await assert.rejects(s3.uploadStream("apps/x", pieces(Buffer.alloc(10))), isLate);
      assert.equal(sockets.length, 5);
      await assert.rejects(s3.downloadTo("apps/x", path.join(env.root, "x")), isLate);
    } finally {
      for (const socket of sockets) socket.destroy();
      silent.close();
    }
  });

  it("a proxy that never answers is given up soon as well", { timeout: 60_000 }, async () => {
    /** @type {import("node:net").Socket[]} */
    const sockets = [];
    const silent = net.createServer((socket) => void sockets.push(socket.on("error", () => {})));
    await new Promise((resolve) => silent.listen(0, "127.0.0.1", () => resolve(undefined)));
    try {
      const { port: at } = /** @type {import("node:net").AddressInfo} */ (silent.address());
      const script = `
        import { createS3 } from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../lib/s3.js")).href)};
        const s3 = createS3({ endpoint: "https://s3.example.com", bucket: "b", accessKeyId: "a", secretAccessKey: "${SECRET}" }, { sleep: async () => {}, connectMs: 300 });
        const said = [];
        for (const what of [() => s3.uploadStream("apps/x", (async function* () { yield Buffer.alloc(10); })()), () => s3.downloadTo("apps/x", process.argv[1])]) {
          const start = Date.now();
          await what().catch((error) => said.push([error.name, error.message, Date.now() - start < 8000]));
        }
        console.log(JSON.stringify(said));`;
      const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/proxy/i.test(name)));
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, path.join(env.root, "x")], { stdio: ["ignore", "pipe", "inherit"], timeout: 20_000, env: { ...own, NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: `http://127.0.0.1:${at}` } });
      let text = "";
      child.stdout.on("data", (data) => (text += data));
      await new Promise((resolve) => child.once("close", resolve));
      const late = ["Error", "Penyimpanan tidak dapat dihubungi: tidak tersambung dalam 0,3 detik", true];
      assert.deepEqual(JSON.parse(text || "null"), [late, late]);
      assert.equal(sockets.length, 6, "five attempts and one");
    } finally {
      for (const socket of sockets) socket.destroy();
      silent.close();
    }
  });

  it("a slow answer on a connection that is there is waited for, on a new one and on one that is used again", async () => {
    const s3 = createS3({ endpoint: `http://127.0.0.1:${port}`, bucket: "ember", accessKeyId: "a", secretAccessKey: SECRET }, { sleep: async (ms) => void pauses.push(ms), connectMs: 200 });
    const next = http.ServerResponse.prototype.end;
    hook = (_, res) => {
      res.end = function (/** @type {any[]} */ ...args) {
        setTimeout(() => next.apply(res, /** @type {any} */ (args)), 500);
        return res;
      };
    };
    assert.deepEqual(await s3.uploadStream("apps/x", pieces(Buffer.alloc(9 * MB))), { bytes: 9 * MB });
    assert.deepEqual([pauses, new Set(seen.map(({ socket }) => socket)).size, seen.length], [[], 1, 4]);
  });
});
