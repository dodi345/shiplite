import { beforeEach, describe, expect, it } from "vitest";
import type { Agent } from "../src/agent.js";
import { hashPassword, verifyPassword } from "../src/auth/password.js";
import {
  generateSetupCode,
  normalizeSetupCode,
  SETUP_CODE_ALPHABET,
} from "../src/auth/setup-code.js";
import { codeAt, generateSecret } from "../src/auth/totp.js";
import { setupCodeCommand } from "../src/cli/setup-code.js";
import type { Config } from "../src/config.js";
import { CLOSED_DOORS, type Doors } from "../src/doors.js";
import { createApp } from "../src/http/app.js";
import { createUploads } from "../src/http/uploads.js";
import { createMonitorStore } from "../src/monitor/store.js";
import { openStore, type Store } from "../src/store.js";
import { createTunnelReader } from "../src/tunnel.js";

const ORIGIN = "https://203.0.113.10";
const IP_A = "198.51.100.1";
const IP_B = "198.51.100.2";
const PASSWORD = "kata-sandi-panjang-123";
const MINUTE = 60_000;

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
const TUNNEL_HOST = "abc.trycloudflare.com";

let store: Store;
let now: number;
let doors: Doors;
let app: ReturnType<typeof makeApp>;

function makeApp() {
  const agent: Agent = { call: async <T>() => ({}) as T };
  return createApp({
    config,
    store,
    uploads: createUploads({ dir: "/tmp/tidak-dipakai", now: () => now }),
    agent,
    doors: () => doors,
    tunnel: createTunnelReader({
      metricsUrl: () => doors.tunnelMetrics,
      fetch: (async () => Response.json({ hostname: TUNNEL_HOST })) as typeof fetch,
      now: () => now,
    }),
    accessVerifier: () => async () => ({ email: "x@example.test" }),
    resolve4: async () => [],
    readStats: () => {
      throw new Error("tidak dipakai");
    },
    checkHealth: async () => ({ status: 200, ms: 1 }),
    metrics: createMonitorStore(store.db),
    alerts: {
      telegram: "off",
      discord: "off",
      heartbeat: false,
      sendTest: async () => {},
      lastTickAt: () => null,
    },
    startedAt: "2026-12-22T00:00:00.000Z",
    now: () => now,
    webRoot: null,
    log: () => {},
  });
}

beforeEach(() => {
  now = 1_795_600_000_000;
  doors = { ...CLOSED_DOORS, ip: "203.0.113.10", ipOpen: true };
  store = openStore(":memory:", () => new Date(now));
  app = makeApp();
});

