// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { main } from "../lib/cli.js";
import { CloudflareError } from "../lib/cloudflare.js";
import { deploy } from "../lib/deploy.js";
import { writeDnsConfig } from "../lib/dns.js";
import {
  normalizeTeamDomain,
  panelDoorsView,
  readPanelState,
  renderPanelGlobal,
  renderPanelSite,
  setPanelAccess,
  setPanelDomain,
  setPanelIpDoor,
} from "../lib/panel.js";
import { appPaths, isRegistered, readActiveManifest, readState } from "../lib/registry.js";
import {
  createTestEnv,
  fakeCloudflare,
  fakeSystem,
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
const TUNNEL =
  "! IP publik tidak diketahui: panel hanya bisa dibuka lewat terowongan SSH (ssh -L 4600:127.0.0.1:4600 <user>@<server>, lalu http://localhost:4600)";

// Teks situs persis (rancangan Task 7).
const SITE_DOMAIN_IP = `# Shiplite: pintu masuk panel, dibuat otomatis oleh \`shiplite panel-deploy\`. Jangan diedit manual.
panel.example.com {
\tencode zstd gzip
\theader -Server
\trequest_body {
\t\tmax_size 64KB
\t}
\treverse_proxy 127.0.0.1:4600 {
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
\trequest_body {
\t\tmax_size 64KB
\t}
\treverse_proxy 127.0.0.1:4600 {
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
\trequest_body {
\t\tmax_size 64KB
\t}
\treverse_proxy 127.0.0.1:4600 {
\t\theader_up X-Real-IP {client_ip}
\t\theader_up X-Shiplite-Entry ip
\t}
}
`;
const SITE_DOMAIN = `# Shiplite: pintu masuk panel, dibuat otomatis oleh \`shiplite panel-deploy\`. Jangan diedit manual.
panel.example.com {
\tencode zstd gzip
\theader -Server
\trequest_body {
\t\tmax_size 64KB
\t}
\treverse_proxy 127.0.0.1:4600 {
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
\trequest_body {
\t\tmax_size 64KB
\t}
\treverse_proxy 127.0.0.1:4600 {
\t\theader_up X-Real-IP {client_ip}
\t\theader_up X-Shiplite-Entry ip
\t}
}
`;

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
  throw new CloudflareError("IP publik tidak bisa dideteksi: connect ETIMEDOUT", 0);
};

