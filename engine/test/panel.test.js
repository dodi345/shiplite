// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { main } from "../lib/cli.js";
import { CloudflareError } from "../lib/cloudflare.js";
import { deploy } from "../lib/deploy.js";
import { writeDnsConfig } from "../lib/dns.js";
import {
  normalizeTeamDomain,
  panelDoorsView,
  publicInterfaceIp,
  readPanelState,
  renderPanelGlobal,
  renderPanelSite,
  setPanelAccess,
  setPanelDomain,
  setPanelIpDoor,
  setPanelTunnel,
} from "../lib/panel.js";
import { appPaths, isRegistered, readActiveManifest, readState } from "../lib/registry.js";
import {
  createTestEnv,
  fakeCloudflare,
  fakeSystem,
  holdLock,
  installPanelBundle,
  makeArchive,
  NODE_FILES,
  nodeManifest,
  PANEL_COMMIT,
  PANEL_TEMPLATE,
} from "./helpers.js";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
const COMMIT2 = "b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0a1";
const IP = "203.0.113.10";
const IP2 = "203.0.113.20";
const AUD = "aud-uji-0123456789abcdef";
const SSH_ONLY =
  "! IP publik tidak diketahui: panel hanya dapat dibuka melalui SSH tunnel (ssh -L 4600:127.0.0.1:4600 <user>@<server>, lalu http://localhost:4600)";
const LOCKED =
  "! Semua akses panel dari internet dinonaktifkan. Gunakan SSH tunnel: ssh -L 4600:127.0.0.1:4600 <user>@<server>, lalu http://localhost:4600";
const TUNNEL_DOWN = "! Tunnel panel tidak berjalan. Periksa: sudo shiplite check, atau aktifkan akses melalui alamat IP: sudo shiplite panel-ip on";
const TUNNEL_CLOSED = { tunnel: false, tunnelMetrics: "http://127.0.0.1:462" };

// Teks situs persis (rancangan Task 7).
// Only the upload of an SQL file may be larger. Exactly one of the two applies to a request: both together would be 64 KB.
const UPLOAD_ROUTE = String.raw`method POST
vars_regexp {http.request.uri} ^/api/databases/d[a-z0-9]{8}/import/upload$`;
const BODY_LIMITS = `\t@upload {
\t\t${UPLOAD_ROUTE.replace("\n", "\n\t\t")}
\t}
\t@notUpload not {
\t\t${UPLOAD_ROUTE.replace("\n", "\n\t\t")}
\t}
\trequest_body @upload {
\t\tmax_size 110MB
\t}
\trequest_body @notUpload {
\t\tmax_size 64KB
\t}
`;
const SITE_DOMAIN_IP = `# Shiplite: pintu masuk panel, dibuat otomatis oleh \`shiplite panel-deploy\`. Jangan diedit manual.
panel.example.com {
\tencode zstd gzip
\theader -Server
${BODY_LIMITS}\treverse_proxy 127.0.0.1:4600 {
\t\theader_up X-Real-IP {client_ip}
\t\theader_up X-Shiplite-Entry domain
\t}
}

https://203.0.113.10 {
\ttls {
\t\tissuer acme {
\t\t\tprofile shortlived
\t\t}
\t}
\tencode zstd gzip
\theader -Server
${BODY_LIMITS}\treverse_proxy 127.0.0.1:4600 {
\t\theader_up X-Real-IP {client_ip}
\t\theader_up X-Shiplite-Entry ip
\t}
}
`;
const SITE_IP = `# Shiplite: pintu masuk panel, dibuat otomatis oleh \`shiplite panel-deploy\`. Jangan diedit manual.
https://203.0.113.10 {
\ttls {
\t\tissuer acme {
\t\t\tprofile shortlived
\t\t}
\t}
\tencode zstd gzip
\theader -Server
${BODY_LIMITS}\treverse_proxy 127.0.0.1:4600 {
\t\theader_up X-Real-IP {client_ip}
\t\theader_up X-Shiplite-Entry ip
\t}
}
`;
const SITE_DOMAIN = `# Shiplite: pintu masuk panel, dibuat otomatis oleh \`shiplite panel-deploy\`. Jangan diedit manual.
panel.example.com {
\tencode zstd gzip
\theader -Server
${BODY_LIMITS}\treverse_proxy 127.0.0.1:4600 {
\t\theader_up X-Real-IP {client_ip}
\t\theader_up X-Shiplite-Entry domain
\t}
}
`;
const SITE_IP_INTERNAL = `# Shiplite: pintu masuk panel, dibuat otomatis oleh \`shiplite panel-deploy\`. Jangan diedit manual.
https://203.0.113.10 {
\ttls internal
\tencode zstd gzip
\theader -Server
${BODY_LIMITS}\treverse_proxy 127.0.0.1:4600 {
\t\theader_up X-Real-IP {client_ip}
\t\theader_up X-Shiplite-Entry ip
\t}
}
`;
const BLOCK_TUNNEL = `http://:461 {
\tbind 127.0.0.1
\tencode zstd gzip
\theader -Server
${BODY_LIMITS}\treverse_proxy 127.0.0.1:4600 {
\t\theader_up X-Real-IP {header.Cf-Connecting-IP}
\t\theader_up X-Shiplite-Entry tunnel
\t}
}
`;
const SITE_TUNNEL = `# Shiplite: pintu masuk panel, dibuat otomatis oleh \`shiplite panel-deploy\`. Jangan diedit manual.
${BLOCK_TUNNEL}`;

// Satu jam palsu per test: deploy berurutan tidak jatuh di detik yang sama (nama release memuat cap waktu).
/** @type {ReturnType<typeof fakeSystem>} */
let clock;

beforeEach(() => {
  env = createTestEnv();
  clock = fakeSystem();
});
afterEach(() => env.cleanup());

/** Mulai ulang dengan server kosong di tengah test. */
function freshServer() {
  env.cleanup();
  env = createTestEnv();
}

const files = () => {
  const app = appPaths(env.paths, "panel");
  return {
    state: env.paths.panelConfig,
    doors: path.join(app.shared, "doors.json"),
    site: env.paths.panelSite,
    global: env.paths.panelGlobal,
    legacySite: app.site,
    env: app.env,
  };
};

/** @param {string} file */
const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
const state = () => JSON.parse(fs.readFileSync(env.paths.panelConfig, "utf8"));
const doors = () => JSON.parse(fs.readFileSync(files().doors, "utf8"));
/** Isi semua file yang dikelola panel-deploy (null = tidak ada). */
const snapshot = () => Object.fromEntries(Object.entries(files()).map(([k, f]) => [k, read(f)]));

const detectOk = async () => IP;
const detectFail = async () => {
  throw new CloudflareError("IP publik tidak dapat dideteksi: connect ETIMEDOUT", 0);
};

const HOST = "abc-def.trycloudflare.com";
const UNIT = "shiplite-tunnel.service";
const START = `systemctl enable --now ${UNIT}`;
const STOP = `systemctl disable --now ${UNIT}`;
const noTunnel = /** @type {typeof fetch} */ (
  async () => {
    throw new TypeError("fetch failed");
  }
);
const liveTunnel = /** @type {typeof fetch} */ (
  async (url) => new Response(String(url).endsWith("/ready") ? "{}" : JSON.stringify({ hostname: HOST }), { status: 200 })
);

/** Paket cloudflared + unit tunnel terpasang (seperti install.sh). */
function installCloudflared() {
  fs.mkdirSync(path.dirname(env.paths.cloudflaredBin), { recursive: true });
  fs.writeFileSync(env.paths.cloudflaredBin, "");
  fs.mkdirSync(env.paths.systemdDir, { recursive: true });
  fs.writeFileSync(path.join(env.paths.systemdDir, UNIT), "");
}

/** @param {{ calls: string[] }} fake */
const tunnelCalls = (fake) => fake.calls.filter((c) => c.includes("shiplite-tunnel"));

/** @type {(match: string) => import("./helpers.js").FakeOptions} perintah yang memuat `match` gagal */
const failing = (match) => ({
  runHook: (cmd, args) => ([cmd, ...args].join(" ").includes(match) ? { status: 1, stdout: "", stderr: "gagal uji" } : undefined),
});

/**
 * @typedef {object} RunOptions
 * @property {(() => Promise<string>) | null} [detectIp] null = deteksi bawaan (cdn-cgi/trace lewat fetch)
 * @property {import("../lib/panel.js").PanelContext["networkInterfaces"]} [networkInterfaces] default: tidak ada
 * @property {Record<string, string>} [env]
 * @property {boolean} [caddyValid]
 * @property {ReturnType<typeof fakeCloudflare>} [cf]
 * @property {import("../lib/dns-wait.js").NameServers} [nameServers]
 * @property {typeof fetch} [fetch] server metrics cloudflared (default: tidak menjawab)
 * @property {number} [tunnelWaitMs]
 * @property {import("./helpers.js").FakeOptions} [system] opsi fakeSystem lain (mis. activeState)
 */

/** @param {RunOptions} [opts] */
function context(opts = {}) {
  const fake = fakeSystem({ ...(opts.system ?? {}), ...(opts.caddyValid === undefined ? {} : { caddyValid: opts.caddyValid }) });
  fake.sys.now = clock.sys.now;
  return {
    fake,
    ctx: {
      paths: env.paths,
      sys: fake.sys,
      ...(opts.detectIp === null ? {} : { detectIp: opts.detectIp ?? detectOk }),
      networkInterfaces: opts.networkInterfaces ?? (() => ({})),
      env: opts.env ?? {},
      fetch: opts.fetch ?? noTunnel,
      tunnelWaitMs: opts.tunnelWaitMs ?? 0,
      ...(opts.cf ? { cloudflare: opts.cf.factory } : {}),
      ...(opts.nameServers ? { nameServers: opts.nameServers } : {}),
    },
  };
}

/**
 * @param {string[]} args
 * @param {RunOptions} [opts]
 */
async function run(args, opts = {}) {
  const { fake, ctx } = context(opts);
  const code = await main(args, ctx);
  return { code, out: fake.logs.join("\n"), fake };
}

