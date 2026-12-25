import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentError, type AgentRequest, NoAnswer } from "../src/agent.js";
import { SESSION_COOKIE } from "../src/http/context.js";
import { createUploads } from "../src/http/uploads.js";
import { BLOG, makeSharedPanel, TOKO } from "./panel.js";

const HOUR = 3_600_000;
const DB = "/api/databases/dtoko0001";
const SQL = "INSERT INTO pelanggan VALUES ('isi-berkas-rahasia');\n";
const UPLOAD = "0123456789abcdef0123456789abcdef";
const ORIGIN = "http://localhost:4600";
const CONNECTION = {
  engine: "postgres",
  host: "db.example.com",
  port: 5432,
  database: "lama",
  user: "lama",
  password: "S4ndi-Sangat-Rahasia",
  tls: "verify",
  ca: null,
  options: "",
};

let dir: string;
beforeEach(() => {
  dir = path.join(mkdtempSync(path.join(tmpdir(), "panel-uploads-")), "uploads");
});
afterEach(() => {
  rmSync(path.dirname(dir), { recursive: true, force: true });
});
const files = () => (existsSync(dir) ? readdirSync(dir) : []);

const GB = 1024 ** 3;
const MB = 1024 ** 2;

function setUp(maxBytes = 1000, options: Partial<Parameters<typeof createUploads>[0]> = {}) {
  const logs: string[] = [];
  const clock = { now: () => 0 };
  const uploads = createUploads({ dir, now: () => clock.now(), maxBytes, ...options });
  const panel = makeSharedPanel({ uploads, log: (line) => logs.push(line) });
  clock.now = () => panel.state.now;
  const upload = (
    body: string | ReadableStream = SQL,
    {
      database = "dtoko0001",
      session = panel.budi,
      headers = {},
    }: { database?: string; session?: string; headers?: Record<string, string> } = {},
  ) => {
    const space = database === "dblog0001" ? BLOG : TOKO;
    return panel.sendFile(
      `/api/databases/${database}/import/upload`,
      body,
      session,
      space,
      headers,
    );
  };
  const importWith = (body: object, session = panel.budi, database = DB) =>
    panel.send("POST", `${database}/import`, body, session, TOKO);
  const jobs = () => panel.state.calls.filter(({ op }) => op === "job-start");
  return { panel, uploads, logs, upload, importWith, jobs };
}

