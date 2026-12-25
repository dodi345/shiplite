import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { type Agent, AgentError, type AgentRequest } from "../src/agent.js";
import { AccessError } from "../src/auth/cf-access.js";
import { hashPassword } from "../src/auth/password.js";
import { codeAt, generateSecret } from "../src/auth/totp.js";
import type { Config } from "../src/config.js";
import { CLOSED_DOORS, createDoorsReader, type Doors } from "../src/doors.js";
import { createApp } from "../src/http/app.js";
import type { PanelDeps } from "../src/http/context.js";
import { createUploads } from "../src/http/uploads.js";
import { createMonitorStore, type MonitorStore } from "../src/monitor/store.js";
import { openStore, type Store, type User } from "../src/store.js";
import { createTunnelReader, type TunnelStatus } from "../src/tunnel.js";

const ORIGIN = "https://panel.example.com";
const CF = {
  "cf-access-jwt-assertion": "token-sah",
  "x-real-ip": "203.0.113.9",
  "x-shiplite-entry": "domain",
};
const ACCESS = { teamDomain: "admin.cloudflareaccess.com", aud: "aud" };
const PASSWORD = "kata-sandi-panjang-123";
const MINUTE_MS = 60_000;

const config: Config = {
  host: "127.0.0.1",
  port: 4600,
  databasePath: ":memory:",
  uploadsPath: "/tmp/tidak-dipakai",
  agentSocket: "/tmp/x.sock",
  doorsFile: "/tmp/doors.json",
  devOrigin: null,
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
let doors: Doors;
/** Host yang dilaporkan server metrics cloudflared palsu. */
let tunnelHost: string;
let resolved: Record<string, string[]>;

function makeApp(overrides: Partial<PanelDeps> = {}) {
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
    uploads: createUploads({ dir: "/tmp/tidak-dipakai", now: () => now }),
    agent,
    doors: () => doors,
    tunnel: createTunnelReader({
      metricsUrl: () => doors.tunnelMetrics,
      fetch: (async () => Response.json({ hostname: tunnelHost })) as typeof fetch,
      now: () => now,
    }),
    accessVerifier: (access) => async (token) => {
      const valid =
        (token === "token-sah" && access.aud === ACCESS.aud) ||
        (token === "token-baru" && access.aud === "aud-baru");
      if (!valid) throw new AccessError("ditolak");
      return { email: "admin@example.test" };
    },
    resolve4: async (domain) => {
      const found = resolved[domain];
      if (!found) throw new Error("ENOTFOUND");
      return found;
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
    startedAt: "2026-12-22T00:00:00.000Z",
    now: () => now,
    webRoot: null,
    log: () => {},
    ...overrides,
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
  doors = { ...CLOSED_DOORS, ip: "203.0.113.10", domain: "panel.example.com", access: ACCESS };
  tunnelHost = "abc.trycloudflare.com";
  resolved = {};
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
  it("pintu domain dengan Access: health terbuka; token hilang atau palsu ditolak di halaman, API, dan login", async () => {
    const app = makeApp();
    const entry = { "x-shiplite-entry": "domain" };
    expect((await app.request("/api/health", { headers: entry })).status).toBe(200);
    const denied = async (res: Response) => {
      expect(res.status).toBe(403);
      expect(await res.text()).toBe("Akses ditolak (Cloudflare Access).");
    };
    for (const token of [undefined, "palsu"]) {
      const headers: Record<string, string> = { ...entry };
      if (token) headers["cf-access-jwt-assertion"] = token;
      for (const path of ["/", "/apps/grammar", "/api/overview", "/api/session"])
        await denied(await app.request(path, { headers }));
      await denied(
        await app.request("/api/login", {
          method: "POST",
          headers: { ...headers, origin: ORIGIN, "content-type": "application/json" },
          body: "{}",
        }),
      );
    }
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
      expect(await res.json()).toEqual({
        error: "Nama pengguna, kata sandi, atau kode 2FA salah.",
      });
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

  it("5 gagal dari satu IP tetap 429 seperti sebelumnya", async () => {
    const app = makeApp();
    for (let i = 0; i < 5; i += 1)
      await app.request(
        "/api/login",
        json({ username: `user${i}`, password: "salah", code: code() }),
      );
    const res = await app.request(
      "/api/login",
      json({ username: "admin", password: PASSWORD, code: code() }),
    );
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "Terlalu banyak percobaan. Coba lagi nanti." });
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

  it("3 gagal untuk budi dari IP berbeda: percobaan < 1 detik kemudian 429, setelah 1 detik diproses", async () => {
    const app = makeApp();
    const from = (n: number) => ({ "x-real-ip": `198.51.100.${n}` });
    for (let i = 1; i <= 3; i += 1)
      await app.request(
        "/api/login",
        json({ username: "Budi", password: "salah", code: code() }, from(i)),
      );
    now += 500;
    const res = await app.request(
      "/api/login",
      json({ username: "budi", password: "salah", code: code() }, from(4)),
    );
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: "Terlalu banyak percobaan untuk pengguna ini. Coba lagi dalam 1 detik.",
    });
    now += 500;
    const after = await app.request(
      "/api/login",
      json({ username: "budi", password: "salah", code: code() }, from(4)),
    );
    expect(after.status).toBe(401);
  });

  it("jeda per username tidak pernah lebih dari 30 detik; login sukses mengosongkan hitungan", async () => {
    const app = makeApp();
    let n = 0;
    const nextIp = () => {
      n += 1;
      return n;
    };
    const attempt = (password: string) =>
      app.request(
        "/api/login",
        json(
          { username: "admin", password, code: code() },
          { "x-real-ip": `198.51.100.${nextIp()}` },
        ),
      );
    for (let i = 0; i < 12; i += 1) {
      await attempt("salah");
      now += 30_000;
    }
    await attempt("salah");
    const blocked = await attempt(PASSWORD);
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({
      error: "Terlalu banyak percobaan untuk pengguna ini. Coba lagi dalam 30 detik.",
    });
    now += 30_000;
    expect((await attempt(PASSWORD)).status).toBe(200);
    // hitungan kosong: dua gagal baru belum memicu jeda
    expect((await attempt("salah")).status).toBe(401);
    expect((await attempt("salah")).status).toBe(401);
    expect((await attempt("salah")).status).toBe(401);
  });

  it("15 menit tanpa gagal: hitungan username kembali 0", async () => {
    const app = makeApp();
    for (let i = 1; i <= 3; i += 1)
      await app.request(
        "/api/login",
        json(
          { username: "admin", password: "salah", code: code() },
          { "x-real-ip": `198.51.100.${i}` },
        ),
      );
    now += 15 * 60 * 1000;
    const res = await app.request(
      "/api/login",
      json(
        { username: "admin", password: PASSWORD, code: code() },
        { "x-real-ip": "198.51.100.9" },
      ),
    );
    expect(res.status).toBe(200);
  });

  it("20 login salah bersamaan dari satu IP: tepat 5 diproses (401), 15 ditolak (429)", async () => {
    const app = makeApp();
    const statuses = (
      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          app.request(
            "/api/login",
            json({ username: `user${i}`, password: "salah", code: code() }),
          ),
        ),
      )
    ).map((res) => res.status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(15);
  });

  it("20 login salah bersamaan untuk satu user dari 20 IP: tepat 3 diproses, sisanya kena jeda", async () => {
    const app = makeApp();
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        app.request(
          "/api/login",
          json(
            { username: "admin", password: "salah", code: code() },
            { "x-real-ip": `198.51.100.${i + 1}` },
          ),
        ),
      ),
    );
    const statuses = responses.map((res) => res.status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(3);
    expect(statuses.filter((s) => s === 429)).toHaveLength(17);
    const blocked = responses.find((res) => res.status === 429);
    expect(await blocked?.json()).toEqual({
      error: "Terlalu banyak percobaan untuk pengguna ini. Coba lagi dalam 1 detik.",
    });
  });

  it("limiter IP: satu prefiks IPv6 /64 dihitung satu; IPv4-mapped sama dengan IPv4", async () => {
    const app = makeApp();
    const from = (ip: string, username: string) =>
      app.request(
        "/api/login",
        json({ username, password: "salah", code: code() }, { "x-real-ip": ip }),
      );
    for (let i = 1; i <= 5; i += 1) await from(`2001:db8:1:2::${i}`, `user${i}`);
    expect((await from("2001:db8:1:2:ffff::99", "lain")).status).toBe(429);
    expect((await from("2001:db8:1:3::1", "lain")).status).toBe(401);

    for (let i = 1; i <= 5; i += 1) await from("::ffff:198.51.100.77", `v4user${i}`);
    expect((await from("198.51.100.77", "lain")).status).toBe(429);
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

describe("lapis 2: penyerang tidak bisa mengunci pemilik", () => {
  const IP_DOOR = { "x-shiplite-entry": "ip" };
  const IP_ORIGIN = "https://203.0.113.10";
  const LOCAL_ORIGIN = "http://localhost:4600";
  const DEVICE_MAX_AGE = 180 * 24 * 3600;
  const request = (headers: Record<string, string>, body: unknown) => ({
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const deviceToken = (res: Response) =>
    /shiplite_device=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? null;
  const ownerLogin = (
    app: ReturnType<typeof makeApp>,
    headers: Record<string, string>,
    password = PASSWORD,
    username = "admin",
  ) => app.request("/api/login", request(headers, { username, password, code: code() }));
  const viaIp = (ip: string, cookie?: string): Record<string, string> => ({
    ...IP_DOOR,
    origin: IP_ORIGIN,
    "x-real-ip": ip,
    ...(cookie ? { cookie: `shiplite_device=${cookie}` } : {}),
  });

  /** Penyerang menebak password tiap 250 ms dari 8 alamat bergantian (di bawah batas per IP). */
  async function attack(app: ReturnType<typeof makeApp>, ms: number, username = "admin") {
    for (let t = 0; t < ms; t += 250) {
      now += 250;
      await app.request(
        "/api/login",
        request(viaIp(`198.51.100.${((t / 250) % 8) + 1}`), {
          username,
          password: "tebakan-salah",
          code: "123456",
        }),
      );
    }
  }

  beforeEach(() => {
    doors = { ...doors, ipOpen: true };
  });

  it("perangkat tepercaya dan terowongan SSH tetap bisa masuk; browser baru lewat internet tetap kena jeda", async () => {
    const app = makeApp();
    const first = await ownerLogin(app, viaIp("203.0.113.50"));
    expect(first.status).toBe(200);
    const cookie = (first.headers.get("set-cookie") ?? "")
      .split(/,(?=\s*\w+=)/)
      .find((part) => part.trim().startsWith("shiplite_device="));
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(cookie).toMatch(/;\s*Secure/i);
    expect(cookie).toMatch(/Path=\//);
    expect(cookie).toMatch(new RegExp(`Max-Age=${DEVICE_MAX_AGE}`));
    const token = deviceToken(first);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    await attack(app, 2 * MINUTE_MS);
    // Browser baru lewat internet: tetap kena jeda per username (perilaku yang didokumentasikan).
    const fresh = await ownerLogin(app, viaIp("203.0.113.60"));
    expect(fresh.status).toBe(429);
    expect(((await fresh.json()) as { error: string }).error).toMatch(
      /^Terlalu banyak percobaan untuk pengguna ini\. Coba lagi dalam \d+ detik\.$/,
    );
    // Perangkat tepercaya: langsung masuk, tetap butuh password + 2FA.
    const trusted = await ownerLogin(app, viaIp("203.0.113.61", token ?? ""));
    expect(trusted.status).toBe(200);
    expect(deviceToken(trusted)).toBe(token);

    await attack(app, 30_000);
    // Terowongan SSH (pintu lokal, tanpa cookie perangkat): dihitung terpisah dari internet.
    const local = await ownerLogin(app, { origin: LOCAL_ORIGIN });
    expect(local.status).toBe(200);
    expect(local.headers.get("set-cookie") ?? "").not.toMatch(/shiplite_device=[^;]+;[^,]*Secure/i);

    // Masih diserang: browser baru tetap 429.
    await attack(app, 30_000);
    expect((await ownerLogin(app, viaIp("203.0.113.62"))).status).toBe(429);
  });

  it("cookie perangkat: password salah dihitung per perangkat; cookie user lain atau palsu tidak melewati jeda", async () => {
    const app = makeApp();
    const owner = await ownerLogin(app, viaIp("203.0.113.50"));
    const token = deviceToken(owner) ?? "";
    // 3 gagal lewat perangkat → perangkat itu kena jeda; jeda bersama user admin tidak ikut naik.
    for (let i = 1; i <= 3; i += 1)
      expect((await ownerLogin(app, viaIp(`203.0.113.7${i}`, token), "salah")).status).toBe(401);
    expect((await ownerLogin(app, viaIp("203.0.113.74", token), "salah")).status).toBe(429);
    expect((await ownerLogin(app, viaIp("203.0.113.75"), "salah")).status).toBe(401);

    store.upsertUser("budi", await hashPassword(PASSWORD), secret);
    await attack(app, 2 * MINUTE_MS, "budi");
    for (const cookie of [token, "palsu"]) {
      const res = await ownerLogin(app, viaIp("203.0.113.80", cookie), PASSWORD, "budi");
      expect(res.status).toBe(429);
    }
  });

  it("atur ulang user (upsertUser) menghapus semua perangkat tepercayanya", async () => {
    const app = makeApp();
    const token = deviceToken(await ownerLogin(app, viaIp("203.0.113.50"))) ?? "";
    expect(store.findTrustedDevice(token)?.username).toBe("admin");
    store.upsertUser("admin", await hashPassword(PASSWORD), secret);
    expect(store.findTrustedDevice(token)).toBeNull();
    await attack(app, 2 * MINUTE_MS);
    expect((await ownerLogin(app, viaIp("203.0.113.61", token))).status).toBe(429);
  });
});

describe("batas ukuran body", () => {
  it("body > 64 KiB ke /api/login dan /api/setup/check → 413; limiter login dan kode tidak tersentuh", async () => {
    const app = makeApp();
    const big = JSON.stringify({
      username: "admin",
      password: "x".repeat(65 * 1024),
      code: "123456",
    });
    for (const path of ["/api/login", "/api/setup/check"]) {
      for (let i = 0; i < 6; i += 1) {
        // Dengan Content-Length dan tanpa (body dibaca sebagai stream).
        const length: Record<string, string> =
          i % 2 === 0 ? {} : { "content-length": String(Buffer.byteLength(big)) };
        const res = await app.request(path, {
          method: "POST",
          headers: { ...CF, origin: ORIGIN, "content-type": "application/json", ...length },
          body: big,
        });
        expect(res.status).toBe(413);
        expect(await res.json()).toEqual({ error: "Permintaan terlalu besar." });
      }
    }
    const ok = await app.request(
      "/api/login",
      json({ username: "admin", password: PASSWORD, code: code() }),
    );
    expect(ok.status).toBe(200);
    expect((await app.request("/api/setup/check", json({ code: "AAAA-BBBB" }))).status).toBe(400);
  });
});

describe("pantau dan aksi", () => {
  it("konteks rute berisi user dan token sesi; keduanya kosong tanpa sesi", async () => {
    const { app, cookie } = await login();
    let seen: unknown;
    const outer = new Hono<{ Variables: { user: User; sessionToken: string } }>();
    outer.use("*", async (c, next) => {
      await next();
      seen = { user: c.get("user"), sessionToken: c.get("sessionToken") };
    });
    outer.route("/", app);
    await outer.request("/api/session", { headers: { ...CF, cookie } });
    expect(seen).toEqual({ user: store.findUser("admin"), sessionToken: cookie.split("=")[1] });
    await outer.request("/api/session", { headers: CF });
    expect(seen).toEqual({ user: undefined, sessionToken: undefined });
  });

  it("overview: statistik server + app (health check hanya untuk app service)", async () => {
    agentResponses.list = [
      ...(agentResponses.list as unknown[]),
      { name: "tools", type: "python", port: 4700, health: "/api/health" },
      { name: "blog", type: "php", port: 4700, health: "/api/health" },
      { name: "api", type: "binary", port: 4700, health: "/api/health" },
      { name: "asing", type: "ruby", port: 4700, health: "/api/health" },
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
      ["blog", { status: 200, ms: 12 }],
      ["api", { status: 200, ms: 12 }],
      ["asing", null],
    ]);
    expect(calls).toEqual([{ op: "list", spaces: ["main", "panel"], actor: "admin" }]);
  });

  it("daftar env hanya nama variabel (dari agent), tanpa nilai", async () => {
    const { app, cookie } = await login();
    const res = await app.request("/api/apps/grammar/env", { headers: { ...CF, cookie } });
    expect(await res.json()).toEqual({ keys: ["TOKEN"], required: ["TOKEN"], missing: [] });
  });

  it("rollback wajib mengetik nama app; error agent → 424 + audit gagal", async () => {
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
    expect(res.status).toBe(424);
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
      const noToken = await app.request(path, { headers: { "x-shiplite-entry": "domain" } });
      expect(noToken.status).toBe(403);
      expect((await app.request(path, { headers: CF })).status).toBe(401);
    }
    expect((await app.request("/api/alerts/test", json({}))).status).toBe(401);
  });

  it("overview: sertifikat, peringatan aktif, uptime 24 jam per app", async () => {
    seed();
    const refused = { validTo: null, issuer: null, error: "ECONNREFUSED" };
    metrics.upsertCert({ domain: "zona.example.com", checkedAt: now, ...refused });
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
      expect.objectContaining({
        domain: "zona.example.com",
        error: "Caddy tidak menjawab di port 443 (ECONNREFUSED)",
      }),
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
    expect(failed.status).toBe(424);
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

describe("pintu masuk", () => {
  const IP = { "x-real-ip": "203.0.113.9", "x-shiplite-entry": "ip" };
  const LOCAL = { "x-real-ip": "203.0.113.9" };
  const LOCAL_ORIGIN = "http://localhost:4600";
  /** Request lewat tunnel seperti diteruskan situs loopback Caddy: Host asli pengunjung. */
  const viaTunnel = (ip = "203.0.113.9", host = tunnelHost) => ({
    "x-real-ip": ip,
    "x-shiplite-entry": "tunnel",
    host,
  });
  const ipOrigin = "https://203.0.113.10";
  const loginBody = () => ({ username: "admin", password: PASSWORD, code: code() });
  const post = (headers: Record<string, string>, body: unknown) => ({
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

  it("entry=domain dengan Access: tanpa token 403, token sah lolos", async () => {
    const app = makeApp();
    const noToken = await app.request("/api/session", {
      headers: { "x-shiplite-entry": "domain" },
    });
    expect(noToken.status).toBe(403);
    expect(await noToken.text()).toBe("Akses ditolak (Cloudflare Access).");
    expect((await app.request("/api/session", { headers: CF })).status).toBe(401);
  });

  it("entry=domain tanpa Access terpasang: tidak butuh token, tetap butuh login", async () => {
    doors = { ...doors, access: null };
    const app = makeApp();
    const headers = { "x-shiplite-entry": "domain" };
    expect((await app.request("/api/session", { headers })).status).toBe(401);
  });

  it("entry=domain saat domain belum dipasang: 403 'Domain panel tidak aktif.'", async () => {
    doors = { ...doors, domain: null };
    const res = await makeApp().request("/api/session", { headers: CF });
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("Domain panel tidak aktif.");
  });

  it("entry=ip saat pintu IP tertutup: 403 untuk /api/session dan halaman, /api/health tetap 200", async () => {
    const app = makeApp();
    for (const path of ["/api/session", "/"]) {
      const res = await app.request(path, { headers: IP });
      expect(res.status).toBe(403);
      expect(await res.text()).toBe(
        "Akses melalui alamat IP tertutup. Buka dari terminal server: sudo shiplite panel-ip on",
      );
    }
    expect((await app.request("/api/health", { headers: IP })).status).toBe(200);
  });

  it("local selalu diterima: halaman, status setup, dan login jalan walau semua pintu tertutup atau doors.json hilang/rusak", async () => {
    const dir = mkdtempSync(join(tmpdir(), "panel-gate-"));
    try {
      writeFileSync(join(dir, "index.html"), "<title>Panel</title>");
      const broken = join(dir, "rusak.json");
      writeFileSync(broken, "{bukan json");
      const sources = [
        () => CLOSED_DOORS,
        createDoorsReader(join(dir, "tidak-ada.json"), () => {}),
        createDoorsReader(broken, () => {}),
      ];
      for (const read of sources) {
        const app = makeApp({ doors: read, webRoot: dir });
        const page = await app.request("/setup");
        expect(page.status).toBe(200);
        expect(await page.text()).toContain("<title>Panel</title>");
        expect((await app.request("/api/setup/status")).status).toBe(200);
        now += 30_000; // kode 2FA berikutnya
        const res = await app.request("/api/login", post({ origin: LOCAL_ORIGIN }, loginBody()));
        expect(res.status).toBe(200);
        for (const entry of ["ip", "domain", "tunnel"])
          expect(
            (await app.request("/setup", { headers: { "x-shiplite-entry": entry } })).status,
          ).toBe(403);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("local: Access tidak dicek, tetap butuh login, origin pintu lain ditolak", async () => {
    const app = makeApp();
    expect((await app.request("/api/health")).status).toBe(200);
    expect((await app.request("/api/session")).status).toBe(401);
    for (const origin of [ipOrigin, ORIGIN, `https://${tunnelHost}`]) {
      const res = await app.request("/api/login", post({ ...LOCAL, origin }, loginBody()));
      expect(res.status).toBe(403);
    }
  });

  it("local: X-Real-IP diabaikan, 6 login gagal dengan alamat berbeda → yang keenam 429", async () => {
    const app = makeApp();
    const attempt = (i: number) =>
      app.request(
        "/api/login",
        post(
          {
            "x-real-ip": `198.51.100.${i}`,
            "cf-connecting-ip": `198.51.100.${i}`,
            origin: LOCAL_ORIGIN,
          },
          { username: `user${i}`, password: "salah", code: code() },
        ),
      );
    for (let i = 1; i <= 5; i += 1) expect((await attempt(i)).status).toBe(401);
    const sixth = await attempt(6);
    expect(sixth.status).toBe(429);
    expect(await sixth.json()).toEqual({ error: "Terlalu banyak percobaan. Coba lagi nanti." });
    expect(new Set(store.listAudit(10).map((a) => a.ip))).toEqual(new Set(["local"]));
  });

  it("entry=tunnel: 403 'Alamat sementara ini sudah ditutup.' saat tertutup; saat terbuka diterima tanpa Access, tetap butuh login", async () => {
    const app = makeApp();
    for (const path of ["/", "/api/session", "/api/setup/status"]) {
      const res = await app.request(path, { headers: viaTunnel() });
      expect(res.status).toBe(403);
      expect(await res.text()).toBe("Alamat sementara ini sudah ditutup.");
    }
    // Pintu IP yang terbuka tidak membuka pintu tunnel.
    doors = { ...doors, ipOpen: true };
    expect((await app.request("/api/session", { headers: viaTunnel() })).status).toBe(403);
    doors = { ...doors, ipOpen: false, tunnel: true };
    expect((await app.request("/api/setup/status", { headers: viaTunnel() })).status).toBe(200);
    expect((await app.request("/api/session", { headers: viaTunnel() })).status).toBe(401);
    // Pintu tunnel yang terbuka tidak membuka pintu IP.
    expect((await app.request("/api/session", { headers: IP })).status).toBe(403);
  });

  it("entry=tunnel: Origin harus alamat tunnel saat ini; alamat lama dan alamat tunnel lain 403", async () => {
    doors = { ...doors, tunnel: true };
    const app = makeApp();
    const logout = (origin: string, host = tunnelHost) =>
      app.request("/api/logout", post({ ...viaTunnel("203.0.113.9", host), origin }, {}));
    const old = tunnelHost;
    expect((await logout(`https://${old}`)).status).toBe(200);
    const refused = async (res: Response) => {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Asal permintaan tidak diizinkan." });
    };
    const other = "lain.trycloudflare.com";
    for (const origin of [`https://${other}`, `http://${old}`, ORIGIN, ipOrigin, LOCAL_ORIGIN])
      await refused(await logout(origin));
    // Host dan Origin sama-sama palsu: Host kiriman tidak dipercaya.
    await refused(await logout(`https://${other}`, other));

    now += 2000;
    tunnelHost = "baru.trycloudflare.com";
    expect((await logout(`https://${tunnelHost}`)).status).toBe(200);
    await refused(await logout(`https://${old}`));
  });

  it("entry=tunnel: jeda login memakai kelas remote; jeda yang penuh di sana tidak menahan local", async () => {
    doors = { ...doors, ipOpen: true, tunnel: true };
    const app = makeApp();
    const wrong = () => ({ username: "admin", password: "salah", code: code() });
    const tunnelLogin = (i: number) =>
      app.request(
        "/api/login",
        post({ ...viaTunnel(`198.51.100.${i}`), origin: `https://${tunnelHost}` }, wrong()),
      );
    for (let i = 1; i <= 3; i += 1) expect((await tunnelLogin(i)).status).toBe(401);
    expect((await tunnelLogin(4)).status).toBe(429);
    // Hitungan yang sama dengan pintu IP (kunci `user:`).
    const ip = { ...IP, "x-real-ip": "198.51.100.5", origin: ipOrigin };
    expect((await app.request("/api/login", post(ip, wrong()))).status).toBe(429);
    const local = await app.request("/api/login", post({ origin: LOCAL_ORIGIN }, loginBody()));
    expect(local.status).toBe(200);
  });

  it("entry=tunnel: batas per IP pengunjung", async () => {
    doors = { ...doors, tunnel: true };
    const app = makeApp();
    const attempt = (ip: string, i: number) =>
      app.request(
        "/api/login",
        post(
          { ...viaTunnel(ip), origin: `https://${tunnelHost}` },
          { username: `user${i}`, password: "salah", code: code() },
        ),
      );
    for (let i = 1; i <= 5; i += 1)
      expect((await attempt(`2001:db8:1:2::${i}`, i)).status).toBe(401);
    expect((await attempt("2001:db8:1:2::6", 6)).status).toBe(429);
    expect((await attempt("198.51.100.7", 7)).status).toBe(401);
  });

  it("entry=ip tidak dicek Access walaupun Access aktif, tetap butuh login", async () => {
    doors = { ...doors, ipOpen: true };
    const app = makeApp();
    expect((await app.request("/api/session", { headers: IP })).status).toBe(401);
    const res = await app.request("/api/login", post({ ...IP, origin: ipOrigin }, loginBody()));
    expect(res.status).toBe(200);
    // Origin pintu domain tidak berlaku di pintu IP.
    const wrong = await app.request(
      "/api/login",
      post({ ...IP, origin: ORIGIN }, { ...loginBody(), code: code(1) }),
    );
    expect(wrong.status).toBe(403);
  });

  it("X-Shiplite-Entry tidak dikenal: 403 'Alamat panel tidak dikenal.' di semua path, juga saat semua pintu terbuka", async () => {
    doors = { ...doors, ipOpen: true, tunnel: true };
    const app = makeApp();
    for (const value of ["ngawur", "DOMAIN", "local", ""])
      for (const path of ["/", "/api/session", "/api/setup/status", "/api/health"]) {
        const res = await app.request(path, {
          headers: { ...CF, "x-shiplite-entry": value },
        });
        expect(res.status).toBe(403);
        expect(await res.text()).toBe("Alamat panel tidak dikenal.");
        expect(res.headers.get("x-frame-options")).toBe("DENY");
      }
  });

  it("cookie sesi dan perangkat: Secure lewat ip, domain, dan tunnel, tanpa Secure lewat local; selalu HttpOnly dan SameSite=Strict", async () => {
    doors = { ...doors, ipOpen: true, tunnel: true };
    const cases: [Record<string, string>, string, boolean][] = [
      [CF, ORIGIN, true],
      [IP, ipOrigin, true],
      [viaTunnel(), `https://${tunnelHost}`, true],
      [LOCAL, LOCAL_ORIGIN, false],
    ];
    for (const [headers, origin, secure] of cases) {
      const res = await makeApp().request("/api/login", post({ ...headers, origin }, loginBody()));
      now += 30_000; // kode 2FA berikutnya
      expect(res.status).toBe(200);
      const cookies = res.headers.getSetCookie();
      expect(cookies.map((cookie) => cookie.split("=")[0])).toEqual([
        "panel_session",
        "shiplite_device",
      ]);
      for (const cookie of cookies) {
        expect(/;\s*Secure/i.test(cookie)).toBe(secure);
        expect(cookie).toMatch(/HttpOnly/i);
        expect(cookie).toMatch(/SameSite=Strict/i);
        expect(cookie).not.toMatch(/Domain=/i);
      }
    }
  });

  it("GET /api/session memuat entry dan doorWarning saat ipOpen + access", async () => {
    const { app, cookie } = await login();
    const plain = await (await app.request("/api/session", { headers: { ...CF, cookie } })).json();
    expect(plain).toEqual({
      username: "admin",
      cfEmail: "admin@example.test",
      entry: "domain",
      role: "manager",
      spaces: [{ id: "main", name: "Utama", frozen: false }],
      shared: false,
      doorWarning: null,
      notice: null,
    });
    doors = { ...doors, ipOpen: true };
    const warned = (await (
      await app.request("/api/session", { headers: { ...CF, cookie } })
    ).json()) as { doorWarning: string | null };
    expect(warned.doorWarning).toBe(
      "Akses melalui alamat IP masih terbuka, padahal Cloudflare Access aktif. Tutup di Pengaturan › Akses panel.",
    );
  });

  it("doorWarning: tunnel + Access; IP dan tunnel sama-sama terbuka = dua kalimat; tanpa Access null", async () => {
    const { app, cookie } = await login();
    const warning = async () => {
      const res = await app.request("/api/session", { headers: { ...CF, cookie } });
      return ((await res.json()) as { doorWarning: string | null }).doorWarning;
    };
    const tunnelWarning =
      "Alamat sementara masih terbuka, padahal Cloudflare Access aktif. Tutup di Pengaturan › Akses panel.";
    doors = { ...doors, tunnel: true };
    expect(await warning()).toBe(tunnelWarning);
    doors = { ...doors, ipOpen: true };
    expect(await warning()).toBe(
      `Akses melalui alamat IP masih terbuka, padahal Cloudflare Access aktif. Tutup di Pengaturan › Akses panel. ${tunnelWarning}`,
    );
    doors = { ...doors, access: null };
    expect(await warning()).toBeNull();
  });

  it("notice: tunnel terbuka, Telegram dan Discord belum aktif; selain itu null", async () => {
    const notice = async (
      telegram: typeof telegramState,
      tunnel: boolean,
      discord: typeof discordState = "off",
    ) => {
      telegramState = telegram;
      discordState = discord;
      doors = { ...doors, tunnel };
      const { app, cookie } = await login();
      // Langkah TOTP sebelumnya sudah terpakai.
      now += 30_000;
      const res = await app.request("/api/session", { headers: { ...CF, cookie } });
      return ((await res.json()) as { notice: string | null }).notice;
    };
    const text =
      "Alamat panel dapat berubah. Isi Telegram atau Discord agar alamat baru dikirimkan kepada Anda.";
    expect(await notice("off", true)).toBe(text);
    expect(await notice("no-chat", true)).toBe(text);
    expect(await notice("on", true)).toBeNull();
    expect(await notice("off", false)).toBeNull();
    // Discord juga menerima alamat baru.
    expect(await notice("off", true, "on")).toBeNull();
  });

  it("perubahan doors tercatat satu kali di audit 'pintu'", async () => {
    const app = makeApp();
    await app.request("/api/health");
    expect(store.listAudit(50).filter((a) => a.action === "pintu")).toHaveLength(0);
    doors = { ...doors, ipOpen: true };
    await app.request("/api/health");
    await app.request("/api/health");
    const rows = store.listAudit(50).filter((a) => a.action === "pintu");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.detail).toBe("alamat IP: tertutup → terbuka");
    doors = { ...doors, tunnel: true };
    await app.request("/api/health");
    expect(store.listAudit(50).find((a) => a.action === "pintu")?.detail).toBe(
      "alamat sementara: tertutup → terbuka",
    );
  });
});

describe("pintu masuk (fase 1)", () => {
  const DOORS_VIEW = {
    ip: "203.0.113.10",
    ipOpen: false,
    domain: "panel.example.com",
    access: ACCESS,
    dnsAuto: true,
  };
  const IP_ENTRY = { "x-shiplite-entry": "ip", origin: "https://203.0.113.10" };
  const auditOf = (action: string) => store.listAudit(20).find((a) => a.action === action);

  const TUNNEL_ENTRY = {
    "x-shiplite-entry": "tunnel",
    host: "abc.trycloudflare.com",
    origin: "https://abc.trycloudflare.com",
  };

  it("GET /api/doors: data panel-doors + entry; engine lama tanpa `tunnel` = tertutup", async () => {
    agentResponses["panel-doors"] = DOORS_VIEW;
    const { app, cookie } = await login();
    const res = await app.request("/api/doors", { headers: { ...CF, cookie } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ...DOORS_VIEW,
      entry: "domain",
      tunnel: false,
      tunnelHost: null,
      tunnelReady: false,
      telegram: "off",
    });
    expect(calls.at(-1)).toEqual({ op: "panel-doors", spaces: "*", actor: "admin" });
  });

  it("GET /api/doors: status tunnel dari satu pembacaan saat pintu terbuka, tanpa membaca saat tertutup", async () => {
    telegramState = "no-chat";
    let reads = 0;
    let status: TunnelStatus = { host: tunnelHost, ready: true };
    const { app, cookie } = await login(
      makeApp({
        tunnel: {
          read: async () => {
            reads += 1;
            return status;
          },
          hostFor: async () => null,
          cached: () => null,
        },
      }),
    );
    const view = async (open: boolean) => {
      agentResponses["panel-doors"] = { ...DOORS_VIEW, tunnel: open };
      return (await app.request("/api/doors", { headers: { ...CF, cookie } })).json();
    };
    expect(await view(true)).toMatchObject({
      tunnel: true,
      tunnelHost: "abc.trycloudflare.com",
      tunnelReady: true,
      telegram: "no-chat",
    });
    expect(reads).toBe(1);
    status = { host: tunnelHost, ready: false };
    expect(await view(true)).toMatchObject({ tunnelHost, tunnelReady: false });
    expect(await view(false)).toMatchObject({
      tunnel: false,
      tunnelHost: null,
      tunnelReady: false,
    });
    expect(reads).toBe(2);
  });

  it("POST /api/doors/tunnel: buka saat Access aktif 409; tanpa Access payload agent dan audit", async () => {
    const { app, cookie } = await login();
    const post = (body: unknown) => app.request("/api/doors/tunnel", json(body, { cookie }));
    const denied = await post({ open: true });
    expect(denied.status).toBe(409);
    expect(await denied.json()).toEqual({
      error:
        "Cloudflare Access aktif: alamat sementara hanya dapat dibuka dari terminal (sudo shiplite panel-tunnel on).",
    });
    expect((await post({ open: "ya" })).status).toBe(400);
    expect(calls.some((c) => c.op === "panel-tunnel")).toBe(false);

    doors = { ...doors, access: null };
    expect((await post({ open: true })).status).toBe(200);
    expect(calls.at(-1)).toEqual({ op: "panel-tunnel", open: true, spaces: "*", actor: "admin" });
    expect(auditOf("pintu-tunnel")).toMatchObject({ ok: true, detail: "dibuka" });
    agentFailures["panel-tunnel"] = "cloudflared belum terpasang";
    expect((await post({ open: true })).status).toBe(424);
    expect(auditOf("pintu-tunnel")).toMatchObject({
      ok: false,
      detail: "dibuka — cloudflared belum terpasang",
    });
  });

  it("POST /api/doors/tunnel: tutup lewat tunnel 409; lewat pintu lain ok, juga saat Access aktif", async () => {
    doors = { ...doors, ipOpen: true, tunnel: true };
    const { app, cookie } = await login();
    const close = (headers: Record<string, string> = {}) =>
      app.request("/api/doors/tunnel", json({ open: false }, { cookie, ...headers }));
    const viaTunnel = await close(TUNNEL_ENTRY);
    expect(viaTunnel.status).toBe(409);
    expect(await viaTunnel.json()).toEqual({
      error: "Tutup alamat ini saat membuka panel melalui alamat lain, agar Anda tidak terkunci.",
    });
    expect(calls.some((c) => c.op === "panel-tunnel")).toBe(false);
    for (const headers of [{}, IP_ENTRY]) {
      expect((await close(headers)).status).toBe(200);
      expect(calls.at(-1)).toEqual({
        op: "panel-tunnel",
        open: false,
        spaces: "*",
        actor: "admin",
      });
    }
    expect(auditOf("pintu-tunnel")).toMatchObject({ ok: true, detail: "ditutup" });
  });

  it("GET /api/doors: jawaban agent yang bentuknya salah → 424", async () => {
    agentResponses["panel-doors"] = { ip: 5 };
    const { app, cookie } = await login();
    expect((await app.request("/api/doors", { headers: { ...CF, cookie } })).status).toBe(424);
  });

  it("POST /api/doors/domain: payload agent dan audit; null = lepas", async () => {
    const { app, cookie } = await login();
    const res = await app.request(
      "/api/doors/domain",
      json({ domain: "baru.example.com", confirmSsh: true }, { cookie }),
    );
    expect(res.status).toBe(200);
    expect(calls.at(-1)).toEqual({
      op: "panel-domain",
      domain: "baru.example.com",
      spaces: "*",
      actor: "admin",
    });
    expect(auditOf("pintu-domain")).toMatchObject({ target: "baru.example.com", ok: true });
    await app.request("/api/doors/domain", json({ domain: null, confirmSsh: true }, { cookie }));
    expect(calls.at(-1)).toEqual({ op: "panel-domain", domain: null, spaces: "*", actor: "admin" });
    expect(auditOf("pintu-domain")).toMatchObject({ ok: true });
    const bad = await app.request(
      "/api/doors/domain",
      json({ domain: "bukan domain" }, { cookie }),
    );
    expect(bad.status).toBe(400);
  });

  it("POST /api/doors/domain yang dapat mengunci: 409 tanpa persetujuan, agent tidak dipanggil", async () => {
    const ask = async (
      state: Partial<Doors>,
      headers: Record<string, string>,
      body: object = { domain: "baru.example.com" },
    ) => {
      const open = { ...CLOSED_DOORS, ip: "203.0.113.10", domain: "panel.example.com" };
      doors = open;
      now += 30_000;
      const { app, cookie } = await login();
      doors = { ...open, ...state };
      calls = [];
      const request = json(body, { cookie, ...headers });
      const sent = new Headers(request.headers);
      // Terowongan SSH tidak lewat Caddy: tanpa penanda alamat.
      if (sent.get("x-shiplite-entry") === "") sent.delete("x-shiplite-entry");
      const res = await app.request("/api/doors/domain", { ...request, headers: sent });
      return {
        status: res.status,
        sent: calls.length,
        error: ((await res.json()) as { error?: string }).error,
      };
    };
    // Sedang dibuka melalui domain itu, walau alamat IP juga terbuka.
    const viaDomain = await ask({ ipOpen: true }, {});
    expect(viaDomain).toMatchObject({ status: 409, sent: 0 });
    expect(viaDomain.error).toContain("https://panel.example.com");
    expect(viaDomain.error).toContain("SSH");
    // Melepas domain mengikuti aturan yang sama.
    expect(await ask({ ipOpen: true }, {}, { domain: null })).toMatchObject({ status: 409 });
    // Tidak ada alamat lain: dari terowongan SSH pun perlu persetujuan.
    const local = { "x-shiplite-entry": "", origin: "http://localhost:4600" };
    expect(await ask({}, local)).toMatchObject({ status: 409, sent: 0 });
    // Alamat IP yang belum diketahui bukan jalan masuk.
    expect(await ask({ ip: null, ipOpen: true }, local)).toMatchObject({ status: 409 });

    expect(await ask({ ipOpen: true }, IP_ENTRY)).toMatchObject({ status: 200, sent: 1 });
    expect(await ask({ domain: null }, local)).toMatchObject({ status: 200, sent: 1 });
    const agreed = { domain: "baru.example.com", confirmSsh: true };
    expect(await ask({}, {}, agreed)).toMatchObject({ status: 200, sent: 1 });
    expect(await ask({}, {}, { ...agreed, confirmSsh: "ya" })).toMatchObject({ status: 400 });
  });

  it("perubahan melalui panel tidak dicatat lagi sebagai perubahan dari luar", async () => {
    doors = { ...doors, access: null };
    let during = async () => {};
    const agent: Agent = {
      async call<T>(request: AgentRequest): Promise<T> {
        if (request.op === "panel-ip") {
          doors = { ...doors, ipOpen: request.open === true };
          // Halaman lain meminta data sebelum aksinya selesai.
          await during();
          if (agentFailures["panel-ip"]) throw new AgentError(agentFailures["panel-ip"]);
        }
        return {} as T;
      },
    };
    const { app, cookie } = await login(makeApp({ agent }));
    const rows = () => store.listAudit(50).filter((a) => a.action === "pintu");
    during = async () => void (await app.request("/api/health"));
    const open = (value: boolean) =>
      app.request("/api/doors/ip", json({ open: value }, { cookie }));
    expect((await open(true)).status).toBe(200);
    await app.request("/api/health");
    expect(auditOf("pintu-ip")).toMatchObject({ ok: true, detail: "dibuka" });
    expect(rows()).toHaveLength(0);

    // Perubahan dari terminal sesudahnya tetap dicatat.
    doors = { ...doors, tunnel: true };
    await app.request("/api/health");
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.detail).toBe("alamat sementara: tertutup → terbuka");

    // Aksi yang gagal tetapi mengubah sesuatu: perubahannya tidak disembunyikan.
    agentFailures["panel-ip"] = "gagal";
    expect((await open(false)).status).toBe(424);
    await app.request("/api/health");
    expect(rows()).toHaveLength(2);
  });

  it("perubahan di luar yang diminta tetap tercatat, juga yang terjadi bersamaan", async () => {
    doors = { ...doors, access: null, ipOpen: true, tunnel: true };
    let apply: (request: AgentRequest) => Partial<Doors> = () => ({});
    const agent: Agent = {
      async call<T>(request: AgentRequest): Promise<T> {
        doors = { ...doors, ...apply(request) };
        return {} as T;
      },
    };
    const { app, cookie } = await login(makeApp({ agent }));
    const rows = () => store.listAudit(50).filter((a) => a.action === "pintu");

    // Mengaktifkan Access menutup alamat IP dan alamat sementara: bagian dari aksi itu.
    const access = { teamDomain: "tim.cloudflareaccess.com", aud: "aud-baru" };
    apply = () => ({ access, ipOpen: false, tunnel: false });
    const res = await app.request(
      "/api/doors/access",
      json(access, { cookie, "cf-access-jwt-assertion": "token-baru" }),
    );
    expect(res.status).toBe(200);
    expect(auditOf("pintu-access")?.detail).toBe(
      "diaktifkan; alamat IP: terbuka → tertutup; alamat sementara: terbuka → tertutup",
    );
    expect(rows()).toHaveLength(0);

    // Terminal membuka alamat sementara selagi domain diganti dari panel.
    doors = { ...doors, access: null };
    await app.request("/api/health");
    const before = rows().length;
    apply = ({ domain }) => ({ domain: domain as string, tunnel: true });
    const change = { domain: "baru.example.com", confirmSsh: true };
    expect((await app.request("/api/doors/domain", json(change, { cookie }))).status).toBe(200);
    expect(auditOf("pintu-domain")).toMatchObject({ target: "baru.example.com", detail: null });
    expect(rows()).toHaveLength(before + 1);
    expect(rows()[0]?.detail).toBe("alamat sementara: tertutup → terbuka");

    // Alamat IP server yang baru ditemukan saat aksesnya dibuka ikut dicatat pada aksinya.
    doors = { ...doors, ip: null };
    await app.request("/api/health");
    const known = rows().length;
    apply = () => ({ ip: "203.0.113.10", ipOpen: true });
    const headers = { cookie, origin: "https://baru.example.com" };
    expect((await app.request("/api/doors/ip", json({ open: true }, headers))).status).toBe(200);
    expect(auditOf("pintu-ip")?.detail).toBe("dibuka; IP server: - → 203.0.113.10");
    await app.request("/api/health");
    expect(rows()).toHaveLength(known);
  });

  it("POST /api/doors/access lewat entry ip: 409", async () => {
    doors = { ...doors, ipOpen: true };
    const { app, cookie } = await login();
    const res = await app.request(
      "/api/doors/access",
      json({ teamDomain: "tim", aud: "aud-baru" }, { cookie, ...IP_ENTRY }),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "Aktifkan Access saat membuka panel melalui domainnya.",
    });
  });

  it("POST /api/doors/access dengan team tidak valid: 400, agent tidak dipanggil", async () => {
    const { app, cookie } = await login();
    const before = calls.length;
    const res = await app.request(
      "/api/doors/access",
      json({ teamDomain: "evil.example.com", aud: "aud-baru" }, { cookie }),
    );
    expect(res.status).toBe(400);
    expect(calls.length).toBe(before);
  });

  it("POST /api/doors/access tanpa token atau token untuk AUD lain: 409, agent tidak dipanggil", async () => {
    doors = { ...doors, access: null };
    const { app, cookie } = await login();
    const before = calls.length;
    for (const headers of [
      { "cf-access-jwt-assertion": "" },
      { "cf-access-jwt-assertion": "token-sah" },
    ]) {
      const res = await app.request(
        "/api/doors/access",
        json({ teamDomain: "tim", aud: "aud-baru" }, { cookie, ...headers }),
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error:
          "Permintaan ini belum melewati Cloudflare Access dengan team dan AUD tersebut. Buat aplikasi Access untuk domain panel, buka panel melalui Access, lalu coba lagi.",
      });
    }
    expect(calls.length).toBe(before);
  });

  it("POST /api/doors/access token sah: payload persis, audit 'diaktifkan'", async () => {
    doors = { ...doors, access: null };
    const { app, cookie } = await login();
    const res = await app.request(
      "/api/doors/access",
      json(
        { teamDomain: "https://tim.cloudflareaccess.com/", aud: "aud-baru" },
        { cookie, "cf-access-jwt-assertion": "token-baru" },
      ),
    );
    expect(res.status).toBe(200);
    expect(calls.at(-1)).toEqual({
      op: "panel-access",
      teamDomain: "tim.cloudflareaccess.com",
      aud: "aud-baru",
      spaces: "*",
      actor: "admin",
    });
    expect(auditOf("pintu-access")).toMatchObject({ ok: true, detail: "diaktifkan" });
  });

  it("DELETE /api/doors/access: payload off, audit 'dinonaktifkan'", async () => {
    const { app, cookie } = await login();
    const res = await app.request("/api/doors/access", {
      method: "DELETE",
      headers: { ...CF, origin: ORIGIN, "content-type": "application/json", cookie },
    });
    expect(res.status).toBe(200);
    expect(calls.at(-1)).toEqual({ op: "panel-access", off: true, spaces: "*", actor: "admin" });
    expect(auditOf("pintu-access")).toMatchObject({ ok: true, detail: "dinonaktifkan" });
  });

  it("POST /api/doors/ip: buka saat Access aktif 409; tutup lewat entry ip 409; tutup lewat pintu lain ok", async () => {
    doors = { ...doors, ipOpen: true, tunnel: true };
    const { app, cookie } = await login();
    const open = await app.request("/api/doors/ip", json({ open: true }, { cookie }));
    expect(open.status).toBe(409);
    expect(await open.json()).toEqual({
      error:
        "Cloudflare Access aktif: akses melalui alamat IP hanya dapat dibuka dari terminal (sudo shiplite panel-ip on).",
    });
    const viaIp = await app.request(
      "/api/doors/ip",
      json({ open: false }, { cookie, ...IP_ENTRY }),
    );
    expect(viaIp.status).toBe(409);
    expect(await viaIp.json()).toEqual({
      error: "Tutup akses ini saat membuka panel melalui alamat lain, agar Anda tidak terkunci.",
    });
    expect(calls.some((c) => c.op === "panel-ip")).toBe(false);
    for (const headers of [{}, TUNNEL_ENTRY]) {
      const ok = await app.request("/api/doors/ip", json({ open: false }, { cookie, ...headers }));
      expect(ok.status).toBe(200);
      expect(calls.at(-1)).toEqual({ op: "panel-ip", open: false, spaces: "*", actor: "admin" });
    }
    expect(auditOf("pintu-ip")).toMatchObject({ ok: true });
  });

  it("GET /api/doors/check: pointsHere; domain tidak valid 400", async () => {
    resolved["panel.example.com"] = ["198.51.100.1", "203.0.113.10"];
    resolved["lain.example.com"] = ["198.51.100.1"];
    const { app, cookie } = await login();
    const get = (d: string) =>
      app.request(`/api/doors/check?domain=${encodeURIComponent(d)}`, {
        headers: { ...CF, cookie },
      });
    expect(await (await get("panel.example.com")).json()).toEqual({
      addresses: ["198.51.100.1", "203.0.113.10"],
      pointsHere: true,
    });
    expect(await (await get("lain.example.com")).json()).toEqual({
      addresses: ["198.51.100.1"],
      pointsHere: false,
    });
    expect(await (await get("belum.example.com")).json()).toEqual({
      addresses: [],
      pointsHere: false,
    });
    expect((await get("Bukan Domain")).status).toBe(400);
  });

  it("galat agent pada aksi pintu: 424 dengan pesan agent, audit ok=false", async () => {
    doors = { ...doors, access: null };
    const { app, cookie } = await login();
    agentFailures["panel-domain"] = "Caddy menolak konfigurasi";
    const res = await app.request(
      "/api/doors/domain",
      json({ domain: "x.example.com", confirmSsh: true }, { cookie }),
    );
    expect(res.status).toBe(424);
    expect(await res.json()).toEqual({ error: "Caddy menolak konfigurasi" });
    expect(auditOf("pintu-domain")).toMatchObject({
      ok: false,
      detail: "Caddy menolak konfigurasi",
    });
    agentFailures["panel-access"] = "gagal";
    await app.request(
      "/api/doors/access",
      json(
        { teamDomain: "tim", aud: "aud-baru" },
        { cookie, "cf-access-jwt-assertion": "token-baru" },
      ),
    );
    expect(auditOf("pintu-access")).toMatchObject({ ok: false });
    agentFailures["panel-ip"] = "gagal";
    await app.request("/api/doors/ip", json({ open: false }, { cookie }));
    expect(auditOf("pintu-ip")).toMatchObject({ ok: false });
  });
});
