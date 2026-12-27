// @ts-check
// The GitHub repository of an app: inspect it, bind it, store the deployment secrets, open a pull request with
// deploy.json and the workflow, then follow the result. The connection to GitHub itself lives in github-admin.js.
//
// Repository contents, file names, and panel requests are untrusted. All that can be written to GitHub from here is two
// files per app on the shiplite/setup branch, one pull request, and the DEPLOY_* secrets. The default branch is never
// changed and no branch is ever force-pushed. The private key exists only in memory and in the sealed secret.
import crypto from "node:crypto";
import fs from "node:fs";
import { appPort, callerWorkflow, checkManifest, checkRepoFree, deployHost, sshPort } from "./app-admin.js";
import { APP_LOCK_WAIT_MS, withAppLock } from "./deploy.js";
import { detect, filesToRead, readManifest } from "./detect.js";
import { appFolders, foundApps, inTree, servedFolder } from "./detect-apps.js";
import { listed, maxBytes, warn } from "./detect-repo.js";
import { DeployError } from "./errors.js";
import { checkRepo, GithubError, githubUrl, isId, oneLine, unknownAnswer } from "./github.js";
import { listRepos, withRepoToken } from "./github-admin.js";
import { addAppKey, dropAppKey, generateAppKey, hostKeyValue, keepOnlyAppKey, KeyReplacedError, withKeysLock } from "./keys.js";
import { appsByRepo, passOnSetup, readAppOrigin, readSetupRecord, registeredAt, sharedSetup, writeAppOrigin, writeSetupRecord } from "./registry.js";
import { appWorkflow, repoFiles } from "./repo-files.js";
import { inSpaceOf } from "./spaces.js";
import { readCatalog } from "./runtime.js";
import { sealSecret } from "./sealed-box.js";
import { withLock } from "./lock.js";
import { DOMAIN_RE, NAME_RE } from "./manifest.js";

/** @typedef {import("./github.js").RepoClient} RepoClient */
/** @typedef {import("./github.js").Permissions} Permissions */
/** @typedef {import("./registry.js").AppRepo} AppRepo */
/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./github-admin.js").GithubContext & { detectIp?: () => Promise<string> }} SetupContext */
/** @typedef {{ id: number, fullName: string, branch: string, archived: boolean, organization: boolean, path: string }} Repo branch: the default branch; organization: owned by one, not by a person; path: API path prefix */
/** @typedef {{ path: string, type: string, mode: string, sha: string, size: number }} TreeEntry */
/** @typedef {{ host: string, hostKey: string, port: number }} ServerAddress */

/** Of a repository with one app. */
const ROOT_FILES = ["deploy.json", ".github/workflows/deploy.yml"];
const SETUP_BRANCH = "shiplite/setup";
const PORT_SECRET = "DEPLOY_PORT";
/** Beside the key, which every app has its own of (repo-files.js). */
const SECRETS = ["DEPLOY_HOST", "DEPLOY_HOST_KEY", PORT_SECRET];
const TITLE = "Siapkan deployment dengan Shiplite";

/** @type {Permissions} */
const READ_FILES = { contents: "read", metadata: "read" };
/** @type {Permissions} */
const WRITE_SECRETS = { secrets: "write", metadata: "read" };
/** GitHub refuses to mint this token when any permission is missing, so permissions are checked before anything changes. @type {Permissions} */
const SETUP = { contents: "write", workflows: "write", secrets: "write", pull_requests: "write", metadata: "read" };
/** @type {Permissions} */
const READ_PROGRESS = { contents: "read", pull_requests: "read", actions: "read", metadata: "read" };

/** Longer than another setup takes, and within the time limit of the job. */
const SETUP_WAIT_MS = 120_000;
const MAX_FILES = 20;
/** Deployment files of apps that share a repository; far more than the folders that are looked into. */
const MAX_APP_FILES = 20;
const MAX_WORKFLOWS = 10;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_STEP = 100;
const SHA_RE = /^[0-9a-f]{40}$/;

// ---- Reading a repository --------------------------------------------------------------------

/** @param {unknown} value @returns {string} */
export function shaOf(value) {
  if (typeof value !== "string" || !SHA_RE.test(value)) throw unknownAnswer("commit");
  return value;
}

/** The repository as GitHub describes it; looked up by id, so a rename does not matter. @param {RepoClient} client @param {number} id @returns {Promise<Repo>} */
async function readRepo(client, id) {
  const raw = await client.request("GET", `/repositories/${id}`);
  const { id: actual, fullName } = checkRepo(raw);
  const { default_branch: branch } = raw;
  const owner = raw.owner?.type;
  if (actual !== id || typeof branch !== "string" || branch === "" || branch.length > 255 || typeof owner !== "string") throw unknownAnswer("repositori");
  return { id, fullName, branch, archived: raw.archived === true || raw.disabled === true, organization: owner === "Organization", path: `/repos/${fullName}` };
}

/** Like readRepo, for operations that are going to write. @param {RepoClient} client @param {number} id */
async function openRepo(client, id) {
  const repo = await readRepo(client, id);
  if (repo.archived) throw new DeployError(`repositori ${repo.fullName} diarsipkan atau dinonaktifkan; aktifkan kembali di GitHub`);
  return repo;
}

/** @param {string} branch */
const refPath = (branch) => `heads/${branch.split("/").map(encodeURIComponent).join("/")}`;

/** Latest commit of a branch; null = no such branch, or an empty repository (409). @param {RepoClient} client @param {Repo} repo @param {string} branch */
async function branchHead(client, repo, branch) {
  try {
    const raw = await client.request("GET", `${repo.path}/git/ref/${refPath(branch)}`);
    if (raw?.ref !== `refs/heads/${branch}` || raw.object?.type !== "commit") throw unknownAnswer("branch");
    return shaOf(raw.object.sha);
  } catch (error) {
    if (error instanceof GithubError && (error.status === 404 || error.status === 409)) return null;
    throw error;
  }
}

/** @param {RepoClient} client @param {Repo} repo @param {string} sha */
async function readCommit(client, repo, sha) {
  const raw = await client.request("GET", `${repo.path}/git/commits/${sha}`);
  if (!Array.isArray(raw?.parents)) throw unknownAnswer("commit");
  return { tree: shaOf(raw.tree?.sha), parents: raw.parents.map((/** @type {any} */ parent) => shaOf(parent?.sha)) };
}

/**
 * @param {RepoClient} client
 * @param {Repo} repo
 * @param {string} sha commit or tree
 * @param {boolean} [recursive]
 * @returns {Promise<{ entries: TreeEntry[], truncated: boolean }>}
 */
async function readTree(client, repo, sha, recursive = false) {
  const raw = await client.request("GET", `${repo.path}/git/trees/${sha}`, recursive ? { query: { recursive: "1" } } : {});
  if (!Array.isArray(raw?.tree)) throw unknownAnswer("daftar berkas");
  const entries = raw.tree.map((/** @type {any} */ entry) => {
    const { path, type, mode, size = 0 } = entry ?? {};
    if ([path, type, mode].some((field) => typeof field !== "string") || !Number.isSafeInteger(size)) throw unknownAnswer("daftar berkas");
    return { path, type, mode, size, sha: shaOf(entry.sha) };
  });
  return { entries, truncated: raw.truncated === true };
}

/** Not a symlink, submodule, or folder. @param {TreeEntry} entry */
const isRegular = ({ type, mode }) => type === "blob" && (mode === "100644" || mode === "100755");

/** An app and its files in the repository it is bound to, or is about to be. @typedef {{ name: string, files: import("./repo-files.js").RepoFiles }} Target */

/** @param {string} name @param {{ separate?: boolean }} repo @returns {Target} */
const targetOf = (name, { separate = false }) => ({ name, files: repoFiles(name, separate) });

