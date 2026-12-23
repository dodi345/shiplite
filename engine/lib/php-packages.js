// @ts-check
// PHP from packages.sury.org: installing, updating, and removing one version. Python also comes from apt, but PHP needs
// more: a repository that may only provide PHP, and the default service of the package switched off.
import fs from "node:fs";
import path from "node:path";
import { RuntimeError } from "./errors.js";
import { lockHolder } from "./lock.js";
import { phpPackages } from "./php.js";
import { appPaths, listAppNames } from "./registry.js";
import { PHP_REPOSITORY } from "./runtime-sources.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./system.js").System} System */
/** @typedef {{ paths: PlatformPaths, sys: System }} PhpContext */

/** The public key of the repository, as text; where it is from: runtime-sources.js. */
const KEY_FILE = new URL("./php-repository.asc", import.meta.url);
/** Shiplite runs on this Ubuntu only (setup/lib/choices.sh). */
const UBUNTU = "noble";
const LOCK_WAIT_MS = 600_000;
const LOCK_RETRY_MS = 10_000;

/** NEEDRESTART_SUSPEND: needrestart would restart services after apt-get, also the agent in the middle of its own job. */
const APT_ENV = ["LC_ALL=C", "DEBIAN_FRONTEND=noninteractive", "NEEDRESTART_SUSPEND=1"];
/** Files in /etc that somebody changed stay as they are; without --force-conf* dpkg would ask, and fail. */
const APT_OPTIONS = [
  "-y", "-q", "-o", `DPkg::Lock::Timeout=${LOCK_WAIT_MS / 1000}`,
  "-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold",
];

/**
 * The repository is for PHP only: from Ubuntu's own packages it replaces nothing but the library PCRE2, which PHP needs
 * newer. All its packages, because libpcre2-dev needs exactly the version of libpcre2-8-0: with only that one replaced,
 * PHP cannot be installed on a server that has libpcre2-dev. What is not installed is not added.
 */
const PIN = `Package: *
Pin: origin packages.sury.org
Pin-Priority: 100

Package: php-common php8.* libpcre2-*
Pin: origin packages.sury.org
Pin-Priority: 600
`;

const sourceFile = (/** @type {PlatformPaths} */ paths) => path.join(paths.aptDir, "sources.list.d", "shiplite-php.sources");
const pinFile = (/** @type {PlatformPaths} */ paths) => path.join(paths.aptDir, "preferences.d", "shiplite-php");
/** The PHP-FPM that comes with the package, for one user that all sites share. */
const defaultService = (/** @type {string} */ version) => `php${version}-fpm.service`;

/** @param {unknown} error */
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/** @param {string} file @param {string | Buffer} content */
function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.chmodSync(tmp, 0o644);
  fs.renameSync(tmp, file);
}

// ---- What is there -----------------------------------------------------------------------------

/**
 * How packages.sury.org numbers its packages: all 2,532 in its list for this Ubuntu (2026-12-24), and none of Ubuntu's
 * own. apt cannot tell: it knows where a version is from only as long as the repository still offers it.
 */
const SURY_VERSION = /\+debsuryorg\d|\+0~\d{8}\.\d+\+ubuntu[\d.]+~1\.gbp/;

/**
 * The packages on this server; config-files (only settings are left) does not count.
 * @param {PhpContext} ctx
 * @param {string} names with * for any
 * @returns {Map<string, { status: string, version: string }> | null} null = dpkg gives no answer
 */
function onServer(ctx, names) {
  const { status, stdout } = ctx.sys.run("dpkg-query", ["-W", "-f=${Package} ${db:Status-Status} ${Version}\\n", names]);
  if (status > 1) return null; // 1 = there are none
  /** @type {Map<string, { status: string, version: string }>} */
  const known = new Map();
  for (const line of stdout.split("\n")) {
    const [name = "", state = "", version = ""] = line.split(" ");
    if (name !== "" && state !== "not-installed" && state !== "config-files") known.set(name, { status: state, version });
  }
  return known;
}

const phpOnServer = (/** @type {PhpContext} */ ctx) => onServer(ctx, "php8.*");

/** @param {Map<string, unknown>} known @param {string} version */
const namesOf = (known, version) => [...known.keys()].filter((name) => name.startsWith(`php${version}-`));

/**
 * The full version, such as "8.4.29"; null when not every package is completely installed.
 * @param {PhpContext} ctx
 * @param {string} version
 * @returns {string | null}
 */
export function installedPhp(ctx, version) {
  const known = phpOnServer(ctx);
  if (known === null || !phpPackages(version).every((name) => known.get(name)?.status === "installed")) return null;
  const full = known.get(`php${version}-fpm`)?.version ?? "";
  return /^(?:\d+:)?(\d+\.\d+\.\d+)/.exec(full)?.[1] ?? full;
}

