// @ts-check
// Lingkungan test: folder sementara sebagai "/" server, dan System palsu
// (systemctl/caddy/useradd/chown dicatat saja; tar dan ssh-keygen sungguhan).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CloudflareError } from "../lib/cloudflare.js";
import { phpPackages } from "../lib/php.js";
import { platformPaths, realRun } from "../lib/system.js";

/** @typedef {import("../lib/system.js").System} System */

/**
 * @typedef {object} FakeOptions
 * @property {(url: string) => number} [health] status HTTP per panggilan (default 200)
 * @property {boolean} [caddyValid]
 * @property {string | null} [nodeVersion] output `node --version`; null = tidak terpasang
 * @property {string | null} [phpVersion] the PHP whose packages dpkg-query names (major.minor, default "8.4"); null = none
 * @property {string | null} [pythonVersion] output `python3.x --version`; null = tidak terpasang
 * @property {(unit: string) => string} [activeState] hasil `systemctl is-active` per unit
 * @property {(unit: string) => number} [restarts] NRestarts (restart otomatis karena crash) per unit
 * @property {(cmd: string, args: string[], opts?: any) => import("../lib/system.js").RunResult | undefined} [runHook] paksa hasil perintah tertentu (undefined = biasa)
 * @property {(cmd: string, args: string[], input: string, output: string | undefined, stop: (() => Promise<void>) | undefined) => Partial<import("../lib/system.js").RunResult> | Promise<Partial<import("../lib/system.js").RunResult>>} [pipe]
 *   answer of `sys.pipe`; input is all that was sent (default: a program that succeeds without output)
 */

