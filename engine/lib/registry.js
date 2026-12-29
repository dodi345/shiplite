// @ts-check
// Daftar app di /srv/apps: lokasi file per app, manifest aktif, dan state deploy.
import fs from "node:fs";
import path from "node:path";
import { DeployError } from "./errors.js";
import { NAME_RE, parseManifest } from "./manifest.js";
import { must } from "./system.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./system.js").System} System */
/** @typedef {import("./manifest.js").Manifest} Manifest */

/**
 * @typedef {object} ReleaseRef
 * @property {string} release nama folder di releases/
 * @property {string} sha
 * @property {string} at waktu ISO UTC
 * @property {string} [repository] pemilik/repo GitHub (untuk link commit di panel)
 * @property {string} [title] judul commit (baris pertama, sudah dibersihkan)
 */

/**
 * @typedef {object} AppState
 * @property {string} name
 * @property {ReleaseRef | null} current
 * @property {ReleaseRef | null} previous
 * @property {(ReleaseRef & { result: "ok" | "failed" | "rollback", error?: string, doneAt?: string })[]} history at: when the
 *   deployment began; doneAt: when it had worked
 * @property {unknown} [space] owner of the folder once the app is removed without its data (lib/spaces.js); readState
 *   leaves it out: app.json decides while the app is registered, and a copy here could be older than a move
 */

const LANGUAGES = /** @type {const} */ (["node", "php", "python", "go", "rust", "bun", "static", "other"]);
const FRAMEWORKS = /** @type {const} */ ([
  "next", "astro", "nuxt", "svelte", "vite", "react", "vue", "express",
  "fastify", "hono", "nestjs", "laravel", "django", "flask", "fastapi", "elysia",
]);

/** @typedef {(typeof LANGUAGES)[number]} Language */
/** @typedef {(typeof FRAMEWORKS)[number]} Framework */
/** @typedef {{ id: number, fullName: string, separate?: boolean }} AppRepo separate: the app has its own files beside those of other apps (repo-files.js) */
/** @typedef {{ language: Language | null, framework: Framework | null, repo: AppRepo | null }} AppOrigin */

/**
 * @param {PlatformPaths} paths
 * @param {string} name
 */
export function appPaths(paths, name) {
  const dir = path.join(paths.apps, name);
  const dropInDir = path.join(paths.systemdDir, `app@${name}.service.d`);
  return {
    dir,
    registration: path.join(dir, "app.json"),
    releases: path.join(dir, "releases"),
    current: path.join(dir, "current"),
    shared: path.join(dir, "shared"),
    env: path.join(dir, "shared", ".env"),
    state: path.join(dir, "state.json"),
    lock: path.join(dir, ".deploy.lock"),
    /** Failed deployments and the last build on GitHub (lib/failures.js). A file of its own: older versions ignore it. */
    failures: path.join(dir, "failures.json"),
    failuresLock: path.join(dir, ".failures.lock"),
    site: path.join(paths.caddySites, `${name}.caddy`),
    dropInDir,
    dropIn: path.join(dropInDir, "10-deploy.conf"),
    unit: `app@${name}.service`,
    user: `app-${name}`,
  };
}

/** @typedef {ReturnType<typeof appPaths>} AppPaths */

/** uid of the app's user, or null when it cannot be read as a number above 0. @param {System} sys @param {string} user */
function appUid(sys, user) {
  const uid = sys.run("id", ["-u", user]).stdout.trim();
  return /^[0-9]+$/.test(uid) && Number(uid) > 0 ? uid : null;
}

/**
 * The app may never have a `systemd --user` manager: through it, reached over a held /proc/<pid>/root and the system bus,
 * it could start processes outside its isolation. Masking user@<uid>.service makes logind refuse to start it, so enabling
 * linger has no effect. Idempotent: when the unit is already a link to /dev/null the mask is skipped, so sync does not
 * reload systemd for nothing.
 * @param {System} sys @param {PlatformPaths} paths @param {string} user
 */