function post(path: string, body: unknown, ip = IP_A) {
  return app.request(path, {
    method: "POST",
    headers: {
      "x-real-ip": ip,
      "x-shiplite-entry": "ip",
      origin: ORIGIN,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

const totp = (secret: string) => codeAt(secret, Math.floor(now / 30_000));

type Check = { purpose: string; username: string | null; secret: string; otpauthUri: string };
async function check(code: string, ip = IP_A) {
  const res = await post("/api/setup/check", { code }, ip);
  expect(res.status).toBe(200);
  return (await res.json()) as Check;
}

async function finish(code: string, body: Record<string, unknown> = {}, ip = IP_A) {
  const info = await check(code, ip);
  return post(
    "/api/setup/finish",
    { code, username: "owner", password: PASSWORD, totp: totp(info.secret), ...body },
    ip,
  );
}

const audits = (action: string) => store.listAudit(50).filter((e) => e.action === action);

describe("perangkat tepercaya", () => {
  it("token acak, database hanya menyimpan hash; maksimal 20 per user (yang paling lama dibuang); kedaluwarsa 180 hari tanpa dipakai", async () => {
    store.upsertUser("owner", await hashPassword(PASSWORD), generateSecret());
    const user = store.findUser("owner");
    if (!user) throw new Error("user tidak ada");
    const tokens: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      tokens.push(store.createTrustedDevice(user.id));
      now += 1000;
    }
    expect(new Set(tokens).size).toBe(25);
    const rows = store.db.prepare("SELECT token_hash FROM trusted_devices").all() as {
      token_hash: string;
    }[];
    expect(rows).toHaveLength(20);
    expect(JSON.stringify(rows)).not.toContain(tokens[24]);
    for (const token of tokens.slice(0, 5)) expect(store.findTrustedDevice(token)).toBeNull();
    const last = store.findTrustedDevice(tokens[24] ?? "");
    expect(last).toMatchObject({ userId: user.id, username: "owner" });

    now += 179 * 24 * 3600 * 1000;
    store.touchTrustedDevice(last?.id ?? 0);
    now += 2 * 24 * 3600 * 1000;
    expect(store.findTrustedDevice(tokens[24] ?? "")).not.toBeNull();
    expect(store.findTrustedDevice(tokens[23] ?? "")).toBeNull();
    expect(store.findTrustedDevice("")).toBeNull();
  });
});

describe("kode setup", () => {
  it("generateSetupCode: format XXXX-XXXX dari alfabet; normalize menerima huruf kecil, spasi, tanpa strip; menolak 0, O, 1, I", () => {
    for (let i = 0; i < 50; i++) {
      const code = generateSetupCode();
      expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      for (const letter of code.replace("-", "")) expect(SETUP_CODE_ALPHABET).toContain(letter);
    }
    expect(normalizeSetupCode("7kqm-2xpa")).toBe("7KQM2XPA");
    expect(normalizeSetupCode(" 7KQM 2XPA ")).toBe("7KQM2XPA");
    expect(normalizeSetupCode("7KQM2XPA")).toBe("7KQM2XPA");
    for (const bad of ["0KQM-2XPA", "OKQM-2XPA", "1KQM-2XPA", "IKQM-2XPA", "7KQM-2XP", ""])
      expect(normalizeSetupCode(bad)).toBeNull();
  });

  it("kode disimpan hanya sebagai hash dan kode lama dengan tujuan yang sama diganti", () => {
    const first = store.createSetupCode("first", null);
    const dump = JSON.stringify(store.db.prepare("SELECT * FROM setup_codes").all());
    expect(dump).not.toContain(first.code.replace("-", ""));
    const second = store.createSetupCode("first", null);
    expect(store.findSetupCode(first.code)).toBeNull();
    expect(store.findSetupCode(second.code)?.purpose).toBe("first");
  });
});

describe("endpoint setup", () => {
  it("status firstAdmin: true tanpa user, false setelah setup", async () => {
    const get = async () =>
      (await app.request("/api/setup/status", { headers: { "x-shiplite-entry": "ip" } })).json();
    expect(await get()).toEqual({ firstAdmin: true });
    const { code } = store.createSetupCode("first", null);
    expect((await finish(code)).status).toBe(200);
    expect(await get()).toEqual({ firstAdmin: false });
  });

  it("alur first: check => finish dengan TOTP benar => cookie sesi, user ada, kode first lain hangus, audit 'setup'", async () => {
    const { code } = store.createSetupCode("first", null);
    const info = await check(code.toLowerCase().replace("-", " "));
    expect(info).toMatchObject({ purpose: "first", username: null });
    expect(info.otpauthUri).toContain(`secret=${info.secret}`);
    expect(info.otpauthUri).toContain("issuer=Shiplite");
    // check kedua memakai ulang secret yang sama
    expect((await check(code)).secret).toBe(info.secret);

    const other = store.createSetupCode("add", "orang");
    const res = await post("/api/setup/finish", {
      code,
      username: "owner",
      password: PASSWORD,
      totp: totp(info.secret),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ username: "owner", cfEmail: null });
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/panel_session=/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(cookie).toMatch(/Max-Age=43200/);

    const user = store.findUser("owner");
    expect(user?.totpSecret).toBe(info.secret);
    expect(await verifyPassword(PASSWORD, user?.passwordHash ?? "")).toBe(true);
    expect(store.findSetupCode(code)).toBeNull();
    expect(store.findSetupCode(other.code)).not.toBeNull(); // hanya kode first yang hangus
    const token = /panel_session=([^;]+)/.exec(cookie)?.[1] ?? "";
    expect(store.findSession(token)?.username).toBe("owner");
    // Browser yang menyelesaikan setup menjadi perangkat tepercaya.
    const device = /shiplite_device=([^;]+)/.exec(cookie)?.[1] ?? "";
    expect(store.findTrustedDevice(device)?.username).toBe("owner");
    expect(cookie).toMatch(/Max-Age=15552000/);
    expect(audits("setup")).toMatchObject([
      { username: "owner", target: "owner", ok: true, detail: "first" },
    ]);
  });

  it("5 kode salah dari satu IP => 429; IP lain tetap bisa memakai kode yang benar", async () => {
    const { code } = store.createSetupCode("first", null);
    for (let i = 0; i < 5; i++) {
      const res = await post("/api/setup/check", { code: "AAAA-BBBB" });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Kode penyiapan salah atau sudah kedaluwarsa." });
    }
    const blocked = await post("/api/setup/check", { code });
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({
      error: "Terlalu banyak percobaan kode. Coba lagi nanti.",
    });
    expect((await post("/api/setup/check", { code }, IP_B)).status).toBe(200);
    now += 16 * MINUTE;
    expect((await post("/api/setup/check", { code })).status).toBe(200);
  });

  it("10 kode salah bersamaan dari satu IP: tepat 5 yang dihitung 400, sisanya 429", async () => {
    for (const path of ["/api/setup/check", "/api/setup/finish"]) {
      now += 16 * MINUTE; // jendela limiter baru untuk tiap endpoint
      const body = { code: "AAAA-BBBB", username: "owner", password: PASSWORD, totp: "123456" };
      const statuses = (await Promise.all(Array.from({ length: 10 }, () => post(path, body)))).map(
        (res) => res.status,
      );
      expect(statuses.filter((s) => s === 400)).toHaveLength(5);
      expect(statuses.filter((s) => s === 429)).toHaveLength(5);
    }
  });

  it("limiter kode: satu prefiks IPv6 /64 dihitung satu", async () => {
    for (let i = 1; i <= 5; i += 1)
      expect(
        (await post("/api/setup/check", { code: "AAAA-BBBB" }, `2001:db8:5:6::${i}`)).status,
      ).toBe(400);
    expect(
      (await post("/api/setup/check", { code: "AAAA-BBBB" }, "2001:db8:5:6::abc")).status,
    ).toBe(429);
    expect((await post("/api/setup/check", { code: "AAAA-BBBB" }, "2001:db8:5:7::1")).status).toBe(
      400,
    );
  });

  it("kode lewat 60 menit ditolak", async () => {
    const { code } = store.createSetupCode("first", null);
    now += 61 * MINUTE;
    const res = await post("/api/setup/check", { code });
    expect(res.status).toBe(400);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM setup_codes").get()).toEqual({ n: 0 });
  });

  it("dua browser memakai kode first yang sama: finish kedua ditolak, hanya satu admin", async () => {
    const { code } = store.createSetupCode("first", null);
    const a = await check(code, IP_A);
    const b = await check(code, IP_B);
    expect(b.secret).toBe(a.secret);
    const [r1, r2] = await Promise.all([
      post("/api/setup/finish", {
        code,
        username: "satu",
        password: PASSWORD,
        totp: totp(a.secret),
      }),
      post(
        "/api/setup/finish",
        { code, username: "dua", password: PASSWORD, totp: totp(a.secret) },
        IP_B,
      ),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 400]);
    expect(store.countUsers()).toBe(1);
  });

  it("kode first ditolak setelah admin ada walaupun masih tersimpan", async () => {
    const { code } = store.createSetupCode("first", null);
    store.upsertUser("admin", await hashPassword(PASSWORD), generateSecret());
    for (const path of ["/api/setup/check", "/api/setup/finish"]) {
      const res = await post(path, {
        code,
        username: "owner",
        password: PASSWORD,
        totp: "123456",
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Kode penyiapan salah atau sudah kedaluwarsa." });
    }
    expect(store.countUsers()).toBe(1);
  });

  it("reset: password dan 2FA lama tidak berlaku, sesi lama terhapus; add: username dari kode, body diabaikan", async () => {
    const oldSecret = generateSecret();
    store.upsertUser("admin", await hashPassword("password-lama-123456"), oldSecret);
    const oldUser = store.findUser("admin");
    const session = store.createSession(oldUser?.id ?? 0, 12);

    const reset = store.createSetupCode("reset", "admin");
    const res = await finish(reset.code, { username: "bukan-admin" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ username: "admin" });
    const user = store.findUser("admin");
    expect(user?.totpSecret).not.toBe(oldSecret);
    expect(await verifyPassword("password-lama-123456", user?.passwordHash ?? "")).toBe(false);
    expect(await verifyPassword(PASSWORD, user?.passwordHash ?? "")).toBe(true);
    expect(store.findSession(session.token)).toBeNull();
    expect(store.findUser("bukan-admin")).toBeNull();
    expect(audits("setup")[0]).toMatchObject({ target: "admin", detail: "reset" });

    const add = store.createSetupCode("add", "tamu");
    const added = await finish(add.code, { username: "lain" });
    expect(added.status).toBe(200);
    expect(await added.json()).toMatchObject({ username: "tamu" });
    expect(store.findUser("lain")).toBeNull();
    expect(store.findUser("tamu")).not.toBeNull();
  });

  it("add untuk user yang sudah ada: 409", async () => {
    const add = store.createSetupCode("add", "tamu");
    store.upsertUser("tamu", await hashPassword(PASSWORD), generateSecret());
    const res = await finish(add.code);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Pengguna sudah ada." });
  });

  it("finish tanpa check: 400; password pendek: 400; username jelek untuk first: 400", async () => {
    const { code } = store.createSetupCode("first", null);
    const skip = await post("/api/setup/finish", {
      code,
      username: "owner",
      password: PASSWORD,
      totp: "123456",
    });
    expect(skip.status).toBe(400);
    expect(await skip.json()).toEqual({ error: "Mulai dari langkah kode penyiapan." });

    const short = await finish(code, { password: "pendek" });
    expect(short.status).toBe(400);
    expect(await short.json()).toEqual({ error: "Kata sandi minimal 12 karakter." });
    expect((await finish(code, { username: "a b" })).status).toBe(400);
    expect(store.countUsers()).toBe(0);
  });

  it("TOTP salah: 400, kode tetap bisa dipakai, tidak dihitung ke limiter", async () => {
    const { code } = store.createSetupCode("first", null);
    const info = await check(code);
    for (let i = 0; i < 6; i++) {
      const res = await post("/api/setup/finish", {
        code,
        username: "owner",
        password: PASSWORD,
        totp: "000000",
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Kode 2FA salah. Periksa jam di ponsel Anda." });
    }
    const ok = await post("/api/setup/finish", {
      code,
      username: "owner",
      password: PASSWORD,
      totp: totp(info.secret),
    });
    expect(ok.status).toBe(200);
  });

  it("setup admin pertama lewat terowongan SSH (semua pintu tertutup) dan lewat pintu tunnel", async () => {
    const cases: [Doors, Record<string, string>, boolean][] = [
      [CLOSED_DOORS, { origin: "http://localhost:4600" }, false],
      [
        { ...CLOSED_DOORS, tunnel: true },
        { "x-shiplite-entry": "tunnel", host: TUNNEL_HOST, origin: `https://${TUNNEL_HOST}` },
        true,
      ],
    ];
    for (const [state, headers, secure] of cases) {
      store = openStore(":memory:", () => new Date(now));
      app = makeApp();
      doors = state;
      const status = await app.request("/api/setup/status", { headers });
      expect(await status.json()).toEqual({ firstAdmin: true });
      const send = (path: string, body: unknown) =>
        app.request(path, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        });
      const { code } = store.createSetupCode("first", null);
      const checked = await send("/api/setup/check", { code });
      expect(checked.status).toBe(200);
      const { secret } = (await checked.json()) as Check;
      const done = await send("/api/setup/finish", {
        code,
        username: "owner",
        password: PASSWORD,
        totp: totp(secret),
      });
      expect(done.status).toBe(200);
      const cookies = done.headers.getSetCookie();
      expect(cookies.map((cookie) => cookie.split("=")[0])).toEqual([
        "panel_session",
        "shiplite_device",
      ]);
      for (const cookie of cookies) expect(/;\s*Secure/i.test(cookie)).toBe(secure);
    }
  });

  it("lewat terowongan SSH X-Real-IP diabaikan: 5 kode salah dengan alamat berbeda, yang keenam 429", async () => {
    doors = CLOSED_DOORS;
    const statuses: number[] = [];
    for (let i = 1; i <= 6; i += 1) {
      const res = await app.request("/api/setup/check", {
        method: "POST",
        headers: {
          "x-real-ip": `198.51.100.${i}`,
          origin: "http://localhost:4600",
          "content-type": "application/json",
        },
        body: JSON.stringify({ code: "AAAA-BBBB" }),
      });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
  });

  it("endpoint setup menolak origin asing", async () => {
    const res = await app.request("/api/setup/check", {
      method: "POST",
      headers: {
        "x-real-ip": IP_A,
        "x-shiplite-entry": "ip",
        origin: "https://evil.example.test",
        "content-type": "application/json",
      },
      body: JSON.stringify({ code: "AAAA-BBBB" }),
    });
    expect(res.status).toBe(403);
  });
});

describe("setupCodeCommand", () => {
  const run = (...argv: string[]) => setupCodeCommand(argv, store);

  it("first saat admin ada exit 1; add user yang ada exit 1; reset user tidak ada exit 1; JSON satu baris saat sukses", async () => {
    const first = run("first");
    expect(first.status).toBe(0);
    expect(first.stdout).not.toContain("\n");
    const parsed = JSON.parse(first.stdout);
    expect(parsed.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(parsed.username).toBeNull();
    expect(store.findSetupCode(parsed.code)?.purpose).toBe("first");

    store.upsertUser("admin", await hashPassword(PASSWORD), generateSecret());
    expect(run("first")).toMatchObject({
      status: 1,
      stderr: "sudah ada admin; tambah user: sudo shiplite panel-user add <nama>",
    });
    expect(run("add", "admin")).toMatchObject({
      status: 1,
      stderr: "user admin sudah ada; atur ulang: sudo shiplite panel-user reset admin",
    });
    expect(run("reset", "ghaib")).toMatchObject({ status: 1, stderr: "user ghaib tidak ada" });
    expect(run("add", "a")).toMatchObject({
      status: 1,
      stderr: "nama user: huruf, angka, titik, garis bawah, atau strip, 3–32 karakter",
    });

    const add = run("add", "tamu");
    expect(add.status).toBe(0);
    expect(JSON.parse(add.stdout)).toMatchObject({ username: "tamu" });
    expect(JSON.parse(run("reset", "admin").stdout)).toMatchObject({ username: "admin" });
  });

  it("argumen salah: exit 2", () => {
    for (const argv of [[], ["x"], ["add"], ["reset"], ["first", "x"], ["add", "a", "b"]])
      expect(run(...argv).status).toBe(2);
  });
});
