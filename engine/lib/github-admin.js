// @ts-check
// The user's GitHub App: connect through a manifest, connection state, repository list, and disconnect.
// Used by the agent and `shiplite check`. The App key exists only in github.json (root, 600) and in this process's
// memory; the panel never receives it or the tokens made from it. The App's client_secret is not stored: it is unused.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DeployError } from "./errors.js";
import { checkApp, createGithub, isId, suspendedError } from "./github.js";
import { withLock } from "./lock.js";
import { appsByRepo } from "./registry.js";
import { appsHere } from "./spaces.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./github.js").Permissions} Permissions */
/** @typedef {import("./github.js").GithubApp} GithubApp */
/**
 * @typedef {object} GithubContext
 * @property {PlatformPaths} paths
 * @property {import("./system.js").System} sys
 * @property {typeof fetch} [fetch] (replaced in tests, like the one below)
 * @property {string} [hostname] default os.hostname()
 */
/** @typedef {{ state: "none" | "not-installed" | "ok" | "broken", app: { name: string, url: string, owner: string } | null, repos: number, problem: string | null }} GithubStatus */

/** Content of GitHub's form for creating an App. @typedef {{ name: string, url: string, redirect_url: string, public: boolean, default_permissions: Permissions }} AppManifest */

const HOMEPAGE = "https://github.com/dodi345/shiplite";
/** The App's permissions; working tokens always ask for fewer (withRepoToken). @type {Permissions} */
const APP_PERMISSIONS = { contents: "write", workflows: "write", secrets: "write", pull_requests: "write", actions: "read", metadata: "read" };
/** @type {Permissions} */
const READ_METADATA = { metadata: "read" };
/** GitHub's limit for App names. */
const MAX_APP_NAME = 34;
const MAX_REPOS = 1000;
/** Same as the lifetime of GitHub's one-time code. */
const STATE_MS = 60 * 60_000;
const STATE_RE = /^[\w-]{43}$/;
/** Only characters that encoding leaves unchanged, so masking also recognises the code inside an address. */
const CODE_RE = /^[\w.~-]{16,256}$/;
/** GitHub account or organisation name. */
const OWNER_RE = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
const LOCK_WAIT_MS = 10_000;
const MAX_FILE_BYTES = 64 * 1024;

/** @param {string} text */
const sha256 = (text) => crypto.createHash("sha256").update(text).digest();

/**
 * Regular files only: symlinks are not followed and FIFOs are not waited on.
 * @param {string} file
 * @returns {string | null} null = not there
 */
