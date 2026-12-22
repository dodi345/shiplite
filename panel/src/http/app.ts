import { type Context, Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import {
  type Agent,
  type AgentApp as AgentAppFull,
  AgentError,
  isServiceType,
  panelDoorsSchema,
} from "../agent.js";
import { AccessError, type AccessVerifier } from "../auth/cf-access.js";
import { hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from "../auth/password.js";
import { USERNAME_RE } from "../auth/setup-code.js";
import { generateSecret, otpauthUri, verifyTotp } from "../auth/totp.js";
import type { Config } from "../config.js";
import { inTransaction } from "../db.js";
import {
  type Access,
  allowedOrigins,
  type Doors,
  type Entry,
  entryOf,
  isValidDomain,
  normalizeTeamDomain,
} from "../doors.js";
import type { Alert, MonitorStore } from "../monitor/store.js";
import type { HealthResult } from "../probe.js";
import { type Store, TRUSTED_DEVICE_DAYS } from "../store.js";
import type { SystemReader } from "../system.js";
import type { TunnelReader } from "../tunnel.js";
import { createUserDelay, createWindowLimiter, limiterKey } from "./limits.js";
import { serveStatic } from "./static.js";

export const SESSION_COOKIE = "panel_session";
/** Cookie perangkat tepercaya: browser yang pernah berhasil login tidak ikut kena jeda per username bersama. */
export const DEVICE_COOKIE = "shiplite_device";
const APP_NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LOGIN_LIMIT = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const SETUP_LIMIT = 5;
const SETUP_WINDOW_MS = 15 * 60 * 1000;
/** Body request API terbesar (body sah terbesar ~8 KB; Caddy juga membatasi 64 KB). */
const MAX_BODY_BYTES = 64 * 1024;
const MINUTE = 60_000;
const DAY = 86_400_000;
/** Rentang grafik: panjang dan ukuran ember (titik per grafik: 60, 288, 336). */
const RANGES = {
  "1h": { span: 60 * MINUTE, step: MINUTE },
  "24h": { span: DAY, step: 5 * MINUTE },
  "7d": { span: 7 * DAY, step: 30 * MINUTE },
} as const;
type RangeKey = keyof typeof RANGES;

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export type PanelDeps = {
  config: Config;
  store: Store;
  agent: Agent;
  /** Status pintu masuk, dibaca ulang saat doors.json berubah. */
  doors: () => Doors;
  /** Alamat quick tunnel saat ini, dibaca dari cloudflared. */
  tunnel: TunnelReader;
  /** Verifier token Access untuk satu pengaturan Access (di-cache pemanggil). */
  accessVerifier: (access: Access) => AccessVerifier;
  /** Cek DNS A untuk domain panel (index.ts: dns.promises.resolve4). */
  resolve4: (domain: string) => Promise<string[]>;
  readStats: SystemReader;
  checkHealth: (port: number, path: string) => Promise<HealthResult>;
  /** Metrik, sertifikat, dan peringatan yang dicatat monitor (src/monitor). */
  metrics: MonitorStore;
  alerts: {
    /** off = tanpa token; no-chat = token ada, TELEGRAM_CHAT_ID belum; on = mengirim. */
    telegram: "off" | "no-chat" | "on";
    discord: "off" | "on";
    heartbeat: boolean;
    sendTest: (username: string, channel: "telegram" | "discord") => Promise<void>;
    lastTickAt: () => number | null;
  };
  now: () => number;
  webRoot: string | null;
  log?: (message: string) => void;
};

type Env = {
  Variables: {
    ip: string;
    cfEmail: string | null;
    username: string;
    entry: Entry;
    doors: Doors;
  };
};

const IP_CLOSED = "Pintu IP tertutup. Buka dari terminal server: sudo shiplite panel-ip on";
const IP_WARNING =
  "Pintu IP terbuka sementara Cloudflare Access aktif. Tutup dengan: sudo shiplite panel-ip off";
const TUNNEL_WARNING =
  "Pintu tunnel terbuka sementara Cloudflare Access aktif. Tutup dengan: sudo shiplite panel-tunnel off";

const TELEGRAM_NOTICE =
  "Alamat panel bisa berganti. Isi Telegram supaya alamat baru sampai ke HP kamu.";

/** Access aktif tapi ada pintu lain yang melewatinya; null = tidak ada. */
function doorWarning(doors: Doors): string | null {
  if (doors.access === null) return null;
  const warnings: string[] = [];
  if (doors.ipOpen) warnings.push(IP_WARNING);
  if (doors.tunnel) warnings.push(TUNNEL_WARNING);
  return warnings.length === 0 ? null : warnings.join(" ");
}

/** Ringkasan perubahan pintu untuk audit, mis. "ip: tertutup → terbuka". */
function describeDoorChange(before: Doors, after: Doors): string {
  const parts: string[] = [];
  const state = (open: boolean) => (open ? "terbuka" : "tertutup");
  if (before.ipOpen !== after.ipOpen)
    parts.push(`ip: ${state(before.ipOpen)} → ${state(after.ipOpen)}`);
  if (before.ip !== after.ip) parts.push(`alamat ip: ${before.ip ?? "-"} → ${after.ip ?? "-"}`);
  if (before.tunnel !== after.tunnel)
    parts.push(`tunnel: ${state(before.tunnel)} → ${state(after.tunnel)}`);
  if (before.domain !== after.domain)
    parts.push(`domain: ${before.domain ?? "-"} → ${after.domain ?? "-"}`);
  if (JSON.stringify(before.access) !== JSON.stringify(after.access))
    parts.push(`access: ${before.access ? "aktif" : "mati"} → ${after.access ? "aktif" : "mati"}`);
  return parts.join("; ");
}

type TrustedDevice = { id: number; token: string };

/** App yang dikembalikan agent (engine/lib/agent.js appSummary). */
type AgentApp = {
  name: string;
  type: AgentAppFull["type"];
  port: number | null;
  health: string | null;
};

// Hash palsu: verifikasi password tetap memakan waktu yang sama walau username tidak ada.
const DUMMY_HASH = await hashPassword("password-palsu-untuk-waktu-yang-sama");

const loginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/),
});
const setupCheckSchema = z.object({ code: z.string().max(64) });
const setupFinishSchema = z.object({
  code: z.string().max(64),
  username: z.string().max(64).default(""),
  password: z.string().max(256),
  totp: z.string().trim().max(16),
});
const envValueSchema = z.object({
  value: z
    .string()
    .max(8192)
    .refine((v) => !/[\r\n\0]/.test(v), "satu baris"),
});
const doorDomainSchema = z.object({
  domain: z.string().trim().refine(isValidDomain, "domain tidak valid").nullable(),
});
const doorAccessSchema = z.object({
  teamDomain: z.string().trim().min(1).max(256),
  aud: z.string().trim().min(1).max(256),
});
/** Buka/tutup pintu IP atau tunnel. */
const doorOpenSchema = z.object({ open: z.boolean() });
const rollbackSchema = z.object({ confirm: z.string() });
const testSchema = z.object({ channel: z.enum(["telegram", "discord"]).default("telegram") });

