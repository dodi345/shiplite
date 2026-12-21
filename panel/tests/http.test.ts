import { beforeEach, describe, expect, it } from "vitest";
import { type Agent, AgentError, type AgentRequest } from "../src/agent.js";
import { AccessError } from "../src/auth/cf-access.js";
import { hashPassword } from "../src/auth/password.js";
import { codeAt, generateSecret } from "../src/auth/totp.js";
import type { Config } from "../src/config.js";
import { createApp } from "../src/http/app.js";
import { createMonitorStore, type MonitorStore } from "../src/monitor/store.js";
import { openStore, type Store } from "../src/store.js";

const ORIGIN = "https://panel.example.com";
const CF = { "cf-access-jwt-assertion": "token-sah", "x-real-ip": "203.0.113.9" };
const PASSWORD = "kata-sandi-panjang-123";

const config: Config = {
  origin: ORIGIN,
  host: "127.0.0.1",
  port: 4600,
  databasePath: ":memory:",
  agentSocket: "/tmp/x.sock",
  access: { teamDomain: "admin.cloudflareaccess.com", aud: "aud" },
  sessionHours: 12,
  telegram: null,
  discordWebhookUrl: null,
  heartbeatUrl: null,
  timezone: "Asia/Jakarta",
  summaryTime: "08:00",
};

let store: Store;
let metrics: MonitorStore;
let telegramState: "off" | "no-chat" | "on";
let discordState: "off" | "on";
let testMessages: string[];
let telegramFailure: string | null;
let calls: AgentRequest[];
let agentResponses: Record<string, unknown>;
let agentFailures: Record<string, string>;
let now: number;
let secret: string;

function makeApp() {
  const agent: Agent = {
    async call<T>(request: AgentRequest): Promise<T> {
      calls.push(request);
      const failure = agentFailures[request.op];
      if (failure) throw new AgentError(failure);
      return (agentResponses[request.op] ?? {}) as T;
    },
  };
  return createApp({
    config,
    store,
    agent,
    verifyAccess: async (token) => {
      if (token !== "token-sah") throw new AccessError("ditolak");
      return { email: "admin@example.test" };
    },
    readStats: () => ({
      hostname: "vm",
      cpus: 1,
      load: [0.1, 0.2, 0.3],
      uptimeSeconds: 100,
      memory: { totalBytes: 1000, availableBytes: 400 },
      swap: { totalBytes: 2000, freeBytes: 2000 },
      disk: { totalBytes: 20_000, availableBytes: 12_000 },
      updatesPending: 0,
      rebootRequired: false,
    }),
    checkHealth: async (port, path) => ({
      status: (port === 4300 || port === 4700) && path === "/api/health" ? 200 : 0,
      ms: 12,
    }),
    metrics,
    alerts: {
      telegram: telegramState,
      discord: discordState,
      heartbeat: false,
      sendTest: async (username, channel) => {
        if (telegramFailure) throw new Error(telegramFailure);
        testMessages.push(channel === "telegram" ? username : `${channel}:${username}`);
      },
      lastTickAt: () => now - 30_000,
    },
    now: () => now,
    webRoot: null,
    log: () => {},
  });
}

beforeEach(async () => {
  store = openStore(":memory:", () => new Date(now));
  metrics = createMonitorStore(store.db);
  telegramState = "off";
  discordState = "off";
  testMessages = [];
  telegramFailure = null;
  calls = [];
  agentFailures = {};
  agentResponses = {
    list: [
      { name: "grammar", type: "node", port: 4300, health: "/api/health" },
      { name: "portfolio", type: "static", port: null, health: null },
    ],
    "env-keys": { keys: ["TOKEN"], required: ["TOKEN"], missing: [] },
  };
  now = 1_795_600_000_000;
  secret = generateSecret();
  store.upsertUser("admin", await hashPassword(PASSWORD), secret);
});

const code = (offsetSteps = 0) => codeAt(secret, Math.floor(now / 30_000) + offsetSteps);