/**
 * The full version apt would install now, from its last lists (no network).
 * @param {PhpContext} ctx
 * @param {string} version
 * @returns {string | null}
 */
export function candidatePhp(ctx, version) {
  const { stdout } = ctx.sys.run("apt-cache", ["policy", `php${version}-fpm`]);
  // The third line is "  Candidate: 8.4.29-1+…", in the language of the server.
  return /^.*\n.*\n[^:\n]*: *(?:\d+:)?(\d+\.\d+\.\d+)/.exec(stdout)?.[1] ?? null;
}

/**
 * The packages of a version that are not from packages.sury.org. A pin of the owner can prefer another repository, and
 * Ubuntu itself has a PHP 8.3.
 * @param {PhpContext} ctx
 * @param {string} version
 * @param {"installed" | "candidate"} which what is installed, or what apt would install; a package that has none is skipped
 * @returns {string[]}
 */
function fromElsewhere({ sys }, version, which) {
  const { stdout } = sys.run("apt-cache", ["policy", ...phpPackages(version)]);
  /** Per package, its answer without the first line, which is its name. @type {Map<string, string[]>} */
  const answers = new Map(stdout.split(/^(?=\S)/m).map((text) => [text.slice(0, text.indexOf(":")), text.split("\n").slice(1)]));
  return phpPackages(version).filter((name) => {
    const [, second = "", , ...table] = answers.get(name) ?? [];
    const candidate = second.slice(second.indexOf(":") + 1).trim();
    // " *** 8.4.29-1 600" is the installed version, "     8.4.28-1 600" another one; each is followed by its repositories.
    const versionIn = (/** @type {string} */ line) => /^ (?:\*{3}| {3}) (\S+)/.exec(line)?.[1];
    const start = table.findIndex((line) => (which === "installed" ? line.startsWith(" *** ") : versionIn(line) === candidate));
    if (start === -1) return false;
    const next = table.findIndex((line, index) => index > start && versionIn(line) !== undefined);
    const repositories = table.slice(start + 1, next === -1 ? undefined : next);
    return !repositories.some((line) => /^ +-?\d+ https?:\/\/packages\.sury\.org\/php\/? /.test(line));
  });
}

/** @param {PhpContext} ctx @param {string} version @param {"installed" | "candidate"} which */
function requireSury(ctx, version, which) {
  const names = fromElsewhere(ctx, version, which);
  if (names.length === 0) return;
  const settings = ["preferences.d", "preferences"].map((name) => path.join(ctx.paths.aptDir, name)).join(" dan ");
  throw new RuntimeError(`apt tidak mengambil paket ini dari packages.sury.org: ${names.join(", ")}. Periksa pengaturan di ${settings}`);
}

// ---- apt ---------------------------------------------------------------------------------------

/**
 * Why apt-get failed: its first error line, and what that line does not tell: what to do, or the reason dpkg gave.
 * @param {string} output
 */
function aptProblem(output) {
  const first = output.split("\n").find((line) => line.startsWith("E:"))?.trim() ?? (output.trim().slice(-300) || "apt-get gagal");
  if (first.includes("Could not get lock")) return `${first} (apt sedang dipakai program lain; coba lagi beberapa menit lagi)`;
  // "dpkg: error processing package php8.4-fpm (--configure):", with the reason in the next line.
  const dpkg = /^dpkg: error.*(?:(?<=:)\n .*)?/m.exec(output.replaceAll("\r", ""))?.[0].replace(/\n +/, " ");
  if (dpkg !== undefined) return `${first} (${dpkg})`;
  const removed = /will be REMOVED:\n((?: +.*\n)+)/.exec(output)?.[1]?.trim().split(/\s+/).join(" ");
  return first.includes("remove is disabled") && removed ? `${first} (paket yang harus dihapus: ${removed})` : first;
}

/**
 * One apt-get. An installation that was cut off before (server switched off, time limit) blocks all others, so it is
 * finished first.
 * @param {System} sys
 * @param {string[]} args
 * @returns {{ ok: boolean, output: string }}
 */
function tryApt(sys, args) {
  const attempt = () => {
    const { status, stdout, stderr } = sys.run("env", [...APT_ENV, "apt-get", ...APT_OPTIONS, ...args]);
    return { ok: status === 0, output: `${stdout}\n${stderr}` };
  };
  const result = attempt();
  if (result.ok || !result.output.includes("dpkg was interrupted")) return result;
  sys.run("env", [...APT_ENV, "dpkg", "--force-confdef", "--force-confold", "--configure", "-a"]);
  return attempt();
}