/** Names of the secrets that the workflow of an app reads. @param {Target} target */
const secretsOf = ({ files }) => [files.keySecret, ...SECRETS];

/** The other apps that are bound to a repository. @param {PlatformPaths} paths @param {string} app @param {number} repo @returns {Target[]} */
const partnersOf = (paths, app, repo) =>
  (appsByRepo(paths).get(repo) ?? []).filter((name) => name !== app).map((name) => targetOf(name, readAppOrigin(paths, name).repo ?? {}));

/**
 * Tree entries of these files (null = not there yet), and of everything in the workflow folder. Walked folder by
 * folder, so it is also exact for repositories whose recursive listing is truncated.
 * @param {RepoClient} client
 * @param {Repo} repo
 * @param {string} root tree sha
 * @param {string[]} files
 * @returns {Promise<{ found: Record<string, TreeEntry | null>, workflows: TreeEntry[] }>}
 * @throws {DeployError} a symlink, submodule, or other kind sits there and would be replaced by the new file
 */
async function findSetupFiles(client, repo, root, files) {
  /** @type {Map<string, TreeEntry[]>} */
  const seen = new Map();
  /** @param {string} sha */
  const list = async (sha) => {
    const known = seen.get(sha);
    if (known !== undefined) return known;
    const { entries, truncated } = await readTree(client, repo, sha);
    if (truncated) throw new DeployError(`folder di repositori ${repo.fullName} berisi terlalu banyak berkas untuk diperiksa`);
    seen.set(sha, entries);
    return entries;
  };
  /** @type {Record<string, TreeEntry | null>} */
  const found = {};
  /** @type {TreeEntry[]} */
  let workflows = [];
  for (const file of files) {
    const parts = file.split("/");
    /** @type {string | null} */
    let sha = root;
    found[file] = null;
    for (let depth = 0; depth < parts.length && sha !== null; depth += 1) {
      /** @type {TreeEntry | undefined} */
      const entries = await list(sha);
      const entry = entries.find((item) => item.path === parts[depth]);
      const isFile = depth === parts.length - 1;
      if (isFile && file.startsWith(".github/workflows/")) workflows = entries;
      if (entry !== undefined && !(isFile ? isRegular(entry) : entry.type === "tree")) {
        throw new DeployError(`${parts.slice(0, depth + 1).join("/")} di repositori ${repo.fullName} bukan ${isFile ? "berkas" : "folder"} biasa; perbaiki dahulu di repositori`);
      }
      sha = entry?.sha ?? null;
      if (isFile) found[file] = entry ?? null;
    }
  }
  return { found, workflows };
}

/** @param {RepoClient} client @param {Repo} repo @param {TreeEntry} entry */
async function readBlob(client, repo, entry) {
  const raw = await client.request("GET", `${repo.path}/git/blobs/${entry.sha}`);
  if (raw?.encoding !== "base64" || typeof raw.content !== "string") throw unknownAnswer("isi berkas");
  const content = Buffer.from(raw.content, "base64");
  if (content.length > maxBytes(entry.path)) throw unknownAnswer("ukuran berkas");
  return content.toString("utf8");
}

/** .shiplite/<name>.json; manifest null = not readable as JSON. @typedef {{ name: string, manifest: Record<string, any> | null, problems: string[], workflow: boolean }} AppFile */

/**
 * Framework guess for a repository, from a single commit of its default branch, and for each folder with an app of its own.
 * Nothing is stored or logged.
 * @param {SetupContext} ctx
 * @param {unknown} repoId
 * @returns {Promise<import("./detect.js").Detection & { repo: AppRepo, branch: string, commit: string | null, apps: import("./detect-apps.js").FoundApp[], more: string[], servedBy: string | null, files: AppFile[] }>}
 *   commit null = empty repository; apps: empty when the repository holds a single app in its root; more: folders that were
 *   not looked into; servedBy: folder of a static frontend that the app in the root may serve itself; files: of apps that
 *   share the repository
 */
export function inspectRepo(ctx, repoId) {
  return withRepoToken(ctx, /** @type {number} */ (repoId), READ_FILES, async (client) => {
    const repo = await readRepo(client, /** @type {number} */ (repoId));
    const commit = await branchHead(client, repo, repo.branch);
    /** @type {{ code: string, text: string }[]} */
    const warnings = [];
    /** @type {Map<string, TreeEntry>} */
    const entries = new Map();
    if (commit !== null) {
      const all = await readTree(client, repo, commit, true);
      for (const entry of all.entries) entries.set(entry.path, entry);
      if (all.truncated) {
        // The missing part may include root files, and that is where nearly all the hints are.
        for (const entry of (await readTree(client, repo, commit)).entries) entries.set(entry.path, entry);
        warnings.push({ code: "tree-truncated", text: "Repositori ini sangat besar, jadi hanya sebagian daftar berkasnya yang diperiksa. Periksa kembali usulan di bawah." });
      }
      for (const file of ROOT_FILES) {
        const entry = entries.get(file);
        if (entry !== undefined && !isRegular(entry)) {
          warnings.push({ code: "setup-file-unusual", text: `${file} di repositori ini bukan berkas biasa. Perbaiki dahulu sebelum melanjutkan.` });
        }
      }
    }
    const tree = [...entries.values()].filter(isRegular).map(({ path, size }) => ({ path, size }));
    /** @param {string} folder @param {string[]} paths in that folder @returns {Promise<Record<string, string>>} */
    const contents = async (folder, paths) => {
      const wanted = paths.slice(0, MAX_FILES).flatMap((path) => {
        const entry = entries.get(folder === "" ? path : `${folder}/${path}`);
        return entry !== undefined && isRegular(entry) && entry.size <= maxBytes(path) ? [{ ...entry, path }] : [];
      });
      const read = await Promise.all(wanted.map(async (entry) => {
        try {
          return [[entry.path, await readBlob(client, repo, entry)]];
        } catch (error) {
          // One file that GitHub answers oddly: in a folder it counts as unreadable, so the other folders are still found.
          if (folder !== "" && error instanceof GithubError && (error.code === "not_found" || (error.code === "other" && error.status === 0))) return [];
          throw error;
        }
      }));
      return Object.fromEntries(read.flat());
    };
    /** @param {string} folder */
    const inputOf = async (folder) => {
      const inside = inTree(tree, folder);
      const first = await contents(folder, filesToRead(inside));
      // What index.php includes is only known once it was read; filesToRead keeps both rounds within the limit.
      const files = { ...first, ...(await contents(folder, filesToRead(inside, first))) };
      return { tree: inside, files, catalog: readCatalog(), now: ctx.sys.now() };
    };
    const root = await inputOf("");
    const result = detect(root);
    const { folders, more, unusable } = appFolders(tree);
    const inputs = [];
    // One after another: at most MAX_FILES requests at a time.
    for (const folder of folders) inputs.push({ folder, input: await inputOf(folder) });
    const apps = foundApps({ root, folders: inputs, repo: repo.fullName.slice(repo.fullName.indexOf("/") + 1), whole: result });
    if (unusable.length > 0 && (apps.length > 0 || result.language === "other")) {
      warnings.push(warn("folder-name", `Folder ${listed(unusable)} tidak diperiksa, karena namanya memuat spasi atau karakter khusus. Ganti namanya jika folder itu berisi aplikasi.`));
    }
    const names = [...entries.keys()].flatMap((path) => /^\.shiplite\/([^/]+)\.json$/.exec(path)?.[1] ?? []).filter((name) => NAME_RE.test(name)).slice(0, MAX_APP_FILES);
    const texts = await contents(".shiplite", names.map((name) => `${name}.json`));
    const files = names.map((name) => {
      const own = repoFiles(name, true);
      const { deployJson, deployJsonProblems } = readManifest(texts[`${name}.json`] ?? null, own.manifest);
      const problems = deployJson !== null && deployJson.name !== name ? [`name: harus "${name}", sama dengan nama berkasnya`, ...deployJsonProblems] : deployJsonProblems;
      return { name, manifest: deployJson, problems, workflow: entries.has(own.workflow) };
    });
    // With the apps in the folders found, the root does not need an app of its own.
    const own = result.warnings.filter(({ code }) => code !== "monorepo" || apps.length === 0);
    return {
      ...result, warnings: [...warnings, ...own], repo: { id: repo.id, fullName: repo.fullName }, branch: repo.branch, commit,
      apps, more, servedBy: servedFolder(apps), files,
    };
  });
}