export function maskUserManager(sys, paths, user) {
  const uid = appUid(sys, user);
  if (uid === null) return;
  try {
    if (fs.readlinkSync(path.join(paths.systemdDir, `user@${uid}.service`)) === "/dev/null") return;
  } catch {
    // Not a link, or not there: mask it below.
  }
  must(sys.run, "systemctl", ["mask", `user@${uid}.service`]);
}

/** Undo maskUserManager, before the user is removed and the uid can be reused. @param {System} sys @param {string} user */
export function unmaskUserManager(sys, user) {
  const uid = appUid(sys, user);
  if (uid !== null) sys.run("systemctl", ["unmask", `user@${uid}.service`]);
}

/**
 * Whether Caddy serves this app's files directly. Decided from the files, not the active manifest: `activate` always
 * writes the service drop-in for a service and removes it for a static site, so a live static site whose deploy.json
 * cannot be read is still recognised (and not wrongly closed to Caddy). An app not yet deployed is not served.
 * @param {AppPaths} app
 */
export function servesFiles(app) {
  return fs.existsSync(app.current) && !fs.existsSync(app.dropIn);
}

/**
 * Who may read an app's release folder. A service's code is closed (root:app-<name>, 0750): its own user reads it through
 * the group, every other app's user is refused, however it reaches the host's view. A static site's files are public and
 * Caddy (another user) must read them, so the folder stays world-readable. The files inside keep their own owner and mode.
 * Idempotent; a no-op when the folder is not there yet.
 * @param {System} sys @param {AppPaths} app
 * @param {boolean} [served] Caddy serves this app's files. Omit to decide from the files (servesFiles), right before the
 * chmod and after the chown, so the decision reflects what `activate` left on disk; the deploy itself passes it directly.
 */
export function protectReleases(sys, app, served) {
  if (!fs.existsSync(app.releases)) return;
  if (process.getuid?.() === 0) must(sys.run, "chown", [`root:${app.user}`, app.releases]);
  fs.chmodSync(app.releases, (served ?? servesFiles(app)) ? 0o755 : 0o750);
}

/** The paths of the folders above a relative path, from the top. @param {string} rel */
export const foldersAbove = (rel) => rel.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));

/** @param {string} folder relative to shared/ */
export const notAFolder = (folder) => new DeployError(`shared/${folder} bukan folder biasa; periksa folder itu di server`);

/**
 * The folders above a nested shared folder, in shared/: of root, and the app can only pass through. One that belonged to
 * the app before may hold links it made, so each is closed before anything in it is looked at.
 * @param {System} sys
 * @param {AppPaths} app
 * @param {string} shared
 */
export function makeSharedParents(sys, app, shared) {
  for (const parent of foldersAbove(shared)) {
    const folder = path.join(app.shared, parent);
    const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
    if (stat === undefined) fs.mkdirSync(folder, { mode: 0o700 });
    else if (!stat.isDirectory()) throw notAFolder(parent);
    must(sys.run, "chown", [`root:${app.user}`, folder]);
    fs.chmodSync(folder, 0o750);
  }
}

const ENV_TEMPLATE = `# .env aplikasi ini. Dibaca systemd saat start (EnvironmentFile); hanya root yang dapat membaca.
# Format: NAMA=nilai, satu per baris, tanpa spasi di sekitar "=". Baris diawali # diabaikan.
# Setelah diubah: sudo shiplite restart <nama>
`;

/**
 * Akun app: user sistem app-<nama>, folder releases/ dan shared/ (root:app-<nama> 750), .env dari template (600),
 * dan app.json. Tidak membuat key deploy GitHub (itu `shiplite register`). Folder lama dari app yang dihapus tanpa
 * --purge dipakai lagi (.env, data, riwayat), tapi app dianggap belum pernah di-deploy.
 * @param {{ paths: PlatformPaths, sys: System }} ctx
 * @param {string} name nama app yang sudah divalidasi (NAME_RE)
 * @param {{ reservedPort?: number, origin?: Partial<AppOrigin>, space?: string }} [opts] reservedPort: port reserved until
 *   the first deployment; origin: already passed originProblem; space: the caller has checked that it exists and may use
 *   this name, not given = main
 * @returns {boolean} true kalau baru dibuat; false kalau sudah terdaftar (tidak ada yang diubah)
 */