/**
 * apt-get that waits while another program uses apt. DPkg::Lock::Timeout covers only the lock of dpkg, not the one of the
 * package lists.
 * @param {PhpContext} ctx
 * @param {string[]} args
 * @returns {Promise<string>} output
 */
async function aptGet({ sys }, args) {
  const until = sys.now().getTime() + LOCK_WAIT_MS;
  for (;;) {
    const { ok, output } = tryApt(sys, args);
    if (ok) return output;
    if (!output.includes("Could not get lock") || sys.now().getTime() >= until) throw new RuntimeError(aptProblem(output));
    await sys.sleep(LOCK_RETRY_MS);
  }
}

/**
 * What apt-get would do ("Inst php8.4-cli …", "Remv php8.4-cli …"), without doing it.
 * @param {PhpContext} ctx
 * @param {"Inst" | "Remv"} action
 * @param {string[]} args
 * @returns {string[]} names of packages
 */
function simulate({ sys }, action, args) {
  const { status, stdout, stderr } = sys.run("apt-get", ["-s", ...args]);
  if (status !== 0) throw new RuntimeError(aptProblem(`${stdout}\n${stderr}`));
  return stdout.split("\n").flatMap((line) => (line.startsWith(`${action} `) ? [line.split(" ")[1] ?? ""] : []));
}

/** @param {PhpContext} ctx */
async function refreshLists(ctx) {
  const output = await aptGet(ctx, ["update"]);
  // For a repository that does not answer, apt-get only gives a warning and goes on: with old lists, or with the PHP 8.3
  // of Ubuntu itself.
  const failed = output.split("\n").find((line) => /^[WE]: Failed to fetch \S*packages\.sury\.org/.test(line));
  if (failed !== undefined) throw new RuntimeError(`daftar paket packages.sury.org tidak dapat diambil (${failed.trim()})`);
}

// ---- The repository ----------------------------------------------------------------------------

/**
 * The package sources in one file of /etc/apt that are switched on.
 * @param {string} file
 * @returns {{ uri: string, suites: string[] }[]}
 */
function sourcesIn(file) {
  const text = fs.readFileSync(file, "utf8");
  if (file.endsWith(".list")) {
    return text.split("\n").flatMap((line) => {
      const [, uri, suite] = /^\s*deb\s+(?:\[[^\]]*\]\s*)?(\S+)\s+(\S+)/.exec(line) ?? [];
      return uri === undefined || suite === undefined ? [] : [{ uri, suites: [suite] }];
    });
  }
  const lines = text.split("\n").filter((line) => !line.startsWith("#"));
  return lines.join("\n").split(/\n\s*\n/).flatMap((entry) => {
    /** A value may go on in the next lines, which start with a space. @param {string} name */
    const words = (name) => new RegExp(`^${name}:(.*(?:\\n[ \\t].*)*)`, "im").exec(entry)?.[1]?.trim().split(/\s+/) ?? [];
    if (/^(no|false|off|0)$/i.test(words("Enabled")[0] ?? "") || !words("Types").includes("deb")) return [];
    return words("URIs").map((uri) => ({ uri, suites: words("Suites") }));
  });
}

/** The files with package sources that are not from Shiplite. @param {PlatformPaths} paths @returns {string[]} */
function foreignSources(paths) {
  const dir = path.join(paths.aptDir, "sources.list.d");
  const names = (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []).filter((name) => /\.(list|sources)$/.test(name));
  const files = [path.join(paths.aptDir, "sources.list"), ...names.map((name) => path.join(dir, name))];
  return files.filter((file) => file !== sourceFile(paths) && fs.existsSync(file));
}

/**
 * PHP repositories that somebody else added. same: a file with the repository of Shiplite. Two files with one repository
 * and different keys make every apt-get on the server fail ("Conflicting values set for option Signed-By").
 * @param {PlatformPaths} paths
 * @returns {{ same: string | null, other: string | null }}
 */
function foreignRepositories(paths) {
  /** @type {{ same: string | null, other: string | null }} */
  const found = { same: null, other: null };
  for (const file of foreignSources(paths)) {
    for (const { uri, suites } of sourcesIn(file)) {
      if (/^https?:\/\/packages\.sury\.org\/php\/?$/.test(uri) && suites.includes(UBUNTU)) found.same ??= file;
      else if (/\/ondrej\/php|sury\.org\/php/.test(uri)) found.other ??= file;
    }
  }
  return found;
}

