// @ts-check
// The Caddy sites of the apps. An app has a site of its own (<name>.caddy) for the domains that only it answers. A domain
// of which an app answers a part (`paths` in deploy.json) has one file for all apps on it: Caddy refuses a domain in two
// files. Everything comes from the active deploy.json of the apps, so it does not matter who is deployed first.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DeployError } from "./errors.js";
import { withLock } from "./lock.js";
import { conflicts, pathsOf } from "./manifest.js";
import { appPaths, listAppNames, readActiveManifest } from "./registry.js";
import { isFrozenSite, readSharedSite, renderCaddySite, renderFrozenShared, renderFrozenSite, renderSharedSite } from "./render.js";
import { ownerOf, readSpaces } from "./spaces.js";
import { CommandError, must } from "./system.js";

/** @typedef {import("./system.js").System} System */
/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./manifest.js").Manifest} Manifest */

/** Two deployments that write the same domain: each needs a second or two. */
const LOCK_WAIT_MS = 60_000;
const SHARED_PREFIX = "_shared-";
/** The last one in this process to write sites, by lock file: apps that a freeze stops together need not wait for a file. @type {Map<string, Promise<unknown>>} */
const queues = new Map();

/** @param {string} file */
function readOrNull(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * @param {string} file
 * @param {string | null} content null = hapus
 */
export function writeOrRemove(file, content) {
  if (content === null) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

/** One space on this server? No, when nobody can say. @param {PlatformPaths} paths */
function isSingleSpace(paths) {
  try {
    return readSpaces(paths).length === 1;
  } catch (error) {
    if (error instanceof DeployError) return false;
    throw error;
  }
}

/**
 * Caddy checks the sites of all apps together, and its answer can be about those of another space. Then only the lines
 * about these sites go into the message; the rest is for the journal.
 * @param {{ paths: PlatformPaths, sys: System }} ctx
 * @param {string[]} sites files that this change is about; the first one is the app's own
 */
function validateCaddy({ paths, sys }, sites) {
  const args = ["validate", "--config", paths.caddyfile, "--adapter", "caddyfile"];
  if (isSingleSpace(paths)) {
    must(sys.run, "caddy", args);
    return;
  }
  const { status, stdout, stderr } = sys.run("caddy", args);
  if (status === 0) return;
  const answer = (stderr || stdout).trim();
  sys.run("logger", ["-t", "shiplite"], { input: `[caddy] ${path.basename(sites[0] ?? "", ".caddy")}: caddy validate (${status})\n${answer}\n` });
  const isOwn = (/** @type {string} */ line) => {
    const rest = sites.reduce((text, site) => text.replaceAll(site, ""), line);
    return rest !== line && !rest.includes(paths.caddySites);
  };
  const own = answer.split("\n").filter(isOwn);
  throw new CommandError(
    `caddy validate gagal (kode ${status})${own.length > 0 ? `:\n${own.join("\n").slice(-800)}` : "; Caddy tidak menyebut situs aplikasi ini, jadi hubungi pengelola server (journalctl -t shiplite)"}`,
  );
}

/** The file of a shared domain. The name is a hash, because a domain can be longer than a file name. @param {PlatformPaths} paths @param {string} domain */
export const sharedSiteFile = (paths, domain) =>
  path.join(paths.caddySites, `${SHARED_PREFIX}${crypto.createHash("sha256").update(domain).digest("hex").slice(0, 16)}.caddy`);

/** The shared sites there are now, by domain. @param {PlatformPaths} paths @returns {Map<string, { apps: string[], text: string }>} */
function sharedSites(paths) {
  const found = new Map();
  for (const file of fs.existsSync(paths.caddySites) ? fs.readdirSync(paths.caddySites) : []) {
    if (!file.startsWith(SHARED_PREFIX) || !file.endsWith(".caddy")) continue;
    const text = readOrNull(path.join(paths.caddySites, file)) ?? "";
    const about = readSharedSite(text);
    if (about !== null) found.set(about.domain, { apps: about.apps, text });
  }
  return found;
}

/**
 * Which files change for one app, and what they become.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {"live" | "frozen" | "removed"} mode
 * @param {string | null} keep
 * @returns {Map<string, string | null>} file → content; null = no such site
 */
function planSites(paths, name, mode, keep) {
  const own = mode === "removed" ? null : readActiveManifest(paths, name);
  const space = ownerOf(paths, name);
  /** Apps that can share a domain with this one: only those of its space. @type {Manifest[]} */
  const others = listAppNames(paths).flatMap((other) => {
    if (other === name || ownerOf(paths, other) !== space) return [];
    return readActiveManifest(paths, other) ?? [];
  });
  const apps = own === null ? others : [own, ...others];
  const present = sharedSites(paths);
  const membersOf = (/** @type {string} */ domain) => apps.filter((app) => app.domains.includes(domain)).sort((a, b) => (a.name < b.name ? -1 : 1));
  const isShared = (/** @type {string} */ domain) => membersOf(domain).some((app) => pathsOf(app).length > 0);
  const touched = new Set([...(own?.domains ?? []), ...[...present].filter(([, { apps }]) => apps.includes(name)).map(([domain]) => domain)]);

  /** @type {Map<string, string | null>} */
  const plan = new Map();
  const currentDir = (/** @type {Manifest} */ app) => appPaths(paths, app.name).current;
  /** @param {Manifest} app @param {boolean} frozen */
  const ownSite = (app, frozen) => {
    const alone = { ...app, domains: app.domains.filter((domain) => !isShared(domain)) };
    // Caddy sends www. on to the domain itself, which can be a shared one.
    return frozen ? renderFrozenSite(alone) : renderCaddySite(alone, currentDir(app));
  };
  // Another space can have taken a domain while this app was trying a version without it. Theirs stays as it is.
  const foreign = listAppNames(paths).filter((other) => other !== name && ownerOf(paths, other) !== space);
  const lost = [...touched].filter(
    (domain) => present.get(domain)?.apps.some((app) => foreign.includes(app)) || foreign.some((other) => readActiveManifest(paths, other)?.domains.includes(domain)),
  );
  if (mode === "live" && lost.length > 0) throw new DeployError(`domain ${lost[0]} sudah dipakai di server ini; hubungi pengelola server`);
  for (const domain of lost) touched.delete(domain);

  const wasFrozen = (/** @type {string} */ domain) => isFrozenSite(present.get(domain)?.text ?? "");

  plan.set(appPaths(paths, name).site, own === null ? (mode === "removed" ? null : keep) : ownSite(own, mode === "frozen"));
  for (const domain of touched) {
    const members = membersOf(domain);
    const missing = (present.get(domain)?.apps ?? []).filter((app) => app !== name && !members.some((member) => member.name === app));
    // Without its deploy.json nobody knows what it answers here: writing the site would take its part away.
    const unread = missing.filter((app) => fs.lstatSync(appPaths(paths, app).current, { throwIfNoEntry: false }) !== undefined && readActiveManifest(paths, app) === null);
    if (mode === "live" && unread.length > 0) throw new DeployError(`deploy.json aplikasi "${unread[0]}", yang memakai domain ${domain} juga, tidak terbaca; deploy ulang aplikasi itu dahulu`);
    const frozen = mode === "frozen" || (mode === "removed" && wasFrozen(domain));
    if (!isShared(domain)) plan.set(sharedSiteFile(paths, domain), null);
    else {
      const [first, ...rest] = members;
      const clash = first === undefined ? [] : members.flatMap((app, i) => conflicts(app, members.slice(i + 1)));
      if (rest.length > 0 && clash.length > 0) throw new DeployError(clash.join("; "));
      const site = frozen ? renderFrozenShared(domain, members) : renderSharedSite(domain, members.map((manifest) => ({ manifest, currentDir: currentDir(manifest) })));
      plan.set(sharedSiteFile(paths, domain), site);
    }
    // A domain that becomes shared leaves the site of the other app, and comes back to it.
    if (isShared(domain) === present.has(domain)) continue;
    for (const app of members) {
      if (app.name === name) continue;
      const file = appPaths(paths, app.name).site;
      const text = readOrNull(file);
      plan.set(file, ownSite(app, text === null ? frozen : isFrozenSite(text)));
    }
  }
  // Never the same domain in two files, also when the server stops halfway: Caddy would refuse every site from then on. So
  // a domain leaves one file before it comes to another.
  const turn = (/** @type {string} */ file) => (!path.basename(file).startsWith(SHARED_PREFIX) ? 1 : plan.get(file) === null ? 0 : 2);
  return new Map([...plan].sort(([a], [b]) => turn(a) - turn(b)));
}

/**
 * Write the site of an app, and of the domains it shares or shared, from the active deploy.json of the apps; then let
 * Caddy take it over. When Caddy does not take it, every file is put back: one that it refuses would stop every later
 * change of any site.
 * @param {{ paths: PlatformPaths, sys: System }} ctx
 * @param {string} name
 * @param {"live" | "frozen" | "removed"} mode frozen: all its domains answer with the page of a frozen space, shared ones
 *   too, because their apps are all in that space
 * @param {string | null} [keep] the site of an app whose deploy.json cannot be read (or that has none)
 * @returns {Promise<void>}
 */
export async function syncSites({ paths, sys }, name, mode, keep = null) {
  fs.mkdirSync(paths.caddySites, { recursive: true });
  const busy = () => "situs lain sedang ditulis; coba lagi nanti";
  // Beside the folder, so that it holds nothing but sites.
  const lock = `${paths.caddySites}.lock`;
  const write = () => withLock(lock, "deploy", { sys, waitMs: LOCK_WAIT_MS, busy }, async () => {
    const plan = planSites(paths, name, mode, keep);
    const before = new Map([...plan.keys()].map((file) => [file, readOrNull(file)]));
    try {
      for (const [file, text] of plan) writeOrRemove(file, text);
      validateCaddy({ paths, sys }, [...plan.keys()]);
      must(sys.run, "systemctl", ["reload", "caddy"]);
    } catch (error) {
      for (const [file, text] of [...before].reverse()) writeOrRemove(file, text);
      throw error;
    }
  });
  const mine = (queues.get(lock) ?? Promise.resolve()).then(write, write);
  queues.set(lock, mine);
  try {
    await mine;
  } finally {
    if (queues.get(lock) === mine) queues.delete(lock);
  }
}