export function createTestEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shiplite-test-"));
  const paths = platformPaths(root);
  fs.mkdirSync(path.dirname(paths.deployAuthorizedKeys), { recursive: true });
  fs.mkdirSync(path.dirname(paths.hostKey), { recursive: true });
  fs.mkdirSync(paths.caddySites, { recursive: true });
  fs.writeFileSync(paths.caddyfile, "import sites/*.caddy\n");
  const hostKey = path.join(path.dirname(paths.hostKey), "ssh_host_ed25519_key");
  realRun("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", hostKey]);
  return {
    root,
    paths,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** @param {FakeOptions} [options] */
export function fakeSystem(options = {}) {
  /** @type {string[]} */
  const calls = [];
  /** @type {string[]} */
  const logs = [];
  let clock = Date.parse("2026-11-24T10:00:00.000Z");
  /** @type {System} */
  const sys = {
    run: (cmd, args, opts) => {
      calls.push([cmd, ...args].join(" "));
      const forced = options.runHook?.(cmd, args, opts);
      if (forced !== undefined) return forced;
      if (cmd === "tar" || cmd === "ssh-keygen") return realRun(cmd, args, opts);
      const ok = (/** @type {string} */ stdout = "") => ({ status: 0, stdout, stderr: "" });
      if (cmd.endsWith("/node") && args[0] === "--version") {
        if (options.nodeVersion === null) return { status: 127, stdout: "", stderr: `${cmd}: not found` };
        return ok(`${options.nodeVersion ?? "v24.11.1"}\n`);
      }
      if (cmd === "dpkg-query" && args.at(-1) === "php8.*") {
        const version = options.phpVersion === undefined ? "8.4" : options.phpVersion;
        if (version === null) return { status: 1, stdout: "", stderr: "dpkg-query: no packages found matching php8.*" };
        return ok(phpPackages(version).map((name) => `${name} installed ${version}.29-1+0~20261201.1\n`).join(""));
      }
      if (/\/python3\.\d+$/.test(cmd) && args[0] === "--version") {
        if (options.pythonVersion === null) return { status: 127, stdout: "", stderr: `${cmd}: not found` };
        return ok(`${options.pythonVersion ?? "Python 3.12.3"}\n`);
      }
      if (cmd === "systemctl" && args[0] === "is-active") return ok(`${options.activeState?.(args[1] ?? "") ?? "active"}\n`);
      if (cmd === "systemctl" && args[0] === "show" && args.includes("--value")) return ok(`${options.restarts?.(args.at(-1) ?? "") ?? 0}\n`);
      if (cmd === "systemctl" && args[0] === "show") {
        return ok(
          "ActiveState=active\nSubState=running\nNRestarts=0\nMemoryCurrent=52428800\nCPUUsageNSec=1500000000\nActiveEnterTimestamp=Tue 2026-11-24 10:00:00 UTC\n",
        );
      }
      if (cmd === "caddy" && options.caddyValid === false) return { status: 1, stdout: "", stderr: "Error: adapting config" };
      if (args.includes("du")) return ok("4\ttotal\n");
      if (cmd === "id") return { status: 1, stdout: "", stderr: "no such user" };
      if (cmd === "hostname") return ok("203.0.113.10 10.0.0.5\n");
      if (cmd === "journalctl") return ok("baris log aplikasi\n");
      return ok();
    },
    pipe: async (cmd, args, { source, output, stop } = {}) => {
      calls.push([cmd, ...args].join(" "));
      /** @type {Buffer[]} */
      const input = [];
      for await (const chunk of source ?? []) input.push(Buffer.from(chunk));
      return { status: 0, stdout: "", stderr: "", ...(await options.pipe?.(cmd, args, Buffer.concat(input).toString("utf8"), output, stop)) };
    },
    httpStatus: async (url) => options.health?.(url) ?? 200,
    sleep: async () => {},
    now: () => {
      clock += 1000;
      return new Date(clock);
    },
    monotonic: () => sys.now().getTime(),
    log: (message) => logs.push(message),
  };
  return { sys, calls, logs };
}

/**
 * apt and dpkg of a server, for `runHook`: installs, updates, and removes PHP packages in memory. The other packages of a
 * server are not in it.
 * @param {{ installed?: string[], newest?: Record<string, string> }} [options] installed: full versions such as "8.4.28",
 *   with all their packages; newest: what the repository has, per version
 */
export function fakeApt({ installed = [], newest = {} } = {}) {
  const revision = (/** @type {string} */ full) => `${full}-1+0~20261201.1+ubuntu24.04~1.gbpabc`;
  const versionOf = (/** @type {string} */ name) => /^php(8\.\d)-/.exec(name)?.[1] ?? "";
  /** What dpkg knows: name → status and version. @type {Map<string, { status: string, version: string }>} */
  const packages = new Map();
  const put = (/** @type {string[]} */ names, /** @type {string} */ full) => {
    for (const name of names) packages.set(name, { status: "installed", version: revision(full) });
  };
  for (const full of installed) {
    const version = full.split(".").slice(0, 2).join(".");
    put([...phpPackages(version), `php${version}-common`], full);
  }
  /** What apt-cache policy says about one package. @param {string} name */
  const policy = (name) => {
    const full = newest[versionOf(name)];
    const candidate = full === undefined ? null : revision(full);
    const installed = packages.get(name)?.status === "installed" ? (packages.get(name)?.version ?? null) : null;
    const versions = [...new Set([candidate, installed])].filter((version) => version !== null);
    const table = versions.map(
      (version) =>
        `${version === installed ? " ***" : "    "} ${version} 600\n        600 ${apt.origin(name, version)} noble/main amd64 Packages\n` +
        (version === installed ? "        100 /var/lib/dpkg/status\n" : ""),
    );
    return `${name}:\n  Installed: ${installed ?? "(none)"}\n  Candidate: ${candidate ?? "(none)"}\n  Version table:\n${table.join("")}`;
  };
  const apt = {
    packages,
    newest,
    /** The repository a version of a package is from. @type {(name: string, version: string) => string} */
    origin: () => "https://packages.sury.org/php",
    /** Packages outside of PHP that would go together with the ones being removed. @type {string[]} */
    dependants: [],
    /** To let a command fail: gets "update", "install", or "remove". @type {(sub: string, args: string[]) => import("../lib/system.js").RunResult | undefined} */
    fail: () => undefined,
    /** @param {string} cmd @param {string[]} args @returns {import("../lib/system.js").RunResult | undefined} */
    runHook: (cmd, args) => {
      const ok = (/** @type {string} */ stdout = "") => ({ status: 0, stdout, stderr: "" });
      if (cmd === "dpkg-query") {
        const pattern = args.at(-1) ?? "";
        const lines = [...packages]
          .filter(([name]) => (pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern))
          .map(([name, { status, version }]) => `${name} ${status} ${version}\n`);
        return lines.length > 0 ? ok(lines.join("")) : { status: 1, stdout: "", stderr: "dpkg-query: no packages found" };
      }
      if (cmd === "apt-cache") {
        return ok(args.slice(1).map((name) => policy(name)).join(""));
      }
      if (cmd !== "apt-get" && !args.includes("apt-get")) return undefined;
      const sub = args.find((arg) => ["update", "install", "remove"].includes(arg)) ?? "";
      const failed = apt.fail(sub, args);
      if (failed !== undefined) return failed;
      const names = args.slice(args.indexOf(sub) + 1).filter((arg) => !arg.startsWith("-"));
      if (args.includes("-s")) {
        if (sub === "remove") return ok([...names, ...apt.dependants].map((name) => `Remv ${name} [1]\n`).join(""));
        const old = names.filter((name) => packages.get(name)?.version !== revision(newest[versionOf(name)] ?? ""));
        return ok(old.map((name) => `Inst ${name} [1] (2 deb.sury.org:noble [amd64])\n`).join(""));
      }
      if (sub === "install") {
        for (const name of names) {
          if (name.startsWith("php")) put([name], newest[versionOf(name)] ?? "1.0.0");
          else packages.set(name, { status: "installed", version: "3.6-7ubuntu4.5" }); // needrestart, from Ubuntu
        }
        const version = versionOf(names[0] ?? "");
        put([`php${version}-common`], newest[version] ?? "1.0.0");
        // What every PHP needs: a package that Ubuntu does not have in this version, and a library of the system itself.
        packages.set("php-common", { status: "installed", version: "2:97+debsuryorg24.04.1+1" });
        packages.set("libpcre2-8-0", { status: "installed", version: "10.49-1+debsuryorg24.04.1+1" });
      }
      if (sub === "remove") for (const name of names) packages.set(name, { status: "config-files", version: "1" });
      return ok();
    },
  };
  return apt;
}

/**
 * The processes of services, for what asks systemd for control groups and then reads /sys/fs/cgroup and /proc.
 * @param {string} root
 */
export function fakeProcesses(root) {
  let pid = 100;
  const group = (/** @type {string} */ unit) => path.join(root, "sys", "fs", "cgroup", "system.slice", unit);
  return {
    /**
     * @param {string} unit
     * @param {{ exe: string, maps?: string[] }[]} programs exe: what /proc/<pid>/exe points to; maps: files in its memory;
     *   none = the service is stopped
     */
    set: (unit, programs) => {
      fs.rmSync(group(unit), { recursive: true, force: true });
      if (programs.length === 0) return;
      const pids = programs.map(({ exe, maps = [] }) => {
        const dir = path.join(root, "proc", String(++pid));
        fs.mkdirSync(dir, { recursive: true });
        fs.symlinkSync(exe, path.join(dir, "exe"));
        const lines = [exe, ...maps].map((file) => `7f0a1c000000-7f0a1c021000 r-xp 00000000 08:01 1311                       ${file}\n`);
        fs.writeFileSync(path.join(dir, "maps"), lines.join(""));
        return pid;
      });
      fs.mkdirSync(group(unit), { recursive: true });
      fs.writeFileSync(path.join(group(unit), "cgroup.procs"), pids.map((id) => `${id}\n`).join(""));
    },
    /** @param {string} cmd @param {string[]} args @returns {import("../lib/system.js").RunResult | undefined} */
    runHook: (cmd, args) => {
      if (cmd !== "systemctl" || args.slice(0, 5).join(" ") !== "show -p Id -p ControlGroup") return undefined;
      const blocks = args.slice(5).map((unit) => `Id=${unit}\nControlGroup=${fs.existsSync(group(unit)) ? `/system.slice/${unit}` : ""}`);
      return { status: 0, stdout: `${blocks.join("\n\n")}\n`, stderr: "" };
    },
  };
}

/**
 * Pegang berkas kunci (lib/lock.js) atas nama proses test ini, ditulis langsung supaya format di disk ikut dites.
 * @param {string} file
 * @param {string} kind
 * @returns {() => void} lepaskan
 */
export function holdLock(file, kind) {
  const stat = fs.readFileSync("/proc/self/stat", "utf8");
  const start = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, start, kind }));
  return () => fs.rmSync(file, { force: true });
}

