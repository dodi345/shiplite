// @ts-check
// Operasi agent yang hanya ada di socket admin (/run/shiplite/admin.sock, grup platform-admin: hanya panel). Modul ini
// hanya dimuat dalam mode itu; pemeriksaan permintaan dan jawaban ada di agent.js. Kode 2FA diperiksa panel, bukan di sini.
// Spaces: every operation has a scope in agent.js (OPERATION_SCOPES), checked before its handler. ctx.paths are those of the
// space in ctx.space, so a handler reads connections only through ctx.
//
// Setiap operasi yang mengubah sesuatu dicatat ke journald dengan pelakunya. Private key SSH, token, Secret Access Key,
// kunci berkas cadangan, kunci GitHub App, `code` dan `state` dari GitHub, dan nilai env tidak pernah masuk log atau
// pesan error.
import path from "node:path";
import { AgentError, agentLog, appSummary, buildView, changeEnv, checkPanelEnv, enterScope, requireApp } from "./agent.js";
import { checkManifest, deployHost, registerApp } from "./app-admin.js";
import { BackupError, listBackups } from "./backup.js";
import { backupHeader, backupOverview, disconnectStorage, openStorage, saveStorage, testStoredStorage } from "./backup-admin.js";
import { BackupKeyError } from "./backup-crypto.js";
import { watchBuild, watchBuilds } from "./build-watch.js";
import { CloudflareError } from "./cloudflare.js";
import * as databases from "./db-admin.js";
import { databaseHeader, listDatabaseBackups } from "./db-backup.js";
import { healthReport } from "./db-health.js";
import { testConnection } from "./db-probe.js";
import { readConnection } from "./db-run.js";
import { dnsStatusView, isIpv4, readDnsConfig } from "./dns.js";
import { appCertificates, checkAppDomain, disconnectDns, originPlan, saveDnsConfig, testDnsToken, testStoredToken } from "./dns-admin.js";
import { services, serviceView } from "./db-service.js";
import { setDnsMode } from "./dns-modes.js";
import { runNamedChecks, versionInfo } from "./doctor.js";
import { envValueProblem, setEnvValue, unsetEnvValue } from "./envfile.js";
import { DeployError, RuntimeError } from "./errors.js";
import { disconnectGithub, finishGithub, githubStatus, listRepos, startGithub } from "./github-admin.js";
import { inspectRepo, repoForNewApp, repoProgress, rotateRepoKey } from "./github-setup.js";
import { isSpaceJob, jobScope, listJobs, pruneJobs, readJob, startJob, stopJob, whileIdle } from "./jobs.js";
import { detectIp, PANEL_NAME } from "./panel.js";
import { candidatePhp } from "./php-packages.js";
import { isRegistered, listAppNames } from "./registry.js";
import { readCatalog } from "./runtime.js";
import { latestNodeVersions, listRuntimes } from "./runtime-install.js";
import { planMove } from "./space-admin.js";
import { allowDomain, disallowDomain } from "./space-domains.js";
import { oldestBackup, readSpaceUsage, serverTotals, syncSpaceUnits, trySyncSpaceUnits } from "./space-units.js";
import { allowedDomains, appsOf, createSpace, MAIN_SPACE, ownerOf, PANEL_SPACE, readSpaces, requireActive, setLimits, updateSpace } from "./spaces.js";
import { S3Error } from "./s3.js";
import { CommandError } from "./system.js";

/** @typedef {import("./agent.js").AgentContext} AgentContext */
/** @typedef {import("./agent.js").ScopedContext} ScopedContext */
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
const STORAGE_JOBS = ["backup-now", "backup-verify", "backup-restore", "db-backup", "db-verify", "db-restore", "db-remove"];

/** Running jobs of these types that use the connections of ctx.space; an app that moves uses those of both spaces, and freezing or removing a space all of its own. @param {ScopedContext} ctx @param {import("./jobs.js").JobType[]} types */
const using = ({ space }, types) => (/** @type {import("./jobs.js").JobRecord} */ job) =>
  (job.type === "app-move" && [job.args.from, job.args.to].includes(space)) ||
  (isSpaceJob(job.type) && job.args.space === space) ||
  types.includes(job.type) && (job.space === space || (job.space === PANEL_SPACE && space === MAIN_SPACE));

