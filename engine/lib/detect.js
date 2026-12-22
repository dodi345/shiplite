// @ts-check
// Proposes language, framework and deploy.json from a repository's file list and a few small files. Pure: no network,
// process or eval. The repository is written by others, so only names that pass SAFE_RE reach build, start or package;
// text is read line by line with a length limit; values from .env.example never leave this module.
import { ManifestError, parseManifest } from "./manifest.js";

/** @typedef {import("./registry.js").Language} Language */
/** @typedef {import("./registry.js").Framework} Framework */
/** @typedef {ReturnType<typeof import("./runtime.js").readCatalog>} Catalog */
/** @typedef {{ path: string, size: number }} RepoFile */
/** @typedef {{ code: string, text: string }} Warning */
/** @typedef {{ language: Language, framework: Framework | null, reason: string, manifest: Record<string, any>, warnings: Warning[] }} Guess */
/** @typedef {{ name: string, buildTime: boolean }} EnvName */
/**
 * @typedef {Guess & { envNames: EnvName[],
 *   existing: { deployJson: Record<string, any> | null, deployJsonProblems: string[], workflow: boolean } }} Detection
 */

const MAX_FILES = 20;
const MAX_BYTES = 256 * 1024;
/** Limit of "package" in deploy.json. */
const MAX_PACKAGE = 30;
/** Deeper JSON breaks JSON.stringify further on; deploy.json needs four levels. */
const MAX_DEPTH = 50;
const WORKFLOW = ".github/workflows/deploy.yml";
const LARAVEL_BOOTSTRAP = "bootstrap/app.php";
/** Listen address for servers that only read it from a variable; loaded with node --env-file. */
const LISTEN_FILE = "listen.env";
/** Toolchain versions when the repository names none; the same as in engine/templates. */
const TOOL_VERSIONS = { go: "1.27", rust: "1.100", bun: "1.5" };

/** Paths safe to use in a build command: no spaces, quotes, shell characters or leading "-". */
const SAFE_RE = /^[A-Za-z0-9._@][A-Za-z0-9._@+/-]*$/;
/** Start arguments: the same set manifest.js accepts. */
const ARG_RE = /^[A-Za-z0-9._/:=@+,-]+$/;

/** @param {unknown} value @returns {value is string} */
const isSafe = (value) =>
  typeof value === "string" && value.length <= 200 && SAFE_RE.test(value) && !value.includes("//") && !(value.includes("..") && value.split("/").includes(".."));

/** @param {string} path */
const baseOf = (path) => path.slice(path.lastIndexOf("/") + 1);
/** @param {string} path "" = root */
const dirOf = (path) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
/** @param {string} dir @param {string} name */
const join = (dir, name) => (dir ? `${dir}/${name}` : name);
/** @param {string} path */
function depthOf(path) {
  let depth = 0;
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) depth++;
  return depth;
}