export function createApp(deps: PanelDeps): Hono<Env> {
  const app = new Hono<Env>();
  const log = deps.log ?? ((message: string) => console.log(`[panel] ${message}`));
  const ipLimiter = createWindowLimiter({
    limit: LOGIN_LIMIT,
    windowMs: LOGIN_WINDOW_MS,
    now: deps.now,
  });
  const setupLimiter = createWindowLimiter({
    limit: SETUP_LIMIT,
    windowMs: SETUP_WINDOW_MS,
    now: deps.now,
  });
  const userDelay = createUserDelay({ now: deps.now });
  let lastDoors: string | null = null;
  let lastDoorsValue: Doors | null = null;

  const audit = (
    c: Context<Env>,
    action: string,
    target: string | null,
    ok: boolean,
    detail: string | null = null,
    username: string | null = c.get("username") ?? null,
  ) =>
    deps.store.audit({
      username,
      cfEmail: c.get("cfEmail") ?? null,
      ip: c.get("ip") ?? null,
      action,
      target,
      ok,
      detail,
    });

  const setSessionCookie = (c: Context<Env>, token: string) =>
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      secure: c.get("entry") !== "local",
      sameSite: "Strict",
      path: "/",
      maxAge: deps.config.sessionHours * 3600,
    });

  /**
   * Tandai browser ini sebagai perangkat tepercaya user (setelah login atau setup berhasil). Perangkat yang sudah
   * tepercaya dipakai lagi (cookie diperpanjang), selain itu dibuat yang baru.
   */
  const trustDevice = (c: Context<Env>, userId: number, device: TrustedDevice | null) => {
    let token: string;
    if (device === null) {
      token = deps.store.createTrustedDevice(userId);
    } else {
      deps.store.touchTrustedDevice(device.id);
      token = device.token;
    }
    setCookie(c, DEVICE_COOKIE, token, {
      httpOnly: true,
      secure: c.get("entry") !== "local",
      sameSite: "Strict",
      path: "/",
      maxAge: TRUSTED_DEVICE_DAYS * 86_400,
    });
  };

  /**
   * Kunci jeda per username. Penyerang dari internet bisa membuat jeda bersama (`user:`) terus penuh, jadi
   * perangkat tepercaya user itu dihitung per perangkat (`device:`) dan terowongan SSH (pintu lokal) dihitung
   * terpisah (`local:`): pemilik selalu punya jalan masuk. Password + 2FA tetap wajib.
   */
  const loginDelay = (
    c: Context<Env>,
    username: string,
    user: { id: number } | null,
  ): { key: string; device: TrustedDevice | null } => {
    const token = getCookie(c, DEVICE_COOKIE) ?? "";
    const found = user && token !== "" ? deps.store.findTrustedDevice(token) : null;
    if (found && user && found.userId === user.id)
      return { key: `device:${found.id}`, device: { id: found.id, token } };
    const name = username.toLowerCase();
    return { key: c.get("entry") === "local" ? `local:${name}` : `user:${name}`, device: null };
  };

  // Header keamanan untuk semua respons.
  app.use("*", async (c, next) => {
    await next();
    c.header("Content-Security-Policy", CSP);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cross-Origin-Opener-Policy", "same-origin");
    if (c.req.path.startsWith("/api/")) c.header("Cache-Control", "no-store");
  });

  // Kenali pintu asal request. Pintu yang tidak dikenal ditolak sebelum apa pun diproses.
  app.use("*", async (c, next) => {
    const entry = entryOf(c.req.header("x-shiplite-entry"));
    if (entry === null) return c.text("Pintu tidak dikenal.", 403);
    c.set("entry", entry);
    // IP pengunjung dari Caddy (engine selalu menimpa X-Real-IP). Pintu lokal tidak lewat Caddy, jadi header
    // kirimannya diabaikan: semua request lokal berbagi satu kunci limiter.
    c.set("ip", entry === "local" ? "local" : (c.req.header("x-real-ip") ?? "unknown"));
    const doors = deps.doors();
    c.set("doors", doors);
    const snapshot = JSON.stringify(doors);
    if (lastDoorsValue !== null && snapshot !== lastDoors)
      audit(c, "pintu", null, true, describeDoorChange(lastDoorsValue, doors), null);
    lastDoors = snapshot;
    lastDoorsValue = doors;
    return next();
  });

  // Health check platform (dari 127.0.0.1): tanpa login.
  app.get("/api/health", (c) => c.json({ ok: true }));

  // Lapis 1: gerbang pintu. Domain wajib token Access (kalau Access dipasang); IP dan tunnel wajib pintunya
  // terbuka dan tidak dicek Access. Lokal (terowongan SSH) selalu diterima, supaya jalan darurat tidak perlu
  // membuka pintu ke internet; password + 2FA dan batas percobaan tetap berlaku.
  app.use("*", async (c, next) => {
    const doors = c.get("doors");
    const entry = c.get("entry");
    c.set("cfEmail", null);
    if (entry === "domain") {
      if (doors.domain === null) return c.text("Pintu domain tidak aktif.", 403);
      if (doors.access !== null) {
        try {
          const { email } = await deps.accessVerifier(doors.access)(
            c.req.header("cf-access-jwt-assertion"),
          );
          c.set("cfEmail", email);
        } catch (error) {
          if (error instanceof AccessError)
            return c.text("Akses ditolak (Cloudflare Access).", 403);
          throw error;
        }
      }
    } else if (entry === "ip" && !doors.ipOpen) {
      return c.text(IP_CLOSED, 403);
    } else if (entry === "tunnel" && !doors.tunnel) {
      return c.text("Pintu tunnel tertutup.", 403);
    }
    return next();
  });

  // Request yang mengubah data: Origin harus salah satu origin pintu ini dan body JSON.
  const sameOrigin: MiddlewareHandler<Env> = async (c, next) => {
    if (c.req.method === "GET" || c.req.method === "HEAD") return next();
    const entry = c.get("entry");
    const allowed = allowedOrigins(
      c.get("doors"),
      entry,
      deps.config.port,
      deps.config.devOrigin,
      entry === "tunnel" ? await deps.tunnel.hostFor(c.req.header("host")) : null,
    );
    const origin = c.req.header("origin");
    if (origin === undefined || !allowed.includes(origin))
      return c.json({ error: "Origin tidak diizinkan" }, 403);
    if (!(c.req.header("content-type") ?? "").startsWith("application/json")) {
      return c.json({ error: "Body harus JSON" }, 415);
    }
    return next();
  };
  // Body raksasa ditolak sebelum dibaca seluruhnya dan sebelum limiter login/kode dihitung.
  app.use(
    "/api/*",
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => c.json({ error: "Permintaan terlalu besar." }, 413),
    }),
  );
  app.use("/api/*", sameOrigin);

  // Setup lewat kode sekali pakai (admin pertama, tambah user, atur ulang user). Publik, tapi
  // dibatasi limiter kode sendiri dan hanya berlaku selama ada kode yang dibuat CLI di server.
  const BAD_CODE = "Kode setup salah atau sudah kedaluwarsa.";
  /** Kode yang valid dan masih berlaku; `first` hanya selama belum ada admin. */
  const usableSetupCode = (input: string) => {
    const found = deps.store.findSetupCode(input);
    return found && (found.purpose !== "first" || deps.store.countUsers() === 0) ? found : null;
  };

  app.get("/api/setup/status", (c) => c.json({ firstAdmin: deps.store.countUsers() === 0 }));

  app.post("/api/setup/check", async (c) => {
    const ip = limiterKey(c.get("ip"));
    // Baca body dulu: dari cek `blocked` sampai `fail` tidak boleh ada await, kalau tidak
    // request bersamaan lolos semua sebelum kegagalan pertama tercatat.
    const parsed = setupCheckSchema.safeParse(await c.req.json().catch(() => null));
    if (setupLimiter.blocked(ip))
      return c.json({ error: "Terlalu banyak percobaan kode. Coba lagi nanti." }, 429);
    const found = parsed.success ? usableSetupCode(parsed.data.code) : null;
    if (!found) {
      setupLimiter.fail(ip);
      return c.json({ error: BAD_CODE }, 400);
    }
    let secret = found.pendingSecret;
    if (secret === null) {
      secret = generateSecret();
      deps.store.setPendingSecret(found.id, secret);
    }
    return c.json({
      purpose: found.purpose,
      username: found.username,
      secret,
      otpauthUri: otpauthUri(secret, found.username ?? "admin"),
    });
  });

  app.post("/api/setup/finish", async (c) => {
    const ip = limiterKey(c.get("ip"));
    // Baca body dulu: dari cek `blocked` sampai `fail` tidak boleh ada await, kalau tidak
    // request bersamaan lolos semua sebelum kegagalan pertama tercatat.
    const parsed = setupFinishSchema.safeParse(await c.req.json().catch(() => null));
    if (setupLimiter.blocked(ip))
      return c.json({ error: "Terlalu banyak percobaan kode. Coba lagi nanti." }, 429);
    const found = parsed.success ? usableSetupCode(parsed.data.code) : null;
    if (!parsed.success || !found) {
      setupLimiter.fail(ip);
      return c.json({ error: BAD_CODE }, 400);
    }
    const body = parsed.data;
    const secret = found.pendingSecret;
    if (secret === null) return c.json({ error: "Mulai dari langkah kode setup." }, 400);
    const username = found.purpose === "first" ? body.username : (found.username ?? "");
    if (!USERNAME_RE.test(username))
      return c.json(
        { error: "Nama user: huruf, angka, titik, garis bawah, atau strip, 3–32 karakter." },
        400,
      );
    if (found.purpose === "add" && deps.store.findUser(username))
      return c.json({ error: "User sudah ada." }, 409);
    if (found.purpose === "reset" && !deps.store.findUser(username))
      return c.json({ error: "User tidak ada." }, 400);
    if (body.password.length < MIN_PASSWORD_LENGTH)
      return c.json({ error: `Password minimal ${MIN_PASSWORD_LENGTH} karakter.` }, 400);
    // Salah 2FA tidak dihitung ke limiter dan tidak menghanguskan kode.
    const step = verifyTotp(secret, body.totp, deps.now(), null);
    if (step === null) return c.json({ error: "Kode 2FA salah. Cek jam di HP." }, 400);

    const passwordHash = await hashPassword(body.password);
    // Satu transaksi: kode dan syarat `first` diperiksa ulang, supaya dua browser dengan kode yang
    // sama tidak bisa sama-sama membuat admin.
    const done = inTransaction(deps.store.db, () => {
      if (!usableSetupCode(body.code)) return null;
      deps.store.upsertUser(username, passwordHash, secret);
      const user = deps.store.findUser(username);
      if (!user || !deps.store.consumeTotpStep(user.id, step)) throw new Error("setup gagal");
      if (found.purpose === "first") deps.store.deleteSetupCodes("first");
      else deps.store.deleteSetupCode(found.id);
      return {
        userId: user.id,
        session: deps.store.createSession(user.id, deps.config.sessionHours),
      };
    });
    if (!done) {
      setupLimiter.fail(ip);
      return c.json({ error: BAD_CODE }, 400);
    }
    setSessionCookie(c, done.session.token);
    trustDevice(c, done.userId, null);
    audit(c, "setup", username, true, found.purpose, username);
    return c.json({ username, cfEmail: c.get("cfEmail") });
  });

  // Lapis 2: login panel (password + 2FA).
  app.post("/api/login", async (c) => {
    const ip = limiterKey(c.get("ip"));
    const parsed = loginSchema.safeParse(await c.req.json().catch(() => null));
    // Dari cek limiter sampai kegagalan tercatat tidak boleh ada await: kegagalan dicatat di depan (sebelum
    // password diperiksa) dan dihapus kalau login berhasil, jadi request bersamaan tidak lolos semua.
    if (ipLimiter.blocked(ip)) {
      return c.json({ error: "Terlalu banyak percobaan. Coba lagi nanti." }, 429);
    }
    const user = parsed.success ? deps.store.findUser(parsed.data.username) : null;
    const delay = parsed.success ? loginDelay(c, parsed.data.username, user) : null;
    const delayKey = delay?.key ?? null;
    if (delayKey !== null) {
      const waitMs = userDelay.waitMs(delayKey);
      if (waitMs > 0)
        return c.json(
          {
            error: `Terlalu banyak percobaan untuk user ini. Coba lagi dalam ${Math.ceil(waitMs / 1000)} detik.`,
          },
          429,
        );
    }
    ipLimiter.fail(ip);
    if (delayKey !== null) userDelay.fail(delayKey);

    const passwordOk = parsed.success
      ? await verifyPassword(parsed.data.password, user?.passwordHash ?? DUMMY_HASH)
      : false;
    const step =
      parsed.success && user && passwordOk
        ? verifyTotp(user.totpSecret, parsed.data.code, deps.now(), user.totpLastStep)
        : null;
    if (
      !parsed.success ||
      !user ||
      !passwordOk ||
      step === null ||
      !deps.store.consumeTotpStep(user.id, step)
    ) {
      audit(c, "login", null, false, null, parsed.success ? parsed.data.username : null);
      return c.json({ error: "Username, password, atau kode 2FA salah." }, 401);
    }
    ipLimiter.reset(ip);
    if (delayKey !== null) userDelay.reset(delayKey);
    const session = deps.store.createSession(user.id, deps.config.sessionHours);
    setSessionCookie(c, session.token);
    trustDevice(c, user.id, delay?.device ?? null);
    audit(c, "login", null, true, null, user.username);
    return c.json({ username: user.username, cfEmail: c.get("cfEmail") });
  });

  app.post("/api/logout", async (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    const session = token ? deps.store.findSession(token) : null;
    if (token) deps.store.deleteSession(token);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    if (session) audit(c, "logout", null, true, null, session.username);
    return c.json({ ok: true });
  });

  // Semua API lain butuh sesi.
  app.use("/api/*", async (c, next) => {
    const token = getCookie(c, SESSION_COOKIE);
    const session = token ? deps.store.findSession(token) : null;
    if (!session) return c.json({ error: "Belum login" }, 401);
    c.set("username", session.username);
    return next();
  });

  app.get("/api/session", (c) =>
    c.json({
      username: c.get("username"),
      cfEmail: c.get("cfEmail"),
      entry: c.get("entry"),
      doorWarning: doorWarning(c.get("doors")),
      // Kanal mana pun yang aktif sudah menerima alamat baru.
      notice:
        c.get("doors").tunnel && deps.alerts.telegram !== "on" && deps.alerts.discord !== "on"
          ? TELEGRAM_NOTICE
          : null,
    }),
  );

  const agentCall = async <T>(c: Context<Env>, request: Parameters<Agent["call"]>[0]) =>
    deps.agent.call<T>({ ...request, actor: c.get("username") });

  const appName = (c: Context<Env>) => {
    const name = c.req.param("name") ?? "";
    return APP_NAME_RE.test(name) ? name : null;
  };

  const withHealth = async (app: AgentApp) => {
    if (!isServiceType(app.type) || app.port === null) return { ...app, healthCheck: null };
    return { ...app, healthCheck: await deps.checkHealth(app.port, app.health ?? "/") };
  };

  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  const alertJson = (alert: Alert) => ({
    ...alert,
    openedAt: iso(alert.openedAt),
    resolvedAt: iso(alert.resolvedAt),
  });

  app.get("/api/overview", async (c) => {
    const apps = await agentCall<AgentApp[]>(c, { op: "list" });
    const now = deps.now();
    const withUptime = await Promise.all(
      apps.map(async (a) => {
        const last = deps.metrics.lastAppSamples(a.name, 1)[0];
        return {
          ...(await withHealth(a)),
          uptime24h: deps.metrics.uptime(a.name, now - DAY),
          // Hasil cek monitor terakhir (situs statis tidak punya health check langsung).
          lastCheck: last
            ? { up: last.up, status: last.status, ms: last.ms, at: iso(last.ts) }
            : null,
        };
      }),
    );
    return c.json({
      server: deps.readStats(),
      cpu: deps.metrics.lastServerSamples(1)[0]?.cpu ?? null,
      apps: withUptime,
      certs: deps.metrics.listCerts().map((cert) => ({
        domain: cert.domain,
        validTo: iso(cert.validTo),
        daysLeft: cert.validTo === null ? null : Math.floor((cert.validTo - now) / DAY),
        issuer: cert.issuer,
        error: cert.error,
        checkedAt: iso(cert.checkedAt),
      })),
      openAlerts: deps.metrics.listOpenAlerts().map(alertJson),
    });
  });

  const rangeOf = (c: Context<Env>) => {
    const key = c.req.query("range") ?? "24h";
    if (!Object.hasOwn(RANGES, key)) return null;
    const { span, step } = RANGES[key as RangeKey];
    const to = deps.now();
    return { range: key, step, from: Math.floor((to - span) / step) * step, to };
  };

  app.get("/api/metrics/server", (c) => {
    const range = rangeOf(c);
    if (!range) return c.json({ error: "range harus 1h, 24h, atau 7d" }, 400);
    return c.json({ ...range, points: deps.metrics.serverSeries(range.from, range.step) });
  });

  app.get("/api/metrics/apps/:name", (c) => {
    const name = appName(c);
    const range = rangeOf(c);
    if (!name) return c.json({ error: "Nama app tidak valid" }, 400);
    if (!range) return c.json({ error: "range harus 1h, 24h, atau 7d" }, 400);
    return c.json({
      ...range,
      points: deps.metrics.appSeries(name, range.from, range.step),
      uptime: deps.metrics.uptime(name, range.from),
    });
  });

  app.get("/api/alerts", (c) => {
    const now = deps.now();
    const okAt = deps.metrics.getValue("heartbeat-ok-at");
    return c.json({
      open: deps.metrics.listOpenAlerts().map(alertJson),
      recent: deps.metrics.listRecentAlerts(100).map(alertJson),
      telegram: deps.alerts.telegram,
      discord: deps.alerts.discord,
      unsent: deps.metrics.countUnsent(now),
      heartbeat: {
        configured: deps.alerts.heartbeat,
        okAt: okAt ? iso(Number(okAt)) : null,
        error: deps.metrics.getValue("heartbeat-error") || null,
      },
      lastTickAt: iso(deps.alerts.lastTickAt()),
    });
  });

  app.post("/api/alerts/test", async (c) => {
    const parsed = testSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Kanal harus telegram atau discord" }, 400);
    const channel = parsed.data.channel;
    if (channel === "telegram" && deps.alerts.telegram !== "on")
      return c.json(
        { error: "Telegram belum diatur (TELEGRAM_BOT_TOKEN dan TELEGRAM_CHAT_ID)" },
        400,
      );
    if (channel === "discord" && deps.alerts.discord !== "on")
      return c.json({ error: "Discord belum diatur (DISCORD_WEBHOOK_URL)" }, 400);
    try {
      await deps.alerts.sendTest(c.get("username"), channel);
      audit(c, `${channel}-test`, null, true);
      return c.json({ ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : "gagal";
      audit(c, `${channel}-test`, null, false, message);
      return c.json({ error: message }, 502);
    }
  });

  app.get("/api/apps/:name", async (c) => {
    const name = appName(c);
    if (!name) return c.json({ error: "Nama app tidak valid" }, 400);
    const status = await agentCall<AgentApp>(c, { op: "status", name });
    return c.json(await withHealth(status));
  });

  app.get("/api/apps/:name/logs", async (c) => {
    const name = appName(c);
    if (!name) return c.json({ error: "Nama app tidak valid" }, 400);
    const lines = Number(c.req.query("lines") ?? 200);
    return c.json(
      await agentCall(c, { op: "logs", name, lines: Number.isInteger(lines) ? lines : 200 }),
    );
  });

  app.get("/api/apps/:name/env", async (c) => {
    const name = appName(c);
    if (!name) return c.json({ error: "Nama app tidak valid" }, 400);
    return c.json(await agentCall(c, { op: "env-keys", name }));
  });

  type RestartResult = { ok: true } | { ok: false; error: string; reverted?: boolean };

  /**
   * Ubah env + restart + health check. Agent engine yang baru me-restart sendiri dan
   * mengembalikan nilai lama kalau restart gagal (hasilnya di `restart`); agent lama tidak
   * mengembalikan `restart`, jadi panel yang me-restart (tanpa pengembalian nilai).
   */
  const changeEnvAndRestart = async (
    c: Context<Env>,
    request: { op: "env-set" | "env-unset"; name: string; key: string; value?: string },
  ): Promise<RestartResult> => {
    const result = await agentCall<{ restart?: RestartResult }>(c, { ...request, restart: true });
    let restart = result?.restart;
    if (restart === undefined) {
      try {
        await agentCall(c, { op: "restart", name: request.name });
        restart = { ok: true };
      } catch (error) {
        if (!(error instanceof AgentError)) throw error;
        restart = { ok: false, error: error.message };
      }
    }
    // Nilai tidak pernah dicatat.
    audit(
      c,
      request.op,
      `${request.name} ${request.key}`,
      restart.ok,
      restart.ok
        ? "restart sehat"
        : restart.reverted
          ? `restart gagal, nilai lama dikembalikan: ${restart.error}`
          : `restart gagal: ${restart.error}`,
    );
    return restart;
  };

  app.put("/api/apps/:name/env/:key", async (c) => {
    const name = appName(c);
    const key = c.req.param("key");
    if (!name || !ENV_KEY_RE.test(key))
      return c.json({ error: "Nama app atau variabel tidak valid" }, 400);
    const parsed = envValueSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.json({ error: "Nilai harus teks satu baris (maks 8192 karakter)" }, 400);
    const restart = await changeEnvAndRestart(c, {
      op: "env-set",
      name,
      key,
      value: parsed.data.value,
    });
    return c.json({ saved: key, restart });
  });

  app.delete("/api/apps/:name/env/:key", async (c) => {
    const name = appName(c);
    const key = c.req.param("key");
    if (!name || !ENV_KEY_RE.test(key))
      return c.json({ error: "Nama app atau variabel tidak valid" }, 400);
    const restart = await changeEnvAndRestart(c, { op: "env-unset", name, key });
    return c.json({ removed: key, restart });
  });

  app.post("/api/apps/:name/restart", async (c) => {
    const name = appName(c);
    if (!name) return c.json({ error: "Nama app tidak valid" }, 400);
    try {
      await agentCall(c, { op: "restart", name });
      audit(c, "restart", name, true);
      return c.json({ ok: true });
    } catch (error) {
      if (error instanceof AgentError) audit(c, "restart", name, false, error.message);
      throw error;
    }
  });

  app.post("/api/apps/:name/rollback", async (c) => {
    const name = appName(c);
    if (!name) return c.json({ error: "Nama app tidak valid" }, 400);
    const parsed = rollbackSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || parsed.data.confirm !== name)
      return c.json({ error: "Ketik nama app untuk konfirmasi" }, 400);
    try {
      await agentCall(c, { op: "rollback", name });
      audit(c, "rollback", name, true);
      return c.json({ ok: true });
    } catch (error) {
      if (error instanceof AgentError) audit(c, "rollback", name, false, error.message);
      throw error;
    }
  });

  // Pintu masuk panel. Perubahan dikerjakan agent (engine); panel hanya meminta.
  app.get("/api/doors", async (c) => {
    const view = panelDoorsSchema.safeParse(await agentCall(c, { op: "panel-doors" }));
    if (!view.success) throw new AgentError("jawaban agent rusak");
    const tunnel = view.data.tunnel ? await deps.tunnel.read() : { host: null, ready: false };
    return c.json({
      ...view.data,
      entry: c.get("entry"),
      tunnelHost: tunnel.host,
      tunnelReady: tunnel.ready,
      telegram: deps.alerts.telegram,
    });
  });

  /** Panggil agent untuk satu aksi pintu, dengan audit ok/gagal. */
  const doorAction = async (
    c: Context<Env>,
    action: string,
    target: string | null,
    detail: string | null,
    request: Parameters<Agent["call"]>[0],
  ) => {
    try {
      await agentCall(c, request);
    } catch (error) {
      if (error instanceof AgentError) audit(c, action, target, false, error.message);
      throw error;
    }
    audit(c, action, target, true, detail);
    return c.json({ ok: true });
  };

  app.post("/api/doors/domain", async (c) => {
    const parsed = doorDomainSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Domain tidak valid" }, 400);
    const { domain } = parsed.data;
    return doorAction(c, "pintu-domain", domain, null, { op: "panel-domain", domain });
  });

  app.post("/api/doors/access", async (c) => {
    if (c.get("entry") !== "domain")
      return c.json({ error: "Nyalakan Access saat membuka panel lewat domainnya." }, 409);
    const parsed = doorAccessSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Team domain dan AUD wajib diisi" }, 400);
    let teamDomain: string;
    try {
      teamDomain = normalizeTeamDomain(parsed.data.teamDomain);
    } catch {
      return c.json({ error: "Team domain Access tidak valid" }, 400);
    }
    const { aud } = parsed.data;
    try {
      await deps.accessVerifier({ teamDomain, aud })(c.req.header("cf-access-jwt-assertion"));
    } catch (error) {
      if (!(error instanceof AccessError)) throw error;
      return c.json(
        {
          error:
            "Request ini belum lewat Cloudflare Access dengan team dan AUD itu. Buat aplikasi Access untuk domain panel, buka panel lewat Access, lalu coba lagi.",
        },
        409,
      );
    }
    return doorAction(c, "pintu-access", teamDomain, "nyala", {
      op: "panel-access",
      teamDomain,
      aud,
    });
  });

  app.delete("/api/doors/access", (c) =>
    doorAction(c, "pintu-access", null, "mati", { op: "panel-access", off: true }),
  );

  app.post("/api/doors/ip", async (c) => {
    const parsed = doorOpenSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "open harus true atau false" }, 400);
    const { open } = parsed.data;
    if (open && c.get("doors").access !== null)
      return c.json(
        {
          error:
            "Access aktif: pintu IP hanya bisa dibuka dari terminal (sudo shiplite panel-ip on).",
        },
        409,
      );
    if (!open && c.get("entry") === "ip")
      return c.json(
        { error: "Tutup pintu IP saat membuka panel lewat pintu lain, supaya tidak terkunci." },
        409,
      );
    return doorAction(c, "pintu-ip", null, open ? "buka" : "tutup", { op: "panel-ip", open });
  });

  app.post("/api/doors/tunnel", async (c) => {
    const parsed = doorOpenSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "open harus true atau false" }, 400);
    const { open } = parsed.data;
    if (open && c.get("doors").access !== null)
      return c.json(
        {
          error:
            "Access aktif: pintu tunnel hanya bisa dibuka dari terminal (sudo shiplite panel-tunnel on).",
        },
        409,
      );
    if (!open && c.get("entry") === "tunnel")
      return c.json(
        { error: "Tutup pintu tunnel saat membuka panel lewat pintu lain, supaya tidak terkunci." },
        409,
      );
    return doorAction(c, "pintu-tunnel", null, open ? "buka" : "tutup", {
      op: "panel-tunnel",
      open,
    });
  });

  app.get("/api/doors/check", async (c) => {
    const domain = c.req.query("domain") ?? "";
    if (!isValidDomain(domain)) return c.json({ error: "Domain tidak valid" }, 400);
    const addresses = await deps.resolve4(domain).catch(() => [] as string[]);
    const ip = c.get("doors").ip;
    return c.json({ addresses, pointsHere: ip !== null && addresses.includes(ip) });
  });

  app.get("/api/audit", (c) =>
    c.json(deps.store.listAudit(Number(c.req.query("limit") ?? 200) || 200)),
  );

  app.all("/api/*", (c) => c.json({ error: "Tidak ditemukan" }, 404));

  // SPA (sudah lewat gerbang pintu; data tetap butuh login).
  app.get("*", async (c) => {
    if (!deps.webRoot) return c.text("Frontend belum di-build.", 404);
    return serveStatic(c, deps.webRoot);
  });

  app.onError((error, c) => {
    if (error instanceof AgentError) return c.json({ error: error.message }, 502);
    log(`error: ${error instanceof Error ? error.message : String(error)}`);
    return c.json({ error: "Kesalahan server" }, 500);
  });

  return app;
}
