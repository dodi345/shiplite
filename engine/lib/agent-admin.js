// @ts-check
// Operasi agent yang hanya ada di socket admin (/run/shiplite/admin.sock, grup platform-admin: hanya panel). Modul ini
// hanya dimuat dalam mode itu; pemeriksaan permintaan dan jawaban ada di agent.js. Kode 2FA diperiksa panel, bukan di sini.
//
// Setiap operasi yang mengubah sesuatu dicatat ke journald dengan pelakunya. Private key SSH, token, Secret Access Key,
// kunci berkas cadangan, kunci GitHub App, `code` dan `state` dari GitHub, dan nilai env tidak pernah masuk log atau
// pesan error.
import path from "node:path";
import { AgentError, agentLog, changeEnv, checkPanelEnv, requireApp } from "./agent.js";
import { checkManifest, deployHost, registerApp } from "./app-admin.js";
import { BackupError, listBackups } from "./backup.js";
import { backupHeader, backupOverview, disconnectStorage, openStorage, saveStorage, testStoredStorage } from "./backup-admin.js";
import { BackupKeyError } from "./backup-crypto.js";
import { CloudflareError } from "./cloudflare.js";
import { dnsStatusView, isIpv4, readDnsConfig } from "./dns.js";
import { checkAppDomain, disconnectDns, originPlan, saveDnsConfig, testDnsToken, testStoredToken } from "./dns-admin.js";
import { setDnsMode } from "./dns-modes.js";
import { runNamedChecks, versionInfo } from "./doctor.js";
import { envValueProblem, setEnvValue, unsetEnvValue } from "./envfile.js";
import { DeployError, RuntimeError } from "./errors.js";
import { disconnectGithub, finishGithub, githubStatus, listRepos, startGithub } from "./github-admin.js";
import { inspectRepo, repoForNewApp, repoProgress, rotateRepoKey } from "./github-setup.js";
import { listJobs, pruneJobs, readJob, startJob, stopJob, whileIdle } from "./jobs.js";
import { detectIp, PANEL_NAME } from "./panel.js";
import { isRegistered } from "./registry.js";
import { readCatalog } from "./runtime.js";
import { latestNodeVersions, listRuntimes } from "./runtime-install.js";
import { PHP_BUILDS } from "./runtime-sources.js";
import { S3Error } from "./s3.js";
import { CommandError } from "./system.js";

/** @typedef {import("./agent.js").AgentContext} AgentContext */
/** @typedef {Record<string, unknown>} Request */

const MAX_ENV_NAMES = 200;
/** Jumlah byte nama + nilai dalam satu env-set-many. */
const MAX_ENV_BYTES = 32 * 1024;
const FILE_KEY_BYTES = 32;
/** Nilai yang lebih pendek terlalu umum untuk disamarkan (mis. "1", "true"). */
const MIN_SECRET_LENGTH = 6;
/** Pekerjaan yang mengubah atau menjalankan kode app: tidak untuk panel. */
const APP_CHANGING_JOBS = new Set(["app-remove", "app-exec", "backup-restore", "github-setup"]);
/** Pekerjaan yang memakai token Cloudflare, dan yang memakai kredensial penyimpanan. @type {import("./jobs.js").JobType[]} */
const DNS_JOBS = ["dns-sync", "dns-origin", "app-remove"];
/** @type {import("./jobs.js").JobType[]} */
const STORAGE_JOBS = ["backup-now", "backup-verify", "backup-restore"];

/** @param {unknown} name */
function refusePanel(name) {
  if (name === PANEL_NAME) throw new AgentError(`aplikasi "${PANEL_NAME}" diurus oleh Shiplite dan tidak dapat diubah dari sini`);
}

/**
 * New deployment key and the values for its GitHub secrets. The private key exists only in this answer; it is absent when
 * no key has been created yet.
 * @param {AgentContext} ctx
 * @param {Awaited<ReturnType<typeof registerApp>>} key
 */
async function deployKey(ctx, { name, privateKey, hostKey, port }) {
  return { name, ...(privateKey === "" ? {} : { privateKey }), hostKey, host: await deployHost(ctx), port };
}

/** A repository in the journal, by the id and name GitHub gave. @param {import("./registry.js").AppRepo} repo */
const repoText = ({ id, fullName }) => `repositori ${id} ${fullName}`;

/**
 * App origin from the panel. Only the repository id is used; the rest is asked from GitHub.
 * @param {AgentContext} ctx
 * @param {string} name
 * @param {unknown} input
 * @returns {Promise<{ origin?: Partial<import("./registry.js").AppOrigin>, audit: string }>} audit: the repository, for the journal
 */