/**
 * Buat paket tar.gz seperti hasil workflow: deploy.json + file.
 * @param {string} dir folder kerja
 * @param {Record<string, unknown>} manifest
 * @param {Record<string, string>} files path relatif → isi
 * @param {Record<string, string>} [links] path relatif → target symlink (apa adanya)
 * @param {Record<string, number>} [modes] path relatif → mode (chmod sebelum tar)
 */
export function makeArchive(dir, manifest, files, links = {}, modes = {}) {
  const src = fs.mkdtempSync(path.join(dir, "src-"));
  fs.writeFileSync(path.join(src, "deploy.json"), JSON.stringify(manifest));
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(src, file)), { recursive: true });
    fs.writeFileSync(path.join(src, file), content);
  }
  for (const [file, target] of Object.entries(links)) {
    fs.mkdirSync(path.dirname(path.join(src, file)), { recursive: true });
    fs.symlinkSync(target, path.join(src, file));
  }
  for (const [file, mode] of Object.entries(modes)) fs.chmodSync(path.join(src, file), mode);
  const archive = path.join(dir, `${path.basename(src)}.tgz`);
  const result = realRun("tar", ["-czf", archive, "-C", src, "."]);
  if (result.status !== 0) throw new Error(result.stderr);
  return archive;
}

