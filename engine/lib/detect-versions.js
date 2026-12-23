// @ts-check
// Which version of a language and which JavaScript package manager a repository asks for.
import { configOf, find, folder, isObject, oneLine, own, warn } from "./detect-repo.js";

/** @typedef {import("./detect-repo.js").Repo} Repo */
/** @typedef {import("./detect-repo.js").Warning} Warning */

// ── Language versions ─────────────────────────────────────────────────────────────────────────────────────────────────────

const VERSION_NAMES = { node: "Node", python: "Python" };
const LTS = new Map([["lts/iron", "20"], ["lts/jod", "22"], ["lts/krypton", "24"]]);

/** No PHP version ever had this many patches. */
const EVERY_PATCH = 50;

/**
 * Version range (npm, Composer or PEP 440) as intervals [from, to) in major*1000+minor; the patch is ignored.
 * @param {string} text
 * @param {"node" | "php" | "python" | "package"} lang package: the version of a Composer package instead of PHP itself
 * @returns {[number, number][] | null} null = not understood; for "php" an interval can be empty: nothing satisfies it
 */
export function parseRange(text, lang) {
  // Real lock files hold long Composer lists; .nvmrc and .python-version are cut to 101 characters and rely on 100.
  const composer = lang === "php" || lang === "package";
  if (text.length > (composer ? 300 : 100)) return null;
  /** @type {[number, number][]} */
  const out = [];
  for (const part of text.split("|").filter((p) => p.trim() !== "")) {
    let lo = 0;
    let hi = Infinity;
    const bounded = composer ? composerBounds(part) : part.replace(/ - /g, " <=");
    for (const clause of bounded.replace(/([<>=~^!])\s+/g, "$1").split(/[\s,]+/).filter(Boolean)) {
      if (clause === "*" || clause === "x") continue;
      const match = /^([<>=~^!]{0,3})v?(\d{1,4})(?:\.(\d{1,3}|[x*]))?(\.[\w.*+-]{1,30})?$/.exec(clause);
      if (!match) return null;
      const [, op, majorText, minorText, patch] = match;
      const exact = minorText !== undefined && /^\d/.test(minorText);
      const v = Number(majorText) * 1000 + (exact ? Number(minorText) : 0);
      const nextMajor = (Number(majorText) + 1) * 1000;
      const next = exact ? v + 1 : nextMajor;
      if (op === "!=" || (op === "<>" && composer)) continue;
      // The server has a later patch than any bound names, except bounds that mean "every patch", such as 8.4.99.
      const late = Number(/^\.(\d+)/.exec(patch ?? "")?.[1] ?? 0) >= EVERY_PATCH;
      if (op === "<") hi = Math.min(hi, lang === "php" ? (late ? next : v) : patch && !/^\.[0x*]$/.test(patch) ? v + 1 : v);
      // In Composer "8.4" means 8.4.0: "<=8.4" leaves the versions of the server out, ">8.4" keeps them.
      else if (op === "<=") hi = Math.min(hi, lang !== "php" || late || /[x*]/.test(`${minorText}${patch}`) ? next : v);
      else if (op === ">") lo = Math.max(lo, patch || composer ? v : next);
      else {
        lo = Math.max(lo, v);
        // "~8.1" in Composer and "~=3.11" in PEP 440 allow later minors; with a patch, or in npm, they do not.
        const wide = op === "^" || op === "~=" || (op === "~" && composer);
        if (op !== ">=") hi = Math.min(hi, op === "^" || (wide && !patch) ? nextMajor : next);
      }
    }
    if (lo < hi || lang === "php") out.push([lo, hi]);
  }
  return out.length > 0 ? out : null;
}

/**
 * Composer writes ranges the pattern of parseRange does not: stability suffixes ("<8.5-dev", "<8.5.0RC1") and
 * "8.1 - 8.4", where a partial upper version includes all of its patches.
 * @param {string} part
 */
const composerBounds = (part) =>
  part
    .replace(/(\d)-?(?:dev|alpha|beta|rc|stable)(?:\.?\d{1,3})?(?=$|[\s,])/gi, "$1")
    .replace(/(\S+) - (\S+)/g, (_, from, to) => {
      const partial = /^v?(\d{1,4})(?:\.(\d{1,3}))?$/.exec(to);
      if (!partial) return `>=${from} <=${to}`;
      const [, major, minor] = partial;
      return `>=${from} <${minor === undefined ? Number(major) + 1 : `${major}.${Number(minor) + 1}`}`;
    });

/** How far a catalog version is from the ranges; 0 = inside. @param {string} version @param {[number, number][]} ranges */
export function distanceTo(version, ranges) {
  const [major = 0, minor] = version.split(".").map(Number);
  const lo = major * 1000 + (minor ?? 0);
  const hi = minor === undefined ? lo + 1000 : lo + 1;
  return Math.min(...ranges.map(([from, to]) => (hi <= from ? from - hi + 1 : lo >= to ? lo - to + 1 : 0)));
}

/**
 * The server version that satisfies the repository, or the nearest one with a warning.
 * @param {Repo} r
 * @param {"node" | "python"} lang
 * @param {{ text: string, from: string }[]} asked most decisive first
 * @returns {{ version: string, warnings: Warning[] }}
 */
export function pickVersion(r, lang, asked) {
  // Python: Ubuntu's own version first; the others: newest first.
  const versions = lang === "python" ? [...r.catalog[lang]] : [...r.catalog[lang]].reverse();
  for (const { text, from } of asked) {
    const wanted = text.trim();
    const ranges = parseRange(LTS.get(wanted.toLowerCase()) ?? wanted, lang);
    if (ranges === null) continue;
    const distance = (/** @type {string} */ version) => distanceTo(version, ranges);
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
export function nodeVersion(r) {
  const engines = own(own(r.pkg, "engines"), "node");
  return pickVersion(r, "node", [
    ...[".nvmrc", ".node-version"].map((from) => ({ text: (r.text(from) ?? "").slice(0, 101), from })),
    { text: typeof engines === "string" ? engines : "", from: "package.json" },
  ]);
}

// ── JavaScript package managers ───────────────────────────────────────────────────────────────────────────────────────

/** @typedef {{ install: string, run: string, exec: string, prune: string | null, warnings: Warning[] }} PackageManager */

/** The shared workflow sets up pnpm and Bun from their lock files; npm and Yarn are already there. @param {Repo} r @returns {PackageManager} */
export function packageManager(r) {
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
export const jsBuild = (r, pm, tool, env = "") => `${pm.install} && ${env}${r.scripts.build ? `${pm.run} build` : `${pm.exec} ${tool}`}`;

/** Output folders that the build script or the Vite config names. @param {Repo} r @returns {string[]} */
export function namedOutputs(r) {
  const flags = (r.scripts.build ?? "").slice(0, 300).matchAll(/(?:^|\s)(?:--out-?dir|--out-?file|--output|--dist-?dir|-o|-d)(?:=|\s{1,9})["']?([\w./-]{1,100})/gi);
  const vite = configOf(r, "vite");
  const names = [...[...flags].map((match) => match[1] ?? ""), (vite && find(r.lines(vite), /\boutDir\s*:\s*["'`]([^"'`]{1,100})["'`]/)) ?? ""];
  return names.map((name) => folder(name, "")).filter(Boolean);
}

/** Pruning removes node_modules entirely when every package is a dev dependency. @param {Repo} r */
export const hasRuntimeDeps = (r) => [own(r.pkg, "dependencies"), own(r.pkg, "optionalDependencies")].some((d) => isObject(d) && Object.keys(d).length > 0);