async function originOf(ctx, name, input) {
  if (input === undefined || input === null) return { audit: "" };
  if (typeof input !== "object" || Array.isArray(input)) throw new AgentError("origin harus berupa objek");
  const { language, framework, repo = null } = /** @type {Record<string, any>} */ (input);
  // registerApp checks language and framework.
  if (repo === null) return { origin: { language, framework, repo: null }, audit: "" };
  const { repo: found, free } = await repoForNewApp(ctx, name, repo.id);
  const audit = `: ${repoText(found)}${free ? "" : ", belum dihubungkan karena sudah memiliki secret DEPLOY_*"}`;
  return { origin: { language, framework, repo: free ? found : null }, audit };
}

/**
 * Pasangan nama dan nilai yang semuanya sah; pesan kesalahan hanya menyebut nama variabelnya.
 * @param {unknown} input
 * @returns {[string, string][]}
 */
function envEntries(input) {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new AgentError("values harus berupa objek nama dan nilai");
  const entries = Object.entries(input);
  if (entries.length < 1 || entries.length > MAX_ENV_NAMES) throw new AgentError(`isi 1 sampai ${MAX_ENV_NAMES} variabel`);
  let bytes = 0;
  for (const [key, value] of entries) {
    // Sah sebagai nama env, tetapi mudah hilang diam-diam di kode yang menyimpannya di objek biasa.
    if (key === "prototype" || key in Object.prototype) throw new AgentError(`nama variabel ${key} tidak dapat dipakai`);
    const problem = envValueProblem(key, value);
    if (problem !== null) throw new AgentError(problem);
    bytes += Buffer.byteLength(key) + Buffer.byteLength(value);
  }
  if (bytes > MAX_ENV_BYTES) throw new AgentError(`jumlah seluruh variabel paling besar ${MAX_ENV_BYTES / 1024} KB`);
  return entries;
}

/** IP server yang sudah tersimpan; config yang rusak dianggap belum ada, supaya bisa ditimpa. @param {AgentContext} ctx */
function storedOriginIp(ctx) {
  try {
    return readDnsConfig(ctx.paths)?.originIp ?? null;
  } catch {
    return null;
  }
}

/** @param {unknown} value @returns {Buffer | null} null = tidak dikirim */
function fileKeyOf(value) {
  if (value === undefined || value === null) return null;
  const raw = typeof value === "string" ? Buffer.from(value, "base64url") : null;
  // Dibandingkan kembali: Buffer.from membuang karakter yang bukan base64url tanpa memberi tahu.
  if (raw?.length !== FILE_KEY_BYTES || raw.toString("base64url") !== value) {
    throw new AgentError(`kunci berkas cadangan harus ${FILE_KEY_BYTES} byte dalam base64url`);
  }
  return raw;
}

/** @param {Request} req @param {string} field */
function textOf(req, field) {
  const value = req[field];
  if (typeof value !== "string" || value === "") throw new AgentError(`${field} wajib diisi`);
  return value;
}