/**
 * The key, the source, and the pin. The repository can be there already, from the owner: then their source and key are
 * used, but the pin is still needed. A common one of theirs is "Package: *" with priority 100, and with that Ubuntu's own
 * PHP 8.3 comes first, and any other version cannot be installed.
 * @param {PhpContext} ctx
 */
function addRepository({ paths, sys }) {
  const { same, other } = foreignRepositories(paths);
  if (same !== null) {
    sys.log(`! ${same} sudah berisi repositori packages.sury.org, jadi berkas itu yang dipakai.`);
    removeSource(paths);
  } else {
    if (other !== null) sys.log(`! ${other} berisi repositori PHP lain. PHP untuk aplikasi diambil dari packages.sury.org.`);
    writeFile(paths.phpKeyring, fs.readFileSync(KEY_FILE));
    writeFile(
      sourceFile(paths),
      `Types: deb\nURIs: ${PHP_REPOSITORY}\nSuites: ${UBUNTU}\nComponents: main\nArchitectures: amd64\nSigned-By: ${paths.phpKeyring}\n`,
    );
  }
  writeFile(pinFile(paths), PIN);
}

/**
 * The key stays while a source of the owner names it: without it, apt refuses that source.
 * @param {PlatformPaths} paths
 */
function removeSource(paths) {
  fs.rmSync(sourceFile(paths), { force: true });
  const needed = foreignSources(paths).some((file) => fs.readFileSync(file, "utf8").includes(paths.phpKeyring));
  if (!needed) fs.rmSync(paths.phpKeyring, { force: true });
}

/** @param {PlatformPaths} paths */
function removeRepository(paths) {
  removeSource(paths);
  fs.rmSync(pinFile(paths), { force: true });
}

/** @param {PlatformPaths} paths */
const hasRepository = (paths) => [sourceFile(paths), pinFile(paths)].some((file) => fs.existsSync(file));

/**
 * Take away what nothing on the server needs any more: the mask of this version, and the repository. That stays after the
 * last PHP while a package from it does: Ubuntu never offers a newer libpcre2-8-0 than the one that came with PHP, so
 * without the repository that library would get no security updates.
 * @param {PhpContext} ctx
 * @param {string} version
 */
function dropUnused(ctx, version) {
  const known = phpOnServer(ctx);
  if (known === null) return;
  if (!known.has(`php${version}-fpm`)) ctx.sys.run("systemctl", ["unmask", defaultService(version)]);
  if (known.size > 0 || !hasRepository(ctx.paths)) return;
  const all = onServer(ctx, "*");
  if (all === null) return;
  const left = [...all].flatMap(([name, pkg]) => (SURY_VERSION.test(pkg.version) ? [name] : [])).sort();
  if (left.length === 0) removeRepository(ctx.paths);
  else ctx.sys.log(`Sumber paket packages.sury.org tidak dihapus, karena paket dari sana masih terpasang (${left.join(", ")}) dan pembaruan keamanannya hanya datang dari sumber itu.`);
}

// ---- One version -------------------------------------------------------------------------------

/**
 * Masked before the package comes, so it never starts. A service that is there already may serve a site of the owner.
 * @param {PhpContext} ctx
 * @param {string} version
 */
function maskDefaultService(ctx, version) {
  const { paths, sys } = ctx;
  const unit = defaultService(version);
  const link = path.join(paths.systemdDir, unit);
  const masked = fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && fs.readlinkSync(link) === "/dev/null";
  if (!masked && phpOnServer(ctx)?.has(`php${version}-fpm`)) {
    sys.log(`! ${unit} sudah ada di server ini sebelum Shiplite memasang PHP ${version}, jadi layanan itu dibiarkan.`);
    return;
  }
  const { status, stderr } = sys.run("systemctl", ["mask", unit]);
  if (status !== 0) throw new RuntimeError(`${unit} gagal dimatikan: ${stderr.trim()}`);
}

/**
 * Install all packages of a version, or the ones that are missing.
 * @param {PhpContext} ctx
 * @param {string} version
 * @returns {Promise<string>} full version, such as "8.4.29"
 */
