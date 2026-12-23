import { describe, expect, it } from "vitest";
import { CLOSED_DOORS } from "../src/doors.js";
import { createMonitorStore } from "../src/monitor/store.js";
import { jobView, makePanel, type Panel } from "./panel.js";

const SECRET = "RAHASIA-kredensial-tersimpan";
const GITHUB = {
  state: "ok",
  app: { name: "Shiplite vm", url: "https://github.com/apps/shiplite-vm", owner: "budi" },
  repos: 2,
  problem: null,
};
const NONE = { state: "none", problem: null, lastTest: null };

/** Agent with all three connections set up; its answers carry secret fields that must not be passed on. */
function connected(panel: Panel) {
  Object.assign(panel.state.answers, {
    "github-status": { ...GITHUB, pem: SECRET, app: { ...GITHUB.app, pem: SECRET } },
    "dns-status": { configured: true, originIp: "203.0.113.10", zones: [], token: SECRET },
    "backup-status": { configured: true, bucket: "cadangan", secretAccessKey: SECRET },
    "dns-test": { ok: true, problem: null, token: SECRET },
    "backup-test": { ok: false, problem: "bucket tidak ditemukan", secretAccessKey: SECRET },
    "github-disconnect": { settingsUrl: "https://github.com/settings/apps/x", pem: SECRET },
    "dns-disconnect": { ok: true, affected: ["toko.example.com"], token: SECRET },
    "backup-disconnect": { ok: true, secretAccessKey: SECRET },
  });
}

describe("GET /api/connections", () => {
  it("a new server without any connection", async () => {
    const panel = makePanel();
    Object.assign(panel.state.answers, {
      "github-status": { state: "none", app: null, repos: 0, problem: null },
      "dns-status": { configured: false },
      "backup-status": { configured: false },
    });
    expect(await panel.send("GET", "/api/connections")).toEqual({
      status: 200,
      body: {
        github: { ...NONE, app: null, repos: 0 },
        cloudflare: NONE,
        storage: NONE,
        telegram: NONE,
        discord: NONE,
        healthchecks: NONE,
        access: NONE,
        steps: { closed: false, skipped: [] },
      },
    });
    expect(panel.audits()).toEqual([]);
  });

  it("first steps: a stored value this version cannot read counts as empty", async () => {
    const panel = makePanel();
    connected(panel);
    const empty = { closed: false, skipped: [] };
    for (const text of ['{"closed":true,"skipped":["step-of-a-newer-version"]}', "[]", "{"]) {
      createMonitorStore(panel.store.db).setValue("first-steps", text);
      const res = await panel.send("GET", "/api/connections", undefined);
      expect(res).toMatchObject({ status: 200, body: { steps: empty } });
      expect((await panel.send("PUT", "/api/connections/steps", { closed: true })).body).toEqual({
        ...empty,
        closed: true,
      });
    }
  });

  it("first steps: skipped and closed are stored on the server, without a 2FA code", async () => {
    const panel = makePanel();
    connected(panel);
    const put = (body: unknown, session?: string) =>
      panel.send("PUT", "/api/connections/steps", body, session);
    const bad = [
      {},
      null,
      { closed: "ya" },
      { skipped: ["app"] },
      { skipped: "github" },
      { closed: true, skipped: ["lain"] },
    ];
    for (const body of bad) expect((await put(body)).status).toBe(400);
    expect((await put({ closed: true }, "bukan-sesi")).status).toBe(401);
    const skipped = { closed: false, skipped: ["github", "backup"] };
    expect(await put({ skipped: ["backup", "github", "backup"] })).toEqual({
      status: 200,
      body: skipped,
    });
    // Only what was sent changes.
    expect((await put({ closed: true })).body).toEqual({ ...skipped, closed: true });
    // A restarted panel.
    const again = makePanel({ store: panel.store });
    connected(again);
    expect((await again.send("GET", "/api/connections", undefined)).body.steps).toEqual({
      ...skipped,
      closed: true,
    });
    expect(panel.state.calls).toEqual([]);
    const res = await panel.app.request("/api/connections/steps", {
      method: "PUT",
      headers: {
        origin: "https://lain.example.com",
        "content-type": "application/json",
        cookie: `panel_session=${panel.token}`,
      },
      body: JSON.stringify({ closed: false }),
    });
    expect(res.status).toBe(403);
  });

  it("the connections answer never holds credentials", async () => {
    const panel = makePanel();
    connected(panel);
    const answers: unknown[] = [];
    for (const kind of ["github", "cloudflare", "storage"])
      answers.push(await panel.send("POST", `/api/connections/${kind}/test`));
    answers.push(await panel.send("GET", "/api/connections"));
    for (const kind of ["github", "cloudflare", "storage"])
      answers.push(await panel.send("DELETE", `/api/connections/${kind}`, { code: panel.code() }));
    for (const answer of answers) expect(answer).toMatchObject({ status: 200 });
    const tables = ["audit", "kv"].map((table) =>
      panel.store.db.prepare(`SELECT * FROM ${table}`).all(),
    );
    expect(JSON.stringify([answers, tables])).not.toContain(SECRET);
  });

  it("one broken connection does not hide the others; agent down = 424", async () => {
    const panel = makePanel();
    connected(panel);
    panel.state.failures["dns-status"] = "Cloudflare: token ditolak";
    const { status, body } = await panel.send("GET", "/api/connections");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      github: { state: "ok", repos: 2 },
      cloudflare: { state: "broken", problem: "Cloudflare: token ditolak" },
      storage: { state: "ok" },
    });
    for (const op of ["github-status", "dns-status", "backup-status"])
      panel.state.failures[op] = "agent tidak dapat dihubungi";
    panel.state.now += 5_000;
    expect(await panel.send("GET", "/api/connections")).toEqual({
      status: 424,
      body: { error: "agent tidak dapat dihubungi" },
    });
  });

  it("notifications and Access only report their state", async () => {
    const panel = makePanel({
      doors: () => ({
        ...CLOSED_DOORS,
        domain: "panel.example.com",
        access: { teamDomain: "tim.cloudflareaccess.com", aud: "aud-rahasia" },
      }),
      alerts: {
        telegram: "no-chat",
        discord: "on",
        heartbeat: true,
        sendTest: async () => {},
        lastTickAt: () => null,
      },
    });
    connected(panel);
    panel.store.db
      .prepare("INSERT INTO kv (key, value) VALUES ('heartbeat-error', 'heartbeat ditolak')")
      .run();
    expect((await panel.send("POST", "/api/alerts/test", { channel: "discord" })).status).toBe(200);
    const { body } = await panel.send("GET", "/api/connections");
    const at = new Date(panel.state.now).toISOString();
    expect(body).toMatchObject({
      telegram: { state: "no-chat", problem: null, lastTest: null },
      discord: { state: "ok", problem: null, lastTest: { at, ok: true } },
      healthchecks: { state: "broken", problem: "heartbeat ditolak", lastTest: null },
      access: { state: "ok", problem: null, lastTest: null },
    });
    expect(JSON.stringify(body)).not.toContain("aud-rahasia");

    // The new value has never been tested.
    const values = { DISCORD_WEBHOOK_URL: "" };
    const saved = await panel.send("PUT", "/api/notifications", { values, code: panel.code() });
    expect(saved.status).toBe(202);
    expect((await panel.send("GET", "/api/connections")).body).toMatchObject({
      discord: { lastTest: null },
    });
  });
});