// ---- Binding an app to a repository ----------------------------------------------------------

/** @typedef {{ own: string[], shared: string[] }} DeploySecrets names of the DEPLOY_* secrets: of the repository, and of its organisation */

/** One page of a secret list. @param {RepoClient} client @param {string} path @param {number} page @returns {Promise<unknown[]>} names */
async function secretPage(client, path, page) {
  const raw = await client.request("GET", path, { query: { per_page: "100", page: String(page) } });
  if (!Array.isArray(raw?.secrets)) throw unknownAnswer("daftar secret");
  return raw.secrets.map((/** @type {any} */ secret) => secret?.name);
}

/** Which of these secrets the repository itself has. @param {RepoClient} client @param {Repo} repo @param {string[]} wanted */
async function ownSecrets(client, repo, wanted) {
  // GitHub allows at most 100 secrets per repository, so one page is enough.
  const names = await secretPage(client, `${repo.path}/actions/secrets`, 1);
  return wanted.filter((name) => names.includes(name));
}

/**
 * DEPLOY_* secrets the workflow of an app can read, organisation secrets included.
 * @param {RepoClient} client
 * @param {Repo} repo
 * @param {Target} target
 * @returns {Promise<DeploySecrets>}
 */
async function deploySecrets(client, repo, target) {
  const wanted = secretsOf(target);
  const own = await ownSecrets(client, repo, wanted);
  // GitHub refuses the question with 422 for a repository of a personal account.
  if (!repo.organization) return { own, shared: [] };
  /** @type {unknown[]} */
  const names = [];
  try {
    // An organisation holds at most 1,000 secrets.
    for (let page = 1; page <= 10; page += 1) {
      const some = await secretPage(client, `${repo.path}/actions/organization-secrets`, page);
      names.push(...some);
      if (some.length < 100) break;
    }
  } catch (error) {
    // An organisation that does not let the App see them.
    if (!(error instanceof GithubError) || (error.code !== "forbidden" && error.code !== "not_found")) throw error;
  }
  return { own, shared: wanted.filter((name) => names.includes(name)) };
}

/** What app.json says about a repository. @param {Repo} repo @param {boolean} separate @returns {AppRepo} */
const bindingOf = ({ id, fullName }, separate) => ({ id, fullName, ...(separate ? { separate } : {}) });

/** @param {SetupContext} ctx @param {string} app @param {AppRepo} binding @param {{ terminal?: boolean }} [opts] of checkRepoFree */
function saveBinding(ctx, app, binding, opts) {
  return withKeysLock(ctx, () => {
    checkRepoFree(ctx.paths, app, binding, opts);
    writeAppOrigin(ctx.paths, app, { repo: binding });
  });
}

/**
 * The terminal command that binds the app and lets Shiplite replace the secrets there, for the end of a message. More
 * words follow on the next line: a full stop added after the message must not be copied with the command.
 * @param {string} app
 * @param {Repo} repo
 * @param {boolean} separate
 */
const linkCommand = (app, repo, separate) => `sudo shiplite github-link ${app} ${repo.fullName}${separate ? " --separate" : ""}\nSetelah itu, coba lagi`;

/**
 * DEPLOY_* secrets that Shiplite did not store itself: they cannot be read back and may belong to another deployment.
 * Being bound is no proof, because the owner can add them afterwards.
 * @param {PlatformPaths} paths
 * @param {string} app
 * @param {Repo} repo
 * @param {DeploySecrets} present
 * @returns {string[]} empty also when github-link, by root, allowed replacing them
 */
function foreignSecrets(paths, app, repo, { own, shared }) {
  if (readSetupRecord(paths, app, repo.id).mayReplace) return [];
  const { stored } = sharedSetup(paths, app, repo.id);
  // sendKey leaves the owner's port alone, once an app is bound here.
  const allowed = readAppOrigin(paths, app).repo !== null || appsByRepo(paths).has(repo.id) ? [...stored, PORT_SECRET] : stored;
  const isTheirs = (/** @type {string} */ name) => !allowed.includes(name);
  return [...own.filter(isTheirs), ...shared.filter((name) => !own.includes(name) && isTheirs(name)).map((name) => `${name} (milik organisasi)`)];
}

/** @param {SetupContext} ctx @param {Target} target @param {Repo} repo @param {DeploySecrets} present */
function checkSecretsOurs(ctx, { name: app, files }, repo, present) {
  const theirs = foreignSecrets(ctx.paths, app, repo, present);
  if (theirs.length > 0) {
    const separate = !ROOT_FILES.includes(files.manifest);
    throw new DeployError(`repositori ${repo.fullName} sudah memiliki secret ${theirs.join(", ")} yang bukan dari sambungan ini; jika boleh diganti, jalankan di server: ${linkCommand(app, repo, separate)}`);
  }
}

/**
 * Bind the app to this repository, or confirm that it already is.
 * @param {SetupContext} ctx
 * @param {Target} target
 * @param {Repo} repo
 * @param {boolean} separate
 * @param {DeploySecrets} present
 */
async function bindRepo(ctx, target, repo, separate, present) {
  const { name: app } = target;
  const binding = bindingOf(repo, separate);
  checkRepoFree(ctx.paths, app, binding);
  const bound = readAppOrigin(ctx.paths, app).repo;
  if (bound !== null && bound.id !== repo.id) {
    throw new DeployError(`aplikasi "${app}" sudah terhubung dengan ${bound.fullName}; memindahkannya hanya dari terminal: ${linkCommand(app, repo, separate)}`);
  }
  checkSecretsOurs(ctx, target, repo, present);
  await saveBinding(ctx, app, binding);
}

/**
 * The repository the panel chose for an app about to be registered, verified with GitHub.
 * @param {SetupContext} ctx
 * @param {string} app
 * @param {{ id?: unknown, separate?: unknown }} chosen separate: the repository gets files for this app alone
 * @returns {Promise<{ repo: AppRepo, free: boolean }>} not free = it has DEPLOY_* secrets that are not ours: the app is registered
 *   unbound, then github-setup refuses and names the github-link command, which only works once the app is registered
 */
export function repoForNewApp(ctx, app, { id, separate = false }) {
  if (typeof separate !== "boolean") throw new DeployError("separate harus true atau false");
  return withRepoToken(ctx, /** @type {number} */ (id), SETUP, async (client) => {
    const repo = await openRepo(client, /** @type {number} */ (id));
    const binding = bindingOf(repo, separate);
    checkRepoFree(ctx.paths, app, binding);
    const present = await deploySecrets(client, repo, targetOf(app, binding));
    return { repo: binding, free: foreignSecrets(ctx.paths, app, repo, present).length === 0 };
  });
}

/**
 * Bind a registered app to a repository, or move its binding; terminal only. Nothing is written to GitHub, but the
 * DEPLOY_* secrets there may be replaced from now on.
 * @param {SetupContext} ctx
 * @param {string} app
 * @param {string} fullName owner/repo
 * @param {boolean} [separate] the app gets files of its own; default = as it is bound now
 * @returns {Promise<{ repo: AppRepo, previous: AppRepo | null }>} previous: the binding this one replaced
 */