/** Is this app name in use by another space (or by one that cannot be determined)? @param {ScopedContext} ctx @param {unknown} name */
const isForeign = ({ paths, space }, name) =>
  name === PANEL_NAME ? space !== MAIN_SPACE : typeof name === "string" && isRegistered(paths, name) && ownerOf(paths, name) !== space;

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
 * App origin from the panel. Only the repository id and `separate` are used; the rest is asked from GitHub.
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
  const { repo: found, free } = await repoForNewApp(ctx, name, repo);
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

/** The space of an operation with scope "app" or "space". @param {ScopedContext} ctx */
function spaceName({ space }) {
  if (space === null) throw new Error("operasi tanpa ruang");
  return space;
}

/** @param {import("./spaces.js").SpaceLimits | null} limits */
const limitText = (limits) => (limits === null ? "tanpa batas" : `RAM ${limits.memoryMb} MB, disk ${limits.diskMb} MB`);

/** Test for items about one app: is it an app of ctx.space? @param {ScopedContext} ctx */
function isOwn(ctx) {
  const names = appsOf(ctx.paths, spaceName(ctx));
  return (/** @type {{ app: string }} */ { app }) => names.includes(app);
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

/** What the panel shows of a backup in the storage. @param {{ key: string, size: number, time: number | null }} item */
const backupFile = ({ key, size, time }) => ({ key, file: path.basename(key), at: new Date(/** @type {number} */ (time)).toISOString(), bytes: size });

/** What a job may know but nobody may read later; null = nothing was sent. @param {Request} req @returns {import("./jobs.js").JobSecret | null} */
function secretOf(req) {
  const fileKey = fileKeyOf(req.fileKey);
  const connection = (req.connection ?? null) === null ? null : readConnection(req.connection);
  return fileKey === null && connection === null ? null : { ...(fileKey && { fileKey }), ...(connection && { connection }) };
}

/** What a request about a database says about an app. @param {Request} req @param {string} actor */
function linkOf(req, actor) {
  const { app, variables, replace = false } = req;
  if (typeof replace !== "boolean") throw new AgentError("replace harus true atau false");
  return { app, variables, replace, actor };
}

/**
 * GitHub said no, so asking again soon makes no sense. Not found is no refusal: a log comes later.
 * @param {unknown} error
 */
function isRefusal(error) {
  if (!(error instanceof DeployError)) return false;
  const { code, status = 0 } = /** @type {Partial<import("./github.js").GithubError>} */ (error);
  return status >= 400 && status < 500 && !(code === "not_found" && status === 404);
}

/** @type {Record<string, (ctx: ScopedContext, req: Request, actor: string) => unknown>} */
const HANDLERS = {
  "app-register": async (ctx, req, actor) => {
    const name = textOf(req, "name");
    refusePanel(name);
    if (isForeign(ctx, name)) throw new AgentError("Nama ini sudah dipakai di server");
    if (isRegistered(ctx.paths, name)) throw new AgentError(`aplikasi "${name}" sudah terdaftar`);
    const port = /** @type {number | undefined} */ (req.port ?? undefined); // diperiksa registerApp
    if (req.key !== undefined && typeof req.key !== "boolean") throw new AgentError("key harus true atau false");
    const { origin, audit } = await originOf(ctx, name, req.origin);
    const key = await registerApp(ctx, name, { port, key: req.key, origin, space: spaceName(ctx) });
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
    const key = sent ?? (await deployKey(ctx, await registerApp(ctx, name, { rotateKey: true, space: spaceName(ctx) })));
    agentLog(ctx, `app-rotate-key ${name}`, actor);
    return key;
  },

  "manifest-check": (ctx, req) => {
    const { name } = /** @type {{ name?: unknown }} */ (req.manifest ?? {});
    // The check would suggest the port of that app.
    if (isForeign(ctx, name)) return { problems: ["Nama ini sudah dipakai di server"], port: null, runtime: null };
    return checkManifest(ctx, req.manifest);
  },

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

  "dns-status": async (ctx) => {
    if (readDnsConfig(ctx.paths) === null) return { configured: false };
    const own = isOwn(ctx);
    const { zones, outside, manual, ...view } = await dnsStatusView(ctx);
    const ownZones = zones.map((zone) => ({ ...zone, domains: zone.domains.filter(own) })).filter((zone) => zone.domains.length > 0);
    return { configured: true, ...view, zones: ownZones, outside: outside.filter(own), manual: manual.filter(own) };
  },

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
    const affected = await whileIdle(ctx, using(ctx, DNS_JOBS), () => disconnectDns(ctx));
    agentLog(ctx, `dns-disconnect ${affected.join(", ")}`.trim(), actor);
    return { ok: true, affected };
  },

  // Modenya dipilih sebelum app-nya di-deploy, so any domain that is not related to one of another space (setDnsMode).
  "domain-mode": async (ctx, req, actor) => {
    const domain = textOf(req, "domain");
    const mode = /** @type {import("./dns-modes.js").DnsMode} */ (textOf(req, "mode")); // diperiksa setDnsMode
    await setDnsMode(ctx, domain, mode);
    agentLog(ctx, `domain-mode ${domain} ${mode}`, actor);
    return { domain, mode };
  },

  "domain-check": (ctx, req) => checkAppDomain(ctx, textOf(req, "domain")),

  "app-certificates": (ctx, req) => appCertificates(ctx, requireApp(ctx, req.name)),

  // An open page asks for this. What is stored is the answer when GitHub cannot be asked: builds-watch tells the monitor.
  // `refused`: the panel sends `ask: false` for a while.
  "app-build": async (ctx, req) => {
    const name = requireApp(ctx, req.name);
    let refused = false;
    try {
      if (req.ask !== false) await watchBuild(ctx, name);
    } catch (error) {
      refused = isRefusal(error);
      if (!(error instanceof DeployError)) agentLog(ctx, `error app-build ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
    // GitHub can take a minute, in which the app can be removed or moved.
    return { ...buildView(enterScope(ctx, "app", name), name), refused };
  },

  "builds-watch": (ctx) => watchBuilds(ctx),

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

  "github-repos": async (ctx) => {
    const own = isOwn(ctx);
    return (await listRepos(ctx)).map((repo) => (repo.app === null || own({ app: repo.app }) ? repo : { ...repo, app: null }));
  },

  "github-inspect": (ctx, req) => inspectRepo(ctx, req.repo),

  "github-runs": (ctx, req) => repoProgress(ctx, requireApp(ctx, req.name)),

  "github-disconnect": async (ctx, _req, actor) => {
    const result = await whileIdle(ctx, using(ctx, []), () => disconnectGithub(ctx));
    agentLog(ctx, "github-disconnect", actor);
    return result;
  },

  "backup-status": (ctx) => {
    const overview = backupOverview(ctx);
    if (!overview.configured) return overview;
    const own = isOwn(ctx);
    return { ...overview, apps: overview.apps.filter(({ name }) => own({ app: name })) };
  },

  "backup-list": async (ctx, req) => {
    const name = requireApp(ctx, req.name);
    return (await listBackups(openStorage(ctx), name)).map(backupFile);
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
    await whileIdle(ctx, using(ctx, STORAGE_JOBS), () => disconnectStorage(ctx));
    agentLog(ctx, "backup-disconnect", actor);
    return { ok: true };
  },

  // RAM numbers and counts are for managers (db-overview).
  "db-services": (ctx) => ({ services: services(ctx).map(serviceView) }),

  // A stored database, or a connection that is not stored yet. In a frozen space no app runs, so nothing is reached from it.
  "db-test": (ctx, req) => {
    const space = spaceName(ctx);
    if ((req.id === undefined) === (req.connection === undefined)) throw new AgentError("isi id atau connection, salah satu");
    const connection = req.id === undefined ? readConnection(req.connection) : databases.requireReady(ctx, textOf(req, "id")).connection;
    requireActive(ctx.paths, space);
    return testConnection(ctx, space, connection);
  },

  "db-overview": (ctx) => databases.overview(ctx),

  "db-list": (ctx) => ({ databases: databases.list(ctx) }),

  "db-get": (ctx, req) => databases.get(ctx, textOf(req, "id")),

  "db-name": (ctx, req) => ({ database: databases.realName(ctx, req.engine, textOf(req, "name")) }),

  "db-create": async (ctx, req, actor) => {
    const changed = await databases.createFor(ctx, { engine: req.engine, name: req.name, ...linkOf(req, actor) });
    agentLog(ctx, `db-create ${changed.database.name} (${changed.database.id})`, actor);
    return changed;
  },

  "db-connect": async (ctx, req, actor) => {
    const { name, connection, backup } = req;
    const changed = await databases.connectExisting(ctx, { name, connection, backup, ...linkOf(req, actor) });
    agentLog(ctx, `db-connect ${changed.database.name} (${changed.database.id})`, actor);
    return changed;
  },

  "db-link": async (ctx, req, actor) => {
    const { app, variables, ...opts } = linkOf(req, actor);
    const changed = await databases.link(ctx, textOf(req, "id"), app, variables, opts);
    agentLog(ctx, `db-link ${changed.database.name} (${changed.database.id}) ${app}`, actor);
    return changed;
  },

  "db-unlink": async (ctx, req, actor) => {
    const { keepValues } = req;
    if (typeof keepValues !== "boolean") throw new AgentError("keepValues harus true atau false");
    const app = textOf(req, "app");
    const changed = await databases.unlink(ctx, textOf(req, "id"), app, { keepValues, actor });
    agentLog(ctx, `db-unlink ${changed.database.name} (${changed.database.id}) ${app}`, actor);
    return changed;
  },

  "db-update": async (ctx, req, actor) => {
    const view = await databases.update(ctx, textOf(req, "id"), { name: req.name, backup: req.backup });
    agentLog(ctx, `db-update ${view.name} (${view.id})`, actor);
    return view;
  },

  "db-limit": async (ctx, req, actor) => {
    const view = await databases.limit(ctx, textOf(req, "id"), req.limit);
    agentLog(ctx, `db-limit ${view.name} (${view.id}) ${view.connectionLimit}`, actor);
    return view;
  },

  // The only answer with a password; the panel asks for a 2FA code first.
  "db-reveal": (ctx, req, actor) => {
    const { id, name } = databases.get(ctx, textOf(req, "id"));
    const revealed = databases.reveal(ctx, id);
    agentLog(ctx, `db-reveal ${name} (${id})`, actor);
    return revealed;
  },

  "db-forget": async (ctx, req, actor) => {
    const { id, name } = databases.get(ctx, textOf(req, "id"));
    const left = await databases.forget(ctx, id);
    agentLog(ctx, `db-forget ${name} (${id})`, actor);
    return { ok: true, ...(left !== null && { note: left }) };
  },

  "db-backup-list": async (ctx, req) => (await listDatabaseBackups(ctx, textOf(req, "id"))).map(backupFile),

  "db-backup-header": async (ctx, req) => ({ header: await databaseHeader(ctx, textOf(req, "id"), textOf(req, "key")) }),

  "db-health": (ctx) => healthReport(ctx),

  "runtime-list": async (ctx) => {
    const runtimes = listRuntimes(ctx);
    const majors = runtimes.flatMap(({ spec }) => (spec.lang === "node" && spec.version !== null ? [spec.version] : []));
    const node = majors.length === 0 ? {} : await latestNodeVersions(ctx, majors);
    /** null = tidak diketahui, atau tidak diperbarui lewat Shiplite (Python, Go). @param {import("./runtime.js").RuntimeSpec} spec */
    const latest = ({ lang, version }) => {
      if (version === null) return null;
      if (lang === "node") return node[version] ?? null;
      return lang === "php" ? candidatePhp(ctx, version) : null;
    };
    return {
      installed: runtimes.map(({ spec, full, apps }) => ({ lang: spec.lang, version: spec.version, full, apps, latest: latest(spec) })),
      // Bahasa tanpa versi di runtimes.txt (Go) = satu pilihan tanpa versi.
      available: Object.entries(readCatalog()).flatMap(([lang, versions]) => (versions.length === 0 ? [null] : versions).map((version) => ({ lang, version }))),
    };
  },

  // All a manager sees of other spaces. status: ActiveState in systemd, null = no service (a static site, or not deployed yet).
  // The answer stays a list for the panel, so the totals of the server are in the entry of main.
  "space-list": (ctx) =>
    readSpaces(ctx.paths).map((space) => {
      const names = listAppNames(ctx.paths).filter((name) => ownerOf(ctx.paths, name) === space.id);
      return {
        ...space,
        ...(space.id === MAIN_SPACE ? serverTotals(ctx.paths) : {}),
        allowedDomains: allowedDomains(ctx.paths, space.id),
        lastBackup: oldestBackup(ctx.paths, space.id, names),
        apps: names.map((name) => {
          const { domains, unit, movePending } = appSummary(ctx, name);
          return { name, status: unit?.active ?? null, domains, memory: unit?.memoryBytes ?? null, movePending };
        }),
      };
    }),

  "space-domain-allow": async (ctx, req, actor) => {
    const domain = textOf(req, "domain");
    const space = textOf(req, "space");
    await allowDomain(ctx, domain, space);
    agentLog(ctx, `space-domain-allow ${domain} ${space}`, actor);
    return { domain, space };
  },

  "space-domain-disallow": async (ctx, req, actor) => {
    const domain = textOf(req, "domain");
    const space = textOf(req, "space");
    await disallowDomain(ctx, domain, space);
    agentLog(ctx, `space-domain-disallow ${domain} ${space}`, actor);
    return { domain, space };
  },

  // Names and limits are checked in spaces.js.
  "space-create": async (ctx, req, actor) => {
    const limits = /** @type {import("./spaces.js").SpaceLimits | null} */ (req.limits ?? null);
    const space = await createSpace(ctx, { name: textOf(req, "name"), limits });
    agentLog(ctx, `space-create ${space.id} "${space.name}": ${limitText(space.limits)}`, actor);
    await trySyncSpaceUnits(ctx);
    return space;
  },

  "space-update": async (ctx, req, actor) => {
    const space = await updateSpace(ctx, textOf(req, "space"), { name: textOf(req, "name") });
    agentLog(ctx, `space-update ${space.id} "${space.name}"`, actor);
    await trySyncSpaceUnits(ctx);
    return space;
  },

  "space-limits": async (ctx, req, actor) => {
    const spaces = await setLimits(ctx, req.limits);
    agentLog(ctx, `space-limits ${spaces.map(({ id, limits }) => `${id}: ${limitText(limits)}`).join("; ")}`, actor);
    await syncSpaceUnits(ctx);
    return { ok: true };
  },

  "space-usage": (ctx) => readSpaceUsage(ctx, (id) => ctx.spaces.includes(null) || ctx.spaces.includes(id)),

  // The move itself is the job app-move. The limits of both are in enterScope.
  "space-move-plan": (ctx, req) => planMove(ctx, textOf(req, "name"), textOf(req, "to")),

  // Dicatat ke journald oleh startJob, termasuk isi perintah app-exec.
  "job-start": (ctx, req, actor) => {
    const type = /** @type {import("./jobs.js").JobType} */ (textOf(req, "type"));
    const target = /** @type {string | null} */ (req.name ?? null); // diperiksa startJob
    const { space } = enterScope(ctx, jobScope(type, target, req.args), target, /** @type {{ to?: unknown } | null | undefined} */ (req.args)?.to);
    if (APP_CHANGING_JOBS.has(type)) refusePanel(target);
    return startJob(ctx, { type, target, space, actor, args: req.args, secret: secretOf(req) });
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
 * @param {ScopedContext} ctx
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

/** @param {string} text */
function decodedOrSame(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * Passwords in a request about a database. An address may be one that cannot be read, with an "@" in its password, so
 * every part that could be the password counts.
 * @param {any} connection
 * @returns {unknown[]}
 */
function connectionSecrets(connection) {
  const { password, url } = connection ?? {};
  if (typeof url !== "string") return [password];
  const start = /^[^:]*:\/\/[^:]*:/.exec(url)?.[0].length ?? url.length;
  const rest = url.slice(start, start + MAX_ENV_BYTES);
  const ends = [...rest.matchAll(/@/g)].slice(0, 20).map(({ index }) => rest.slice(0, index));
  const options = [...url.matchAll(/[?&][^?=&]*(?:password|passwd|pwd)=([^&#]*)/gi)].map(([, value = ""]) => value);
  return [password, url, ...[...ends, ...options].flatMap((text) => [text, decodedOrSame(text)])];
}

/**
 * Pengaman terakhir: buang nilai rahasia milik permintaan ini dari sebuah pesan error.
 * @param {string} message
 * @param {unknown} request
 */
export function maskSecrets(message, request) {
  const { token, fileKey, value, values, storage, code, state, connection } = /** @type {Record<string, any>} */ (request ?? {});
  return [token, fileKey, value, code, state, storage?.secretAccessKey, ...connectionSecrets(connection), ...Object.values(values ?? {})]
    .filter((secret) => typeof secret === "string")
    .map((secret) => secret.trim())
    .filter((secret) => secret.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length)
    .reduce((text, secret) => text.replaceAll(secret, "<rahasia>"), message);
}
