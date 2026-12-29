// @ts-check
// Proposes language, framework and deploy.json from a repository's file list and a few small files. Pure: no network,
// process or eval. The repository is written by others, so only names that pass SAFE_RE (detect-repo.js) reach build,
// start or package; text is read line by line with a length limit; values from .env.example never leave this module.
// PHP has files of its own, detect-php*.js, and so has the database, db-variables.js. The folders an app writes to are in
// detect-folders.js; a repository with several apps is detect-apps.js, which calls this file for each of them.
import { suggestDatabase } from "./db-variables.js";
import { CI_DATABASE, CI_ENV, inWorkspace, withWritable } from "./detect-folders.js";
import { folderRules, HTACCESS, htaccessRules } from "./detect-php-htaccess.js";
import { withOpenFolders } from "./detect-php-public.js";
import { includedFiles } from "./detect-php-version.js";
import { CAKE_BOOTSTRAP, CAKE_CONFIG, CAKE_HOME, CAKE_HOSTS, CAKE_LOCAL, LARAVEL_BOOTSTRAP, phpApp, YII_CONFIG } from "./detect-php.js";
import {
  baseOf, configNames, configOf, depthOf, dirOf, ENV_EXAMPLES, envExample, find, folder, isCandidate, isSafe, join,
  matching, MAX_LINES, MAX_PACKAGE, maxBytes, oneLine, own, parseObject, phpRoot, readRepo, shipped, SIDE_DIR_RE, warn,
} from "./detect-repo.js";
import { hasRuntimeDeps, jsBuild, namedOutputs, nodeVersion, packageManager, pickVersion } from "./detect-versions.js";
import { ManifestError, parseManifest } from "./manifest.js";

/** @typedef {import("./registry.js").Language} Language */
/** @typedef {import("./registry.js").Framework} Framework */
/** @typedef {import("./detect-repo.js").Catalog} Catalog */
/** @typedef {import("./detect-repo.js").Guess} Guess */
/** @typedef {import("./detect-repo.js").Proposal} Proposal */
/** @typedef {import("./detect-repo.js").Repo} Repo */
/** @typedef {import("./detect-repo.js").RepoFile} RepoFile */
/** @typedef {import("./detect-repo.js").Warning} Warning */
/** @typedef {{ name: string, buildTime: boolean }} EnvName */
/**
 * @typedef {Proposal & { envNames: EnvName[], database: import("./db-variables.js").Suggestion,
 *   existing: { deployJson: Record<string, any> | null, deployJsonProblems: string[], workflow: boolean } }} Detection
 */

const MAX_FILES = 20;
/** Deeper JSON breaks JSON.stringify further on; deploy.json needs four levels. */
const MAX_DEPTH = 50;
const WORKFLOW = ".github/workflows/deploy.yml";
/** Next.js with output: "standalone": the server with only the packages it uses. */
const NEXT_STANDALONE = ".next/standalone";
/** Listen address for servers that only read it from a variable; loaded with node --env-file. */
const LISTEN_FILE = "listen.env";
/** Toolchain versions when the repository names none; the same as in engine/templates. */
const TOOL_VERSIONS = { go: "1.27", rust: "1.100", bun: "1.5" };
/** Start arguments: the same set manifest.js accepts. */
const ARG_RE = /^[A-Za-z0-9._/:=@+,-]+$/;

// ── Files to read ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** Root files, most decisive first. */
const ROOT_FILES = [
  "deploy.json", "package.json", "composer.json", "composer.lock", "go.mod", "Cargo.toml", "pyproject.toml", "requirements.txt",
  ...configNames("next"), ...configNames("astro"), ...configNames("nuxt"), ...configNames("svelte"), ...configNames("vite"),
  ...ENV_EXAMPLES, ".nvmrc", ".node-version", ".python-version",
  // Only read for the database they ask for.
  "prisma/schema.prisma", "schema.prisma", "Gemfile",
  // Which folders belong to the workspace.
  "pnpm-workspace.yaml",
];