/** @type {Record<string, (ctx: AgentContext, req: Request, actor: string) => unknown>} */
const HANDLERS = {
  "app-register": async (ctx, req, actor) => {
    const name = textOf(req, "name");
    refusePanel(name);
    if (isRegistered(ctx.paths, name)) throw new AgentError(`aplikasi "${name}" sudah terdaftar`);
    const port = /** @type {number | undefined} */ (req.port ?? undefined); // diperiksa registerApp
    if (req.key !== undefined && typeof req.key !== "boolean") throw new AgentError("key harus true atau false");
    const { origin, audit } = await originOf(ctx, name, req.origin);
    const key = await registerApp(ctx, name, { port, key: req.key, origin });
    agentLog(ctx, `app-register ${name}${audit}`, actor);
    return deployKey(ctx, key);
  },

  "app-rotate-key": async (ctx, req, actor) => {
    refusePanel(req.name);
    // registerApp dengan rotateKey mendaftarkan app yang belum ada.
    const name = requireApp(ctx, req.name);
    // App bound to a repository: the new key goes straight to its GitHub secrets, not through the panel.
    // Logged before it is sent: GitHub may hold the key even when the rotation fails afterwards.
    const sent = await rotateRepoKey(ctx, name, (repo) => agentLog(ctx, `app-rotate-key ${name}: mengirim kunci ke ${repoText(repo)}`, actor));
    const key = sent ?? (await deployKey(ctx, await registerApp(ctx, name, { rotateKey: true })));
    agentLog(ctx, `app-rotate-key ${name}`, actor);
    return key;
  },

  "manifest-check": (ctx, req) => checkManifest(ctx, req.manifest),

  "env-set-many": async (ctx, req, actor) => {
    const name = requireApp(ctx, req.name);
    const entries = envEntries(req.values);
    const saved = entries.map(([key]) => key);
    checkPanelEnv(ctx, name, saved);
    // Panel menganggap teks kosong sama dengan tidak diisi; untuk app lain keduanya bisa berbeda arti.
    const apply = (/** @type {string} */ text, /** @type {[string, string]} */ [key, value]) =>
      name === PANEL_NAME && value === "" ? unsetEnvValue(text, key) : setEnvValue(text, key, value);
    const restart = await changeEnv(ctx, { op: "env-set-many", name, keys: saved, actor, restart: true }, (text) => entries.reduce(apply, text));
    agentLog(ctx, `env-set-many ${name} ${saved.join(", ")}`, actor);
    return { saved, restart };
  },

  checks: async (ctx) => (await runNamedChecks(ctx)).map(({ name, check }) => ({ name, ...check })),

  version: (ctx) => versionInfo(ctx),

  "dns-status": async (ctx) => (readDnsConfig(ctx.paths) === null ? { configured: false } : { configured: true, ...(await dnsStatusView(ctx)) }),

  "dns-setup": async (ctx, req, actor) => {
    const apiToken = textOf(req, "token").trim();
    const given = req.originIp ?? null;
    if (given !== null && (typeof given !== "string" || !isIpv4(given))) throw new AgentError("originIp harus berupa alamat IPv4");
    const zones = await testDnsToken(ctx, apiToken);
    const originIp = given ?? storedOriginIp(ctx) ?? (await detectIp(ctx));
    await saveDnsConfig(ctx, { apiToken, originIp });
    agentLog(ctx, "dns-setup", actor);
    return { zones, originIp };
  },

  "dns-origin-plan": (ctx) => originPlan(ctx),

  "dns-test": (ctx) => testStoredToken(ctx),

  "dns-disconnect": async (ctx, _req, actor) => {
    const affected = await whileIdle(ctx, DNS_JOBS, () => disconnectDns(ctx));
    agentLog(ctx, `dns-disconnect ${affected.join(", ")}`.trim(), actor);
    return { ok: true, affected };
  },

  // Domain apa pun: modenya dipilih sebelum app-nya di-deploy.
  "domain-mode": async (ctx, req, actor) => {
    const domain = textOf(req, "domain");
    const mode = /** @type {import("./dns-modes.js").DnsMode} */ (textOf(req, "mode")); // diperiksa setDnsMode
    await setDnsMode(ctx, domain, mode);
    agentLog(ctx, `domain-mode ${domain} ${mode}`, actor);
    return { domain, mode };
  },

  "domain-check": (ctx, req) => checkAppDomain(ctx, textOf(req, "domain")),

  // Isinya diperiksa di github-admin.js. `state` di jawaban ini hanya untuk formulir ke GitHub.
  "github-start": async (ctx, req, actor) => {
    const started = await startGithub(ctx, { owner: req.owner, returnUrl: req.returnUrl });
    agentLog(ctx, "github-start", actor);
    return started;
  },

  "github-finish": (ctx, req, actor) => {
    return finishGithub(ctx, { code: req.code, state: req.state }, ({ id, slug, owner }) => agentLog(ctx, `github-finish App ${id} ${slug} milik ${owner}`, actor));
  },

  "github-status": (ctx) => githubStatus(ctx),

  "github-repos": (ctx) => listRepos(ctx),

  "github-inspect": (ctx, req) => inspectRepo(ctx, req.repo),

  "github-runs": (ctx, req) => repoProgress(ctx, requireApp(ctx, req.name)),

  "github-disconnect": async (ctx, _req, actor) => {
    const result = await disconnectGithub(ctx);
    agentLog(ctx, "github-disconnect", actor);
    return result;
  },

  "backup-status": (ctx) => backupOverview(ctx),

  "backup-list": async (ctx, req) => {
    const name = requireApp(ctx, req.name);
    return (await listBackups(openStorage(ctx), name)).map(({ key, size, time }) => ({
      key,
      file: path.basename(key),
      at: new Date(/** @type {number} */ (time)).toISOString(),
      bytes: size,
    }));
  },

  "backup-header": async (ctx, req) => ({ header: await backupHeader(ctx, requireApp(ctx, req.name), textOf(req, "key")) }),

  "backup-setup": async (ctx, req, actor) => {
    const { storage, publicKey } = req;
    if (typeof storage !== "object" || storage === null) throw new AgentError("storage wajib diisi");
    if (publicKey !== null && typeof publicKey !== "string") throw new AgentError("publicKey harus berupa teks atau null");
    await saveStorage(ctx, /** @type {import("./backup-admin.js").Storage} */ (storage), publicKey); // isinya diperiksa di sana
    agentLog(ctx, "backup-setup", actor);
    return { ok: true };
  },

  "backup-test": (ctx) => testStoredStorage(ctx),

  "backup-disconnect": async (ctx, _req, actor) => {
    await whileIdle(ctx, STORAGE_JOBS, () => disconnectStorage(ctx));
    agentLog(ctx, "backup-disconnect", actor);
    return { ok: true };
  },

  "runtime-list": async (ctx) => {
    const runtimes = listRuntimes(ctx);
    const majors = runtimes.flatMap(({ spec }) => (spec.lang === "node" && spec.version !== null ? [spec.version] : []));
    const node = majors.length === 0 ? {} : await latestNodeVersions(ctx, majors);
    /** null = tidak diketahui, atau tidak diperbarui lewat Shiplite (Python, Go). @param {import("./runtime.js").RuntimeSpec} spec */
    const latest = ({ lang, version }) => {
      if (version === null) return null;
      if (lang === "node") return node[version] ?? null;
      return lang === "php" ? (PHP_BUILDS[version]?.full ?? null) : null;
    };
    return {
      installed: runtimes.map(({ spec, full, apps }) => ({ lang: spec.lang, version: spec.version, full, apps, latest: latest(spec) })),
      // Bahasa tanpa versi di runtimes.txt (Go) = satu pilihan tanpa versi.
      available: Object.entries(readCatalog()).flatMap(([lang, versions]) => (versions.length === 0 ? [null] : versions).map((version) => ({ lang, version }))),
    };
  },

  // Dicatat ke journald oleh startJob, termasuk isi perintah app-exec.
  "job-start": (ctx, req, actor) => {
    const type = /** @type {import("./jobs.js").JobType} */ (textOf(req, "type"));
    if (APP_CHANGING_JOBS.has(type)) refusePanel(req.name);
    const target = /** @type {string | null} */ (req.name ?? null); // diperiksa startJob
    return startJob(ctx, { type, target, actor, args: req.args, secret: fileKeyOf(req.fileKey) });
  },

  "job-list": (ctx) => listJobs(ctx),

  "job-get": (ctx, req) => readJob(ctx, textOf(req, "id"), /** @type {number | undefined} */ (req.offset ?? undefined)),

  "job-stop": (ctx, req, actor) => {
    const job = stopJob(ctx, textOf(req, "id"));
    agentLog(ctx, `job-stop ${job.id}`, actor);
    return job;
  },
};

