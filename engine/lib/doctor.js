// @ts-check
// `sudo shiplite check`: pemeriksaan kesehatan server, hanya membaca (tidak mengubah apa pun).
// Perintah yang boleh dijalankan: sshd -T, ss -H -ltn, ufw status, systemctl is-active, df -P /,
// timedatectl show -p NTPSynchronized --value, uname -m, apt-config dump, systemctl show -p Id -p ControlGroup,
// dan ss -Hltnp untuk port database yang terbuka ke luar.
// Panggilan jaringan ada batas waktunya dan hanya GET, kecuali
// permintaan token GitHub (POST, hanya izin baca metadata).
import crypto from "node:crypto";
import fs from "node:fs";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { backupPlan, readBackupConfig, readBackupState, setupCommand } from "./backup.js";
import { createCloudflare, detectPublicIp } from "./cloudflare.js";
import { readDatabases } from "./databases.js";
import { serviceUnits } from "./db-health.js";
import { listeners, serviceLabel } from "./db-service.js";
import { appDomains, modeSpaces, readDnsModes, spaceModes } from "./dns-modes.js";
import { readDnsConfig } from "./dns.js";
import { DeployError } from "./errors.js";
import { githubStatus } from "./github-admin.js";
import { lockHolder } from "./lock.js";
import { INSTALL, readPanelState } from "./panel.js";
import { unitsWithOldPhp } from "./php-running.js";
import { appPaths, listAppNames, movingFrom, servesFiles } from "./registry.js";
import { unreadableApps } from "./space-domains.js";
import { unfinishedWork } from "./space-freeze.js";
import { appsHere, appsWithoutSpace, inFrozenSpace, inSpace, leftFolders, MAIN_SPACE, ownerOf, readSpaces, removingApps, spacePaths } from "./spaces.js";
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
 * @property {typeof networkInterfaces} [interfaces]
 */

const BOOTSTRAP = INSTALL.replace("sudo bash", "sudo bash -s -- bootstrap --user <nama>");
const RELEASE_URL = "https://api.github.com/repos/dodi345/shiplite/releases/latest";
const DAY_MS = 86_400_000;
const NETWORK_TIMEOUT_MS = 10_000;
const SWAP_FIX = "sudo fallocate -l 1G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile";

// The same two origins that setup/install.sh writes; unattended-upgrades fills in ${distro_id} and ${distro_codename}.
const SECURITY_FIX = `printf 'Unattended-Upgrade::Allowed-Origins:: "\${distro_id}:\${distro_codename}-security";\\nUnattended-Upgrade::Allowed-Origins:: "deb.sury.org:\${distro_codename}";\\n' | sudo tee /etc/apt/apt.conf.d/52shiplite-upgrades`;
// A file of its own that apt reads after Ubuntu's 20auto-upgrades, which stays as it is.
const AUTO_UPDATES_FIX = `sudo apt-get update && sudo apt-get install -y unattended-upgrades && printf 'APT::Periodic::Update-Package-Lists "1";\\nAPT::Periodic::Unattended-Upgrade "1";\\nAPT::Periodic::Enable "1";\\n' | sudo tee /etc/apt/apt.conf.d/53shiplite-periodic && ${SECURITY_FIX}`;
/** What Ubuntu 24.04's security archive says about itself, by the short and long keys of Origins-Pattern. */
const SECURITY_ARCHIVE = { origin: "Ubuntu", archive: "noble-security", codename: "noble", label: "Ubuntu" };
const PATTERN_KEYS = /** @type {Record<string, keyof typeof SECURITY_ARCHIVE>} */ ({ o: "origin", origin: "origin", a: "archive", suite: "archive", archive: "archive", n: "codename", codename: "codename", l: "label", label: "label" });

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
    : { status: "fail", label: `Sistem: ${label} (memerlukan Ubuntu 24.04 x86_64)` };
}