/** Server lama (Shiplite 0.1.0): panel terdaftar + key deploy, .env lama, release dengan domain, panel.json {domain}. */
async function legacyServer() {
  const sys = () => {
    const fake = fakeSystem();
    fake.sys.now = clock.sys.now;
    return fake.sys;
  };
  assert.equal(await main(["register", "panel"], { paths: env.paths, sys: sys() }), 0);
  assert.equal(await main(["register", "words"], { paths: env.paths, sys: sys() }), 0);
  const app = appPaths(env.paths, "panel");
  fs.writeFileSync(
    app.env,
    "PANEL_ORIGIN=https://panel.example.com\nCF_ACCESS_TEAM_DOMAIN=tim.cloudflareaccess.com\nCF_ACCESS_AUD=abc123\nPANEL_INSECURE_DEV=0\nTELEGRAM_BOT_TOKEN=rahasia\n",
  );
  const archive = makeArchive(env.root, nodeManifest("panel", { domains: ["panel.example.com"], port: 4600 }), NODE_FILES);
  await deploy({ paths: env.paths, sys: sys(), name: "panel", sha: "abcdef1", archive, stableMs: 0 });
  fs.mkdirSync(path.dirname(env.paths.panelConfig), { recursive: true });
  fs.writeFileSync(env.paths.panelConfig, `${JSON.stringify({ domain: "panel.example.com" }, null, 2)}\n`);
  assert.match(read(app.site) ?? "", /panel\.example\.com \{/);
  assert.match(read(env.paths.deployAuthorizedKeys) ?? "", / deploy-panel$/m);
}

describe("sudo shiplite panel-deploy", () => {
  it("server baru: panel-deploy tanpa opsi => terdaftar tanpa key deploy, anggota platform-agent, IP terdeteksi, pintu IP terbuka, doors.json 0640 root:app-panel, _panel.caddy + default_sni, panel.json version 3", async () => {
    installPanelBundle(env.paths);
    const r = await run(["panel-deploy"]);
    assert.equal(r.code, 0, r.out);
    const f = files();

    assert.ok(isRegistered(env.paths, "panel"));
    assert.ok(!(read(env.paths.deployAuthorizedKeys) ?? "").includes("deploy-panel"), "tanpa kunci deployment GitHub");
    assert.ok(!r.fake.calls.some((c) => c.startsWith("ssh-keygen")), r.fake.calls.join("\n"));
    assert.ok(r.fake.calls.includes("usermod -aG platform-agent app-panel"), r.fake.calls.join("\n"));
    // Panel yang sudah jalan baru mendapat grupnya setelah di-restart, jadi grup harus diberikan sebelum itu.
    const joined = r.fake.calls.indexOf("usermod -aG platform-admin app-panel");
    assert.ok(joined !== -1 && joined < r.fake.calls.indexOf("systemctl restart app@panel.service"), r.fake.calls.join("\n"));

    assert.deepEqual(state(), { version: 3, ip: IP, ipOpen: true, domain: null, access: null, tunnel: false, ipTls: "acme" });
    assert.equal(fs.statSync(f.state).mode & 0o777, 0o600);
    assert.deepEqual(doors(), { ip: IP, ipOpen: true, domain: null, access: null, ...TUNNEL_CLOSED });
    assert.equal(fs.statSync(f.doors).mode & 0o777, 0o640);
    assert.ok(
      r.fake.calls.some((c) => /^chown root:app-panel \S*\/srv\/apps\/panel\/shared\/doors\.json/.test(c)),
      r.fake.calls.join("\n"),
    );

    assert.equal(read(f.site), SITE_IP);
    assert.equal(read(f.global), `default_sni ${IP}\n`);
    assert.equal(read(f.legacySite), null);
    assert.ok(r.fake.calls.includes(`caddy validate --config ${env.paths.caddyfile} --adapter caddyfile`));
    assert.ok(r.fake.calls.includes("systemctl reload caddy"));

    assert.match(read(f.env) ?? "", new RegExp(`^PANEL_DOORS_FILE=${f.doors.replaceAll(".", "\\.")}$`, "m"));
    const app = appPaths(env.paths, "panel");
    const deployed = readState(app, "panel");
    assert.equal(deployed.current?.sha, PANEL_COMMIT);
    assert.deepEqual(readActiveManifest(env.paths, "panel")?.domains, []);
    const release = path.join(app.releases, deployed.current?.release ?? "");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(release, "deploy.json"), "utf8")), { ...PANEL_TEMPLATE, domains: [] });
    assert.ok(fs.existsSync(path.join(release, "dist", "index.js")));
    assert.ok(fs.existsSync(path.join(release, "node_modules", "hono", "package.json")));
    assert.deepEqual(fs.readdirSync(app.dir).filter((e) => e.startsWith(".panel-deploy")), []);

    assert.match(r.out, /^Panel aktif: https:\/\/203\.0\.113\.10$/m);
    assert.ok(!r.out.includes("SSH tunnel"), r.out);
  });

  it("server baru dengan SHIPLITE_PANEL_IP_TLS=internal: tls internal; server terpasang: ipTls tetap", async () => {
    installPanelBundle(env.paths);
    assert.equal((await run(["panel-deploy"], { env: { SHIPLITE_PANEL_IP_TLS: "internal" } })).code, 0);
    assert.equal(state().ipTls, "internal");
    assert.equal(read(files().site), SITE_IP_INTERNAL);
    assert.equal((await run(["panel-deploy"])).code, 0);
    assert.equal(state().ipTls, "internal");

    freshServer();
    installPanelBundle(env.paths);
    assert.equal((await run(["panel-deploy"], { env: { SHIPLITE_PANEL_IP_TLS: "acme" } })).code, 0);
    assert.equal(state().ipTls, "acme");
    assert.equal((await run(["panel-deploy"], { env: { SHIPLITE_PANEL_IP_TLS: "internal" } })).code, 0);
    assert.equal(state().ipTls, "acme");
    assert.equal(read(files().site), SITE_IP);
  });

  it("deteksi IP gagal: memakai IP tersimpan dan memberi peringatan; tanpa IP tersimpan: tanpa situs IP, pesan terowongan SSH", async () => {
    installPanelBundle(env.paths);
    assert.equal((await run(["panel-deploy"])).code, 0);
    const r = await run(["panel-deploy"], { detectIp: detectFail });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^! IP publik tidak terdeteksi \(IP publik tidak dapat dideteksi: connect ETIMEDOUT\); memakai IP tersimpan$/m);
    assert.equal(state().ip, IP);
    assert.equal(read(files().site), SITE_IP);
    assert.match(r.out, /^Panel aktif: https:\/\/203\.0\.113\.10$/m);

    // IP berubah: deteksi berikutnya menggantikan yang tersimpan; --ip dipakai tanpa deteksi.
    const moved = await run(["panel-deploy"], { detectIp: async () => IP2 });
    assert.equal(moved.code, 0, moved.out);
    assert.equal(state().ip, IP2);
    assert.equal(read(files().global), `default_sni ${IP2}\n`);
    let detected = false;
    const manual = await run(["panel-deploy", "--ip", IP], {
      detectIp: async () => {
        detected = true;
        return IP2;
      },
    });
    assert.equal(manual.code, 0, manual.out);
    assert.equal(detected, false);
    assert.equal(state().ip, IP);
    const bad = await run(["panel-deploy", "--ip", "203.0.113.999"]);
    assert.equal(bad.code, 1);
    assert.match(bad.out, /IPv4/);

    // Hasil deteksi yang bukan IPv4 tidak pernah ditulis ke Caddy.
    const odd = await run(["panel-deploy"], { detectIp: async () => "203.0.113.10 {\n}" });
    assert.equal(odd.code, 0, odd.out);
    assert.match(odd.out, /^! IP publik tidak terdeteksi \(.*\); memakai IP tersimpan$/m);
    assert.equal(state().ip, IP);

    freshServer();
    installPanelBundle(env.paths);
    const none = await run(["panel-deploy"], { detectIp: detectFail });
    assert.equal(none.code, 0, none.out);
    assert.deepEqual(state(), { version: 3, ip: null, ipOpen: true, domain: null, access: null, tunnel: false, ipTls: "acme" });
    assert.deepEqual(doors(), { ip: null, ipOpen: true, domain: null, access: null, ...TUNNEL_CLOSED });
    assert.equal(read(files().site), null);
    assert.equal(read(files().global), null);
    assert.ok(none.out.split("\n").includes(SSH_ONLY), none.out);
    assert.ok(!none.out.includes("Panel aktif"), none.out);
  });

  it("server lama ({domain} + .env CF_ACCESS_* dan PANEL_ORIGIN + sites/panel.caddy + key deploy-panel) => domain + Access, pintu IP tertutup, env lama hilang, PANEL_DOORS_FILE terisi, panel.caddy dan key deploy-panel hilang", async () => {
    installPanelBundle(env.paths);
    await legacyServer();
    const legacy = readPanelState(env.paths);
    assert.deepEqual(legacy, {
      ip: null,
      ipOpen: false,
      domain: "panel.example.com",
      access: { teamDomain: "tim.cloudflareaccess.com", aud: "abc123" },
      tunnel: false,
      ipTls: "acme",
    });

    const r = await run(["panel-deploy"]);
    assert.equal(r.code, 0, r.out);
    const f = files();
    const access = { teamDomain: "tim.cloudflareaccess.com", aud: "abc123" };
    assert.deepEqual(state(), { version: 3, ip: IP, ipOpen: false, domain: "panel.example.com", access, tunnel: false, ipTls: "acme" });
    assert.deepEqual(doors(), { ip: IP, ipOpen: false, domain: "panel.example.com", access, ...TUNNEL_CLOSED });

    const envText = read(f.env) ?? "";
    for (const key of ["PANEL_ORIGIN", "CF_ACCESS_TEAM_DOMAIN", "CF_ACCESS_AUD", "PANEL_INSECURE_DEV"]) {
      assert.ok(!new RegExp(`^${key}=`, "m").test(envText), `${key} masih ada:\n${envText}`);
    }
    assert.match(envText, /^TELEGRAM_BOT_TOKEN=rahasia$/m);
    assert.match(envText, /^PANEL_DOORS_FILE=\S+\/shared\/doors\.json$/m);

    assert.equal(read(f.legacySite), null);
    assert.equal(read(f.site), SITE_DOMAIN);
    assert.equal(read(f.global), null);

    const keys = read(env.paths.deployAuthorizedKeys) ?? "";
    assert.ok(!/ deploy-panel$/m.test(keys), keys);
    assert.match(keys, / deploy-words$/m);
    assert.ok(r.fake.calls.some((c) => c.startsWith(`chown -h deploy:deploy ${env.paths.deployAuthorizedKeys}`)), r.fake.calls.join("\n"));
    assert.ok(r.out.split("\n").includes("kunci deployment panel lama dihapus"), r.out);
    assert.ok(r.fake.calls.includes("usermod -aG platform-agent app-panel"));

    assert.deepEqual(readActiveManifest(env.paths, "panel")?.domains, []);
    assert.match(r.out, /^Panel aktif: https:\/\/panel\.example\.com$/m);
    assert.ok(!r.out.includes(`https://${IP}`), r.out);

    // Kedua kali: tidak ada lagi yang dimigrasi.
    const again = await run(["panel-deploy"]);
    assert.equal(again.code, 0, again.out);
    assert.ok(!again.out.includes("kunci deployment panel lama dihapus"), again.out);
    assert.deepEqual(state().access, access);
  });

  it("--access-team/--access-aud tanpa domain ditolak; dengan domain: pintu IP tertutup", async () => {
    installPanelBundle(env.paths);
    assert.equal((await run(["panel-deploy"])).code, 0);
    const before = snapshot();

    const noDomain = await run(["panel-deploy", "--access-team", "tim", "--access-aud", AUD]);
    assert.equal(noDomain.code, 1);
    assert.match(noDomain.out, /Access memerlukan domain panel/);
    assert.deepEqual(snapshot(), before);

    const half = await run(["panel-deploy", "--domain", "panel.example.com", "--access-team", "tim"]);
    assert.equal(half.code, 1);
    assert.match(half.out, /--access-team dan --access-aud/);
    const badTeam = await run(["panel-deploy", "--domain", "panel.example.com", "--access-team", "tim.example.com", "--access-aud", AUD]);
    assert.equal(badTeam.code, 1);
    assert.match(badTeam.out, /team domain Access tidak valid/);
    const both = await run(["panel-deploy", "--domain", "panel.example.com", "--access-team", "tim", "--access-aud", AUD, "--no-access"]);
    assert.equal(both.code, 1);
    assert.deepEqual(snapshot(), before);

    const ok = await run(["panel-deploy", "--domain", "panel.example.com", "--access-team", " https://Tim.cloudflareaccess.com/ ", "--access-aud", AUD]);
    assert.equal(ok.code, 0, ok.out);
    const access = { teamDomain: "tim.cloudflareaccess.com", aud: AUD };
    assert.deepEqual(state(), { version: 3, ip: IP, ipOpen: false, domain: "panel.example.com", access, tunnel: false, ipTls: "acme" });
    assert.deepEqual(doors(), { ip: IP, ipOpen: false, domain: "panel.example.com", access, ...TUNNEL_CLOSED });
    assert.equal(read(files().site), SITE_DOMAIN);
    assert.equal(read(files().global), null);
    assert.match(ok.out, /^Panel aktif: https:\/\/panel\.example\.com$/m);
    assert.ok(!ok.out.includes(`https://${IP}`), ok.out);
  });

  it("--no-access: Access mati, pintu IP tetap tertutup", async () => {
    installPanelBundle(env.paths);
    assert.equal((await run(["panel-deploy", "--domain", "panel.example.com", "--access-team", "tim", "--access-aud", AUD])).code, 0);
    const r = await run(["panel-deploy", "--no-access"]);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(state(), { version: 3, ip: IP, ipOpen: false, domain: "panel.example.com", access: null, tunnel: false, ipTls: "acme" });
    assert.deepEqual(doors(), { ip: IP, ipOpen: false, domain: "panel.example.com", access: null, ...TUNNEL_CLOSED });
    assert.equal(read(files().site), SITE_DOMAIN);
    assert.equal(read(files().global), null);
  });

  it("--domain baru saat Access aktif tanpa opsi Access ditolak, tidak ada file yang berubah", async () => {
    installPanelBundle(env.paths);
    assert.equal((await run(["panel-deploy", "--domain", "panel.example.com", "--access-team", "tim", "--access-aud", AUD])).code, 0);
    const before = snapshot();
    const keysBefore = read(env.paths.deployAuthorizedKeys);
    const releasesBefore = fs.readdirSync(appPaths(env.paths, "panel").releases);
    for (const args of [["--domain", "baru.example.com"], ["--no-domain"]]) {
      const r = await run(["panel-deploy", ...args]);
      assert.equal(r.code, 1, args.join(" "));
      assert.ok(r.out.includes("✗ matikan Access terlebih dahulu (--no-access) atau isi Access baru di perintah yang sama"), r.out);
      assert.deepEqual(snapshot(), before);
      assert.equal(read(env.paths.deployAuthorizedKeys), keysBefore);
      assert.deepEqual(fs.readdirSync(appPaths(env.paths, "panel").releases), releasesBefore);
      assert.ok(!r.fake.calls.some((c) => c.startsWith("caddy") || c.startsWith("usermod")), r.fake.calls.join("\n"));
    }

    // Domain sama tidak dianggap ganti; Access baru di perintah yang sama boleh.
    assert.equal((await run(["panel-deploy", "--domain", "panel.example.com"])).code, 0);
    const moved = await run(["panel-deploy", "--domain", "baru.example.com", "--access-team", "tim", "--access-aud", `${AUD}-2`]);
    assert.equal(moved.code, 0, moved.out);
    assert.equal(state().domain, "baru.example.com");
    assert.equal(state().access.aud, `${AUD}-2`);
    const off = await run(["panel-deploy", "--no-domain", "--no-access"]);
    assert.equal(off.code, 0, off.out);
    assert.deepEqual(state(), { version: 3, ip: IP, ipOpen: false, domain: null, access: null, tunnel: false, ipTls: "acme" });
    assert.equal(read(files().site), null);
    assert.ok(off.out.split("\n").includes(LOCKED), off.out);
  });

  it("caddy validate gagal: _panel.caddy, global.d/panel.caddy, dan panel.caddy kembali seperti semula; panel.json tidak berubah", async () => {
    // Server terpasang: ketiga file ada (panel.caddy sisa lama), lalu pintu IP ditutup tapi Caddy menolak.
    installPanelBundle(env.paths);
    assert.equal((await run(["panel-deploy", "--domain", "panel.example.com"])).code, 0);
    fs.writeFileSync(files().legacySite, "# situs panel lama\n");
    const before = snapshot();
    assert.equal(before.site, SITE_DOMAIN_IP);
    assert.equal(before.global, `default_sni ${IP}\n`);
    const closing = await run(["panel-ip", "off"], { caddyValid: false });
    assert.equal(closing.code, 1);
    assert.match(closing.out, /^✗ .*caddy/im);
    assert.deepEqual(snapshot(), before);
    assert.ok(!closing.fake.calls.includes("systemctl reload caddy"), closing.fake.calls.join("\n"));

    // Server lama: belum ada _panel.caddy dan global.d; panel.caddy lama dan .env lama kembali.
    freshServer();
    installPanelBundle(env.paths);
    await legacyServer();
    const legacy = snapshot();
    const keys = read(env.paths.deployAuthorizedKeys);
    const r = await run(["panel-deploy"], { caddyValid: false });
    assert.equal(r.code, 1);
    assert.deepEqual(snapshot(), legacy);
    assert.equal(legacy.site, null);
    assert.equal(legacy.global, null);
    assert.equal(legacy.doors, null);
    assert.match(legacy.legacySite ?? "", /panel\.example\.com/);
    assert.ok(!fs.existsSync(env.paths.caddyGlobalDir) || fs.readdirSync(env.paths.caddyGlobalDir).length === 0);
    // Access tetap bisa dimigrasi pada percobaan berikutnya.
    assert.deepEqual(readPanelState(env.paths)?.access, { teamDomain: "tim.cloudflareaccess.com", aud: "abc123" });
    assert.notEqual(read(env.paths.deployAuthorizedKeys), keys, "key deploy-panel lama tetap dihapus");
  });

  it(".env panel dibaca dan ditulis dengan kunci app; perubahan proses lain tidak hilang", async () => {
    installPanelBundle(env.paths);
    await legacyServer();
    const app = appPaths(env.paths, "panel");
    const rename = fs.renameSync;
    /** @type {string[]} */
    const kinds = [];
    const spy = mock.method(fs, "renameSync", (/** @type {fs.PathLike} */ from, /** @type {fs.PathLike} */ to) => {
      if (to === app.env) kinds.push(fs.existsSync(app.lock) ? JSON.parse(fs.readFileSync(app.lock, "utf8")).kind : "tanpa kunci");
      return rename(from, to);
    });
    try {
      // Caddy menolak: .env dikembalikan, tapi tidak menimpa perubahan orang lain sejak itu.
      let first = true;
      const failed = await run(["panel-deploy"], {
        system: {
          runHook: (cmd) => {
            if (cmd !== "caddy") return undefined;
            assert.equal(fs.existsSync(app.lock), false, "kunci dilepas sebelum pintu diterapkan");
            if (first) fs.appendFileSync(app.env, "DARI_LAIN=1\n");
            first = false;
            return { status: 1, stdout: "", stderr: "ditolak" };
          },
        },
      });
      assert.equal(failed.code, 1);
      assert.match(read(app.env) ?? "", /^DARI_LAIN=1$/m);

      // Sedang diubah proses lain: ditunggu, lalu isi terbarunya yang dipakai.
      kinds.length = 0;
      fs.writeFileSync(app.env, (read(app.env) ?? "").replace(/^PANEL_DOORS_FILE=.*\n/m, ""));
      const free = holdLock(app.lock, "env");
      const { fake, ctx } = context();
      let waiting = true;
      ctx.sys.sleep = async () => {
        if (waiting) {
          fs.appendFileSync(app.env, "SAAT_MENUNGGU=1\n");
          free();
        }
        waiting = false;
      };
      assert.equal(await main(["panel-deploy"], ctx), 0, fake.logs.join("\n"));
    } finally {
      spy.mock.restore();
    }
    const text = read(app.env) ?? "";
    assert.match(text, /^SAAT_MENUNGGU=1$/m);
    assert.match(text, /^PANEL_DOORS_FILE=/m);
    assert.doesNotMatch(text, /^PANEL_ORIGIN=/m);
    assert.deepEqual(kinds, ["env", "env"]);
    assert.equal(fs.existsSync(app.lock), false);
  });

  it("domain dengan DNS otomatis: CNAME dibuat, ganti domain = record lama dihapus, bentrok ditolak sebelum menulis apa pun", async () => {
    installPanelBundle(env.paths);
    writeDnsConfig(env.paths, { apiToken: "cf-token", originIp: IP });
    const origin = { zoneId: "z1", id: "o1", type: "A", name: "origin.example.com", content: IP, proxied: true, comment: "shiplite: origin" };
    const foreign = { zoneId: "z1", id: "x1", type: "A", name: "lain.example.com", content: "198.51.100.20", proxied: true, comment: null };
    const cf = fakeCloudflare({ records: [origin, foreign] });

    assert.equal((await run(["panel-deploy", "--domain", "panel.example.com"], { cf })).code, 0);
    const cname = cf.records.find((r) => r.name === "panel.example.com");
    assert.equal(cname?.type, "CNAME");
    assert.equal(cname?.comment, "shiplite: app panel");

    const before = snapshot();
    const clash = await run(["panel-deploy", "--domain", "lain.example.com"], { cf });
    assert.equal(clash.code, 1);
    assert.match(clash.out, /DNS ditolak/);
    assert.deepEqual(snapshot(), before);
    assert.ok(!clash.fake.calls.some((c) => c.startsWith("caddy")), clash.fake.calls.join("\n"));

    const moved = await run(["panel-deploy", "--domain", "baru.example.com"], { cf });
    assert.equal(moved.code, 0, moved.out);
    assert.equal(cf.records.find((r) => r.name === "baru.example.com")?.comment, "shiplite: app panel");
    assert.equal(cf.records.find((r) => r.name === "panel.example.com"), undefined);
    assert.equal(cf.records.find((r) => r.name === "lain.example.com")?.id, "x1");
  });

  it("server lama, deploy bundle gagal: .env lama tetap (panel 0.1 bisa jalan lagi), PANEL_DOORS_FILE terisi, error diteruskan", async () => {
    installPanelBundle(env.paths);
    await legacyServer();
    const failed = await run(["panel-deploy"], { system: { activeState: () => "failed" } });
    assert.equal(failed.code, 1);
    assert.match(failed.out, /^✗ .*crash saat start/m);
    const envText = read(files().env) ?? "";
    for (const line of [
      "PANEL_ORIGIN=https://panel.example.com",
      "CF_ACCESS_TEAM_DOMAIN=tim.cloudflareaccess.com",
      "CF_ACCESS_AUD=abc123",
      "PANEL_INSECURE_DEV=0",
      "TELEGRAM_BOT_TOKEN=rahasia",
    ]) {
      assert.ok(envText.split("\n").includes(line), `${line} hilang:\n${envText}`);
    }
    assert.match(envText, /^PANEL_DOORS_FILE=\S+\/shared\/doors\.json$/m);
    // Release lama tetap aktif (dikembalikan deploy).
    assert.deepEqual(readActiveManifest(env.paths, "panel")?.domains, ["panel.example.com"]);

    // Diulang dengan panel yang sehat: Access tetap, env lama baru dibuang setelah deploy berhasil.
    const retry = await run(["panel-deploy"]);
    assert.equal(retry.code, 0, retry.out);
    assert.deepEqual(state().access, { teamDomain: "tim.cloudflareaccess.com", aud: "abc123" });
    const after = read(files().env) ?? "";
    for (const key of ["PANEL_ORIGIN", "CF_ACCESS_TEAM_DOMAIN", "CF_ACCESS_AUD", "PANEL_INSECURE_DEV"]) {
      assert.ok(!new RegExp(`^${key}=`, "m").test(after), `${key} masih ada:\n${after}`);
    }
    assert.match(after, /^TELEGRAM_BOT_TOKEN=rahasia$/m);
  });

  it("COMMIT sama dengan release aktif (install ulang): deploy kedua berhasil dan panel tetap aktif", async () => {
    installPanelBundle(env.paths);
    assert.equal((await run(["panel-deploy", "--domain", "panel.example.com"])).code, 0);
    const second = await run(["panel-deploy"]);
    assert.equal(second.code, 0, second.out);
    const deployed = readState(appPaths(env.paths, "panel"), "panel");
    assert.equal(deployed.current?.sha, PANEL_COMMIT);
    assert.equal(deployed.previous?.sha, PANEL_COMMIT);
    assert.notEqual(deployed.current?.release, deployed.previous?.release);
    assert.equal(deployed.history.filter((h) => h.result === "ok").length, 2);
    assert.equal(state().domain, "panel.example.com");
    installPanelBundle(env.paths, COMMIT2);
    assert.equal((await run(["panel-deploy"])).code, 0);
    assert.equal(readState(appPaths(env.paths, "panel"), "panel").current?.sha, COMMIT2);
  });

  it("domain tidak valid ditolak; tidak ada yang dibuat", async () => {
    installPanelBundle(env.paths);
    for (const bad of ["bukan domain", "Panel.Example.com", "panel", "a/b.example.com", "203.0.113.10", ""]) {
      const r = await run(["panel-deploy", "--domain", bad]);
      assert.equal(r.code, 1, bad);
      assert.match(r.out, /domain/i, bad);
    }
    assert.equal((await run(["panel-deploy", "--domain"])).code, 1);
    const both = await run(["panel-deploy", "--domain", "panel.example.com", "--no-domain"]);
    assert.equal(both.code, 1);
    assert.match(both.out, /--no-domain/);
    assert.equal(fs.existsSync(env.paths.panelConfig), false);
    assert.equal(isRegistered(env.paths, "panel"), false);
  });

  it("bundle atau COMMIT tidak ada ditolak dengan pesan jelas; tidak ada yang dibuat", async () => {
    const none = await run(["panel-deploy"]);
    assert.equal(none.code, 1);
    assert.match(none.out, /paket panel tidak ditemukan/);

    installPanelBundle(env.paths);
    fs.rmSync(env.paths.commitFile);
    const noCommit = await run(["panel-deploy"]);
    assert.equal(noCommit.code, 1);
    assert.match(noCommit.out, /COMMIT/);

    installPanelBundle(env.paths, "bukan-sha");
    const badCommit = await run(["panel-deploy"]);
    assert.equal(badCommit.code, 1);
    assert.match(badCommit.out, /COMMIT/);

    installPanelBundle(env.paths);
    fs.rmSync(path.join(env.paths.panelBundle, "node_modules"), { recursive: true });
    const partial = await run(["panel-deploy"]);
    assert.equal(partial.code, 1);
    assert.match(partial.out, /node_modules/);
    assert.equal(fs.existsSync(env.paths.panelConfig), false);
    assert.equal(isRegistered(env.paths, "panel"), false);
  });

  it("panel.json rusak ditolak dengan pesan jelas", async () => {
    installPanelBundle(env.paths);
    fs.mkdirSync(path.dirname(env.paths.panelConfig), { recursive: true });
    for (const bad of [
      "bukan json",
      "{}",
      '{"domain":"Bukan Domain"}',
      '{"version":2,"ip":"203.0.113.10 {","ipOpen":true,"domain":null,"access":null,"ipTls":"acme"}',
      '{"version":2,"ip":null,"ipOpen":"ya","domain":null,"access":null,"ipTls":"acme"}',
      '{"version":2,"ip":null,"ipOpen":false,"domain":null,"access":{"teamDomain":"tim.cloudflareaccess.com","aud":"x"},"ipTls":"acme"}',
      '{"version":2,"ip":null,"ipOpen":false,"domain":"panel.example.com","access":null,"ipTls":"lain"}',
      '{"version":3,"ip":null,"ipOpen":false,"domain":"panel.example.com","access":null,"ipTls":"acme"}',
      '{"version":3,"ip":null,"ipOpen":false,"domain":"panel.example.com","access":null,"tunnel":"ya","ipTls":"acme"}',
      '{"version":4,"ip":null,"ipOpen":false,"domain":"panel.example.com","access":null,"tunnel":false,"ipTls":"acme"}',
    ]) {
      fs.writeFileSync(env.paths.panelConfig, bad);
      assert.throws(() => readPanelState(env.paths), /panel\.json rusak/, bad);
      const r = await run(["panel-deploy"]);
      assert.equal(r.code, 1, bad);
      assert.match(r.out, /panel\.json rusak/, bad);
    }
    assert.equal(isRegistered(env.paths, "panel"), false);
  });

  it("bantuan menyebut panel-deploy dan panel-ip", async () => {
    const r = await run(["help"]);
    assert.match(r.out, /panel-deploy \[--domain <domain> \| --no-domain\] \[--ip <ipv4>\]/);
    assert.match(r.out, /\[--access-team <team> --access-aud <aud> \| --no-access\]/);
    assert.match(r.out, /^ {2}panel-ip on\|off +\S/m);
  });
});