describe("shared answers", () => {
  const READS = ["/api/connections", "/api/github", "/api/github/repos"];
  const readAll = (panel: Panel) => Promise.all(READS.map((path) => panel.send("GET", path)));
  const OPS = ["backup-status", "dns-status", "github-repos", "github-status"];
  const ready = () => {
    const panel = makePanel();
    connected(panel);
    Object.assign(panel.state.answers, {
      "github-repos": [],
      "dns-setup": { zones: [], originIp: "203.0.113.10" },
      "job-start": jobView({ type: "github-setup" }),
      "github-start": {
        action: "https://github.com/settings/apps/new",
        manifest: {},
        state: "state-rahasia-0123456789",
      },
      "github-finish": GITHUB,
    });
    return panel;
  };

  it("one agent call per operation for several tabs, for 5 seconds", async () => {
    const panel = ready();
    await Promise.all([readAll(panel), readAll(panel)]);
    panel.state.now += 4_999;
    await readAll(panel);
    expect(panel.ops().sort()).toEqual(OPS);
    panel.state.now += 1;
    await readAll(panel);
    expect(panel.ops()).toHaveLength(8);
  });

  const STORAGE = {
    endpoint: "https://s3.example.com",
    bucket: "cadangan",
    accessKeyId: "AKIDCONTOH00000001",
    secretAccessKey: "SECRETaccessRAHASIA0001",
  };
  it.each([
    ["DELETE", "/api/connections/github", {}],
    ["DELETE", "/api/connections/cloudflare", {}],
    ["DELETE", "/api/connections/storage", {}],
    ["POST", "/api/apps/tools/github", { repo: 42, manifest: {} }],
    ["POST", "/api/dns/setup", { token: "token-baru-rahasia" }],
    ["PUT", "/api/backup/storage", { storage: STORAGE, publicKey: null }],
  ])("%s %s drops them", async (method, path, body) => {
    const panel = ready();
    // Take the code first: the clock moves on, and its expiry is not what is tested here.
    const code = panel.code();
    await readAll(panel);
    expect((await panel.send(method, path, { ...body, code })).status).toBe(200);
    panel.state.calls.length = 0;
    await readAll(panel);
    expect(panel.ops().sort()).toEqual(OPS);
  });

  it("finish drops them, also answers requested before finish completed", async () => {
    const panel = ready();
    await panel.send("POST", "/api/github/start", { code: panel.code() });
    let status: object = { ...GITHUB, state: "none", app: null, repos: 0 };
    panel.state.answers["github-status"] = () => status;
    expect((await panel.send("GET", "/api/github")).body).toMatchObject({ state: "none" });
    panel.state.answers["github-finish"] = async () => {
      await panel.send("GET", "/api/github");
      status = GITHUB;
      return GITHUB;
    };
    const finish = { code: "code-rahasia-0123456789", state: "state-rahasia-0123456789" };
    expect((await panel.send("POST", "/api/github/finish", finish)).status).toBe(200);
    expect((await panel.send("GET", "/api/github")).body).toMatchObject({ state: "ok" });
  });

  it("a connection test always asks directly", async () => {
    const panel = ready();
    await panel.send("GET", "/api/github");
    panel.state.answers["github-status"] = { ...GITHUB, state: "broken", problem: "ditangguhkan" };
    const res = await panel.send("POST", "/api/connections/github/test");
    expect(res.body).toMatchObject({ ok: false, problem: "ditangguhkan" });
    expect((await panel.send("GET", "/api/github")).body).toMatchObject({ state: "broken" });
  });
});

