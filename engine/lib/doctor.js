// @ts-check
// `sudo shiplite periksa`: pemeriksaan kesehatan server, hanya membaca (tidak mengubah apa pun).
// Perintah yang boleh dijalankan: sshd -T, ss -H -ltn, ufw status, systemctl is-active, df -P /,
// timedatectl show -p NTPSynchronized --value, uname -m. Panggilan jaringan ada batas waktunya dan hanya GET, kecuali
// permintaan token GitHub (POST, hanya izin baca metadata).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readBackupConfig, readBackupState, setupCommand } from "./backup.js";
import { createCloudflare, detectPublicIp } from "./cloudflare.js";
import { appDomains, readDnsModes } from "./dns-modes.js";
import { readDnsConfig } from "./dns.js";
import { githubStatus } from "./github-admin.js";
import { INSTALL, readPanelState } from "./panel.js";
import { readTunnel, tunnelInstalled } from "./tunnel.js";

/** @typedef {import("./system.js").System} System */
/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {{ status: "ok" | "warn" | "fail" | "skip", label: string, fix?: string }} Check */
/**
 * @typedef {object} DoctorContext
 * @property {PlatformPaths} paths
 * @property {System} sys
 * @property {typeof fetch} [fetch]
 * @property {() => Promise<string>} [detectIp]
 * @property {(apiToken: string) => import("./cloudflare.js").CloudflareClient} [cloudflare]
 */

const BOOTSTRAP = INSTALL.replace("sudo bash", "sudo bash -s -- bootstrap --user <nama>");
const RELEASE_URL = "https://api.github.com/repos/dodi345/shiplite/releases/latest";
const DAY_MS = 86_400_000;
const NETWORK_TIMEOUT_MS = 10_000;
const SWAP_FIX = "sudo fallocate -l 1G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile";

