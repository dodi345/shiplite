// @ts-check
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { writeKeptSettings } from "../lib/backup.js";
import { generateBackupKeys } from "../lib/backup-crypto.js";
import { main, USAGE } from "../lib/cli.js";
import { CloudflareError } from "../lib/cloudflare.js";
import { updateDatabases } from "../lib/databases.js";
import { formatChecks, runChecks, runNamedChecks, versionInfo } from "../lib/doctor.js";
import { deploy } from "../lib/deploy.js";
import { appPaths, createAppAccount } from "../lib/registry.js";
import { DEFAULT_RETENTION } from "../lib/retention.js";
import { createTestEnv, fakeCloudflare, fakeSystem, installCloudflared, makeArchive, NODE_FILES, nodeManifest, TUNNEL_HOST, tunnelFetch } from "./helpers.js";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

const IP = "203.0.113.10";
const OTHER_IP = "198.51.100.20";
const DOMAIN = "panel.example.com";

/** @param {string} rel @param {string} content */
const put = (rel, content) => {
  const file = path.join(env.root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

/** @param {string} name @param {number} days @param {string} [issuer] */
function putCert(name, days, issuer = "acme-v02.api.letsencrypt.org-directory") {
  const dir = path.join(env.paths.caddyCertificates, issuer, name);
  fs.mkdirSync(dir, { recursive: true });
  const san = /^[\d.]+$/.test(name) ? `IP:${name}` : `DNS:${name}`;
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", String(days), "-subj", `/CN=${name}`, "-addext", `subjectAltName=${san}`, "-keyout", path.join(dir, `${name}.key`), "-out", path.join(dir, `${name}.crt`)],
    { stdio: "ignore" },
  );
}

const MEMINFO = (/** @type {number} */ total, /** @type {number} */ available, /** @type {number} */ swap) =>
  `MemTotal: ${total} kB\nMemFree: 1000 kB\nMemAvailable: ${available} kB\nSwapTotal: ${swap} kB\n`;

/**
 * @typedef {object} Scenario
 * @property {Record<string, import("../lib/system.js").RunResult>} [cmd] hasil per "perintah argumen"
 * @property {(unit: string) => string} [activeState]
 * @property {typeof fetch} [fetch]
 * @property {() => Promise<string>} [detectIp]
 * @property {(apiToken: string) => import("../lib/cloudflare.js").CloudflareClient} [cloudflare]
 * @property {typeof import("node:os").networkInterfaces} [interfaces]
 */

const ok = (/** @type {string} */ stdout) => ({ status: 0, stdout, stderr: "" });
const SS = ok("LISTEN 0 4096 0.0.0.0:80 0.0.0.0:*\nLISTEN 0 4096 0.0.0.0:443 0.0.0.0:*\nLISTEN 0 4096 127.0.0.1:4600 0.0.0.0:*\n");
const DF = ok("Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 41152812 20000000 19000000 52% /\n");
/** `apt-config dump` as Ubuntu 24.04 prints it, cut down to what matters. @param {string} [periodic] @param {string[]} [origins] */
const aptDump = (periodic = "1", origins = ['Allowed-Origins:: "${distro_id}:${distro_codename}";', 'Allowed-Origins:: "${distro_id}:${distro_codename}-security";']) =>
  ok(
    ['APT "";', 'APT::Architecture "amd64";', `APT::Periodic::Unattended-Upgrade "${periodic}";`, 'Unattended-Upgrade "";', ...origins.map((line) => `Unattended-Upgrade::${line}`), ""].join("\n"),
  );
const HEALTHY_CMD = {
  "apt-config dump": aptDump(),
  "uname -m": ok("x86_64\n"),
  "sshd -T": ok("port 22\npermitrootlogin no\n"),
  "ss -H -ltn": SS,
  "ufw status": ok("Status: inactive\n"),
  "df -P /": DF,
  "timedatectl show -p NTPSynchronized --value": ok("yes\n"),
};
const LATEST = (/** @type {string} */ tag) => /** @type {typeof fetch} */ (async () => new Response(JSON.stringify({ tag_name: tag }), { status: 200 }));

/** Server sehat penuh: panel terpasang (pintu IP), semua file ada. */
function healthyFiles() {
  put("etc/os-release", 'NAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\n');
  put("proc/meminfo", MEMINFO(2_000_000, 900_000, 1_000_000));
  put("etc/shiplite/panel.json", JSON.stringify({ version: 2, ip: IP, ipOpen: true, domain: null, access: null, ipTls: "acme" }));
  putCert(IP, 6);
  put("etc/shiplite/backup.json", JSON.stringify({ endpoint: "https://example.r2.test", bucket: "b", accessKeyId: "k", secretAccessKey: "s", publicKey: "spb-pub-x" }));
  put("var/lib/shiplite/backup-state.json", JSON.stringify({ lastRun: { at: new Date(Date.now() - 3_600_000).toISOString(), ok: true }, apps: {} }));
  put("usr/local/lib/shiplite/VERSION", "0.1.0\n");
  put("usr/bin/unattended-upgrade", "");
  installCloudflared(env.paths);
}

/** @param {Scenario} [s] */
async function run(s = {}) {
  const fake = fakeSystem({
    activeState: s.activeState,
    runHook: (cmd, args) => s.cmd?.[[cmd, ...args].join(" ")] ?? HEALTHY_CMD[/** @type {keyof typeof HEALTHY_CMD} */ ([cmd, ...args].join(" "))],
  });
  const sys = { ...fake.sys, now: () => new Date() };
  const checks = await runChecks({
    paths: env.paths,
    sys,
    fetch: s.fetch ?? LATEST("v0.1.0"),
    detectIp: s.detectIp ?? (async () => IP),
    cloudflare: s.cloudflare,
    interfaces: s.interfaces,
  });
  return { checks, fake, sys };
}

/** @param {import("../lib/doctor.js").Check[]} checks @param {RegExp} re */
const find = (checks, re) => {
  const hit = checks.filter((c) => re.test(c.label));
  assert.ok(hit.length > 0, `tidak ada periksa ${re}: ${checks.map((c) => c.label).join(" | ")}`);
  return hit;
};
/** @param {import("../lib/doctor.js").Check[]} checks @param {RegExp} re */
const one = (checks, re) => /** @type {import("../lib/doctor.js").Check} */ (find(checks, re)[0]);

const INSTALL = "curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash";

describe("periksa: server sehat", () => {
  it("semua baik, tanpa ✗ dan !", async () => {
    healthyFiles();
    const { checks } = await run();
    assert.deepEqual(checks.filter((c) => c.status !== "ok" && c.status !== "skip"), []);
    // DNS tidak diatur → – (bukan ✗)
    assert.equal(one(checks, /Token DNS/).status, "skip");
  });
});

describe("periksa: tanpa sambungan", () => {
  it("tanpa GitHub, Cloudflare, dan penyimpanan cadangan: 0 masalah", async () => {
    healthyFiles();
    fs.rmSync(env.paths.backupConfig);
    fs.rmSync(env.paths.backupState);
    const { checks } = await run();
    assert.match(formatChecks(checks), /1 perlu perhatian · 0 masalah$/);
    assert.deepEqual(one(checks, /^Backup belum diatur/), { status: "warn", label: "Backup belum diatur", fix: "sudo shiplite backup-setup" });
    for (const label of [/^Token DNS/, /^GitHub/]) assert.equal(one(checks, label).status, "skip");
  });

  it("penyimpanan yang diputuskan: perbaikannya memakai kunci lama", async () => {
    healthyFiles();
    writeKeptSettings(env.paths, { publicKey: generateBackupKeys().publicKey, includeEnv: true, retention: DEFAULT_RETENTION, endpoint: "https://s3.example.com", region: "auto" });
    fs.rmSync(env.paths.backupConfig);
    assert.equal(one((await run()).checks, /^Backup belum diatur/).fix, "sudo shiplite backup-setup --keep-key");
  });
});

describe("periksa: OS", () => {
  it("Ubuntu 24.04 x86_64 lolos", async () => {
    healthyFiles();
    assert.equal(one((await run()).checks, /Sistem/).status, "ok");
  });
  it("arsitektur lain ✗ tanpa perbaikan", async () => {
    healthyFiles();
    const c = one((await run({ cmd: { "uname -m": ok("aarch64\n") } })).checks, /Sistem/);
    assert.equal(c.status, "fail");
    assert.equal(c.fix, undefined);
  });
  it("Ubuntu versi lain ✗", async () => {
    healthyFiles();
    put("etc/os-release", 'VERSION_ID="22.04"\nID=ubuntu\n');
    assert.equal(one((await run()).checks, /Sistem/).status, "fail");
  });
});

describe("periksa: login root SSH", () => {
  it("permitrootlogin no ✓", async () => {
    healthyFiles();
    assert.equal(one((await run()).checks, /Login root SSH/).status, "ok");
  });
  it("selain no → ! dengan perintah bootstrap", async () => {
    healthyFiles();
    const c = one((await run({ cmd: { "sshd -T": ok("permitrootlogin yes\n") } })).checks, /Login root SSH/);
    assert.equal(c.status, "warn");
    assert.equal(c.fix, `${INSTALL} -s -- bootstrap --user <nama>`);
  });
});

describe("periksa: port 80 dan 443", () => {
  it("keduanya didengarkan ✓", async () => {
    healthyFiles();
    assert.equal(one((await run()).checks, /Port 80/).status, "ok");
  });
  it("443 tidak didengarkan ✗", async () => {
    healthyFiles();
    const c = one((await run({ cmd: { "ss -H -ltn": ok("LISTEN 0 4096 0.0.0.0:80 0.0.0.0:*\n") } })).checks, /Port 443/);
    assert.equal(c.status, "fail");
    assert.equal(c.fix, "sudo systemctl restart caddy");
  });
});

describe("periksa: firewall", () => {
  it("ufw mati ✓", async () => {
    healthyFiles();
    assert.equal(one((await run()).checks, /Firewall/).status, "ok");
  });
  it("aktif dengan 80 dan 443 diizinkan ✓", async () => {
    healthyFiles();
    const out = "Status: active\n\nTo Action From\n-- ------ ----\n22/tcp ALLOW Anywhere\n80,443/tcp ALLOW Anywhere\n80,443/tcp (v6) ALLOW Anywhere (v6)\n";
    assert.equal(one((await run({ cmd: { "ufw status": ok(out) } })).checks, /Firewall/).status, "ok");
  });
  it("aktif tanpa 443 → !", async () => {
    healthyFiles();
    const out = "Status: active\n\nTo Action From\n22/tcp ALLOW Anywhere\n80/tcp ALLOW Anywhere\n";
    const c = one((await run({ cmd: { "ufw status": ok(out) } })).checks, /Firewall/);
    assert.equal(c.status, "warn");
    assert.equal(c.fix, "sudo ufw allow 80,443/tcp");
  });
});

describe("periksa: layanan", () => {
  it("semua aktif ✓ (termasuk app@panel)", async () => {
    healthyFiles();
    const { checks } = await run();
    assert.deepEqual(find(checks, /Layanan/).map((c) => c.status), ["ok", "ok", "ok", "ok"]);
    for (const unit of ["caddy", "shiplite-agent.socket", "shiplite-admin.socket"]) assert.ok(find(checks, new RegExp(`Layanan ${unit} aktif`)), unit);
    assert.ok(find(checks, /app@panel/));
  });
  it("tanpa panel terpasang tidak ada baris app@panel, sertifikat, dan IP", async () => {
    healthyFiles();
    fs.rmSync(path.join(env.root, "etc/shiplite/panel.json"));
    const { checks } = await run();
    assert.equal(checks.some((c) => /app@panel|Sertifikat|IP publik/.test(c.label)), false);
  });
  it("caddy mati ✗ dengan restart unit", async () => {
    healthyFiles();
    const c = one((await run({ activeState: (u) => (u === "caddy" ? "failed" : "active") })).checks, /Layanan caddy/);
    assert.equal(c.status, "fail");
    assert.equal(c.fix, "sudo systemctl restart caddy");
  });
  it("app@panel mati ✗ dengan panel-deploy", async () => {
    healthyFiles();
    const c = one((await run({ activeState: (u) => (u === "app@panel" ? "inactive" : "active") })).checks, /Layanan app@panel/);
    assert.equal(c.status, "fail");
    assert.equal(c.fix, "sudo shiplite panel-deploy");
  });
});

describe("periksa: tunnel panel", () => {
  const openTunnel = () =>
    put("etc/shiplite/panel.json", JSON.stringify({ version: 3, ip: IP, ipOpen: true, domain: null, access: null, tunnel: true, ipTls: "acme" }));
  /** @param {boolean} ready metrics cloudflared + rilis terbaru */
  const metrics = (ready) =>
    /** @type {typeof fetch} */ (async (url, init) => (String(url).startsWith("http://127.0.0.1:462/") ? tunnelFetch(ready)(url, init) : LATEST("v0.1.0")(url, init)));

  it("terbuka dan hidup ✓ dengan alamatnya", async () => {
    healthyFiles();
    openTunnel();
    const c = one((await run({ fetch: metrics(true) })).checks, /Tunnel panel/);
    assert.deepEqual(c, { status: "ok", label: `Tunnel panel berjalan: https://${TUNNEL_HOST}` });
  });
  it("terbuka tapi putus ✗ dengan restart unit", async () => {
    healthyFiles();
    openTunnel();
    const c = one((await run({ fetch: metrics(false) })).checks, /Tunnel panel/);
    assert.deepEqual(c, { status: "fail", label: "Tunnel panel tidak tersambung", fix: "sudo systemctl restart shiplite-tunnel" });
  });
  it("tertutup dan cloudflared ada: tidak ada baris", async () => {
    healthyFiles();
    const { checks } = await run();
    assert.equal(checks.some((c) => /tunnel|cloudflared/i.test(c.label)), false);
  });
  it("cloudflared tidak ada: ! dengan installer", async () => {
    healthyFiles();
    fs.rmSync(env.paths.cloudflaredBin);
    const c = one((await run()).checks, /cloudflared/);
    assert.deepEqual(c, { status: "warn", label: "cloudflared belum terpasang (akses panel melalui tunnel tidak tersedia)", fix: INSTALL });
  });
  it("terbuka tapi cloudflared tidak ada: satu baris ✗ dengan installer, periksa keluar 1", async () => {
    healthyFiles();
    openTunnel();
    fs.rmSync(env.paths.cloudflaredBin);
    const { checks } = await run();
    assert.deepEqual(checks.filter((c) => /tunnel|cloudflared/i.test(c.label)), [{ status: "fail", label: "Tunnel panel tidak tersambung", fix: INSTALL }]);
    const fake = fakeSystem({ runHook: (cmd, args) => HEALTHY_CMD[/** @type {keyof typeof HEALTHY_CMD} */ ([cmd, ...args].join(" "))] });
    const sys = { ...fake.sys, now: () => new Date() };
    assert.equal(await main(["check"], { paths: env.paths, sys, fetch: LATEST("v0.1.0"), detectIp: async () => IP }), 1);
  });
});

describe("periksa: sertifikat pintu panel", () => {
  it("IP: sertifikat 6 hari ✓", async () => {
    healthyFiles();
    assert.equal(one((await run()).checks, new RegExp(`Sertifikat ${IP}`)).status, "ok");
  });
  it("IP: sertifikat 1 hari ✗ (batas > 2 hari)", async () => {
    healthyFiles();
    fs.rmSync(env.paths.caddyCertificates, { recursive: true });
    putCert(IP, 1);
    const c = one((await run()).checks, new RegExp(`Sertifikat ${IP}`));
    assert.equal(c.status, "fail");
    assert.equal(c.fix, "pastikan port 80 terbuka dari internet, lalu: sudo systemctl reload caddy");
  });
  it("IP: tanpa sertifikat ✗", async () => {
    healthyFiles();
    fs.rmSync(env.paths.caddyCertificates, { recursive: true });
    assert.equal(one((await run()).checks, new RegExp(`Sertifikat ${IP}`)).status, "fail");
  });
  it("beberapa issuer: yang paling lama berlaku dipakai", async () => {
    healthyFiles();
    fs.rmSync(env.paths.caddyCertificates, { recursive: true });
    putCert(IP, 1, "issuer-a");
    putCert(IP, 6, "issuer-b");
    assert.equal(one((await run()).checks, new RegExp(`Sertifikat ${IP}`)).status, "ok");
  });
  it("pintu IP tertutup: tidak ada cek sertifikat IP", async () => {
    healthyFiles();
    put("etc/shiplite/panel.json", JSON.stringify({ version: 2, ip: IP, ipOpen: false, domain: DOMAIN, access: null, ipTls: "acme" }));
    const { checks } = await run();
    assert.equal(checks.some((c) => c.label.includes(`Sertifikat ${IP}`)), false);
    assert.equal(one(checks, new RegExp(`Sertifikat ${DOMAIN}`)).status, "fail");
  });
  it("domain: sertifikat 60 hari ✓, tanpa → ✗ dengan perbaikan DNS", async () => {
    healthyFiles();
    put("etc/shiplite/panel.json", JSON.stringify({ version: 2, ip: IP, ipOpen: true, domain: DOMAIN, access: null, ipTls: "acme" }));
    putCert(DOMAIN, 60);
    assert.equal(one((await run()).checks, new RegExp(`Sertifikat ${DOMAIN}`)).status, "ok");
    fs.rmSync(path.join(env.paths.caddyCertificates, "acme-v02.api.letsencrypt.org-directory", DOMAIN), { recursive: true });
    const c = one((await run()).checks, new RegExp(`Sertifikat ${DOMAIN}`));
    assert.equal(c.status, "fail");
    assert.equal(c.fix, "pastikan DNS domain mengarah ke server");
  });
});

describe("periksa: IP publik", () => {
  it("sama dengan panel.json ✓", async () => {
    healthyFiles();
    assert.equal(one((await run()).checks, /IP publik/).status, "ok");
  });
  it("beda ✗ dengan panel-deploy", async () => {
    healthyFiles();
    const c = one((await run({ detectIp: async () => OTHER_IP })).checks, /IP publik/);
    assert.equal(c.status, "fail");
    assert.equal(c.fix, "sudo shiplite panel-deploy");
  });
  it("tidak bisa dideteksi (offline) → –", async () => {
    healthyFiles();
    const c = one((await run({ detectIp: async () => { throw new CloudflareError("offline", 0); } })).checks, /IP publik/);
    assert.equal(c.status, "skip");
  });
});

describe("periksa: disk", () => {
  it("sisa 48% ✓", async () => {
    healthyFiles();
    assert.equal(one((await run()).checks, /Disk/).status, "ok");
  });
  it("sisa 8% ✗", async () => {
    healthyFiles();
    const full = ok("Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 100 92 8 92% /\n");
    const c = one((await run({ cmd: { "df -P /": full } })).checks, /Disk/);
    assert.equal(c.status, "fail");
    assert.equal(c.fix, "sudo du -xh / --max-depth=2 | sort -h | tail");
  });
  it("sisa tepat 10% ✗ (harus > 10%)", async () => {
    healthyFiles();
    const edge = ok("Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 100 90 10 90% /\n");
    assert.equal(one((await run({ cmd: { "df -P /": edge } })).checks, /Disk/).status, "fail");
  });
});

describe("periksa: RAM dan swap", () => {
  const SWAP_FIX = "sudo fallocate -l 1G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile";
  it("RAM cukup dan ada swap ✓", async () => {
    healthyFiles();
    assert.equal(one((await run()).checks, /RAM/).status, "ok");
  });
  it("tanpa swap tapi RAM 2 GB ✓", async () => {
    healthyFiles();
    put("proc/meminfo", MEMINFO(2_000_000, 900_000, 0));
    assert.equal(one((await run()).checks, /RAM/).status, "ok");
  });
  it("tanpa swap dan RAM 1 GB → !", async () => {
    healthyFiles();
    put("proc/meminfo", MEMINFO(1_000_000, 500_000, 0));
    const c = one((await run()).checks, /swap/);
    assert.equal(c.status, "warn");
    assert.equal(c.fix, SWAP_FIX);
  });
  it("MemAvailable < 100 MB → !", async () => {
    healthyFiles();
    put("proc/meminfo", MEMINFO(2_000_000, 50_000, 1_000_000));
    assert.equal(one((await run()).checks, /RAM tersedia tinggal/).status, "warn");
  });
});

describe("periksa: jam server", () => {
  it("NTP tersinkron ✓", async () => {
    healthyFiles();
    assert.equal(one((await run()).checks, /Jam server/).status, "ok");
  });
  it("belum tersinkron → !", async () => {
    healthyFiles();
    const c = one((await run({ cmd: { "timedatectl show -p NTPSynchronized --value": ok("no\n") } })).checks, /Jam server/);
    assert.equal(c.status, "warn");
    assert.equal(c.fix, "sudo timedatectl set-ntp true");
  });
});

describe("periksa: pembaruan keamanan otomatis", () => {
  const LABEL = /[Pp]embaruan (keamanan )?otomatis/;
  /** @param {import("../lib/system.js").RunResult} dump */
  const check = async (dump) => one((await run({ cmd: { "apt-config dump": dump } })).checks, LABEL);
  const OK = { status: "ok", label: "Pembaruan keamanan otomatis aktif" };
  const SECURITY_FIX =
    'printf \'Unattended-Upgrade::Allowed-Origins:: "${distro_id}:${distro_codename}-security";\\nUnattended-Upgrade::Allowed-Origins:: "deb.sury.org:${distro_codename}";\\n\' | sudo tee /etc/apt/apt.conf.d/52shiplite-upgrades';
  const ON_FIX = `sudo apt-get update && sudo apt-get install -y unattended-upgrades && printf 'APT::Periodic::Update-Package-Lists "1";\\nAPT::Periodic::Unattended-Upgrade "1";\\nAPT::Periodic::Enable "1";\\n' | sudo tee /etc/apt/apt.conf.d/53shiplite-periodic && ${SECURITY_FIX}`;
  const OFF = { status: "warn", label: "Pembaruan keamanan otomatis mati", fix: ON_FIX };
  const NO_SECURITY = { status: "warn", label: "Pembaruan otomatis menyala, tetapi pembaruan keamanan tidak termasuk", fix: SECURITY_FIX };

  it("on, with the security archive → ✓", async () => {
    healthyFiles();
    assert.deepEqual(await check(aptDump()), OK);
  });

  it("switched off or never switched on → ! (the owner's choice, no failure)", async () => {
    healthyFiles();
    assert.deepEqual(await check(aptDump("0")), OFF);
    assert.deepEqual(await check(ok('APT::Architecture "amd64";\n')), OFF);
  });

  it("any interval but 0 or empty is on; APT::Periodic::Enable 0 switches everything off", async () => {
    healthyFiles();
    for (const periodic of ["7", "1d", "always"]) assert.deepEqual(await check(aptDump(periodic)), OK, periodic);
    assert.deepEqual(await check(aptDump("")), OFF);
    const dump = aptDump();
    assert.deepEqual(await check(ok(`${dump.stdout}APT::Periodic::Enable "1";\n`)), OK);
    assert.deepEqual(await check(ok(`${dump.stdout}APT::Periodic::Enable "0";\n`)), OFF);
  });

  it("switched on but the package is not installed → !", async () => {
    healthyFiles();
    fs.rmSync(path.join(env.root, "usr/bin/unattended-upgrade"));
    assert.deepEqual(await check(aptDump()), OFF);
  });

  it("on, but the security line is commented out in Ubuntu's file → !", async () => {
    healthyFiles();
    assert.deepEqual(await check(aptDump("1", ['Allowed-Origins:: "${distro_id}:${distro_codename}";', 'Allowed-Origins:: "${distro_id}:${distro_codename}-updates";'])), NO_SECURITY);
    assert.deepEqual(await check(aptDump("1", [])), NO_SECURITY);
  });

  it("the archive may be written out, and Origins-Pattern counts when it covers the security archive", async () => {
    healthyFiles();
    for (const line of [
      'Allowed-Origins:: "Ubuntu:noble-security";',
      'Origins-Pattern:: "origin=Ubuntu,archive=noble-security,label=Ubuntu";',
      'Origins-Pattern:: "origin=${distro_id},codename=${distro_codename},label=Ubuntu";',
      'Origins-Pattern:: "o=Ubuntu,a=${distro_codename}-security";',
      'Origins-Pattern:: "site=security.ubuntu.com,suite=*-security";',
    ]) {
      assert.deepEqual(await check(aptDump("1", [line])), OK, line);
    }
    for (const line of [
      'Origins-Pattern:: "origin=Debian,codename=${distro_codename},label=Debian-Security";',
      'Origins-Pattern:: "origin=Ubuntu,archive=${distro_codename}-updates";',
      'Origins-Pattern:: "origin=deb.sury.org,codename=${distro_codename}";',
      'Origins-Pattern:: "component=main";',
      'Package-Blacklist:: "noble-security";',
    ]) {
      assert.deepEqual(await check(aptDump("1", [line])), NO_SECURITY, line);
    }
  });

  it("apt-config missing, failing, or answering nothing → – (no claim)", async () => {
    healthyFiles();
    const skip = { status: "skip", label: "Pembaruan keamanan otomatis: tidak dapat diperiksa" };
    assert.deepEqual(await check({ status: 127, stdout: "", stderr: "apt-config: not found" }), skip);
    assert.deepEqual(await check(ok("")), skip);
  });

  it("the fix commands run as written and leave the placeholders for unattended-upgrades to fill in", () => {
    const root = path.join(env.root, "fix");
    const bin = path.join(root, "bin");
    fs.mkdirSync(path.join(root, "etc/apt/apt.conf.d"), { recursive: true });
    fs.mkdirSync(bin);
    // sudo: only apt-get (ignored) and tee (into the test root).
    fs.writeFileSync(path.join(bin, "sudo"), `#!/bin/sh\nif [ "$1" = tee ]; then cat > "${root}$2"; fi\n`, { mode: 0o755 });
    execFileSync("bash", ["-c", ON_FIX], { env: { PATH: `${bin}:${process.env.PATH}` } });
    const read = (/** @type {string} */ name) => fs.readFileSync(path.join(root, "etc/apt/apt.conf.d", name), "utf8");
    assert.equal(read("53shiplite-periodic"), 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\nAPT::Periodic::Enable "1";\n');
    assert.ok(!fs.existsSync(path.join(root, "etc/apt/apt.conf.d/20auto-upgrades")), "Ubuntu's file is not touched");
    assert.equal(read("52shiplite-upgrades"), 'Unattended-Upgrade::Allowed-Origins:: "${distro_id}:${distro_codename}-security";\nUnattended-Upgrade::Allowed-Origins:: "deb.sury.org:${distro_codename}";\n');
  });
});

describe("periksa: aplikasi dengan PHP lama", () => {
  const LABEL = /PHP/;
  /**
   * Registered apps, the control group of those that run, and what /proc/<pid>/exe points to.
   * @param {Record<string, string[] | null>} apps name → programs of its processes; null = not running
   * @param {Record<string, string[]>} [workers]
   * @param {string[]} [files] in the memory of every process
   */
  const scene = async (apps, workers = {}, files = []) => {
    healthyFiles();
    let pid = 100;
    /** @param {string} unit @param {string[] | null} programs */
    const block = (unit, programs) => {
      if (programs === null) return `Id=${unit}\nControlGroup=`;
      const group = `/system.slice/${unit}`;
      const pids = programs.map((program) => {
        fs.mkdirSync(path.join(env.root, "proc", String(++pid)), { recursive: true });
        fs.symlinkSync(program, path.join(env.root, "proc", String(pid), "exe"));
        put(`proc/${pid}/maps`, files.map((file) => `7f0a1c000000-7f0a1c021000 r-xp 00000000 08:01 1311    ${file}\n`).join(""));
        return pid;
      });
      put(`sys/fs/cgroup${group}/cgroup.procs`, pids.map((id) => `${id}\n`).join(""));
      return `Id=${unit}\nControlGroup=${group}`;
    };
    /** @type {string[]} */
    const units = [];
    /** @type {string[]} */
    const blocks = [];
    for (const name of Object.keys(apps).sort()) {
      createAppAccount({ paths: env.paths, sys: fakeSystem().sys }, name);
      units.push(`app@${name}.service`);
      blocks.push(block(`app@${name}.service`, apps[name] ?? null));
      for (const id of Object.keys(workers).filter((key) => key.startsWith(`${name}:`)).sort()) {
        fs.mkdirSync(path.join(env.paths.systemdDir, `app-worker@${id}.service.d`), { recursive: true });
        units.push(`app-worker@${id}.service`);
        blocks.push(block(`app-worker@${id}.service`, workers[id] ?? null));
      }
    }
    const cmd = { [`systemctl show -p Id -p ControlGroup ${units.join(" ")}`]: ok(`${blocks.join("\n\n")}\n`) };
    return (await run({ cmd })).checks.filter((c) => LABEL.test(c.label));
  };
  const FPM = "/usr/sbin/php-fpm8.4";
  const CADDY = "/usr/bin/caddy";

  it("all current: no line at all", async () => {
    assert.deepEqual(await scene({ toko: [FPM, FPM, CADDY], blog: ["/usr/sbin/php-fpm8.3"] }, { "toko:queue": ["/usr/bin/php8.4"] }), []);
  });

  it("workers count: an old PHP only in worker processes names the app once", async () => {
    const old = "/usr/bin/php8.4 (deleted)";
    assert.deepEqual(await scene({ toko: [FPM, CADDY], blog: [`${FPM} (deleted)`] }, { "toko:queue": [old], "toko:mail": [old], "blog:queue": [old] }), [
      { status: "warn", label: "Aplikasi blog masih memakai PHP lama", fix: "sudo shiplite restart blog" },
      { status: "warn", label: "Aplikasi toko masih memakai PHP lama", fix: "sudo shiplite restart toko" },
    ]);
  });

  it("no PHP apps (none running, none PHP) → no line", async () => {
    assert.deepEqual(await scene({ api: ["/opt/runtimes/node/24/bin/node (deleted)"], mati: null }), []);
  });

  it("a PHP program replaced on disk: the app is named with its restart command", async () => {
    const checks = await scene({ toko: [`${FPM} (deleted)`, FPM, `${CADDY} (deleted)`], blog: [FPM], kedai: [CADDY, "/usr/bin/php8.3 (deleted)"] });
    assert.deepEqual(checks, [
      { status: "warn", label: "Aplikasi kedai masih memakai PHP lama", fix: "sudo shiplite restart kedai" },
      { status: "warn", label: "Aplikasi toko masih memakai PHP lama", fix: "sudo shiplite restart toko" },
    ]);
  });

  it("only an extension was replaced on disk: named as well", async () => {
    assert.deepEqual(await scene({ toko: [FPM] }, {}, ["/usr/lib/php/20240924/redis.so (deleted)"]), [
      { status: "warn", label: "Aplikasi toko masih memakai PHP lama", fix: "sudo shiplite restart toko" },
    ]);
  });

  it("a process that ended meanwhile is skipped", async () => {
    healthyFiles();
    createAppAccount({ paths: env.paths, sys: fakeSystem().sys }, "toko");
    put("sys/fs/cgroup/system.slice/app@toko.service/cgroup.procs", "999\n");
    const cmd = { "systemctl show -p Id -p ControlGroup app@toko.service": ok("Id=app@toko.service\nControlGroup=/system.slice/app@toko.service\n") };
    const { checks } = await run({ cmd });
    assert.deepEqual(checks.filter((c) => LABEL.test(c.label) || /tidak dapat dicek/.test(c.label)), []);
  });
});

describe("periksa: backup", () => {
  it("backup terakhir 1 jam lalu ✓", async () => {
    healthyFiles();
    assert.equal(one((await run()).checks, /Backup/).status, "ok");
  });
  it("belum diatur → ! backup-setup", async () => {
    healthyFiles();
    fs.rmSync(path.join(env.root, "etc/shiplite/backup.json"));
    const c = one((await run()).checks, /Backup/);
    assert.equal(c.status, "warn");
    assert.equal(c.fix, "sudo shiplite backup-setup");
  });
  it("terakhir 50 jam lalu → ! backup-now", async () => {
    healthyFiles();
    put("var/lib/shiplite/backup-state.json", JSON.stringify({ lastRun: { at: new Date(Date.now() - 50 * 3_600_000).toISOString(), ok: true }, apps: {} }));
    const c = one((await run()).checks, /Backup/);
    assert.equal(c.status, "warn");
    assert.equal(c.fix, "sudo shiplite backup-now");
  });
  it("terakhir gagal → !", async () => {
    healthyFiles();
    put("var/lib/shiplite/backup-state.json", JSON.stringify({ lastRun: { at: new Date().toISOString(), ok: false }, apps: {} }));
    assert.equal(one((await run()).checks, /Backup/).status, "warn");
  });
});

describe("periksa: token DNS", () => {
  const dns = () => put("etc/shiplite/dns.json", JSON.stringify({ apiToken: "tok", originIp: IP }));
  it("tidak diatur → –", async () => {
    healthyFiles();
    assert.equal(one((await run()).checks, /Token DNS/).status, "skip");
  });
  it("token masih melihat zone ✓ (hanya GET listZones)", async () => {
    healthyFiles();
    dns();
    const cf = fakeCloudflare();
    assert.equal(one((await run({ cloudflare: cf.factory })).checks, /Token DNS/).status, "ok");
    assert.deepEqual(cf.calls, ["listZones"]);
  });
  it("token ditolak ✗", async () => {
    healthyFiles();
    dns();
    const cf = fakeCloudflare({ down: true, downMessage: "Cloudflare menolak GET (403)" });
    const c = one((await run({ cloudflare: cf.factory })).checks, /Token DNS/);
    assert.equal(c.status, "fail");
    assert.equal(c.fix, "sudo shiplite dns-setup");
  });
  it("tidak ada zone ✗", async () => {
    healthyFiles();
    dns();
    const cf = fakeCloudflare({ zones: [] });
    assert.equal(one((await run({ cloudflare: cf.factory })).checks, /Token DNS/).status, "fail");
  });
});

describe("periksa: versi", () => {
  it("rilis terbaru sama ✓", async () => {
    healthyFiles();
    assert.equal(one((await run()).checks, /Versi/).status, "ok");
  });
  it("rilis lebih baru → ! dengan installer", async () => {
    healthyFiles();
    const c = one((await run({ fetch: LATEST("v0.2.0") })).checks, /Versi|versi baru/);
    assert.equal(c.status, "warn");
    assert.equal(c.fix, INSTALL);
  });
  it("0.10.0 lebih baru dari 0.9.0 (bandingkan angka)", async () => {
    healthyFiles();
    put("usr/local/lib/shiplite/VERSION", "0.9.0\n");
    assert.equal(one((await run({ fetch: LATEST("v0.10.0") })).checks, /Versi|versi baru/).status, "warn");
  });
  it("offline → – bukan ✗; HTTP 403 juga –", async () => {
    healthyFiles();
    const offline = /** @type {typeof fetch} */ (async () => { throw new TypeError("fetch failed"); });
    assert.equal(one((await run({ fetch: offline })).checks, /Versi/).status, "skip");
    const limited = /** @type {typeof fetch} */ (async () => new Response("{}", { status: 403 }));
    assert.equal(one((await run({ fetch: limited })).checks, /Versi/).status, "skip");
  });
  it("hanya GET ke GitHub", async () => {
    healthyFiles();
    /** @type {string[]} */
    const seen = [];
    const spy = /** @type {typeof fetch} */ (async (url, init) => {
      seen.push(`${init?.method} ${String(url)}`);
      return new Response(JSON.stringify({ tag_name: "v0.1.0" }));
    });
    await run({ fetch: spy });
    assert.deepEqual(seen, ["GET https://api.github.com/repos/dodi345/shiplite/releases/latest"]);
  });
});

describe("periksa: database", () => {
  const LABEL = /[Dd]atabase|PostgreSQL|MariaDB/;
  const CLOSED = "port itu harus ditutup oleh firewall; lebih aman: ";
  /** A server where these programs listen. @param {[address: string, port: number, program: string][]} listen @param {Scenario} [s] */
  const scene = async (listen, s = {}) => {
    healthyFiles();
    const lines = (/** @type {typeof listen} */ found, /** @type {boolean} */ named) =>
      found.map(([address, port, program]) => `LISTEN 0 4096 ${address}:${port} 0.0.0.0:*${named ? ` users:(("${program}",pid=7,fd=5))` : ""}\n`).join("");
    const cmd = {
      "ss -H -ltn": ok(SS.stdout + lines(listen, false)),
      ...Object.fromEntries([3306, 5432, 33060].map((port) => [`ss -Hltnp sport = :${port}`, ok(lines(listen.filter((item) => item[1] === port), true))])),
      ...s.cmd,
    };
    const { checks, fake } = await run({ ...s, cmd });
    return { checks: checks.filter((c) => LABEL.test(c.label)), fake };
  };
  const created = (/** @type {string} */ engine, /** @type {number} */ port, id = "dtoko0001") =>
    /** @type {any} */ ({ id, name: engine, origin: "created", connection: { engine, host: "127.0.0.1", port, database: "toko", user: `u_${id}`, password: "x", tls: "off", ca: null, options: "" }, backup: false, connectionLimit: 15, createdAt: "2026-12-24T00:00:00.000Z", links: [], previous: [], pending: null });
  const store = (/** @type {any[]} */ ...databases) => updateDatabases({ paths: env.paths, sys: fakeSystem().sys }, () => databases);

  it("no line on a server without databases, also when something listens on this server only", async () => {
    const { checks, fake } = await scene([["127.0.0.1", 5432, "postgres"], ["[::1]", 5432, "postgres"], ["127.0.0.53%lo", 3306, "x"], ["[::ffff:127.0.0.1]", 3306, "x"], ["0.0.0.0", 54321, "x"]]);
    assert.deepEqual(checks, []);
    assert.ok(!fake.calls.some((call) => call.startsWith("ss -Hltnp")));
  });

  it("services in use must run", async () => {
    await store(created("postgres", 5432), created("mariadb", 3306, "dblog0001"));
    const { checks } = await scene([["127.0.0.1", 5432, "postgres"]], { activeState: (unit) => (unit === "mariadb.service" ? "failed" : "active") });
    assert.deepEqual(checks, [
      { status: "ok", label: "Layanan PostgreSQL berjalan" },
      { status: "fail", label: "Layanan MariaDB tidak berjalan (failed)", fix: "sudo systemctl restart mariadb.service" },
      { status: "ok", label: "Port database hanya dapat dihubungi dari dalam server" },
    ]);
  });

  it("a port on all addresses fails, whoever opened it, and says that only a firewall keeps it closed", async () => {
    const fix = (/** @type {string} */ how) => `${CLOSED}${how}`;
    const { checks } = await scene([["0.0.0.0", 5432, "docker-proxy"], ["[::]", 5432, "docker-proxy"], ["*", 3306, "mariadbd"], ["*", 33060, "mysqld"]]);
    assert.deepEqual(checks, [
      { status: "fail", label: "Port database 3306 mendengarkan di semua alamat (mariadbd)", fix: fix("isi bind-address = 127.0.0.1 di pengaturan MariaDB (/etc/mysql), lalu: sudo systemctl restart mariadb") },
      { status: "fail", label: "Port database 5432 mendengarkan di semua alamat (docker-proxy)", fix: fix("buat ulang container-nya dengan port 127.0.0.1:5432:<port di dalam container>; ufw tidak menutup port dari Docker") },
      { status: "fail", label: "Port database 33060 mendengarkan di semua alamat (mysqld)", fix: fix("isi mysqlx-bind-address = 127.0.0.1 di pengaturan MySQL (/etc/mysql), lalu: sudo systemctl restart mysql") },
    ]);
  });

  it("a private address needs attention: many providers map a public one onto it; those of Docker's bridges do not", async () => {
    const interfaces = () => /** @type {any} */ ({
      eth0: [{ address: "10.0.0.4" }, { address: "fd00::4" }], docker0: [{ address: "172.17.0.1" }], "br-0123456789ab": [{ address: "172.18.0.1" }], docker_gwbridge: [{ address: "172.19.0.1" }],
      // Made by the owner, not by Docker.
      "br-lan": [{ address: "192.168.1.1" }],
    });
    assert.deepEqual((await scene([["172.17.0.1", 5432, "postgres"], ["172.18.0.1", 3306, "mariadbd"], ["172.19.0.1%docker_gwbridge", 33060, "x"], ["[::ffff:172.17.0.1]", 3306, "x"]], { interfaces })).checks, []);
    const fix = (/** @type {string} */ how) => `tutup port itu di firewall penyedia server jika IP publik diteruskan ke alamat itu; atau ${how}`;
    const { checks } = await scene([["172.17.0.1", 5432, "postgres"], ["10.0.0.4", 5432, "postgres"], ["[fd00::4]", 3306, "mariadbd"], ["192.168.1.1", 33060, "x"]], { interfaces });
    assert.deepEqual(checks, [
      { status: "warn", label: "Port database 3306 mendengarkan di alamat jaringan pribadi fd00::4 (mariadbd)", fix: fix("isi bind-address = 127.0.0.1 di pengaturan MariaDB (/etc/mysql), lalu: sudo systemctl restart mariadb") },
      { status: "warn", label: "Port database 5432 mendengarkan di alamat jaringan pribadi 10.0.0.4 (postgres)", fix: fix("isi listen_addresses = 'localhost' di postgresql.conf, lalu: sudo systemctl restart postgresql") },
      { status: "warn", label: "Port database 33060 mendengarkan di alamat jaringan pribadi 192.168.1.1 (x)", fix: fix("atur program yang memakai port itu agar hanya mendengarkan di 127.0.0.1") },
    ]);
    // Also link-local addresses and those between a provider and its customers.
    for (const [address, status] of [[[100, 100, 0, 7].join("."), "warn"], [[100, 128, 0, 7].join("."), "fail"], [`${[169, 254, 3, 4].join(".")}%eth0`, "warn"], ["[fe80::1]%eth0", "warn"], ["[::ffff:10.0.0.4]", "warn"], [`[::ffff:${[100, 100, 0, 7].join(".")}]`, "warn"], ["[::ffff:203.0.113.10]", "fail"]]) {
      assert.deepEqual((await scene([[String(address), 5432, "x"]], { interfaces })).checks.map((check) => check.status), [status], address);
    }
    // The worst one counts.
    assert.equal((await scene([["10.0.0.4", 5432, "x"], ["203.0.113.10", 5432, "x"]], { interfaces })).checks[0]?.status, "fail");
  });

  it("an address of its own on the internet counts too, and a program without a name", async () => {
    const { checks } = await scene([["127.0.0.1", 5432, "postgres"], ["203.0.113.10", 5432, "postgres"], ["[2001:db8::7]", 3306, "x"]], { cmd: { "ss -Hltnp sport = :3306": { status: 1, stdout: "", stderr: "" } } });
    assert.deepEqual(checks, [
      { status: "fail", label: "Port database 3306 mendengarkan di alamat publik 2001:db8::7", fix: `${CLOSED}atur program yang memakai port itu agar hanya mendengarkan di 127.0.0.1` },
      { status: "fail", label: "Port database 5432 mendengarkan di alamat publik 203.0.113.10 (postgres)", fix: `${CLOSED}isi listen_addresses = 'localhost' di postgresql.conf, lalu: sudo systemctl restart postgresql` },
    ]);
  });
});

describe("periksa: ketahanan dan baca-saja", () => {
  it("satu cek yang melempar tidak menghentikan cek lain", async () => {
    healthyFiles();
    const { checks } = await run({ cmd: { "df -P /": /** @type {any} */ ({ status: 0, get stdout() { throw new Error("df meledak"); } }) } });
    assert.ok(checks.length > 10);
    assert.equal(one(checks, /Disk/).status, "skip");
    assert.equal(one(checks, /Port 80/).status, "ok");
  });
  it("panel.json rusak → ✗ tanpa stack trace, cek lain tetap jalan", async () => {
    healthyFiles();
    put("etc/shiplite/panel.json", "{bukan json");
    const { checks } = await run();
    assert.equal(one(checks, /Panel:/).status, "fail");
    assert.equal(one(checks, /Disk/).status, "ok");
  });
  it("hanya perintah baca-saja yang dijalankan, file tidak berubah", async () => {
    healthyFiles();
    const snapshot = () => execFileSync("find", [env.root, "-type", "f", "-printf", "%p %s %T@\\n"]).toString();
    const before = snapshot();
    const { fake } = await run();
    const allowed = [/^sshd -T$/, /^ss -H -ltn$/, /^ufw status$/, /^systemctl is-active [\w@.-]+$/, /^df -P \/$/, /^timedatectl show -p NTPSynchronized --value$/, /^uname -m$/, /^apt-config dump$/, /^systemctl show -p Id -p ControlGroup( app(-worker)?@[\w:-]+\.service)+$/];
    for (const call of fake.calls) assert.ok(allowed.some((re) => re.test(call)), `perintah tidak diizinkan: ${call}`);
    assert.equal(snapshot(), before);
  });
});

describe("formatChecks", () => {
  it("persis: judul, indentasi, baris perbaiki, baris kosong, ringkasan", () => {
    const out = formatChecks([
      { status: "ok", label: "Disk sisa 48%" },
      { status: "warn", label: "Jam server belum tersinkron", fix: "sudo timedatectl set-ntp true" },
      { status: "fail", label: "Port 443 tidak didengarkan", fix: "sudo systemctl restart caddy" },
      { status: "skip", label: "Token DNS tidak diatur" },
      { status: "ok", label: "Layanan caddy aktif" },
    ]);
    assert.equal(
      out,
      [
        "Periksa server",
        "  ✓ Disk sisa 48%",
        "  ! Jam server belum tersinkron",
        "      perbaiki: sudo timedatectl set-ntp true",
        "  ✗ Port 443 tidak didengarkan",
        "      perbaiki: sudo systemctl restart caddy",
        "  – Token DNS tidak diatur",
        "  ✓ Layanan caddy aktif",
        "",
        "2 baik · 1 perlu perhatian · 1 masalah",
      ].join("\n"),
    );
  });
});

describe("shiplite check (CLI)", () => {
  /** @param {Scenario} s */
  const cli = async (s = {}) => {
    const fake = fakeSystem({ runHook: (cmd, args) => s.cmd?.[[cmd, ...args].join(" ")] ?? HEALTHY_CMD[/** @type {keyof typeof HEALTHY_CMD} */ ([cmd, ...args].join(" "))] });
    const sys = { ...fake.sys, now: () => new Date() };
    const code = await main(["check"], { paths: env.paths, sys, fetch: s.fetch ?? LATEST("v0.1.0"), detectIp: async () => IP });
    return { code, out: fake.logs.join("\n") };
  };
  it("exit 0 kalau tidak ada ✗ (! dan – tidak menggagalkan)", async () => {
    healthyFiles();
    const { code, out } = await cli({ cmd: { "sshd -T": ok("permitrootlogin yes\n") } });
    assert.equal(code, 0);
    assert.match(out, /^Periksa server\n/);
    assert.match(out, /\n\d+ baik · 1 perlu perhatian · 0 masalah$/);
  });
  it("still answers to its old name, which the help no longer shows", async () => {
    healthyFiles();
    const { sys, logs } = fakeSystem();
    assert.equal(await main(["periksa"], { paths: env.paths, sys: { ...sys, now: () => new Date() }, fetch: LATEST("v0.1.0"), detectIp: async () => IP }), 1);
    assert.match(logs.join("\n"), /^Periksa server\n/);
    assert.match(USAGE, /^ {2}check /m);
    assert.doesNotMatch(USAGE, /^ {2}periksa/m);
  });
  it("exit 1 kalau ada ✗", async () => {
    healthyFiles();
    const { code, out } = await cli({ cmd: { "ss -H -ltn": ok("") } });
    assert.equal(code, 1);
    assert.match(out, /  ✗ Port 80 dan 443 tidak didengarkan\n      perbaiki: sudo systemctl restart caddy/);
  });
});

describe("runNamedChecks dan versionInfo", () => {
  /** Server sehat dengan jam beku, supaya dua run memberi hasil yang sama. */
  function context() {
    const fake = fakeSystem({ runHook: (cmd, args) => HEALTHY_CMD[/** @type {keyof typeof HEALTHY_CMD} */ ([cmd, ...args].join(" "))] });
    const now = new Date();
    return { paths: env.paths, sys: { ...fake.sys, now: () => now }, fetch: LATEST("v0.1.0"), detectIp: async () => IP };
  }

  it("setiap cek bernama; isinya sama dengan runChecks", async () => {
    healthyFiles();
    const named = await runNamedChecks(context());
    assert.deepEqual(named.map((n) => n.check), await runChecks(context()));
    assert.deepEqual(
      [...new Set(named.map((n) => n.name))],
      ["Sistem", "Login root SSH", "Port 80 dan 443", "Firewall", "Layanan", "Sertifikat", "IP publik", "Disk", "RAM", "Jam server", "Pembaruan otomatis", "Backup", "Token DNS", "GitHub", "Versi"],
    );
    assert.equal(named.filter((n) => n.name === "Layanan").length, 4);
  });

  it("release folders: a live static site with an unreadable deploy.json is right at 0755; wrong rights are named", async (t) => {
    healthyFiles();
    const site = { name: "situs", type: "static", domains: ["situs.example.com"], package: ["index.html"], root: "." };
    for (const [manifest, files] of /** @type {[Record<string, unknown>, Record<string, string>][]} */ ([[site, { "index.html": "x" }], [nodeManifest("layanan"), NODE_FILES]])) {
      const name = String(manifest.name);
      createAppAccount({ paths: env.paths, sys: fakeSystem().sys }, name);
      await deploy({ paths: env.paths, sys: fakeSystem().sys, name, sha: "a".repeat(40), archive: makeArchive(env.root, manifest, files), healthTimeoutMs: 5_000, stableMs: 0 });
    }
    const [situs, layanan] = [appPaths(env.paths, "situs"), appPaths(env.paths, "layanan")];
    fs.writeFileSync(path.join(situs.current, "deploy.json"), "{rusak");
    // The check runs only as root and wants root as the owner; the test's folders belong to the user who runs it.
    const realStat = fs.statSync;
    t.mock.method(/** @type {any} */ (process), "getuid", () => 0);
    t.mock.method(fs, "statSync", (/** @type {string} */ file, /** @type {any} */ options) => {
      const stat = realStat(file, options);
      if (stat !== undefined && (file === situs.releases || file === layanan.releases)) stat.uid = 0;
      return stat;
    });
    const folders = async () => (await runNamedChecks(context())).filter((n) => n.name === "Folder app").map((n) => n.check.label);

    assert.deepEqual(await folders(), []);
    fs.chmodSync(layanan.releases, 0o755);
    fs.chmodSync(situs.releases, 0o750);
    const wrong = await folders();
    assert.equal(wrong.length, 2);
    for (const app of [situs, layanan]) assert.ok(wrong.some((label) => label.includes(app.releases)), app.releases);
  });

  it("panel.json rusak → cek bernama Panel", async () => {
    healthyFiles();
    put("etc/shiplite/panel.json", "{");
    const named = await runNamedChecks(context());
    assert.equal(named[0]?.name, "Panel");
    assert.equal(named[0]?.check.status, "fail");
  });

  it("versi, commit, dan rilis terbaru", async () => {
    put("usr/local/lib/shiplite/VERSION", "0.1.0\n");
    put("usr/local/lib/shiplite/COMMIT", "a1b2c3d4\n");
    assert.deepEqual(await versionInfo({ ...context(), fetch: LATEST("v0.2.0") }), { version: "0.1.0", commit: "a1b2c3d4", latest: "0.2.0" });
  });

  it("checkout dev → null; GitHub gagal → latest null tanpa melempar", async () => {
    const down = /** @type {typeof fetch} */ (
      async () => {
        throw new Error("ENOTFOUND");
      }
    );
    assert.deepEqual(await versionInfo({ ...context(), fetch: down }), { version: null, commit: null, latest: null });
    const limited = /** @type {typeof fetch} */ (async () => new Response("{}", { status: 403 }));
    assert.equal((await versionInfo({ ...context(), fetch: limited })).latest, null);
  });
});