export function createAppAccount(ctx, name, opts = {}) {
  const { paths, sys } = ctx;
  if (!NAME_RE.test(name)) throw new Error(`nama aplikasi tidak valid: ${name}`);
  const app = appPaths(paths, name);
  if (fs.existsSync(app.registration)) return false;
  if (sys.run("id", ["-u", app.user]).status !== 0) {
    must(sys.run, "useradd", [
      "--system",
      "--user-group",
      "--no-create-home",
      "--home-dir",
      "/nonexistent",
      "--shell",
      "/usr/sbin/nologin",
      app.user,
    ]);
  }
  // The owner first: a folder without app.json belongs to the space in state.json.
  fs.mkdirSync(app.dir, { recursive: true });
  if (opts.space !== undefined || fs.existsSync(app.state)) {
    writeState(app, { ...readState(app, name), current: null, previous: null, space: opts.space });
  }
  fs.mkdirSync(app.releases, { recursive: true });
  fs.mkdirSync(app.shared, { recursive: true });
  fs.chmodSync(app.dir, 0o755);
  must(sys.run, "chown", [`root:${app.user}`, app.shared]);
  fs.chmodSync(app.shared, 0o750);
  // Closed until a deployment: a static site opens it again, a service keeps it shut.
  protectReleases(sys, app, false);
  maskUserManager(sys, paths, app.user);
  if (!fs.existsSync(app.env)) {
    const tmp = `${app.env}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, ENV_TEMPLATE.replace("<nama>", name), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, app.env);
  }
  // Layanan release lama sudah dihapus bersama registrasinya; tanpa ini app tampak aktif padahal tidak jalan.
  fs.rmSync(app.current, { force: true });
  const { language, framework, repo } = opts.origin ?? {};
  const registration = { name, created_at: sys.now().toISOString(), reserved_port: opts.reservedPort, language, framework, repo, space: opts.space };
  fs.writeFileSync(app.registration, `${JSON.stringify(registration, null, 2)}\n`);
  return true;
}

/**
 * @param {PlatformPaths} paths
 * @param {string} name
 */
export function isRegistered(paths, name) {
  return NAME_RE.test(name) && fs.existsSync(appPaths(paths, name).registration);
}

/** @param {PlatformPaths} paths */
export function listAppNames(paths) {
  if (!fs.existsSync(paths.apps)) return [];
  return fs
    .readdirSync(paths.apps)
    .filter((name) => isRegistered(paths, name))
    .sort();
}

/**
 * Port yang dipesan saat mendaftar (berlaku sampai deploy pertama); null = tidak ada.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {number | null}
 */
export function reservedPort(paths, name) {
  try {
    const port = JSON.parse(fs.readFileSync(appPaths(paths, name).registration, "utf8")).reserved_port;
    return Number.isInteger(port) ? port : null;
  } catch {
    return null;
  }
}

/**
 * Manifest release yang sedang aktif; null kalau belum pernah deploy atau rusak.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {Manifest | null}
 */
export function readActiveManifest(paths, name) {
  return readManifestIn(path.join(appPaths(paths, name).current), name);
}

/** Batas ukuran deploy.json. */
export const MANIFEST_MAX_BYTES = 1024 * 1024;

/**
 * Isi deploy.json satu release. Dibaca root, sedangkan release dari Shiplite sebelum 0.4 bisa berisi symlink ke data
 * app, yang isinya bisa ditukar app kapan saja (JSON lain, FIFO yang menggantung pembacanya). Jadi symlink tidak
 * diikuti, FIFO tidak ditunggu, dan hanya berkas biasa berukuran wajar yang dibaca.
 * @param {string} releaseDir
 * @returns {string}
 */
export function readManifestText(releaseDir) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(path.join(releaseDir, "deploy.json"), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MANIFEST_MAX_BYTES) throw new Error("deploy.json bukan berkas biasa atau terlalu besar");
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @param {string} releaseDir
 * @param {string} name app pemilik release; manifest atas nama app lain dianggap rusak
 * @returns {Manifest | null}
 */
export function readManifestIn(releaseDir, name) {
  try {
    const manifest = parseManifest(JSON.parse(readManifestText(releaseDir)));
    return manifest.name === name ? manifest : null;
  } catch {
    return null;
  }
}

/**
 * Release yang ditunjuk symlink current (nama folder), atau null.
 * @param {AppPaths} app
 */
export function currentRelease(app) {
  try {
    return path.basename(fs.readlinkSync(app.current));
  } catch {
    return null;
  }
}

const RESULTS = new Set(["ok", "failed", "rollback"]);

/**
 * Satu catatan versi dari state.json; null kalau field wajibnya tidak ada atau salah jenis. Field tambahan yang salah
 * jenis dibuang. Berkas yang rusak di satu app tidak boleh menggagalkan daftar semua app.
 * @param {any} raw
 */
function releaseRef(raw) {
  if (["release", "sha", "at"].some((field) => typeof raw?.[field] !== "string")) return null;
  const ref = { ...raw };
  for (const field of ["repository", "title", "error", "doneAt"]) if (typeof ref[field] !== "string") delete ref[field];
  return ref;
}

/**
 * @param {AppPaths} app
 * @param {string} name
 * @returns {AppState}
 */
export function readState(app, name) {
  /** @type {any} */
  let state = null;
  try {
    state = JSON.parse(fs.readFileSync(app.state, "utf8"));
  } catch {
    // belum pernah di-deploy, atau bukan JSON
  }
  /** @type {any[]} */
  const history = Array.isArray(state?.history) ? state.history : [];
  return {
    name,
    current: releaseRef(state?.current),
    previous: releaseRef(state?.previous),
    history: history.filter((entry) => RESULTS.has(entry?.result)).map(releaseRef).filter((entry) => entry !== null),
  };
}

const HISTORY_KEEP = 20;

/**
 * The newest 20, and always the last time that the current and the previous release worked: many that failed must not push
 * the version that runs out of the list.
 * @param {AppState} state
 */
function keptHistory({ current, previous, history }) {
  const worked = [current, previous].flatMap((ref) => history.findLast((entry) => entry.release === ref?.release && entry.result !== "failed") ?? []);
  const kept = new Set(worked);
  for (const entry of history.toReversed()) if (kept.size < HISTORY_KEEP) kept.add(entry);
  return history.filter((entry) => kept.has(entry));
}

/**
 * Hanya root yang boleh membaca (600): riwayat dan judul commit satu app bukan urusan app lain.
 * @param {AppPaths} app
 * @param {AppState} state
 */
export function writeState(app, state) {
  const tmp = `${app.state}.tmp`;
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, `${JSON.stringify({ ...state, history: keptHistory(state) }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, app.state);
}

/**
 * @template {string} T
 * @param {readonly T[]} list
 * @param {unknown} value
 * @returns {T | null}
 */
const oneOf = (list, value) => list.find((item) => item === value) ?? null;

/** @param {any} value @returns {AppRepo | null} */
function appRepo(value) {
  const { id, fullName, separate } = value ?? {};
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return typeof fullName === "string" && /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(fullName) ? { id, fullName, ...(separate === true ? { separate } : {}) } : null;
}

/**
 * Bahasa app yang didaftarkan tanpa mencatatnya (sebelum 0.5): dari manifest aktif.
 * @param {Manifest | null} manifest
 * @returns {Language | null}
 */
function manifestLanguage(manifest) {
  if (manifest === null) return null;
  if (manifest.type !== "binary") return manifest.type;
  return /** @type {const} */ (["go", "rust", "bun"]).find((tool) => manifest[tool] !== null) ?? "other";
}

/**
 * Asal app untuk ditampilkan: bahasa, framework, dan repositori. Nilai yang tidak dikenal dibaca null.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {AppOrigin}
 */
export function readAppOrigin(paths, name) {
  /** @type {any} */
  let stored = null;
  try {
    stored = JSON.parse(fs.readFileSync(appPaths(paths, name).registration, "utf8"));
  } catch {
    // tidak terdaftar, atau rusak
  }
  const language = stored?.language ?? null;
  return {
    language: language === null ? manifestLanguage(readActiveManifest(paths, name)) : oneOf(LANGUAGES, language),
    framework: oneOf(FRAMEWORKS, stored?.framework),
    repo: appRepo(stored?.repo),
  };
}

/** When the app was registered, in ms on this server's clock; NaN = unknown. @param {PlatformPaths} paths @param {string} name */
export function registeredAt(paths, name) {
  try {
    return Date.parse(JSON.parse(fs.readFileSync(appPaths(paths, name).registration, "utf8")).created_at);
  } catch {
    return Number.NaN; // not registered, or broken
  }
}

/** @type {{ [K in keyof AppOrigin]: (value: unknown) => AppOrigin[K] }} */
const ORIGIN_FIELDS = {
  language: (value) => oneOf(LANGUAGES, value),
  framework: (value) => oneOf(FRAMEWORKS, value),
  repo: appRepo,
};
const ORIGIN_KEYS = /** @type {(keyof AppOrigin)[]} */ (Object.keys(ORIGIN_FIELDS));

/**
 * The invalid origin field; null = all of them can be stored.
 * @param {Partial<Record<keyof AppOrigin, unknown>>} patch
 * @returns {string | null}
 */
export function originProblem(patch) {
  const bad = ORIGIN_KEYS.find((key) => (patch[key] ?? null) !== null && ORIGIN_FIELDS[key](patch[key]) === null);
  return bad === undefined ? null : `${bad} tidak valid`;
}

/**
 * Replace part of app.json; other fields stay.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {Record<string, unknown>} patch
 */
function updateRegistration(paths, name, patch) {
  if (!isRegistered(paths, name)) throw new Error(`aplikasi "${name}" belum terdaftar`);
  const file = appPaths(paths, name).registration;
  const stored = { ...JSON.parse(fs.readFileSync(file, "utf8")), ...patch };
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(stored, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/**
 * Store the origin fields named in patch in app.json; other fields stay. null clears a field; any other invalid value is
 * rejected.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {Partial<AppOrigin>} patch
 */
export function writeAppOrigin(paths, name, patch) {
  const problem = originProblem(patch);
  if (problem !== null) throw new Error(`aplikasi "${name}": ${problem}`);
  const given = ORIGIN_KEYS.filter((key) => patch[key] !== undefined);
  updateRegistration(paths, name, Object.fromEntries(given.map((key) => [key, patch[key] === null ? null : ORIGIN_FIELDS[key](patch[key])])));
}

/** Its members may open agent.sock: apps with `shiplite agent-access`, and the panel. */
export const AGENT_GROUP = "platform-agent";

/**
 * Whether the user of an app may use agent.sock now. A process that runs keeps the group it was started with.
 * @param {System} sys
 * @param {string} user
 * @returns {boolean | null} null = it cannot be determined
 */
export function hasAgentAccess(sys, user) {
  const { status, stdout } = sys.run("getent", ["group", AGENT_GROUP]);
  if (status === 2) return false; // there is no such group
  return status === 0 ? (stdout.trim().split(":")[3] ?? "").split(",").includes(user) : null;
}

/**
 * Give an app to another space, in one write. Until endMove, app.json also says where it came from.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {{ from: string, to: string, unlink: boolean }} move unlink: forget the repository
 */
export function writeMove(paths, name, { from, to, unlink }) {
  updateRegistration(paths, name, { space: to, moving_from: from, shared_domains: undefined, ...(unlink ? { repo: null } : {}) });
}

/**
 * Domains of other apps that root let this app answer a part of (`domain-share`). Apps of one repository need no permission.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {string[]}
 */
export function sharedDomains(paths, name) {
  try {
    const { shared_domains: domains } = JSON.parse(fs.readFileSync(appPaths(paths, name).registration, "utf8"));
    return Array.isArray(domains) ? domains.filter((domain) => typeof domain === "string") : [];
  } catch {
    return []; // not registered, or broken
  }
}

/** @param {PlatformPaths} paths @param {string} name @param {string} domain already checked @param {boolean} allowed */
export function writeSharedDomain(paths, name, domain, allowed) {
  const others = sharedDomains(paths, name).filter((other) => other !== domain);
  updateRegistration(paths, name, { shared_domains: allowed ? [...others, domain] : others });
}

/** @param {PlatformPaths} paths @param {string} name */
export const endMove = (paths, name) => updateRegistration(paths, name, { moving_from: undefined });

/** The space an app came from in a move that was not finished; null = none. @param {PlatformPaths} paths @param {string} name @returns {string | null} */
export function movingFrom(paths, name) {
  try {
    const { moving_from: from } = JSON.parse(fs.readFileSync(appPaths(paths, name).registration, "utf8"));
    return typeof from === "string" ? from : null;
  } catch {
    return null; // not registered, or broken
  }
}

/** Apps by repository id, in the order of listAppNames. @param {PlatformPaths} paths @returns {Map<number, string[]>} */
export function appsByRepo(paths) {
  /** @type {Map<number, string[]>} */
  const apps = new Map();
  for (const name of listAppNames(paths)) {
    const { repo } = readAppOrigin(paths, name);
    if (repo !== null) apps.set(repo.id, [...(apps.get(repo.id) ?? []), name]);
  }
  return apps;
}

/**
 * Repository setup record in app.json.
 * @typedef {object} SetupRecord
 * @property {number} repo repository id; a record for another repository does not count
 * @property {string[]} commits commits made by Shiplite that may be the tip of the shiplite/setup branch
 * @property {string | null} secretsAt when the secrets were last stored by a setup, on GitHub's clock
 * @property {string[]} stored DEPLOY_* secrets in the repository that were stored by Shiplite, not by its owner
 * @property {boolean} mayReplace root allowed replacing the owner's own DEPLOY_* secrets (github-link)
 */

/**
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {number} repo
 * @returns {SetupRecord} empty when missing, broken, or for another repository
 */
export function readSetupRecord(paths, name, repo) {
  /** @type {any} */
  let stored = null;
  try {
    stored = JSON.parse(fs.readFileSync(appPaths(paths, name).registration, "utf8")).github_setup;
  } catch {
    // not registered, or broken
  }
  if (stored?.repo !== repo) return { repo, commits: [], secretsAt: null, stored: [], mayReplace: false };
  const texts = (/** @type {unknown} */ list) => (Array.isArray(list) ? list.filter((item) => typeof item === "string") : []);
  const secretsAt = typeof stored.secretsAt === "string" ? stored.secretsAt : null;
  return { repo, commits: texts(stored.commits), secretsAt, stored: texts(stored.stored), mayReplace: stored.mayReplace === true };
}

/** @param {PlatformPaths} paths @param {string} name @param {SetupRecord} record */
export const writeSetupRecord = (paths, name, record) => updateRegistration(paths, name, { github_setup: record });

/**
 * What the setups of a repository know together: apps that share it also share its setup branch and most secrets.
 * @param {PlatformPaths} paths
 * @param {string} name counts too when it is not bound yet
 * @param {number} repo
 * @returns {Pick<SetupRecord, "commits" | "stored">}
 */
export function sharedSetup(paths, name, repo) {
  const records = [...new Set([name, ...(appsByRepo(paths).get(repo) ?? [])])].map((app) => readSetupRecord(paths, app, repo));
  return { commits: [...new Set(records.flatMap(({ commits }) => commits))], stored: [...new Set(records.flatMap(({ stored }) => stored))] };
}

/**
 * An app that leaves a repository tells one that stays what it did there: otherwise that looks like the work of others.
 * @param {PlatformPaths} paths
 * @param {AppRepo} repo
 * @param {SetupRecord} record of the app that left
 */
export function passOnSetup(paths, repo, record) {
  const [heir] = appsByRepo(paths).get(repo.id) ?? [];
  if (heir === undefined) return;
  const now = readSetupRecord(paths, heir, repo.id);
  // Its own key went with it.
  const stored = record.stored.filter((secret) => !secret.startsWith("DEPLOY_SSH_KEY"));
  writeSetupRecord(paths, heir, { ...now, commits: [...new Set([...now.commits, ...record.commits])], stored: [...new Set([...now.stored, ...stored])] });
}