function json(body: unknown, headers: Record<string, string> = {}) {
  return {
    method: "POST",
    headers: { ...CF, origin: ORIGIN, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  };
}

async function login(app = makeApp()) {
  const res = await app.request(
    "/api/login",
    json({ username: "admin", password: PASSWORD, code: code() }),
  );
  expect(res.status).toBe(200);
  const cookie = res.headers.get("set-cookie") ?? "";
  expect(cookie).toMatch(/HttpOnly/i);
  expect(cookie).toMatch(/Secure/i);
  expect(cookie).toMatch(/SameSite=Strict/i);
  return { app, cookie: cookie.split(";")[0] as string };
}

describe("lapis 1: Cloudflare Access", () => {
  it("health check tanpa apa pun; semua yang lain butuh token Access", async () => {
    const app = makeApp();
    expect((await app.request("/api/health")).status).toBe(200);
    for (const path of ["/", "/apps/grammar", "/api/overview", "/api/session"]) {
      expect((await app.request(path)).status).toBe(403);
      expect(
        (await app.request(path, { headers: { "cf-access-jwt-assertion": "palsu" } })).status,
      ).toBe(403);
    }
    expect(
      (
        await app.request("/api/login", {
          ...json({}),
          headers: { origin: ORIGIN, "content-type": "application/json" },
        })
      ).status,
    ).toBe(403);
  });

  it("header keamanan di setiap respons", async () => {
    const res = await makeApp().request("/api/health");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });
});

describe("lapis 2: login password + 2FA", () => {
  it("tanpa sesi → 401", async () => {
    expect((await makeApp().request("/api/overview", { headers: CF })).status).toBe(401);
  });

  it("password, kode 2FA, atau user salah → 401 (pesan sama) dan tercatat di audit", async () => {
    const app = makeApp();
    for (const body of [
      { username: "admin", password: "salah", code: code() },
      { username: "admin", password: PASSWORD, code: "000000" },
      { username: "hantu", password: PASSWORD, code: code() },
    ]) {
      const res = await app.request("/api/login", json(body));
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Username, password, atau kode 2FA salah." });
    }
    expect(store.listAudit(10).filter((a) => a.action === "login" && !a.ok)).toHaveLength(3);
    expect(JSON.stringify(store.listAudit(10))).not.toContain(PASSWORD);
  });

  it("login berhasil; kode 2FA yang sama tidak bisa dipakai lagi", async () => {
    const { app, cookie } = await login();
    expect((await app.request("/api/session", { headers: { ...CF, cookie } })).status).toBe(200);
    const replay = await app.request(
      "/api/login",
      json({ username: "admin", password: PASSWORD, code: code() }),
    );
    expect(replay.status).toBe(401);
  });

  it("5 kali gagal dari IP yang sama → 429, walau kemudian benar", async () => {
    const app = makeApp();
    for (let i = 0; i < 5; i += 1)
      await app.request("/api/login", json({ username: "admin", password: "salah", code: code() }));
    const res = await app.request(
      "/api/login",
      json({ username: "admin", password: PASSWORD, code: code() }),
    );
    expect(res.status).toBe(429);
    now += 16 * 60 * 1000;
    expect(
      (
        await app.request(
          "/api/login",
          json({ username: "admin", password: PASSWORD, code: code() }),
        )
      ).status,
    ).toBe(200);
  });

  it("sesi kedaluwarsa dan logout → 401", async () => {
    const { app, cookie } = await login();
    const out = await app.request("/api/logout", json({}, { cookie }));
    expect(out.status).toBe(200);
    expect((await app.request("/api/session", { headers: { ...CF, cookie } })).status).toBe(401);

    now += 30_000; // kode 2FA berikutnya (kode yang sama tidak bisa dipakai dua kali)
    const second = await login(app);
    now += 13 * 3600 * 1000;
    expect(
      (await app.request("/api/session", { headers: { ...CF, cookie: second.cookie } })).status,
    ).toBe(401);
  });

  it("request yang mengubah data: Origin lain → 403, bukan JSON → 415", async () => {
    const { app, cookie } = await login();
    const wrongOrigin = await app.request(
      "/api/apps/grammar/restart",
      json({}, { cookie, origin: "https://jahat.example" }),
    );
    expect(wrongOrigin.status).toBe(403);
    const form = await app.request("/api/apps/grammar/restart", {
      method: "POST",
      headers: {
        ...CF,
        cookie,
        origin: ORIGIN,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "a=1",
    });
    expect(form.status).toBe(415);
    expect(calls.filter((c) => c.op === "restart")).toHaveLength(0);
  });
});

describe("pantau dan aksi", () => {
  it("overview: statistik server + app (health check hanya untuk app node/python)", async () => {
    agentResponses.list = [
      ...(agentResponses.list as unknown[]),
      { name: "tools", type: "python", port: 4700, health: "/api/health" },
    ];
    const { app, cookie } = await login();
    const body = (await (
      await app.request("/api/overview", { headers: { ...CF, cookie } })
    ).json()) as {
      server: { disk: { availableBytes: number } };
      apps: { name: string; healthCheck: unknown }[];
    };
    expect(body.server.disk.availableBytes).toBe(12_000);
    expect(body.apps.map((a) => [a.name, a.healthCheck])).toEqual([
      ["grammar", { status: 200, ms: 12 }],
      ["portfolio", null],
      ["tools", { status: 200, ms: 12 }],
    ]);
    expect(calls).toEqual([{ op: "list", actor: "admin" }]);
  });

  it("ubah env (agent lama, tanpa hasil restart): env-set lalu panel me-restart; audit tanpa nilai; nilai/nama tidak valid ditolak sebelum ke agent", async () => {
    const { app, cookie } = await login();
    const res = await app.request("/api/apps/grammar/env/TOKEN", {
      ...json({ value: "rahasia baru" }, { cookie }),
      method: "PUT",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ saved: "TOKEN", restart: { ok: true } });
    expect(calls).toEqual([
      {
        op: "env-set",
        name: "grammar",
        key: "TOKEN",
        value: "rahasia baru",
        restart: true,
        actor: "admin",
      },
      { op: "restart", name: "grammar", actor: "admin" },
    ]);
    const entry = store.listAudit(1)[0];
    expect(entry).toMatchObject({
      action: "env-set",
      target: "grammar TOKEN",
      ok: true,
      username: "admin",
      cfEmail: "admin@example.test",
    });
    expect(JSON.stringify(store.listAudit(50))).not.toContain("rahasia baru");

    calls = [];
    for (const [path, value] of [
      ["/api/apps/grammar/env/TOKEN", "baris\nbaru"],
      ["/api/apps/grammar/env/1SALAH", "x"],
      ["/api/apps/GRAMMAR/env/TOKEN", "x"],
    ] as const) {
      const bad = await app.request(path, { ...json({ value }, { cookie }), method: "PUT" });
      expect(bad.status).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it("agent baru me-restart sendiri (restart: true) → panel tidak memanggil restart lagi", async () => {
    const { app, cookie } = await login();
    agentResponses["env-set"] = { key: "TOKEN", restart: { ok: true } };
    const res = await app.request("/api/apps/grammar/env/TOKEN", {
      ...json({ value: "baru" }, { cookie }),
      method: "PUT",
    });
    expect(await res.json()).toEqual({ saved: "TOKEN", restart: { ok: true } });
    expect(calls.map((c) => c.op)).toEqual(["env-set"]);
    expect(store.listAudit(1)[0]).toMatchObject({ action: "env-set", ok: true });
  });

  it("agent baru: restart gagal → nilai lama sudah dikembalikan agent; dilaporkan ke UI dan audit", async () => {
    const { app, cookie } = await login();
    const restart = {
      ok: false,
      reverted: true,
      error: "app@grammar.service crash saat start. Nilai lama dikembalikan, grammar sehat lagi.",
    };
    agentResponses["env-unset"] = { key: "TOKEN", restart };
    const res = await app.request("/api/apps/grammar/env/TOKEN", {
      ...json({}, { cookie }),
      method: "DELETE",
    });
    expect(await res.json()).toEqual({ removed: "TOKEN", restart });
    expect(calls.map((c) => c.op)).toEqual(["env-unset"]);
    const entry = store.listAudit(1)[0];
    expect(entry).toMatchObject({ action: "env-unset", ok: false });
    expect(entry?.detail).toMatch(/nilai lama dikembalikan/);
  });

  it("restart gagal setelah ubah env (agent lama) → disimpan, hasil restart dilaporkan", async () => {
    const { app, cookie } = await login();
    agentFailures.restart = "app@grammar.service crash saat start";
    const res = await app.request("/api/apps/grammar/env/TOKEN", {
      ...json({ value: "x" }, { cookie }),
      method: "DELETE",
    });
    expect(await res.json()).toEqual({
      removed: "TOKEN",
      restart: { ok: false, error: "app@grammar.service crash saat start" },
    });
    expect(store.listAudit(1)[0]).toMatchObject({ action: "env-unset", ok: false });
  });

  it("daftar env hanya nama variabel (dari agent), tanpa nilai", async () => {
    const { app, cookie } = await login();
    const res = await app.request("/api/apps/grammar/env", { headers: { ...CF, cookie } });
    expect(await res.json()).toEqual({ keys: ["TOKEN"], required: ["TOKEN"], missing: [] });
  });

  it("rollback wajib mengetik nama app; error agent → 502 + audit gagal", async () => {
    const { app, cookie } = await login();
    expect(
      (await app.request("/api/apps/grammar/rollback", json({ confirm: "salah" }, { cookie })))
        .status,
    ).toBe(400);
    agentFailures.rollback = "tidak ada release sebelumnya untuk rollback";
    const res = await app.request(
      "/api/apps/grammar/rollback",
      json({ confirm: "grammar" }, { cookie }),
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "tidak ada release sebelumnya untuk rollback" });
    expect(store.listAudit(1)[0]).toMatchObject({
      action: "rollback",
      target: "grammar",
      ok: false,
    });
  });

  it("restart berhasil tercatat di audit", async () => {
    const { app, cookie } = await login();
    expect((await app.request("/api/apps/grammar/restart", json({}, { cookie }))).status).toBe(200);
    const audit = (await (
      await app.request("/api/audit", { headers: { ...CF, cookie } })
    ).json()) as { action: string }[];
    expect(audit[0]).toMatchObject({
      action: "restart",
      target: "grammar",
      ok: true,
      ip: "203.0.113.9",
    });
  });
});

describe("metrik dan peringatan (fase 2)", () => {
  const MINUTE = 60_000;

  function seed() {
    for (let i = 0; i < 4; i += 1) {
      const ts = Math.floor(now / MINUTE) * MINUTE - (3 - i) * MINUTE;
      metrics.insertServerSample({
        ts,
        cpu: 0.2,
        load1: 0.1,
        memTotal: 1000,
        memAvailable: 400,
        swapTotal: 2000,
        swapFree: 2000,
        diskTotal: 100,
        diskAvailable: 60,
      });
      metrics.insertAppSamples([
        {
          ts,
          app: "grammar",
          up: i !== 0,
          status: i === 0 ? 0 : 200,
          ms: 12,
          active: "active",
          memory: 50,
          restarts: 0,
        },
      ]);
    }
    metrics.upsertCert({
      domain: "words.example.com",
      checkedAt: now,
      validTo: now + 30 * 86_400_000 + 1000,
      issuer: "Let's Encrypt",
      error: null,
    });
    metrics.openAlert("disk", "warning", "Disk hampir penuh", "Terpakai 86%", now - MINUTE);
    metrics.recordEvent("crash:grammar", "warning", "grammar crash", null, now - 2 * MINUTE);
  }

  it("semua endpoint baru butuh Access dan sesi", async () => {
    const app = makeApp();
    for (const path of ["/api/metrics/server", "/api/metrics/apps/grammar", "/api/alerts"]) {
      expect((await app.request(path)).status).toBe(403);
      expect((await app.request(path, { headers: CF })).status).toBe(401);
    }
    expect((await app.request("/api/alerts/test", json({}))).status).toBe(401);
  });

  it("overview: sertifikat, peringatan aktif, uptime 24 jam per app", async () => {
    seed();
    const { app, cookie } = await login();
    const body = (await (
      await app.request("/api/overview", { headers: { ...CF, cookie } })
    ).json()) as {
      certs: { domain: string; daysLeft: number }[];
      openAlerts: { key: string; openedAt: string }[];
      apps: { name: string; uptime24h: number | null }[];
    };
    expect(body.certs).toEqual([
      expect.objectContaining({ domain: "words.example.com", daysLeft: 30 }),
    ]);
    expect(body.openAlerts.map((a) => a.key)).toEqual(["disk"]);
    expect(body.openAlerts[0]?.openedAt).toBe(new Date(now - MINUTE).toISOString());
    expect(body.apps.map((a) => [a.name, a.uptime24h])).toEqual([
      ["grammar", 0.75],
      ["portfolio", null],
    ]);
    const extra = body as unknown as {
      cpu: number | null;
      apps: { lastCheck: { up: boolean; status: number } | null }[];
    };
    expect(extra.cpu).toBe(0.2);
    expect(extra.apps.map((a) => a.lastCheck)).toEqual([
      expect.objectContaining({ up: true, status: 200 }),
      null,
    ]);
  });

  it("metrik server dan app per rentang; rentang/nama tidak valid → 400", async () => {
    seed();
    const { app, cookie } = await login();
    const headers = { ...CF, cookie };
    const server = (await (
      await app.request("/api/metrics/server?range=1h", { headers })
    ).json()) as {
      step: number;
      points: { cpu: number; mem: number; disk: number }[];
    };
    expect(server.step).toBe(MINUTE);
    expect(server.points).toHaveLength(4);
    expect(server.points[0]).toMatchObject({ cpu: 0.2, mem: 0.6, disk: 0.4 });

    const grammar = (await (
      await app.request("/api/metrics/apps/grammar?range=24h", { headers })
    ).json()) as { step: number; uptime: number; points: unknown[] };
    expect(grammar.step).toBe(5 * MINUTE);
    expect(grammar.uptime).toBe(0.75);

    expect((await app.request("/api/metrics/server?range=1y", { headers })).status).toBe(400);
    expect((await app.request("/api/metrics/apps/GRAMMAR", { headers })).status).toBe(400);
  });

  it("daftar peringatan + status Telegram/heartbeat", async () => {
    seed();
    const { app, cookie } = await login();
    const body = (await (
      await app.request("/api/alerts", { headers: { ...CF, cookie } })
    ).json()) as {
      open: { key: string }[];
      recent: { key: string; kind: string }[];
      telegram: string;
      heartbeat: { configured: boolean };
      lastTickAt: string;
    };
    expect(body.open.map((a) => a.key)).toEqual(["disk"]);
    expect(body.recent.map((a) => [a.key, a.kind])).toEqual([
      ["disk", "state"],
      ["crash:grammar", "event"],
    ]);
    expect(body.telegram).toBe("off");
    expect(body.heartbeat.configured).toBe(false);
    expect(body.lastTickAt).toBe(new Date(now - 30_000).toISOString());
  });

  it("tes Telegram: belum diatur → 400; berhasil/gagal tercatat di audit; Origin lain → 403", async () => {
    const off = await login();
    expect(
      (await off.app.request("/api/alerts/test", json({}, { cookie: off.cookie }))).status,
    ).toBe(400);

    telegramState = "on";
    now += 30_000;
    const { app, cookie } = await login();
    const res = await app.request("/api/alerts/test", json({}, { cookie }));
    expect(res.status).toBe(200);
    expect(testMessages).toEqual(["admin"]);
    expect(store.listAudit(1)[0]).toMatchObject({ action: "telegram-test", ok: true });

    telegramFailure = "Telegram menolak: Bad Request: chat not found";
    const failed = await app.request("/api/alerts/test", json({}, { cookie }));
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: telegramFailure });
    expect(store.listAudit(1)[0]).toMatchObject({ action: "telegram-test", ok: false });

    const forged = await app.request(
      "/api/alerts/test",
      json({}, { cookie, origin: "https://jahat.example" }),
    );
    expect(forged.status).toBe(403);
    expect(testMessages).toHaveLength(1);
  });

  it("tes Discord: belum diatur → 400; kanal tidak dikenal → 400; berhasil → audit discord-test", async () => {
    const { app, cookie } = await login();
    const send = (channel: string) =>
      app.request("/api/alerts/test", json({ channel }, { cookie }));
    expect((await send("discord")).status).toBe(400);
    expect((await send("slack")).status).toBe(400);

    discordState = "on";
    now += 30_000;
    const second = await login();
    const res = await second.app.request(
      "/api/alerts/test",
      json({ channel: "discord" }, { cookie: second.cookie }),
    );
    expect(res.status).toBe(200);
    expect(testMessages).toEqual(["discord:admin"]);
    expect(store.listAudit(1)[0]).toMatchObject({ action: "discord-test", ok: true });
    const info = (await (
      await second.app.request("/api/alerts", { headers: { ...CF, cookie: second.cookie } })
    ).json()) as { discord: string };
    expect(info.discord).toBe("on");
  });
});