describe("renderPanelSite / renderPanelGlobal", () => {
  /** @type {import("../lib/panel.js").PanelState} */
  const base = { ip: IP, ipOpen: true, domain: "panel.example.com", access: null, tunnel: false, ipTls: "acme" };

  it("renderPanelSite: teks persis untuk domain+ip, hanya ip, hanya domain, tls internal; null tanpa pintu", () => {
    assert.equal(renderPanelSite(base), SITE_DOMAIN_IP);
    assert.equal(renderPanelSite({ ...base, domain: null }), SITE_IP);
    assert.equal(renderPanelSite({ ...base, ipOpen: false }), SITE_DOMAIN);
    assert.equal(renderPanelSite({ ...base, ip: null }), SITE_DOMAIN);
    assert.equal(renderPanelSite({ ...base, domain: null, ipTls: "internal" }), SITE_IP_INTERNAL);
    assert.equal(
      renderPanelSite({ ...base, ipTls: "internal" }),
      SITE_DOMAIN_IP.replace("\ttls {\n\t\tissuer acme {\n\t\t\tprofile shortlived\n\t\t}\n\t}\n", "\ttls internal\n"),
    );
    assert.equal(renderPanelSite({ ...base, domain: null, ipOpen: false }), null);
    assert.equal(renderPanelSite({ ...base, domain: null, ip: null }), null);
    assert.equal(renderPanelSite(base, 4700), SITE_DOMAIN_IP.replaceAll("127.0.0.1:4600", "127.0.0.1:4700"));
  });

  it("only the exact address of an upload may be larger, as the panel's own route takes it, and larger than the panel allows", () => {
    const site = renderPanelSite({ ...base, tunnel: true }) ?? "";
    const [, pattern = ""] = /vars_regexp \{http\.request\.uri\} (\S+)/.exec(site) ?? [];
    const source = fs.readFileSync(path.join(import.meta.dirname, "../../panel/src/http/databases.ts"), "utf8");
    const [, panelRoute = "", panelId = ""] = /UPLOAD_PATH = \/(.+)\/;[^]*DATABASE_ID_RE = \/\^(.+)\$\/;/.exec(source) ?? [];
    assert.equal(pattern.replace(panelId, "[^/]+"), panelRoute.replaceAll("\\/", "/"));
    const large = new RegExp(pattern);
    assert.ok(large.test("/api/databases/d4mnti6ff/import/upload"));
    for (const uri of [
      "/api/databases/d4mnti6ff/import/upload/",
      "/api/databases/d4mnti6ff/import/upload?x=1",
      "/api/databases/d4mnti6ff/import",
      "/api/databases/d4mnti6ff/import/upload/more",
      "/API/databases/d4mnti6ff/import/upload",
      "/api/databases/D4MNTI6FF/import/upload",
      "/api/databases/d4mnti6ff/import/uploaD",
      "//api/databases/d4mnti6ff/import/upload",
      "/api//databases/d4mnti6ff/import/upload",
      "/api/databases/d4mnti6ff%2Fimport/upload",
      "/api/databases/d4mnti6ff/import%2fupload",
      "/api/databases/d4mnti6ff/import/%75pload",
      "/api/login/../databases/d4mnti6ff/import/upload",
      "/api/login#/api/databases/d4mnti6ff/import/upload",
      "/api/databases/../import/upload",
      "/api/login",
    ]) assert.ok(!large.test(uri), uri);
    // Caddy's MB is 10^6. With room above the limit of the panel, its readable answer is the first one.
    const uploads = fs.readFileSync(path.join(import.meta.dirname, "../../panel/src/http/uploads.ts"), "utf8");
    assert.match(uploads, /MAX_UPLOAD_BYTES = 100 \* 1024 \*\* 2;/);
    assert.ok(110 * 10 ** 6 > 100 * 1024 ** 2 + 4 * 10 ** 6);
  });

  it("renderPanelSite: tunnel terbuka menambah situs loopback di akhir file, teks persis", () => {
    assert.equal(renderPanelSite({ ...base, tunnel: true }), `${SITE_DOMAIN_IP}\n${BLOCK_TUNNEL}`);
    assert.equal(renderPanelSite({ ...base, ipOpen: false, tunnel: true }), `${SITE_DOMAIN}\n${BLOCK_TUNNEL}`);
    assert.equal(renderPanelSite({ ...base, domain: null, ipOpen: false, tunnel: true }), SITE_TUNNEL);
    assert.equal(renderPanelGlobal({ ...base, ipOpen: false, tunnel: true }), null);
  });

  it("renderPanelGlobal: default_sni hanya saat pintu IP terbuka dengan IP", () => {
    assert.equal(renderPanelGlobal(base), "default_sni 203.0.113.10\n");
    assert.equal(renderPanelGlobal({ ...base, ipOpen: false }), null);
    assert.equal(renderPanelGlobal({ ...base, ip: null }), null);
  });

  it("normalizeTeamDomain: aturan sama dengan panel", () => {
    assert.equal(normalizeTeamDomain("tim"), "tim.cloudflareaccess.com");
    assert.equal(normalizeTeamDomain("  https://Tim-2.CloudflareAccess.com//  "), "tim-2.cloudflareaccess.com");
    assert.equal(normalizeTeamDomain("http://tim.cloudflareaccess.com"), "tim.cloudflareaccess.com");
    for (const bad of ["", "tim.example.com", "a.b.cloudflareaccess.com", "HTTPS://tim.cloudflareaccess.com", "tim_x", "tim/x"]) {
      assert.throws(() => normalizeTeamDomain(bad), /team domain Access tidak valid/, bad);
    }
  });
});