const JS_ENTRIES = ["server", "index", "main", "app"].flatMap((name) =>
  ["src/", ""].flatMap((dir) => ["ts", "js", "mjs"].map((ext) => `${dir}${name}.${ext}`)),
);
const PY_ENTRY_NAMES = ["wsgi.py", "main.py", "app.py", "server.py", "run.py", "application.py", "hello.py", "__init__.py"];
/** Extra files are only read when they are small. */
const MAX_RULES_BYTES = 16 * 1024;
const MAX_INCLUDE_BYTES = 64 * 1024;
const MAX_EXTRA = 3;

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
 * Files worth reading: at most 20, each ≤ 256 KB (composer.lock ≤ 2 MB), root files first. Call it again with what was
 * read: it then names the few files that only their content leads to, still within the 20.
 * @param {RepoFile[]} tree
 * @param {Record<string, string>} [read] path → content of the first round
 * @returns {string[]}
 */
export function filesToRead(tree, read) {
  const paths = [];
  for (const file of tree) {
    if (Number.isFinite(file?.size) && file.size <= maxBytes(file.path) && typeof file.path === "string" && isCandidate(file.path)) paths.push(file.path);
  }
  const has = new Set(paths);
  const root = phpRoot(has);
  const small = (/** @type {string[]} */ wanted, /** @type {number} */ limit) => {
    const names = new Set(wanted);
    const fits = new Set(names.size === 0 ? [] : tree.filter((file) => names.has(file?.path) && file.size <= limit).map((file) => file.path));
    return wanted.filter((path) => fits.has(path));
  };
  if (read !== undefined) {
    if (root === null || has.has("composer.json")) return [];
    const included = includedFiles(own(read, join(root === "." ? "" : root, "index.php")), root === "." ? "" : root);
    const more = small(included, MAX_INCLUDE_BYTES).filter((path) => has.has(path) && !Object.hasOwn(read, path));
    return more.slice(0, Math.max(0, Math.min(MAX_EXTRA, MAX_FILES - Object.keys(read).length)));
  }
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
    // Last, so they are the first to be dropped: only searched for functions and rules that do not work here.
    "public/index.php",
    "index.php",
    ...(root !== null || (has.has("index.html") && !has.has("package.json")) ? [HTACCESS] : []),
    ...(root !== null && root !== "." ? [`${root}/index.php`, `${root}/${HTACCESS}`] : []),
    ...(root !== null && has.has("composer.json") ? [YII_CONFIG, CAKE_HOME, CAKE_HOSTS, ...(has.has(CAKE_BOOTSTRAP) ? [CAKE_CONFIG, CAKE_LOCAL] : [])] : []),
  ];
  const chosen = [...new Set(wanted)].filter((p) => has.has(p)).slice(0, MAX_FILES);
  if (root !== null) {
    // Plain PHP: the second round needs places too.
    const room = MAX_FILES - chosen.length - (has.has("composer.json") ? 0 : MAX_EXTRA);
    // They only decide how much of one folder is backed up, so everything else goes first.
    const settings = has.has(CI_DATABASE) ? small([CI_DATABASE, CI_ENV], MAX_INCLUDE_BYTES) : [];
    chosen.push(...[...small(folderRules(paths, root), MAX_RULES_BYTES), ...settings].slice(0, Math.max(0, room)));
  }
  return chosen.sort((a, b) => Number(a.includes("/")) - Number(b.includes("/")));
}

/** Folders a program may read at run time. */
const ASSET_DIRS = ["public", "static", "assets", "templates", "views", "locales", "migrations", "prisma", "drizzle", "web"];
/** @param {Repo} r */
const assets = (r) => ASSET_DIRS.filter((name) => r.top.get(name) === true);

/** Name for the built program that does not clash with the repository content. @param {Repo} r @param {string} name */
const programName = (r, name) => (r.top.has(name) ? `${name}-app` : name);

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

/** A path of the app as the package has it: in a workspace the package holds the whole repository. @param {Repo} r @param {string} path */
const at = (r, path) => (r.member ? `${r.member.folder}/${path}` : path);

/**
 * The commands and the package of an app in a workspace. Everything runs in the root of the repository, where
 * node_modules and the lock file are; null = the app stands alone.
 * @param {Repo} r
 */
