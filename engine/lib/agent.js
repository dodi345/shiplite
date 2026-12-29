// @ts-check
// Agent: pintu sempit ke root, satu proses per permintaan (socket activation systemd). Dua socket:
//
//   /run/shiplite/agent.sock  (agentSocket, grup platform-agent)  app yang diberi `shiplite agent-access`.
//       Hanya OPERATIONS. Tidak ada register/remove/exec atau perintah bebas, dan env panel tidak bisa diubah.
//   /run/shiplite/admin.sock  (adminSocket, grup platform-admin)  hanya panel; ctx.admin = true.
//       OPERATIONS + ADMIN_OPERATIONS (lib/agent-admin.js, dimuat hanya di mode ini).
//
// Tidak ada operasi yang mengembalikan NILAI env (hanya nama variabel).
//
// Spaces (lib/spaces.js): the panel names the spaces of its user in every request (`spaces`), or "*" for work on the
// server itself, which opens no app. On agent.sock the space is that of the calling app, whatever the request says. Both
// are checked here, in enterScope, before an operation starts; what is outside gets the answer of what does not exist.
import fs from "node:fs";
import { backupPlan, readBackupConfig, readBackupState } from "./backup.js";
import { lockedVariables, refuseLocked, requireDatabase } from "./databases.js";
import { APP_LOCK_WAIT_MS, DeployError, restartApp, restartUnlocked, rollback, withAppLock } from "./deploy.js";
import { checkEnvFile, envValueProblem, missingEnv, PANEL_ENV_KEYS, setEnvValue, unsetEnvValue } from "./envfile.js";
import { isService, pathsOf } from "./manifest.js";
import { NotFoundError } from "./errors.js";
import { explain, openFailure, readFailures } from "./failures.js";
import { AUD_RE, PANEL_NAME, panelDomains, panelDoorsView, readPanelState, setPanelAccess, setPanelDomain, setPanelIpDoor, setPanelTunnel } from "./panel.js";
import { appPaths, hasAgentAccess, isRegistered, listAppNames, movingFrom, readActiveManifest, readAppOrigin, readState, registeredAt } from "./registry.js";
import { runtimeOf } from "./runtime.js";
import { inSpace, isEmptying, knownFrozen, MAIN_SPACE, moveSource, ownerOf, PANEL_SPACE, readSpaces, requireActive, requireSpace, spaceOf } from "./spaces.js";
import { CommandError } from "./system.js";
import { workerUnit } from "./workers.js";

/** @typedef {import("./system.js").System} System */
/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */

export const OPERATIONS = ["list", "status", "logs", "restart", "rollback", "env-keys", "env-set", "env-unset", "panel-doors", "panel-domain", "panel-access", "panel-ip", "panel-tunnel"];
/** Operasi yang mengubah sesuatu: selalu dicatat ke journald. */
const MUTATING = new Set(["restart", "rollback", "env-set", "env-unset", "panel-domain", "panel-access", "panel-ip", "panel-tunnel"]);

/** @typedef {"app" | "space" | "server" | "move" | "any"} Scope */
/**
 * What each operation on either socket needs; an operation that is not here is refused.
 *   app     req.name must be in one of the caller's spaces; the handler gets the paths of that space
 *   space   exactly one space; the handler gets its paths
 *   server  "*"
 *   move    req.name goes from its space to req.to: both in the caller's spaces, or "*" while the space it leaves is
 *           frozen; the handler gets no connections
 *   any     no check up front: the handler leaves out what is not in ctx.spaces (job-start: scope of the job type)
 * @type {Readonly<Record<string, Scope>>}
 */