/**
 * @param {string} name
 * @param {Record<string, unknown>} [overrides]
 */
export function nodeManifest(name, overrides = {}) {
  return {
    name,
    type: "node",
    domains: [`${name}.example.com`],
    node: "24",
    build: "npm ci && npm run build",
    package: ["dist", "package.json"],
    port: 4300,
    start: ["node", "dist/server.js"],
    health: "/api/health",
    shared: ["data"],
    ...overrides,
  };
}

export const NODE_FILES = { "dist/server.js": "console.log('hi')\n", "package.json": "{}\n" };

/**
 * App Python seperti compress-img: dependency di vendor/ (pip install --target), gunicorn sebagai modul.
 * @param {string} name
 * @param {Record<string, unknown>} [overrides]
 */
export function pythonManifest(name, overrides = {}) {
  return {
    name,
    type: "python",
    domains: [`${name}.example.com`],
    python: "3.12",
    build: 'python -m pip install --target vendor ".[server]"',
    package: ["vendor"],
    port: 4700,
    start: ["python", "-m", "gunicorn", "--bind", "127.0.0.1:4700", "tools_work.web.wsgi:app"],
    health: "/api/health",
    ...overrides,
  };
}

export const PYTHON_FILES = { "vendor/tools_work/__init__.py": "\n", "vendor/gunicorn/__init__.py": "\n" };

/**
 * App PHP mode root (FrankenPHP melayani folder public/).
 * @param {string} name
 * @param {Record<string, unknown>} [overrides]
 */