export async function linkRepo(ctx, app, fullName, separate) {
  const chosen = (await listRepos(inSpaceOf(ctx, app))).find((repo) => repo.fullName.toLowerCase() === fullName.toLowerCase());
  if (chosen === undefined) throw new DeployError(`repositori ${JSON.stringify(fullName.slice(0, 200))} tidak ada, atau belum diizinkan untuk GitHub App`);
  return withAppLock(ctx, app, "github", APP_LOCK_WAIT_MS, () =>
    withRepoToken(inSpaceOf(ctx, app), chosen.id, SETUP, async (client) => {
      const repo = await openRepo(client, chosen.id);
      const { repo: bound } = readAppOrigin(ctx.paths, app);
      const binding = bindingOf(repo, separate ?? (bound?.id === repo.id && bound.separate === true));
      const left = bound === null || bound.id === repo.id ? null : readSetupRecord(ctx.paths, app, bound.id);
      await saveBinding(ctx, app, binding, { terminal: true });
      if (bound !== null && left !== null) passOnSetup(ctx.paths, bound, left);
      writeSetupRecord(ctx.paths, app, { ...readSetupRecord(ctx.paths, app, repo.id), mayReplace: true });
      return { repo: binding, previous: bound?.id === repo.id ? null : bound };
    }),
  );
}

// ---- Deployment key and secrets --------------------------------------------------------------

/** Server address for the workflow; same source as the deployment key screen. @param {SetupContext} ctx @returns {Promise<ServerAddress>} */
async function serverAddress(ctx) {
  const host = await deployHost(ctx);
  if (host === null) throw new DeployError("alamat IP server tidak dapat diketahui; coba lagi nanti");
  return { host, hostKey: hostKeyValue(fs.readFileSync(ctx.paths.hostKey, "utf8")), port: sshPort(ctx.sys) };
}

/** @param {RepoClient} client @param {Repo} repo @param {string} name */
async function deleteSecret(client, repo, name) {
  try {
    await client.request("DELETE", `${repo.path}/actions/secrets/${name}`);
  } catch (error) {
    if (!(error instanceof GithubError) || error.status !== 404) throw error;
  }
}

/** GitHub answered with a refusal, so nothing was stored for certain. @param {unknown} error */
const isRefusal = (error) => error instanceof GithubError && error.status >= 400 && error.status < 500;

/**
 * Create a new deployment key and store all secrets. The old key stays valid until everything is stored. Secrets cannot
 * be read back, so every retry creates a new key.
 * @param {SetupContext} ctx
 * @param {RepoClient} client
 * @param {Repo} repo
 * @param {Target} target
 * @param {ServerAddress} address
 * @param {DeploySecrets} present
 * @returns {Promise<{ stored: string[], portKept: boolean }>} stored: names of the secrets that were set; portKept: the
 *   owner's own DEPLOY_PORT (a forwarded port, for example) was left alone
 */
async function sendKey(ctx, client, repo, { name: app, files }, { host, hostKey, port }, { own, shared }) {
  const recipient = await client.request("GET", `${repo.path}/actions/secrets/public-key`);
  if (typeof recipient?.key !== "string" || typeof recipient.key_id !== "string") throw unknownAnswer("kunci secret");
  const { stored: before } = sharedSetup(ctx.paths, app, repo.id);
  const portSet = before.includes(PORT_SECRET);
  const portKept = own.includes(PORT_SECRET) ? !portSet : shared.includes(PORT_SECRET);
  const sendPort = port !== 22 && !portKept;
  /** Record whether a secret is ours. @param {string} name @param {boolean} ours @param {string} [of] */
  const record = (name, ours, of = app) => {
    const now = readSetupRecord(ctx.paths, of, repo.id);
    const others = now.stored.filter((item) => item !== name);
    writeSetupRecord(ctx.paths, of, { ...now, stored: ours ? [...others, name] : others });
  };
  const { privateKey, publicKey } = generateAppKey(ctx, app);
  /** @type {Record<string, string>} */
  const values = { [files.keySecret]: privateKey, DEPLOY_HOST: host, DEPLOY_HOST_KEY: hostKey, ...(sendPort ? { [PORT_SECRET]: String(port) } : {}) };
  const sealed = Object.entries(values).map(([name, value]) => ({ name, value: sealSecret(value, recipient.key) }));

  await addAppKey(ctx, app, publicKey);
  let stored = false;
  try {
    for (const { name, value } of sealed) {
      // Recorded before sending: if the answer is lost, the secret is still known to be ours and a retry may replace it.
      record(name, true);
      try {
        await client.request("PUT", `${repo.path}/actions/secrets/${name}`, { body: { encrypted_value: value, key_id: recipient.key_id } });
      } catch (error) {
        if (isRefusal(error) && !before.includes(name)) record(name, false);
        throw error;
      }
      stored = true;
    }
  } catch (error) {
    // Without a clear answer GitHub may already hold this key: leave it valid, and let the retry revoke it.
    if (!stored && isRefusal(error)) await dropAppKey(ctx, app, publicKey).catch(() => {});
    throw error;
  }
  if (port === 22 && portSet) {
    await deleteSecret(client, repo, PORT_SECRET); // left over from when SSH used another port
    record(PORT_SECRET, false);
    for (const { name } of partnersOf(ctx.paths, app, repo.id)) record(PORT_SECRET, false, name);
  }
  await keepOnlyAppKey(ctx, app, publicKey);
  return { stored: Object.keys(values), portKept };
}

/**
 * Rotate the deployment key of a bound app, straight into the repository's secrets.
 * @param {SetupContext} ctx
 * @param {string} app
 * @param {(repo: AppRepo) => void} sending called just before a key can reach this repository, for the journal
 * @returns {Promise<{ name: string, hostKey: string, host: string, port: number | null } | null>} null = not bound
 * @throws {DeployError} the old key is still valid, unless it was replaced from the terminal (KeyReplacedError)
 */
export async function rotateRepoKey(ctx, app, sending) {
  const { repo: linked } = readAppOrigin(ctx.paths, app);
  if (linked === null) return null;
  try {
    return await withAppLock(ctx, app, "github", APP_LOCK_WAIT_MS, async () => {
      const { repo: bound } = readAppOrigin(ctx.paths, app);
      if (bound === null) throw new DeployError(`aplikasi "${app}" tidak lagi terhubung dengan repositori; coba lagi`);
      const address = await serverAddress(ctx);
      await withRepoToken(inSpaceOf(ctx, app), bound.id, WRITE_SECRETS, async (client) => {
        const repo = await openRepo(client, bound.id);
        const target = targetOf(app, bound);
        const present = await deploySecrets(client, repo, target);
        checkSecretsOurs(ctx, target, repo, present);
        sending(repo);
        await sendKey(ctx, client, repo, target, address, present);
      });
      return { name: app, hostKey: address.hostKey, host: address.host, port: appPort(ctx.paths, app) };
    });
  } catch (error) {
    if (!(error instanceof DeployError) || error instanceof KeyReplacedError) throw error;
    throw new DeployError(
      [
        `${error.message}. Kunci deployment yang lama tetap berlaku.`,
        "Tanpa GitHub, ganti dari terminal:",
        `sudo shiplite register ${app} --rotate-key`,
        `lalu tempelkan kuncinya ke secret ${targetOf(app, linked).files.keySecret} di GitHub`,
      ].join("\n"),
    );
  }
}