function readPrivate(file) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd;
  try {
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error("bukan berkas biasa atau terlalu besar");
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** Temporary file next to the target. Fixed name, so a dead process's leftover is overwritten or deleted. @param {string} file */
const besides = (file) => `${file}.tmp`;

/** Root 600, written in full, then moved. Called inside githubLock. @param {string} file @param {unknown} value */
function writePrivate(file, value) {
  const tmp = besides(file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.rmSync(tmp, { force: true });
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx", flush: true });
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * @template T
 * @param {GithubContext} ctx
 * @param {() => T} fn
 */
function locked({ paths, sys }, fn) {
  fs.mkdirSync(path.dirname(paths.githubLock), { recursive: true, mode: 0o700 });
  const busy = () => "sambungan GitHub sedang diubah proses lain; coba lagi nanti";
  return withLock(paths.githubLock, "github", { sys, waitMs: LOCK_WAIT_MS, busy }, async () => fn());
}

/**
 * @param {PlatformPaths} paths
 * @returns {GithubApp | null} null = not connected yet
 * @throws {DeployError} broken file; the message does not hold its content
 */
function readGithubConfig(paths) {
  try {
    const text = readPrivate(paths.githubConfig);
    return text === null ? null : checkApp(JSON.parse(text));
  } catch {
    throw new DeployError(`${paths.githubConfig} rusak; putuskan lalu hubungkan lagi GitHub`);
  }
}

/** Does this space have a GitHub App? @param {PlatformPaths} paths @throws {DeployError} the file is broken; names its path */
export const hasGithub = (paths) => readGithubConfig(paths) !== null;

/** @param {GithubContext} ctx */
const githubOf = (ctx) => createGithub({ fetch: ctx.fetch, now: ctx.sys.now });

// ---- Connecting ------------------------------------------------------------------------------

/**
 * App name "Shiplite <server> <suffix>". App names are unique across all of GitHub, hence the random suffix.
 * @param {string} hostname
 * @param {string} suffix
 */
export function appName(hostname, suffix) {
  const room = MAX_APP_NAME - `Shiplite  ${suffix}`.length;
  const server = (hostname.split(".")[0] ?? "").replace(/[^a-z\d]+/gi, "-").replace(/^-/, "").slice(0, room).replace(/-$/, "");
  return `Shiplite ${server || "server"} ${suffix}`;
}

/** Panel address to which GitHub sends the browser back. @param {unknown} value */
function checkReturnUrl(value) {
  const url = typeof value === "string" && value.length <= 500 ? URL.parse(value) : null;
  const local = url?.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  if (url === null || !(url.protocol === "https:" || local) || url.username || url.password || url.search || url.hash) {
    throw new DeployError("returnUrl harus alamat https, atau http://localhost dan http://127.0.0.1");
  }
  return url.href;
}

/**
 * Prepare the form that creates the App. Only the hash of `state` is stored; a new request replaces the previous one.
 * Refused while an App is connected: replacing it would go unnoticed, so it has to be disconnected first.
 * @param {GithubContext} ctx
 * @param {{ owner?: unknown, returnUrl: unknown }} input owner: organisation, null = personal account
 * @returns {Promise<{ action: string, manifest: AppManifest, state: string, expiresAt: string }>}
 */
export async function startGithub(ctx, { owner = null, returnUrl }) {
  if (owner !== null && (typeof owner !== "string" || !OWNER_RE.test(owner))) throw new DeployError("nama akun atau organisasi GitHub tidak valid");
  const manifest = {
    name: appName(ctx.hostname ?? os.hostname(), crypto.randomBytes(2).toString("hex")),
    url: HOMEPAGE,
    redirect_url: checkReturnUrl(returnUrl),
    public: false,
    default_permissions: APP_PERMISSIONS,
  };
  const state = crypto.randomBytes(32).toString("base64url");
  const expiresAt = ctx.sys.now().getTime() + STATE_MS;
  await locked(ctx, () => {
    const connected = readGithubConfig(ctx.paths);
    if (connected !== null) throw new DeployError(`GitHub sudah terhubung melalui GitHub App "${connected.name}" milik ${connected.owner}. Putuskan sambungan itu dahulu di Sambungan › GitHub`);
    writePrivate(ctx.paths.githubPending, { hash: sha256(state).toString("hex"), expiresAt, owner });
  });
  const settings = owner === null ? "settings" : `organizations/${owner}/settings`;
  return { action: `https://github.com/${settings}/apps/new?state=${state}`, manifest, state, expiresAt: new Date(expiresAt).toISOString() };
}

/**
 * owner: the organisation asked for, null = personal account; claimed: already used by one github-finish
 * @typedef {{ hash: string, expiresAt: number, owner: string | null, claimed?: true }} Pending
 */

/** @param {PlatformPaths} paths @returns {Pending | null} null = not there, or broken */
function readPending(paths) {
  try {
    const { hash, expiresAt, owner, claimed } = JSON.parse(readPrivate(paths.githubPending) ?? "null");
    if (!/^[0-9a-f]{64}$/.test(hash) || !Number.isSafeInteger(expiresAt) || !(owner === null || (typeof owner === "string" && OWNER_RE.test(owner)))) return null;
    return { hash, expiresAt, owner, ...(claimed === undefined ? {} : { claimed: true }) };
  } catch {
    return null;
  }
}

/** @param {Pending | null} pending @param {string} state */
const matches = (pending, state) => pending !== null && crypto.timingSafeEqual(sha256(state), Buffer.from(pending.hash, "hex"));

/**
 * Use the waiting `state`, once. A wrong one does not use it up: anyone can open the callback address with a made-up
 * `state`. A used one is marked, not deleted, so storeApp knows whether this connection still applies.
 * @param {GithubContext} ctx
 * @param {unknown} state
 * @returns {string} the valid state
 */
function claimState({ paths, sys }, state) {
  let pending = readPending(paths);
  if (pending !== null && sys.now().getTime() >= pending.expiresAt) {
    fs.rmSync(paths.githubPending, { force: true });
    pending = null;
  }
  if (pending === null || pending.claimed || typeof state !== "string" || !STATE_RE.test(state) || !matches(pending, state)) {
    throw new DeployError("sambungan ini tidak dikenal, sudah dipakai, atau sudah kedaluwarsa; mulai lagi dari Sambungan › GitHub");
  }
  writePrivate(paths.githubPending, { ...pending, claimed: true });
  return state;
}

/**
 * Store the new App, unless the connection was disconnected or restarted while waiting for GitHub: github-start
 * replaces the `state` file, and github-disconnect deletes it. Whoever holds the panel also chooses the `code`, so the
 * App must belong to the account that was asked for, and never replaces a connected one. On a personal account the name
 * was not asked, so only the kind of account can be compared.
 * @param {PlatformPaths} paths
 * @param {string} state
 * @param {GithubApp} app
 */
function storeApp(paths, state, app) {
  const pending = readPending(paths);
  const refuse = (/** @type {string} */ reason) => {
    throw new DeployError(`${reason}; GitHub App "${app.name}" sudah dibuat di GitHub dan dapat dihapus di ${settingsUrl(app)}`);
  };
  if (!pending?.claimed || !matches(pending, state)) return refuse("sambungan ini dibatalkan karena diputus atau dimulai ulang");
  const { owner } = pending;
  if (owner === null ? app.organization : !app.organization || app.owner.toLowerCase() !== owner.toLowerCase()) {
    refuse(`sambungan ini ditolak karena GitHub App itu milik ${app.owner}, sedangkan yang diminta ${owner === null ? "akun pribadi" : `organisasi ${owner}`}`);
  }
  let connected;
  try {
    connected = readGithubConfig(paths);
  } catch (error) {
    if (!(error instanceof DeployError)) throw error;
    refuse(error.message);
  }
  if (connected) refuse(`sambungan ini ditolak karena GitHub App "${connected.name}" masih terhubung; putuskan dahulu di Sambungan › GitHub`);
  writePrivate(paths.githubConfig, app);
  fs.rmSync(paths.githubPending, { force: true });
}

/**
 * Exchange GitHub's code for the App, then store it. `state` is used up before GitHub is contacted, so a failure after
 * that means starting over.
 * @param {GithubContext} ctx
 * @param {{ code: unknown, state: unknown }} input
 * @param {(app: GithubApp) => void} [stored] called once the App is stored, for the journal
 * @returns {Promise<GithubStatus>}
 */
export async function finishGithub(ctx, { code, state }, stored = () => {}) {
  if (typeof code !== "string" || !CODE_RE.test(code)) throw new DeployError("kode dari GitHub tidak valid");
  const github = githubOf(ctx);
  const claimed = await locked(ctx, () => claimState(ctx, state));
  const app = await github.convertManifest(code);
  await locked(ctx, () => storeApp(ctx.paths, claimed, app));
  stored(app);
  return githubStatus(ctx);
}

/** GitHub page where the owner can delete the App. @param {GithubApp} app */
function settingsUrl({ organization, owner, slug }) {
  return `https://github.com/${organization ? `organizations/${owner}/settings` : "settings"}/apps/${slug}/advanced`;
}

/**
 * Delete the App key and the waiting `state` from this server. Only its owner can delete the App itself, on GitHub.
 * @param {GithubContext} ctx
 * @returns {Promise<{ settingsUrl: string | null }>} null = not connected, or the file is broken
 */
export function disconnectGithub(ctx) {
  const { githubConfig, githubPending } = ctx.paths;
  return locked(ctx, () => {
    let app = null;
    try {
      app = readGithubConfig(ctx.paths);
    } catch (error) {
      if (!(error instanceof DeployError)) throw error;
    }
    for (const file of [githubConfig, besides(githubConfig), githubPending, besides(githubPending)]) fs.rmSync(file, { force: true });
    return { settingsUrl: app === null ? null : settingsUrl(app) };
  });
}

// ---- Using the connection --------------------------------------------------------------------

/**
 * The installation on the App owner's account. Matched by account ID, which survives a rename (someone else can take
 * the old name); by name only when GitHub gives no ID.
 * @param {GithubApp} app
 * @param {import("./github.js").Installation} installation
 */
function isOwn({ owner, ownerId }, { accountId, login }) {
  return login !== "" && (ownerId === null ? login.toLowerCase() === owner.toLowerCase() : accountId === ownerId);
}

/**
 * App client and its installation on the owner's account (at most one per account); null = not installed yet.
 * @param {GithubContext} ctx
 * @param {GithubApp} app
 */
async function openApp(ctx, app) {
  const github = githubOf(ctx);
  const client = github.app(app.privateKey, app.id);
  const own = (await client.installations()).find((installation) => isOwn(app, installation)) ?? null;
  if (own?.suspended) throw suspendedError();
  return { github, client, installation: own?.id ?? null };
}

/** Like openApp, for operations that need an installed App. @param {GithubContext} ctx */
async function openInstalledApp(ctx) {
  const app = readGithubConfig(ctx.paths);
  if (app === null) throw new DeployError("GitHub belum dihubungkan (panel: Sambungan › GitHub)");
  const { github, client, installation } = await openApp(ctx, app);
  if (installation === null) throw new DeployError(`GitHub App ${app.name} belum dipasang; pasang dan pilih repositorinya di GitHub`);
  return { github, client, installation };
}

/**
 * Asked from GitHub every time. Any problem becomes "broken" with its cause.
 * @param {GithubContext} ctx
 * @returns {Promise<GithubStatus>}
 */
export async function githubStatus(ctx) {
  /** @type {GithubStatus["app"]} */
  let view = null;
  try {
    const app = readGithubConfig(ctx.paths);
    if (app === null) return { state: "none", app: null, repos: 0, problem: null };
    view = { name: app.name, url: app.url, owner: app.owner };
    const { github, client, installation } = await openApp(ctx, app);
    if (installation === null) return { state: "not-installed", app: view, repos: 0, problem: null };
    const repos = await github.installation(await client.token(installation, READ_METADATA)).countRepos();
    return { state: "ok", app: view, repos, problem: null };
  } catch (error) {
    if (!(error instanceof DeployError)) throw error;
    return { state: "broken", app: view, repos: 0, problem: error.message };
  }
}

/**
 * Repositories the owner allowed, at most 1,000. apps = the applications of this space already bound to that repository.
 * @param {GithubContext} ctx
 * @returns {Promise<(import("./github.js").GithubRepo & { apps: string[] })[]>}
 */
export async function listRepos(ctx) {
  const { github, client, installation } = await openInstalledApp(ctx);
  const repos = await github.installation(await client.token(installation, READ_METADATA)).listRepos(MAX_REPOS);
  const apps = appsByRepo(ctx.paths);
  const own = appsHere(ctx.paths);
  return repos.map((repo) => ({ ...repo, apps: (apps.get(repo.id) ?? []).filter((app) => own.includes(app)) }));
}

/**
 * @template T
 * @param {GithubContext} ctx
 * @param {Permissions} permissions
 * @param {number | undefined} repoId
 * @param {(client: import("./github.js").RepoClient) => T | Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withToken(ctx, permissions, repoId, fn) {
  const levels = Object.values(permissions ?? {});
  if (levels.length === 0 || !levels.every((level) => level === "read" || level === "write")) throw new DeployError("izin token tidak valid");
  const { github, client, installation } = await openInstalledApp(ctx);
  return fn(github.installation(await client.token(installation, permissions, repoId)));
}

/**
 * Run fn with a client whose token is valid for one repository and those permissions only. The token stays in memory.
 * @template T
 * @param {GithubContext} ctx
 * @param {number} repoId
 * @param {Permissions} permissions
 * @param {(client: import("./github.js").RepoClient) => T | Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withRepoToken(ctx, repoId, permissions, fn) {
  if (!isId(repoId)) throw new DeployError("ID repositori tidak valid");
  return withToken(ctx, permissions, repoId, fn);
}

/**
 * Like withRepoToken, but for all repositories the owner allowed: one token for work that looks at every app of a space.
 * @template T
 * @param {GithubContext} ctx
 * @param {Permissions} permissions
 * @param {(client: import("./github.js").RepoClient) => T | Promise<T>} fn
 * @returns {Promise<T>}
 */
export const withInstallationToken = (ctx, permissions, fn) => withToken(ctx, permissions, undefined, fn);