export function phpManifest(name, overrides = {}) {
  return {
    name,
    type: "php",
    domains: [`${name}.example.com`],
    php: "8.4",
    build: "composer install --no-dev",
    package: ["public", "artisan"],
    port: 4800,
    root: "public",
    health: "/",
    ...overrides,
  };
}

export const PHP_FILES = { "public/index.php": "<?php echo 'ok';\n", artisan: "<?php\n" };

/**
 * App binary (hasil kompilasi, mis. Go).
 * @param {string} name
 * @param {Record<string, unknown>} [overrides]
 */
export function binaryManifest(name, overrides = {}) {
  return {
    name,
    type: "binary",
    domains: [`${name}.example.com`],
    build: "go build -o api .",
    package: ["api"],
    port: 4900,
    start: ["./api", "--port", "4900"],
    health: "/health",
    ...overrides,
  };
}

export const BINARY_FILES = { api: "#!/bin/sh\n" };

/** A certificate authority that signed nothing. */
export const TEST_CA = `-----BEGIN CERTIFICATE-----
MIIBizCCATGgAwIBAgIUXyLvdTJqhL2LO8bp8ajERT3xTU4wCgYIKoZIzj0EAwIw
GjEYMBYGA1UEAwwPRXhhbXBsZSBUZXN0IENBMCAXDTI2MTIyNDAzMzMxOFoYDzIx
MjYxMTMwMDMzMzE4WjAaMRgwFgYDVQQDDA9FeGFtcGxlIFRlc3QgQ0EwWTATBgcq
hkjOPQIBBggqhkjOPQMBBwNCAAQm/m8n7NQZjSqkhmabBXIWoMpTrMef6ncAIdN/
N3Dote+m5tjrVOBTRxj9wJ0fhtSwO0CW4hbSHAyJ9qzUXN5fo1MwUTAdBgNVHQ4E
FgQUIwtciypK+aT0ptzU8x30UNH5bYcwHwYDVR0jBBgwFoAUIwtciypK+aT0ptzU
8x30UNH5bYcwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiBwJ/p+
s9BsOWjBBcUsDrRJopSruvdWBCcHgpKw8EbEBQIhANC7neIj2AFI5IO3iHS55Kz+
o3w3zVz8snGdj1dWjmah
-----END CERTIFICATE-----
`;

/**
 * The first packet of a MariaDB or MySQL server.
 * @param {{ tls: boolean }} options
 */
export function mysqlGreeting({ tls }) {
  const flags = 0xf7fe | (tls ? 0x0800 : 0);
  const body = Buffer.concat([
    Buffer.from([10]),
    Buffer.from("8.4.3\0"),
    Buffer.from([1, 0, 0, 0]),
    Buffer.from("abcdefgh\0"),
    Buffer.from([flags & 0xff, flags >> 8, 45, 2, 0, 0xff, 0x81, 21]),
    Buffer.alloc(10),
    Buffer.from("ijklmnopqrst\0caching_sha2_password\0"),
  ]);
  return Buffer.concat([Buffer.from([body.length, 0, 0, 0]), body]);
}

export const TUNNEL_HOST = "abc-def.trycloudflare.com";

/** Server metrics cloudflared palsu: hostname TUNNEL_HOST; `ready` false = tunnel putus. */
export function tunnelFetch(ready = true) {
  return /** @type {typeof fetch} */ (
    async (url) =>
      String(url).endsWith("/ready")
        ? new Response("{}", { status: ready ? 200 : 503 })
        : new Response(JSON.stringify({ hostname: TUNNEL_HOST }))
  );
}

/** Paket cloudflared + unit tunnel terpasang (seperti install.sh). @param {import("../lib/system.js").PlatformPaths} paths */
export function installCloudflared(paths) {
  fs.mkdirSync(path.dirname(paths.cloudflaredBin), { recursive: true });
  fs.writeFileSync(paths.cloudflaredBin, "");
  fs.mkdirSync(paths.systemdDir, { recursive: true });
  fs.writeFileSync(path.join(paths.systemdDir, "shiplite-tunnel.service"), "");
}

