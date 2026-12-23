// @ts-check
// Fake repositories for the tests of detection.
import assert from "node:assert/strict";
import { detect, filesToRead } from "../lib/detect.js";
import { parseManifest } from "../lib/manifest.js";

/** @typedef {ReturnType<typeof detect>} Detection */

export const CATALOG = { node: ["22", "24"], php: ["8.6"], python: ["3.12", "3.13"], go: [] };

/**
 * Fake repository: a string value is the file content, a number a file of that size whose content does not matter. Only
 * files requested by filesToRead are passed on, as the engine does.
 * @param {Record<string, string | number>} repo
 * @param {typeof CATALOG} [catalog]
 * @param {Date} [now]
 */
export function run(repo, catalog = CATALOG, now = undefined) {
  const tree = Object.entries(repo).map(([path, v]) => ({ path, size: typeof v === "number" ? v : Buffer.byteLength(v) }));
  /** @type {Record<string, string>} */
  const files = {};
  for (let round = 0; round < 2; round++) {
    for (const path of filesToRead(tree, round === 0 ? undefined : files)) if (typeof repo[path] === "string") files[path] = /** @type {string} */ (repo[path]);
  }
  return detect({ tree, files, catalog, ...(now ? { now } : {}) });
}

/** @param {object} value */
export const json = (value) => JSON.stringify(value, null, 2);
/** @param {Detection} r */
export const codes = (r) => r.warnings.map((w) => w.code);
/** @param {Detection} r @param {string} code */
export const text = (r, code) => r.warnings.find((w) => w.code === code)?.text ?? "";

/**
 * Fills in name, domains and port like the panel, then runs the same check as a deployment.
 * @param {Detection} r
 * @param {string[]} [start] filled in by the user when start is needed
 */
export function parsed(r, start) {
  const service = r.manifest.type !== "static";
  const raw = JSON.parse(JSON.stringify(r.manifest).replaceAll("{port}", "4900"));
  for (const key of ["name", "domains", "port"]) assert.equal(key in raw, false, `${key} must not be in the proposal`);
  return parseManifest({ ...raw, ...(start ? { start } : {}), name: "example", domains: ["app.example.com"], ...(service ? { port: 4900 } : {}) });
}

export const NODE_SERVER = "const port = process.env.PORT || 3000;\napp.listen(port, '127.0.0.1');\n";
export const LISTEN = "listen.env";

export const PHP_CATALOG = { ...CATALOG, php: ["8.3", "8.4", "8.5", "8.6"] };
export const UP = "    ->withRouting(\n        health: '/up',\n    )\n";
/** Composer's list of PHP versions up to 8.4; longer than 100 characters. */
export const UP_TO_84 = "~5.6.0 || ~7.0.0 || ~7.1.0 || ~7.2.0 || ~7.3.0 || ~7.4.0 || ~8.0.0 || ~8.1.0 || ~8.2.0 || ~8.3.0 || ~8.4.0";

/** @param {string} name @param {string} [php] @param {Record<string, string>} [require] @param {string} [version] */
export const locked = (name, php, require = {}, version = "1.0.0") => ({ name, version, require: { ...(php ? { php } : {}), ...require } });
/** @param {object[]} packages @param {object[]} [dev] */
export const lock = (packages, dev = []) => json({ packages, "packages-dev": dev });

/**
 * A PHP repository that is not Laravel.
 * @param {object[] | string} [packages] a string is the whole composer.lock
 * @param {Record<string, string>} [require]
 */
export const phpRepo = (packages, require = {}) => ({
  "composer.json": json({ require }),
  "public/index.php": 1,
  ...(packages === undefined ? {} : { "composer.lock": typeof packages === "string" ? packages : lock(packages) }),
});

/** @param {string} framework constraint @param {object[]} [packages] @param {string} [bootstrap] */
export const laravelRepo = (framework, packages, bootstrap = UP) => ({
  "composer.json": json({ require: { php: "^8.1", "laravel/framework": framework } }),
  "bootstrap/app.php": bootstrap,
  "public/index.php": 1,
  ...(packages ? { "composer.lock": lock(packages) } : {}),
});

/** @param {Record<string, string | number>} repo @param {string} [now] */
export const php = (repo, now = "2026-12-23") => run(repo, PHP_CATALOG, new Date(`${now}T12:00:00Z`));

/** composer.json that says which PHP it needs. @param {Record<string, string>} [require] */
export const composer = (require = {}) => json({ require: { php: "^8.2", ...require } });
/** @param {Detection} r */
export const shared = (r) => r.manifest.shared;
export const DENY = "<IfModule authz_core_module>\n    Require all denied\n</IfModule>\n<IfModule !authz_core_module>\n    Deny from all\n</IfModule>\n";
export const FRONT = "RewriteEngine On\nRewriteCond %{REQUEST_FILENAME} !-f\n";