describe("connection test", () => {
  it("answers the result and stores only the time and the result", async () => {
    const panel = makePanel();
    connected(panel);
    const at = new Date(panel.state.now).toISOString();
    const test = (kind: string) => panel.send("POST", `/api/connections/${kind}/test`);
    expect(await test("github")).toEqual({ status: 200, body: { ok: true, problem: null, at } });
    expect(await test("cloudflare")).toEqual({
      status: 200,
      body: { ok: true, problem: null, at },
    });
    expect(await test("storage")).toEqual({
      status: 200,
      body: { ok: false, problem: "bucket tidak ditemukan", at },
    });
    expect(panel.ops()).toEqual(["github-status", "dns-test", "backup-test"]);
    expect(JSON.stringify(panel.store.db.prepare("SELECT * FROM kv").all())).not.toContain(
      "bucket tidak ditemukan",
    );
    // A restarted panel still remembers it.
    const restarted = makePanel({ store: panel.store });
    connected(restarted);
    const view = await restarted.send("GET", "/api/connections");
    expect(view.body).toMatchObject({
      github: { lastTest: { at, ok: true } },
      cloudflare: { lastTest: { at, ok: true } },
      storage: { lastTest: { at, ok: false } },
    });
  });

  it.each([
    [{ state: "none", app: null, problem: null }, "GitHub belum dihubungkan."],
    [{ state: "not-installed", problem: null }, "GitHub App belum dipasang di akun GitHub Anda."],
    [{ state: "broken", problem: "App ditangguhkan" }, "App ditangguhkan"],
  ])("GitHub that is not ready is not a successful test: %j", async (status, problem) => {
    const panel = makePanel();
    panel.state.answers["github-status"] = { ...GITHUB, ...status };
    const res = await panel.send("POST", "/api/connections/github/test");
    expect(res).toMatchObject({ status: 200, body: { ok: false, problem } });
  });

  it("limited to 10 per minute per user, also for concurrent requests", async () => {
    const panel = makePanel();
    connected(panel);
    const test = (kind = "cloudflare", session = panel.token) =>
      panel.send("POST", `/api/connections/${kind}/test`, {}, session);
    const answers = await Promise.all(Array.from({ length: 12 }, () => test()));
    expect(answers.filter((answer) => answer.status === 200)).toHaveLength(10);
    expect(panel.state.calls).toHaveLength(10);
    // Other kinds and sessions of the same user share the allowance.
    expect(await test("storage", panel.signIn())).toEqual({
      status: 429,
      body: { error: "Terlalu banyak tes koneksi. Coba lagi dalam satu menit." },
    });
    panel.addUser("wati");
    expect((await test("cloudflare", panel.signIn("wati"))).status).toBe(200);
    panel.state.now += 60_000;
    expect((await test()).status).toBe(200);
  });

  it("a refusing agent is not a test result", async () => {
    const panel = makePanel();
    connected(panel);
    panel.state.failures["dns-test"] = "agent tidak menjawab";
    expect((await panel.send("POST", "/api/connections/cloudflare/test")).status).toBe(424);
    expect((await panel.send("GET", "/api/connections")).body).toMatchObject({
      cloudflare: { lastTest: null },
    });
  });

  it("unknown kind → 404, and the code is not used up", async () => {
    const panel = makePanel();
    const code = panel.code();
    for (const kind of ["telegram", "constructor", "__proto__", "x"]) {
      expect((await panel.send("POST", `/api/connections/${kind}/test`)).status).toBe(404);
      expect((await panel.send("DELETE", `/api/connections/${kind}`, { code })).status).toBe(404);
    }
    expect(panel.state.calls).toEqual([]);
    expect((await panel.send("POST", "/api/unlock", { app: "tools", code })).status).toBe(200);
  });
});