/**
 * @typedef {object} RunOptions
 * @property {() => Promise<string>} [detectIp]
 * @property {Record<string, string>} [env]
 * @property {boolean} [caddyValid]
 * @property {ReturnType<typeof fakeCloudflare>} [cf]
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
      detectIp: opts.detectIp ?? detectOk,
      env: opts.env ?? {},
      ...(opts.cf ? { cloudflare: opts.cf.factory } : {}),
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
  it("server baru: panel-deploy tanpa opsi => terdaftar tanpa key deploy, anggota platform-agent, IP terdeteksi, pintu IP terbuka, doors.json 0640 root:app-panel, _panel.caddy + default_sni, panel.json version 2", async () => {
    installPanelBundle(env.paths);
    const r = await run(["panel-deploy"]);
    assert.equal(r.code, 0, r.out);
    const f = files();

    assert.ok(isRegistered(env.paths, "panel"));
    assert.ok(!(read(env.paths.deployAuthorizedKeys) ?? "").includes("deploy-panel"), "tanpa key deploy GitHub");
    assert.ok(!r.fake.calls.some((c) => c.startsWith("ssh-keygen")), r.fake.calls.join("\n"));
    assert.ok(r.fake.calls.includes("usermod -aG platform-agent app-panel"), r.fake.calls.join("\n"));

    assert.deepEqual(state(), { version: 2, ip: IP, ipOpen: true, domain: null, access: null, ipTls: "acme" });
    assert.equal(fs.statSync(f.state).mode & 0o777, 0o600);
    assert.deepEqual(doors(), { ip: IP, ipOpen: true, domain: null, access: null });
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
    assert.ok(!r.out.includes("terowongan SSH"), r.out);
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
    assert.match(r.out, /^! IP publik tidak terdeteksi \(IP publik tidak bisa dideteksi: connect ETIMEDOUT\); memakai IP tersimpan$/m);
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
    assert.deepEqual(state(), { version: 2, ip: null, ipOpen: true, domain: null, access: null, ipTls: "acme" });
    assert.deepEqual(doors(), { ip: null, ipOpen: true, domain: null, access: null });
    assert.equal(read(files().site), null);
    assert.equal(read(files().global), null);
    assert.ok(none.out.split("\n").includes(TUNNEL), none.out);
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
      ipTls: "acme",
    });

    const r = await run(["panel-deploy"]);
    assert.equal(r.code, 0, r.out);
    const f = files();
    const access = { teamDomain: "tim.cloudflareaccess.com", aud: "abc123" };
    assert.deepEqual(state(), { version: 2, ip: IP, ipOpen: false, domain: "panel.example.com", access, ipTls: "acme" });
    assert.deepEqual(doors(), { ip: IP, ipOpen: false, domain: "panel.example.com", access });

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
    assert.ok(r.fake.calls.some((c) => c.startsWith(`chown deploy:deploy ${env.paths.deployAuthorizedKeys}`)), r.fake.calls.join("\n"));
    assert.ok(r.out.split("\n").includes("key deploy panel lama dihapus"), r.out);
    assert.ok(r.fake.calls.includes("usermod -aG platform-agent app-panel"));

    assert.deepEqual(readActiveManifest(env.paths, "panel")?.domains, []);
    assert.match(r.out, /^Panel aktif: https:\/\/panel\.example\.com$/m);
    assert.ok(!r.out.includes(`https://${IP}`), r.out);

    // Kedua kali: tidak ada lagi yang dimigrasi.
    const again = await run(["panel-deploy"]);
    assert.equal(again.code, 0, again.out);
    assert.ok(!again.out.includes("key deploy panel lama dihapus"), again.out);
    assert.deepEqual(state().access, access);
  });

  it("--access-team/--access-aud tanpa domain ditolak; dengan domain: pintu IP tertutup", async () => {
    installPanelBundle(env.paths);
    assert.equal((await run(["panel-deploy"])).code, 0);
    const before = snapshot();

    const noDomain = await run(["panel-deploy", "--access-team", "tim", "--access-aud", AUD]);
    assert.equal(noDomain.code, 1);
    assert.match(noDomain.out, /Access butuh domain panel/);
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
    assert.deepEqual(state(), { version: 2, ip: IP, ipOpen: false, domain: "panel.example.com", access, ipTls: "acme" });
    assert.deepEqual(doors(), { ip: IP, ipOpen: false, domain: "panel.example.com", access });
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
    assert.deepEqual(state(), { version: 2, ip: IP, ipOpen: false, domain: "panel.example.com", access: null, ipTls: "acme" });
    assert.deepEqual(doors(), { ip: IP, ipOpen: false, domain: "panel.example.com", access: null });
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
      assert.ok(r.out.includes("✗ matikan Access dulu (--no-access) atau isi Access baru di perintah yang sama"), r.out);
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
    assert.deepEqual(state(), { version: 2, ip: IP, ipOpen: false, domain: null, access: null, ipTls: "acme" });
    assert.equal(read(files().site), null);
    assert.ok(off.out.split("\n").includes("! Panel tidak bisa dibuka sampai: sudo shiplite panel-ip on"), off.out);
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
  const base = { ip: IP, ipOpen: true, domain: "panel.example.com", access: null, ipTls: "acme" };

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
    assert.equal(renderPanelSite(base, 4601), SITE_DOMAIN_IP.replaceAll("127.0.0.1:4600", "127.0.0.1:4601"));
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
    assert.ok(!off.out.includes("tidak bisa dibuka"), off.out);

    const on = await run(["panel-ip", "on"]);
    assert.equal(on.code, 0, on.out);
    assert.equal(state().ipOpen, true);
    assert.deepEqual(doors(), { ip: IP, ipOpen: true, domain: "panel.example.com", access: null });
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
    assert.ok(off.out.split("\n").includes("! Panel tidak bisa dibuka sampai: sudo shiplite panel-ip on"), off.out);
    assert.deepEqual(doors(), { ip: null, ipOpen: false, domain: null, access: null });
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
    assert.ok(tunnel.out.split("\n").includes(TUNNEL), tunnel.out);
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
    assert.deepEqual(state(), { version: 2, ...closed });
  });

  it("setPanelDomain dan setPanelAccess: aturan pintu; panelDoorsView memuat dnsAuto", async () => {
    const { ctx } = context();
    await assert.rejects(setPanelDomain(ctx, "panel.example.com"), /panel belum dipasang: sudo shiplite panel-deploy/);
    await assert.rejects(setPanelAccess(ctx, null), /panel belum dipasang: sudo shiplite panel-deploy/);
    await assert.rejects(setPanelIpDoor(ctx, true), /panel belum dipasang: sudo shiplite panel-deploy/);

    installPanelBundle(env.paths);
    assert.equal((await run(["panel-deploy"])).code, 0);
    await assert.rejects(setPanelAccess(ctx, { teamDomain: "tim", aud: AUD }), /Access butuh domain panel/);
    await assert.rejects(setPanelDomain(ctx, "bukan domain"), /domain/);
    await assert.rejects(setPanelDomain(ctx, "203.0.113.10"), /domain/);

    const withDomain = await setPanelDomain(ctx, " Panel.Example.COM ");
    assert.equal(withDomain.domain, "panel.example.com");
    assert.equal(read(files().site), SITE_DOMAIN_IP);
    assert.deepEqual(panelDoorsView(env.paths, withDomain), { ip: IP, ipOpen: true, domain: "panel.example.com", access: null, dnsAuto: false });

    const locked = await setPanelAccess(ctx, { teamDomain: "https://Tim.cloudflareaccess.com", aud: AUD });
    assert.deepEqual(locked.access, { teamDomain: "tim.cloudflareaccess.com", aud: AUD });
    assert.equal(locked.ipOpen, false);
    assert.equal(read(files().site), SITE_DOMAIN);
    await assert.rejects(setPanelDomain(ctx, "baru.example.com"), /Access/);
    await assert.rejects(setPanelAccess(ctx, { teamDomain: "tim.example.com", aud: AUD }), /team domain Access tidak valid/);

    const unlocked = await setPanelAccess(ctx, null);
    assert.equal(unlocked.access, null);
    assert.equal(unlocked.ipOpen, false, "mematikan Access tidak membuka pintu IP");
    assert.deepEqual(state(), { version: 2, ...unlocked });

    // Melepas domain saat pintu IP tertutup akan mengunci panel: ditolak sampai pintu IP dibuka.
    await assert.rejects(setPanelDomain(ctx, null), /buka pintu IP dulu/);
    assert.equal(state().domain, "panel.example.com");
    await setPanelIpDoor(ctx, true, { fromPanel: true });
    const released = await setPanelDomain(ctx, null);
    assert.equal(released.domain, null);
    assert.equal(read(files().site), SITE_IP);

    writeDnsConfig(env.paths, { apiToken: "cf-token", originIp: IP });
    assert.equal(panelDoorsView(env.paths, unlocked).dnsAuto, true);
  });
});