export const OPERATION_SCOPES = {
  list: "any",
  status: "app",
  logs: "app",
  restart: "app",
  rollback: "app",
  "env-keys": "app",
  "env-set": "app",
  "env-unset": "app",
  "env-set-many": "app",
  "panel-doors": "server",
  "panel-domain": "server",
  "panel-access": "server",
  "panel-ip": "server",
  "panel-tunnel": "server",
  "app-register": "space",
  "app-rotate-key": "app",
  "manifest-check": "space",
  checks: "server",
  version: "server",
  "dns-status": "space",
  "dns-setup": "space",
  "dns-origin-plan": "space",
  "dns-test": "space",
  "dns-disconnect": "space",
  "domain-mode": "space",
  "domain-check": "space",
  "app-certificates": "app",
  "app-build": "app",
  "builds-watch": "server",
  "github-start": "space",
  "github-finish": "space",
  "github-status": "space",
  "github-repos": "space",
  "github-inspect": "space",
  "github-runs": "app",
  "github-disconnect": "space",
  "backup-status": "space",
  "backup-list": "app",
  "backup-header": "app",
  "backup-setup": "space",
  "backup-test": "space",
  "backup-disconnect": "space",
  "db-test": "space",
  "runtime-list": "server",
  "db-services": "space",
  "db-overview": "server",
  "db-list": "space",
  "db-get": "space",
  "db-name": "space",
  "db-create": "space",
  "db-connect": "space",
  "db-link": "space",
  "db-unlink": "space",
  "db-update": "space",
  "db-limit": "server",
  "db-reveal": "space",
  "db-forget": "space",
  "db-backup-list": "space",
  "db-backup-header": "space",
  "db-health": "any",
  "space-list": "server",
  "space-domain-allow": "server",
  "space-domain-disallow": "server",
  "space-create": "server",
  "space-update": "server",
  "space-limits": "server",
  "space-usage": "any",
  "space-move-plan": "move",
  "job-start": "any",
  "job-list": "any",
  "job-get": "any",
  "job-stop": "any",
};
const NOT_FOUND = { ok: false, code: "not-found", error: "aplikasi tidak ditemukan" };

const ACTOR_RE = /^[A-Za-z0-9 ._@+-]{1,80}$/;
const MAX_LOG_LINES = 1000;
const MAX_AUDIT_LENGTH = 4000;
/** Karakter kontrol, pemisah baris Unicode, dan karakter tak terlihat seperti pembalik arah (bidi). */
const UNSAFE_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;

export class AgentError extends Error {}

/**
 * @typedef {object} AgentContext
 * @property {PlatformPaths} paths
 * @property {System} sys
 * @property {boolean} [admin] permintaan datang lewat socket admin (`shiplite-agent --admin`)
 * @property {string} [peer] agent.sock: instance name of the unit, which ends in the uid of the caller; not given = a unit
 *   from before 0.6
 * @property {number} [healthTimeoutMs]
 * @property {number} [stableMs]
 * @property {typeof fetch} [fetch] (diganti di test, seperti yang di bawah)
 * @property {() => Promise<string>} [detectIp]
 * @property {(apiToken: string) => import("./cloudflare.js").CloudflareClient} [cloudflare]
 * @property {(config: import("./backup.js").BackupConfig) => import("./s3.js").S3Client} [s3]
 * @property {import("./dns-modes.js").ResolveDns} [resolveDns]
 * @property {import("./dns-modes.js").CheckContext["networkInterfaces"]} [networkInterfaces]
 * @property {import("./dns-admin.js").CaddyTls} [caddyTls]
 */
/**
 * What one request may reach.
 * @typedef {object} Reach
 * @property {(string | null)[]} spaces null = the server itself
 * @property {string | null} space the space that ctx.paths belongs to; null = the server
 * @property {boolean} legacy a request of 0.5, on a server with only the main space: answered as 0.5 did
 */
/** @typedef {AgentContext & Reach} ScopedContext */
/** @typedef {{ ok: boolean, skipped?: true, reverted?: boolean, error?: string }} EnvRestart skipped: belum pernah di-deploy */

/**
 * Satu-satunya jalan menulis baris "[agent] …": selalu satu baris, jadi isi permintaan atau pesan error tidak bisa
 * menyerupai catatan lain. Pelaku ditulis terakhir dan tidak ikut terpotong.
 * @param {AgentContext} ctx
 * @param {string} text
 * @param {string} [actor] sudah lolos ACTOR_RE
 */
