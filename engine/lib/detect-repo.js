// @ts-check
// Shared by all detection: the repository as detection sees it (paths, sizes and a few small files), and the helpers
// for names, text and notes. The repository is written by others: only names that pass SAFE_RE reach build, start or
// package, and text is read line by line with a length limit.

/** @typedef {import("./registry.js").Language} Language */
/** @typedef {import("./registry.js").Framework} Framework */
/** @typedef {ReturnType<typeof import("./runtime.js").readCatalog>} Catalog */
/** @typedef {{ path: string, size: number }} RepoFile */
/** @typedef {{ code: string, text: string }} Warning */
/** @typedef {{ language: Language, framework: Framework | null, reason: string, manifest: Record<string, any>, warnings: Warning[] }} Proposal */
/**
 * @typedef {Proposal & { built: string[], workspace?: Record<string, any> }} Guess
 *   built: every file and folder that the proposed build writes, except node_modules and vendor; workspace: what is
 *   different in the manifest when the app is a member of a workspace (Repo.member)
 */
/**
 * A folder of a JavaScript workspace: node_modules and the lock file are in the root of the repository, so the app is
 * built and packaged there.
 * @typedef {object} Member
 * @property {string} folder of the app
 * @property {string[]} shared folders with packages the app may use
 * @property {string[]} builds folders of the packages to build before the app, in that order
 * @property {Record<string, unknown>} defaults fields of the package.json in the root that also count for the app
 */

export const MAX_BYTES = 256 * 1024;
/** A common Laravel lock file is already larger than MAX_BYTES. */
export const MAX_LOCK_BYTES = 2 * 1024 * 1024;
/** Size up to which a file is read; a larger one counts as absent. @param {string} path */
export const maxBytes = (path) => (path === "composer.lock" ? MAX_LOCK_BYTES : MAX_BYTES);
/** Limit of "package" in deploy.json. */
export const MAX_PACKAGE = 30;

/** Paths safe to use in a build command: no spaces, quotes, shell characters or leading "-". */
const SAFE_RE = /^[A-Za-z0-9._@][A-Za-z0-9._@+/-]*$/;

/** @param {unknown} value @returns {value is string} */
export const isSafe = (value) =>
  typeof value === "string" && value.length <= 200 && SAFE_RE.test(value) && !value.includes("//") && !(value.includes("..") && value.split("/").includes(".."));

/** @param {string} path */
export const baseOf = (path) => path.slice(path.lastIndexOf("/") + 1);
/** @param {string} path "" = root */
export const dirOf = (path) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
/** @param {string} dir @param {string} name */
export const join = (dir, name) => (dir ? `${dir}/${name}` : name);
/** @param {string} path */
export function depthOf(path) {
  let depth = 0;
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) depth++;
  return depth;
}

/** Nothing of interest lies deeper than three folders; the rest is skipped before any other check. @param {string} path */
export function isCandidate(path) {
  let slash = -1;
  for (let i = 0; i < 4; i++) {
    slash = path.indexOf("/", slash + 1);
    if (slash === -1) return isSafe(path) && !path.includes("node_modules/");
  }
  return false;
}

/** First matches only: a repository with 100,000 similar files must not slow detection down. */
const MAX_MATCHES = 500;
/** @param {string[]} paths @param {(path: string) => boolean} test */
export function matching(paths, test) {
  const out = [];
  for (const path of paths) {
    if (test(path) && out.push(path) === MAX_MATCHES) break;
  }
  return out;
}

// ── Names of files and folders ──────────────────────────────────────────────────────────────────────────────────────────

const CONFIG_EXT = ["ts", "mts", "js", "mjs", "cjs"];
export const configNames = (/** @type {string} */ base) => CONFIG_EXT.map((ext) => `${base}.config.${ext}`);
export const ENV_EXAMPLES = [".env.example", ".env.sample", ".env.template", ".env.dist"];
/** Test code: never part of the running app. */
export const TEST_DIRS = ["test", "tests", "__tests__", "spec", "e2e", "coverage"];
/** Not searched for entry files or projects; most of these are still shipped. */
export const SIDE_DIR_RE = new RegExp(`(?:^|/)(?:${[...TEST_DIRS, "node_modules", "vendor", "docs", "doc", "examples"].join("|")})/`);

/** Folders that are commonly the public one of a PHP app, most common first; the root of the repository comes last. */
export const PHP_PUBLIC = ["public", "web", "webroot", "www", "htdocs", "public_html", "html"];
/** The folder with index.php; "." = the root of the repository. @param {Set<string>} files */
export const phpRoot = (files) => PHP_PUBLIC.find((dir) => files.has(`${dir}/index.php`)) ?? (files.has("index.php") ? "." : null);