describe("sudo shiplite panel-ip dan aksi pintu (set*)", () => {
  it("panel-ip on/off: situs IP dan default_sni muncul/hilang, doors.json ikut; panel-ip sebelum panel-deploy ditolak", async () => {
    const early = await run(["panel-ip", "on"]);
    assert.equal(early.code, 1);
    assert.ok(early.out.includes("✗ panel belum dipasang: sudo shiplite panel-deploy"), early.out);
    assert.equal(fs.existsSync(env.paths.panelConfig), false);

    installPanelBundle(env.paths);
    assert.equal((await run(["panel-deploy", "--domain", "panel.example.com"])).code, 0);
    assert.equal(read(files().site), SITE_DOMAIN_IP);

    const off = await run(["panel-ip", "off"]);
    assert.equal(off.code, 0, off.out);
    assert.equal(state().ipOpen, false);
    assert.equal(doors().ipOpen, false);
    assert.equal(read(files().site), SITE_DOMAIN);
    assert.equal(read(files().global), null);
    assert.ok(off.fake.calls.includes("systemctl reload caddy"));
    assert.ok(!off.out.includes("pintu panel tertutup"), off.out);

    const on = await run(["panel-ip", "on"]);
    assert.equal(on.code, 0, on.out);
    assert.equal(state().ipOpen, true);
    assert.deepEqual(doors(), { ip: IP, ipOpen: true, domain: "panel.example.com", access: null, ...TUNNEL_CLOSED });
    assert.equal(read(files().site), SITE_DOMAIN_IP);
    assert.equal(read(files().global), `default_sni ${IP}\n`);
    assert.match(on.out, /https:\/\/203\.0\.113\.10/);

    // Darurat: dari terminal pintu IP bisa dibuka walau Access aktif.
    assert.equal((await run(["panel-deploy", "--access-team", "tim", "--access-aud", AUD])).code, 0);
    assert.equal(state().ipOpen, false);
    const emergency = await run(["panel-ip", "on"]);
    assert.equal(emergency.code, 0, emergency.out);
    assert.equal(state().ipOpen, true);
    assert.deepEqual(state().access, { teamDomain: "tim.cloudflareaccess.com", aud: AUD });
    assert.equal(read(files().site), SITE_DOMAIN_IP);

    const usage = await run(["panel-ip", "buka"]);
    assert.equal(usage.code, 1);
    assert.match(usage.out, /panel-ip on\|off/);
  });

  it("panel-ip off tanpa domain dari terminal: diizinkan dengan peringatan; on tanpa IP tersimpan: deteksi", async () => {
    installPanelBundle(env.paths);
    assert.equal((await run(["panel-deploy"], { detectIp: detectFail })).code, 0);
    assert.equal(state().ip, null);
    const off = await run(["panel-ip", "off"]);
    assert.equal(off.code, 0, off.out);
    assert.ok(off.out.split("\n").includes(LOCKED), off.out);
    assert.deepEqual(doors(), { ip: null, ipOpen: false, domain: null, access: null, ...TUNNEL_CLOSED });
    assert.equal(read(files().site), null);

    const on = await run(["panel-ip", "on"], { detectIp: async () => IP2 });
    assert.equal(on.code, 0, on.out);
    assert.equal(state().ip, IP2);
    assert.equal(state().ipOpen, true);
    assert.equal(read(files().global), `default_sni ${IP2}\n`);

    // Tanpa IP yang bisa dideteksi: pintu tetap dibuka (terowongan SSH), dengan pesan.
    freshServer();
    installPanelBundle(env.paths);
    assert.equal((await run(["panel-deploy"], { detectIp: detectFail })).code, 0);
    assert.equal((await run(["panel-ip", "off"])).code, 0);
    const tunnel = await run(["panel-ip", "on"], { detectIp: detectFail });
    assert.equal(tunnel.code, 0, tunnel.out);
    assert.equal(state().ipOpen, true);
    assert.ok(tunnel.out.split("\n").includes(SSH_ONLY), tunnel.out);
  });

  it("panel-ip darurat tidak menyentuh Cloudflare walau Cloudflare menolak domain panel (SSL Flexible / tidak bisa dihubungi)", async () => {
    installPanelBundle(env.paths);
    writeDnsConfig(env.paths, { apiToken: "cf-token", originIp: IP });
    const origin = { zoneId: "z1", id: "o1", type: "A", name: "origin.example.com", content: IP, proxied: true, comment: "shiplite: origin" };
    const good = fakeCloudflare({ records: [origin] });
    const setup = await run(["panel-deploy", "--domain", "panel.example.com", "--access-team", "tim", "--access-aud", AUD], { cf: good });
    assert.equal(setup.code, 0, setup.out);
    assert.equal(state().ipOpen, false);

    const flexible = fakeCloudflare({ records: [...good.records], ssl: { z1: "flexible" } });
    const on = await run(["panel-ip", "on"], { cf: flexible });
    assert.equal(on.code, 0, on.out);
    assert.equal(state().ipOpen, true);
    assert.equal(read(files().site), SITE_DOMAIN_IP);
    assert.deepEqual(flexible.calls, []);

    const down = fakeCloudflare({ records: [...good.records], down: true });
    const off = await run(["panel-ip", "off"], { cf: down });
    assert.equal(off.code, 0, off.out);
    assert.equal(state().ipOpen, false);
    assert.deepEqual(down.calls, []);
  });

  it("setPanelAccess/setPanelIpDoor dengan domain tetap: tanpa Cloudflare; setPanelDomain baru dan panel-deploy: DNS diterapkan", async () => {
    installPanelBundle(env.paths);
    writeDnsConfig(env.paths, { apiToken: "cf-token", originIp: IP });
    const origin = { zoneId: "z1", id: "o1", type: "A", name: "origin.example.com", content: IP, proxied: true, comment: "shiplite: origin" };
    const cf = fakeCloudflare({ records: [origin] });
    assert.equal((await run(["panel-deploy", "--domain", "panel.example.com"], { cf })).code, 0);
    assert.equal(cf.records.find((r) => r.name === "panel.example.com")?.comment, "shiplite: app panel");

    const quiet = fakeCloudflare({ records: [...cf.records] });
    const { ctx } = context({ cf: quiet });
    await setPanelAccess(ctx, { teamDomain: "tim", aud: AUD });
    await setPanelAccess(ctx, null);
    await setPanelIpDoor(ctx, true, { fromPanel: true });
    await setPanelIpDoor(ctx, false, { fromPanel: true });
    assert.deepEqual(quiet.calls, []);

    // Domain baru dari panel: CNAME dibuat dan yang lama dibersihkan.
    const moved = await setPanelDomain(context({ cf }).ctx, "baru.example.com");
    assert.equal(moved.domain, "baru.example.com");
    assert.equal(cf.records.find((r) => r.name === "baru.example.com")?.comment, "shiplite: app panel");
    assert.equal(cf.records.find((r) => r.name === "panel.example.com"), undefined);

    // panel-deploy dengan domain yang sama tetap menyelaraskan DNS: record yang terhapus dibuat lagi.
    cf.records.splice(cf.records.findIndex((r) => r.name === "baru.example.com"), 1);
    const again = await run(["panel-deploy"], { cf });
    assert.equal(again.code, 0, again.out);
    assert.equal(cf.records.find((r) => r.name === "baru.example.com")?.comment, "shiplite: app panel");
  });

  describe("a new panel domain waits for the name servers of the zone", () => {
    const zone = { id: "z1", name: "example.com", status: "active", nameServers: ["ada.ns.example.test"] };
    const doors = () => [state(), read(files().site), read(files().doors)];
    /** A panel that is open at panel.example.com and through its IP address; `answer`: does the name server know the name? */
    async function open(/** @type {(name: string) => boolean} */ answer) {
      installPanelBundle(env.paths);
      writeDnsConfig(env.paths, { apiToken: "cf-token", originIp: IP });
      const cf = fakeCloudflare({ zones: [zone] });
      const known = { addresses: async () => ["192.0.2.1"], ask: async () => ["192.0.2.80"] };
      const setup = await run(["panel-deploy", "--domain", "panel.example.com"], { cf, nameServers: known });
      assert.equal(setup.code, 0, setup.out);
      await setPanelIpDoor(context().ctx, true);
      /** @type {string[]} */
      const asked = [];
      const nameServers = {
        addresses: async () => ["192.0.2.1"],
        ask: async (/** @type {string} */ _address, /** @type {string} */ name) => {
          asked.push(name);
          return answer(name) ? ["192.0.2.80"] : [];
        },
      };
      const { fake, ctx } = context({ cf, nameServers });
      return { asked, fake, ctx, cf };
    }

    it("until then the doors are untouched; Caddy hears of it afterwards", async () => {
      /** @type {unknown[]} */
      const during = [];
      const { asked, fake, ctx } = await open(() => {
        during.push([doors(), fake.calls.filter((c) => c.startsWith("systemctl"))]);
        return during.length === 3;
      });
      const before = doors();
      assert.equal((await setPanelDomain(ctx, "baru.example.com")).domain, "baru.example.com");
      assert.deepEqual(asked, ["baru.example.com", "baru.example.com", "baru.example.com"]);
      assert.deepEqual(during, Array(3).fill([before, []]));
      assert.ok(fake.calls.includes("systemctl reload caddy"));
      assert.equal(state().domain, "baru.example.com");
    });

    it("not known in time: the domain is changed all the same, well within the 100 seconds that Cloudflare gives a request", async () => {
      const { fake, ctx } = await open(() => false);
      let clock = 0;
      fake.sys.monotonic = () => clock;
      fake.sys.sleep = async (ms) => void (clock += ms);
      assert.equal((await setPanelDomain(ctx, "baru.example.com")).domain, "baru.example.com");
      assert.ok(clock > 0 && clock <= 30_000, String(clock));
      assert.equal(state().domain, "baru.example.com");
      assert.doesNotMatch(fake.logs.join("\n"), /deploy/i, "this is not a deployment");
    });

    it("the other doors, and a domain that goes, wait for nothing", async () => {
      const { asked, ctx } = await open(() => false);
      await setPanelIpDoor(ctx, false);
      await setPanelAccess(ctx, { teamDomain: "tim", aud: AUD });
      await setPanelAccess(ctx, null);
      await setPanelIpDoor(ctx, true);
      await setPanelDomain(ctx, null);
      assert.deepEqual(asked, []);
    });

    it("a door that was changed during the wait stays as it is now: this request is refused, and works the second time", async () => {
      let first = true;
      const { fake, ctx } = await open(() => {
        const answer = !first;
        first = false;
        return answer;
      });
      fake.sys.sleep = async () => void (await setPanelIpDoor(context().ctx, false));
      await assert.rejects(setPanelDomain(ctx, "baru.example.com"), { name: "DeployError", message: /diubah.*Periksa akses panel, lalu ulangi .*menyelesaikannya/i });
      assert.equal(state().ipOpen, false);
      assert.equal(state().domain, "panel.example.com");
      assert.ok(!fake.calls.includes("systemctl reload caddy"));
      const again = await setPanelDomain(ctx, "baru.example.com");
      assert.deepEqual([again.domain, again.ipOpen], ["baru.example.com", false]);
    });
  });

  it("setPanelIpDoor dari panel: buka saat Access aktif dan tutup tanpa domain ditolak", async () => {
    installPanelBundle(env.paths);
    assert.equal((await run(["panel-deploy"])).code, 0);
    const { ctx } = context();
    await assert.rejects(setPanelIpDoor(ctx, false, { fromPanel: true }), /domain/);
    assert.equal(state().ipOpen, true);

    assert.equal((await run(["panel-deploy", "--domain", "panel.example.com", "--access-team", "tim", "--access-aud", AUD])).code, 0);
    await assert.rejects(setPanelIpDoor(ctx, true, { fromPanel: true }), /Access aktif/);
    assert.equal(state().ipOpen, false);

    assert.equal((await run(["panel-deploy", "--no-access"])).code, 0);
    const opened = await setPanelIpDoor(ctx, true, { fromPanel: true });
    assert.equal(opened.ipOpen, true);
    const closed = await setPanelIpDoor(ctx, false, { fromPanel: true });
    assert.equal(closed.ipOpen, false);
    assert.deepEqual(state(), { version: 3, ...closed });
  });

  it("setPanelDomain dan setPanelAccess: aturan pintu; panelDoorsView memuat dnsAuto", async () => {
    const { ctx } = context();
    await assert.rejects(setPanelDomain(ctx, "panel.example.com"), /panel belum dipasang: sudo shiplite panel-deploy/);
    await assert.rejects(setPanelAccess(ctx, null), /panel belum dipasang: sudo shiplite panel-deploy/);
    await assert.rejects(setPanelIpDoor(ctx, true), /panel belum dipasang: sudo shiplite panel-deploy/);

    installPanelBundle(env.paths);
    assert.equal((await run(["panel-deploy"])).code, 0);
    await assert.rejects(setPanelAccess(ctx, { teamDomain: "tim", aud: AUD }), /Access memerlukan domain panel/);
    await assert.rejects(setPanelDomain(ctx, "bukan domain"), /domain/);
    await assert.rejects(setPanelDomain(ctx, "203.0.113.10"), /domain/);

    const withDomain = await setPanelDomain(ctx, " Panel.Example.COM ");
    assert.equal(withDomain.domain, "panel.example.com");
    assert.equal(read(files().site), SITE_DOMAIN_IP);
    assert.deepEqual(panelDoorsView(env.paths, withDomain), { ip: IP, ipOpen: true, domain: "panel.example.com", access: null, tunnel: false, dnsAuto: false });

    const locked = await setPanelAccess(ctx, { teamDomain: "https://Tim.cloudflareaccess.com", aud: AUD });
    assert.deepEqual(locked.access, { teamDomain: "tim.cloudflareaccess.com", aud: AUD });
    assert.equal(locked.ipOpen, false);
    assert.equal(read(files().site), SITE_DOMAIN);
    await assert.rejects(setPanelDomain(ctx, "baru.example.com"), /Access/);
    await assert.rejects(setPanelAccess(ctx, { teamDomain: "tim.example.com", aud: AUD }), /team domain Access tidak valid/);

    const unlocked = await setPanelAccess(ctx, null);
    assert.equal(unlocked.access, null);
    assert.equal(unlocked.ipOpen, false, "mematikan Access tidak membuka pintu IP");
    assert.deepEqual(state(), { version: 3, ...unlocked });

    // Melepas domain saat pintu IP tertutup akan mengunci panel: ditolak sampai pintu IP dibuka.
    await assert.rejects(setPanelDomain(ctx, null), /aktifkan akses melalui alamat IP terlebih dahulu/);
    assert.equal(state().domain, "panel.example.com");
    await setPanelIpDoor(ctx, true, { fromPanel: true });
    const released = await setPanelDomain(ctx, null);
    assert.equal(released.domain, null);
    assert.equal(read(files().site), SITE_IP);

    writeDnsConfig(env.paths, { apiToken: "cf-token", originIp: IP });
    assert.equal(panelDoorsView(env.paths, unlocked).dnsAuto, true);
  });
});