export function agentLog(ctx, text, actor) {
  const safe = text.slice(0, MAX_AUDIT_LENGTH).replace(UNSAFE_RE, (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`);
  const cut = text.length > MAX_AUDIT_LENGTH || safe.length > MAX_AUDIT_LENGTH;
  ctx.sys.log(`[agent] ${safe.slice(0, MAX_AUDIT_LENGTH)}${cut ? "… (dipotong)" : ""}${actor === undefined ? "" : ` oleh ${actor}`}`);
}

/**
 * Isi catatan satu perubahan yang berhasil: hanya field yang dipakai (dan sudah diperiksa) operasi itu.
 * @param {string} op salah satu MUTATING
 * @param {Record<string, unknown>} req
 */
function auditText(op, req) {
  // Membuka dan menutup pintu harus bisa dibedakan di journal: audit panel ada di database milik panel sendiri.
  if (op === "panel-ip" || op === "panel-tunnel") return `${op} open=${req.open}`;
  if (op.startsWith("panel-")) return op;
  return op === "env-set" || op === "env-unset" ? `${op} ${req.name} ${req.key}` : `${op} ${req.name}`;
}

/**
 * Properti systemd sebuah unit (KEY=VALUE per baris).
 * @param {System} sys
 * @param {string} unit
 */
function unitProperties(sys, unit) {
  const result = sys.run("systemctl", [
    "show",
    unit,
    "-p",
    "ActiveState",
    "-p",
    "SubState",
    "-p",
    "NRestarts",
    "-p",
    "MemoryCurrent",
    "-p",
    "CPUUsageNSec",
    "-p",
    "ActiveEnterTimestamp",
  ]);
  /** @type {Record<string, string>} */
  const props = {};
  for (const line of result.stdout.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) props[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  const number = (/** @type {string | undefined} */ value) =>
    value !== undefined && /^\d+$/.test(value) ? Number(value) : null;
  return {
    active: props.ActiveState ?? "unknown",
    sub: props.SubState ?? "unknown",
    restarts: number(props.NRestarts) ?? 0,
    memoryBytes: number(props.MemoryCurrent),
    cpuNs: number(props.CPUUsageNSec),
    since: props.ActiveEnterTimestamp || null,
  };
}

/**
 * Status backup off-site satu app. null = backup belum diatur di server.
 * Tidak pernah mengembalikan isi config (kredensial R2).
 * @param {AgentContext} ctx
 * @param {string} name
 */
function backupSummary(ctx, name) {
  let config;
  try {
    config = readBackupConfig(ctx.paths);
  } catch {
    config = null;
  }
  if (config === null) return null;
  const last = readBackupState(ctx.paths).apps[name] ?? null;
  return {
    enabled: backupPlan(ctx.paths, name, config) !== null,
    lastAt: last?.at ?? null,
    ok: last?.ok ?? null,
    bytes: last?.bytes ?? null,
    error: last?.error ?? null,
    // Of a backup that succeeded; the texts are on the page about backups (backup-status).
    warnings: last?.ok ? last.warnings.length : 0,
    lastSuccessAt: last?.lastSuccessAt ?? null,
  };
}

/**
 * Why the last deployment failed, as long as nothing worked since, and the last build on GitHub.
 * @param {AgentContext} ctx
 * @param {string} name
 */
export function buildView({ paths }, name) {
  const failure = openFailure(paths, name);
  return { build: readFailures(paths, name).build, failure: failure === null ? null : explain(failure) };
}

/**
 * The same for `list` and `status`, without the lines of the log. Only for the panel: on agent.sock any app may ask.
 * @param {AgentContext} ctx
 * @param {string} name
 */
function failureSummary(ctx, name) {
  if (ctx.admin !== true) return {};
  const { build, failure } = buildView(ctx, name);
  if (failure === null) return { failure, build };
  const { evidence: _, ...summary } = failure;
  return { failure: summary, build };
}

/**
 * @param {AgentContext} ctx
 * @param {string} name
 */
export function appSummary(ctx, name) {
  const space = ownerOf(ctx.paths, name);
  const app = appPaths(ctx.paths, name);
  const manifest = readActiveManifest(ctx.paths, name);
  const state = readState(app, name);
  return {
    name,
    /** null = cannot be determined, so the app opens for nobody. */
    space,
    type: manifest?.type ?? null,
    runtime: manifest === null ? null : runtimeOf(manifest),
    ...readAppOrigin(ctx.paths, name),
    domains: name === PANEL_NAME ? panelDomains(ctx.paths) : (manifest?.domains ?? []),
    /** The parts of its domains that it answers; empty = all of them. */
    paths: manifest === null ? [] : pathsOf(manifest),
    port: isService(manifest) ? manifest.port : null,
    health: isService(manifest) ? manifest.health : null,
    memoryLimit: isService(manifest) ? manifest.memory : null,
    workers: isService(manifest) ? manifest.workers.map((worker) => worker.name) : [],
    current: state.current,
    previous: state.previous,
    // Hasil deploy/rollback terakhir (termasuk yang gagal): panel memakainya untuk peringatan.
    lastDeploy: state.history.at(-1) ?? null,
    ...failureSummary(ctx, name),
    /** A move into this space was not finished. Not from where: its members need not know that space. */
    movePending: movingFrom(ctx.paths, name) !== null,
    backup: space === null ? null : backupSummary(inSpace(ctx, space), name),
    unit: isService(manifest) ? unitProperties(ctx.sys, app.unit) : null,
  };
}

/**
 * @param {AgentContext} ctx
 * @param {unknown} name
 */
export function requireApp(ctx, name) {
  if (typeof name !== "string" || !isRegistered(ctx.paths, name)) throw new NotFoundError("aplikasi tidak terdaftar");
  return name;
}

/**
 * The space of the app that called on agent.sock.
 * @param {AgentContext} ctx
 * @param {string} peer "<nr>-<pid>-<uid>"; newer systemd puts the socket cookie before the pid
 */
function callerSpace({ paths, sys }, peer) {
  const uid = /^\d+-(?:\d+-)?\d+-(\d+)$/.exec(peer)?.[1];
  const [user = "", , id] = uid === undefined ? [] : sys.run("getent", ["passwd", uid]).stdout.trim().split(":");
  const app = id === uid ? /^app-(.+)$/.exec(user)?.[1] : undefined;
  if (app === undefined || !isRegistered(paths, app)) throw new AgentError("pemanggil socket ini tidak dikenal");
  const space = spaceOf(paths, app);
  // An app that moved lost its access, but its old process can still open the socket.
  if (space !== PANEL_SPACE && readSpaces(paths).length > 1 && hasAgentAccess(sys, user) !== true) throw new AgentError("pemanggil socket ini tidak dikenal");
  return space;
}

/**
 * The spaces a request may reach. Without any it is from 0.5 (or from an app, which need not know about spaces), and
 * accepted only while there is one space.
 * @param {AgentContext} ctx
 * @param {unknown} asked `spaces` in the request
 * @returns {Reach}
 */
function reachOf(ctx, asked) {
  const single = () => readSpaces(ctx.paths).length === 1;
  let spaces = asked;
  if (ctx.admin !== true) {
    const caller = ctx.peer === undefined ? null : callerSpace(ctx, ctx.peer);
    // The panel's user is trusted with the names of spaces on both sockets.
    if (caller !== PANEL_SPACE) spaces = caller === null || single() ? undefined : [caller];
  }
  if (spaces === undefined) {
    if (!single()) throw new AgentError("permintaan harus menyebut ruangnya");
    return { spaces: [MAIN_SPACE, PANEL_SPACE, null], space: null, legacy: true };
  }
  if (spaces === "*") return { spaces: [null], space: null, legacy: false };
  if (!Array.isArray(spaces) || !spaces.every((id) => typeof id === "string")) throw new AgentError('spaces harus berupa daftar ruang atau "*"');
  readSpaces(ctx.paths); // a broken list is reported as such, not as an app that does not exist
  return { spaces, space: null, legacy: false };
}

/**
 * An app whose space cannot be determined is answered like one that does not exist; the journal has the reason.
 * @template T
 * @param {ScopedContext} ctx
 * @param {() => T} read
 * @returns {T}
 */
function knownSpace(ctx, read) {
  try {
    return read();
  } catch (error) {
    if (ctx.legacy || !(error instanceof DeployError)) throw error;
    agentLog(ctx, `error: ${error.message}`);
    throw new NotFoundError(error.message);
  }
}

/**
 * The one place where a request is allowed into a space. The context it returns has the paths of that space.
 * @param {ScopedContext} ctx
 * @param {Scope} scope
 * @param {unknown} name the app, for scopes "app" and "move"
 * @param {unknown} [to] the space the app goes to, for scope "move"
 * @returns {ScopedContext}
 * @throws {NotFoundError} an app that does not exist, or is outside the spaces of the caller
 */
export function enterScope(ctx, scope, name, to) {
  switch (scope) {
    case "any":
      return ctx;
    case "server":
      if (!ctx.spaces.includes(null)) throw new AgentError("operasi ini hanya untuk pengelola server");
      return ctx;
    case "space": {
      const [space = null, ...others] = ctx.legacy ? [MAIN_SPACE] : ctx.spaces;
      if (space === null || others.length > 0) throw new AgentError("operasi ini memerlukan tepat satu ruang");
      requireSpace(ctx.paths, space);
      return { ...inSpace(ctx, space), space };
    }
    case "app": {
      const app = requireApp(ctx, name);
      const space = knownSpace(ctx, () => spaceOf(ctx.paths, app));
      if (!ctx.spaces.includes(space)) throw new NotFoundError("aplikasi tidak terdaftar");
      return { ...inSpace(ctx, space), space };
    }
    case "move": {
      const app = requireApp(ctx, name);
      if (typeof to !== "string" || to === "") throw new AgentError("to wajib diisi");
      const { from } = knownSpace(ctx, () => moveSource(ctx.paths, app, to));
      const manager = ctx.spaces.includes(null);
      if (app === PANEL_NAME && (manager || ctx.spaces.includes(from))) throw new AgentError(`aplikasi "${PANEL_NAME}" diurus oleh Shiplite dan tidak dapat dipindahkan`);
      if (ctx.spaces.includes(from) && ctx.spaces.includes(to)) return ctx;
      if (!manager) throw new NotFoundError("aplikasi tidak terdaftar");
      if (!isEmptying(ctx.paths, from)) throw new AgentError("aplikasi ini hanya dapat dipindahkan oleh anggota kedua ruang, karena ruang asalnya tidak dibekukan");
      return ctx;
    }
    default:
      throw new Error(`lingkup operasi tidak dikenal: ${scope}`);
  }
}

/**
 * Env panel menentukan kode apa yang dijalankan panel dan pintu mana yang dipercayainya: hanya panel sendiri (socket
 * admin) yang boleh mengubahnya, dan hanya nama di PANEL_ENV_KEYS.
 * @param {AgentContext} ctx
 * @param {string} name
 * @param {string[]} keys
 */
export function checkPanelEnv(ctx, name, keys) {
  if (name !== PANEL_NAME) return;
  if (ctx.admin !== true) throw new AgentError(`env aplikasi "${PANEL_NAME}" tidak dapat diubah melalui socket ini`);
  const refused = keys.find((key) => !PANEL_ENV_KEYS.includes(key));
  if (refused !== undefined) {
    throw new AgentError(`${refused.slice(0, 80)}: variabel ini tidak dapat diubah dari panel (sudo shiplite env ${PANEL_NAME})`);
  }
}

/** @param {string} file @returns {string} "" = cannot be read */
export function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/**
 * @param {string} file
 * @param {string} text
 */
export function writeEnv(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

/**
 * Pesan restart yang gagal: pesan DeployError apa adanya (lewat socket admin juga alasan systemctl); error lain hanya
 * dicatat ke journald.
 * @param {AgentContext} ctx
 * @param {unknown} error
 */
export function restartFailure(ctx, error) {
  if (error instanceof DeployError || (ctx.admin === true && error instanceof CommandError)) return error.message;
  agentLog(ctx, `error restart: ${error instanceof Error ? error.message : String(error)}`);
  return "restart gagal (lihat journalctl -t shiplite-agent)";
}

/** @typedef {{ op: string, name: string, keys: string[], actor: string, restart: boolean }} EnvChange */

/**
 * Ubah .env app dalam satu tulis. Dengan `restart` (dipakai panel): app di-restart + health check, dan kalau gagal,
 * isi .env lama dipasang kembali persis lalu app di-restart lagi. Jadi salah ketik dari panel tidak
 * membiarkan app mati, termasuk env panel itu sendiri. Nilai env tidak pernah ikut di pesan/log.
 * Kunci app diambil sebelum .env dibaca dan dipegang sampai selesai: app yang sibuk = error, bukan nilai yang salah.
 * @param {AgentContext} ctx
 * @param {EnvChange} info
 * @param {(text: string) => string} change
 * @returns {Promise<EnvRestart | null>} null = tanpa `restart`
 */
export function changeEnv(ctx, info, change) {
  return withAppLock(ctx, info.name, "env", APP_LOCK_WAIT_MS, () => changeEnvUnlocked(ctx, info, change));
}

/**
 * @param {AgentContext} ctx
 * @param {EnvChange} info
 * @param {(text: string) => string} change
 * @returns {Promise<EnvRestart | null>}
 */
async function changeEnvUnlocked(ctx, { op, name, keys, actor, restart }, change) {
  if (restart) requireActive(ctx.paths, spaceOf(ctx.paths, name));
  // Loaded only then: every request is a process of its own, and jobs.js brings much along.
  if (knownFrozen(ctx.paths, name)) (await import("./jobs.js")).requireNotRemoving(ctx, name);
  refuseLocked(ctx.paths, name, keys);
  const file = appPaths(ctx.paths, name).env;
  const before = readText(file);
  const after = change(before);
  // Dicatat sebelum ditulis: restart bisa lama, dan proses ini bisa berhenti sebelum catatan hasilnya.
  const what = `${op} ${name} ${keys.join(", ")}`;
  agentLog(ctx, `${what} dimulai`, actor);
  writeEnv(file, after);
  if (!restart) return null;
  return restartChanged(ctx, { name, what, actor }, () => writeEnv(file, before));
}

/**
 * Restart an app whose variables were changed. When that fails, put the old ones back and restart it again. The caller
 * holds the lock of the app.
 * @param {AgentContext} ctx
 * @param {{ name: string, what: string, actor?: string }} info what: for the journal
 * @param {() => unknown} revert
 * @returns {Promise<EnvRestart>}
 */
export async function restartChanged(ctx, { name, what, actor }, revert) {
  // Belum pernah di-deploy: tidak ada yang di-restart, nilainya dipakai saat deploy pertama.
  if (readActiveManifest(ctx.paths, name) === null) return { ok: true, skipped: true };
  try {
    await restartUnlocked({ ...ctx, name });
    return { ok: true };
  } catch (error) {
    const reason = restartFailure(ctx, error);
    await revert();
    agentLog(ctx, `${what}: restart gagal (${reason.replace(/\s+/g, " ")}), nilai lama dikembalikan`, actor);
    try {
      await restartUnlocked({ ...ctx, name });
      return { ok: false, reverted: true, error: `${reason}. Nilai lama dikembalikan, ${name} sehat lagi.` };
    } catch (again) {
      const still = restartFailure(ctx, again);
      return { ok: false, reverted: true, error: `${reason}. Nilai lama dikembalikan, tetapi ${name} tetap tidak sehat: ${still}` };
    }
  }
}

/**
 * Jalankan aksi pintu panel; kegagalan aturan (DeployError dari panel.js) menjadi AgentError dengan pesan yang sama.
 * @template T
 * @param {() => Promise<T>} action
 */
async function panelAction(action) {
  try {
    return await action();
  } catch (error) {
    if (error instanceof DeployError) throw new AgentError(error.message);
    throw error;
  }
}

/**
 * Jalankan satu permintaan. Mengembalikan { ok: true, data } atau { ok: false, error }; code "not-found": nothing by that
 * name in the caller's spaces.
 * @param {unknown} request
 * @param {AgentContext} ctx
 */
export async function handleRequest(request, ctx) {
  let legacy = false;
  /** @type {typeof import("./agent-admin.js") | null} */
  let admin = null;
  try {
    if (typeof request !== "object" || request === null || Array.isArray(request)) throw new AgentError("permintaan harus objek JSON");
    const req = /** @type {Record<string, unknown>} */ (request);
    const op = req.op;
    if (ctx.admin === true) admin = await import("./agent-admin.js");
    const actor = typeof req.actor === "string" && ACTOR_RE.test(req.actor) ? req.actor : "tanpa-nama";
    const isAdmin = typeof op === "string" && admin?.ADMIN_OPERATIONS.includes(op);
    if (typeof op !== "string" || !(isAdmin || OPERATIONS.includes(op))) throw new AgentError("operasi tidak dikenal");
    const scope = OPERATION_SCOPES[op];
    if (scope === undefined) throw new Error(`operasi ${op} tanpa lingkup`);
    const reach = reachOf(ctx, req.spaces);
    legacy = reach.legacy;
    const scoped = enterScope({ ...ctx, ...reach }, scope, req.name, req.to);
    if (admin && isAdmin) return { ok: true, data: await admin.runAdmin(op, req, scoped, actor) };
    // Monitor panel memanggil `list` tiap menit, jadi tidak perlu timer sendiri untuk membuang log lama.
    if (op === "list") admin?.pruneQuietly(ctx);
    const data = await dispatch(op, req, scoped, actor);
    if (MUTATING.has(op)) agentLog(ctx, auditText(op, req), actor);
    return { ok: true, data };
  } catch (error) {
    if (error instanceof NotFoundError && !legacy) return NOT_FOUND;
    const text = error instanceof Error ? error.message : String(error);
    const message = admin === null ? text : admin.maskSecrets(text, request);
    const expected = error instanceof AgentError || error instanceof DeployError || error instanceof RangeError || admin?.isExpected(error);
    if (expected) return { ok: false, error: message };
    agentLog(ctx, `error: ${message}`);
    return { ok: false, error: "kesalahan internal agent" };
  }
}

/**
 * @param {string} op
 * @param {Record<string, unknown>} req
 * @param {ScopedContext} ctx
 * @param {string} actor
 */
async function dispatch(op, req, ctx, actor) {
  const { paths, sys } = ctx;
  switch (op) {
    case "list":
      // The server sees every app, also one whose space cannot be determined.
      return listAppNames(paths)
        .filter((name) => ctx.spaces.includes(null) || ctx.spaces.includes(ownerOf(paths, name)))
        .map((name) => appSummary(ctx, name));

    case "status": {
      const name = requireApp(ctx, req.name);
      const app = appPaths(paths, name);
      const failures = ctx.admin === true ? { failures: readFailures(paths, name).entries.toReversed().map(explain) } : {};
      return { ...appSummary(ctx, name), history: readState(app, name).history.slice(-20), ...failures };
    }

    case "logs": {
      const name = requireApp(ctx, req.name);
      let { unit } = appPaths(paths, name);
      if (req.worker !== undefined && req.worker !== null) {
        const manifest = readActiveManifest(paths, name);
        const worker = isService(manifest) ? manifest.workers.find((w) => w.name === req.worker) : undefined;
        if (worker === undefined) throw new AgentError("worker tidak dikenal");
        unit = workerUnit(name, worker.name);
      }
      const lines = typeof req.lines === "number" && Number.isInteger(req.lines) ? Math.min(Math.max(req.lines, 1), MAX_LOG_LINES) : 200;
      // The journal keeps the lines of an earlier app of this name, which may have been another space's.
      const registered = registeredAt(paths, name);
      if (Number.isNaN(registered) && ctx.space !== MAIN_SPACE && ctx.space !== PANEL_SPACE) return [];
      const since = Number.isNaN(registered) ? [] : [`--since=@${(registered / 1000).toFixed(3)}`];
      const result = sys.run("journalctl", ["-u", unit, "-n", String(lines), "--no-pager", "-o", "json", ...since]);
      return result.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          try {
            const entry = JSON.parse(line);
            const message = Array.isArray(entry.MESSAGE) ? Buffer.from(entry.MESSAGE).toString("utf8") : String(entry.MESSAGE ?? "");
            return {
              time: new Date(Number(entry.__REALTIME_TIMESTAMP) / 1000).toISOString(),
              priority: Number(entry.PRIORITY ?? 6),
              message,
            };
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    }

    case "restart": {
      const name = requireApp(ctx, req.name);
      await restartApp({ ...ctx, name });
      return { restarted: name };
    }

    case "rollback": {
      const name = requireApp(ctx, req.name);
      await rollback({ ...ctx, name });
      return { rolledBack: name };
    }

    case "env-keys": {
      const name = requireApp(ctx, req.name);
      const text = readText(appPaths(paths, name).env);
      const manifest = readActiveManifest(paths, name);
      const required = isService(manifest) ? manifest.required_env : [];
      const locked = [...lockedVariables(paths, name)].map(([key, id]) => [key, { id, name: requireDatabase(paths, id).name }]);
      return { keys: checkEnvFile(text).keys, required, missing: missingEnv(text, required), locked: Object.fromEntries(locked) };
    }

    case "env-set": {
      const name = requireApp(ctx, req.name);
      const key = typeof req.key === "string" ? req.key : "";
      const problem = envValueProblem(key, req.value);
      if (problem !== null) throw new AgentError(problem);
      checkPanelEnv(ctx, name, [key]);
      const value = /** @type {string} */ (req.value);
      const restart = await changeEnv(ctx, { op, name, keys: [key], actor, restart: req.restart === true }, (text) => setEnvValue(text, key, value));
      return restart === null ? { key } : { key, restart };
    }

    case "env-unset": {
      const name = requireApp(ctx, req.name);
      const key = typeof req.key === "string" ? req.key : "";
      checkPanelEnv(ctx, name, [key]);
      const restart = await changeEnv(ctx, { op, name, keys: [key], actor, restart: req.restart === true }, (text) => unsetEnvValue(text, key));
      return restart === null ? { key } : { key, restart };
    }

    case "panel-doors":
      return panelDoorsView(paths, await panelAction(async () => readPanelState(paths)));

    case "panel-domain": {
      if (req.domain !== null && typeof req.domain !== "string") throw new AgentError("domain harus berupa teks atau null");
      const domain = req.domain;
      return panelDoorsView(paths, await panelAction(() => setPanelDomain(ctx, domain)));
    }

    case "panel-access": {
      if (req.off === true) return panelDoorsView(paths, await panelAction(() => setPanelAccess(ctx, null)));
      if (typeof req.teamDomain !== "string" || req.teamDomain.trim() === "") throw new AgentError("teamDomain wajib diisi (misalnya tim.cloudflareaccess.com), atau off: true untuk mematikan Access");
      if (typeof req.aud !== "string" || !AUD_RE.test(req.aud)) throw new AgentError("aud wajib diisi (8–128 karakter: huruf, angka, - atau _)");
      const access = { teamDomain: req.teamDomain, aud: req.aud };
      return panelDoorsView(paths, await panelAction(() => setPanelAccess(ctx, access)));
    }

    case "panel-ip": {
      if (typeof req.open !== "boolean") throw new AgentError("open harus true atau false");
      const open = req.open;
      return panelDoorsView(paths, await panelAction(() => setPanelIpDoor(ctx, open, { fromPanel: true })));
    }

    // Tidak menunggu alamat tunnel: panel membacanya sendiri.
    case "panel-tunnel": {
      if (typeof req.open !== "boolean") throw new AgentError("open harus true atau false");
      const open = req.open;
      return panelDoorsView(paths, await panelAction(() => setPanelTunnel(ctx, open, { fromPanel: true })));
    }

    default:
      throw new AgentError("operasi tidak dikenal");
  }
}