export async function installPhp(ctx, version) {
  const { sys } = ctx;
  sys.log(`Memasang PHP ${version} dari packages.sury.org`);
  const hadRepository = hasRepository(ctx.paths);
  let reachable = false;
  try {
    addRepository(ctx);
    maskDefaultService(ctx, version);
    await refreshLists(ctx);
    reachable = true;
    requireSury(ctx, version, "candidate");
    // It restarts the apps when an automatic update replaces their PHP.
    const needrestart = sys.run("dpkg-query", ["-W", "-f=${db:Status-Status}", "needrestart"]);
    const missing = needrestart.stdout.trim() === "installed" ? [] : ["needrestart"];
    await aptGet(ctx, ["install", "--no-install-recommends", "--no-remove", ...phpPackages(version), ...missing]);
    const full = installedPhp(ctx, version);
    if (full === null) throw new RuntimeError("paketnya belum lengkap sesudah apt-get install");
    requireSury(ctx, version, "installed");
    return full;
  } catch (error) {
    // A repository that apt refuses would make every other update on the server fail as well.
    if (!reachable && !hadRepository) removeRepository(ctx.paths);
    dropUnused(ctx, version);
    throw new RuntimeError(`PHP ${version} gagal dipasang: ${messageOf(error)}`);
  }
}

/**
 * Ask the repository whether it has newer packages of an installed version. Nothing is installed.
 * @param {PhpContext} ctx
 * @param {string} version
 * @returns {Promise<boolean>}
 */
export async function newerPhp(ctx, version) {
  try {
    addRepository(ctx);
    await refreshLists(ctx);
    return simulate(ctx, "Inst", upgradeArgs(ctx, version)).length > 0;
  } catch (error) {
    throw new RuntimeError(`PHP ${version} gagal diperbarui: ${messageOf(error)}`);
  }
}

/** @param {PhpContext} ctx @param {string} version */
const upgradeArgs = (ctx, version) => [
  "install", "--only-upgrade", "--no-install-recommends", "--no-remove", ...namesOf(phpOnServer(ctx) ?? new Map(), version),
];

/**
 * Install the packages newerPhp found. Processes that run keep the old PHP until they are restarted.
 * @param {PhpContext} ctx
 * @param {string} version
 * @returns {Promise<string>} full version
 */
export async function upgradePhp(ctx, version) {
  try {
    await aptGet(ctx, upgradeArgs(ctx, version));
    const full = installedPhp(ctx, version);
    if (full === null) throw new RuntimeError("paketnya belum lengkap sesudah apt-get install");
    return full;
  } catch (error) {
    throw new RuntimeError(`PHP ${version} gagal diperbarui: ${messageOf(error)}`);
  }
}

/**
 * Remove the packages of one version and nothing else.
 * @param {PhpContext} ctx
 * @param {string} version
 * @returns {boolean} false = there were none
 */
export function removePhp(ctx, version) {
  const names = namesOf(phpOnServer(ctx) ?? new Map(), version);
  try {
    if (names.length > 0) {
      const args = ["remove", "--no-auto-remove", ...names];
      const others = simulate(ctx, "Remv", args).filter((name) => !names.includes(name));
      if (others.length > 0) throw new RuntimeError(`masih diperlukan paket lain (${others.join(", ")})`);
      const { ok, output } = tryApt(ctx.sys, args);
      if (!ok) throw new RuntimeError(aptProblem(output));
    }
    dropUnused(ctx, version);
  } catch (error) {
    throw new RuntimeError(`PHP ${version} gagal dihapus: ${messageOf(error)}`);
  }
  return names.length > 0;
}

// ---- FrankenPHP, before 0.6.1 ------------------------------------------------------------------

/**
 * Up to 0.6.0 PHP was a program in /opt/runtimes/php. An app moves away from it with its next deployment; when no app or
 * worker starts it any more, it is deleted. Never throws: the caller did its own work already, and holds no lock of an app.
 * @param {{ paths: PlatformPaths, sys: System }} ctx
 */
export function removeUnusedFranken({ paths, sys }) {
  const home = path.join(paths.runtimes, "php");
  if (!fs.existsSync(home)) return;
  try {
    // A deployment that fails goes back to the drop-ins it replaced, and those can name FrankenPHP. The next one deletes it.
    if (listAppNames(paths).some((name) => lockHolder(appPaths(paths, name).lock) !== null)) return;
    const units = fs.existsSync(paths.systemdDir) ? fs.readdirSync(paths.systemdDir) : [];
    const used = units
      .filter((name) => /^app(-worker)?@.+\.service\.d$/.test(name))
      .map((name) => path.join(paths.systemdDir, name, "10-deploy.conf"))
      .some((file) => fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(`${home}/`));
    if (used) return;
    fs.rmSync(home, { recursive: true, force: true });
    sys.log("FrankenPHP dihapus: tidak ada lagi aplikasi yang memakainya.");
  } catch (error) {
    // The error can name an app of any space, and the log of a deployment is read by the members of one.
    sys.run("logger", ["-t", "shiplite"], { input: `[php] FrankenPHP: ${messageOf(error)}\n` });
    sys.log("! FrankenPHP belum dapat dihapus: penyebabnya ada di jurnal server (journalctl -t shiplite).");
  }
}