describe("pintu tunnel", () => {
  /** Panel terpasang dengan cloudflared, tunnel tertutup (tanpa opsi Access: pintu IP terbuka). @param {string[]} args */
  async function phase1Server(...args) {
    installPanelBundle(env.paths);
    installCloudflared();
    const r = await run(["panel-deploy", ...args], { env: { SHIPLITE_PANEL_TUNNEL: "off" } });
    assert.equal(r.code, 0, r.out);
    assert.equal(state().tunnel, false);
  }

  it("panel.json v2 dan format 0.1 dibaca dengan tunnel tertutup; ditulis ulang sebagai v3", async () => {
    fs.mkdirSync(path.dirname(env.paths.panelConfig), { recursive: true });
    const v2 = { ip: IP, ipOpen: false, domain: "panel.example.com", access: { teamDomain: "tim.cloudflareaccess.com", aud: AUD }, ipTls: "acme" };
    fs.writeFileSync(env.paths.panelConfig, JSON.stringify({ version: 2, ...v2 }));
    assert.deepEqual(readPanelState(env.paths), { ...v2, tunnel: false });
    fs.writeFileSync(env.paths.panelConfig, JSON.stringify({ domain: "panel.example.com" }));
    assert.equal(readPanelState(env.paths)?.tunnel, false);
  });

  it("server lama (v2, Access aktif) di-update dengan cloudflared terpasang: tidak ada pintu yang berubah, cloudflared tidak dinyalakan", async () => {
    await phase1Server("--domain", "panel.example.com", "--access-team", "tim", "--access-aud", AUD);
    const { version: _version, tunnel: _tunnel, ...v2 } = state();
    assert.notEqual(v2.access, null);
    fs.writeFileSync(env.paths.panelConfig, JSON.stringify({ version: 2, ...v2 }));
    const r = await run(["panel-deploy"], { fetch: liveTunnel });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(state(), { version: 3, ...v2, tunnel: false });
    assert.ok(!r.fake.calls.includes(START), r.fake.calls.join("\n"));
    assert.equal(read(files().site), SITE_DOMAIN);
    assert.ok(!r.out.includes("unnel"), r.out);
  });

  it("an update writes the site file anew, so a server with the limit of 64 KB for everything gets the upload route too", async () => {
    await phase1Server();
    const before = "\trequest_body {\n\t\tmax_size 64KB\n\t}\n";
    fs.writeFileSync(files().site, SITE_IP.replace(BODY_LIMITS, before));
    const r = await run(["panel-deploy"]); // what install.sh runs (step_panel)
    assert.equal(r.code, 0, r.out);
    assert.equal(read(files().site), SITE_IP);
    assert.ok(r.fake.calls.includes("systemctl reload caddy"));
  });

  it("server lama tanpa Access: SHIPLITE_PANEL_TUNNEL tidak berpengaruh", async () => {
    await phase1Server();
    const r = await run(["panel-deploy"], { env: { SHIPLITE_PANEL_TUNNEL: "on" }, fetch: liveTunnel });
    assert.equal(r.code, 0, r.out);
    assert.equal(state().tunnel, false);
    assert.equal(state().ipOpen, true);
  });

  it("membuka: layanan dinyalakan setelah panel.json ditulis; menutup: dimatikan sebelum situs Caddy ditulis", async () => {
    await phase1Server();
    /** @type {{ call: string, tunnel: boolean, site: string | null }[]} */
    const seen = [];
    const spy = {
      runHook: (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
        const call = [cmd, ...args].join(" ");
        if (call === START || call === STOP) seen.push({ call, tunnel: state().tunnel, site: read(files().site) });
        return undefined;
      },
    };
    const opened = await setPanelTunnel(context({ system: spy }).ctx, true);
    assert.equal(opened.tunnel, true);
    assert.deepEqual(seen, [{ call: START, tunnel: true, site: `${SITE_IP}\n${BLOCK_TUNNEL}` }]);
    assert.deepEqual(state(), { version: 3, ip: IP, ipOpen: true, domain: null, access: null, tunnel: true, ipTls: "acme" });
    assert.deepEqual(doors(), { ip: IP, ipOpen: true, domain: null, access: null, tunnel: true, tunnelMetrics: "http://127.0.0.1:462" });
    assert.equal(panelDoorsView(env.paths, opened).tunnel, true);
    assert.equal(panelDoorsView(env.paths, null).tunnel, false);

    seen.length = 0;
    const closed = await setPanelTunnel(context({ system: spy }).ctx, false);
    assert.equal(closed.tunnel, false);
    assert.deepEqual(seen, [{ call: STOP, tunnel: true, site: `${SITE_IP}\n${BLOCK_TUNNEL}` }]);
    assert.equal(read(files().site), SITE_IP);
    assert.equal(doors().tunnel, false);
  });

  it("tunnel hidup, aksi lain dan panel-deploy ulang: hanya enable --now, tidak pernah restart atau disable", async () => {
    await phase1Server();
    await setPanelTunnel(context().ctx, true);
    for (const args of [["panel-ip", "off"], ["panel-deploy"], ["panel-deploy"]]) {
      const r = await run(args, { fetch: liveTunnel });
      assert.equal(r.code, 0, r.out);
      assert.deepEqual(tunnelCalls(r.fake), [START], args.join(" "));
    }
    assert.equal(state().tunnel, true);
  });

  it("tunnel tertutup di server tanpa file unit: tidak ada systemctl untuk tunnel", async () => {
    installPanelBundle(env.paths);
    const first = await run(["panel-deploy"]);
    assert.equal(first.code, 0, first.out);
    const off = await run(["panel-ip", "off"]);
    assert.deepEqual([...tunnelCalls(first.fake), ...tunnelCalls(off.fake)], []);
  });

  it("menutup gagal setelah layanan berhenti: file kembali, layanan dinyalakan lagi, error aslinya diteruskan", async () => {
    await phase1Server();
    await setPanelTunnel(context().ctx, true);
    const before = snapshot();
    // Caddy menolak config, Caddy gagal reload, doors.json tidak bisa ditulis.
    for (const match of ["caddy validate", "reload caddy", "chown root:app-panel"]) {
      const { fake, ctx } = context({ system: failing(match) });
      await assert.rejects(setPanelTunnel(ctx, false), /gagal uji/, match);
      assert.deepEqual(snapshot(), before, match);
      assert.deepEqual(tunnelCalls(fake), [STOP, START], match);
    }
    // panel.json tidak bisa ditulis: doors.json yang sudah ditulis ikut kembali.
    const { fake, ctx } = context();
    fs.mkdirSync(`${env.paths.panelConfig}.tmp-${process.pid}`);
    fs.writeFileSync(path.join(`${env.paths.panelConfig}.tmp-${process.pid}`, "x"), "");
    await assert.rejects(setPanelTunnel(ctx, false));
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(tunnelCalls(fake), [STOP, START]);
    fs.rmSync(`${env.paths.panelConfig}.tmp-${process.pid}`, { recursive: true });

    // Menyalakan lagi juga gagal: error yang diteruskan tetap yang pertama.
    const broken = context({
      system: {
        runHook: (cmd, args) => {
          const call = [cmd, ...args].join(" ");
          if (call === START) return { status: 1, stdout: "", stderr: "layanan rusak" };
          return cmd === "caddy" ? { status: 1, stdout: "", stderr: "config ditolak" } : undefined;
        },
      },
    });
    await assert.rejects(setPanelTunnel(broken.ctx, false), /config ditolak/);
    assert.match(broken.fake.logs.join("\n"), /layanan rusak/);
  });

  const stopWarnings = (/** @type {string[]} */ logs) =>
    logs.filter((l) => l.startsWith("! Layanan tunnel gagal dihentikan: ") && l.includes("gagal uji")).length;

  it("layanan tunnel gagal dihentikan: pintu IP darurat tetap terbuka, satu peringatan", async () => {
    await phase1Server();
    await setPanelIpDoor(context().ctx, false);
    const emergency = context({ system: failing(STOP) });
    assert.equal((await setPanelIpDoor(emergency.ctx, true)).ipOpen, true);
    assert.deepEqual([state().ipOpen, state().tunnel, doors().ipOpen], [true, false, true]);
    assert.equal(read(files().site), SITE_IP);
    assert.equal(stopWarnings(emergency.fake.logs), 1, emergency.fake.logs.join("\n"));
  });

  it("layanan tunnel gagal dihentikan: panel-tunnel off tetap menutup pintunya, satu peringatan", async () => {
    await phase1Server();
    // Menutup tunnel: situs loopback hilang, jadi pintunya tertutup walau layanannya masih jalan.
    await setPanelTunnel(context().ctx, true);
    const closing = context({ system: failing(STOP) });
    assert.equal((await setPanelTunnel(closing.ctx, false)).tunnel, false);
    assert.deepEqual([state().tunnel, doors().tunnel], [false, false]);
    assert.equal(read(files().site), SITE_IP);
    assert.deepEqual(tunnelCalls(closing.fake), [STOP]);
    assert.equal(stopWarnings(closing.fake.logs), 1, closing.fake.logs.join("\n"));
  });

  it("layanan tunnel gagal dihentikan saat pasang pertama: pintu IP tetap menggantikan tunnel", async () => {
    installPanelBundle(env.paths);
    installCloudflared();
    const first = await run(["panel-deploy"], { system: failing(STOP) });
    assert.equal(first.code, 0, first.out);
    assert.deepEqual([state().tunnel, state().ipOpen], [false, true]);
    assert.equal(read(files().site), SITE_IP);
    assert.ok(first.out.split("\n").includes("! Tunnel panel tidak berjalan; akses melalui alamat IP diaktifkan sebagai gantinya."), first.out);
    assert.equal(stopWarnings(first.fake.logs), 1, first.out);
  });

  it("panel yang sudah dihapus lalu dipasang lagi dihitung pasang pertama: tunnel mati → pintu IP dibuka", async () => {
    installPanelBundle(env.paths);
    installCloudflared();
    const first = await run(["panel-deploy"], { fetch: liveTunnel });
    assert.deepEqual([first.code, state().tunnel, state().ipOpen], [0, true, false], first.out);
    const removed = context();
    assert.equal(await main(["remove", "panel"], { ...removed.ctx, ask: async () => "panel" }), 0);
    const again = await run(["panel-deploy"]);
    assert.equal(again.code, 0, again.out);
    assert.deepEqual([state().tunnel, state().ipOpen], [false, true], again.out);
  });

  it("remove panel mengeluarkan app-panel dari platform-admin, juga tanpa --purge; app lain tidak", async () => {
    for (const purge of [[], ["--purge"]]) {
      installPanelBundle(env.paths);
      assert.equal((await run(["panel-deploy"])).code, 0);
      const removed = context();
      assert.equal(await main(["remove", "panel", ...purge], { ...removed.ctx, ask: async () => "panel" }), 0);
      const { calls } = removed.fake;
      const left = calls.indexOf("gpasswd -d app-panel platform-admin");
      assert.ok(left > calls.indexOf("systemctl disable --now --quiet app@panel.service"), calls.join("\n"));
      if (purge.length > 0) assert.ok(left < calls.indexOf("userdel app-panel"));
    }
    assert.equal(await main(["register", "words"], context().ctx), 0);
    const other = context();
    assert.equal(await main(["remove", "words"], { ...other.ctx, ask: async () => "words" }), 0);
    assert.ok(!other.fake.calls.some((c) => c.startsWith("gpasswd")));
  });

  it("gagal keluar dari platform-admin: penghapusan tetap selesai dengan peringatan", async () => {
    installPanelBundle(env.paths);
    assert.equal((await run(["panel-deploy"])).code, 0);
    for (const [status, warned] of /** @type {[number, boolean][]} */ ([[1, true], [3, false]])) {
      if (!isRegistered(env.paths, "panel")) assert.equal((await run(["panel-deploy"])).code, 0);
      const removed = context({ system: { runHook: (cmd) => (cmd === "gpasswd" ? { status, stdout: "", stderr: "gagal" } : undefined) } });
      assert.equal(await main(["remove", "panel"], { ...removed.ctx, ask: async () => "panel" }), 0);
      assert.equal(removed.fake.logs.some((line) => line.startsWith("! app-panel") && line.includes("platform-admin")), warned, String(status));
      assert.equal(isRegistered(env.paths, "panel"), false);
    }
  });

  it("key deploy untuk panel yang sudah terpasang ditolak dan menunjuk panel-deploy", async () => {
    installPanelBundle(env.paths);
    // Belum terdaftar: --rotate-key juga tidak boleh membuatnya.
    for (const step of ["sebelum", "sesudah"]) {
      const keys = read(env.paths.deployAuthorizedKeys);
      for (const args of [["--rotate-key"], ...(step === "sesudah" ? [[]] : [])]) {
        const r = await run(["register", "panel", ...args]);
        assert.equal(r.code, 1);
        assert.match(r.out, /sudo shiplite panel-deploy/);
        assert.doesNotMatch(r.out, /PRIVATE KEY|--rotate-key/);
      }
      assert.equal(read(env.paths.deployAuthorizedKeys), keys);
      if (step === "sebelum") assert.equal(isRegistered(env.paths, "panel"), false);
      assert.equal((await run(["panel-deploy"])).code, 0, step);
    }
  });

  it("setPanelTunnel buka: ditolak tanpa cloudflared atau sebelum panel dipasang; tidak ada file yang berubah", async () => {
    await assert.rejects(setPanelTunnel(context().ctx, true), /panel belum dipasang: sudo shiplite panel-deploy/);
    await phase1Server();
    const before = snapshot();
    fs.rmSync(env.paths.cloudflaredBin);
    const missing = context();
    await assert.rejects(setPanelTunnel(missing.ctx, true), {
      name: "DeployError",
      message:
        "cloudflared belum terpasang; jalankan installer lagi: curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash",
    });
    installCloudflared();
    assert.deepEqual(missing.fake.calls, []);
    assert.deepEqual(snapshot(), before);
    assert.equal((await setPanelTunnel(context().ctx, true)).tunnel, true);
  });

  it("setPanelTunnel buka, layanan gagal menyala: Caddy, doors.json, dan panel.json kembali, lalu DeployError", async () => {
    await phase1Server();
    const before = snapshot();
    const { fake, ctx } = context({ system: failing(START) });
    await assert.rejects(setPanelTunnel(ctx, true), { name: "DeployError", message: /tunnel panel gagal dinyalakan: [^]*gagal uji/ });
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(tunnelCalls(fake), [START, STOP]);
    assert.equal(fake.calls.filter((c) => c === "systemctl reload caddy").length, 2);
  });

  it("setPanelTunnel tidak menunggu alamat", async () => {
    await phase1Server();
    const { fake, ctx } = context({ tunnelWaitMs: 60_000 });
    fake.sys.sleep = async () => assert.fail("tidak boleh menunggu");
    ctx.fetch = /** @type {typeof fetch} */ (async () => assert.fail("tidak boleh membaca metrics"));
    assert.equal((await setPanelTunnel(ctx, true)).tunnel, true);
  });

  it("setPanelTunnel dari panel: buka saat Access aktif dan tutup tanpa pintu lain ditolak; dari terminal boleh", async () => {
    await phase1Server("--domain", "panel.example.com");
    const { fake, ctx } = context();
    await setPanelAccess(ctx, { teamDomain: "tim", aud: AUD });
    await assert.rejects(setPanelTunnel(ctx, true, { fromPanel: true }), {
      message: "Access aktif: akses melalui tunnel hanya dapat diaktifkan dari terminal (sudo shiplite panel-tunnel on)",
    });
    assert.equal(state().tunnel, false);
    assert.equal((await setPanelTunnel(ctx, true)).tunnel, true);
    // Ada domain: boleh ditutup dari panel.
    assert.equal((await setPanelTunnel(ctx, false, { fromPanel: true })).tunnel, false);

    await setPanelAccess(ctx, null);
    await setPanelTunnel(ctx, true, { fromPanel: true });
    await setPanelDomain(ctx, null);
    await assert.rejects(setPanelTunnel(ctx, false, { fromPanel: true }), {
      message: "akses melalui tunnel tidak dapat dinonaktifkan dari panel selama belum ada jalur akses lain",
    });
    assert.equal(state().tunnel, true);
    // Pintu IP terbuka cukup sebagai pintu lain.
    await setPanelIpDoor(ctx, true, { fromPanel: true });
    assert.equal((await setPanelTunnel(ctx, false, { fromPanel: true })).tunnel, false);
    assert.ok(!fake.logs.includes(LOCKED), fake.logs.join("\n"));

    // Dari terminal semua pintu boleh ditutup, dengan peringatan.
    await setPanelTunnel(ctx, true);
    await setPanelIpDoor(ctx, false);
    assert.ok(!fake.logs.includes(LOCKED), fake.logs.join("\n"));
    await setPanelTunnel(ctx, false);
    assert.ok(fake.logs.includes(LOCKED), fake.logs.join("\n"));
  });

  it("Access dinyalakan (panel atau panel-deploy) menutup tunnel; tunnel cukup sebagai pintu lain untuk IP dan domain", async () => {
    await phase1Server();
    const { fake, ctx } = context();
    await setPanelTunnel(ctx, true);
    // Tanpa domain: pintu IP boleh ditutup dari panel karena tunnel terbuka.
    assert.equal((await setPanelIpDoor(ctx, false, { fromPanel: true })).ipOpen, false);
    await setPanelDomain(ctx, "panel.example.com");
    const released = await setPanelDomain(ctx, null);
    assert.deepEqual([released.domain, released.ipOpen, released.tunnel], [null, false, true]);
    assert.equal(read(files().site), SITE_TUNNEL);

    await setPanelDomain(ctx, "panel.example.com");
    fake.calls.length = 0;
    const locked = await setPanelAccess(ctx, { teamDomain: "tim", aud: AUD });
    assert.deepEqual([locked.ipOpen, locked.tunnel], [false, false]);
    assert.deepEqual(tunnelCalls(fake), [STOP]);
    assert.equal((await setPanelAccess(ctx, null)).tunnel, false, "mematikan Access tidak membuka tunnel");

    await setPanelTunnel(ctx, true);
    const r = await run(["panel-deploy", "--access-team", "tim", "--access-aud", AUD], { fetch: liveTunnel });
    assert.equal(r.code, 0, r.out);
    assert.equal(state().tunnel, false);
    assert.deepEqual(tunnelCalls(r.fake), [STOP]);
    assert.ok(!r.out.includes(HOST), r.out);
  });

  it("pintu lain tetap bisa diubah walau layanan tunnel yang sudah terbuka gagal dinyalakan", async () => {
    await phase1Server();
    await setPanelTunnel(context().ctx, true);
    const r = await run(["panel-ip", "off"], { system: failing(START) });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual([state().ipOpen, state().tunnel], [false, true]);
    assert.ok(r.out.split("\n").includes(TUNNEL_DOWN), r.out);
  });

  it("server baru dengan cloudflared: tunnel terbuka, pintu IP tertutup, alamat dicetak setelah panel aktif", async () => {
    installPanelBundle(env.paths);
    installCloudflared();
    let activeWhenRead = false;
    const fetchFn = /** @type {typeof fetch} */ (
      async (url, init) => {
        activeWhenRead = readActiveManifest(env.paths, "panel") !== null;
        return liveTunnel(url, init);
      }
    );
    const r = await run(["panel-deploy"], { fetch: fetchFn });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(state(), { version: 3, ip: IP, ipOpen: false, domain: null, access: null, tunnel: true, ipTls: "acme" });
    assert.equal(read(files().site), SITE_TUNNEL);
    assert.equal(read(files().global), null);
    assert.deepEqual(tunnelCalls(r.fake), [START]);
    assert.ok(activeWhenRead, "alamat baru ditunggu setelah panel aktif");
    assert.deepEqual(
      r.out.split("\n").filter((l) => l.startsWith("Panel aktif") || l.startsWith("!")),
      [`Panel aktif: https://${HOST}`],
    );
  });

  it("server baru tanpa cloudflared, SHIPLITE_PANEL_TUNNEL=off, atau Access: tunnel tertutup", async () => {
    for (const reason of ["cloudflared", "env"]) {
      freshServer();
      installPanelBundle(env.paths);
      if (reason !== "cloudflared") installCloudflared();
      const r = await run(["panel-deploy"], { fetch: liveTunnel, env: reason === "env" ? { SHIPLITE_PANEL_TUNNEL: "off" } : {} });
      assert.equal(r.code, 0, r.out);
      assert.deepEqual([state().tunnel, state().ipOpen], [false, true], reason);
      assert.equal(read(files().site), SITE_IP, reason);
      assert.ok(!r.fake.calls.includes(START), reason);
    }
    freshServer();
    installPanelBundle(env.paths);
    installCloudflared();
    const access = await run(["panel-deploy", "--domain", "panel.example.com", "--access-team", "tim", "--access-aud", AUD], { fetch: liveTunnel });
    assert.equal(access.code, 0, access.out);
    assert.deepEqual([state().tunnel, state().ipOpen], [false, false]);
  });

  it("pasang pertama, tunnel tidak hidup atau layanan gagal: pintu IP dibuka sebagai gantinya", async () => {
    for (const reason of ["waktu", "layanan"]) {
      freshServer();
      installPanelBundle(env.paths);
      installCloudflared();
      const r = await run(["panel-deploy"], reason === "layanan" ? { system: failing(START), fetch: liveTunnel } : { tunnelWaitMs: 4000 });
      assert.equal(r.code, 0, r.out);
      assert.deepEqual(state(), { version: 3, ip: IP, ipOpen: true, domain: null, access: null, tunnel: false, ipTls: "acme" });
      assert.equal(read(files().site), SITE_IP);
      assert.equal(doors().ipOpen, true);
      assert.deepEqual(tunnelCalls(r.fake), [START, STOP]);
      const lines = r.out.split("\n");
      assert.ok(lines.includes("! Tunnel panel tidak berjalan; akses melalui alamat IP diaktifkan sebagai gantinya."), r.out);
      assert.ok(lines.includes(`Panel aktif: https://${IP}`), r.out);
      assert.ok(!r.out.includes(HOST), r.out);
    }
  });

  it("deploy pertama gagal lalu diulang: masih pasang pertama, jadi pintu IP tetap jadi cadangan", async () => {
    installPanelBundle(env.paths);
    installCloudflared();
    assert.equal((await run(["panel-deploy"], { system: { activeState: () => "failed" } })).code, 1);
    assert.equal(state().tunnel, true);
    assert.equal(readActiveManifest(env.paths, "panel"), null);
    const retry = await run(["panel-deploy"]);
    assert.equal(retry.code, 0, retry.out);
    assert.deepEqual([state().tunnel, state().ipOpen], [false, true]);
  });

  it("panel.json dihapus lalu dipasang ulang, panel masih aktif: pintu IP tetap jadi cadangan", async () => {
    installPanelBundle(env.paths);
    installCloudflared();
    assert.equal((await run(["panel-deploy"], { fetch: liveTunnel })).code, 0);
    fs.rmSync(env.paths.panelConfig);
    const r = await run(["panel-deploy"]);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual([state().tunnel, state().ipOpen], [false, true]);
    assert.ok(r.out.split("\n").includes(`Panel aktif: https://${IP}`), r.out);
  });

  /** Antarmuka jaringan seperti os.networkInterfaces(). @param {string[]} addresses */
  const nics = (...addresses) => () => ({
    lo: [{ address: "127.0.0.1", netmask: "", family: /** @type {const} */ ("IPv4"), mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
    eth0: addresses.map((address) => ({ address, netmask: "", family: /** @type {const} */ ("IPv4"), mac: "00:00:00:00:00:01", internal: false, cidr: `${address}/24` })),
  });

  it("seluruh Cloudflare tidak terjangkau saat pasang pertama: IP publik dari antarmuka server, pintu IP terbuka", async () => {
    installPanelBundle(env.paths);
    installCloudflared();
    // noTunnel menolak semua fetch: deteksi IP dan status tunnel gagal bersama.
    const r = await run(["panel-deploy"], { detectIp: null, networkInterfaces: nics("10.0.0.5", IP) });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(state(), { version: 3, ip: IP, ipOpen: true, domain: null, access: null, tunnel: false, ipTls: "acme" });
    assert.equal(read(files().site), SITE_IP);
    const lines = r.out.split("\n");
    assert.ok(lines.includes(`! IP publik tidak terdeteksi (IP publik tidak dapat dideteksi: fetch failed); memakai IP antarmuka jaringan server: ${IP}`), r.out);
    assert.ok(lines.includes("! Tunnel panel tidak berjalan; akses melalui alamat IP diaktifkan sebagai gantinya."), r.out);
    assert.ok(lines.includes(`Panel aktif: https://${IP}`), r.out);
  });

  it("seluruh Cloudflare tidak terjangkau dan server tanpa IP publik: hanya jalan SSH, tidak mengaku membuka pintu IP", async () => {
    installPanelBundle(env.paths);
    installCloudflared();
    const r = await run(["panel-deploy"], { detectIp: null, networkInterfaces: nics("10.0.0.5"), env: { SUDO_USER: "budi" } });
    assert.equal(r.code, 0, r.out);
    // Tunnel dibiarkan terbuka: cloudflared terus mencoba, jadi panel terbuka sendiri begitu Cloudflare terjangkau lagi.
    assert.deepEqual(state(), { version: 3, ip: null, ipOpen: false, domain: null, access: null, tunnel: true, ipTls: "acme" });
    assert.deepEqual(tunnelCalls(r.fake), [START]);
    assert.deepEqual(r.out.split("\n").filter((l) => l.startsWith("!") || l.startsWith("  ") || l.startsWith("Panel aktif")), [
      "! IP publik tidak terdeteksi (IP publik tidak dapat dideteksi: fetch failed)",
      "! Tunnel panel tidak berjalan dan IP publik tidak diketahui. Masuk melalui SSH tunnel: ssh -L 4600:127.0.0.1:4600 budi@<ip-server>  lalu buka http://localhost:4600",
    ]);
    assert.ok(!/pintu IP dibuka|sertifikat/.test(r.out), r.out);
  });

  it("deteksi gagal: IP tersimpan didahulukan dari antarmuka; panel-ip on memakai IP antarmuka", async () => {
    await phase1Server();
    const kept = await run(["panel-deploy"], { detectIp: detectFail, networkInterfaces: nics(IP2) });
    assert.equal(kept.code, 0, kept.out);
    assert.equal(state().ip, IP);
    freshServer();
    installPanelBundle(env.paths);
    assert.equal((await run(["panel-deploy"], { detectIp: detectFail })).code, 0);
    const on = await run(["panel-ip", "on"], { detectIp: detectFail, networkInterfaces: nics(IP2) });
    assert.equal(on.code, 0, on.out);
    assert.deepEqual([state().ip, state().ipOpen], [IP2, true]);
  });

  it("publicInterfaceIp: melewati alamat yang tidak bisa dibuka dari internet", () => {
    const skipped = [
      [0, 0, 0, 0], [10, 0, 0, 5], [100, 64, 0, 1], [100, 127, 255, 254], [127, 0, 0, 1], [169, 254, 1, 1], [172, 16, 0, 1], [172, 31, 255, 1],
      [192, 0, 0, 8], [192, 88, 99, 1], [192, 168, 1, 2], [198, 18, 0, 1], [198, 19, 255, 1], [224, 0, 0, 1], [240, 0, 0, 1], [255, 255, 255, 255],
    ].map((octets) => octets.join("."));
    for (const address of skipped) assert.equal(publicInterfaceIp(nics(address)()), null, address);
    assert.equal(publicInterfaceIp(nics(...skipped, IP, IP2)()), IP);
    // Tepat di luar rentang yang dilewati.
    for (const octets of [[100, 63, 0, 1], [100, 128, 0, 1], [172, 15, 0, 1], [172, 32, 0, 1], [198, 17, 0, 1], [198, 20, 0, 1], [223, 0, 0, 1]]) {
      assert.equal(publicInterfaceIp(nics(octets.join("."))()), octets.join("."));
    }
    // IPv6 dan antarmuka internal tidak dipakai.
    const [nic] = nics(IP)().eth0;
    assert.ok(nic);
    assert.equal(publicInterfaceIp({ lo: [{ ...nic, internal: true }], eth0: [{ ...nic, address: "2001:db8::1", family: "IPv6", scopeid: 0 }], eth1: undefined }), null);
  });

  it("pintu IP tanpa IP bukan pintu lain: dari panel, tunnel tidak bisa ditutup dan domain tidak bisa dilepas", async () => {
    await phase1Server("--domain", "panel.example.com");
    const { ctx } = context();
    await setPanelTunnel(ctx, true);
    // Keadaan yang bisa terjadi: IP tidak pernah terdeteksi, pintu IP tercatat terbuka tanpa situs.
    fs.writeFileSync(env.paths.panelConfig, JSON.stringify({ ...state(), ip: null, ipOpen: true, domain: null }));
    await assert.rejects(setPanelTunnel(ctx, false, { fromPanel: true }), {
      message: "akses melalui tunnel tidak dapat dinonaktifkan dari panel selama belum ada jalur akses lain",
    });
    fs.writeFileSync(env.paths.panelConfig, JSON.stringify({ ...state(), domain: "panel.example.com", tunnel: false }));
    await assert.rejects(setPanelDomain(ctx, null), { message: /aktifkan akses melalui alamat IP terlebih dahulu/ });
    assert.equal(state().domain, "panel.example.com");
    // Dari terminal menutup tunnel tetap boleh.
    fs.writeFileSync(env.paths.panelConfig, JSON.stringify({ ...state(), domain: null, tunnel: true }));
    assert.equal((await setPanelTunnel(ctx, false)).tunnel, false);
  });

  it("panel sudah pernah aktif dan tunnel mati: pintu IP tidak dibuka, hanya peringatan", async () => {
    installPanelBundle(env.paths);
    installCloudflared();
    assert.equal((await run(["panel-deploy"], { fetch: liveTunnel })).code, 0);
    const before = state();
    for (const opts of [{}, { system: failing(START) }]) {
      const r = await run(["panel-deploy"], opts);
      assert.equal(r.code, 0, r.out);
      assert.deepEqual(state(), before);
      assert.equal(r.out.split("\n").filter((l) => l === TUNNEL_DOWN).length, 1, r.out);
      assert.ok(!r.out.includes("pintu IP dibuka"), r.out);
      assert.ok(!r.out.includes("Panel aktif"), r.out);
      assert.deepEqual(tunnelCalls(r.fake), [START]);
    }
  });
});