describe("upload of a SQL file", () => {
  it("streams it into a private file, and keeps nothing of it in the activity or the log", async () => {
    const { panel, logs, upload } = setUp();
    const answer = await upload();
    expect(answer).toEqual({
      status: 200,
      body: { upload: expect.stringMatching(/^[0-9a-f]{32}$/), bytes: SQL.length },
    });
    const file = path.join(dir, String(answer.body.upload));
    expect(readFileSync(file, "utf8")).toBe(SQL);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(JSON.stringify([panel.audits(), logs])).not.toContain("rahasia");
  });

  it("refuses more than the limit, before reading when the length is told and halfway when not", async () => {
    const { upload } = setUp(1000);
    const tooLarge = {
      status: 413,
      body: { error: expect.stringMatching(/^Berkas lebih besar dari 100 MB\./) },
    };
    const pulled = vi.fn();
    const endless = () =>
      new ReadableStream({
        pull(controller) {
          pulled();
          controller.enqueue(new Uint8Array(400));
        },
      });
    expect(await upload(endless(), { headers: { "content-length": "1001" } })).toEqual(tooLarge);
    expect(pulled.mock.calls.length).toBeLessThan(3);
    expect(await upload(endless())).toEqual(tooLarge);
    expect(pulled.mock.calls.length).toBeLessThan(12);
    expect(files()).toEqual([]);
    expect((await upload("x".repeat(1000))).status).toBe(200);
  });

  it("refuses an empty file", async () => {
    const { upload } = setUp();
    expect(await upload("")).toEqual({ status: 400, body: { error: "Berkas itu kosong." } });
    expect(files()).toEqual([]);
  });

  it("checks origin, session and space like every other change, and reads nothing before", async () => {
    const { panel, upload } = setUp();
    expect((await upload(SQL, { headers: { origin: "https://lain.example.com" } })).status).toBe(
      403,
    );
    expect((await upload(SQL, { session: "tidak-ada" })).status).toBe(401);
    expect((await upload(SQL, { session: panel.siti })).status).toBe(404);
    expect((await upload(SQL, { headers: { "content-type": "application/json" } })).status).toBe(
      415,
    );
    expect(existsSync(dir)).toBe(false);
  });

  it("no other route takes a file, and their limit stays 64 KB", async () => {
    const { panel } = setUp();
    const send = (url: string, type: string, body: string) =>
      panel.app.request(url, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": type,
          cookie: `${SESSION_COOKIE}=${panel.budi}`,
          "x-space": TOKO,
        },
        body,
      });
    for (const url of [`${DB}/import`, `${DB}/test`, `${DB}/import/upload/x`, "/api/login"])
      expect((await send(url, "application/octet-stream", SQL)).status).toBe(415);
    const large = JSON.stringify({ upload: "x".repeat(70_000) });
    expect((await send(`${DB}/import`, "application/json", large)).status).toBe(413);
  });

  it("a connection that breaks leaves no file", async () => {
    const { panel, upload } = setUp(10_000_000);
    const server = createAdaptorServer({ fetch: panel.app.fetch }) as http.Server;
    server.listen(0, "127.0.0.1");
    await vi.waitFor(() => expect(server.address()).not.toBeNull());
    const request = http.request({
      port: (server.address() as AddressInfo).port,
      host: "127.0.0.1",
      method: "POST",
      path: `${DB}/import/upload`,
      headers: {
        origin: ORIGIN,
        "content-type": "application/octet-stream",
        "content-length": "5000000",
        cookie: `${SESSION_COOKIE}=${panel.budi}`,
        "x-space": TOKO,
      },
    });
    request.on("error", () => {});
    request.write(Buffer.alloc(200_000, 65));
    await vi.waitFor(() => {
      expect(files()).toHaveLength(1);
      expect(statSync(path.join(dir, String(files()[0]))).size).toBeGreaterThan(0);
    });
    request.destroy();
    await vi.waitFor(() => expect(files()).toEqual([]));
    server.close();
    // Its place is free again.
    expect((await upload()).status).toBe(200);
    expect((await upload()).status).toBe(200);
  });

  it("a sender that goes silent, or sends less than it said, gets a clear answer and leaves no file", async () => {
    const { upload, logs } = setUp(1000, { idleMs: 50 });
    const silent = new ReadableStream({
      start: (controller) => controller.enqueue(new Uint8Array(10)),
    });
    expect(await upload(silent)).toEqual({
      status: 400,
      body: {
        error:
          "Unggahan terhenti karena tidak ada data yang masuk selama satu menit. Periksa koneksi Anda, lalu unggah lagi.",
      },
    });
    expect(await upload("pendek", { headers: { "content-length": "500" } })).toEqual({
      status: 400,
      body: { error: "Berkas itu tidak terkirim seluruhnya. Unggah lagi." },
    });
    expect(files()).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("refuses when less than 1 GB of the disk would stay free, before and during writing", async () => {
    let free = 1 * GB + 60 * MB;
    const { upload } = setUp(100 * MB, { freeBytes: () => free });
    const full = {
      status: 424,
      body: {
        error:
          "Ruang disk server tinggal sedikit, sehingga berkas ini tidak dapat diterima. Minta pengelola server mengosongkan atau menambah ruang disk.",
      },
    };
    const pulled = vi.fn();
    const chunks = (count: number) => {
      let left = count;
      return new ReadableStream({
        pull(controller) {
          pulled();
          free -= 10 * MB;
          if (left-- > 0) controller.enqueue(new Uint8Array(10 * MB));
          else controller.close();
        },
      });
    };
    expect(await upload(chunks(9), { headers: { "content-length": String(90 * MB) } })).toEqual(
      full,
    );
    expect(pulled.mock.calls.length).toBeLessThan(3);
    // Its length is not told, and something else fills the disk meanwhile.
    free = 1 * GB + 35 * MB;
    expect(await upload(chunks(9))).toEqual(full);
    expect(files()).toEqual([]);
    free = 1 * GB + 60 * MB;
    expect((await upload(chunks(2))).status).toBe(200);
  });

  it("all uploads of the server together stay under 500 MB, also those that are coming in or left over", async () => {
    const { panel, upload } = setUp(1000, { maxTotal: 2500 });
    const busy = {
      status: 429,
      body: {
        error:
          "Berkas lain yang menunggu impor sudah memakai seluruh tempat unggahan server ini (500 MB). Coba lagi nanti, atau impor dari terminal server.",
      },
    };
    mkdirSync(dir);
    writeFileSync(path.join(dir, UPLOAD), "x".repeat(800), { mode: 0o400 });
    let finish = () => {};
    const slow = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
        finish = () => {
          controller.enqueue(new Uint8Array(890));
          controller.close();
        };
      },
    });
    const coming = upload(slow, { headers: { "content-length": "900" } });
    await vi.waitFor(() => expect(files()).toHaveLength(2));
    const as = (session: string, bytes: number, told = true) =>
      upload("y".repeat(bytes), {
        session,
        headers: told ? { "content-length": String(bytes) } : {},
      });
    // 800 left over + 900 on their way + 900 is too much, told or not.
    expect(await as(panel.rina, 900)).toEqual(busy);
    expect(await as(panel.rina, 900, false)).toEqual(busy);
    expect((await as(panel.rina, 700)).status).toBe(200);
    finish();
    expect((await coming).status).toBe(200);
    expect(files()).toHaveLength(3);
    // The own oldest makes way, but not for one that is refused all the same.
    expect((await as(panel.rina, 50)).status).toBe(200);
    const before = files().sort();
    expect(await as(panel.rina, 1000)).toEqual(busy);
    expect(files().sort()).toEqual(before);
    expect((await as(panel.rina, 750)).status).toBe(200);
  });

  it("one space holds at most 300 MB of them, and leaves the rest to the others", async () => {
    const { panel, upload } = setUp(1000, { maxSpace: 1500, maxTotal: 2500 });
    const as = (session: string, bytes: number, told = true) =>
      upload("y".repeat(bytes), {
        session,
        headers: told ? { "content-length": String(bytes) } : {},
      });
    expect((await as(panel.budi, 900)).status).toBe(200);
    const full = {
      status: 429,
      body: {
        error:
          "Berkas yang menunggu impor di ruang ini sudah memakai batasnya (300 MB). Coba lagi nanti, atau impor dari terminal server.",
      },
    };
    expect(await as(panel.rina, 700)).toEqual(full);
    expect(await as(panel.rina, 700, false)).toEqual(full);
    expect((await as(panel.rina, 600)).status).toBe(200);
    const blog = await upload("y".repeat(900), {
      database: "dblog0001",
      session: panel.siti,
      headers: { "content-length": "900" },
    });
    expect(blog.status).toBe(200);
  });

  it("keeps two waiting per user: a third takes the place of the oldest", async () => {
    const { panel, upload } = setUp();
    const names: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      panel.state.now += 1000;
      names.push((await upload()).body.upload);
    }
    expect(files().sort()).toEqual([...names.slice(1)].sort());
    // Of somebody else: counted apart.
    expect((await upload(SQL, { session: panel.rina })).status).toBe(200);
    expect(files()).toHaveLength(3);
  });

  it("refuses a third while two are still coming in", async () => {
    const { upload } = setUp();
    const open: ReadableStreamDefaultController[] = [];
    const slow = () =>
      new ReadableStream({
        start(controller) {
          open.push(controller);
          controller.enqueue(new Uint8Array(10));
        },
      });
    const running = [upload(slow()), upload(slow())];
    await vi.waitFor(() => expect(files()).toHaveLength(2));
    expect(await upload()).toEqual({
      status: 429,
      body: { error: "Masih ada dua unggahan yang berjalan. Tunggu sampai salah satunya selesai." },
    });
    for (const controller of open) controller.close();
    for (const answer of await Promise.all(running)) expect(answer.status).toBe(200);
  });

  it("is not for a connected database, and says so before reading", async () => {
    const { upload, importWith, jobs, panel } = setUp();
    const refused = {
      status: 409,
      body: { error: "Impor hanya untuk database yang dibuat Shiplite di server ini." },
    };
    expect(await upload(SQL, { database: "dtoko0002" })).toEqual(refused);
    expect(files()).toEqual([]);
    const code = panel.code("budi");
    const body = { connection: CONNECTION, code };
    expect(await importWith(body, panel.budi, "/api/databases/dtoko0002")).toEqual(refused);
    expect(jobs()).toEqual([]);
  });

  it("deletes what is left over at the start and after 24 hours, but not what a job still reads", () => {
    mkdirSync(dir);
    const put = (name: string, mode: number, age: number) => {
      const file = path.join(dir, name);
      writeFileSync(file, SQL);
      chmodSync(file, mode);
      utimesSync(file, (Date.now() - age) / 1000, (Date.now() - age) / 1000);
    };
    const [left, given, old] = ["a", "b", "c"].map((letter) => letter.repeat(32)) as [
      string,
      string,
      string,
    ];
    put(left, 0o600, HOUR);
    put(given, 0o400, HOUR);
    put(old, 0o400, 25 * HOUR);
    put("bukan-unggahan.txt", 0o600, 25 * HOUR);
    const uploads = createUploads({ dir, now: Date.now });
    expect(files().sort()).toEqual([given, "bukan-unggahan.txt"].sort());
    utimesSync(path.join(dir, given), 0, 0);
    uploads.prune();
    expect(files()).toEqual(["bukan-unggahan.txt"]);
  });

  it("forgets an upload after 24 hours", async () => {
    const { panel, uploads, upload } = setUp();
    const name = String((await upload()).body.upload);
    const user = panel.store.findUser("budi")?.id ?? 0;
    expect(uploads.has(user, "dtoko0001", name)).toBe(true);
    panel.state.now += 23 * HOUR;
    uploads.prune();
    expect(files()).toEqual([name]);
    panel.state.now += 2 * HOUR;
    uploads.prune();
    expect(files()).toEqual([]);
    expect(uploads.has(user, "dtoko0001", name)).toBe(false);
  });
});