describe("reconnecting and disconnecting", () => {
  it("the answer for each kind, and its test time is forgotten", async () => {
    const panel = makePanel();
    connected(panel);
    for (const [kind, op, answer] of [
      ["github", "github-disconnect", { settingsUrl: "https://github.com/settings/apps/x" }],
      ["cloudflare", "dns-disconnect", { ok: true, affected: ["toko.example.com"] }],
      ["storage", "backup-disconnect", { ok: true }],
    ] as const) {
      await panel.send("POST", `/api/connections/${kind}/test`);
      const res = await panel.send("DELETE", `/api/connections/${kind}`, { code: panel.code() });
      expect(res).toEqual({ status: 200, body: answer });
      expect(panel.audits()[0]).toMatchObject({ action: op, target: null, ok: true });
      expect((await panel.send("GET", "/api/connections")).body[kind] as object).toMatchObject({
        lastTest: null,
      });
    }
  });

  it("a new token and storage were tested by the engine when saved", async () => {
    const panel = makePanel();
    connected(panel);
    panel.state.answers["dns-setup"] = { zones: [], originIp: "203.0.113.10" };
    const body = { token: "token-baru-rahasia", code: panel.code() };
    expect((await panel.send("POST", "/api/dns/setup", body)).status).toBe(200);
    const storage = {
      endpoint: "https://s3.example.com",
      bucket: "cadangan",
      accessKeyId: "AKIDCONTOH00000001",
      secretAccessKey: "SECRETaccessRAHASIA0001",
    };
    const saved = { storage, publicKey: null, code: panel.code() };
    expect((await panel.send("PUT", "/api/backup/storage", saved)).status).toBe(200);
    const view = (await panel.send("GET", "/api/connections")).body;
    expect(view).toMatchObject({
      cloudflare: { lastTest: { ok: true } },
      storage: { lastTest: { ok: true } },
    });
  });
});

describe("domain mode", () => {
  it("PUT mode: checked, uses a code, and is recorded", async () => {
    const panel = makePanel();
    panel.state.answers["domain-mode"] = { domain: "toko.example.com", mode: "manual" };
    const code = panel.code();
    const put = (domain: string, body: object) =>
      panel.send("PUT", `/api/domains/${domain}/mode`, { ...body, code });
    expect((await put("toko", { mode: "manual" })).status).toBe(400);
    expect((await put("toko.example.com%2F..", { mode: "manual" })).status).toBe(400);
    expect((await put("toko.example.com", { mode: "otomatis" })).status).toBe(400);
    expect(panel.state.calls).toEqual([]);
    expect(await put("toko.example.com", { mode: "manual" })).toEqual({
      status: 200,
      body: { domain: "toko.example.com", mode: "manual" },
    });
    expect(panel.state.calls).toEqual([
      {
        op: "domain-mode",
        domain: "toko.example.com",
        mode: "manual",
        spaces: ["main"],
        actor: "admin",
      },
    ]);
    expect(panel.audits()).toMatchObject([
      { action: "domain-mode", target: "toko.example.com", ok: true, detail: "manual" },
    ]);
  });

  it("POST check: no code and no audit", async () => {
    const panel = makePanel();
    const answer = {
      state: "elsewhere",
      a: ["198.51.100.7"],
      aaaa: [],
      expected: "203.0.113.10",
      certificate: "waiting",
    };
    panel.state.answers["domain-check"] = answer;
    expect(await panel.send("POST", "/api/domains/toko.example.com/check")).toEqual({
      status: 200,
      body: answer,
    });
    expect(panel.state.calls).toEqual([
      { op: "domain-check", domain: "toko.example.com", spaces: ["main"], actor: "admin" },
    ]);
    expect((await panel.send("POST", "/api/domains/-x/check")).status).toBe(400);
    expect(panel.audits()).toEqual([]);
  });
});
