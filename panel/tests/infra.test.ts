import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { jobView, makePanel } from "./panel.js";

const FILE_KEY = randomBytes(32).toString("base64url");
const KEY = "apps/tools/2026-12-20T20-00-03Z.tar.gz.spb";

describe("rute baca", () => {
  it("GET /api/dns passes on all zones of the token and the manual domains", async () => {
    const panel = makePanel();
    const answer = {
      configured: true,
      originIp: "203.0.113.10",
      zones: [],
      outside: [],
      manual: [{ domain: "toko.example.net", app: "toko" }],
      zoneNames: ["example.com"],
    };
    panel.state.answers["dns-status"] = answer;
    expect(await panel.send("GET", "/api/dns")).toEqual({ status: 200, body: answer });
  });

  it.each([
    ["/api/dns", { op: "dns-status" }],
    ["/api/dns/origin", { op: "dns-origin-plan" }],
    ["/api/backup", { op: "backup-status" }],
    ["/api/backup/tools", { op: "backup-list", name: "tools" }],
    [
      `/api/backup/tools/header?key=${encodeURIComponent(KEY)}`,
      { op: "backup-header", name: "tools", key: KEY },
    ],
    ["/api/runtimes", { op: "runtime-list" }],
    ["/api/checks", { op: "checks" }],
    ["/api/version", { op: "version" }],
  ])("%s meneruskan jawaban agent tanpa audit", async (path, request) => {
    const panel = makePanel();
    const answer = { apa: "adanya" };
    panel.state.answers[request.op] = answer;
    expect(await panel.send("GET", path)).toEqual({ status: 200, body: answer });
    expect(panel.state.calls).toEqual([{ ...request, actor: "admin" }]);
    expect(panel.audits()).toEqual([]);
  });

  it("header cadangan hanya untuk berkas aplikasi itu", async () => {
    const panel = makePanel();
    for (const key of ["", "apps/words/x.spb", "../etc/passwd"])
      expect(
        (await panel.send("GET", `/api/backup/tools/header?key=${encodeURIComponent(key)}`)).status,
      ).toBe(400);
    expect(panel.state.calls).toEqual([]);
  });
});

