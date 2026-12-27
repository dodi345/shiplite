// @ts-check
// Finds the apps in a repository with several of them: each folder is given to detect() as if it were the root, and what
// the apps have in common (workspace, domain, names) is added here.
import { detect } from "./detect.js";
import {
  baseOf, codeLines, configNames, contentOf, depthOf, dirOf, ENV_EXAMPLES, isSafe, isWithin, join, matching, oneLine,
  own, parseObject, readRepo, SIDE_DIR_RE, strings, topmost, warn,
} from "./detect-repo.js";
import { covers, NAME_RE } from "./manifest.js";

/** @typedef {import("./detect-repo.js").Repo} Repo */
/** @typedef {import("./detect-repo.js").RepoFile} RepoFile */
/** @typedef {import("./detect-repo.js").RepoInput} RepoInput */
/** @typedef {import("./detect.js").Detection} Detection */
/**
 * @typedef {Detection & { directory: string, name: string, role: "frontend" | "backend" | "library", paths: string[], watch: string[] }} FoundApp
 *   directory: "" = the root. The build runs there only when the manifest says so too: an app in a workspace is built in the
 *   root; name: a suggestion; role: library = nothing in it runs or is served; paths: suggested parts of a shared domain,
 *   for a backend next to a frontend, empty when nothing is left to suggest; watch: what else in the repository must
 *   rebuild the app when it changes
 */

// ── Folders with an app ──────────────────────────────────────────────────────────────────────────────────────────────────

const APP_FILES = new Set(["package.json", "composer.json", "go.mod", "Cargo.toml", "requirements.txt", "pyproject.toml"]);
/** Also an app, but only when nothing around it is one: a page or a script can belong to an app of any kind. */
const PAGE_FILES = new Set(["index.php", "manage.py", "index.html"]);
/** Languages without support here: named, so that nobody wonders where the folder went. */
const FOREIGN_RE = /(?:^|\/)(?:pom\.xml|build\.gradle(?:\.kts)?|Gemfile|mix\.exs|[^/]+\.(?:cs|fs)proj)$/;
/** Public folders: the app is the folder around them. Not web or www, which are as often the name of an app. */
const PUBLIC_DIRS = ["public", "public_html", "htdocs", "webroot"];
/** How deep a folder can be. Repositories keep their apps in apps/web or src/server/api, seldom deeper. */
const MAX_DEPTH = 3;
/** Every folder costs up to 20 requests to GitHub. */
const MAX_APPS = 6;
/** Names in the answer; a repository made to have more is cut off. */
const MAX_MORE = 50;

/**
 * Folders that may hold an app, by the files in them and never by their name, closest to the root first: at most six to
 * look into, and the names of the others. `unusable`: a name that cannot be part of a build command.
 * @param {RepoFile[]} tree
 * @returns {{ folders: string[], more: string[], unusable: string[] }}
 */