/** COMMIT paket rilis palsu untuk bundle panel. */
export const PANEL_COMMIT = "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0";
/** Template deploy.json panel yang asli (panel/deploy.template.json). */
export const PANEL_TEMPLATE = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../../panel/deploy.template.json"), "utf8"));

/**
 * Bundle panel palsu di paths.panelBundle + COMMIT, seperti isi paket rilis.
 * @param {import("../lib/system.js").PlatformPaths} paths
 * @param {string} [commit]
 */
export function installPanelBundle(paths, commit = PANEL_COMMIT) {
  const bundle = paths.panelBundle;
  fs.mkdirSync(path.join(bundle, "dist"), { recursive: true });
  fs.mkdirSync(path.join(bundle, "node_modules", "hono"), { recursive: true });
  fs.writeFileSync(path.join(bundle, "dist", "index.js"), "// panel\n");
  fs.writeFileSync(path.join(bundle, "node_modules", "hono", "package.json"), "{}\n");
  fs.writeFileSync(path.join(bundle, "package.json"), "{}\n");
  fs.writeFileSync(path.join(bundle, "deploy.template.json"), JSON.stringify(PANEL_TEMPLATE));
  fs.writeFileSync(paths.commitFile, `${commit}\n`);
}

/** @typedef {import("../lib/cloudflare.js").Zone} Zone */
/** @typedef {import("../lib/cloudflare.js").DnsRecord & { zoneId: string }} ZoneRecord */

/**
 * Cloudflare palsu di memori, dengan aturan yang sama seperti aslinya: CNAME tidak boleh
 * berdampingan dengan record lain (A/AAAA/CNAME) di nama yang sama.
 * @param {{ zones?: Zone[], records?: ZoneRecord[], ssl?: Record<string, string>, down?: boolean, downMessage?: string }} [opts]
 *   ssl: mode per zoneId (default "strict"; "unreadable" = sslMode melempar 403)
 */
