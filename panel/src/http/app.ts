import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { AgentError, type AgentRequest, panelDoorsSchema } from "../agent.js";
import { AccessError } from "../auth/cf-access.js";
import { hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from "../auth/password.js";
import { USERNAME_RE } from "../auth/setup-code.js";
import { generateSecret, otpauthUri, verifyTotp } from "../auth/totp.js";
import { inTransaction } from "../db.js";
import {
  allowedOrigins,
  type Doors,
  entryOf,
  isValidDomain,
  normalizeTeamDomain,
} from "../doors.js";
import { certProblem, memberText } from "../monitor/messages.js";
import type { Alert } from "../monitor/store.js";
import { OWNER, TRUSTED_DEVICE_DAYS } from "../store.js";
import { type AppSummary, mountApps, withHealth } from "./apps.js";
import { mountConnections } from "./connections.js";
import {
  appNameOf,
  BAD_APP_NAME,
  BAD_USERNAME,
  createTools,
  type Env,
  isNotFound,
  NO_APP,
  type PanelContext,
  type PanelDeps,
  REFUSED,
  Refused,
  SESSION_COOKIE,
} from "./context.js";
import { mountDatabases, UPLOAD_PATH } from "./databases.js";
import { createTickets, mountGithub } from "./github.js";
import { mountInfra } from "./infra.js";
import { mountJobs } from "./jobs.js";
import { createUserDelay, createWindowLimiter, limiterKey } from "./limits.js";
import { initScopes, route, unscopedRoutes } from "./scopes.js";
import { activeChannels, mountSettings, usesServer } from "./settings.js";
import { mountSpaces } from "./spaces.js";
import { serveStatic } from "./static.js";

/** Cookie perangkat tepercaya: browser yang pernah berhasil login tidak ikut kena jeda per username bersama. */
export const DEVICE_COOKIE = "shiplite_device";
const LOGIN_LIMIT = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const SETUP_LIMIT = 5;
const SETUP_WINDOW_MS = 15 * 60 * 1000;
/** Body request API terbesar. Yang sah paling besar adalah isi .env (32 KB, MAX_ENV_BYTES); Caddy juga membatasi 64 KB. */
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

const IP_CLOSED =
  "Akses melalui alamat IP tertutup. Buka dari terminal server: sudo shiplite panel-ip on";
const IP_WARNING =
  "Akses melalui alamat IP masih terbuka, padahal Cloudflare Access aktif. Tutup di Pengaturan › Akses panel.";
const TUNNEL_WARNING =
  "Alamat sementara masih terbuka, padahal Cloudflare Access aktif. Tutup di Pengaturan › Akses panel.";

const TELEGRAM_NOTICE =
  "Alamat panel dapat berubah. Isi Telegram atau Discord agar alamat baru dikirimkan kepada Anda.";

/** Access aktif tapi ada pintu lain yang melewatinya; null = tidak ada. */
function doorWarning(doors: Doors): string | null {
  if (doors.access === null) return null;
  const warnings: string[] = [];
  if (doors.ipOpen) warnings.push(IP_WARNING);
  if (doors.tunnel) warnings.push(TUNNEL_WARNING);
  return warnings.length === 0 ? null : warnings.join(" ");
}

/** Ringkasan perubahan pintu untuk audit, mis. "alamat IP: tertutup → terbuka". */
function describeDoorChange(before: Doors, after: Doors): string {
  const parts: string[] = [];
  const state = (open: boolean) => (open ? "terbuka" : "tertutup");
  const active = ({ access }: Doors) => (access ? "aktif" : "tidak aktif");
  if (before.ipOpen !== after.ipOpen)
    parts.push(`alamat IP: ${state(before.ipOpen)} → ${state(after.ipOpen)}`);
  if (before.ip !== after.ip) parts.push(`IP server: ${before.ip ?? "-"} → ${after.ip ?? "-"}`);
  if (before.tunnel !== after.tunnel)
    parts.push(`alamat sementara: ${state(before.tunnel)} → ${state(after.tunnel)}`);
  if (before.domain !== after.domain)
    parts.push(`domain: ${before.domain ?? "-"} → ${after.domain ?? "-"}`);
  if (JSON.stringify(before.access) !== JSON.stringify(after.access))
    parts.push(`Access: ${active(before)} → ${active(after)}`);
  return parts.join("; ");
}

/** The one route that takes a file instead of JSON. */
const isUpload = (c: { req: { method: string; path: string } }): boolean =>
  c.req.method === "POST" && UPLOAD_PATH.test(c.req.path);

type TrustedDevice = { id: number; token: string };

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
const doorDomainSchema = z.object({
  domain: z.string().trim().refine(isValidDomain, "domain tidak valid").nullable(),
  /** Persetujuan bahwa panel masih dapat dibuka melalui SSH jika alamat barunya tidak berfungsi. */
  confirmSsh: z.boolean().default(false),
});
const doorAccessSchema = z.object({
  teamDomain: z.string().trim().min(1).max(256),
  aud: z.string().trim().min(1).max(256),
});
/** Buka/tutup pintu IP atau tunnel. */
const doorOpenSchema = z.object({ open: z.boolean() });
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
  const tools = createTools(deps);
  const { audit, agentCall } = tools;
  initScopes(app, tools);
  const githubTickets = createTickets(deps.now);
  let lastDoors: string | null = null;
  let lastDoorsValue: Doors | null = null;
  const seeDoors = (doors: Doors) => {
    lastDoors = JSON.stringify(doors);
    lastDoorsValue = doors;
  };
  /** Aksi pintu dari panel yang sedang berjalan; perubahannya dicatat oleh aksi itu sendiri. */
  let doorActions = 0;

  const setSessionCookie = (c: PanelContext, token: string) =>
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
  const trustDevice = (c: PanelContext, userId: number, device: TrustedDevice | null) => {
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
    c: PanelContext,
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
    c.header("Content-Security-Policy", c.get("csp") ?? CSP);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", c.get("referrerPolicy") ?? "no-referrer");
    c.header("Cross-Origin-Opener-Policy", "same-origin");
    if (c.req.path.startsWith("/api/")) c.header("Cache-Control", "no-store");
  });

  // Kenali pintu asal request. Pintu yang tidak dikenal ditolak sebelum apa pun diproses.
  app.use("*", async (c, next) => {
    const entry = entryOf(c.req.header("x-shiplite-entry"));
    if (entry === null) return c.text("Alamat panel tidak dikenal.", 403);
    c.set("entry", entry);
    // IP pengunjung dari Caddy (engine selalu menimpa X-Real-IP). Pintu lokal tidak lewat Caddy, jadi header
    // kirimannya diabaikan: semua request lokal berbagi satu kunci limiter.
    c.set("ip", entry === "local" ? "local" : (c.req.header("x-real-ip") ?? "unknown"));
    const doors = deps.doors();
    c.set("doors", doors);
    if (doorActions === 0) {
      if (lastDoorsValue !== null && JSON.stringify(doors) !== lastDoors)
        audit(c, "pintu", null, true, describeDoorChange(lastDoorsValue, doors), null);
      seeDoors(doors);
    }
    return next();
  });

  // Health check platform (dari 127.0.0.1): tanpa login.
  route(app, "public", "GET", "/api/health", (c) => c.json({ ok: true }));

  // Lapis 1: gerbang pintu. Domain wajib token Access (kalau Access dipasang); IP dan tunnel wajib pintunya
  // terbuka dan tidak dicek Access. Lokal (terowongan SSH) selalu diterima, supaya jalan darurat tidak perlu
  // membuka pintu ke internet; password + 2FA dan batas percobaan tetap berlaku.
  app.use("*", async (c, next) => {
    const doors = c.get("doors");
    const entry = c.get("entry");
    c.set("cfEmail", null);
    if (entry === "domain") {
      if (doors.domain === null) return c.text("Domain panel tidak aktif.", 403);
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
      return c.text("Alamat sementara ini sudah ditutup.", 403);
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
      return c.json({ error: "Asal permintaan tidak diizinkan." }, 403);
    const type = c.req.header("content-type") ?? "";
    if (isUpload(c)) {
      if (type !== "application/octet-stream")
        return c.json({ error: "Kirim isi berkasnya langsung." }, 415);
    } else if (!type.startsWith("application/json")) {
      return c.json({ error: "Isi permintaan harus berupa JSON." }, 415);
    }
    c.set("origin", origin);
    return next();
  };
  // Body raksasa ditolak sebelum dibaca seluruhnya dan sebelum limiter login/kode dihitung.
  const limitBody = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json({ error: "Permintaan terlalu besar." }, 413),
  });
  // A file has a limit of its own (uploads.ts), and is not read before the session and the space are checked.
  app.use("/api/*", (c, next) => (isUpload(c) ? next() : limitBody(c, next)));
  app.use("/api/*", sameOrigin);

  // Setup lewat kode sekali pakai (admin pertama, tambah user, atur ulang user). Publik, tapi
  // dibatasi limiter kode sendiri dan hanya berlaku selama ada kode yang dibuat CLI di server.
  const BAD_CODE = "Kode penyiapan salah atau sudah kedaluwarsa.";
  /** Kode yang valid dan masih berlaku; `first` hanya selama belum ada admin. */
  const usableSetupCode = (input: string) => {
    const found = deps.store.findSetupCode(input);
    if (!found) return null;
    if (found.purpose === "first") return deps.store.countUsers() === 0 ? found : null;
    return found.purpose === "add" && deps.store.grantOf(found.id) === null ? null : found;
  };

  route(app, "public", "GET", "/api/setup/status", (c) =>
    c.json({ firstAdmin: deps.store.countUsers() === 0 }),
  );

  route(app, "public", "POST", "/api/setup/check", async (c) => {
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

  route(app, "public", "POST", "/api/setup/finish", async (c) => {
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
    if (secret === null) return c.json({ error: "Mulai dari langkah kode penyiapan." }, 400);
    const username = found.purpose === "first" ? body.username : (found.username ?? "");
    if (!USERNAME_RE.test(username)) return c.json({ error: BAD_USERNAME }, 400);
    if (found.purpose === "add" && deps.store.findUser(username))
      return c.json({ error: "Pengguna sudah ada." }, 409);
    if (found.purpose === "reset" && !deps.store.findUser(username))
      return c.json({ error: "Pengguna tidak ditemukan." }, 400);
    if (body.password.length < MIN_PASSWORD_LENGTH)
      return c.json({ error: `Kata sandi minimal ${MIN_PASSWORD_LENGTH} karakter.` }, 400);
    // Salah 2FA tidak dihitung ke limiter dan tidak menghanguskan kode.
    const step = verifyTotp(secret, body.totp, deps.now(), null);
    if (step === null) return c.json({ error: "Kode 2FA salah. Periksa jam di ponsel Anda." }, 400);

    const passwordHash = await hashPassword(body.password);
    // Satu transaksi: kode dan syarat `first` diperiksa ulang, supaya dua browser dengan kode yang
    // sama tidak bisa sama-sama membuat admin.
    const done = inTransaction(deps.store.db, () => {
      if (!usableSetupCode(body.code)) return null;
      // A reset never makes an account: this one may have been removed while the password was hashed.
      if (found.purpose === "reset" && !deps.store.findUser(username)) return null;
      // Role and space are the ones stored with the code. A reset changes neither.
      const grant = { first: OWNER, add: deps.store.grantOf(found.id), reset: null }[found.purpose];
      deps.store.upsertUser(username, passwordHash, secret, grant);
      const user = deps.store.findUser(username);
      if (!user || !deps.store.consumeTotpStep(user.id, step)) throw new Error("setup gagal");
      if (found.purpose === "first") deps.store.deleteSetupCodes("first");
      else deps.store.deleteSetupCode(found.id);
      return {
        userId: user.id,
        joined: found.purpose === "add" ? grant : null,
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
    if (done.joined !== null) {
      const { role, space } = done.joined;
      const text = memberText(username, role === "manager", deps.store.spaceName(space), null);
      deps.alerts.tell?.([space], text);
    }
    return c.json({ username, cfEmail: c.get("cfEmail") });
  });

  // Lapis 2: login panel (password + 2FA).
  route(app, "public", "POST", "/api/login", async (c) => {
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
            error: `Terlalu banyak percobaan untuk pengguna ini. Coba lagi dalam ${Math.ceil(waitMs / 1000)} detik.`,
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
      return c.json({ error: "Nama pengguna, kata sandi, atau kode 2FA salah." }, 401);
    }
    ipLimiter.reset(ip);
    if (delayKey !== null) userDelay.reset(delayKey);
    const session = deps.store.createSession(user.id, deps.config.sessionHours);
    setSessionCookie(c, session.token);
    trustDevice(c, user.id, delay?.device ?? null);
    audit(c, "login", null, true, null, user.username);
    return c.json({ username: user.username, cfEmail: c.get("cfEmail") });
  });

  route(app, "public", "POST", "/api/logout", async (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    const session = token ? deps.store.findSession(token) : null;
    if (token) {
      deps.store.deleteSession(token);
      githubTickets.drop(token);
    }
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    if (session) audit(c, "logout", null, true, null, session.username);
    return c.json({ ok: true });
  });

  // Semua API lain butuh sesi.
  app.use("/api/*", async (c, next) => {
    const token = getCookie(c, SESSION_COOKIE);
    const session = token ? deps.store.findSession(token) : null;
    const user = session ? deps.store.findUser(session.username) : null;
    if (!token || !user) return c.json({ error: "Anda belum masuk." }, 401);
    c.set("username", user.username);
    c.set("user", user);
    c.set("sessionToken", token);
    c.set("role", user.role);
    c.set("spaces", deps.store.membershipsOf(user.id));
    return next();
  });

  route(app, "self", "GET", "/api/session", (c) => {
    const own = c.get("spaces");
    const spaces = deps.store.listSpaces();
    const manager = c.get("role") === "manager";
    return c.json({
      username: c.get("username"),
      cfEmail: c.get("cfEmail"),
      entry: c.get("entry"),
      role: c.get("role"),
      spaces: spaces.filter(({ id }) => own.includes(id)),
      /** More than one space exists; which ones the user is not in is not told. */
      shared: spaces.length > 1,
      // The doors are a matter of the managers.
      doorWarning: manager ? doorWarning(c.get("doors")) : null,
      // Kanal mana pun yang aktif sudah menerima alamat baru.
      notice:
        manager &&
        c.get("doors").tunnel &&
        deps.alerts.telegram !== "on" &&
        deps.alerts.discord !== "on"
          ? TELEGRAM_NOTICE
          : null,
    });
  });

  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  const alertJson = (alert: Alert) => ({
    ...alert,
    openedAt: iso(alert.openedAt),
    resolvedAt: iso(alert.resolvedAt),
  });

  const openAlerts = (c: PanelContext) =>
    deps.metrics.listVisibleAlerts(tools.alertView(c), { open: true }).map(alertJson);

  route(app, "space", "GET", "/api/overview", async (c) => {
    const apps = (await tools.readApps(c)) as unknown as AppSummary[];
    const now = deps.now();
    const manager = tools.isManager(c);
    const withUptime = await Promise.all(
      apps.map(async (a) => {
        const since = deps.store.ownedSince(a.name);
        const last = deps.metrics.lastAppSamples(a.name, 1).find(({ ts }) => ts >= since);
        return {
          ...(await withHealth(deps, a)),
          uptime24h: deps.metrics.uptime(a.name, Math.max(now - DAY, since)),
          // Hasil cek monitor terakhir (situs statis tidak punya health check langsung).
          lastCheck: last
            ? { up: last.up, status: last.status, ms: last.ms, at: iso(last.ts) }
            : null,
        };
      }),
    );
    const certs = deps.metrics.listCerts().filter(({ domain }) => tools.seesDomain(c, domain));
    return c.json({
      /** The state of the server is for managers; null = not told. */
      server: manager ? deps.readStats() : null,
      cpu: manager ? (deps.metrics.lastServerSamples(1)[0]?.cpu ?? null) : null,
      apps: withUptime,
      certs: certs.map((cert) => ({
        domain: cert.domain,
        validTo: iso(cert.validTo),
        daysLeft: cert.validTo === null ? null : Math.floor((cert.validTo - now) / DAY),
        issuer: cert.issuer,
        error: cert.error === null ? null : certProblem(cert.error),
        checkedAt: iso(cert.checkedAt),
      })),
      openAlerts: openAlerts(c),
    });
  });

  const rangeOf = (c: PanelContext) => {
    const key = c.req.query("range") ?? "24h";
    if (!Object.hasOwn(RANGES, key)) return null;
    const { span, step } = RANGES[key as RangeKey];
    const to = deps.now();
    return { range: key, step, from: Math.floor((to - span) / step) * step, to };
  };

  route(app, "manager", "GET", "/api/metrics/server", (c) => {
    const range = rangeOf(c);
    if (!range) return c.json({ error: "Rentang harus 1h, 24h, atau 7d." }, 400);
    return c.json({ ...range, points: deps.metrics.serverSeries(range.from, range.step) });
  });

  route(app, "app", "GET", "/api/metrics/apps/:name", (c) => {
    const name = appNameOf(c.req.param("name"));
    const range = rangeOf(c);
    if (!name) return c.json({ error: BAD_APP_NAME }, 400);
    if (!range) return c.json({ error: "Rentang harus 1h, 24h, atau 7d." }, 400);
    const from = Math.max(range.from, deps.store.ownedSince(name));
    return c.json({
      ...range,
      points: deps.metrics.appSeries(name, from, range.step),
      uptime: deps.metrics.uptime(name, from),
    });
  });

  route(app, "space", "GET", "/api/alerts", (c) => {
    const now = deps.now();
    const okAt = deps.metrics.getValue("heartbeat-ok-at");
    const manager = tools.isManager(c);
    const space = c.get("space");
    const { telegram, discord } = activeChannels(deps, space);
    return c.json({
      open: openAlerts(c),
      recent: deps.metrics.listVisibleAlerts(tools.alertView(c), { limit: 100 }).map(alertJson),
      telegram,
      discord,
      // null: a member of main while it uses the server's channels. What waits there is not only of main.
      unsent:
        !manager && usesServer(deps, space)
          ? null
          : deps.metrics.countUnsent(now, manager ? [space, null] : [space]),
      heartbeat: manager
        ? {
            configured: deps.alerts.heartbeat,
            okAt: okAt ? iso(Number(okAt)) : null,
            error: deps.metrics.getValue("heartbeat-error") || null,
          }
        : { configured: false, okAt: null, error: null },
      lastTickAt: iso(deps.alerts.lastTickAt()),
    });
  });

  route(app, "manager", "POST", "/api/alerts/test", async (c) => {
    const parsed = testSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Saluran harus telegram atau discord." }, 400);
    const channel = parsed.data.channel;
    if (channel === "telegram" && deps.alerts.telegram !== "on")
      return c.json({ error: "Telegram belum diatur." }, 400);
    if (channel === "discord" && deps.alerts.discord !== "on")
      return c.json({ error: "Discord belum diatur." }, 400);
    const tooMany = tools.refuseChannelTest(c, null);
    if (tooMany) return tooMany;
    try {
      await deps.alerts.sendTest(c.get("username"), channel);
      audit(c, `${channel}-test`, null, true);
      tools.connectionTests.record(c, channel, true);
      return c.json({ ok: true });
    } catch (error) {
      tools.connectionTests.record(c, channel, false);
      const message = error instanceof Error ? error.message : "gagal";
      audit(c, `${channel}-test`, null, false, message);
      return c.json({ error: message }, REFUSED);
    }
  });

  mountApps(app, deps, tools);
  mountJobs(app, deps, tools);
  mountInfra(app, deps, tools);
  mountDatabases(app, deps, tools);
  mountSettings(app, deps, tools);
  mountGithub(app, deps, tools, githubTickets);
  mountConnections(app, deps, tools);
  mountSpaces(app, deps, tools, githubTickets);

  // Pintu masuk panel. Perubahan dikerjakan agent (engine); panel hanya meminta.
  route(app, "manager", "GET", "/api/doors", async (c) => {
    const view = panelDoorsSchema.safeParse(await agentCall(c, { op: "panel-doors" }));
    if (!view.success) throw new AgentError("jawaban agent tidak dapat dibaca");
    const tunnel = view.data.tunnel ? await deps.tunnel.read() : { host: null, ready: false };
    return c.json({
      ...view.data,
      entry: c.get("entry"),
      tunnelHost: tunnel.host,
      tunnelReady: tunnel.ready,
      telegram: deps.alerts.telegram,
    });
  });

  /**
   * Panggil agent untuk satu aksi pintu, dengan audit ok/gagal. `asked` = yang diminta; `caused` = akibatnya pada
   * pintu lain, dicatat di keterangan aksi. Perubahan selain itu datang dari luar dan mendapat baris `pintu`.
   */
  const doorAction = async (
    c: PanelContext,
    action: string,
    target: string | null,
    detail: string | null,
    request: AgentRequest,
    asked: Partial<Doors>,
    caused: (before: Doors, after: Doors) => Partial<Doors> = () => ({}),
  ) => {
    let outside = "";
    const done = () => {
      const before = lastDoorsValue ?? c.get("doors");
      const after = deps.doors();
      const requested = { ...before, ...asked };
      const expected = { ...requested, ...caused(before, after) };
      outside = describeDoorChange(expected, after);
      seeDoors(after);
      return [detail, describeDoorChange(requested, expected)].filter(Boolean).join("; ") || null;
    };
    doorActions += 1;
    try {
      await tools.act(c, { action, target, detail, done }, request);
    } finally {
      doorActions -= 1;
    }
    if (outside !== "") audit(c, "pintu", null, true, outside, null);
    return c.json({ ok: true });
  };

  route(app, "manager", "POST", "/api/doors/domain", async (c) => {
    const parsed = doorDomainSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Domain tidak valid." }, 400);
    const { domain, confirmSsh } = parsed.data;
    const doors = c.get("doors");
    // Domain lama langsung berhenti berfungsi, sedangkan yang baru belum tentu dapat dibuka.
    if (doors.domain !== null && domain !== doors.domain && !confirmSsh) {
      const using = c.get("entry") === "domain";
      const otherWay = doors.tunnel || (doors.ipOpen && doors.ip !== null);
      if (using || !otherWay)
        return c.json(
          {
            error: `https://${doors.domain} langsung berhenti berfungsi, dan ${
              using
                ? "Anda sedang membuka panel melalui alamat itu"
                : "belum ada alamat lain yang terbuka"
            }. Buka panel melalui alamat lain terlebih dahulu, atau nyatakan bahwa Anda dapat membukanya melalui SSH.`,
          },
          409,
        );
    }
    return doorAction(c, "pintu-domain", domain, null, { op: "panel-domain", domain }, { domain });
  });

  route(app, "manager", "POST", "/api/doors/access", async (c) => {
    if (c.get("entry") !== "domain")
      return c.json({ error: "Aktifkan Access saat membuka panel melalui domainnya." }, 409);
    const parsed = doorAccessSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Team domain dan AUD wajib diisi." }, 400);
    let teamDomain: string;
    try {
      teamDomain = normalizeTeamDomain(parsed.data.teamDomain);
    } catch {
      return c.json({ error: "Team domain Access tidak valid." }, 400);
    }
    const { aud } = parsed.data;
    try {
      await deps.accessVerifier({ teamDomain, aud })(c.req.header("cf-access-jwt-assertion"));
    } catch (error) {
      if (!(error instanceof AccessError)) throw error;
      return c.json(
        {
          error:
            "Permintaan ini belum melewati Cloudflare Access dengan team dan AUD tersebut. Buat aplikasi Access untuk domain panel, buka panel melalui Access, lalu coba lagi.",
        },
        409,
      );
    }
    return doorAction(
      c,
      "pintu-access",
      teamDomain,
      "diaktifkan",
      { op: "panel-access", teamDomain, aud },
      { access: { teamDomain, aud } },
      () => ({ ipOpen: false, tunnel: false }),
    );
  });

  route(app, "manager", "DELETE", "/api/doors/access", (c) =>
    doorAction(
      c,
      "pintu-access",
      null,
      "dinonaktifkan",
      { op: "panel-access", off: true },
      { access: null },
    ),
  );

  route(app, "manager", "POST", "/api/doors/ip", async (c) => {
    const parsed = doorOpenSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Nilai open harus true atau false." }, 400);
    const { open } = parsed.data;
    if (open && c.get("doors").access !== null)
      return c.json(
        {
          error:
            "Cloudflare Access aktif: akses melalui alamat IP hanya dapat dibuka dari terminal (sudo shiplite panel-ip on).",
        },
        409,
      );
    if (!open && c.get("entry") === "ip")
      return c.json(
        {
          error:
            "Tutup akses ini saat membuka panel melalui alamat lain, agar Anda tidak terkunci.",
        },
        409,
      );
    return doorAction(
      c,
      "pintu-ip",
      null,
      open ? "dibuka" : "ditutup",
      { op: "panel-ip", open },
      { ipOpen: open },
      // Engine mencari alamat IP yang belum diketahui saat aksesnya dibuka.
      (before, after) => (open && before.ip === null ? { ip: after.ip } : {}),
    );
  });

  route(app, "manager", "POST", "/api/doors/tunnel", async (c) => {
    const parsed = doorOpenSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Nilai open harus true atau false." }, 400);
    const { open } = parsed.data;
    if (open && c.get("doors").access !== null)
      return c.json(
        {
          error:
            "Cloudflare Access aktif: alamat sementara hanya dapat dibuka dari terminal (sudo shiplite panel-tunnel on).",
        },
        409,
      );
    if (!open && c.get("entry") === "tunnel")
      return c.json(
        {
          error:
            "Tutup alamat ini saat membuka panel melalui alamat lain, agar Anda tidak terkunci.",
        },
        409,
      );
    return doorAction(
      c,
      "pintu-tunnel",
      null,
      open ? "dibuka" : "ditutup",
      { op: "panel-tunnel", open },
      { tunnel: open },
    );
  });

  route(app, "manager", "GET", "/api/doors/check", async (c) => {
    const domain = c.req.query("domain") ?? "";
    if (!isValidDomain(domain)) return c.json({ error: "Domain tidak valid." }, 400);
    const addresses = await deps.resolve4(domain).catch(() => [] as string[]);
    const ip = c.get("doors").ip;
    return c.json({ addresses, pointsHere: ip !== null && addresses.includes(ip) });
  });

  route(app, "space", "GET", "/api/audit", (c) =>
    c.json(
      deps.store.listAudit(Number(c.req.query("limit") ?? 200) || 200, {
        space: c.get("space"),
        server: tools.isManager(c),
      }),
    ),
  );

  const unscoped = unscopedRoutes(app);
  if (unscoped.length > 0) throw new Error(`routes without a scope: ${unscoped.join(", ")}`);
  app.all("/api/*", (c) => c.json({ error: "Tidak ditemukan." }, 404));

  // SPA (sudah lewat gerbang pintu; data tetap butuh login).
  app.get("*", async (c) => {
    if (!deps.webRoot) return c.text("Halaman panel belum dibangun.", 404);
    return serveStatic(c, deps.webRoot);
  });

  app.onError((error, c) => {
    if (error instanceof Refused) return c.json({ error: error.message }, error.status);
    // Never the agent's own text: the answer must be the same whatever it is that was not found.
    if (isNotFound(error)) return c.json({ error: NO_APP }, 404);
    if (error instanceof AgentError) return c.json({ error: error.message }, REFUSED);
    log(`error: ${error instanceof Error ? error.message : String(error)}`);
    return c.json({ error: "Terjadi kesalahan pada server." }, 500);
  });

  return app;
}