/**
 * Delete the DEPLOY_* secrets from the repository of an app that was just removed. While other apps use the repository,
 * only its key goes.
 * @param {SetupContext} ctx with the connections of the space the app was in: that cannot be looked up any more
 * @param {string} app
 * @param {AppRepo} bound
 * @param {string[]} stored names of the secrets Shiplite stored there; the others are the owner's
 * @param {(repo: AppRepo, names: string[]) => void} [deleting] called before the first one is deleted, for the journal
 * @returns {Promise<{ deleted: string[], kept: string[] }>}
 */
export function removeRepoSecrets(ctx, app, bound, stored, deleting = () => {}) {
  return withRepoToken(ctx, bound.id, WRITE_SECRETS, async (client) => {
    const repo = await openRepo(client, bound.id);
    // Including one that took the repository, or the name, since the removal: the secrets now belong to that app.
    const used = (appsByRepo(ctx.paths).get(bound.id) ?? []).flatMap((name) => secretsOf(targetOf(name, readAppOrigin(ctx.paths, name).repo ?? {})));
    const present = await ownSecrets(client, repo, secretsOf(targetOf(app, bound)));
    const kept = present.filter((name) => used.includes(name) || !stored.includes(name));
    const deleted = present.filter((name) => !kept.includes(name));
    if (deleted.length > 0) deleting(repo, deleted);
    for (const name of deleted) await deleteSecret(client, repo, name);
    return { deleted, kept };
  });
}

// ---- Pull request ----------------------------------------------------------------------------

/** Git sha of a file's content. @param {string} content */
function blobSha(content) {
  const data = Buffer.from(content);
  return crypto.createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
}

/**
 * deploy.json for the repository, from the panel's input. Checked as at deployment, so it only holds known fields.
 * @param {SetupContext} ctx
 * @param {string} app
 * @param {unknown} raw
 * @returns {{ text: string, domains: string[] }}
 */
function checkedManifest(ctx, app, raw) {
  const { problems } = checkManifest(ctx, raw);
  const { name, port, domains } = /** @type {Record<string, any>} */ (raw ?? {});
  if (name !== app) problems.unshift(`name: harus "${app}"`);
  else if (problems.length === 0) {
    const reserved = appPort(ctx.paths, app);
    // checkManifest suggests a port when it is missing; here the input is written as is.
    if (port === undefined && /** @type {any} */ (raw).type !== "static") problems.push("port: wajib diisi");
    else if (port !== undefined && reserved !== null && port !== reserved) problems.push(`port: harus ${reserved}, port milik aplikasi ini`);
  }
  const text = `${JSON.stringify(raw, null, 2)}\n`;
  if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) problems.push(`paling besar ${MAX_MANIFEST_BYTES / 1024} KB`);
  // The input may come from a deploy.json in the repository, so even its field names are untrusted.
  if (problems.length > 0) throw new DeployError(`deploy.json tidak dapat dipakai:\n${problems.slice(0, 20).map((problem) => `  - ${oneLine(problem).slice(0, 300)}`).join("\n")}`);
  return { text, domains };
}

/**
 * Compare a deploy.json that is already in the repository with the app: a deployment would refuse another name.
 * @param {SetupContext} ctx
 * @param {Target} target
 * @param {Repo} repo
 * @param {string} text
 */
function checkExistingManifest(ctx, { name: app, files }, repo, text) {
  const where = `${files.manifest} di repositori ${repo.fullName}`;
  /** @type {any} */
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new DeployError(`${where} bukan JSON yang valid; perbaiki dahulu di repositori`);
  }
  const { name, type, port } = raw ?? {};
  const shown = (/** @type {unknown} */ value) => (value === undefined ? "tidak diisi" : oneLine(JSON.stringify(value)).slice(0, 80));
  const reserved = appPort(ctx.paths, app);
  const problems = [];
  if (name !== app) problems.push(`name: ${shown(name)}, seharusnya "${app}"`);
  if (type !== "static" && reserved !== null && port !== reserved) problems.push(`port: ${shown(port)}, seharusnya ${reserved}`);
  if (problems.length > 0) throw new DeployError(`${where} tidak cocok dengan aplikasi "${app}":\n${problems.map((problem) => `  - ${problem}`).join("\n")}\nPerbaiki berkas itu di repositori, lalu coba lagi`);
}

