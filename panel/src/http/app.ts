import { type Context, Hono, type MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { type Agent, type AgentApp as AgentAppFull, AgentError, isServiceType } from "../agent.js";
import { AccessError, type AccessVerifier } from "../auth/cf-access.js";
import { hashPassword, verifyPassword } from "../auth/password.js";
import { verifyTotp } from "../auth/totp.js";
import type { Config } from "../config.js";
import type { Alert, MonitorStore } from "../monitor/store.js";
import type { HealthResult } from "../probe.js";
import type { Store } from "../store.js";
import type { SystemReader } from "../system.js";
import { serveStatic } from "./static.js";

export const SESSION_COOKIE = "panel_session";
const APP_NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LOGIN_LIMIT = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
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
  /** null = development tanpa Cloudflare Access (config.access null). */
  verifyAccess: AccessVerifier | null;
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

type Env = { Variables: { ip: string; cfEmail: string | null; username: string } };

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
const envValueSchema = z.object({
  value: z
    .string()
    .max(8192)
    .refine((v) => !/[\r\n\0]/.test(v), "satu baris"),
});
const rollbackSchema = z.object({ confirm: z.string() });
const testSchema = z.object({ channel: z.enum(["telegram", "discord"]).default("telegram") });

export function createApp(deps: PanelDeps): Hono<Env> {
  const app = new Hono<Env>();
  const log = deps.log ?? ((message: string) => console.log(`[panel] ${message}`));
  const failures = new Map<string, { count: number; resetAt: number }>();
  const secureCookie = deps.config.origin.startsWith("https://");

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

  // Header keamanan untuk semua respons.
  app.use("*", async (c, next) => {
    // IP pengunjung dari Caddy (engine selalu menimpa X-Real-IP).
    c.set("ip", c.req.header("x-real-ip") ?? "unknown");
    await next();
    c.header("Content-Security-Policy", CSP);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cross-Origin-Opener-Policy", "same-origin");
    if (c.req.path.startsWith("/api/")) c.header("Cache-Control", "no-store");
  });

  // Health check platform (dari 127.0.0.1): tanpa login.
  app.get("/api/health", (c) => c.json({ ok: true }));

  // Lapis 1: token Cloudflare Access wajib untuk semua halaman dan API lain.
  app.use("*", async (c, next) => {
    if (deps.verifyAccess === null) {
      c.set("cfEmail", null);
      return next();
    }
    try {
      const { email } = await deps.verifyAccess(c.req.header("cf-access-jwt-assertion"));
      c.set("cfEmail", email);
    } catch (error) {
      if (error instanceof AccessError) return c.text("Akses ditolak (Cloudflare Access).", 403);
      throw error;
    }
    return next();
  });

  // Request yang mengubah data: Origin harus sama persis dan body JSON.
  const sameOrigin: MiddlewareHandler<Env> = async (c, next) => {
    if (c.req.method === "GET" || c.req.method === "HEAD") return next();
    if (c.req.header("origin") !== deps.config.origin)
      return c.json({ error: "Origin tidak diizinkan" }, 403);
    if (!(c.req.header("content-type") ?? "").startsWith("application/json")) {
      return c.json({ error: "Body harus JSON" }, 415);
    }
    return next();
  };
  app.use("/api/*", sameOrigin);

  // Lapis 2: login panel (password + 2FA).
  app.post("/api/login", async (c) => {
    const ip = c.get("ip");
    const entry = failures.get(ip);
    if (entry && entry.resetAt > deps.now() && entry.count >= LOGIN_LIMIT) {
      return c.json({ error: "Terlalu banyak percobaan. Coba lagi nanti." }, 429);
    }
    const parsed = loginSchema.safeParse(await c.req.json().catch(() => null));
    const user = parsed.success ? deps.store.findUser(parsed.data.username) : null;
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
      const current =
        entry && entry.resetAt > deps.now()
          ? entry
          : { count: 0, resetAt: deps.now() + LOGIN_WINDOW_MS };
      failures.set(ip, { ...current, count: current.count + 1 });
      audit(c, "login", null, false, null, parsed.success ? parsed.data.username : null);
      return c.json({ error: "Username, password, atau kode 2FA salah." }, 401);
    }
    failures.delete(ip);
    const session = deps.store.createSession(user.id, deps.config.sessionHours);
    setCookie(c, SESSION_COOKIE, session.token, {
      httpOnly: true,
      secure: secureCookie,
      sameSite: "Strict",
      path: "/",
      maxAge: deps.config.sessionHours * 3600,
    });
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
    c.json({ username: c.get("username"), cfEmail: c.get("cfEmail") }),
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

  app.get("/api/audit", (c) =>
    c.json(deps.store.listAudit(Number(c.req.query("limit") ?? 200) || 200)),
  );

  app.all("/api/*", (c) => c.json({ error: "Tidak ditemukan" }, 404));

  // SPA (sudah lewat Cloudflare Access; data tetap butuh login).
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
