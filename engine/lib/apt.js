// @ts-check
// apt and dpkg, with the guards every installation needs (lib/php-packages.js, lib/db-service.js): wait for the lock,
// finish an interrupted dpkg, never restart the agent in the middle of its job, and errors a person can read.
import fs from "node:fs";
import path from "node:path";
import { RuntimeError } from "./errors.js";

/** @typedef {import("./system.js").System} System */
/** @typedef {{ sys: System }} AptContext */

const LOCK_WAIT_MS = 600_000;
const LOCK_RETRY_MS = 10_000;

/** NEEDRESTART_SUSPEND: needrestart would restart services after apt-get, also the agent in the middle of its own job. */
const APT_ENV = ["LC_ALL=C", "DEBIAN_FRONTEND=noninteractive", "NEEDRESTART_SUSPEND=1"];
/** Files in /etc that somebody changed stay as they are; without --force-conf* dpkg would ask, and fail. */
const aptOptions = (/** @type {number} */ waitMs) => [
  "-y", "-q", "-o", `DPkg::Lock::Timeout=${waitMs / 1000}`,
  "-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold",
];

/**
 * The packages on this server; config-files (only settings are left) does not count.
 * @param {AptContext} ctx
 * @param {string} names with * for any
 * @returns {Map<string, { status: string, version: string }> | null} null = dpkg gives no answer
 */
export function onServer(ctx, names) {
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

// ---- apt-get -----------------------------------------------------------------------------------

/**
 * Why apt-get failed: its first error line, and what that line does not tell: what to do, or the reason dpkg gave.
 * @param {string} output
 */
export function aptProblem(output) {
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
 * @param {number} [waitMs] for the lock of dpkg
 * @returns {{ ok: boolean, output: string }}
 */
export function tryApt(sys, args, waitMs = LOCK_WAIT_MS) {
  const attempt = () => {
    const { status, stdout, stderr } = sys.run("env", [...APT_ENV, "apt-get", ...aptOptions(waitMs), ...args]);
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
 * @param {AptContext} ctx
 * @param {string[]} args
 * @param {number} [waitMs]
 * @returns {Promise<string>} output
 */
export async function aptGet({ sys }, args, waitMs = LOCK_WAIT_MS) {
  const until = sys.now().getTime() + waitMs;
  for (;;) {
    const { ok, output } = tryApt(sys, args, waitMs);
    if (ok) return output;
    if (!output.includes("Could not get lock") || sys.now().getTime() >= until) throw new RuntimeError(aptProblem(output));
    await sys.sleep(LOCK_RETRY_MS);
  }
}

/**
 * What apt-get would do ("Inst php8.4-cli …", "Remv php8.4-cli …"), without doing it.
 * @param {AptContext} ctx
 * @param {"Inst" | "Remv"} action
 * @param {string[]} args
 * @returns {string[]} names of packages
 */
export function simulate({ sys }, action, args) {
  const { status, stdout, stderr } = sys.run("apt-get", ["-s", ...args]);
  if (status !== 0) throw new RuntimeError(aptProblem(`${stdout}\n${stderr}`));
  return stdout.split("\n").flatMap((line) => (line.startsWith(`${action} `) ? [line.split(" ")[1] ?? ""] : []));
}

// ---- Package sources ---------------------------------------------------------------------------

/** A file in /etc that every user may read, whatever the umask. @param {string} file @param {string | Buffer} content */
export function writeSettings(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.chmodSync(tmp, 0o644);
  fs.renameSync(tmp, file);
}

/**
 * The package sources in one file of /etc/apt that are switched on.
 * @param {string} file
 * @returns {{ uri: string, suites: string[] }[]}
 */
export function sourcesIn(file) {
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

/**
 * All files with package sources.
 * @param {string} aptDir /etc/apt
 * @returns {string[]}
 */
export function sourceFiles(aptDir) {
  const dir = path.join(aptDir, "sources.list.d");
  const names = (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []).filter((name) => /\.(list|sources)$/.test(name));
  return [path.join(aptDir, "sources.list"), ...names.map((name) => path.join(dir, name))].filter((file) => fs.existsSync(file));
}