function workspaceOf(r) {
  const { member } = r;
  if (member === null) return null;
  const pm = packageManager(r);
  const name = pm.run.split(" ", 1)[0];
  /** The build script of a folder, or a tool of its own. @param {string} folder @param {string | null} tool @param {string} [env] */
  const run = (folder, tool, env = "") => {
    if (name === "npm") return `${env}${tool === null ? `npm run build --workspace ${folder}` : `npm exec --workspace ${folder} -- ${tool}`}`;
    if (name === "pnpm") return `${env}pnpm --filter ./${folder} ${tool === null ? "build" : `exec ${tool}`}`;
    return `(cd ${folder} && ${env}${tool === null ? `${pm.run} build` : `${pm.exec} ${tool}`})`;
  };
  // `pnpm prune` and the second installation of Bun do not cover the other folders of a workspace; "focus" of Yarn does with --all.
  const prune = name === "pnpm" || name === "bun" ? null : (pm.prune?.replace("workspaces focus --production", "workspaces focus --all --production") ?? null);
  return {
    // Bun otherwise keeps the packages in a node_modules of every folder.
    install: [`${pm.install}${name === "bun" ? " --linker hoisted" : ""}`, ...member.builds.map((folder) => run(folder, null))],
    build: (/** @type {string} */ tool, env = "") => run(member.folder, r.scripts.build ? null : tool, env),
    prune,
    /** Of pnpm, the packages of an app are in its own folder. */
    modules: name === "pnpm" ? at(r, "node_modules") : "node_modules",
    files: ["package.json", "node_modules", ...member.shared.slice(0, MAX_PACKAGE - 3), member.folder],
  };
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
    warnings.push(startNeeded(cli ? `node ${workspaceOf(r)?.modules ?? "node_modules"}/fastify-cli/cli.js start ${at(r, "app.js")}` : `node ${at(r, "dist/index.js")}`));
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
  const workspace = workspaceOf(r);
  return {
    language: "node",
    framework,
    reason,
    built: built ? [...(file === null ? ["dist"] : r.files.has(file) ? [] : [dirOf(file) || file]), ...namedOutputs(r)] : [],
    manifest: {
      type: "node",
      node: node.version,
      build: [pm.install, ...(built ? [`${pm.run} build`] : []), ...(pm.prune ? [pm.prune] : [])].join(" && "),
      package: list,
      ...(command ? { start: command.start } : {}),
      health: healthOf(r, entry),
      memory: "300M",
    },
    ...(workspace
      ? {
        workspace: {
          build: [...workspace.install, ...(built ? [workspace.build("")] : []), ...(workspace.prune ? [workspace.prune] : [])].join(" && "),
          package: workspace.files,
          ...(command ? { start: command.start.map((arg) => (arg === file ? at(r, arg) : arg.replace(/^(--(?:require|import)=)\.\//, `$1./${at(r, "")}`))) } : {}),
        },
      }
      : {}),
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
  const workspace = workspaceOf(r);
  return {
    language: "static",
    framework,
    reason,
    built: [root],
    manifest: { type: "static", node: node.version, build: jsBuild(r, pm, tool), package: [root], root, ...extra },
    ...(workspace ? { workspace: { build: [...workspace.install, workspace.build(tool)].join(" && "), package: [at(r, root)], root: at(r, root) } } : {}),
    warnings: [...node.warnings, ...pm.warnings, ...warnings],
  };
}

/**
 * Node server built by a framework that only reads its listen address from a variable (default: all addresses).
 * @param {Repo} r
 * @param {{ framework: Framework, reason: string, tool: string, buildEnv?: string, copy?: (at: (path: string) => string, inner: string) => string[], dir: string, server: string, env?: string[], modules?: boolean, memory: string, warnings: Warning[] }} app
 *   buildEnv: variable for the build command only; copy: commands after the build; inner: folder of the server in `dir`
 * @returns {Guess}
 */
function builtServer(r, app) {
  const node = nodeVersion(r);
  const pm = packageManager(r);
  const env = app.env ?? ["HOST=127.0.0.1"];
  const modules = app.modules && hasRuntimeDeps(r);
  const write = (/** @type {string} */ listen) => (env.length === 1 ? `echo ${env[0]} > ${listen}` : `printf '${env.map((e) => `${e}\\n`).join("")}' > ${listen}`);
  const listen = `${app.dir}/${LISTEN_FILE}`;
  const workspace = workspaceOf(r);
  const dir = at(r, app.dir);
  // Next.js repeats the folders of the workspace in its standalone output.
  const inner = r.member && app.dir === NEXT_STANDALONE ? `${dir}/${r.member.folder}` : dir;
  return {
    language: "node",
    framework: app.framework,
    reason: app.reason,
    built: [app.dir],
    manifest: {
      type: "node",
      node: node.version,
      build: [jsBuild(r, pm, app.tool, app.buildEnv), ...(app.copy?.((path) => path, app.dir) ?? []), ...(modules && pm.prune ? [pm.prune] : []), write(listen)].join(" && "),
      package: [app.dir, ...(app.modules ? ["package.json"] : []), ...(modules ? ["node_modules"] : [])],
      start: ["node", `--env-file=${listen}`, `${app.dir}/${app.server}`],
      health: "/",
      memory: app.memory,
    },
    ...(workspace
      ? {
        workspace: {
          build: [
            ...workspace.install,
            workspace.build(app.tool, app.buildEnv),
            ...(app.copy?.((path) => at(r, path), inner) ?? []),
            ...(app.modules && workspace.prune ? [workspace.prune] : []),
            write(`${dir}/${LISTEN_FILE}`),
          ].join(" && "),
          package: app.modules ? workspace.files : [dir],
          start: ["node", `--env-file=${dir}/${LISTEN_FILE}`, `${inner}/${app.server}`],
        },
      }
      : {}),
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
  return builtServer(r, {
    framework: "next",
    reason,
    tool: "next build",
    copy: (from, inner) => [...(r.top.get("public") ? [`cp -r ${from("public")} ${inner}/`] : []), `cp -r ${from(".next/static")} ${inner}/.next/`],
    dir: NEXT_STANDALONE,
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
  const workspace = workspaceOf(r);
  return {
    language: "node",
    framework: "next",
    reason,
    built: [".next"],
    manifest: {
      type: "node",
      node: node.version,
      build: [jsBuild(r, pm, "next build"), ...(pm.prune && !needsDev ? [pm.prune] : []), "rm -rf .next/cache"].join(" && "),
      package: [...new Set([".next", "node_modules", "package.json", ...(config ? [config] : []), ...local, ...(r.top.get("public") ? ["public"] : [])])].slice(0, MAX_PACKAGE),
      start: ["node", "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1"],
      health: "/",
      memory: "400M",
    },
    ...(workspace
      ? {
        workspace: {
          build: [...workspace.install, workspace.build("next build"), ...(workspace.prune && !needsDev ? [workspace.prune] : []), `rm -rf ${at(r, ".next/cache")}`].join(" && "),
          package: workspace.files,
          start: ["node", `${workspace.modules}/next/dist/bin/next`, "start", r.member?.folder ?? ".", "-H", "127.0.0.1", "-p", "{port}"],
        },
      }
      : {}),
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
    tool: "nuxt build",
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
    tool: "vite build",
    buildEnv: ready ? "" : "GCP_BUILDPACKS=1 ",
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
      tool: "astro build",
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
  // Not the full --minify: Elysia advises keeping function names intact.
  const compile = `bun build --compile --minify-whitespace --minify-syntax --target=bun-linux-x64-baseline --outfile ${at(r, name)} ${at(r, entry ?? "src/index.ts")}`;
  const workspace = workspaceOf(r);
  return {
    language: "bun",
    framework,
    reason,
    built: [name],
    manifest: {
      type: "binary",
      bun: TOOL_VERSIONS.bun,
      build: `bun install${locked ? " --frozen-lockfile" : ""} && ${compile}`,
      package: [name, ...assets(r)],
      start: [`./${name}`],
      health: healthOf(r, entry),
      memory: "256M",
    },
    ...(workspace
      ? { workspace: { build: [...workspace.install, compile].join(" && "), package: [name, ...assets(r)].map((path) => at(r, path)), start: [`./${at(r, name)}`] } }
      : {}),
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
 * @param {{ framework: Framework | null, reason: string, install: string[], after?: string[], extraPackage?: string[], built: string[], start: string[] | null, health: string, shared?: string[], warnings: Warning[] }} app built: see Guess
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
    built: app.built,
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
    warnings.push(warn("django-hosts", `Pemeriksaan kesehatan memakai alamat 127.0.0.1. Tambahkan "127.0.0.1" dan domain aplikasi ke ALLOWED_HOSTS di ${settingsFile}.`));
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
    built: collected ? [join(dir, collected)] : [],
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
    built: [],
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
    built: [],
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
    built: [name],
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
    built: [name, "target"],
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
  const guess = { language: "static", framework: null, reason: `HTML, dari ${join(dir, "index.html")}`, built: [], manifest: { type: "static" }, warnings: [] };
  const notFound = r.files.has(join(dir, "404.html")) ? { not_found: "404.html" } : {};
  if (dir === "") guess.warnings.push(...htaccessRules(r, ".", { page404: "not_found" in notFound, html: true }).warnings);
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
const other = (reason, warning) => ({ language: "other", framework: null, reason, built: [], manifest: { type: "binary", health: "/" }, warnings: [warning] });

/** @param {string} name */
const notSupported = (name) =>
  other(`${name}, dari daftar berkas`, warn("language-unsupported", `Repositori ini memakai ${name}, yang belum didukung di versi ini. Pilih bahasa lain hanya jika aplikasi menghasilkan satu berkas program.`));

const PROJECT_FILES = ["package.json", "composer.json", "go.mod", "Cargo.toml", "requirements.txt", "pyproject.toml", "manage.py", "index.html", "index.php"];

/** Folders inside an app: its page templates and its public folder. */
const INNER_DIRS = ["views", "view", "templates", "layouts", "public", "webroot", "htdocs", "public_html"];

/** The app folder closest to the root. @param {Repo} r */
function projectFolder(r) {
  let found = null;
  for (const path of r.paths) {
    if (!path.includes("/") || !PROJECT_FILES.includes(baseOf(path)) || SIDE_DIR_RE.test(path)) continue;
    const parts = dirOf(path).split("/");
    // A page only shows that there is an app around it.
    const inner = baseOf(path).startsWith("index.") ? parts.findIndex((name) => INNER_DIRS.includes(name)) : -1;
    const dir = (inner === -1 ? parts : parts.slice(0, inner)).join("/");
    if (dir !== "" && (found === null || depthOf(dir) < depthOf(found))) found = dir;
  }
  return found;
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
  const monorepo = () => other("aplikasi di subfolder", warn("monorepo", `Aplikasi ditemukan di folder ${nested}, tetapi tidak dapat diusulkan secara otomatis. Pindahkan aplikasi ke folder utama atau ke repositori sendiri.`));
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
  const file = envExample(r);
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

/** @param {Repo} r */
const existingManifest = (r) => (r.files.has("deploy.json") ? readManifest(r.text("deploy.json"), "deploy.json") : { deployJson: null, deployJsonProblems: [] });

/**
 * A deployment file from a repository.
 * @param {string | null} text null = it could not be read
 * @param {string} file its name, for the messages
 * @returns {{ deployJson: Record<string, any> | null, deployJsonProblems: string[] }}
 */
export function readManifest(text, file) {
  const refused = (/** @type {string} */ problem) => ({ deployJson: null, deployJsonProblems: [problem] });
  if (text === null) return refused(`${file} tidak terbaca atau lebih dari 256 KB`);
  const deployJson = parseObject(text);
  if (deployJson === null) return refused(`${file} bukan objek JSON yang valid`);
  if (isTooDeep(deployJson)) return refused(`${file} bersarang lebih dari ${MAX_DEPTH} tingkat`);
  try {
    parseManifest(deployJson);
    return { deployJson, deployJsonProblems: [] };
  } catch (error) {
    // Anything but a ManifestError comes from values that cannot be turned into text, e.g. {"toString": 1}.
    const problems = error instanceof ManifestError ? error.problems : [`${file} memuat nilai yang tidak dapat diperiksa`];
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
 * @param {import("./detect-repo.js").RepoInput} input now: for Laravel's support dates; member: a folder of a workspace
 * @returns {Detection}
 */
export function detect(input) {
  const r = readRepo(input);
  const { built, workspace, ...proposal } = guess(r);
  const found = inWorkspace(r, withOpenFolders(r, withWritable(r, proposal, built)), workspace);
  const { deployJson, deployJsonProblems } = existingManifest(r);
  const workflow = r.files.has(WORKFLOW);
  const workflowText = r.text(WORKFLOW);
  const warnings = workflow && workflowText !== null && !/shiplite/i.test(workflowText)
    ? [warn("workflow-other", `${WORKFLOW} sudah ada, tetapi tidak memakai Shiplite. Ganti nama berkas itu agar workflow Shiplite dapat ditambahkan.`)]
    : [];
  const rest = { envNames: envNames(r), database: suggestDatabase(r), existing: { deployJson, deployJsonProblems, workflow } };
  if (deployJson === null) return { ...found, warnings: [...found.warnings, ...warnings], ...rest };
  const { name: _name, domains: _domains, port: _port, ...manifest } = deployJson;
  const language = languageOf(deployJson);
  return { language, framework: found.language === language ? found.framework : null, reason: "deploy.json yang sudah ada", manifest, warnings, ...rest };
}