// ── Repository ───────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * @typedef {object} Repo
 * @property {RepoFile[]} entries all files with a usable path
 * @property {Set<string>} files all paths
 * @property {string[]} paths safe paths, at most three folders deep
 * @property {Map<string, boolean>} top top-level name → true for a folder
 * @property {(path: string) => string | null} text file content; null = missing or unreadable
 * @property {(path: string) => string[]} lines lines without comments; overlong lines are dropped
 * @property {Record<string, any> | null} pkg package.json; null = missing or broken
 * @property {Record<string, string>} deps all dependencies in package.json
 * @property {Record<string, string>} runtimeDeps the same without devDependencies
 * @property {Record<string, string>} scripts
 * @property {Catalog} catalog
 * @property {Date} now
 * @property {Member | null} member null = the paths above are those of the whole build
 */

/** @param {unknown} value @returns {value is Record<string, any>} */
export const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** @param {string | null} text @returns {Record<string, any> | null} */
export function parseObject(text) {
  if (text === null) return null;
  try {
    const value = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/** The object's own field, never an inherited one. @param {unknown} value @param {string} key @returns {unknown} */
export const own = (value, key) => (isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined);

/** Only name → text pairs, in an object without a prototype. @param {unknown[]} values @returns {Record<string, string>} */
export function strings(...values) {
  /** @type {Record<string, string>} */
  const out = Object.create(null);
  for (const value of values) {
    if (!isObject(value)) continue;
    for (const key of Object.keys(value)) if (typeof value[key] === "string") out[key] = value[key];
  }
  return out;
}

/** Content of a file that was read; null = missing or too large. @param {Record<string, string>} files @param {string} path */
export function contentOf(files, path) {
  const value = own(files, path);
  // PowerShell writes requirements.txt as UTF-16; read as UTF-8 that leaves NUL and U+FFFD behind.
  return typeof value === "string" && value.length <= maxBytes(path) ? value.replace(/[\0\uFEFF\uFFFD]/g, "") : null;
}

/** @typedef {{ tree: RepoFile[], files: Record<string, string>, catalog: Catalog, now?: Date, member?: Member | null }} RepoInput */

/** @param {RepoInput} input @returns {Repo} */
export function readRepo({ tree, files, catalog, now = new Date(), member = null }) {
  const all = new Set();
  /** @type {RepoFile[]} */
  const entries = [];
  /** @type {Map<string, boolean>} */
  const top = new Map();
  /** @type {string[]} */
  const paths = [];
  for (const file of tree) {
    if (typeof file?.path !== "string" || file.path === "") continue;
    const { path } = file;
    all.add(path);
    entries.push(file);
    const slash = path.indexOf("/");
    top.set(slash === -1 ? path : path.slice(0, slash), slash !== -1);
    if (isCandidate(path)) paths.push(path);
  }
  const text = (/** @type {string} */ path) => contentOf(files, path);
  const parsed = parseObject(text("package.json"));
  const pkg = parsed && member ? { ...member.defaults, ...parsed } : parsed;
  /** @type {Map<string, string[]>} */
  const cache = new Map();
  const lines = (/** @type {string} */ path) => {
    const known = cache.get(path) ?? codeLines(text(path) ?? "");
    cache.set(path, known);
    return known;
  };
  return {
    entries,
    files: all,
    paths,
    top,
    text,
    lines,
    pkg,
    deps: strings(own(pkg, "optionalDependencies"), own(pkg, "devDependencies"), own(pkg, "dependencies")),
    runtimeDeps: strings(own(pkg, "optionalDependencies"), own(pkg, "dependencies")),
    scripts: strings(own(pkg, "scripts")),
    catalog,
    now,
    member,
  };
}

export const MAX_LINES = 20_000;
/** Patterns only run on lines of ≤ 500 characters, so time stays proportional to file size. @param {string} text */
export const codeLines = (text) => text.split("\n", MAX_LINES).filter((line) => line.length <= 500 && !/^\s*(?:\/\/|#|\*|\/\*)/.test(line));

/** First match: group 1. @param {string[]} lines @param {RegExp} re @returns {string | null} */
export function find(lines, re) {
  for (const line of lines) {
    const match = re.exec(line);
    if (match) return match[1] ?? match[0];
  }
  return null;
}

/** @param {Repo} r @param {string} base e.g. "next" @returns {string | null} */
export const configOf = (r, base) => configNames(base).find((name) => r.files.has(name)) ?? null;

/** Simple relative path from a config file. @param {string | null} value @param {string} fallback */
export function folder(value, fallback) {
  const clean = (value ?? "").replace(/^\.\//, "").replace(/\/$/, "");
  return isSafe(clean) && clean !== "." ? clean : fallback;
}

/** @param {string} code @param {string} text @returns {Warning} */
export const warn = (code, text) => ({ code, text });

/** One line, without characters that cannot be seen or turn the text around, for text from the repository. @param {string} text */
export const oneLine = (text) => text.replace(/[\s\p{C}]+/gu, " ").trim();

/**
 * Top-level entries to ship for languages that run their source code: folders first, then files.
 * @param {Repo} r
 * @param {string[]} base paths that are always shipped
 * @param {{ skip?: string[], keep?: string[], site?: boolean, open?: boolean }} [opts] site: every folder may be part of
 *   the site, also "tests"; open: the package itself is served, so database dumps and scripts stay out
 * @returns {{ list: string[], warnings: Warning[] }}
 */
export function shipped(r, base, opts = {}) {
  const skip = new Set(["node_modules", "deploy.json", ...(opts.site ? [] : TEST_DIRS), ...(opts.skip ?? [])]);
  const isLeftOut = (/** @type {string} */ name) => NOT_SHIPPED_RE.test(name) || (opts.open === true && NOT_PUBLIC_RE.test(name));
  /** @type {[string, boolean][]} */
  const found = [];
  let odd = false;
  for (const [name, dir] of r.top) {
    if ((name.startsWith(".") && !opts.keep?.includes(name)) || skip.has(name) || base.includes(name) || (!dir && isLeftOut(name))) continue;
    if (isSafe(name)) found.push([name, dir]);
    else odd = true;
    if (found.length === MAX_MATCHES) break;
  }
  found.sort((a, b) => Number(b[1]) - Number(a[1]) || (a[0] < b[0] ? -1 : 1));
  const list = [...base, ...found.map(([name]) => name)];
  const warnings = [];
  if (list.length > MAX_PACKAGE) {
    warnings.push(warn("package-limit", `Paket paling banyak memuat ${MAX_PACKAGE} berkas atau folder di tingkat teratas. Pindahkan sebagian ke folder, lalu periksa isian paket.`));
  }
  if (odd) {
    warnings.push(warn("package-name", "Ada nama berkas atau folder dengan spasi atau karakter khusus yang tidak ikut dikirim. Ganti namanya jika dibutuhkan aplikasi."));
  }
  return { list: list.slice(0, MAX_PACKAGE), warnings };
}

/** Documentation, lock files and tool files, by their full name: anything else may be needed at run time. */
const NOT_SHIPPED_RE = new RegExp(
  `^(?:${[
    "(?:README|LICEN[CS]E|CHANGELOG|CONTRIBUTING)(?:\\.(?:md|txt|rst))?",
    "Dockerfile|Makefile|Procfile|(?:docker-)?compose(?:\\.[\\w-]{1,30})?\\.ya?ml|phpunit\\.xml(?:\\.dist)?",
    "package-lock\\.json|npm-shrinkwrap\\.json|pnpm-(?:lock|workspace)\\.yaml|(?:yarn|composer|uv|poetry|Pipfile|Cargo)\\.lock|bun\\.lockb?",
    "requirements(?:[-_.][\\w-]{1,30})?\\.txt|pyproject\\.toml|Pipfile",
  ].join("|")})$`,
  "i",
);
/** Files that must not be downloadable when the package itself is served. */
const NOT_PUBLIC_RE = /\.(?:sql|sh)$|^(?:package|composer)\.json$/i;

/** Names shown in one message. */
export const MAX_NAMES = 5;
/** @param {string[]} names */
export function listed(names) {
  const unique = [...new Set(names)];
  const shown = unique.length > MAX_NAMES ? [...unique.slice(0, MAX_NAMES), `${unique.length - MAX_NAMES} lainnya`] : unique;
  return shown.length < 2 ? (shown[0] ?? "") : `${shown.slice(0, -1).join(", ")} dan ${shown.at(-1)}`;
}

/** Whether a path is one of the folders or lies in one. @param {string} path @param {string[]} dirs */
export const isWithin = (path, dirs) => dirs.some((dir) => path === dir || path.startsWith(`${dir}/`));

/** Without folders inside another one of the list. @param {string[]} dirs @param {string[]} [taken] */
export function topmost(dirs, taken = []) {
  const kept = new Set(taken);
  return dirs.sort().filter((dir) => {
    for (let slash = dir.indexOf("/"); slash !== -1; slash = dir.indexOf("/", slash + 1)) if (kept.has(dir.slice(0, slash))) return false;
    if (kept.has(dir)) return false;
    kept.add(dir);
    return true;
  });
}

/** The first example of the variables that can be read. @param {Repo} r */
export const envExample = (r) => ENV_EXAMPLES.find((name) => r.files.has(name) && r.text(name) !== null);