describe("import", () => {
  const GONE = { error: "Berkas unggahan itu tidak ada lagi. Unggah berkasnya sekali lagi." };

  it("starts a job with the upload, once", async () => {
    const { panel, upload, importWith, jobs } = setUp();
    const { upload: name } = (await upload()).body;
    const answer = await importWith({ upload: name, code: panel.code("budi") });
    expect(answer).toMatchObject({ status: 200, body: { job: { type: "db-import" } } });
    expect(jobs()).toEqual([
      {
        op: "job-start",
        type: "db-import",
        args: { id: "dtoko0001", upload: name },
        spaces: [TOKO],
        actor: "budi",
      },
    ]);
    expect(panel.audits("db-import")).toMatchObject([
      { target: "toko", ok: true, detail: "dari berkas SQL" },
    ]);
    // The engine deletes it after the job, so it is still there.
    expect(files()).toEqual([name]);
    expect(await importWith({ upload: name, code: panel.code("budi") })).toEqual({
      status: 400,
      body: GONE,
    });
    expect(jobs()).toHaveLength(1);
  });

  it("copies from another database, without its password anywhere", async () => {
    const { panel, logs, importWith, jobs } = setUp();
    const answer = await importWith({ connection: CONNECTION, code: panel.code("budi") });
    expect(answer.status).toBe(200);
    expect(jobs()).toMatchObject([
      { type: "db-import", args: { id: "dtoko0001" }, connection: CONNECTION },
    ]);
    expect(panel.audits("db-import")).toMatchObject([{ detail: "dari database lain" }]);

    panel.state.answers["job-start"] = () => {
      throw new AgentError(`gagal masuk dengan ${CONNECTION.password}`);
    };
    const refused = await importWith({ connection: CONNECTION, code: panel.code("budi") });
    expect(refused.status).toBe(424);
    const kept = JSON.stringify([refused, panel.audits(), logs]);
    expect(kept).not.toContain(CONNECTION.password);
    expect(JSON.stringify(panel.audits())).not.toContain("db.example.com");
  });

  it("takes only an upload that this user made for this database", async () => {
    const { panel, upload, importWith, jobs } = setUp();
    const { upload: name } = (await upload(SQL, { session: panel.rina })).body;
    const code = panel.code("budi");
    for (const wanted of [name, UPLOAD]) {
      expect(await importWith({ upload: wanted, code })).toEqual({ status: 400, body: GONE });
    }
    panel.state.answers["db-get"] = (request: AgentRequest) => ({
      ...(panel.state.answers["db-list"] as (r: AgentRequest) => { databases: object[] })({
        ...request,
        op: "db-list",
      }).databases[0],
      id: request.id,
    });
    const other = await panel.send(
      "POST",
      "/api/databases/dlain0001/import",
      { upload: name, code: panel.code("rina") },
      panel.rina,
      TOKO,
    );
    expect(other).toEqual({ status: 400, body: GONE });
    expect(jobs()).toEqual([]);
    // None of these used the code.
    expect((await importWith({ connection: CONNECTION, code })).status).toBe(200);
  });

  it("keeps the upload when the code is wrong, and deletes it when the agent refuses the job", async () => {
    const { panel, upload, importWith } = setUp();
    const { upload: name } = (await upload()).body;
    const wrong = await importWith({ upload: name, code: panel.wrongCode("budi") });
    expect(wrong.status).toBe(403);
    expect(files()).toEqual([name]);
    const start = panel.state.answers["job-start"];
    panel.state.answers["job-start"] = () => {
      throw new AgentError("ruang ini sedang dibekukan");
    };
    const refused = await importWith({ upload: name, code: panel.code("budi") });
    expect(refused).toEqual({ status: 424, body: { error: "ruang ini sedang dibekukan" } });
    // The engine deletes only the file of a job that has started.
    expect(files()).toEqual([]);
    panel.state.answers["job-start"] = start;
    expect(await importWith({ upload: name, code: panel.code("budi") })).toEqual({
      status: 400,
      body: GONE,
    });
  });

  it("keeps the upload when the engine gives no answer: the job may have started", async () => {
    const { panel, upload, importWith, uploads } = setUp();
    const start = panel.state.answers["job-start"];
    const lost = [
      () => {
        throw new NoAnswer("agent tidak menjawab");
      },
      // An answer that nobody understands is no refusal either.
      () => ({ berkas: "aneh" }),
    ];
    const names: unknown[] = [];
    for (const answer of lost) {
      const { upload: name } = (await upload()).body;
      names.push(name);
      panel.state.answers["job-start"] = answer;
      panel.state.now += 60_000;
      const { status } = await importWith({ upload: name, code: panel.code("budi") });
      expect(status).toBe(424);
      expect(files().sort()).toEqual([...names].sort());
      // Still what a job reads: a restart of the panel keeps it.
      expect(statSync(path.join(dir, String(name))).mode & 0o777).toBe(0o400);
      panel.state.answers["job-start"] = start;
      expect((await importWith({ upload: name, code: "000000" })).body).toEqual(GONE);
    }
    // Both count towards the two of this user, until the engine deletes one after its job.
    panel.state.now += 3 * HOUR;
    expect(await upload()).toEqual({
      status: 429,
      body: {
        error:
          "Berkas yang Anda unggah sebelumnya mungkin masih dipakai untuk impor. Periksa Aktivitas › Proses. Tempatnya tersedia lagi setelah impor itu selesai, paling lambat 21 jam lagi.",
      },
    });
    rmSync(path.join(dir, String(names[0])));
    expect((await upload()).status).toBe(200);
    expect(files()).toHaveLength(2);
    panel.state.now += 25 * HOUR;
    uploads.prune();
    expect(files()).toEqual([]);
  });

  it("wants exactly one source", async () => {
    const { panel, upload, importWith, jobs } = setUp();
    const { upload: name } = (await upload()).body;
    for (const body of [
      {},
      { upload: name, connection: CONNECTION },
      { upload: "../../panel.db" },
      { upload: UPLOAD.toUpperCase() },
      { connection: { ...CONNECTION, port: "x" } },
    ]) {
      const answer = await importWith({ ...body, code: panel.code("budi") });
      expect(answer).toMatchObject({ status: 400 });
    }
    expect(jobs()).toEqual([]);
  });
});