describe("pekerjaan server", () => {
  it.each([
    ["/api/dns/sync", {}, { type: "dns-sync" }],
    ["/api/dns/sync", { app: "tools" }, { type: "dns-sync", name: "tools" }],
    ["/api/backup/now", {}, { type: "backup-now" }],
    ["/api/backup/now", { app: "tools" }, { type: "backup-now", name: "tools" }],
    [
      "/api/backup/tools/verify",
      { key: KEY, fileKey: FILE_KEY },
      { type: "backup-verify", name: "tools", args: { key: KEY }, fileKey: FILE_KEY },
    ],
    [
      "/api/runtimes",
      { action: "add", lang: "python", version: "3.13" },
      { type: "runtime-add", args: { lang: "python", version: "3.13" } },
    ],
    [
      "/api/runtimes",
      { action: "remove", lang: "node", version: "22" },
      { type: "runtime-remove", args: { lang: "node", version: "22" } },
    ],
  ])("%s %j", async (path, body, request) => {
    const panel = makePanel();
    const job = jobView({ type: request.type });
    panel.state.answers["job-start"] = job;
    expect(await panel.send("POST", path, body)).toEqual({ status: 200, body: { job } });
    expect(panel.state.calls).toEqual([{ op: "job-start", ...request, actor: "admin" }]);
    expect(panel.audits()).toMatchObject([{ action: request.type, ok: true }]);
  });

  it("isi tidak sah → 400 tanpa memanggil agent, dan kunci berkas tidak ikut di pesan", async () => {
    const panel = makePanel();
    const short = randomBytes(31).toString("base64url");
    // 43 karakter, tetapi bit sisa di karakter terakhir tidak nol: bukan bentuk baku 32 byte.
    const sloppy = `${"A".repeat(42)}B`;
    for (const [path, body] of [
      ["/api/dns/sync", { app: "Bukan Nama" }],
      ["/api/backup/now", { app: 5 }],
      ["/api/backup/tools/verify", { key: KEY, fileKey: short }],
      ["/api/backup/tools/verify", { key: KEY, fileKey: `${FILE_KEY}=` }],
      ["/api/backup/tools/verify", { key: KEY, fileKey: sloppy }],
      ["/api/backup/tools/verify", { key: "apps/words/x.spb", fileKey: FILE_KEY }],
      ["/api/runtimes", { action: "ensure", lang: "node", version: "24" }],
      ["/api/runtimes", { action: "add", lang: "node", version: "24; id" }],
    ] as const) {
      const res = await panel.send("POST", path, body);
      expect(res.status).toBe(400);
      for (const secret of [short, sloppy, FILE_KEY])
        expect(JSON.stringify(res.body)).not.toContain(secret);
    }
    expect(panel.state.calls).toEqual([]);
  });

  it("pulihkan: kunci berkas, withEnv, dan nama diteruskan; penyimpanan memakai kunci publik lama jika null", async () => {
    const panel = makePanel();
    panel.state.answers["job-start"] = jobView({ type: "backup-restore" });
    await panel.send("POST", "/api/backup/tools/restore", {
      key: KEY,
      fileKey: FILE_KEY,
      withEnv: true,
      confirm: "tools",
      code: panel.code(),
    });
    expect(panel.state.calls.at(-1)).toEqual({
      op: "job-start",
      type: "backup-restore",
      name: "tools",
      args: { key: KEY, withEnv: true },
      fileKey: FILE_KEY,
      actor: "admin",
    });
    expect(panel.audits()[0]).toMatchObject({ target: "tools", detail: `${KEY}, dengan .env` });

    const storage = {
      endpoint: "https://s3.example.com",
      bucket: "cadangan",
      accessKeyId: "AKIDCONTOH00000001",
      secretAccessKey: "SECRETaccessRAHASIA0001",
      region: "eu-central-003",
    };
    panel.state.answers["backup-setup"] = { ok: true };
    const res = await panel.send("PUT", "/api/backup/storage", {
      storage,
      publicKey: null,
      code: panel.code(),
    });
    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(panel.state.calls.at(-1)).toEqual({
      op: "backup-setup",
      storage,
      publicKey: null,
      actor: "admin",
    });
  });

  it("disconnected storage: its old public key reaches the panel", async () => {
    const panel = makePanel();
    const answer = { configured: false, publicKey: `spb-pub-${"A".repeat(43)}` };
    panel.state.answers["backup-status"] = answer;
    expect(await panel.send("GET", "/api/backup")).toEqual({ status: 200, body: answer });
  });

  it("token DNS tanpa originIp: alamatnya ditentukan server", async () => {
    const panel = makePanel();
    const answer = { zones: [], originIp: "203.0.113.10" };
    panel.state.answers["dns-setup"] = answer;
    const res = await panel.send("POST", "/api/dns/setup", { token: " abc ", code: panel.code() });
    expect(res).toEqual({ status: 200, body: answer });
    expect(panel.state.calls).toEqual([{ op: "dns-setup", token: "abc", actor: "admin" }]);
  });
});