export function appFolders(tree) {
  /** Folder → 0 = a project, 1 = only a Cargo.toml, 2 = only a page or script, 3 = a language without support. @type {Map<string, number>} */
  const found = new Map();
  const root = new Set();
  for (const file of tree) {
    const path = file?.path;
    if (typeof path !== "string") continue;
    const name = baseOf(path);
    if (!path.includes("/")) {
      root.add(name);
      continue;
    }
    const kind = APP_FILES.has(name) ? Number(name === "Cargo.toml") : PAGE_FILES.has(name) ? 2 : FOREIGN_RE.test(path) ? 3 : null;
    if (kind === null || depthOf(path) > MAX_DEPTH + 1 || path.startsWith(".") || path.includes("/.") || SIDE_DIR_RE.test(path)) continue;
    const own = dirOf(path);
    const dir = kind === 2 && PUBLIC_DIRS.includes(baseOf(own)) ? dirOf(own) : own;
    if (dir === "" || depthOf(dir) >= MAX_DEPTH) continue;
    // In a project for Node in the root, a page is more likely a template of it.
    if (kind === 2 && [...APP_FILES, ...PAGE_FILES].some((one) => root.has(one) && (one !== "package.json" || name === "index.html"))) continue;
    found.set(dir, Math.min(kind, found.get(dir) ?? kind));
  }
  // Next to a Cargo.toml in the root, the others are parts of the same program.
  if (root.has("Cargo.toml")) for (const [dir, kind] of found) if (kind === 1) found.delete(dir);
  /** Whether there is a project around the folder, below the root. @param {string} dir */
  const isInside = (dir) => {
    for (let parent = dirOf(dir); parent !== ""; parent = dirOf(parent)) if (found.has(parent)) return true;
    return false;
  };
  // Two levels deep, a project of its own inside another folder with one is common: packages beside the app that uses them.
  const all = [...found].flatMap(([dir, kind]) => ((kind >= 2 || depthOf(dir) === MAX_DEPTH - 1) && isInside(dir) ? [] : [dir]));
  const isForeign = (/** @type {string} */ dir) => Number(found.get(dir) === 3);
  all.sort((a, b) => isForeign(a) - isForeign(b) || depthOf(a) - depthOf(b) || (a < b ? -1 : 1));
  const isUsable = (/** @type {string} */ dir) => isSafe(dir) && !/(?:^|\/)[+-]/.test(dir);
  const usable = all.filter(isUsable);
  const unusable = all.filter((dir) => !isUsable(dir)).slice(0, MAX_MORE).map((dir) => oneLine(dir).slice(0, 100));
  return { folders: usable.slice(0, MAX_APPS), more: usable.slice(MAX_APPS, MAX_APPS + MAX_MORE), unusable };
}

/** The files of one folder, as if it were the root. @param {RepoFile[]} tree @param {string} folder "" = the root @returns {RepoFile[]} */
export function inTree(tree, folder) {
  if (folder === "") return tree;
  const prefix = `${folder}/`;
  return tree.flatMap((file) => (typeof file?.path === "string" && file.path.startsWith(prefix) ? [{ path: file.path.slice(prefix.length), size: file.size }] : []));
}

// ── JavaScript workspaces ────────────────────────────────────────────────────────────────────────────────────────────────

const LOCK_FILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];
/** They decide the package manager and the version of Node for every folder. */
const WORKSPACE_FILES = [...LOCK_FILES, ".yarnrc.yml", ".nvmrc", ".node-version"];
const MAX_PATTERNS = 100;