export const ADMIN_OPERATIONS = Object.keys(HANDLERS);

/**
 * @param {string} op salah satu ADMIN_OPERATIONS
 * @param {Request} req
 * @param {AgentContext} ctx
 * @param {string} actor sudah dibersihkan
 * @returns {Promise<any>}
 */
export async function runAdmin(op, req, ctx, actor) {
  return HANDLERS[op]?.(ctx, req, actor);
}

/** Buang log perintah app yang lewat 24 jam; kegagalannya tidak boleh mengganggu `list`. @param {AgentContext} ctx */
export function pruneQuietly(ctx) {
  try {
    pruneJobs(ctx);
  } catch (error) {
    agentLog(ctx, `pekerjaan lama tidak dapat dipangkas: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Kegagalan yang alasannya berguna bagi pemilik; selain ini jawabannya teks umum. @param {unknown} error */
export const isExpected = (error) =>
  [DeployError, RuntimeError, BackupError, BackupKeyError, S3Error, CloudflareError, CommandError].some((type) => error instanceof type);

/**
 * Pengaman terakhir: buang nilai rahasia milik permintaan ini dari sebuah pesan error.
 * @param {string} message
 * @param {unknown} request
 */
export function maskSecrets(message, request) {
  const { token, fileKey, value, values, storage, code, state } = /** @type {Record<string, any>} */ (request ?? {});
  return [token, fileKey, value, code, state, storage?.secretAccessKey, ...Object.values(values ?? {})]
    .filter((secret) => typeof secret === "string")
    .map((secret) => secret.trim())
    .filter((secret) => secret.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length)
    .reduce((text, secret) => text.replaceAll(secret, "<rahasia>"), message);
}