/** @param {DoctorContext} ctx @returns {Check} */
function checkRootLogin({ sys }) {
  const result = sys.run("sshd", ["-T"]);
  if (result.status !== 0) return { status: "skip", label: "Login root SSH: tidak dapat diperiksa" };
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
  if (listening === null) return { status: "skip", label: "Port 80 dan 443: tidak dapat diperiksa" };
  const missing = ["80", "443"].filter((p) => !listening.has(p));
  return missing.length === 0
    ? { status: "ok", label: "Port 80 dan 443 didengarkan" }
    : { status: "fail", label: `Port ${missing.join(" dan ")} tidak didengarkan`, fix: "sudo systemctl restart caddy" };
}

/** @param {DoctorContext} ctx @returns {Check} */
function checkFirewall({ sys }) {
  const result = sys.run("ufw", ["status"]);
  if (result.status !== 0) return { status: "skip", label: "Firewall: tidak dapat diperiksa" };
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

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");
const PRIVATE = new BlockList();
for (const [net, bits] of /** @type {const} */ ([["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16]])) PRIVATE.addSubnet(net, bits, "ipv4");
for (const [net, bits] of /** @type {const} */ ([["fc00::", 7], ["fe80::", 10]])) PRIVATE.addSubnet(net, bits, "ipv6");
/** Of one network only, and between a provider and its customers. */
const ALSO_PRIVATE = /^(169\.254|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./;
/** The names that Docker gives to its bridges; what they carry stays in the server. */
const DOCKER_BRIDGE = /^(docker0|docker_gwbridge|br-[0-9a-f]{12})$/;

/**
 * From where can somebody reach a program on this address?
 * @param {string} address as ss prints it, without the port; "*", "0.0.0.0" and "[::]" stand for all
 * @param {ReturnType<typeof networkInterfaces>} interfaces
 * @returns {{ ip: string | null, from: "server" | "private" | "public" }} ip null = all addresses
 */
function reachOf(address, interfaces) {
  const ip = address.replace(/%[^\]]*/, "").replace(/^\[|\]$/g, "").replace(/^::ffff:(?=\d+\.)/i, "");
  if (isIP(ip) === 0 || ip === "0.0.0.0" || ip === "::") return { ip: null, from: "public" };
  const family = isIP(ip) === 6 ? "ipv6" : "ipv4";
  if (LOOPBACK.check(ip, family)) return { ip, from: "server" };
  if (!PRIVATE.check(ip, family) && !ALSO_PRIVATE.test(ip)) return { ip, from: "public" };
  const isDocker = Object.entries(interfaces).some(([name, own = []]) => DOCKER_BRIDGE.test(name) && own.some((item) => item.address === ip));
  return { ip, from: isDocker ? "server" : "private" };
}

/** 33060: the second protocol of MySQL, which has a setting of its own. */
const DATABASE_PORTS = [3306, 5432, 33060];

/** @param {number} port @param {string | null} program that listens on it */
function closePort(port, program) {
  if (program === "docker-proxy") return `buat ulang container-nya dengan port 127.0.0.1:${port}:<port di dalam container>; ufw tidak menutup port dari Docker`;
  if (program === "postgres") return "isi listen_addresses = 'localhost' di postgresql.conf, lalu: sudo systemctl restart postgresql";
  if (program === "mariadbd" || program === "mysqld") {
    const [name, unit] = program === "mariadbd" ? ["MariaDB", "mariadb"] : ["MySQL", "mysql"];
    return `isi ${port === 33060 ? "mysqlx-bind-address" : "bind-address"} = 127.0.0.1 di pengaturan ${name} (/etc/mysql), lalu: sudo systemctl restart ${unit}`;
  }
  return "atur program yang memakai port itu agar hanya mendengarkan di 127.0.0.1";
}

/**
 * The database services of Shiplite, and the ports of all databases on this server, also of those that Shiplite does not
 * know. Without databases there is only a line about a port that is open.
 * @param {DoctorContext} ctx
 * @returns {Check[]}
 */
function checkDatabases({ paths, sys, interfaces = networkInterfaces }) {
  const units = serviceUnits(paths, readSpaces(paths).flatMap(({ id }) => databasesOf(spacePaths(paths, id))));
  const services = units.map(({ engine, unit }) => {
    const state = sys.run("systemctl", ["is-active", unit]).stdout.trim() || "tidak aktif";
    const label = `Layanan ${unit === "mysql.service" ? "MySQL" : serviceLabel(engine)}`;
    return state === "active"
      ? { status: /** @type {const} */ ("ok"), label: `${label} berjalan` }
      : { status: /** @type {const} */ ("fail"), label: `${label} tidak berjalan (${state})`, fix: `sudo systemctl restart ${unit}` };
  });
  const { status, stdout } = sys.run("ss", ["-H", "-ltn"]);
  if (status !== 0) return [...services, ...(units.length === 0 ? [] : [{ status: /** @type {const} */ ("skip"), label: "Port database: tidak dapat diperiksa" }])];
  const known = interfaces();
  const heard = stdout.split("\n").flatMap((line) => {
    const [, address, port] = /^(.*):(\d+)$/.exec(line.trim().split(/\s+/)[3] ?? "") ?? [];
    return address === undefined ? [] : [{ address, port: Number(port), ...reachOf(address, known) }];
  });
  const ports = DATABASE_PORTS.flatMap(/** @param {number} port @returns {Check[]} */ (port) => {
    const here = heard.filter((item) => item.port === port);
    const open = here.find(({ from }) => from === "public") ?? here.find(({ from }) => from === "private");
    if (open === undefined) return [];
    const program = listeners({ paths, sys }, port)?.find(({ address }) => address === open.address)?.program ?? null;
    const by = program === null ? "" : ` (${program})`;
    const fix = closePort(port, program);
    if (open.from === "public") {
      const where = open.ip === null ? "semua alamat" : `alamat publik ${open.ip}`;
      return [{ status: "fail", label: `Port database ${port} mendengarkan di ${where}${by}`, fix: `port itu harus ditutup oleh firewall; lebih aman: ${fix}` }];
    }
    return [{
      status: "warn",
      label: `Port database ${port} mendengarkan di alamat jaringan pribadi ${open.ip}${by}`,
      fix: `tutup port itu di firewall penyedia server jika IP publik diteruskan ke alamat itu; atau ${fix}`,
    }];
  });
  if (ports.length > 0 || units.length === 0) return [...services, ...ports];
  return [...services, { status: "ok", label: "Port database hanya dapat dihubungi dari dalam server" }];
}

/** A list that cannot be read is reported where databases are used. @param {PlatformPaths} own */
function databasesOf(own) {
  try {
    return readDatabases(own);
  } catch (error) {
    if (error instanceof DeployError) return [];
    throw error;
  }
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
    return { status: "skip", label: "IP publik: tidak dapat diperiksa" };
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
    return installed ? [] : { status: "warn", label: "cloudflared belum terpasang (akses panel melalui tunnel tidak tersedia)", fix: INSTALL };
  }
  const down = /** @type {const} */ ({ status: "fail", label: "Tunnel panel tidak tersambung" });
  if (!installed) return { ...down, fix: INSTALL };
  const { host, ready } = await readTunnel(fetchFn);
  return ready && host ? { status: "ok", label: `Tunnel panel berjalan: https://${host}` } : { ...down, fix: "sudo systemctl restart shiplite-tunnel" };
}

/** @param {DoctorContext} ctx @returns {Check} */
function checkDisk({ sys }) {
  const result = sys.run("df", ["-P", "/"]);
  const used = Number(/(\d+)%/.exec(result.stdout.split("\n")[1] ?? "")?.[1]);
  if (result.status !== 0 || Number.isNaN(used)) return { status: "skip", label: "Disk: tidak dapat diperiksa" };
  const free = 100 - used;
  return free > 10
    ? { status: "ok", label: `Disk sisa ${free}%` }
    : { status: "fail", label: `Disk hampir penuh (sisa ${free}%)`, fix: "sudo du -xh / --max-depth=2 | sort -h | tail" };
}

/**
 * The backups open an app's data in a mount namespace of their own. A container without the right to make one (an
 * unprivileged LXC) cannot run any backup. @param {DoctorContext} ctx @returns {Check | Check[]}
 */
function checkIsolation({ sys }) {
  if (process.getuid?.() !== 0) return [];
  const result = sys.run("unshare", ["--mount", "--propagation=private", "--", "true"]);
  if (result.status === 0) return { status: "ok", label: "Isolasi cadangan tersedia" };
  return { status: "fail", label: "Cadangan tidak dapat berjalan: server ini tidak memiliki hak membuat mount namespace (misalnya kontainer tanpa hak itu)", fix: "jalankan server di VM atau kontainer dengan hak CAP_SYS_ADMIN" };
}

/**
 * App folders whose release rights are wrong, so another app could read a service's code or Caddy cannot read a static
 * site. @param {DoctorContext} ctx @returns {Check[]}
 */
function checkAppFolders({ paths }) {
  if (process.getuid?.() !== 0) return [];
  /** @type {Check[]} */
  const found = [];
  for (const name of listAppNames(paths)) {
    const app = appPaths(paths, name);
    const stat = fs.statSync(app.releases, { throwIfNoEntry: false });
    if (stat === undefined) continue;
    // Decided from the files, not the manifest: a live static site whose deploy.json cannot be read must not be
    // reported as wrongly opened, so periksa does not recommend a sync that would close it to Caddy.
    const want = servesFiles(app) ? 0o755 : 0o750;
    if ((stat.mode & 0o777) !== want || stat.uid !== 0) {
      found.push({ status: "warn", label: `Folder ${app.releases} salah izinnya, jadi isolasi aplikasi tidak lengkap`, fix: "sudo shiplite space sync" });
    }
  }
  return found;
}

/** @param {DoctorContext} ctx @returns {Check} */
function checkMemory({ paths }) {
  const text = readOrNull(path.join(paths.root, "proc", "meminfo"));
  const kb = (/** @type {string} */ key) => Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(text ?? "")?.[1]);
  const available = kb("MemAvailable");
  const total = kb("MemTotal");
  const swap = kb("SwapTotal") || 0;
  if (text === null || Number.isNaN(available) || Number.isNaN(total)) return { status: "skip", label: "RAM: tidak dapat diperiksa" };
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
  if (result.status !== 0) return { status: "skip", label: "Jam server: tidak dapat diperiksa" };
  return result.stdout.trim() === "yes"
    ? { status: "ok", label: "Jam server tersinkron (NTP)" }
    : { status: "warn", label: "Jam server belum tersinkron (NTP)", fix: "sudo timedatectl set-ntp true" };
}

/**
 * Whether one entry of unattended-upgrades allows the security archive. site and component do not narrow the pocket
 * (mirrors differ per provider), but an entry must name the archive by something else.
 * @param {[string, string][]} constraints
 */
function allowsSecurity(constraints) {
  let named = false;
  for (const [key, raw] of constraints) {
    if (["site", "c", "component"].includes(key)) continue;
    const field = PATTERN_KEYS[key];
    if (field === undefined) return false;
    const value = raw.replaceAll("${distro_id}", SECURITY_ARCHIVE.origin).replaceAll("${distro_codename}", SECURITY_ARCHIVE.codename);
    const glob = value.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".");
    if (!new RegExp(`^${glob}$`).test(SECURITY_ARCHIVE[field])) return false;
    named = true;
  }
  return named;
}

/**
 * Automatic security updates, from the settings apt really uses (all of apt.conf.d together). Some provider images
 * comment the security line out, so updates run every day and install nothing.
 * @param {DoctorContext} ctx
 * @returns {Check}
 */
function checkAutoUpdates({ paths, sys }) {
  const result = sys.run("apt-config", ["dump"]);
  // A real dump always lists APT:: settings; without them nothing is known.
  if (result.status !== 0 || !result.stdout.includes("APT::")) return { status: "skip", label: "Pembaruan keamanan otomatis: tidak dapat diperiksa" };
  // The interval may also be "always" or "1d". Enable "0" makes apt.systemd.daily stop at once.
  const periodic = (/** @type {string} */ key) => new RegExp(`^APT::Periodic::${key} "(.*)";$`, "m").exec(result.stdout)?.[1];
  const on =
    !["0", "", undefined].includes(periodic("Unattended-Upgrade")) && periodic("Enable") !== "0" && fs.existsSync(path.join(paths.root, "usr", "bin", "unattended-upgrade"));
  if (!on) return { status: "warn", label: "Pembaruan keamanan otomatis mati", fix: AUTO_UPDATES_FIX };
  const entries = [...result.stdout.matchAll(/^Unattended-Upgrade::(Allowed-Origins|Origins-Pattern):: "(.*)";$/gm)];
  const covered = entries.some(([, kind, value = ""]) => {
    if (kind === "Allowed-Origins") {
      const [origin = "", archive = ""] = value.split(/:(?!.*:)/);
      return allowsSecurity([["origin", origin], ["archive", archive]]);
    }
    return allowsSecurity(value.split(",").map((part) => /** @type {[string, string]} */ ([part.split("=")[0]?.trim() ?? "", part.slice(part.indexOf("=") + 1).trim()])));
  });
  return covered
    ? { status: "ok", label: "Pembaruan keamanan otomatis aktif" }
    : { status: "warn", label: "Pembaruan otomatis menyala, tetapi pembaruan keamanan tidak termasuk", fix: SECURITY_FIX };
}

/**
 * Apps whose running PHP was replaced on disk by an update. needrestart normally restarts them; this names the ones it
 * did not. Workers count too, and `restart` restarts them with the app. All current = no line.
 * @param {DoctorContext} ctx
 * @returns {Check[]}
 */
function checkRunningPhp(ctx) {
  const old = new Set(unitsWithOldPhp(ctx).map(({ app }) => app));
  return [...old].sort().map((name) => ({ status: "warn", label: `Aplikasi ${name} masih memakai PHP lama`, fix: `sudo shiplite restart ${name}` }));
}

/** @param {DoctorContext} ctx @returns {Check} */
function checkBackup({ paths, sys }) {
  if (readBackupConfig(paths) === null) return { status: "warn", label: "Backup belum diatur", fix: setupCommand(paths) };
  const last = readBackupState(paths).lastRun;
  const fix = "sudo shiplite backup-now";
  if (last === null) return { status: "warn", label: "Backup diatur tetapi belum pernah dijalankan", fix };
  const age = sys.now().getTime() - new Date(last.at).getTime();
  if (!last.ok) return { status: "warn", label: "Backup terakhir gagal", fix };
  if (Number.isNaN(age) || age >= 48 * 3_600_000) return { status: "warn", label: "Backup terakhir sudah lebih dari 48 jam", fix };
  return { status: "ok", label: `Backup terakhir berhasil ${Math.max(0, Math.floor(age / 3_600_000))} jam lalu` };
}

/** Ada domain aktif, dan semuanya manual: token tidak dipakai. @param {PlatformPaths} paths */
function allManual(paths) {
  try {
    const modes = spaceModes({ paths });
    const domains = appDomains(paths);
    return domains.length > 0 && domains.every((d) => modes[d] === "manual");
  } catch (error) {
    if (error instanceof DeployError) return false; // a broken list of spaces or owners is reported by checkSpaces
    throw error;
  }
}

/** @param {DoctorContext} ctx @returns {Promise<Check[]>} */
async function checkDns(ctx) {
  /** @type {Check[]} */
  const broken = [];
  try {
    readDnsModes(ctx.paths);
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
    return { status: "fail", label: `Token DNS ditolak atau tidak dapat dipakai: ${reason(error)}`, fix };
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
 * Problems with the list of spaces, apps whose space or domains are unknown, and one line for every other space that has a problem
 * with its connections. The checks above are those of main. Nothing to report = no line.
 * @param {DoctorContext} ctx
 * @returns {Promise<Check[]>}
 */
async function checkSpaces(ctx) {
  let spaces;
  try {
    spaces = readSpaces(ctx.paths);
  } catch (error) {
    return [{ status: "fail", label: reason(error), fix: `sudo nano ${ctx.paths.spaces}` }];
  }
  const lost = appsWithoutSpace(ctx.paths).map(({ app, problem }) => /** @type {Check} */ ({ status: "fail", label: `Aplikasi ${app} tidak dicadangkan dan tidak dapat di-deploy: ${problem}` }));
  if (spaces.length > 1) {
    for (const app of unreadableApps(ctx.paths)) {
      lost.push({ status: "fail", label: `Aplikasi ${app}: deploy.json yang aktif tidak dapat dibaca, jadi ruang lain tidak dapat memakai domain baru`, fix: `deploy ulang ${app}; jika domainnya ditolak, izinkan domainnya untuk ruang aplikasi itu lebih dahulu` });
    }
  }
  // With one space too: a space that was removed leaves the file, and no DNS mode can be stored while it is broken.
  try {
    modeSpaces(ctx);
  } catch (error) {
    lost.push({ status: "fail", label: reason(error), fix: `sudo nano ${ctx.paths.dnsModeSpaces}` });
  }
  lost.push(...halfway(ctx.paths, spaces));
  const others = await Promise.all(spaces.filter(({ id }) => id !== MAIN_SPACE).map((space) => checkSpace(inSpace(ctx, space.id), space.name)));
  return [...lost, ...others.flat()];
}

/**
 * Freezing, removing and moving that stopped halfway, and data that nobody can be asked about. A frozen space is normal, and so are its stopped services.
 * @param {PlatformPaths} paths
 * @param {import("./spaces.js").Space[]} spaces
 * @returns {Check[]}
 */
function halfway(paths, spaces) {
  /** @type {Check[]} */
  const found = [];
  for (const { id, name } of spaces) {
    try {
      const work = unfinishedWork(paths, id);
      if (work === "remove") found.push({ status: "warn", label: `Penghapusan ruang "${name}" belum selesai`, fix: `hapus ruang itu sekali lagi di panel, atau: sudo shiplite space remove ${id}` });
      if (work === "freeze") found.push({ status: "warn", label: `Pembekuan atau pencairan ruang "${name}" belum selesai`, fix: `bekukan atau cairkan ruang itu sekali lagi di panel, atau: sudo shiplite space freeze ${id} (atau unfreeze)` });
    } catch (error) {
      found.push({ status: "fail", label: `Ruang "${name}": ${reason(error)}` });
    }
  }
  for (const app of listAppNames(paths)) {
    if (movingFrom(paths, app) === null) continue;
    const owner = ownerOf(paths, app) ?? "<ruang>";
    const again = `jalankan pemindahan itu sekali lagi: sudo shiplite space move ${app} ${owner}`;
    // A move into a frozen space is refused, and so is a deployment there.
    const fix = inFrozenSpace(paths, app) ? `cairkan ruangnya (sudo shiplite space unfreeze ${owner}), lalu ${again}` : `deploy ulang aplikasinya, atau ${again}`;
    found.push({ status: "warn", label: `Aplikasi ${app}: pemindahan ke ruang lain belum selesai, jadi mungkin masih berjalan dengan jatah ruang yang lama`, fix });
  }
  for (const { name, space, aside, entry } of leftFolders(paths)) {
    const folder = path.join(paths.apps, entry);
    if (!aside) {
      if (space !== null) continue; // data that was kept on purpose
      const { state } = appPaths(paths, name);
      found.push({
        status: "warn",
        label: `Folder aplikasi "${name}" yang tidak terdaftar: ruang pemiliknya tidak dapat ditentukan, jadi tidak ada ruang yang dapat dihapus`,
        fix: `perbaiki isi "space" di ${state} (id ruang: sudo shiplite space list), atau periksa isinya, lalu hapus foldernya jika tidak diperlukan: sudo rm -r ${folder}`,
      });
      continue;
    }
    if (space !== null) {
      // Being deleted now, or as soon as the removal of its space, which is reported above, goes on.
      if (lockHolder(path.join(folder, path.basename(appPaths(paths, name).lock))) !== null || removingApps(paths, space) !== null) continue;
      found.push({ status: "warn", label: `Data aplikasi "${name}" yang sudah dihapus belum terhapus seluruhnya`, fix: `hapus sisanya: sudo rm -r ${folder}` });
      continue;
    }
    found.push({ status: "warn", label: `Sisa data aplikasi "${name}" yang sudah dihapus: ruang pemiliknya tidak diketahui, jadi Shiplite tidak menghapusnya`, fix: `periksa isinya, lalu hapus sendiri jika tidak diperlukan: sudo rm -r ${folder}` });
  }
  return found;
}

/** @param {DoctorContext} ctx with the connections of that space @param {string} name @returns {Promise<Check[]>} */
async function checkSpace(ctx, name) {
  const unused = () => readBackupConfig(ctx.paths) === null && !fs.existsSync(ctx.paths.backupConfig) && !appsHere(ctx.paths).some((app) => backupPlan(ctx.paths, app, { includeEnv: true }) !== null);
  /** @type {[string, () => Check | Check[] | Promise<Check | Check[]>][]} */
  const checks = [
    ["Backup", () => (unused() ? [] : checkBackup(ctx))],
    // Only the token: the modes are one file for the server, checked with main.
    ["Token DNS", async () => (await checkDns(ctx)).slice(-1)],
    ["GitHub", () => checkGithub(ctx)],
  ];
  const found = await Promise.all(
    checks.map(async ([label, check]) => {
      try {
        return await check();
      } catch (error) {
        return /** @type {Check} */ ({ status: "warn", label: `${label} tidak dapat diperiksa (${reason(error)})` });
      }
    }),
  );
  const problems = found.flat().filter(({ status }) => status === "warn" || status === "fail");
  if (problems.length === 0) return [];
  const status = problems.some((check) => check.status === "fail") ? "fail" : "warn";
  return [{ status, label: `Ruang "${name}": ${problems.map((check) => check.label).join("; ")}`, fix: "periksa sambungan ruang itu di panel" }];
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
  if (latest === null) return { status: "skip", label: `Versi ${installed}: rilis terbaru tidak dapat diperiksa` };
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
      checks.push({ name, check: { status: "skip", label: `${name}: tidak dapat diperiksa (${reason(error)})` } });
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
  await run("Database", () => checkDatabases(ctx));
  if (state !== null) {
    await run("Sertifikat", () => checkCertificates(ctx, state));
    await run("Tunnel panel", () => checkTunnel(ctx, state));
    await run("IP publik", () => checkPublicIp(ctx, state));
  }
  await run("Disk", () => checkDisk(ctx));
  await run("Isolasi cadangan", () => checkIsolation(ctx));
  await run("Folder app", () => checkAppFolders(ctx));
  await run("RAM", () => checkMemory(ctx));
  await run("Jam server", () => checkClock(ctx));
  await run("Pembaruan otomatis", () => checkAutoUpdates(ctx));
  await run("PHP aplikasi", () => checkRunningPhp(ctx));
  await run("Backup", () => checkBackup(ctx));
  await run("Token DNS", () => checkDns(ctx));
  await run("GitHub", () => checkGithub(ctx));
  await run("Ruang", () => checkSpaces(ctx));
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