describe("runtime", () => {
  it.each([
    ["add", { version: null }],
    ["add", {}],
    ["remove", { version: null }],
    ["remove", {}],
  ])("Go tanpa versi: %s %j", async (action, version) => {
    const panel = makePanel();
    const job = jobView({ type: `runtime-${action}` });
    panel.state.answers["job-start"] = job;
    const body = { action, lang: "go", ...version };
    expect(await panel.send("POST", "/api/runtimes", body)).toEqual({ status: 200, body: { job } });
    expect(panel.state.calls).toEqual([
      {
        op: "job-start",
        type: `runtime-${action}`,
        args: { lang: "go", version: null },
        actor: "admin",
      },
    ]);
    expect(panel.audits()).toMatchObject([{ action: `runtime-${action}`, detail: "go", ok: true }]);
  });

  it.each([
    [{ action: "add", lang: "go", version: "1.24" }, /^Go .*tanpa versi/],
    [{ action: "add", lang: "go", version: "" }, /^Go .*tanpa versi/],
    [{ action: "add", lang: "node" }, /^Versi Node /],
    [{ action: "add", lang: "node", version: "24.1" }, /^Versi Node /],
    [{ action: "add", lang: "php", version: null }, /^Versi PHP /],
    [{ action: "add", lang: "python", version: "3" }, /^Versi Python /],
    [{ action: "add", lang: "python", version: 3.13 }, /^Versi Python /],
    [{ action: "add", lang: "ruby", version: "3.4" }, /^Aksi atau bahasa /],
    [{ action: "add", lang: "constructor", version: "1" }, /^Aksi atau bahasa /],
    [{ action: "update", lang: "go" }, /^Go .*diperbarui/],
    [{ action: "update", lang: "python", version: "3.13" }, /^Python .*apt/],
    [{ action: "remove", lang: "python", version: "3.12" }, /^Python 3\.12 .*Ubuntu/],
  ])("%j → 400 dengan alasannya, tanpa memanggil agent", async (body, message) => {
    const panel = makePanel();
    const res = await panel.send("POST", "/api/runtimes", body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
    expect(panel.state.calls).toEqual([]);
  });

  it("panel dan engine menerima serta menolak aksi, bahasa, dan versi yang sama", async () => {
    const engine = (file: string) =>
      import(new URL(`../../engine/lib/${file}`, import.meta.url).href);
    const { parseRuntime, readCatalog } = await engine("runtime.js");
    const { addRuntime, updateRuntime, removeRuntime } = await engine("runtime-install.js");
    // Penolakan engine terjadi sebelum server disentuh; selebihnya berhenti di sini, jadi tidak ada yang dijalankan.
    const touched = new Error("server disentuh");
    const untouchable = new Proxy(
      {},
      {
        get: () => {
          throw touched;
        },
      },
    );
    const ctx = { paths: untouchable, sys: untouchable };
    const run = { add: addRuntime, update: updateRuntime, remove: removeRuntime };
    const engineAccepts = async (
      action: keyof typeof run,
      lang: string,
      version: string | null,
    ) => {
      try {
        const spec = parseRuntime(version === null ? lang : `${lang}:${version}`);
        await run[action](ctx, spec);
      } catch (error) {
        return error === touched;
      }
      throw new Error("engine selesai tanpa menyentuh server");
    };
    const catalog: Record<string, string[]> = readCatalog();
    const versions = [null, "3", "24", "8.6", "3.12", "3.13", "1.2.3", "v24", "24; id", "8."];
    for (const listed of Object.values(catalog)) versions.push(...listed);
    const panel = makePanel();
    panel.state.answers["job-start"] = jobView({});
    const accepted = new Set<string>();
    for (const action of Object.keys(run) as (keyof typeof run)[])
      for (const lang of [...Object.keys(catalog), "ruby"])
        for (const version of new Set(versions)) {
          const { status } = await panel.send("POST", "/api/runtimes", { action, lang, version });
          const expected = (await engineAccepts(action, lang, version)) ? 200 : 400;
          expect([action, lang, version, status]).toEqual([action, lang, version, expected]);
          if (status === 200) accepted.add(`${action} ${lang}`);
        }
    expect([...accepted].sort()).toEqual([
      "add go",
      "add node",
      "add php",
      "add python",
      "remove go",
      "remove node",
      "remove php",
      "remove python",
      "update node",
      "update php",
    ]);
  });
});

describe("isian penyimpanan cadangan", () => {
  const good = {
    endpoint: "https://s3.example.com",
    bucket: "cadangan",
    accessKeyId: "AKIDCONTOH00000001",
    secretAccessKey: "SECRETaccessRAHASIA0001",
    region: "auto",
    publicKey: `spb-pub-${"A".repeat(43)}`,
  };
  const samples: Record<keyof typeof good, [sample: unknown, label: RegExp][]> = {
    endpoint: [
      "https://s3.example.com/",
      " https://s3.example.com:9000 ",
      "a".repeat(32),
      "A1".repeat(16),
      "a".repeat(31),
      "http://s3.example.com",
      "https://s3.example.com/bucket",
      "https://s3.example.com?x=1",
      "https://s3.example.com#x",
      "s3.example.com",
      "https://",
      "",
      null,
      5,
    ].map((sample) => [sample, /^Endpoint /]),
    bucket: [
      "abc",
      " abc ",
      "a-1",
      "a".repeat(63),
      "a".repeat(64),
      "ab",
      "-ab",
      "ab-",
      "Abc",
      "a.b",
      "",
      null,
      5,
    ].map((sample) => [sample, /^Nama bucket /]),
    accessKeyId: [
      "a".repeat(16),
      "a".repeat(128),
      "a".repeat(129),
      "a".repeat(15),
      `${"a".repeat(16)}-`,
      "",
      null,
    ].map((sample) => [sample, /^Access Key ID /]),
    secretAccessKey: [
      "a/+=".repeat(4),
      "a".repeat(128),
      "a".repeat(129),
      "a".repeat(15),
      `${"a".repeat(16)}_`,
      "",
      null,
    ].map((sample) => [sample, /^Secret Access Key /]),
    region: ["", "eu-central-003", "a".repeat(40), "a".repeat(41), "EU", "a b", 5].map((sample) => [
      sample,
      /^Region /,
    ]),
    publicKey: [
      ` spb-pub-${"b".repeat(43)} `,
      `spb-pub-${"_-".repeat(21)}9`,
      `spb-pub-${"A".repeat(42)}`,
      `spb-pub-${"A".repeat(42)}+`,
      `spb-priv-${"A".repeat(43)}`,
      "",
      5,
    ].map((sample) => [sample, /^Kunci publik /]),
  };

  it("panel dan engine menerima serta menolak nilai yang sama; pesan menyebut kolomnya; kode tidak terpakai", async () => {
    const engine = (file: string) =>
      import(new URL(`../../engine/lib/${file}`, import.meta.url).href);
    const { storageFields } = await engine("backup-admin.js");
    const { parsePublic } = await engine("backup-crypto.js");
    expect(Object.keys(storageFields).sort()).toEqual(
      Object.keys(good)
        .filter((field) => field !== "publicKey")
        .sort(),
    );
    const engineAccepts = (field: string, value: unknown) => {
      try {
        // Panel hanya meneruskan teks atau null ke pemeriksa kunci publik engine.
        if (field === "publicKey") parsePublic(value as string);
        else storageFields[field](value);
        return true;
      } catch {
        return false;
      }
    };
    const panel = makePanel();
    panel.state.answers["backup-setup"] = { ok: true };
    const outcomes = new Set<string>();
    for (const [field, values] of Object.entries(samples))
      for (const [value, label] of [[good[field as keyof typeof good], /./] as const, ...values]) {
        const { publicKey, ...storage } = { ...good, [field]: value };
        const code = panel.code();
        const res = await panel.send("PUT", "/api/backup/storage", { storage, publicKey, code });
        const accepted = engineAccepts(field, value);
        expect([field, value, res.status]).toEqual([field, value, accepted ? 200 : 400]);
        outcomes.add(`${field} ${accepted}`);
        if (accepted) continue;
        expect(res.body.error).toMatch(label);
        expect((await panel.send("POST", "/api/unlock", { app: "tools", code })).status).toBe(200);
      }
    // Setiap kolom punya contoh yang diterima dan yang ditolak.
    expect(outcomes.size).toBe(2 * Object.keys(good).length);
  });
});