/** The folders in pnpm-workspace.yaml; empty = the file only holds settings. @param {Repo} root @returns {string[]} */
function pnpmPatterns(root) {
  if (!root.files.has("pnpm-workspace.yaml")) return [];
  if (root.text("pnpm-workspace.yaml") === null) return ["**"];
  const lines = root.lines("pnpm-workspace.yaml");
  const start = lines.findIndex((line) => /^packages\s{0,9}:/.test(line));
  if (start === -1) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^[^\s-]/.test(line));
  const list = [(lines[start] ?? "").replace(/^[^[]*/, ""), ...(end === -1 ? rest : rest.slice(0, end))];
  return list.flatMap((line) => [...line.matchAll(/(?:^\s{0,20}-\s{1,9}|[[,]\s{0,9})["']?([^\s"',\]#]{1,200})/g)].map((match) => match[1] ?? ""));
}

/** @param {string[]} pattern @param {string[]} path @returns {boolean} */
function matches(pattern, path) {
  const [first, ...rest] = pattern;
  if (first === undefined) return path.length === 0;
  if (first === "**") return rest.length === 0 || path.some((_, i) => matches(rest, path.slice(i)));
  const [name, ...below] = path;
  if (name === undefined) return false;
  const star = first.indexOf("*");
  const fits = star === -1 ? first === name : name.startsWith(first.slice(0, star)) && name.endsWith(first.slice(first.lastIndexOf("*") + 1));
  return fits && matches(rest, below);
}

/**
 * Whether a folder belongs to the workspace of the repository; null = there is no workspace.
 * @param {Repo} root
 * @returns {((folder: string) => boolean) | null}
 */
function membership(root) {
  if (root.pkg === null) return null;
  const field = own(root.pkg, "workspaces");
  const declared = Array.isArray(field) ? field : own(field, "packages");
  const pnpm = pnpmPatterns(root);
  const patterns = (pnpm.length > 0 ? pnpm : Array.isArray(declared) ? declared : [])
    .slice(0, MAX_PATTERNS)
    // Longer patterns than any folder looked at here would only cost time.
    .flatMap((pattern) => (typeof pattern === "string" && pattern.length <= 200 && pattern.split("/").length <= 8 ? [pattern] : []))
    .map((pattern) => ({ not: pattern.startsWith("!"), parts: pattern.replace(/^!/, "").replace(/^\.\//, "").replace(/\/$/, "").split("/") }));
  if (patterns.length === 0) return null;
  const covered = (/** @type {boolean} */ not, /** @type {string[]} */ path) => patterns.some((pattern) => pattern.not === not && matches(pattern.parts, path));
  return (folder) => covered(false, folder.split("/")) && !covered(true, folder.split("/"));
}

/** @typedef {{ folder: string, input: RepoInput, pkg: Record<string, any> | null, found: Detection, runs: boolean }} Looked one folder that was looked into */

/** Everything a package.json asks for. @param {Record<string, any> | null} pkg */
const asked = (pkg) => strings(...["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].map((key) => own(pkg, key)));

/** Folders whose packages an app uses, also through another package, in the order in which they are built. @param {Looked} app @param {Looked[]} all */
function usedBy(app, all) {
  /** @type {Set<Looked>} */
  const seen = new Set([app]);
  /** @type {Looked[]} */
  const order = [];
  const visit = (/** @type {Looked} */ one) => {
    const names = asked(one.pkg);
    for (const next of all) {
      const name = own(next.pkg, "name");
      if (typeof name !== "string" || !(name in names) || seen.has(next)) continue;
      seen.add(next);
      visit(next);
      order.push(next);
    }
  };
  visit(app);
  return order;
}

/**
 * Folders with the packages an app may use. A folder without any app, such as packages, counts as a whole, so a new
 * package in it is not missed; next to apps only what this one asks for.
 * @param {string[]} members
 * @param {Looked} app
 * @param {Looked[]} all
 */
function sharedFolders(members, app, all) {
  const besideApps = new Set(all.filter(({ runs }) => runs).map(({ folder }) => dirOf(folder)));
  const used = usedBy(app, all).map(({ folder }) => folder);
  const apart = members.map(dirOf).filter((parent) => parent !== "" && !besideApps.has(parent) && !isWithin(app.folder, [parent]));
  return topmost([...new Set([...used, ...apart])]).filter((dir) => !isWithin(app.folder, [dir]) && !isWithin(dir, [app.folder]));
}

/**
 * The input of an app in a workspace: what the root decides for all of them is added to its folder.
 * @param {Repo} root
 * @param {{ folder: string, input: RepoInput }} app
 * @param {{ shared: string[], builds: string[] }} packages
 * @returns {RepoInput}
 */
function memberInput(root, { folder, input }, { shared, builds }) {
  const has = new Set(input.tree.map((file) => file?.path));
  const added = WORKSPACE_FILES.filter((name) => root.files.has(name) && !has.has(name));
  const texts = added.flatMap((name) => {
    const text = root.text(name);
    return text === null ? [] : [[name, text]];
  });
  const defaults = Object.fromEntries(["packageManager", "engines"].flatMap((key) => (own(root.pkg, key) === undefined ? [] : [[key, own(root.pkg, key)]])));
  return {
    ...input,
    tree: [...input.tree, ...added.map((path) => ({ path, size: 1 }))],
    files: { ...input.files, ...Object.fromEntries(texts) },
    member: { folder, shared, builds, defaults },
  };
}

// ── Which folders are apps ───────────────────────────────────────────────────────────────────────────────────────────────

/** Pages for the browser; everything else that runs is a backend. */
const FRONTENDS = ["next", "nuxt", "svelte", "astro", "vite", "react", "vue"];
/** They run on a phone or a desktop, although they have a start script. */
const CLIENT_APPS = ["expo", "react-native", "electron"];
/** A start script in the root that only starts the apps in the folders. */
const DELEGATES_RE = /\b(?:concurrently|turbo|nx|lerna|npm-run-all2?|run-[ps]|cd|docker|docker-compose)\b|\s(?:--prefix|--workspaces?|--filter|--cwd|-w|-C|-F)\b/;

/** @param {Detection} found */
const isFrontend = ({ language, framework }) => language === "static" || (framework !== null && FRONTENDS.includes(framework));

/**
 * Whether there is something in a folder that runs or is served.
 * @param {Detection} found
 * @param {Record<string, any> | null} pkg
 * @param {boolean} isUsed another folder has it as a package
 */
function doesRun({ language, framework, manifest, warnings }, pkg, isUsed) {
  if (language === "other") return false;
  if (language === "static" || language === "php") return true;
  if (language !== "node") return framework !== null || (manifest.start !== undefined && !warnings.some(({ code }) => code === "entry-missing"));
  if (framework !== null && FRONTENDS.includes(framework)) return true;
  if (CLIENT_APPS.some((name) => name in asked(pkg))) return false;
  const scripts = strings(own(pkg, "scripts"));
  // Without a start script, an index.js is as likely that of a library.
  return Boolean(scripts.start || scripts["start:prod"]) || (framework !== null && !isUsed);
}

/**
 * Whether the root is an app itself, and not just the place where the folders are kept together.
 * @param {Repo} root
 * @param {Detection} found
 * @param {string[]} folders
 * @param {boolean} hasWorkspace
 */
function isRootApp(root, found, folders, hasWorkspace) {
  if (found.existing.deployJson !== null) return true;
  const { language, framework, manifest } = found;
  if (language === "other") return false;
  if (language === "static" || language === "php") {
    // index.html or index.php in a folder that is an app itself, or that documents the others.
    const isOwn = [...APP_FILES].some((name) => root.files.has(name));
    if (!isOwn) return manifest.root === undefined || manifest.root === "." || !(manifest.root === "docs" || isWithin(manifest.root, folders));
  }
  const isJs = root.pkg !== null && ["node", "bun", "static"].includes(language);
  if (!isJs) return language === "php" || doesRun(found, null, false);
  // Many workspaces have the packages of all folders in the root.
  if (hasWorkspace && !["src", "app", "pages", "index.html", "server.js", "index.js"].some((name) => root.top.has(name))) return false;
  if (framework !== null || language !== "node" || manifest.start !== undefined) return true;
  return doesRun(found, root.pkg, false) && !DELEGATES_RE.test((root.scripts.start ?? "").slice(0, 300));
}

// ── Names and addresses ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Shiplite's own app. */
const TAKEN_NAMES = ["panel"];
const MAX_NAME = 31;

/** @param {string} text */
const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|-+$/g, "");

/** A name for each app that is still free among the others. @param {string} repo @param {string} folder @param {Set<string>} taken */
function suggestName(repo, folder, taken) {
  const own = slug(repo.slice(0, 200));
  // Toko-BE in the repository toko: toko-be, not toko-toko-be.
  const isNamed = own !== "" && baseOf(folder).toLowerCase().startsWith(`${own}-`);
  const suffix = folder === "" ? "" : `-${(isNamed ? baseOf(folder).slice(own.length + 1) : baseOf(folder)).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "app"}`.slice(0, 16);
  const base = own || "app";
  for (let i = 1; ; i++) {
    const end = `${suffix.replace(/-+$/, "")}${i === 1 ? "" : `-${i}`}`;
    const name = `${base.slice(0, MAX_NAME - end.length).replace(/-+$/, "")}${end}`;
    if (!NAME_RE.test(name) || taken.has(name) || TAKEN_NAMES.includes(name)) continue;
    taken.add(name);
    return name;
  }
}

/** Limits of "paths" in deploy.json, and of the text that is searched for them. */
const MAX_PATHS = 10;
const MAX_CONFIG = 20_000;

/** The part of an address pattern before anything variable; null = nothing is fixed. @param {string} pattern */
function prefixOf(pattern) {
  const parts = pattern.replace(/^\^/, "").split("/").slice(1);
  const end = parts.findIndex((part) => !/^[A-Za-z0-9._~-]+$/.test(part) || part === "." || part === "..");
  const fixed = end === -1 ? parts : parts.slice(0, end);
  return fixed.length > 0 ? `/${fixed.join("/")}` : null;
}

/** The config of a tool, without comments. @param {RepoInput} input @param {string} tool */
function configText(input, tool) {
  const name = configNames(tool).find((file) => own(input.files, file) !== undefined);
  return name === undefined ? "" : codeLines(contentOf(input.files, name) ?? "").join("\n");
}

/** Addresses that Next.js passes on to another server. @param {string} config @returns {string[]} */
function rewritten(config) {
  const start = config.search(/\brewrites\b/);
  if (start === -1) return [];
  const text = config.slice(start, start + MAX_CONFIG).split(/\b(?:redirects|headers)\s{0,9}[(:=]/, 1)[0] ?? "";
  const sources = [...text.matchAll(/\bsource\s{0,9}:\s{0,9}(["'`])(\/[^"'`\n]{0,200})\1/g)];
  return sources.flatMap((match, i) => {
    const after = text.slice(match.index + match[0].length, sources[i + 1]?.index).slice(0, 500);
    const destination = /\bdestination\s{0,9}:\s{0,9}["'`]([^"'`]{0,300})/.exec(after)?.[1] ?? "";
    // A page of its own, or a service of others, such as one that counts visitors.
    return /^\/|^https:\/\/[^$]/.test(destination) ? [] : [match[2] ?? ""];
  });
}

/** Addresses that Vite passes on during development. @param {string} config @returns {string[]} */
function proxied(config) {
  const start = /\bproxy\s{0,9}:\s{0,9}\{/.exec(config);
  if (start === null) return [];
  let depth = 1;
  let keys = "";
  for (const character of config.slice(start.index + start[0].length, start.index + MAX_CONFIG)) {
    if (character === "}") depth--;
    if (depth === 0) break;
    if (depth === 1) keys += character;
    if (character === "{") depth++;
  }
  return [...keys.matchAll(/(["'`])(\^?\/[^"'`\n]{0,200})\1\s{0,9}:/g)].map((match) => match[2] ?? "");
}

/** Without what another one covers, in the same order. @param {string[]} prefixes */
const widest = (prefixes) => prefixes.filter((path, i) => !prefixes.some((other, j) => i !== j && covers(other, path) && (j < i || !covers(path, other))));

/** The folder in which the files of a site are; "" = the root. It can come from a deploy.json that nobody checked. @param {Detection} found */
const servedRoot = ({ manifest: { root } }) => (typeof root === "string" && root !== "." ? root : "");

/**
 * The parts of the domain a backend answers, as far as its own files and those of the frontends say so.
 * @param {Looked} app
 * @param {string[]} passed what the frontends pass on
 * @param {string} configs of the frontends
 */
function partsOf({ input, found }, passed, configs) {
  const { tree, files } = input;
  const laravel = found.framework === "laravel";
  const parts = passed.length > 0 && !laravel ? [...passed] : ["/api", ...passed];
  if (laravel) {
    const composer = contentOf(files, "composer.json") ?? "";
    const require = strings(own(parseObject(composer), "require"));
    const publicDisk = ENV_EXAMPLES.some((name) => codeLines(contentOf(files, name) ?? "").some((line) => /^\s{0,9}FILESYSTEM_DISK\s{0,9}=\s{0,9}["']?public\b/.test(line)));
    if (publicDisk || composer.includes("storage:link") || /["'`]\/storage\b/.test(configs)) parts.push("/storage");
    if ("laravel/sanctum" in require) parts.push("/sanctum");
    if (["laravel/reverb", "pusher/pusher-php-server", "ably/ably-php"].some((name) => name in require)) parts.push("/broadcasting");
  }
  const uploads = `${join(found.language === "php" ? servedRoot(found) : "public", "uploads")}/`;
  if (tree.some((file) => typeof file?.path === "string" && file.path.startsWith(uploads))) parts.push("/uploads");
  return parts;
}

/** Folders whose files are pages, per framework: a name in them is an address. */
const PAGE_DIRS = {
  next: ["app", "src/app", "pages", "src/pages", "public"],
  nuxt: ["pages", "app/pages", "server", "public"],
  astro: ["src/pages", "public"],
  svelte: ["src/routes", "static", "public"],
};

/**
 * What a frontend has at an address that a backend is going to answer.
 * @param {Looked} app
 * @param {string[]} paths
 * @returns {{ path: string, page: string }[]}
 */
function hiddenPages({ input, found }, paths) {
  const { framework } = found;
  const dirs = framework === null ? [servedRoot(found)] : (PAGE_DIRS[/** @type {keyof typeof PAGE_DIRS} */ (framework)] ?? ["public"]);
  const pages = paths.flatMap((path) => dirs.map((dir) => ({ path, page: join(dir, path.slice(1)) })));
  return pages.filter(({ page }) => input.tree.some((file) => typeof file?.path === "string" && file.path.startsWith(page) && /^[./]/.test(file.path.slice(page.length))));
}

/** The likeliest to answer /api first. @param {FoundApp} app */
const apiRank = ({ directory }) => (/^(?:api|backend|server)$/i.test(baseOf(directory)) ? 0 : 1);

/**
 * Suggests which backend answers which part of the domain, when there is a frontend for the rest of it. Every address goes
 * to one backend only: the frontends do not say which one they mean.
 * @param {{ app: FoundApp, looked: Looked }[]} apps
 */
function divideDomain(apps) {
  const frontends = apps.filter(({ app }) => app.role === "frontend");
  const backends = apps.filter(({ app }) => app.role === "backend").sort((a, b) => apiRank(a.app) - apiRank(b.app));
  if (frontends.length === 0) return;
  const configs = frontends.map(({ looked }) => ({ next: configText(looked.input, "next"), vite: configText(looked.input, "vite") }));
  const passed = configs.flatMap(({ next, vite }) => [...rewritten(next), ...proxied(vite)]).flatMap((pattern) => prefixOf(pattern) ?? []);
  const text = configs.map(({ next, vite }) => `${next}\n${vite}`).join("\n");
  /** @type {string[]} */
  const taken = [];
  for (const { app, looked } of backends) {
    const free = partsOf(looked, passed, text).filter((path) => !taken.some((other) => covers(other, path) || covers(path, other)));
    app.paths = widest(free).slice(0, MAX_PATHS);
    taken.push(...app.paths);
    for (const frontend of frontends) {
      for (const { path, page } of hiddenPages(frontend.looked, app.paths)) {
        frontend.app.warnings.push(warn("path-hides-page", `Isi ${page} tidak akan terbuka lagi jika alamat ${path} dilayani oleh ${app.directory === "" ? "aplikasi di folder utama" : `aplikasi di folder ${app.directory}`}. Ganti awalan alamat itu, atau pindahkan isinya.`));
      }
    }
  }
}

/**
 * Next.js puts its standalone server below the folder it takes for the root of the repository: the one with a lock file.
 * @param {Looked} app
 * @param {boolean} isMember
 * @param {boolean} isLocked there is a lock file in the root
 */
function tracingNotes({ folder, input, found }, isMember, isLocked) {
  if (found.framework !== "next" || !found.manifest.package?.some((/** @type {string} */ path) => path.endsWith(".next/standalone"))) return [];
  const lines = configText(input, "next").split("\n").filter((line) => line.includes("outputFileTracingRoot"));
  if (isMember ? lines.some((line) => line.includes("..")) : lines.length > 0 || !isLocked) return [];
  const where = isMember ? "folder utama repositori" : `folder ${folder} itu sendiri`;
  return [warn("next-tracing-root", `Isi outputFileTracingRoot di konfigurasi Next.js dengan ${where}. Tanpa itu letak server.js hasil build dapat berbeda dari perintah start.`)];
}

/**
 * The apps in a repository: a proposal for each folder, and for the root when it is an app too. Empty when the root is an
 * app and nothing else runs or is served, or when there is no folder to look into.
 * @param {{ root: RepoInput, folders: { folder: string, input: RepoInput }[], repo?: string, whole?: Detection }} input
 *   repo: its name; whole: what detect() says about the root, when that is known already
 * @returns {FoundApp[]}
 */
export function foundApps({ root, folders, repo = "", whole = detect(root) }) {
  if (folders.length === 0) return [];
  const main = readRepo(root);
  const isIn = membership(main);
  // Shiplite only reads these in the root.
  const unread = ["deploy.json", ".github/workflows/deploy.yml"];
  const first = folders.map(({ folder, input }) => {
    const inside = { ...input, tree: input.tree.filter((file) => !unread.includes(file?.path)) };
    const pkg = parseObject(contentOf(input.files, "package.json"));
    const isMember = pkg !== null && isIn?.(folder) === true && !inside.tree.some((file) => LOCK_FILES.includes(file?.path));
    return { folder, input: inside, pkg, isMember, found: detect(isMember ? memberInput(main, { folder, input: inside }, { shared: [], builds: [] }) : inside) };
  });
  const needed = strings(...first.map(({ pkg }) => asked(pkg)));
  const all = first.map((one) => {
    const name = own(one.pkg, "name");
    return { ...one, runs: doesRun(one.found, one.pkg, typeof name === "string" && name in needed) };
  });
  const isApp = isRootApp(main, whole, folders.map(({ folder }) => folder), isIn !== null);
  // An app that deploy.json already builds in its folder is the one of the root.
  const built = own(whole.existing.deployJson, "directory");
  const others = all.filter(({ folder }) => typeof built !== "string" || folder !== built.replace(/\/$/, ""));
  if (others.length === 0 || (isApp && !others.some(({ runs }) => runs))) return [];

  const members = isIn === null ? [] : matching(main.paths, (path) => path.endsWith("/package.json") && !SIDE_DIR_RE.test(path) && isIn(dirOf(path))).map(dirOf);
  const isLocked = LOCK_FILES.some((name) => main.files.has(name));
  /** @type {Set<string>} */
  const names = new Set();
  const given = own(whole.existing.deployJson, "name");
  /** @type {{ app: FoundApp, looked: Looked }[]} */
  const apps = [];
  if (isApp) {
    const name = typeof given === "string" && NAME_RE.test(given) ? given : suggestName(repo, "", names);
    names.add(name);
    // The folders of the other apps are not part of this one.
    const apart = new Set(others.filter(({ runs }) => runs).map(({ folder }) => folder));
    const kept = whole.manifest.package?.filter?.((/** @type {string} */ path) => !apart.has(path)) ?? [];
    const manifest = whole.existing.deployJson === null && kept.length > 0 ? { ...whole.manifest, package: kept } : whole.manifest;
    const looked = { folder: "", input: root, pkg: main.pkg, found: whole, runs: true };
    apps.push({ looked, app: { ...whole, manifest, directory: "", name, role: isFrontend(whole) ? "frontend" : "backend", paths: [], watch: [] } });
  }
  for (const one of others) {
    const { folder, isMember, runs } = one;
    const shared = isMember ? sharedFolders(members, one, all) : [];
    const builds = isMember ? usedBy(one, all).filter((other) => strings(own(other.pkg, "scripts")).build).map((other) => other.folder) : [];
    const known = isMember ? one.found : { ...one.found, manifest: { directory: folder, ...one.found.manifest } };
    const found = shared.length === 0 && builds.length === 0 ? known : detect(memberInput(main, one, { shared, builds }));
    const isBuilt = isMember && (found.manifest.directory === undefined || found.manifest.node !== undefined);
    apps.push({
      looked: one,
      app: {
        ...found,
        warnings: [...found.warnings, ...tracingNotes({ ...one, found }, isMember, isLocked)],
        directory: folder,
        name: suggestName(repo, folder, names),
        role: !runs ? "library" : isFrontend(found) ? "frontend" : "backend",
        paths: [],
        watch: isBuilt ? [...shared, ...["package.json", ...LOCK_FILES, "pnpm-workspace.yaml", "turbo.json"].filter((name) => main.files.has(name))] : [],
      },
    });
  }
  divideDomain(apps);
  return apps.map(({ app }) => app);
}

/**
 * The folder of a static frontend that the app in the root may serve itself, such as the output of Vite by FastAPI. Only
 * its owner knows whether it does. null = there is no such folder, or more than one.
 * @param {FoundApp[]} apps
 */
export function servedFolder(apps) {
  const [root] = apps;
  if (root?.directory !== "" || root.role !== "backend") return null;
  const sites = apps.filter(({ role, language }) => role === "frontend" && language === "static");
  return sites.length === 1 ? (sites[0]?.directory ?? null) : null;
}