/** @param {unknown} error */
const reason = (error) => (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";

/**
 * @param {string} file
 * @returns {string | null}
 */
function readOrNull(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @returns {Promise<T>}
 */
async function withTimeout(promise, ms) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("waktu habis")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sertifikat yang paling lama berlaku di storage Caddy (<storage>/<issuer>/<nama>/<nama>.crt), dari issuer mana pun.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {Date | null}
 */
function latestCertExpiry(paths, name) {
  let issuers = [];
  try {
    issuers = fs.readdirSync(paths.caddyCertificates);
  } catch {
    return null;
  }
  /** @type {Date | null} */
  let best = null;
  for (const issuer of issuers) {
    const pem = readOrNull(path.join(paths.caddyCertificates, issuer, name, `${name}.crt`));
    if (pem === null) continue;
    try {
      const until = new Date(new crypto.X509Certificate(pem).validTo);
      if (!Number.isNaN(until.getTime()) && (best === null || until > best)) best = until;
    } catch {
      // sertifikat tidak terbaca: dianggap tidak ada
    }
  }
  return best;
}

/** @param {string} port @param {string} spec */
function portCovered(port, spec) {
  const p = Number(port);
  return spec.split(",").some((part) => {
    const [lo, hi] = part.replace(/\/(tcp|udp)$/, "").split(":").map(Number);
    if (lo === undefined || Number.isNaN(lo)) return false;
    return hi === undefined ? lo === p : p >= lo && p <= (hi ?? lo);
  });
}

/** @param {string} text */
const versionParts = (text) => text.trim().replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);

/** @param {string} a @param {string} b @returns {number} */
function compareVersions(a, b) {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** @param {DoctorContext} ctx @returns {Check} */
function checkOs({ paths, sys }) {
  const osRelease = readOrNull(path.join(paths.root, "etc", "os-release")) ?? "";
  const field = (/** @type {string} */ key) => new RegExp(`^${key}="?([^"\\n]*)"?$`, "m").exec(osRelease)?.[1] ?? "";
  const arch = sys.run("uname", ["-m"]).stdout.trim();
  const name = `${field("ID") || "OS tidak dikenal"} ${field("VERSION_ID")}`.trim();
  const label = `${name} ${arch}`;
  return field("ID") === "ubuntu" && field("VERSION_ID") === "24.04" && arch === "x86_64"
    ? { status: "ok", label: `Sistem: Ubuntu 24.04 x86_64` }
    : { status: "fail", label: `Sistem: ${label} (butuh Ubuntu 24.04 x86_64)` };
}

/** @param {DoctorContext} ctx @returns {Check} */
function checkRootLogin({ sys }) {
  const result = sys.run("sshd", ["-T"]);
  if (result.status !== 0) return { status: "skip", label: "Login root SSH: tidak bisa dicek" };
  const value = /^permitrootlogin\s+(\S+)/im.exec(result.stdout)?.[1]?.toLowerCase();
  return value === "no"
    ? { status: "ok", label: "Login root SSH dimatikan" }
    : { status: "warn", label: `Login root SSH masih boleh (${value ?? "tidak diketahui"})`, fix: BOOTSTRAP };
}

/**
 * Port TCP yang sedang didengarkan.
 * @param {DoctorContext["sys"]} sys
 * @returns {Set<string> | null} null = tidak bisa dicek
 */
export function listeningPorts(sys) {
  const result = sys.run("ss", ["-H", "-ltn"]);
  if (result.status !== 0) return null;
  return new Set(
    result.stdout
      .split("\n")
      .map((line) => /:(\d+)$/.exec(line.trim().split(/\s+/)[3] ?? "")?.[1])
      .filter((p) => p !== undefined),
  );
}

/** @param {DoctorContext} ctx @returns {Check} */
function checkPorts({ sys }) {
  const listening = listeningPorts(sys);
  if (listening === null) return { status: "skip", label: "Port 80 dan 443: tidak bisa dicek" };
  const missing = ["80", "443"].filter((p) => !listening.has(p));
  return missing.length === 0
    ? { status: "ok", label: "Port 80 dan 443 didengarkan" }
    : { status: "fail", label: `Port ${missing.join(" dan ")} tidak didengarkan`, fix: "sudo systemctl restart caddy" };
}

/** @param {DoctorContext} ctx @returns {Check} */
function checkFirewall({ sys }) {
  const result = sys.run("ufw", ["status"]);
  if (result.status !== 0) return { status: "skip", label: "Firewall: tidak bisa dicek" };
  if (/^Status:\s*inactive/im.test(result.stdout)) return { status: "ok", label: "Firewall (ufw) mati" };
  const allowed = (/** @type {string} */ port) =>
    result.stdout.split("\n").some((line) => {
      const m = /^(\S+)(?:\s+\(v6\))?\s+ALLOW\b/.exec(line.trim());
      return m?.[1] !== undefined && portCovered(port, m[1]);
    });
  const blocked = ["80", "443"].filter((p) => !allowed(p));
  return blocked.length === 0
    ? { status: "ok", label: "Firewall (ufw) mengizinkan port 80 dan 443" }
    : { status: "warn", label: `Firewall (ufw) belum mengizinkan port ${blocked.join(" dan ")}`, fix: "sudo ufw allow 80,443/tcp" };
}

/**
 * @param {DoctorContext} ctx
 * @param {boolean} panelInstalled
 * @returns {Check[]}
 */
function checkServices({ sys }, panelInstalled) {
  const units = ["caddy", "shiplite-agent.socket", "shiplite-admin.socket", ...(panelInstalled ? ["app@panel"] : [])];
  return units.map((unit) => {
    const state = sys.run("systemctl", ["is-active", unit]).stdout.trim() || "tidak aktif";
    if (state === "active") return { status: "ok", label: `Layanan ${unit} aktif` };
    return {
      status: "fail",
      label: `Layanan ${unit} ${state}`,
      fix: unit === "app@panel" ? "sudo shiplite panel-deploy" : `sudo systemctl restart ${unit}`,
    };
  });
}

/**
 * @param {DoctorContext} ctx
 * @param {import("./panel.js").PanelState} panel
 * @returns {Check[]}
 */
function checkCertificates({ paths, sys }, panel) {
  /** @type {{ name: string, fix: string }[]} */
  const doors = [];
  if (panel.ipOpen && panel.ip) doors.push({ name: panel.ip, fix: "pastikan port 80 terbuka dari internet, lalu: sudo systemctl reload caddy" });
  if (panel.domain) doors.push({ name: panel.domain, fix: "pastikan DNS domain mengarah ke server" });
  return doors.map(({ name, fix }) => {
    const until = latestCertExpiry(paths, name);
    if (until === null) return { status: "fail", label: `Sertifikat ${name}: belum ada`, fix };
    const days = (until.getTime() - sys.now().getTime()) / DAY_MS;
    if (days > 2) return { status: "ok", label: `Sertifikat ${name} berlaku ${Math.floor(days)} hari lagi` };
    return {
      status: "fail",
      label: days > 0 ? `Sertifikat ${name} tinggal ${days.toFixed(1)} hari` : `Sertifikat ${name} sudah kedaluwarsa`,
      fix,
    };
  });
}

/** @param {DoctorContext} ctx @param {import("./panel.js").PanelState} panel @returns {Promise<Check>} */
async function checkPublicIp(ctx, panel) {
  let detected;
  try {
    detected = await withTimeout((ctx.detectIp ?? (() => detectPublicIp(ctx.fetch)))(), NETWORK_TIMEOUT_MS);
  } catch {
    return { status: "skip", label: "IP publik: tidak bisa dicek" };
  }
  if (panel.ip === detected) return { status: "ok", label: `IP publik ${detected} sama dengan panel.json` };
  return {
    status: "fail",
    label: `IP publik ${detected} beda dengan panel.json (${panel.ip ?? "kosong"})`,
    fix: "sudo shiplite panel-deploy",
  };
}

/**
 * Pintu tertutup dan cloudflared ada = tidak ada yang perlu dilaporkan.
 * @param {DoctorContext} ctx
 * @param {import("./panel.js").PanelState} panel
 * @returns {Promise<Check | Check[]>}
 */
async function checkTunnel({ paths, fetch: fetchFn }, panel) {
  const installed = tunnelInstalled(paths);
  if (!panel.tunnel) {
    return installed ? [] : { status: "warn", label: "cloudflared belum terpasang (pintu tunnel tidak bisa dibuka)", fix: INSTALL };
  }
  const down = /** @type {const} */ ({ status: "fail", label: "Tunnel panel tidak tersambung" });
  if (!installed) return { ...down, fix: INSTALL };
  const { host, ready } = await readTunnel(fetchFn);
  return ready && host ? { status: "ok", label: `Tunnel panel jalan: https://${host}` } : { ...down, fix: "sudo systemctl restart shiplite-tunnel" };
}

/** @param {DoctorContext} ctx @returns {Check} */
function checkDisk({ sys }) {
  const result = sys.run("df", ["-P", "/"]);
  const used = Number(/(\d+)%/.exec(result.stdout.split("\n")[1] ?? "")?.[1]);
  if (result.status !== 0 || Number.isNaN(used)) return { status: "skip", label: "Disk: tidak bisa dicek" };
  const free = 100 - used;
  return free > 10
    ? { status: "ok", label: `Disk sisa ${free}%` }
    : { status: "fail", label: `Disk hampir penuh (sisa ${free}%)`, fix: "sudo du -xh / --max-depth=2 | sort -h | tail" };
}

/** @param {DoctorContext} ctx @returns {Check} */
function checkMemory({ paths }) {
  const text = readOrNull(path.join(paths.root, "proc", "meminfo"));
  const kb = (/** @type {string} */ key) => Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(text ?? "")?.[1]);
  const available = kb("MemAvailable");
  const total = kb("MemTotal");
  const swap = kb("SwapTotal") || 0;
  if (text === null || Number.isNaN(available) || Number.isNaN(total)) return { status: "skip", label: "RAM: tidak bisa dicek" };
  const mb = Math.round(available / 1024);
  // "RAM 2 GB" yang dilaporkan kernel sekitar 1,9 GB, jadi batasnya 1,8 GiB.
  const hasRoom = swap > 0 || total >= 1_800_000;
  if (available >= 100 * 1024 && hasRoom) return { status: "ok", label: `RAM tersedia ${mb} MB${swap > 0 ? ", swap ada" : ""}` };
  const problems = [];
  if (available < 100 * 1024) problems.push(`RAM tersedia tinggal ${mb} MB`);
  if (!hasRoom) problems.push("tidak ada swap");
  return { status: "warn", label: problems.join(", "), fix: SWAP_FIX };
}

/** @param {DoctorContext} ctx @returns {Check} */
function checkClock({ sys }) {
  const result = sys.run("timedatectl", ["show", "-p", "NTPSynchronized", "--value"]);
  if (result.status !== 0) return { status: "skip", label: "Jam server: tidak bisa dicek" };
  return result.stdout.trim() === "yes"
    ? { status: "ok", label: "Jam server tersinkron (NTP)" }
    : { status: "warn", label: "Jam server belum tersinkron (NTP)", fix: "sudo timedatectl set-ntp true" };
}

/** @param {DoctorContext} ctx @returns {Check} */
function checkBackup({ paths, sys }) {
  if (readBackupConfig(paths) === null) return { status: "warn", label: "Backup belum diatur", fix: setupCommand(paths) };
  const last = readBackupState(paths).lastRun;
  const fix = "sudo shiplite backup-now";
  if (last === null) return { status: "warn", label: "Backup diatur tapi belum pernah jalan", fix };
  const age = sys.now().getTime() - new Date(last.at).getTime();
  if (!last.ok) return { status: "warn", label: "Backup terakhir gagal", fix };
  if (Number.isNaN(age) || age >= 48 * 3_600_000) return { status: "warn", label: "Backup terakhir sudah lebih dari 48 jam", fix };
  return { status: "ok", label: `Backup terakhir berhasil ${Math.max(0, Math.floor(age / 3_600_000))} jam lalu` };
}

/** Ada domain aktif, dan semuanya manual: token tidak dipakai. @param {PlatformPaths} paths */
function allManual(paths) {
  const modes = readDnsModes(paths);
  const domains = appDomains(paths);
  return domains.length > 0 && domains.every((d) => modes[d] === "manual");
}

/** @param {DoctorContext} ctx @returns {Promise<Check[]>} */
async function checkDns(ctx) {
  /** @type {Check[]} */
  const broken = [];
  try {
    if (allManual(ctx.paths)) return [{ status: "skip", label: "Token DNS tidak dipakai (semua domain manual)" }];
  } catch (error) {
    broken.push({ status: "fail", label: reason(error), fix: `sudo nano ${ctx.paths.dnsModes}` });
  }
  return [...broken, await checkDnsToken(ctx)];
}

/** @param {DoctorContext} ctx @returns {Promise<Check>} */
async function checkDnsToken(ctx) {
  const fix = "sudo shiplite dns-setup";
  let config;
  try {
    config = readDnsConfig(ctx.paths);
  } catch (error) {
    return { status: "fail", label: `Token DNS: ${reason(error)}`, fix };
  }
  if (config === null) return { status: "skip", label: "Token DNS tidak diatur" };
  try {
    const zones = await withTimeout((ctx.cloudflare ?? createCloudflare)(config.apiToken).listZones(), NETWORK_TIMEOUT_MS);
    if (zones.length === 0) return { status: "fail", label: "Token DNS tidak melihat zone mana pun", fix };
    return { status: "ok", label: `Token DNS masih melihat ${zones.length} zone` };
  } catch (error) {
    return { status: "fail", label: `Token DNS ditolak atau tidak bisa dipakai: ${reason(error)}`, fix };
  }
}

/** @param {DoctorContext} ctx @returns {Promise<Check>} */
async function checkGithub(ctx) {
  const { state, app, repos, problem } = await withTimeout(githubStatus(ctx), NETWORK_TIMEOUT_MS);
  if (state === "none") return { status: "skip", label: "GitHub tidak dihubungkan" };
  if (state === "ok") return { status: "ok", label: `GitHub App ${app?.name} dapat membuka ${repos} repositori` };
  if (state === "not-installed") return { status: "warn", label: `GitHub App ${app?.name} belum dipasang`, fix: `buka ${app?.url}/installations/new` };
  // Bukan masalah server: aplikasi yang ada tetap berjalan, dan deployment memakai secret-nya sendiri.
  return { status: "warn", label: `GitHub: ${problem}`, fix: "periksa di panel: Sambungan › GitHub" };
}

/**
 * Tag rilis terbaru di GitHub (mis. "v0.2.0"). Tidak pernah melempar.
 * @param {typeof fetch} fetchFn
 * @param {number} timeoutMs
 * @returns {Promise<string | null>} null = tidak bisa dicek
 */
async function latestRelease(fetchFn, timeoutMs) {
  try {
    const res = await fetchFn(RELEASE_URL, {
      method: "GET",
      headers: { accept: "application/vnd.github+json", "user-agent": "shiplite-periksa" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return String(/** @type {any} */ (await res.json()).tag_name ?? "") || null;
  } catch {
    return null;
  }
}

/**
 * Versi terpasang dan rilis terbaru, tanpa awalan "v". version/commit null = checkout dev.
 * @param {DoctorContext} ctx
 * @returns {Promise<{ version: string | null, commit: string | null, latest: string | null }>}
 */
export async function versionInfo({ paths, fetch: fetchFn = fetch }) {
  const read = (/** @type {string} */ file) => readOrNull(file)?.trim() || null;
  const latest = await latestRelease(fetchFn, NETWORK_TIMEOUT_MS);
  return { version: read(paths.versionFile), commit: read(paths.commitFile), latest: latest?.replace(/^v/, "") ?? null };
}

/** @param {DoctorContext} ctx @returns {Promise<Check>} */
async function checkVersion({ paths, fetch: fetchFn = fetch }) {
  const installed = readOrNull(paths.versionFile)?.trim() ?? "";
  if (installed === "") return { status: "skip", label: "Versi: Shiplite dev (tidak dipasang dari rilis)" };
  const latest = await latestRelease(fetchFn, 5000);
  if (latest === null) return { status: "skip", label: `Versi ${installed}: rilis terbaru tidak bisa dicek` };
  return compareVersions(latest, installed) > 0
    ? { status: "warn", label: `Ada versi baru: ${latest.replace(/^v/, "")} (terpasang ${installed})`, fix: INSTALL }
    : { status: "ok", label: `Versi ${installed} sudah yang terbaru` };
}

/**
 * Jalankan semua cek; kegagalan satu cek tidak menghentikan yang lain.
 * @param {DoctorContext} ctx
 * @returns {Promise<Check[]>}
 */
export async function runChecks(ctx) {
  return (await runNamedChecks(ctx)).map(({ check }) => check);
}

/**
 * Seperti runChecks, dengan nama cek; satu cek yang menghasilkan beberapa baris memakai nama yang sama.
 * @param {DoctorContext} ctx
 * @returns {Promise<{ name: string, check: Check }[]>}
 */
export async function runNamedChecks(ctx) {
  /** @type {import("./panel.js").PanelState | null} */
  let panel = null;
  /** @type {{ name: string, check: Check }[]} */
  const checks = [];
  /**
   * @param {string} name
   * @param {() => Check | Check[] | Promise<Check | Check[]>} fn
   */
  const run = async (name, fn) => {
    try {
      for (const check of [await fn()].flat()) checks.push({ name, check });
    } catch (error) {
      checks.push({ name, check: { status: "skip", label: `${name}: tidak bisa dicek (${reason(error)})` } });
    }
  };

  try {
    panel = readPanelState(ctx.paths);
  } catch (error) {
    checks.push({ name: "Panel", check: { status: "fail", label: `Panel: ${reason(error)}`, fix: "sudo shiplite panel-deploy" } });
  }
  const state = panel;

  await run("Sistem", () => checkOs(ctx));
  await run("Login root SSH", () => checkRootLogin(ctx));
  await run("Port 80 dan 443", () => checkPorts(ctx));
  await run("Firewall", () => checkFirewall(ctx));
  await run("Layanan", () => checkServices(ctx, state !== null));
  if (state !== null) {
    await run("Sertifikat", () => checkCertificates(ctx, state));
    await run("Tunnel panel", () => checkTunnel(ctx, state));
    await run("IP publik", () => checkPublicIp(ctx, state));
  }
  await run("Disk", () => checkDisk(ctx));
  await run("RAM", () => checkMemory(ctx));
  await run("Jam server", () => checkClock(ctx));
  await run("Backup", () => checkBackup(ctx));
  await run("Token DNS", () => checkDns(ctx));
  await run("GitHub", () => checkGithub(ctx));
  await run("Versi", () => checkVersion(ctx));
  return checks;
}

const MARK = { ok: "✓", warn: "!", fail: "✗", skip: "–" };

/**
 * @param {Check[]} checks
 * @returns {string}
 */
export function formatChecks(checks) {
  const lines = ["Periksa server"];
  for (const check of checks) {
    lines.push(`  ${MARK[check.status]} ${check.label}`);
    if (check.fix !== undefined) lines.push(`      perbaiki: ${check.fix}`);
  }
  const count = (/** @type {Check["status"]} */ s) => checks.filter((c) => c.status === s).length;
  lines.push("", `${count("ok")} baik · ${count("warn")} perlu perhatian · ${count("fail")} masalah`);
  return lines.join("\n");
}