export function fakeCloudflare(opts = {}) {
  const zones = opts.zones ?? [{ id: "z1", name: "example.com", status: "active" }];
  const ssl = opts.ssl ?? {};
  /** @type {ZoneRecord[]} */
  const records = (opts.records ?? []).map((r) => ({ ...r }));
  /** @type {string[]} */
  const calls = [];
  /** @type {string[]} */
  const tokens = [];
  let nextId = 1;
  const failIfDown = () => {
    if (opts.down) throw new CloudflareError(opts.downMessage ?? "Cloudflare tidak dapat dihubungi: connect ETIMEDOUT", 0);
  };
  /** @param {ZoneRecord[]} list */
  const checkCoexist = (list) => {
    const address = list.filter((r) => ["A", "AAAA", "CNAME"].includes(r.type));
    for (const r of address) {
      if (r.type === "CNAME" && address.some((o) => o !== r && o.zoneId === r.zoneId && o.name === r.name)) {
        throw new CloudflareError("Cloudflare menolak POST (400): A, AAAA, and CNAME records with the same name cannot coexist", 400);
      }
    }
  };
  /** @param {ZoneRecord} r */
  const strip = ({ zoneId: _zoneId, ...r }) => ({ ...r });

  /** @type {import("../lib/cloudflare.js").CloudflareClient} */
  const client = {
    async listZones() {
      calls.push("listZones");
      failIfDown();
      return zones.map((z) => ({ ...z }));
    },
    async sslMode(zoneId) {
      calls.push(`sslMode ${zoneId}`);
      failIfDown();
      const mode = ssl[zoneId] ?? "strict";
      if (mode === "unreadable") throw new CloudflareError("Cloudflare menolak GET (403): Unauthorized to access requested resource", 403);
      return mode;
    },
    async listRecords(zoneId, filter) {
      calls.push(`listRecords ${zoneId}`);
      failIfDown();
      return records
        // Seperti Cloudflare asli: filter comment tidak peka huruf besar/kecil.
        .filter(
          (r) =>
            r.zoneId === zoneId &&
            (filter.name === undefined || r.name === filter.name) &&
            (filter.comment === undefined || r.comment?.toLowerCase() === filter.comment.toLowerCase()) &&
            (filter.commentPrefix === undefined || (r.comment ?? "").toLowerCase().startsWith(filter.commentPrefix.toLowerCase())),
        )
        .map(strip);
    },
    async createRecord(zoneId, record) {
      calls.push(`createRecord ${record.type} ${record.name}`);
      failIfDown();
      const created = { id: `baru${nextId++}`, zoneId, ...record };
      checkCoexist([...records, created]);
      records.push(created);
      return strip(created);
    },
    async updateRecord(zoneId, recordId, patch) {
      calls.push(`updateRecord ${recordId}`);
      failIfDown();
      const record = records.find((r) => r.zoneId === zoneId && r.id === recordId);
      if (!record) throw new CloudflareError("Cloudflare menolak PATCH (404): Record not found", 404);
      Object.assign(record, patch);
    },
    async deleteRecord(zoneId, recordId) {
      calls.push(`deleteRecord ${recordId}`);
      failIfDown();
      const index = records.findIndex((r) => r.zoneId === zoneId && r.id === recordId);
      if (index < 0) throw new CloudflareError("Cloudflare menolak DELETE (404): Record not found", 404);
      records.splice(index, 1);
    },
    async replaceRecords(zoneId, deleteIds, posts) {
      calls.push(`replaceRecords ${deleteIds.join(",")}`);
      failIfDown();
      const kept = records.filter((r) => !(r.zoneId === zoneId && deleteIds.includes(r.id)));
      const created = posts.map((p) => ({ id: `baru${nextId++}`, zoneId, ...p }));
      checkCoexist([...kept, ...created]);
      records.splice(0, records.length, ...kept, ...created);
    },
  };
  return {
    /** @param {string} apiToken */
    factory: (apiToken) => {
      tokens.push(apiToken);
      return client;
    },
    records,
    calls,
    tokens,
  };
}

/**
 * The streaming calls of the storage client, for a fake one that has only putObject and getObject. They go through those
 * two, also when a test puts others in their place later.
 * @template {object} T
 * @param {T} client
 */
export function withStreams(client) {
  return {
    /** @this {any} @param {string} key @param {AsyncIterable<Buffer>} source */
    async uploadStream(key, source) {
      const chunks = [];
      for await (const chunk of source) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      await this.putObject(key, body);
      return { bytes: body.length };
    },
    /** @this {any} @param {string} key @param {string} file */
    async downloadTo(key, file) {
      fs.writeFileSync(file, await this.getObject(key), { mode: 0o600, flag: "wx" });
    },
    abortUploads: async () => 0,
    ...client,
  };
}

/** Record email/verifikasi seperti di zone asli (nilai diganti contoh). Tidak boleh disentuh platform. */
export function exampleZoneRecords() {
  /** @type {ZoneRecord[]} */
  const list = [
    { zoneId: "z1", id: "mail1", type: "CNAME", name: "brevo1._domainkey.example.com", content: "b1.example-dkim.test", proxied: false, comment: null },
    { zoneId: "z1", id: "mail2", type: "CNAME", name: "brevo2._domainkey.example.com", content: "b2.example-dkim.test", proxied: false, comment: null },
    { zoneId: "z1", id: "mail3", type: "TXT", name: "_dmarc.example.com", content: "v=DMARC1; p=none", proxied: false, comment: null },
    { zoneId: "z1", id: "mail4", type: "TXT", name: "example.com", content: "brevo-code:uji", proxied: false, comment: null },
    { zoneId: "z1", id: "mail5", type: "TXT", name: "example.com", content: "google-site-verification=uji", proxied: false, comment: null },
  ];
  return list;
}