const USES_RE = /^\s*(?:-\s*)?uses:\s*['"]?([^\s'"@]+)@/;

/** Workflows that a workflow calls. @param {string} text */
const calledBy = (text) => text.split("\n").flatMap((line) => USES_RE.exec(line)?.[1]?.toLowerCase() ?? []);

/** The shared Shiplite workflow, as the engine's template calls it. */
const sharedWorkflow = () => calledBy(callerWorkflow("main"))[0] ?? "";

/** Whether a workflow calls the shared Shiplite workflow, as the engine's template does. @param {string} text */
const usesShiplite = (text) => calledBy(text).includes(sharedWorkflow());

/** Like usesShiplite, but any spelling outside a comment counts. @param {string} text */
const mentionsShiplite = (text) => text.split("\n").some((line) => line.replace(/(?:^|\s)#.*/, "").toLowerCase().includes(sharedWorkflow()));

/** Keys at the start of a line that say nothing about when a workflow starts. */
const OTHER_KEY_RE = /^(?:name|run-name|permissions|env|defaults|concurrency|jobs):(?:\s|$)/;
/** A branch name that is the same text in YAML with and without quotes. */
const PLAIN_BRANCH_RE = /^[a-z][\w./-]*$/i;

/** @param {string} workflow @returns {string[] | null} lines of the `on:` block without comments; null = unclear */
function triggerLines(workflow) {
  const lines = workflow.split("\n").map((line) => line.trimEnd()).filter((line) => line !== "" && !/^\s*#/.test(line));
  const start = lines.indexOf("on:");
  if (start === -1) return null;
  const length = lines.slice(start + 1).findIndex((line) => /^\S/.test(line));
  const end = length === -1 ? lines.length : start + 1 + length;
  // Anything else at the start of a line could be a second trigger, written differently.
  if (![...lines.slice(0, start), ...lines.slice(end)].every((line) => /^\s/.test(line) || OTHER_KEY_RE.test(line))) return null;
  return lines.slice(start, end);
}

/**
 * Whether a workflow starts on a push to this branch and nothing else. Compared with the engine's template instead of
 * parsed: a spelling it does not know counts as "no".
 * @param {string} text
 * @param {string} branch
 */
function startsOnlyOn(text, branch) {
  const expected = (triggerLines(callerWorkflow(branch)) ?? []).join("\n");
  const quoted = `'${branch}'`;
  const spellings = PLAIN_BRANCH_RE.test(branch) ? [expected, expected.replace(quoted, () => branch), expected.replace(quoted, () => `"${branch}"`)] : [expected];
  // `paths` of the push only makes it start less often.
  const lines = (triggerLines(text)?.join("\n") ?? "").replace(/\n {4}paths:(?:\n {6}- \S.*)+$/, "");
  return spellings.includes(lines);
}

/**
 * Refuse to propose deploy.json, whose `build` comes from the panel, when a workflow of the repository would run it from
 * the setup branch or its pull request, before the owner has merged it.
 * @param {RepoClient} client
 * @param {Repo} repo
 * @param {TreeEntry[]} workflows entries of the workflow folder on the default branch
 */
async function checkBuildWaits(client, repo, workflows) {
  const files = workflows.filter((entry) => isRegular(entry) && /\.ya?ml$/.test(entry.path) && entry.size <= MAX_FILE_BYTES);
  // deploy.yml first and then those of other apps, so the limit does not leave them out.
  const rank = (/** @type {TreeEntry} */ { path }) => (path === "deploy.yml" ? 0 : path.startsWith("deploy-") ? 1 : 2);
  files.sort((a, b) => rank(a) - rank(b));
  for (const entry of files.slice(0, MAX_WORKFLOWS)) {
    const text = await readBlob(client, repo, entry);
    if (!mentionsShiplite(text) || startsOnlyOn(text, repo.branch)) continue;
    const trigger = triggerLines(callerWorkflow(repo.branch))?.at(-1)?.trim();
    throw new DeployError(
      [
        `.github/workflows/${oneLine(entry.path).slice(0, 100)} di repositori ${repo.fullName} sudah memakai Shiplite, tetapi tidak hanya berjalan saat push ke branch utama. Karena itu, perintah build di deploy.json dapat berjalan sebelum pull request digabungkan.`,
        `Tambahkan deploy.json sendiri ke branch ${repo.branch}, atau batasi pemicu (on) di workflow itu menjadi hanya push dengan ${trigger}, lalu coba lagi`,
      ].join("\n"),
    );
  }
}

/**
 * @param {Proposed[]} apps the app that is set up, and before it those that are in the pull request already
 */
function pullText(apps) {
  const own = /** @type {Proposed} */ (apps.at(-1));
  const domains = apps.flatMap((app) => app.domains);
  const where = domains.length === 0 ? "" : ` ke ${domains.map((domain) => `https://${domain.trim().toLowerCase()}`).join(", ")}`;
  const what = apps.length === 1 ? "aplikasi" : "semua aplikasi itu";
  const { workflow, manifest } = own.files;
  return [
    `Pull request ini menyiapkan deployment aplikasi ${apps.map(({ name }) => `**${name}**`).join(", ")} dengan Shiplite.`,
    "",
    ...apps.flatMap(({ files, added }) => [
      ...(added.includes(files.manifest) ? [`- \`${files.manifest}\`: cara membangun dan menjalankan aplikasi.`] : []),
      ...(added.includes(files.workflow) ? [`- \`${files.workflow}\`: membangun aplikasi di GitHub Actions, lalu mengirim hasilnya ke server.`] : []),
    ]),
    "",
    own.deploys
      ? `Setelah digabungkan, ${what} langsung di-deploy${where}. Setiap push berikutnya ke branch utama ${own.files.manifest === "deploy.json" ? "juga men-deploy aplikasi" : "men-deploy aplikasi yang berkasnya berubah"}.`
      : `Menggabungkan pull request ini belum men-deploy aplikasi, karena \`${workflow}\` di repositori ini tidak memakai Shiplite. Ganti nama berkas itu, lalu ulangi penyiapan dari panel Shiplite.`,
    "",
    `Periksa isian \`build\` di ${apps.length === 1 ? `\`${manifest}\`` : "berkas deployment setiap aplikasi"} sebelum menggabungkan, karena perintah itu dijalankan di GitHub Actions.`,
    "Secret yang diperlukan sudah tersimpan di repositori ini, jadi tidak ada yang perlu disalin.",
  ].join("\n");
}

/** Pull requests from our branch, newest first. @param {RepoClient} client @param {Repo} repo @param {Record<string, string>} query */
async function listPulls(client, repo, query) {
  const owner = repo.fullName.split("/")[0];
  const raw = await client.request("GET", `${repo.path}/pulls`, { query: { head: `${owner}:${SETUP_BRANCH}`, sort: "created", direction: "desc", ...query } });
  if (!Array.isArray(raw)) throw unknownAnswer("daftar pull request");
  return raw.filter((pull) => pull?.head?.ref === SETUP_BRANCH && pull.head.repo?.id === repo.id);
}

/**
 * What a pull request does for one app.
 * @typedef {Target & { added: string[], domains: string[], deploys: boolean }} Proposed added: paths of its files that are
 *   not on the default branch yet; deploys: its workflow, existing or added, is Shiplite's
 */

/**
 * @typedef {object} SetupPlan
 * @property {string} head latest commit of the default branch
 * @property {string} tree tree of that commit
 * @property {Record<string, TreeEntry | null>} existing both files on the default branch
 * @property {boolean} deploys the workflow, existing or added, is Shiplite's
 * @property {{ path: string, content: string }[]} missing files to be added
 * @property {string | null} branch tip of the shiplite/setup branch
 */

/**
 * Check everything the pull request needs, before anything changes.
 * @param {SetupContext} ctx
 * @param {RepoClient} client
 * @param {Repo} repo
 * @param {Target} target
 * @param {string} manifest content of deploy.json
 * @param {string} workflow
 * @returns {Promise<SetupPlan>}
 */
async function planSetup(ctx, client, repo, target, manifest, workflow) {
  const head = await branchHead(client, repo, repo.branch);
  if (head === null) throw new DeployError(`repositori ${repo.fullName} masih kosong. Push kode aplikasi dahulu`);
  if (repo.branch === SETUP_BRANCH) throw new DeployError(`branch utama repositori tidak boleh bernama ${SETUP_BRANCH}`);
  const { tree } = await readCommit(client, repo, head);
  const { files } = target;
  const both = [files.manifest, files.workflow];
  const { found: existing, workflows } = await findSetupFiles(client, repo, tree, both);
  const [ownManifest, ownWorkflow] = [existing[files.manifest], existing[files.workflow]];
  if (ownManifest) {
    if (ownManifest.size > MAX_FILE_BYTES) throw new DeployError(`${files.manifest} di repositori ${repo.fullName} terlalu besar`);
    checkExistingManifest(ctx, target, repo, await readBlob(client, repo, ownManifest));
  }
  const deploys = !ownWorkflow || (ownWorkflow.size <= MAX_FILE_BYTES && usesShiplite(await readBlob(client, repo, ownWorkflow)));
  if (!ownManifest) await checkBuildWaits(client, repo, workflows);
  /** @type {Record<string, string>} */
  const contents = { [files.manifest]: manifest, [files.workflow]: workflow };
  const missing = both.filter((path) => existing[path] === null).map((path) => ({ path, content: contents[path] ?? "" }));
  const branch = missing.length === 0 ? null : await branchHead(client, repo, SETUP_BRANCH);
  if (branch !== null && !sharedSetup(ctx.paths, target.name, repo.id).commits.includes(branch)) {
    throw new DeployError(`branch ${SETUP_BRANCH} di ${repo.fullName} berisi commit yang tidak dikenal (dari orang lain, atau dari pendaftaran aplikasi sebelumnya); gabungkan atau hapus branch itu di GitHub, lalu coba lagi`);
  }
  return { head, tree, existing, deploys, missing, branch };
}

/**
 * The files of other apps that wait in the open pull request: a new commit must not take them out again. The tip of the
 * branch is a commit of ours (planSetup), and only files of apps that are bound to this repository are looked for.
 * @param {RepoClient} client
 * @param {Repo} repo
 * @param {string} tree of the setup branch
 * @param {string} base tree of the default branch
 * @param {Target[]} partners
 * @returns {Promise<{ apps: Proposed[], entries: TreeEntry[] }>}
 */
async function waitingFiles(client, repo, tree, base, partners) {
  const paths = partners.flatMap(({ files }) => [files.manifest, files.workflow]);
  if (paths.length === 0) return { apps: [], entries: [] };
  const [{ found }, { found: merged }] = [await findSetupFiles(client, repo, tree, paths), await findSetupFiles(client, repo, base, paths)];
  /** @type {Proposed[]} */
  const apps = [];
  /** @type {TreeEntry[]} */
  const entries = [];
  for (const target of partners) {
    const { files } = target;
    const added = [files.manifest, files.workflow].filter((path) => found[path] && !merged[path]);
    if (added.length === 0) continue;
    for (const path of added) entries.push({ .../** @type {TreeEntry} */ (found[path]), path });
    const manifest = found[files.manifest];
    /** @type {unknown} */
    let domains = [];
    try {
      if (manifest && added.includes(files.manifest)) ({ domains } = JSON.parse(await readBlob(client, repo, manifest)));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    apps.push({ ...target, added, domains: Array.isArray(domains) ? domains.filter((domain) => typeof domain === "string" && DOMAIN_RE.test(domain)) : [], deploys: true });
  }
  return { apps, entries };
}

/**
 * One pull request with the missing files. An open one is reused; changes become a new commit.
 * @param {SetupContext} ctx
 * @param {RepoClient} client
 * @param {Repo} repo
 * @param {Target} target
 * @param {SetupPlan} plan
 * @param {string[]} domains
 * @returns {Promise<string>} its address
 */
async function proposeFiles(ctx, client, repo, target, { head, tree, existing, deploys, missing, branch }, domains) {
  const added = missing.map(({ path }) => path);
  const [open] = await listPulls(client, repo, { state: "open", base: repo.branch });
  let current = false;
  /** @type {Awaited<ReturnType<typeof waitingFiles>>} */
  let waiting = { apps: [], entries: [] };
  if (branch !== null) {
    const commit = await readCommit(client, repo, branch);
    const both = [target.files.manifest, target.files.workflow];
    const { found } = await findSetupFiles(client, repo, commit.tree, both);
    const same = both.every((path) => {
      const file = missing.find((item) => item.path === path);
      return found[path]?.sha === (file === undefined ? existing[path]?.sha : blobSha(file.content));
    });
    // Without an open pull request this branch may be a merged leftover: use it only if it starts from the current `head`.
    current = same && (open !== undefined || commit.parents.includes(head));
    if (open !== undefined) waiting = await waitingFiles(client, repo, commit.tree, tree, partnersOf(ctx.paths, target.name, repo.id));
  }
  // With a deploy.json of its own, the repository decides the domains, not the panel's input.
  const own = { ...target, added, domains: added.includes(target.files.manifest) ? domains : [], deploys };
  const text = { title: TITLE, body: pullText([...waiting.apps, own]) };
  if (!current) {
    const entries = [
      ...waiting.entries.map(({ path, mode, type, sha }) => ({ path, mode, type, sha })),
      ...missing.map(({ path, content }) => ({ path, mode: "100644", type: "blob", content })),
    ];
    const made = await client.request("POST", `${repo.path}/git/trees`, { body: { base_tree: tree, tree: entries } });
    // The second parent keeps the diff against the default branch to exactly the files above, without a force-push.
    const parents = branch === null ? [head] : [branch, head];
    const commit = await client.request("POST", `${repo.path}/git/commits`, { body: { message: TITLE, tree: shaOf(made?.sha), parents } });
    const sha = shaOf(commit?.sha);
    // Recorded before the branch moves: if interrupted in between, the tip is one of these two.
    const record = readSetupRecord(ctx.paths, target.name, repo.id);
    writeSetupRecord(ctx.paths, target.name, { ...record, commits: branch === null ? [sha] : [branch, sha] });
    if (branch === null) await client.request("POST", `${repo.path}/git/refs`, { body: { ref: `refs/heads/${SETUP_BRANCH}`, sha } });
    else await client.request("PATCH", `${repo.path}/git/refs/${refPath(SETUP_BRANCH)}`, { body: { sha, force: false } });
  }
  if (open === undefined) {
    const pull = await client.request("POST", `${repo.path}/pulls`, { body: { ...text, head: SETUP_BRANCH, base: repo.branch } });
    return githubUrl(pull?.html_url);
  }
  if (!current) {
    if (!isId(open.number)) throw unknownAnswer("pull request");
    await client.request("PATCH", `${repo.path}/pulls/${open.number}`, { body: text });
  }
  return githubUrl(open.html_url);
}

/** Temporary failure: a retry continues from the actual state. @param {unknown} error */
function explainRetry(error) {
  if (!(error instanceof GithubError) || !(error.code === "network" || error.code === "rate_limited" || error.status >= 500)) return error;
  return new GithubError(`${error.message}. Aman dijalankan lagi: yang sudah selesai tidak digandakan`, error.code, error.status);
}

/**
 * The github-setup job: bind the repository, store the secrets, then open a pull request for the missing files.
 * Everything that can be checked is checked before anything changes.
 * @param {{ ctx: SetupContext, opened: (repo: AppRepo) => void }} work opened: called once the repository is known and
 *   before anything changes, for the journal
 * @param {string} app
 * @param {{ repo: number, manifest: unknown, separate?: boolean, watch?: string[] }} args separate, for an app that is not
 *   bound yet: it gets files of its own; watch, only then: folders and files whose changes deploy it (none = all)
 */
export async function setupRepo({ ctx: outer, opened }, app, args) {
  const { log } = outer.sys;
  await withAppLock(outer, app, "github", APP_LOCK_WAIT_MS, async () => {
    const ctx = inSpaceOf(outer, app);
    const manifest = checkedManifest(ctx, app, args.manifest);
    const address = await serverAddress(ctx);
    const { repo: bound } = readAppOrigin(ctx.paths, app);
    const separate = (bound?.id === args.repo ? bound.separate : args.separate) === true;
    const target = targetOf(app, { separate });
    const { files } = target;
    // Two apps of one repository write to the same branch.
    const busy = () => "repositori aplikasi lain sedang disiapkan; coba lagi nanti";
    const setUp = () =>
      withRepoToken(ctx, args.repo, SETUP, async (client) => {
        const repo = await openRepo(client, args.repo);
        opened(repo);
        const workflow = separate ? appWorkflow(repo.branch, app, args.watch ?? []) : callerWorkflow(repo.branch);
        const plan = await planSetup(ctx, client, repo, target, manifest.text, workflow);
        const present = await deploySecrets(client, repo, target);
        await bindRepo(ctx, target, repo, separate, present);
        log(`✓ Repositori ${repo.fullName} dapat dibuka dan terhubung dengan aplikasi ini`);
        const { stored, portKept } = await sendKey(ctx, client, repo, target, address, present);
        // GitHub's own time for it, because repoProgress compares it with GitHub's times: this server's clock may differ.
        const secret = await client.request("GET", `${repo.path}/actions/secrets/${files.keySecret}`);
        if (Number.isNaN(Date.parse(secret?.updated_at))) throw unknownAnswer("waktu secret");
        writeSetupRecord(ctx.paths, app, { ...readSetupRecord(ctx.paths, app, repo.id), secretsAt: secret.updated_at });
        log(`✓ Secret tersimpan: ${stored.join(", ")}`);
        if (portKept) log(`! Secret ${PORT_SECRET} sudah ada dan tidak diubah, karena tidak diisi oleh Shiplite. Port SSH server ini: ${address.port}`);
        if (!plan.deploys) log(`! ${files.workflow} di repositori ini tidak memakai Shiplite, jadi aplikasi belum akan di-deploy. Ganti nama berkas itu, lalu ulangi penyiapan.`);
        if (plan.missing.length === 0) {
          log(`✓ ${files.manifest} dan ${files.workflow} sudah ada, jadi tidak ada pull request.${plan.deploys ? " Jalankan ulang workflow Deploy atau lakukan push." : ""}`);
          return;
        }
        for (const { path } of plan.missing) log(`  ditambahkan: ${path}`);
        log(`✓ Pull request: ${await proposeFiles(ctx, client, repo, target, plan, manifest.domains)}`);
      });
    try {
      await withLock(`${ctx.paths.githubLock}.setup`, "github", { sys: ctx.sys, waitMs: SETUP_WAIT_MS, busy }, setUp);
    } catch (error) {
      throw explainRetry(error);
    }
  });
}

// ---- Following the result --------------------------------------------------------------------

/**
 * `cancelled` says why a run with status "failed" ended.
 * @typedef {{ url: string, status: "queued" | "running" | "ok" | "failed", step: string | null, commit: string, cancelled: boolean }} RunView
 */
/** @typedef {{ url: string, state: "open" | "merged" | "closed", mergedAt: string | null }} PullView */

/** `timeout-minutes` of .github/workflows/deploy.yml; the times of a job are whole seconds, and a few are lost at its end. */
export const JOB_LIMIT_MS = 30 * 60_000 - 15_000;

/** Whether a job or a step failed. @param {any} item */
const hasFailed = (item) => item?.conclusion === "failure" || item?.conclusion === "timed_out";

/**
 * Whether GitHub stopped a job at its time limit. It calls that "cancelled", like one that somebody stopped. A job that
 * was only waiting has no steps.
 * @param {any} job
 */
function ranOutOfTime(job) {
  if (job?.conclusion === "timed_out") return true;
  const lasted = Date.parse(job?.completed_at) - Date.parse(job?.started_at);
  return job?.conclusion === "cancelled" && Array.isArray(job.steps) && job.steps.length > 0 && lasted >= JOB_LIMIT_MS;
}

/** The jobs of the last attempt. @param {RepoClient} client @param {string} repoPath @param {number} runId @returns {Promise<any[]>} */
async function readJobs(client, repoPath, runId) {
  const raw = await client.request("GET", `${repoPath}/actions/runs/${runId}/jobs`, { query: { filter: "latest", per_page: "100" } });
  if (!Array.isArray(raw?.jobs)) throw unknownAnswer("pekerjaan workflow");
  return raw.jobs;
}

/** Name of the step where a job stopped; the job's name when no step did. @param {any} job */
function stoppedStep(job) {
  const steps = Array.isArray(job?.steps) ? job.steps : [];
  // A job that GitHub stops by force leaves the step that hung in progress.
  const hung = (/** @type {any} */ item) => item?.conclusion === "cancelled" || item?.status === "in_progress";
  const step = steps.find(hasFailed) ?? (job?.conclusion === "cancelled" ? steps.find(hung) : undefined);
  const name = step?.name ?? job?.name;
  return typeof name === "string" ? oneLine(name).slice(0, MAX_STEP).toWellFormed() || null : null;
}

/**
 * The first job of the last attempt that failed, or else that ran out of time.
 * @param {RepoClient} client
 * @param {string} repoPath
 * @param {number} runId
 * @returns {Promise<{ id: number, step: string | null, timedOut: boolean } | null>} null = none, so the run did not get that far
 */
export async function failedJob(client, repoPath, runId) {
  const jobs = await readJobs(client, repoPath, runId);
  const job = jobs.find(hasFailed) ?? jobs.find(ranOutOfTime);
  if (job === undefined) return null;
  if (!isId(job.id)) throw unknownAnswer("pekerjaan workflow");
  return { id: job.id, step: stoppedStep(job), timedOut: ranOutOfTime(job) };
}

/** Whether a workflow at this commit is Shiplite's. @param {RepoClient} client @param {Pick<Repo, "path">} repo @param {string} sha @param {string} workflow file name */
export async function deploysAt(client, repo, sha, workflow) {
  try {
    const raw = await client.request("GET", `${repo.path}/contents/.github/workflows/${workflow}`, { query: { ref: sha } });
    // Files above 1 MB come without content.
    return raw?.type === "file" && raw.encoding === "base64" && typeof raw.content === "string" && usesShiplite(Buffer.from(raw.content, "base64").toString("utf8"));
  } catch (error) {
    if (error instanceof GithubError && error.status === 404) return false;
    throw error;
  }
}

/**
 * Latest Shiplite deployment run on the default branch: of the merge itself, or started (or re-run) since `since`.
 * @param {RepoClient} client
 * @param {Repo} repo
 * @param {string} workflow file name
 * @param {number} since ms
 * @param {unknown} mergeSha commit of the merge; its run counts whatever its start time says
 * @returns {Promise<RunView | null>}
 */
async function latestRun(client, repo, workflow, since, mergeSha) {
  let raw;
  try {
    raw = await client.request("GET", `${repo.path}/actions/workflows/${workflow}/runs`, { query: { branch: repo.branch, per_page: "20" } });
  } catch (error) {
    if (error instanceof GithubError && error.status === 404) return null; // GitHub does not know the workflow yet
    throw error;
  }
  if (!Array.isArray(raw?.workflow_runs)) throw unknownAnswer("daftar workflow");
  const startOf = (/** @type {any} */ run) => Date.parse(run?.run_started_at ?? run?.created_at);
  // A pull request from a fork can use the same branch name.
  const own = raw.workflow_runs.filter((/** @type {any} */ run) => run?.head_repository?.id === repo.id && run.event !== "pull_request" && (startOf(run) >= since || (typeof mergeSha === "string" && run.head_sha === mergeSha)));
  const [run] = own.sort((/** @type {any} */ a, /** @type {any} */ b) => startOf(b) - startOf(a));
  if (run === undefined) return null;
  if (!isId(run.id)) throw unknownAnswer("workflow");
  const view = { url: githubUrl(run.html_url), commit: shaOf(run.head_sha), cancelled: run.conclusion === "cancelled" };
  if (!(await deploysAt(client, repo, view.commit, workflow))) return null;
  if (run.status !== "completed") return { ...view, status: run.status === "in_progress" ? "running" : "queued", step: null };
  if (run.conclusion === "success") return { ...view, status: "ok", step: null };
  return { ...view, status: "failed", step: stoppedStep((await readJobs(client, repo.path, run.id)).find(hasFailed)) };
}

/**
 * State of the setup pull request and the deployment that follows, asked from GitHub on every call. Workflow logs are
 * not read.
 * @param {SetupContext} ctx
 * @param {string} app
 * @returns {Promise<{ pull: PullView | null, run: RunView | null }>}
 */
export async function repoProgress(ctx, app) {
  const { repo: bound } = readAppOrigin(ctx.paths, app);
  if (bound === null) return { pull: null, run: null };
  return withRepoToken(inSpaceOf(ctx, app), bound.id, READ_PROGRESS, async (client) => {
    const repo = await readRepo(client, bound.id);
    const [newest] = await listPulls(client, repo, { state: "all", per_page: "10" });
    // The pull request opens after the secrets are stored, so one that ended before that is from an earlier setup or
    // registration. Both times are GitHub's, in whole seconds.
    const stored = Date.parse(readSetupRecord(ctx.paths, app, repo.id).secretsAt ?? "");
    const ended = Date.parse(newest?.merged_at ?? newest?.closed_at ?? "");
    // While an app was not set up, a pull request is that of another app in the repository.
    const isOther = Number.isNaN(stored) && partnersOf(ctx.paths, app, repo.id).length > 0;
    const latest = !isOther && (Number.isNaN(ended) || ended >= stored) ? newest : undefined;
    const merged = Date.parse(latest?.merged_at ?? "");
    /** @type {PullView | null} */
    let pull = null;
    if (latest !== undefined) {
      const url = githubUrl(latest.html_url);
      if (Number.isNaN(merged)) pull = { url, state: latest.state === "open" ? "open" : "closed", mergedAt: null };
      else pull = { url, state: "merged", mergedAt: new Date(merged).toISOString() };
    }
    if (pull?.state === "open") return { pull, run: null };
    // An earlier run is not a result of this setup. The merge comes after the secrets, and those after the registration,
    // so the last one known is the latest; the registration time, on this server's clock, serves only without a setup.
    const since = [merged, stored, registeredAt(ctx.paths, app)].find((time) => !Number.isNaN(time)) ?? 0;
    return { pull, run: await latestRun(client, repo, targetOf(app, bound).files.workflowName, since, latest?.merge_commit_sha) };
  });
}