/** Nothing of interest lies deeper than three folders; the rest is skipped before any other check. @param {string} path */
function isCandidate(path) {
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
function matching(paths, test) {
  const out = [];
  for (const path of paths) {
    if (test(path) && out.push(path) === MAX_MATCHES) break;
  }
  return out;
}

// ── Files to read ───────────────────────────────────────────────────────────────────────────────────────────────

const CONFIG_EXT = ["ts", "mts", "js", "mjs", "cjs"];
const configNames = (/** @type {string} */ base) => CONFIG_EXT.map((ext) => `${base}.config.${ext}`);
const ENV_EXAMPLES = [".env.example", ".env.sample", ".env.template", ".env.dist"];

/** Root files, most decisive first. */
const ROOT_FILES = [
  "deploy.json", "package.json", "composer.json", "go.mod", "Cargo.toml", "pyproject.toml", "requirements.txt",
  ...configNames("next"), ...configNames("astro"), ...configNames("nuxt"), ...configNames("svelte"), ...configNames("vite"),
  ...ENV_EXAMPLES, ".nvmrc", ".node-version", ".python-version",
];

const JS_ENTRIES = ["server", "index", "main", "app"].flatMap((name) =>
  ["src/", ""].flatMap((dir) => ["ts", "js", "mjs"].map((ext) => `${dir}${name}.${ext}`)),
);
const PY_ENTRY_NAMES = ["wsgi.py", "main.py", "app.py", "server.py", "run.py", "application.py", "hello.py", "__init__.py"];
/** Test code: never part of the running app. */
const TEST_DIRS = ["test", "tests", "__tests__", "spec", "e2e", "coverage"];
/** Not searched for entry files or projects; most of these are still shipped. */
const SIDE_DIR_RE = new RegExp(`(?:^|/)(?:${[...TEST_DIRS, "node_modules", "vendor", "docs", "doc", "examples"].join("|")})/`);

/** Possible Python entry files, closest to the root first. @param {string[]} paths */
function pythonEntries(paths) {
  const rank = (/** @type {string} */ p) => depthOf(p) * 10 + PY_ENTRY_NAMES.indexOf(baseOf(p));
  return matching(paths, (p) => p.endsWith(".py") && depthOf(p) <= 2 && PY_ENTRY_NAMES.includes(baseOf(p)) && !SIDE_DIR_RE.test(p))
    .sort((a, b) => rank(a) - rank(b));
}

/** @param {string[]} paths @param {string} name @param {number} depth */
const named = (paths, name, depth) =>
  matching(paths, (p) => p.endsWith(name) && baseOf(p) === name && depthOf(p) <= depth && !SIDE_DIR_RE.test(p)).sort((a, b) => depthOf(a) - depthOf(b));

/**
 * Files worth reading: at most 20, each ≤ 256 KB, root files first.
 * @param {RepoFile[]} tree
 * @returns {string[]}
 */
export function filesToRead(tree) {
  const paths = [];
  for (const file of tree) {
    if (Number.isFinite(file?.size) && file.size <= MAX_BYTES && typeof file.path === "string" && isCandidate(file.path)) paths.push(file.path);
  }
  const has = new Set(paths);
  const manage = named(paths, "manage.py", 1)[0];
  const wanted = [
    ...ROOT_FILES,
    WORKFLOW,
    LARAVEL_BOOTSTRAP,
    ...(manage ? [manage, ...named(paths, "settings.py", depthOf(manage) + 1).slice(0, 2)] : pythonEntries(paths).slice(0, 6)),
    "main.go",
    "src/main.rs",
    ...matching(paths, (p) => /^src\/bin\/[\w-]+(?:\/main)?\.rs$/.test(p)).slice(0, 2),
    "bin/www",
    ...JS_ENTRIES.filter((p) => has.has(p)).slice(0, 5),
    ...named(paths, "Cargo.toml", 2).slice(0, 6),
    ...goPrograms(paths).slice(0, 3).map((dir) => `${dir}/main.go`),
  ];
  const chosen = [...new Set(wanted)].filter((p) => has.has(p)).slice(0, MAX_FILES);
  return chosen.sort((a, b) => Number(a.includes("/")) - Number(b.includes("/")));
}

// ── Repository ───────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * @typedef {object} Repo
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
 */

/** @param {unknown} value @returns {value is Record<string, any>} */
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** @param {string | null} text @returns {Record<string, any> | null} */
function parseObject(text) {
  if (text === null) return null;
  try {
    const value = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/** The object's own field, never an inherited one. @param {unknown} value @param {string} key @returns {unknown} */
const own = (value, key) => (isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined);

/** Only name → text pairs, in an object without a prototype. @param {unknown[]} values @returns {Record<string, string>} */
function strings(...values) {
  /** @type {Record<string, string>} */
  const out = Object.create(null);
  for (const value of values) {
    if (!isObject(value)) continue;
    for (const key of Object.keys(value)) if (typeof value[key] === "string") out[key] = value[key];
  }
  return out;
}

/** @param {{ tree: RepoFile[], files: Record<string, string>, catalog: Catalog }} input @returns {Repo} */
function readRepo({ tree, files, catalog }) {
  const all = new Set();
  /** @type {Map<string, boolean>} */
  const top = new Map();
  /** @type {string[]} */
  const paths = [];
  for (const file of tree) {
    if (typeof file?.path !== "string" || file.path === "") continue;
    const { path } = file;
    all.add(path);
    const slash = path.indexOf("/");
    top.set(slash === -1 ? path : path.slice(0, slash), slash !== -1);
    if (isCandidate(path)) paths.push(path);
  }
  const text = (/** @type {string} */ path) => {
    const value = own(files, path);
    // PowerShell writes requirements.txt as UTF-16; read as UTF-8 that leaves NUL and U+FFFD behind.
    return typeof value === "string" && value.length <= MAX_BYTES ? value.replace(/[\0\uFEFF\uFFFD]/g, "") : null;
  };
  const pkg = parseObject(text("package.json"));
  /** @type {Map<string, string[]>} */
  const cache = new Map();
  const lines = (/** @type {string} */ path) => {
    const known = cache.get(path) ?? codeLines(text(path) ?? "");
    cache.set(path, known);
    return known;
  };
  return {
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
  };
}

const MAX_LINES = 20_000;
/** Patterns only run on lines of ≤ 500 characters, so time stays proportional to file size. @param {string} text */
const codeLines = (text) => text.split("\n", MAX_LINES).filter((line) => line.length <= 500 && !/^\s*(?:\/\/|#|\*|\/\*)/.test(line));

/** First match: group 1. @param {string[]} lines @param {RegExp} re @returns {string | null} */
function find(lines, re) {
  for (const line of lines) {
    const match = re.exec(line);
    if (match) return match[1] ?? match[0];
  }
  return null;
}

/** @param {Repo} r @param {string} base e.g. "next" @returns {string | null} */
const configOf = (r, base) => configNames(base).find((name) => r.files.has(name)) ?? null;

/** Simple relative path from a config file. @param {string | null} value @param {string} fallback */
function folder(value, fallback) {
  const clean = (value ?? "").replace(/^\.\//, "").replace(/\/$/, "");
  return isSafe(clean) && clean !== "." ? clean : fallback;
}

/** @param {string} code @param {string} text @returns {Warning} */
const warn = (code, text) => ({ code, text });

/** One line, without control characters, for text taken from the repository. @param {string} text */
const oneLine = (text) => text.replace(/[\s\p{Cc}]+/gu, " ").trim();

/**
 * Top-level entries to ship for languages that run their source code: folders first, then files.
 * @param {Repo} r
 * @param {string[]} base paths that are always shipped
 * @param {{ skip?: string[], keep?: string[], site?: boolean, open?: boolean }} [opts] site: every folder may be part of
 *   the site, also "tests"; open: the package itself is served, so database dumps and scripts stay out
 * @returns {{ list: string[], warnings: Warning[] }}
 */
function shipped(r, base, opts = {}) {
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

/** Folders a program may read at run time. */
const ASSET_DIRS = ["public", "static", "assets", "templates", "views", "locales", "migrations", "prisma", "drizzle", "web"];
/** @param {Repo} r */
const assets = (r) => ASSET_DIRS.filter((name) => r.top.get(name) === true);

/** Name for the built program that does not clash with the repository content. @param {Repo} r @param {string} name */
const programName = (r, name) => (r.top.has(name) ? `${name}-app` : name);

// ── Language versions ─────────────────────────────────────────────────────────────────────────────────────────────────────

const VERSION_NAMES = { node: "Node", php: "PHP", python: "Python" };
const LTS = new Map([["lts/iron", "20"], ["lts/jod", "22"], ["lts/krypton", "24"]]);

/**
 * Version range (npm, Composer or PEP 440) as intervals [from, to) in major*1000+minor; the patch is ignored.
 * @param {string} text
 * @param {"node" | "php" | "python"} lang
 * @returns {[number, number][] | null} null = not understood
 */
function parseRange(text, lang) {
  if (text.length > 100) return null;
  /** @type {[number, number][]} */
  const out = [];
  for (const part of text.split("|").filter((p) => p.trim() !== "")) {
    let lo = 0;
    let hi = Infinity;
    for (const clause of part.replace(/ - /g, " <=").replace(/([<>=~^!])\s+/g, "$1").split(/[\s,]+/).filter(Boolean)) {
      if (clause === "*" || clause === "x") continue;
      const match = /^([<>=~^!]{0,3})v?(\d{1,4})(?:\.(\d{1,3}|[x*]))?(\.[\w.*+-]{1,30})?$/.exec(clause);
      if (!match) return null;
      const [, op, majorText, minorText, patch] = match;
      const exact = minorText !== undefined && /^\d/.test(minorText);
      const v = Number(majorText) * 1000 + (exact ? Number(minorText) : 0);
      const nextMajor = (Number(majorText) + 1) * 1000;
      const next = exact ? v + 1 : nextMajor;
      if (op === "!=") continue;
      if (op === "<") hi = Math.min(hi, patch && !/^\.[0x*]$/.test(patch) ? v + 1 : v);
      else if (op === "<=") hi = Math.min(hi, next);
      else if (op === ">") lo = Math.max(lo, patch ? v : next);
      else {
        lo = Math.max(lo, v);
        // "~8.1" in Composer and "~=3.11" in PEP 440 allow later minors; with a patch, or in npm, they do not.
        const wide = op === "^" || op === "~=" || (op === "~" && lang === "php");
        if (op !== ">=") hi = Math.min(hi, op === "^" || (wide && !patch) ? nextMajor : next);
      }
    }
    if (lo < hi) out.push([lo, hi]);
  }
  return out.length > 0 ? out : null;
}

/**
 * The server version that satisfies the repository, or the nearest one with a warning.
 * @param {Repo} r
 * @param {"node" | "php" | "python"} lang
 * @param {{ text: string, from: string }[]} asked most decisive first
 * @returns {{ version: string, warnings: Warning[] }}
 */
function pickVersion(r, lang, asked) {
  // Python: Ubuntu's own version first; the others: newest first.
  const versions = lang === "python" ? [...r.catalog[lang]] : [...r.catalog[lang]].reverse();
  for (const { text, from } of asked) {
    const wanted = text.trim();
    const ranges = parseRange(LTS.get(wanted.toLowerCase()) ?? wanted, lang);
    if (ranges === null) continue;
    const distance = (/** @type {string} */ version) => {
      const [major = 0, minor] = version.split(".").map(Number);
      const lo = major * 1000 + (minor ?? 0);
      const hi = minor === undefined ? lo + 1000 : lo + 1;
      return Math.min(...ranges.map(([from_, to]) => (hi <= from_ ? from_ - hi + 1 : lo >= to ? lo - to + 1 : 0)));
    };
    const best = versions.reduce((a, b) => (distance(b) < distance(a) ? b : a));
    if (distance(best) === 0) return { version: best, warnings: [] };
    const label = VERSION_NAMES[lang];
    const supported = r.catalog[lang].join(" dan ");
    const shown = oneLine(wanted).replace(/^v/, "");
    return {
      version: best,
      warnings: [warn("version-unsupported", `${from} meminta ${label} ${shown}, sedangkan server mendukung ${supported}. Uji aplikasi dengan ${label} ${best} sebelum deployment.`)],
    };
  }
  return { version: versions[0] ?? "", warnings: [] };
}

/** @param {Repo} r */
function nodeVersion(r) {
  const engines = own(own(r.pkg, "engines"), "node");
  return pickVersion(r, "node", [
    ...[".nvmrc", ".node-version"].map((from) => ({ text: (r.text(from) ?? "").slice(0, 101), from })),
    { text: typeof engines === "string" ? engines : "", from: "package.json" },
  ]);
}

// ── JavaScript package managers ───────────────────────────────────────────────────────────────────────────────────────

/** @typedef {{ install: string, run: string, exec: string, prune: string | null, warnings: Warning[] }} PackageManager */

/** The shared workflow sets up pnpm and Bun from their lock files; npm and Yarn are already there. @param {Repo} r @returns {PackageManager} */
function packageManager(r) {
  const field = own(r.pkg, "packageManager");
  const declared = typeof field === "string" ? field.slice(0, 40) : "";
  const locks = { npm: r.files.has("package-lock.json") || r.files.has("npm-shrinkwrap.json"), pnpm: r.files.has("pnpm-lock.yaml"), yarn: r.files.has("yarn.lock"), bun: r.files.has("bun.lock") };
  const order = /** @type {const} */ (["npm", "pnpm", "yarn", "bun"]);
  const pm = order.find((name) => locks[name] && declared.startsWith(`${name}@`)) ?? order.find((name) => locks[name]);
  if (pm === "pnpm") return { install: "pnpm install --frozen-lockfile", run: "pnpm run", exec: "pnpm exec", prune: "pnpm prune --prod --ignore-scripts", warnings: [] };
  if (pm === "yarn" && (/^yarn@[2-9]/.test(declared) || r.files.has(".yarnrc.yml"))) {
    return {
      install: "export YARN_NODE_LINKER=node-modules && corepack enable && yarn install --immutable",
      run: "yarn run",
      exec: "yarn exec",
      // Built in since version 4; earlier versions need a plugin.
      prune: /^yarn@(?:[4-9]|\d\d)/.test(declared) ? "yarn workspaces focus --production" : null,
      warnings: [],
    };
  }
  if (pm === "yarn") {
    return { install: "yarn install --frozen-lockfile", run: "yarn run", exec: "yarn run", prune: "yarn install --frozen-lockfile --production --ignore-scripts", warnings: [] };
  }
  if (pm === "bun") {
    // Bun has no "prune". A prepare script (e.g. husky) fails without devDependencies, so pruning is skipped then.
    const prune = r.scripts.prepare || r.scripts.postinstall ? null : "rm -rf node_modules && bun install --frozen-lockfile --production";
    return { install: "bun install --frozen-lockfile", run: "bun run", exec: "bunx", prune, warnings: [] };
  }
  return {
    install: pm === "npm" ? "npm ci" : "npm install",
    run: "npm run",
    exec: "npx",
    prune: "npm prune --omit=dev",
    warnings: pm === "npm" ? [] : [warn("lockfile-missing", "Repositori tidak memiliki berkas kunci, sehingga versi paket dapat berubah pada setiap build. Jalankan npm install, lalu simpan package-lock.json ke repositori.")],
  };
}

/**
 * Install, then build.
 * @param {Repo} r
 * @param {PackageManager} pm
 * @param {string} tool command when there is no build script
 * @param {string} [env] variable set for the build command only, e.g. "A=1 "
 */
const jsBuild = (r, pm, tool, env = "") => `${pm.install} && ${env}${r.scripts.build ? `${pm.run} build` : `${pm.exec} ${tool}`}`;

/** Pruning removes node_modules entirely when every package is a dev dependency. @param {Repo} r */
const hasRuntimeDeps = (r) => [own(r.pkg, "dependencies"), own(r.pkg, "optionalDependencies")].some((d) => isObject(d) && Object.keys(d).length > 0);

// ── Port, listen address and health check from the entry file ─────────────────────────────────────────────────────────────

const HEALTH_LINE_RE = /["'`](?:GET )?(\/(?:api\/)?(?:health|healthz|healthcheck|livez))["'`]/;
/** Health path written as a route in the entry file; otherwise "/". @param {Repo} r @param {string | null} entry */
const healthOf = (r, entry) => (entry && find(r.lines(entry).filter((l) => /get|route|handle|path/i.test(l)), HEALTH_LINE_RE)) || "/";

const FIXED_PORT_RE = /(?:listen\(\s*|\bport\s*[:=]\s*|["'`](?:0\.0\.0\.0|127\.0\.0\.1|localhost|\[::\])?:|\],\s*|\b0\.0\.0\.0:|bind\(\(\s*"[^"]{0,60}",\s*)(\d{2,5})\b/i;
/** Ports of other services that commonly appear in code. */
const OTHER_PORTS = ["25", "465", "587", "2525", "3306", "5432", "6379", "27017"];

/**
 * A hard-coded port makes the health check fail; listening on all addresses leaves only the firewall as protection.
 * @param {Repo} r
 * @param {string | null} entry
 * @param {"all" | "local" | "reported"} [address] what the framework listens on by default; reported: already warned about
 * @returns {Warning[]}
 */
function networkWarnings(r, entry, address = "all") {
  if (entry && r.text(entry) === null) {
    return [warn("start-unchecked", `Isi ${entry} tidak diperiksa. Pastikan aplikasi membaca variabel PORT dan mendengarkan di 127.0.0.1.`)];
  }
  const lines = entry ? r.lines(entry).filter((l) => !/console\.|\blog|print/i.test(l) || /listen/i.test(l)) : [];
  const warnings = [];
  const readsPort = lines.some((l) => /\bPORT\b/.test(l) && /env/i.test(l));
  const fixed = lines.map((l) => FIXED_PORT_RE.exec(l)?.[1]).find((port) => port && !OTHER_PORTS.includes(port));
  if (!readsPort && fixed) {
    warnings.push(warn("port-fixed", `${entry} tampaknya memakai port tetap ${fixed}. Ubah agar membaca variabel PORT yang diberikan Shiplite.`));
  }
  const listens = lines.some((l) => /\.listen\(|\bserve\(|ListenAndServe|::bind\(/.test(l));
  const local = lines.some((l) => /127\.0\.0\.1|localhost|127, ?0, ?0, ?1|LOCALHOST/.test(l));
  const open = lines.some((l) => /\b0\.0\.0\.0\b|\b0, ?0, ?0, ?0\b/.test(l));
  if (address !== "reported" && (open || (listens && !local && address === "all"))) {
    warnings.push(warn("listen-all", `${entry} menerima koneksi di semua alamat. Gunakan alamat 127.0.0.1 pada perintah listen.`));
  }
  return warnings;
}

/** @param {string} hint */
const startNeeded = (hint) => warn("start-needed", `Perintah start tidak dapat ditentukan. Isi perintahnya, misalnya ${hint}.`);

// ── JavaScript ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** Node options without a value that may precede the file. */
const NODE_FLAGS = ["--enable-source-maps", "--no-warnings", "--no-deprecation", "--trace-warnings", "--expose-gc", "--experimental-strip-types"];
const NODE_LOADERS = { "-r": "--require", "--require": "--require", "--import": "--import" };

/**
 * A script of the form `node <file>` as a start array; null for anything else. The .env file is not shipped, so
 * --env-file options are dropped.
 * @param {Repo} r
 * @param {string | undefined} script
 * @returns {{ start: string[], file: string } | null}
 */
function nodeStart(r, script) {
  if (!script || script.length > 300) return null;
  const words = script.trim().replace(/^(?:cross-env )?NODE_ENV=production /, "").split(/\s+/);
  if (words.shift() !== "node") return null;
  const flags = [];
  for (let word = words[0]; word?.startsWith("-"); word = words[0]) {
    words.shift();
    if (/^--env-file(?:-if-exists)?$/.test(word)) words.shift();
    else if (Object.hasOwn(NODE_LOADERS, word)) flags.push(`${NODE_LOADERS[/** @type {keyof typeof NODE_LOADERS} */ (word)]}=${words.shift()}`);
    else if (/^--(?:require|import|max-old-space-size)=/.test(word) || NODE_FLAGS.includes(word)) flags.push(word);
    else if (!word.startsWith("--env-file")) return null;
  }
  const file = resolveJs(r, words.shift() ?? "");
  if (file === null || ![...flags, ...words].every((arg) => ARG_RE.test(arg))) return null;
  return { start: ["node", ...flags, file, ...words], file };
}

/** The file meant by `node x`: the server checks that it exists, so the extension must be written out. @param {Repo} r @param {string} name */
function resolveJs(r, name) {
  const trim = (/** @type {string} */ path) => path.replace(/^\.\//, "").replace(/\/$/, "");
  let clean = trim(name);
  if (clean === "" || clean === ".") {
    const main = own(r.pkg, "main");
    clean = typeof main === "string" ? trim(main) : "";
    if (clean === "" || clean === ".") return "index.js";
  }
  if (!isSafe(clean)) return null;
  if (r.files.has(clean) || /\.[cm]?[jt]s$/.test(clean)) return clean;
  const options = [`${clean}.js`, `${clean}.mjs`, `${clean}.cjs`, `${clean}/index.js`];
  return options.find((p) => r.files.has(p)) ?? `${clean}.js`;
}

/** Source of the start file: dist/x.js comes from src/x.ts. @param {Repo} r @param {string | null} file */
function sourceOf(r, file) {
  if (file === null) return JS_ENTRIES.find((p) => r.text(p) !== null) ?? null;
  if (r.files.has(file)) return file;
  const rest = file.slice(file.indexOf("/") + 1).replace(/\.[cm]?js$/, "");
  return [`src/${rest}`, rest].flatMap((p) => ["ts", "mts", "js", "mjs"].map((ext) => `${p}.${ext}`)).find((p) => r.files.has(p)) ?? null;
}

/**
 * Node server whose command comes from package.json (Express, Fastify, Hono, NestJS or unknown).
 * @param {Repo} r
 * @param {Framework | null} framework
 * @param {string} reason
 * @returns {Guess}
 */
function nodeServer(r, framework, reason) {
  const node = nodeVersion(r);
  const pm = packageManager(r);
  const warnings = [...node.warnings, ...pm.warnings];
  let command = nodeStart(r, r.scripts.start) ?? nodeStart(r, r.scripts["start:prod"]);
  if (command === null && !r.scripts.start) {
    const main = own(r.pkg, "main");
    const file = [typeof main === "string" ? resolveJs(r, main) : null, "server.js", "index.js", "app.js", "src/server.js", "src/index.js"].find((p) => p && r.files.has(p));
    if (file) {
      command = { start: ["node", file], file };
      warnings.push(warn("start-guessed", `package.json tidak memiliki skrip start, jadi ${file} yang dijalankan. Periksa perintahnya.`));
    }
  }
  if (command === null) {
    // `fastify start` reads PORT itself and listens on localhost.
    const cli = /^fastify start\b/.test(r.scripts.start ?? "");
    warnings.push(startNeeded(cli ? "node node_modules/fastify-cli/cli.js start app.js" : "node dist/index.js"));
  }
  const file = command?.file ?? null;
  const built = Boolean(r.scripts.build);
  if (file && !built && !r.files.has(file)) {
    warnings.push(warn("start-missing", `${file} tidak ada di repositori, dan package.json tidak memiliki skrip build. Tambahkan skrip build yang membuatnya.`));
  }
  const base = ["package.json", ...(hasRuntimeDeps(r) ? ["node_modules"] : [])];
  let list;
  if (built && (file === null || !r.files.has(file))) {
    // The build output (e.g. dist) replaces the source code.
    list = [...new Set([file ? (file.split("/")[0] ?? file) : "dist", ...base, ...assets(r)])];
  } else {
    const all = shipped(r, base);
    list = all.list;
    warnings.push(...all.warnings);
    // A server that also serves the Vite output.
    if (r.scripts.build?.includes("vite build") && !list.includes("dist")) list = [...list.slice(0, MAX_PACKAGE - 1), "dist"];
  }
  const entry = sourceOf(r, file);
  warnings.push(...networkWarnings(r, entry ?? file, framework === "fastify" ? "local" : "all"));
  return {
    language: "node",
    framework,
    reason,
    manifest: {
      type: "node",
      node: node.version,
      build: [pm.install, ...(built ? [`${pm.run} build`] : []), ...(pm.prune ? [pm.prune] : [])].join(" && "),
      package: list,
      ...(command ? { start: command.start } : {}),
      health: healthOf(r, entry),
      memory: "300M",
    },
    warnings,
  };
}

/**
 * Static site produced by a JavaScript build.
 * @param {Repo} r
 * @param {{ framework: Framework, reason: string, tool: string, root: string, extra: Record<string, any>, warnings?: Warning[] }} site
 * @returns {Guess}
 */
function builtSite(r, { framework, reason, tool, root, extra, warnings = [] }) {
  const node = nodeVersion(r);
  const pm = packageManager(r);
  return {
    language: "static",
    framework,
    reason,
    manifest: { type: "static", node: node.version, build: jsBuild(r, pm, tool), package: [root], root, ...extra },
    warnings: [...node.warnings, ...pm.warnings, ...warnings],
  };
}

/**
 * Node server built by a framework that only reads its listen address from a variable (default: all addresses).
 * @param {Repo} r
 * @param {{ framework: Framework, reason: string, build: string[], dir: string, server: string, env?: string[], modules?: boolean, memory: string, warnings: Warning[] }} app
 * @returns {Guess}
 */
function builtServer(r, app) {
  const node = nodeVersion(r);
  const pm = packageManager(r);
  const env = app.env ?? ["HOST=127.0.0.1"];
  const modules = app.modules && hasRuntimeDeps(r);
  const listen = `${app.dir}/${LISTEN_FILE}`;
  const write = env.length === 1 ? `echo ${env[0]} > ${listen}` : `printf '${env.map((e) => `${e}\\n`).join("")}' > ${listen}`;
  return {
    language: "node",
    framework: app.framework,
    reason: app.reason,
    manifest: {
      type: "node",
      node: node.version,
      build: [...app.build, ...(modules && pm.prune ? [pm.prune] : []), write].join(" && "),
      package: [app.dir, ...(app.modules ? ["package.json"] : []), ...(modules ? ["node_modules"] : [])],
      start: ["node", `--env-file=${listen}`, `${app.dir}/${app.server}`],
      health: "/",
      memory: app.memory,
    },
    warnings: [...node.warnings, ...pm.warnings, ...app.warnings],
  };
}

/** @param {Repo} r @returns {Guess} */
function nextApp(r) {
  const config = configOf(r, "next");
  const output = config && find(r.lines(config), /\boutput\s*:\s*["'`](standalone|export)["'`]/);
  const reason = "Next.js, dari package.json";
  if (output === "export") {
    const extra = { clean_urls: true, not_found: "404.html", immutable: ["/_next/static/*"] };
    return builtSite(r, { framework: "next", reason, tool: "next build", root: "out", extra });
  }
  if (output !== "standalone") return nextWithModules(r, config, reason);
  const dir = ".next/standalone";
  return builtServer(r, {
    framework: "next",
    reason,
    build: [
      jsBuild(r, packageManager(r), "next build"),
      ...(r.top.get("public") ? [`cp -r public ${dir}/`] : []),
      `cp -r .next/static ${dir}/.next/`,
    ],
    dir,
    server: "server.js",
    env: ["HOSTNAME=127.0.0.1"],
    memory: "400M",
    warnings: [],
  });
}

/**
 * Next.js as most starters leave it: its own server, with node_modules. That server reads the config file again, so
 * local files imported there are shipped, and a dev dependency imported there rules pruning out.
 * @param {Repo} r
 * @param {string | null} config
 * @param {string} reason
 * @returns {Guess}
 */
function nextWithModules(r, config, reason) {
  const node = nodeVersion(r);
  const pm = packageManager(r);
  const imports = (config ? r.lines(config) : [])
    .filter((l) => !/^\s*import type\b/.test(l))
    .map((l) => /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"']{1,200})["']/.exec(l)?.[1] ?? "");
  const local = imports
    .filter((name) => name.startsWith("./"))
    .map((name) => ["", ".ts", ".js", ".mjs", ".json", "/index.ts", "/index.js"].map((ext) => name.slice(2) + ext).find((p) => isSafe(p) && r.files.has(p)))
    .filter((p) => p !== undefined);
  const needsDev = imports.some((name) => {
    const pkg = name.split("/").slice(0, name.startsWith("@") ? 2 : 1).join("/");
    return pkg in r.deps && !(pkg in r.runtimeDeps);
  });
  return {
    language: "node",
    framework: "next",
    reason,
    manifest: {
      type: "node",
      node: node.version,
      build: [jsBuild(r, pm, "next build"), ...(pm.prune && !needsDev ? [pm.prune] : []), "rm -rf .next/cache"].join(" && "),
      package: [...new Set([".next", "node_modules", "package.json", ...(config ? [config] : []), ...local, ...(r.top.get("public") ? ["public"] : [])])].slice(0, MAX_PACKAGE),
      start: ["node", "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1"],
      health: "/",
      memory: "400M",
    },
    warnings: [
      ...node.warnings,
      ...pm.warnings,
      warn("next-standalone", `Paket memuat seluruh node_modules, sekitar 350 MB per rilis, dan tiga rilis disimpan. Tambahkan output: "standalone" di ${config ?? "next.config.js"} agar paket jauh lebih kecil.`),
    ],
  };
}

/** @param {Repo} r @returns {Guess} */
function nuxtApp(r) {
  const config = configOf(r, "nuxt");
  const reason = "Nuxt, dari package.json";
  const isStatic = /\bnuxt generate\b/.test((r.scripts.build ?? "").slice(0, 300)) || (config && find(r.lines(config), /\bpreset\s*:\s*["'`](static)["'`]/));
  if (isStatic) {
    const extra = { clean_urls: true, not_found: "404.html", immutable: ["/_nuxt/*"] };
    return builtSite(r, { framework: "nuxt", reason, tool: "nuxt generate", root: ".output/public", extra });
  }
  return builtServer(r, {
    framework: "nuxt",
    reason,
    build: [jsBuild(r, packageManager(r), "nuxt build")],
    dir: ".output",
    server: "server/index.mjs",
    memory: "400M",
    warnings: [],
  });
}

/** @param {Repo} r @returns {Guess} */
function svelteKit(r) {
  const reason = "SvelteKit, dari package.json";
  // SvelteKit 3 sets the adapter in vite.config; earlier versions in svelte.config.
  const configs = [configOf(r, "svelte"), configOf(r, "vite")].filter((c) => c !== null);
  const lines = configs.flatMap((c) => r.lines(c));
  const uses = (/** @type {string} */ name) => (lines.length > 0 ? lines.some((l) => l.includes(name)) : name in r.deps);
  if (uses("@sveltejs/adapter-static")) {
    const fallback = folder(find(lines, /\bfallback\s*:\s*["'`]([^"'`]{1,100})["'`]/), "");
    const root = folder(find(lines, /\bpages\s*:\s*["'`]([^"'`]{1,100})["'`]/), "build");
    const page = fallback === "index.html" ? { spa: true } : { clean_urls: true, ...(fallback ? { not_found: fallback } : {}) };
    return builtSite(r, { framework: "svelte", reason, tool: "vite build", root, extra: { ...page, immutable: ["/_app/immutable/*"] } });
  }
  const ready = uses("@sveltejs/adapter-node");
  return builtServer(r, {
    framework: "svelte",
    reason,
    // adapter-auto installs and uses adapter-node when it believes it runs on Google Cloud Run.
    build: [jsBuild(r, packageManager(r), "vite build", ready ? "" : "GCP_BUILDPACKS=1 ")],
    dir: "build",
    server: "index.js",
    // Without these two headers form posts are refused, because the origin is taken for http.
    env: ["HOST=127.0.0.1", "PROTOCOL_HEADER=x-forwarded-proto", "HOST_HEADER=x-forwarded-host"],
    modules: true,
    memory: "300M",
    warnings: ready ? [] : [
      warn("sveltekit-adapter", `Proyek belum memakai adapter Node. Pasang @sveltejs/adapter-node, lalu pakai di ${configs.at(-1) ?? "svelte.config.js"} agar hasil build tetap.`),
    ],
  });
}

/** @param {Repo} r @returns {Guess} */
function astroSite(r) {
  const reason = "Astro, dari package.json";
  const config = configOf(r, "astro");
  const lines = config ? r.lines(config) : [];
  const dist = folder(find(lines, /\boutDir\s*:\s*["'`]([^"'`]{1,100})["'`]/), "dist");
  if ("@astrojs/node" in r.deps) {
    const middleware = find(lines, /\bmode\s*:\s*["'`](middleware)["'`]/);
    return builtServer(r, {
      framework: "astro",
      reason,
      build: [jsBuild(r, packageManager(r), "astro build")],
      dir: dist,
      server: "server/entry.mjs",
      modules: true,
      memory: "300M",
      warnings: middleware ? [warn("astro-standalone", `Adapter Node memakai mode middleware, yang tidak menjalankan server sendiri. Ubah menjadi mode: "standalone" di ${config}.`)] : [],
    });
  }
  const other = ["@astrojs/vercel", "@astrojs/netlify", "@astrojs/cloudflare"].find((name) => name in r.deps);
  const notFound = r.paths.some((p) => /^src\/pages\/404\.[a-z]{2,8}$/.test(p));
  return builtSite(r, {
    framework: "astro",
    reason,
    tool: "astro build",
    root: dist,
    extra: { clean_urls: true, ...(notFound ? { not_found: "404.html" } : {}), immutable: ["/_astro/*"] },
    warnings: other ? [warn("adapter-unsupported", `Adapter ${other} hanya untuk layanan lain. Hapus adapter itu untuk situs statis, atau ganti dengan @astrojs/node.`)] : [],
  });
}

/** Single-page site without a server. @param {Repo} r @returns {Guess | null} */
function bundledSite(r) {
  /** @type {Framework | null} */
  const ui = "react" in r.deps ? "react" : "vue" in r.deps ? "vue" : "svelte" in r.deps ? "svelte" : null;
  const label = { react: "React", vue: "Vue", svelte: "Svelte" }[/** @type {"react" | "vue" | "svelte"} */ (ui)];
  if ("vite" in r.deps && r.files.has("index.html")) {
    const config = configOf(r, "vite");
    const root = folder(config && find(r.lines(config), /\boutDir\s*:\s*["'`]([^"'`]{1,100})["'`]/), "dist");
    return builtSite(r, {
      framework: ui ?? "vite",
      reason: `${label ? `${label} dengan Vite` : "Vite"}, dari package.json`,
      tool: "vite build",
      root,
      extra: { ...(ui ? { spa: true } : { clean_urls: true }), immutable: ["/assets/*"] },
    });
  }
  if ("react-scripts" in r.deps) {
    return builtSite(r, { framework: "react", reason: "React, dari package.json", tool: "react-scripts build", root: "build", extra: { spa: true, immutable: ["/static/*"] } });
  }
  if ("@vue/cli-service" in r.deps) {
    return builtSite(r, { framework: "vue", reason: "Vue, dari package.json", tool: "vue-cli-service build", root: "dist", extra: { spa: true } });
  }
  return null;
}

/** @param {Repo} r @param {Framework} framework @param {string} reason @returns {Guess} */
function bunApp(r, framework, reason) {
  const scripted = [r.scripts.start, r.scripts.dev].map((s) => (s ?? "").slice(0, 300).split(/\s+/).find((w) => /\.[cm]?[jt]sx?$/.test(w)));
  const candidates = [...scripted, own(r.pkg, "module"), own(r.pkg, "main"), "src/index.ts", "index.ts", "src/main.ts", "main.ts", "src/server.ts", "server.ts"];
  const entry = candidates.map((c) => (typeof c === "string" ? c.replace(/^\.\//, "") : "")).find((c) => isSafe(c) && r.files.has(c)) ?? null;
  const name = programName(r, "server");
  const locked = r.files.has("bun.lock") || r.files.has("bun.lockb");
  const lines = entry ? r.lines(entry) : [];
  const warnings = [
    warn("bun-size", "Program Bun berukuran sekitar 150 MB per rilis, dan tiga rilis disimpan. Pastikan ruang disk server mencukupi."),
    ...(lines.some((l) => /hostname/.test(l) && /127\.0\.0\.1|localhost/.test(l)) ? [] : [
      warn("bun-hostname", `Bun menerima koneksi di semua alamat. Tambahkan hostname: "127.0.0.1" di ${entry ?? "berkas server"}.`),
    ]),
    ...networkWarnings(r, entry, "reported"),
    ...(locked ? [] : [warn("lockfile-missing", "Repositori tidak memiliki berkas kunci, sehingga versi paket dapat berubah pada setiap build. Jalankan bun install, lalu simpan bun.lock ke repositori.")]),
    ...(entry ? [] : [warn("entry-missing", "Berkas utama aplikasi tidak ditemukan. Ganti src/index.ts pada perintah build dengan berkas yang benar.")]),
  ];
  return {
    language: "bun",
    framework,
    reason,
    manifest: {
      type: "binary",
      bun: TOOL_VERSIONS.bun,
      // Not the full --minify: Elysia advises keeping function names intact.
      build: `bun install${locked ? " --frozen-lockfile" : ""} && bun build --compile --minify-whitespace --minify-syntax --target=bun-linux-x64-baseline --outfile ${name} ${entry ?? "src/index.ts"}`,
      package: [name, ...assets(r)],
      start: [`./${name}`],
      health: healthOf(r, entry),
      memory: "256M",
    },
    warnings,
  };
}

/** Framework listed in package.json. @param {Repo} r @returns {Guess | null} */
function jsFramework(r) {
  const has = (/** @type {string} */ name) => name in r.deps;
  const from = "dari package.json";
  if (has("next")) return nextApp(r);
  if (has("nuxt")) return nuxtApp(r);
  if (has("@sveltejs/kit")) return svelteKit(r);
  if (has("astro")) return astroSite(r);
  const serves = (/** @type {string} */ name) => name in r.runtimeDeps;
  if (serves("@nestjs/core")) return nodeServer(r, "nestjs", `NestJS, ${from}`);
  if (serves("elysia") && !has("@elysiajs/node")) return bunApp(r, "elysia", `Elysia, ${from}`);
  if (serves("hono")) {
    const bun = r.files.has("bun.lock") || r.files.has("bun.lockb") || has("@types/bun") || /^bun /.test(r.scripts.start ?? "");
    return bun && !has("@hono/node-server") ? bunApp(r, "hono", `Hono dengan Bun, ${from}`) : nodeServer(r, "hono", `Hono, ${from}`);
  }
  if (serves("fastify")) return nodeServer(r, "fastify", `Fastify, ${from}`);
  if (serves("express")) return nodeServer(r, "express", `Express, ${from}`);
  return null;
}

// ── PHP ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

const COMPOSER_INSTALL = "composer install --no-dev --optimize-autoloader --no-interaction";

/** @param {Repo} r @returns {Guess | null} */
function phpApp(r) {
  const composer = parseObject(r.text("composer.json"));
  const require = strings(own(composer, "require"));
  const php = pickVersion(r, "php", [{ text: require.php ?? "", from: "composer.json" }]);
  if ("laravel/framework" in require) return laravelApp(r, php);
  const root = ["public", "web", "www", "htdocs", "public_html", "html"].find((dir) => r.files.has(`${dir}/index.php`)) ?? (r.files.has("index.php") ? "." : null);
  if (root === null) return null;
  const warnings = [...php.warnings];
  if (r.files.has("wp-config-sample.php") || r.top.get("wp-includes")) {
    warnings.push(warn("wordpress", "WordPress menulis ke folder kodenya sendiri, sehingga belum didukung. Gunakan layanan hosting WordPress untuk situs ini."));
  }
  const base = composer ? ["composer.json", "vendor"] : [];
  if (root === "." && composer) {
    warnings.push(warn("php-public-root", "Semua berkas di paket dapat dibuka dari internet karena index.php berada di folder utama. Pindahkan index.php ke folder public."));
  }
  if (composer && "symfony/framework-bundle" in require && root === "public") return symfonyApp(r, php, require);
  const all = shipped(r, base, { skip: ["package.json"], site: !composer, open: root === "." });
  return {
    language: "php",
    framework: null,
    reason: composer ? "PHP, dari composer.json" : `PHP, dari ${root === "." ? "" : `${root}/`}index.php`,
    manifest: { type: "php", php: php.version, ...(composer ? { build: COMPOSER_INSTALL } : {}), package: all.list, root, health: "/", memory: "300M" },
    warnings: [...warnings, ...all.warnings],
  };
}

/**
 * Symfony compiles its container into var/cache for one environment, so the build already runs as "prod" and the result
 * is shipped read-only. A shared var/ would keep the container of an older release.
 * @param {Repo} r
 * @param {{ version: string, warnings: Warning[] }} php
 * @param {Record<string, string>} require
 * @returns {Guess}
 */
function symfonyApp(r, php, require) {
  // `composer dump-env` comes with Flex; it bakes APP_ENV=prod into .env.local.php.
  const flex = "symfony/flex" in require;
  const frontend = r.scripts.build ? { node: nodeVersion(r), pm: packageManager(r) } : null;
  const hasConsole = r.files.has("bin/console");
  const env = flex ? [".env.local.php"] : r.files.has(".env") ? [".env"] : [];
  const all = shipped(r, ["composer.json", "vendor", ...(hasConsole ? ["var/cache"] : []), ...env], { skip: ["var", "package.json"] });
  return {
    language: "php",
    framework: null,
    reason: "Symfony, dari composer.json",
    manifest: {
      type: "php",
      php: php.version,
      ...(frontend ? { node: frontend.node.version } : {}),
      build: [
        "export APP_ENV=prod",
        COMPOSER_INSTALL,
        ...(flex ? ["composer dump-env prod"] : []),
        ...(frontend ? [frontend.pm.install, `${frontend.pm.run} build`] : []),
        // In prod, AssetMapper only serves compiled assets.
        ...(hasConsole && "symfony/asset-mapper" in require ? ["php bin/console asset-map:compile"] : []),
        ...(hasConsole ? ["php bin/console cache:warmup"] : []),
      ].join(" && "),
      package: all.list,
      root: "public",
      health: "/",
      memory: "300M",
    },
    warnings: [
      ...php.warnings,
      ...(frontend ? [...frontend.node.warnings, ...frontend.pm.warnings] : []),
      warn("symfony-env", `Isi ${flex ? "" : "APP_ENV=prod, "}APP_SECRET dan SYMFONY_TRUSTED_PROXIES=127.0.0.1 di langkah variabel. Tanpa yang terakhir, tautan memakai http.`),
      warn("symfony-var", "Folder var tidak dapat ditulis saat aplikasi berjalan. Simpan unggahan dan basis data SQLite di folder data yang didaftarkan sebagai folder bersama."),
      ...all.warnings,
    ],
  };
}

/** @param {Repo} r @param {{ version: string, warnings: Warning[] }} php @returns {Guess} */
function laravelApp(r, php) {
  const frontend = r.scripts.build ? { node: nodeVersion(r), pm: packageManager(r) } : null;
  const all = shipped(r, [], { skip: ["storage", "vendor", "package.json"] });
  const proxied = r.lines(LARAVEL_BOOTSTRAP).some((l) => l.includes("trustProxies"));
  const files = all.list.filter((name) => !/\.config\.[cm]?[jt]s$/.test(name)).slice(0, MAX_PACKAGE - 1);
  return {
    language: "php",
    framework: "laravel",
    reason: "Laravel, dari composer.json",
    manifest: {
      type: "php",
      php: php.version,
      ...(frontend ? { node: frontend.node.version } : {}),
      // Composer first: Tailwind reads framework views from vendor.
      build: [COMPOSER_INSTALL, ...(frontend ? [frontend.pm.install, `${frontend.pm.run} build`] : [])].join(" && "),
      package: [...files, "vendor"],
      root: "public",
      health: "/up",
      shared: ["storage"],
      memory: "300M",
      required_env: ["APP_KEY"],
    },
    warnings: [
      ...php.warnings,
      ...(frontend ? [...frontend.node.warnings, ...frontend.pm.warnings] : []),
      warn("laravel-key", "Laravel memerlukan APP_KEY. Buat nilainya dengan php artisan key:generate --show, lalu isi di langkah variabel."),
      warn("laravel-database", "Berkas SQLite di folder database tidak dapat ditulis di server. Isi DB_DATABASE dengan storage/app/database.sqlite, atau gunakan MySQL atau PostgreSQL."),
      ...(proxied ? [] : [
        warn("laravel-proxy", `Tanpa pengaturan proksi, tautan memakai http. Tambahkan $middleware->trustProxies(at: '127.0.0.1'); di dalam withMiddleware pada ${LARAVEL_BOOTSTRAP}.`),
      ]),
      warn("laravel-migration", "Migrasi tidak dijalankan otomatis. Untuk menjalankannya pada setiap deployment, isi perintah rilis dengan php artisan migrate --force."),
      ...all.warnings,
    ],
  };
}

// ── Python ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Python package names from requirements.txt and pyproject.toml. @param {Repo} r @returns {Set<string>} */
function pythonDeps(r) {
  /** @type {Set<string>} */
  const deps = new Set();
  const add = (/** @type {string | undefined} */ name) => name && deps.add(name.toLowerCase().replace(/[._]/g, "-"));
  for (const line of r.lines("requirements.txt")) add(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(line)?.[1]);
  let section = "";
  let inList = false;
  for (const line of r.lines("pyproject.toml")) {
    const header = /^\s*\[([^\]]{1,100})\]/.exec(line)?.[1];
    if (header && !inList) section = header.trim();
    else if (section === "tool.poetry.dependencies") add(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*=/.exec(line)?.[1]);
    else if (section === "project") {
      if (/^\s*dependencies\s*=\s*\[/.test(line)) inList = true;
      if (!inList) continue;
      for (const match of line.matchAll(/["']([A-Za-z0-9][A-Za-z0-9._-]*)/g)) add(match[1]);
      if (line.replace(/"[^"]*"|'[^']*'/g, "").includes("]")) inList = false;
    }
  }
  return deps;
}

/** Installs dependencies into vendor/, with locked versions when available. @param {Repo} r @param {string[]} extra server packages the project does not list */
function pythonInstall(r, extra) {
  const pip = "python -m pip install --no-cache-dir --target vendor";
  const names = extra.join(" ");
  // A second command: next to requirements with hashes, pip refuses a package without one.
  const more = names ? ` && ${pip} ${names}` : "";
  const locked = "shiplite-requirements.txt";
  if (r.files.has("uv.lock")) return `python -m pip install uv && uv export --frozen --no-dev --no-emit-project --no-hashes -o ${locked} && ${pip} -r ${locked}${more}`;
  if (r.files.has("poetry.lock")) return `python -m pip install poetry poetry-plugin-export && poetry export --without-hashes -o ${locked} && ${pip} -r ${locked}${more}`;
  if (r.files.has("requirements.txt")) return `${pip} -r requirements.txt${more}`;
  // Dependencies only; the app code is shipped as is, so its folders match the repository.
  if (r.files.has("pyproject.toml")) return `python -m pip install uv && uv pip install --target vendor -r pyproject.toml${names && ` ${names}`}`;
  return `${pip} ${names}`;
}

/** @param {Repo} r */
function pythonVersion(r) {
  const toml = r.lines("pyproject.toml");
  return pickVersion(r, "python", [
    { text: (r.text(".python-version") ?? "").split("\n", 1)[0]?.slice(0, 101) ?? "", from: ".python-version" },
    { text: find(toml, /^\s*requires-python\s*=\s*["']([^"']{1,100})["']/) ?? find(toml, /^\s*python\s*=\s*["']([^"']{1,100})["']/) ?? "", from: "pyproject.toml" },
  ]);
}

const NO_REQUIREMENTS = (/** @type {string} */ name) =>
  warn("requirements-missing", `Repositori tidak memiliki requirements.txt, jadi hanya ${name} yang dipasang. Simpan hasil pip freeze sebagai requirements.txt.`);

/**
 * @param {Repo} r
 * @param {{ framework: Framework | null, reason: string, install: string[], after?: string[], extraPackage?: string[], start: string[] | null, health: string, shared?: string[], warnings: Warning[] }} app
 * @returns {Guess}
 */
function pythonApp(r, app) {
  const version = pythonVersion(r);
  const shared = (app.shared ?? []).filter((name) => !r.top.has(name));
  const all = shipped(r, ["vendor", ...(app.extraPackage ?? [])], { skip: ["package.json", ...shared] });
  return {
    language: "python",
    framework: app.framework,
    reason: app.reason,
    manifest: {
      type: "python",
      python: version.version,
      build: [pythonInstall(r, app.install), ...(app.after ?? [])].join(" && "),
      package: all.list,
      ...(app.start ? { start: app.start } : {}),
      health: app.health,
      ...(shared.length > 0 ? { shared } : {}),
      memory: "300M",
    },
    warnings: [...version.warnings, ...app.warnings, ...all.warnings],
  };
}

/** @param {string[]} args */
const gunicorn = (...args) => ["python", "-m", "gunicorn", ...args.slice(0, -1), "--workers", "2", "--bind", "127.0.0.1:{port}", args.at(-1) ?? ""];

/** @param {Repo} r @param {Set<string>} deps @returns {Guess | null} */
function djangoApp(r, deps) {
  const manage = named(r.paths, "manage.py", 1)[0];
  if (!manage) return null;
  const dir = dirOf(manage);
  // An app in a subfolder is only supported when its package list is in the root.
  if (dir && !deps.has("django")) return null;
  const isModule = (/** @type {string} */ p) => dirOf(dirOf(p)) === dir && dirOf(p) !== dir && /^[A-Za-z_]\w*$/.test(baseOf(dirOf(p)));
  const wsgi = named(r.paths, "wsgi.py", 2).find(isModule);
  if (!wsgi && !deps.has("django")) return null;
  const settingsFile = join(wsgi ? dirOf(wsgi) : dir, "settings.py");
  const settings = r.lines(settingsFile);
  const mentions = (/** @type {RegExp} */ re) => settings.some((l) => re.test(l));
  const warnings = [];
  if (!wsgi) warnings.push(startNeeded("python -m gunicorn --bind 127.0.0.1:{port} proyek.wsgi:application"));
  if (settings.length > 0 && !mentions(/127\.0\.0\.1|ALLOWED_HOSTS\s*=\s*\[\s*["']\*/)) {
    warnings.push(warn("django-hosts", `Cek sehat memakai alamat 127.0.0.1. Tambahkan "127.0.0.1" dan domain aplikasi ke ALLOWED_HOSTS di ${settingsFile}.`));
  }
  const sqlite = mentions(/backends\.sqlite3/);
  if (sqlite) {
    warnings.push(warn("django-sqlite", `Hanya folder data yang dapat ditulis dan bertahan antardeployment. Ubah NAME basis data menjadi BASE_DIR / "data" / "db.sqlite3" di ${settingsFile}.`));
  }
  const staticRoot = find(settings, /^\s*STATIC_ROOT\s*=.{0,100}?["']([A-Za-z0-9._-]{1,60})["']/);
  const collected = deps.has("whitenoise") && isSafe(staticRoot) && !staticRoot.startsWith(".") ? staticRoot : null;
  if (settings.length > 0 && collected === null) {
    warnings.push(warn("django-static", "Berkas statis tidak disajikan oleh gunicorn. Pasang WhiteNoise dan isi STATIC_ROOT agar tampilan, termasuk halaman admin, lengkap."));
  }
  const listed = deps.has("django");
  if (!listed) warnings.push(NO_REQUIREMENTS("Django"));
  return pythonApp(r, {
    framework: "django",
    reason: `Django, dari ${manage}`,
    install: [...(listed ? [] : ["django"]), ...(deps.has("gunicorn") ? [] : ["gunicorn"])],
    after: collected ? [`PYTHONPATH=vendor python ${manage} collectstatic --noinput`] : [],
    extraPackage: collected && dir === "" ? [collected] : [],
    start: wsgi ? gunicorn(...(dir ? ["--chdir", dir] : []), `${baseOf(dirOf(wsgi))}.wsgi:application`) : null,
    health: "/",
    shared: sqlite && dir === "" ? ["data"] : [],
    warnings,
  });
}

/** Python module from a path; "src/" becomes the working folder. @param {Repo} r @param {string} path */
function moduleOf(r, path) {
  const inSrc = path.startsWith("src/") && !r.files.has("src/__init__.py");
  const rel = (inSrc ? path.slice(4) : path).replace(/\.py$/, "").replace(/\/__init__$/, "");
  return /^[A-Za-z_][\w/]*$/.test(rel) ? { name: rel.replaceAll("/", "."), src: inSrc } : null;
}

/** @param {Repo} r @param {Set<string>} deps @returns {Guess | null} */
function pythonFramework(r, deps) {
  const django = djangoApp(r, deps);
  if (django) return django;
  const kind = deps.has("fastapi") ? "fastapi" : deps.has("flask") ? "flask" : null;
  if (kind === null) return null;
  const label = kind === "fastapi" ? "FastAPI" : "Flask";
  const reason = `${label}, dari ${r.lines("requirements.txt").some((l) => l.trim().toLowerCase().startsWith(kind)) ? "requirements.txt" : "pyproject.toml"}`;
  const entries = pythonEntries(r.paths).filter((p) => r.text(p) !== null);
  const created = kind === "fastapi" ? /^([A-Za-z_]\w{0,60})\s*(?::\s*FastAPI\s*)?=\s*(?:FastAPI|create_app)\(/ : /^([A-Za-z_]\w{0,60})\s*(?::\s*Flask\s*)?=\s*(?:Flask|create_app)\(/;
  /** @type {{ path: string, name: string, src: boolean, object: string, factory: boolean } | null} */
  let entry = null;
  for (const factory of [false, true]) {
    for (const path of entries) {
      const object = factory ? find(r.lines(path), /^def (create_app|make_app)\(/) : find(r.lines(path), created);
      const module = moduleOf(r, path);
      // waitress has no working folder option, so for an app factory in src/ the user is asked.
      if (!entry && object && module && !(factory && module.src && kind === "flask")) entry = { path, ...module, object, factory };
    }
  }
  const lines = entry ? r.lines(entry.path) : [];
  const warnings = [];
  let health = healthOf(r, entry?.path ?? null);
  let start = null;
  let server = kind === "fastapi" ? "uvicorn" : "gunicorn";
  if (!entry) warnings.push(startNeeded(kind === "fastapi" ? "python -m uvicorn main:app --host 127.0.0.1 --port {port}" : "python -m gunicorn --bind 127.0.0.1:{port} app:app"));
  else if (kind === "fastapi") {
    start = ["python", "-m", "uvicorn", ...(entry.src ? ["--app-dir", "src"] : []), ...(entry.factory ? ["--factory"] : []), `${entry.name}:${entry.object}`, "--host", "127.0.0.1", "--port", "{port}"];
    // FastAPI's built-in docs always exist, "/" only when defined.
    const root = lines.some((l) => /^\s*@\w{1,40}\.get\(\s*["']\/["']/.test(l));
    if (health === "/" && !root && !lines.some((l) => /docs_url\s*=/.test(l))) health = "/docs";
  } else if (entry.factory) {
    // gunicorn writes a factory as "module:create_app()", and start may not contain parentheses.
    server = "waitress";
    start = ["python", "-m", "waitress", "--listen=127.0.0.1:{port}", "--call", `${entry.name}:${entry.object}`];
  } else start = gunicorn(...(entry.src ? ["--chdir", "src"] : []), `${entry.name}:${entry.object}`);
  const instance = kind === "flask" && entries.some((p) => r.lines(p).some((l) => /instance_relative_config\s*=\s*True|instance_path/.test(l)));
  return pythonApp(r, {
    framework: kind,
    reason,
    install: deps.has(server) ? [] : [server],
    start,
    health,
    shared: instance ? ["instance"] : [],
    warnings,
  });
}

/** Python project without a known framework. @param {Repo} r @returns {Guess} */
function plainPython(r) {
  return pythonApp(r, {
    framework: null,
    reason: `Python, dari ${r.files.has("requirements.txt") ? "requirements.txt" : "pyproject.toml"}`,
    install: [],
    start: null,
    health: "/",
    warnings: [startNeeded("python main.py")],
  });
}

// ── Go and Rust ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Folders cmd/<name> with a main.go; server-like names first. @param {string[]} paths */
function goPrograms(paths) {
  const known = ["app", "web", "api", "server"];
  const rank = (/** @type {string} */ dir) => -known.indexOf(baseOf(dir));
  return matching(paths, (p) => /^cmd\/[^/]+\/main\.go$/.test(p) && !p.startsWith("cmd/-"))
    .map(dirOf)
    .sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));
}

/** Other programs in the same repository. @param {string} chosen @param {number} count */
const manyPrograms = (chosen, count) =>
  count > 1 ? [warn("many-programs", `Ada ${count} program di repositori; ${chosen} yang dipilih. Ganti perintah build jika bukan itu yang ingin dijalankan.`)] : [];

/** @param {Repo} r @returns {Guess} */
function goApp(r) {
  const mod = r.lines("go.mod");
  const module = (find(mod, /^module\s+"?([^\s"]{1,200})/) ?? "").replace(/\/v\d{1,3}$/, "");
  const version = find(mod, /^go\s+(1\.\d{1,2})(?:\.|\s|$)/) ?? TOOL_VERSIONS.go;
  const programs = goPrograms(r.paths);
  const root = r.files.has("main.go") || programs.length === 0;
  const target = root ? "." : `./${programs[0]}`;
  const base = baseOf(root ? module : (programs[0] ?? ""));
  const name = programName(r, isSafe(base) && !base.startsWith(".") ? base : "server");
  const entry = root ? "main.go" : `${programs[0]}/main.go`;
  // This SQLite driver contains C code.
  const cgo = mod.some((l) => l.includes("mattn/go-sqlite3"));
  return {
    language: "go",
    framework: null,
    reason: "Go, dari go.mod",
    manifest: {
      type: "binary",
      go: version,
      build: `${cgo ? "" : "CGO_ENABLED=0 "}go build -o ${name} ${target}`,
      package: [name, ...assets(r).filter((dir) => dir !== name)],
      start: [`./${name}`],
      health: healthOf(r, entry),
      memory: "128M",
    },
    warnings: [
      ...(root ? [] : manyPrograms(target, programs.length)),
      ...(root && !r.files.has("main.go") && !r.paths.some((p) => /^[^/]+\.go$/.test(p))
        ? [warn("entry-missing", "Berkas main.go tidak ditemukan. Ganti titik pada perintah build dengan folder program yang benar.")]
        : []),
      ...networkWarnings(r, entry),
    ],
  };
}

/**
 * Programs of one Cargo.toml, the preferred one first.
 * @param {Repo} r
 * @param {string} file
 * @returns {{ program: string, entry: string }[]}
 */
function cargoPrograms(r, file) {
  const dir = dirOf(file);
  let section = "";
  let name = "";
  let preferred = "";
  /** @type {Map<string, string>} */
  const bins = new Map();
  let last = "";
  for (const line of r.lines(file)) {
    const header = /^\s*\[\[?([^\]]{1,100})\]/.exec(line)?.[1];
    if (header) section = header.trim();
    const [, key, value] = /^\s*(name|path|default-run)\s*=\s*"([^"]{1,100})"/.exec(line) ?? [];
    if (!value) continue;
    if (section === "package" && key === "name") name = value;
    if (section === "package" && key === "default-run") preferred = value;
    if (section === "bin" && key === "name") bins.set((last = value), join(dir, "src/main.rs"));
    if (section === "bin" && key === "path" && last && isSafe(value)) bins.set(last, join(dir, value));
  }
  if (name && r.files.has(join(dir, "src/main.rs")) && bins.size === 0) bins.set(name, join(dir, "src/main.rs"));
  const prefix = join(dir, "src/bin/");
  for (const path of matching(r.paths, (p) => p.startsWith(prefix) && /^[\w-]+(?:\/main)?\.rs$/.test(p.slice(prefix.length)))) {
    const program = path.slice(prefix.length).replace(/(?:\/main)?\.rs$/, "");
    if (!bins.has(program)) bins.set(program, path);
  }
  return [...bins]
    .filter(([program]) => isSafe(program) && !program.includes("/") && !program.startsWith("."))
    .map(([program, entry]) => ({ program, entry }))
    .sort((a, b) => Number(b.program === preferred) - Number(a.program === preferred));
}

/** @param {Repo} r @returns {Guess} */
function rustApp(r) {
  const files = named(r.paths, "Cargo.toml", 2).filter((p) => r.text(p) !== null);
  const found = files.flatMap((file) => cargoPrograms(r, file));
  const chosen = found[0] ?? null;
  const program = chosen?.program ?? "server";
  const name = programName(r, program);
  const minimum = find(r.lines("Cargo.toml"), /^\s*rust-version\s*=\s*"(1\.\d{1,3})(?:\.\d{1,3})?"/);
  const version = minimum && Number(minimum.slice(2)) > Number(TOOL_VERSIONS.rust.slice(2)) ? minimum : TOOL_VERSIONS.rust;
  const entry = chosen?.entry ?? null;
  const rocket = files.some((file) => r.lines(file).some((l) => /^\s*(?:rocket\s*[=.]|\[dependencies\.rocket\])/.test(l)));
  return {
    language: "rust",
    framework: null,
    reason: "Rust, dari Cargo.toml",
    manifest: {
      type: "binary",
      rust: version,
      build: `cargo build --release${r.files.has("Cargo.lock") ? " --locked" : ""} && cp target/release/${program} ${name}`,
      package: [name, ...assets(r).filter((dir) => dir !== name)],
      start: [`./${name}`],
      health: healthOf(r, entry),
      memory: "128M",
    },
    warnings: [
      ...(r.files.has("Cargo.lock") ? [] : [
        warn("lockfile-missing", "Repositori tidak memiliki Cargo.lock, sehingga versi paket dapat berubah pada setiap build. Jalankan cargo build, lalu simpan Cargo.lock ke repositori."),
      ]),
      ...(chosen ? manyPrograms(program, found.length) : [warn("entry-missing", "Nama program tidak ditemukan di Cargo.toml. Ganti nama server pada perintah build dengan nama program yang benar.")]),
      ...(rocket
        ? [warn("rocket-port", "Rocket membaca ROCKET_PORT, bukan PORT. Isi ROCKET_PORT dengan port aplikasi ini di langkah variabel.")]
        : networkWarnings(r, entry)),
    ],
  };
}

// ── Plain HTML and unknown repositories ───────────────────────────────────────────────────────────────────────────────

/** @param {Repo} r @returns {Guess | null} */
function plainSite(r) {
  const dir = ["", "public", "site", "www", "html", "docs", "dist"].find((d) => r.files.has(join(d, "index.html")));
  if (dir === undefined) return null;
  /** @type {Guess} */
  const guess = { language: "static", framework: null, reason: `HTML, dari ${join(dir, "index.html")}`, manifest: { type: "static" }, warnings: [] };
  const notFound = r.files.has(join(dir, "404.html")) ? { not_found: "404.html" } : {};
  if (dir) {
    Object.assign(guess.manifest, { package: [dir], root: dir, clean_urls: true, ...notFound });
    return guess;
  }
  const all = shipped(r, [], { keep: [".well-known"], site: true, open: true });
  if (all.warnings.length === 0) Object.assign(guess.manifest, { package: all.list, root: ".", clean_urls: true, ...notFound });
  else {
    // Too many files, or names that "package" cannot hold: copy the repository content into one folder.
    const copy = "shiplite-site";
    const unpack = `tar -x -C ${copy}`;
    const hidden = r.top.get(".well-known") ? ` && git archive HEAD .well-known | ${unpack}` : "";
    const build = `mkdir -p ${copy} && git archive HEAD | ${unpack} --exclude=.* --exclude=*.sql --exclude=*.sh --exclude=README.md${hidden}`;
    Object.assign(guess.manifest, { build, package: [copy], root: copy, clean_urls: true, ...notFound });
  }
  return guess;
}

/** Languages this version does not support yet. @param {Repo} r @returns {string | null} */
function unsupported(r) {
  if (["pom.xml", "build.gradle", "build.gradle.kts"].some((f) => r.files.has(f))) return "Java atau Kotlin";
  if (r.paths.some((p) => /\.(?:cs|fs)proj$|\.slnx?$/.test(p) && depthOf(p) <= 2)) return ".NET";
  if (r.files.has("Gemfile")) return "Ruby";
  return r.files.has("mix.exs") ? "Elixir" : null;
}

/** @param {string} reason @param {Warning} warning @returns {Guess} */
const other = (reason, warning) => ({ language: "other", framework: null, reason, manifest: { type: "binary", health: "/" }, warnings: [warning] });

/** @param {string} name */
const notSupported = (name) =>
  other(`${name}, dari daftar berkas`, warn("language-unsupported", `Repositori ini memakai ${name}, yang belum didukung di versi ini. Pilih bahasa lain hanya jika aplikasi menghasilkan satu berkas program.`));

const PROJECT_FILES = ["package.json", "composer.json", "go.mod", "Cargo.toml", "requirements.txt", "pyproject.toml", "manage.py", "index.html", "index.php"];

/** First folder that holds a project. @param {Repo} r */
function projectFolder(r) {
  const project = r.paths.find((p) => p.includes("/") && depthOf(p) <= 3 && PROJECT_FILES.includes(baseOf(p)) && !SIDE_DIR_RE.test(p));
  return project ? dirOf(project) : null;
}

/** @param {Repo} r @returns {Guess} */
function guess(r) {
  const php = phpApp(r);
  if (php?.framework === "laravel") return php;
  const js = jsFramework(r);
  if (js) return js;
  const hasPython = r.files.has("requirements.txt") || r.files.has("pyproject.toml");
  const python = pythonFramework(r, pythonDeps(r));
  if (python) return python;
  if (r.files.has("go.mod")) return goApp(r);
  if (r.files.has("Cargo.toml")) return rustApp(r);
  if (php) return php;
  const site = bundledSite(r);
  if (site) return site;
  const foreign = unsupported(r);
  if (foreign) return notSupported(foreign);

  const nested = projectFolder(r);
  const monorepo = () => other("aplikasi di subfolder", warn("monorepo", `Aplikasi ditemukan di folder ${nested}, dan repositori berisi beberapa proyek belum didukung. Pindahkan aplikasi ke folder utama atau ke repositori sendiri.`));
  if (r.files.has("package.json")) {
    if (r.pkg === null) {
      return other("package.json tidak terbaca", warn("package-json-invalid", "Isi package.json bukan JSON yang valid atau lebih dari 256 KB. Perbaiki berkas itu, lalu periksa ulang repositori."));
    }
    if (own(r.pkg, "workspaces") !== undefined && nested && !r.scripts.start) return monorepo();
    const runnable = r.scripts.start || r.scripts.build || own(r.pkg, "main") || hasRuntimeDeps(r);
    if (runnable || !plainSite(r)) return nodeServer(r, null, "Node, dari package.json");
  }
  if (hasPython) return plainPython(r);
  const html = plainSite(r);
  if (html) return html;
  if (nested) return monorepo();
  if (r.files.has("Dockerfile")) return notSupported("Dockerfile");
  if (r.files.size === 0) return other("repositori kosong", warn("empty-repository", "Repositori ini masih kosong. Push kode aplikasi dahulu."));
  return other("tidak dikenali", warn("not-recognized", "Jenis aplikasi tidak dikenali. Pilih bahasanya, lalu isi perintah build dan start."));
}

// ── Variables and existing Shiplite files ──────────────────────────────────────────────────────────────────────

/** The platform provides PORT and NODE_ENV; an empty field would override them. */
const PLATFORM_ENV = ["PORT", "NODE_ENV"];
const BUILD_TIME_RE = /^(?:VITE_|NEXT_PUBLIC_|PUBLIC_|REACT_APP_)/;

/**
 * Variable names from .env.example. Multi-line values are skipped whole, and a name must be all upper case or all lower
 * case: a piece of base64 ending in "=" is not a name.
 * @param {Repo} r
 * @returns {EnvName[]}
 */
function envNames(r) {
  const file = ENV_EXAMPLES.find((name) => r.files.has(name) && r.text(name) !== null);
  const names = new Set();
  const lines = (file ? (r.text(file) ?? "") : "").split("\n", MAX_LINES);
  // Last line holding each quote, so a value that is never closed does not swallow the rest of the file.
  const last = { '"': lines.findLastIndex((l) => l.includes('"')), "'": lines.findLastIndex((l) => l.includes("'")) };
  for (let i = 0; i < lines.length && names.size < 200; i++) {
    const line = lines[i] ?? "";
    const equals = line.indexOf("=");
    if (equals === -1 || equals > 100) continue;
    const name = line.slice(0, equals).trim().replace(/^export\s+/, "");
    const value = line.slice(equals + 1).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && !value.includes(quote, 1) && last[quote] > i) {
      do i++;
      while (!lines[i]?.includes(quote));
    }
    if (/^(?:[A-Z_][A-Z0-9_]{0,63}|[a-z_][a-z0-9_]{0,63})$/.test(name) && !value.startsWith("=") && !PLATFORM_ENV.includes(name)) names.add(name);
  }
  return [...names].map((name) => ({ name, buildTime: BUILD_TIME_RE.test(name) }));
}

/** @param {unknown} value */
function isTooDeep(value) {
  let level = [value];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MAX_DEPTH) return true;
    level = level.flatMap((v) => (typeof v === "object" && v !== null ? Object.values(v) : []));
  }
  return false;
}

/** @param {Repo} r @returns {{ deployJson: Record<string, any> | null, deployJsonProblems: string[] }} */
function existingManifest(r) {
  const refused = (/** @type {string} */ problem) => ({ deployJson: null, deployJsonProblems: [problem] });
  if (!r.files.has("deploy.json")) return { deployJson: null, deployJsonProblems: [] };
  const text = r.text("deploy.json");
  if (text === null) return refused("deploy.json tidak terbaca atau lebih dari 256 KB");
  const deployJson = parseObject(text);
  if (deployJson === null) return refused("deploy.json bukan objek JSON yang valid");
  if (isTooDeep(deployJson)) return refused(`deploy.json bersarang lebih dari ${MAX_DEPTH} tingkat`);
  try {
    parseManifest(deployJson);
    return { deployJson, deployJsonProblems: [] };
  } catch (error) {
    // Anything but a ManifestError comes from values that cannot be turned into text, e.g. {"toString": 1}.
    const problems = error instanceof ManifestError ? error.problems : ["deploy.json memuat nilai yang tidak dapat diperiksa"];
    // The messages can contain field names from that file.
    return { deployJson, deployJsonProblems: problems.slice(0, 20).map((p) => oneLine(p).slice(0, 300)) };
  }
}

/** @param {Record<string, any>} manifest @returns {Language} */
function languageOf(manifest) {
  const type = own(manifest, "type");
  if (type === "node" || type === "php" || type === "python" || type === "static") return type;
  const tools = /** @type {const} */ (["go", "rust", "bun"]);
  return (type === "binary" && tools.find((tool) => typeof own(manifest, tool) === "string")) || "other";
}

/**
 * Proposal for one repository. `manifest` is deploy.json without name, domains and port; "{port}" in start is replaced
 * once the port is reserved. `start` is absent when the user must fill it in (warning "start-needed"). Language "other"
 * only has type and health. An existing deploy.json wins over the guess.
 * @param {{ tree: RepoFile[], files: Record<string, string>, catalog: Catalog }} input
 * @returns {Detection}
 */
export function detect(input) {
  const r = readRepo(input);
  const found = guess(r);
  const { deployJson, deployJsonProblems } = existingManifest(r);
  const workflow = r.files.has(WORKFLOW);
  const workflowText = r.text(WORKFLOW);
  const warnings = workflow && workflowText !== null && !/shiplite/i.test(workflowText)
    ? [warn("workflow-other", `${WORKFLOW} sudah ada, tetapi tidak memakai Shiplite. Ganti nama berkas itu agar workflow Shiplite dapat ditambahkan.`)]
    : [];
  const rest = { envNames: envNames(r), existing: { deployJson, deployJsonProblems, workflow } };
  if (deployJson === null) return { ...found, warnings: [...found.warnings, ...warnings], ...rest };
  const { name: _name, domains: _domains, port: _port, ...manifest } = deployJson;
  const language = languageOf(deployJson);
  return { language, framework: found.language === language ? found.framework : null, reason: "deploy.json yang sudah ada", manifest, warnings, ...rest };
}
