// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { execArgs, logsArgs, main } from "../lib/cli.js";
import { deploy } from "../lib/deploy.js";
import { LEGACY_APP_COMMENT_PREFIX, LEGACY_ORIGIN_COMMENT, readDnsConfig, writeDnsConfig } from "../lib/dns.js";
import { readPanelState } from "../lib/panel.js";
import { appPaths, readActiveManifest, writeAppOrigin } from "../lib/registry.js";
import { PHP_BUILDS } from "../lib/runtime-sources.js";
import { platformPaths } from "../lib/system.js";
import {
  BINARY_FILES,
  binaryManifest,
  createTestEnv,
  fakeCloudflare,
  fakeSystem,
  holdLock,
  installPanelBundle,
  makeArchive,
  NODE_FILES,
  nodeManifest,
  PHP_FILES,
  phpManifest,
  PYTHON_FILES,
  pythonManifest,
  exampleZoneRecords,
  installCloudflared,
  TUNNEL_HOST,
  tunnelFetch,
} from "./helpers.js";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

/** @param {import("../lib/cli.js").CliContext["edit"]} [edit] @param {string} [answer] */
function ctx(edit, answer) {
  const fake = fakeSystem();
  return {
    fake,
    context: { paths: env.paths, sys: fake.sys, ...(edit ? { edit } : {}), ask: async () => answer ?? "" },
  };
}

async function registerAndDeploy() {
  await main(["register", "words"], ctx().context);
  const archive = makeArchive(env.root, nodeManifest("words", { required_env: ["TOKEN"] }), NODE_FILES);
  fs.writeFileSync(appPaths(env.paths, "words").env, "TOKEN=rahasia-sekali\n");
  await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "words", sha: "abcdef1", archive, stableMs: 0 });
}

describe("app list", () => {
  it("tabel dan JSON (untuk panel monitoring)", async () => {
    await registerAndDeploy();
    await main(["register", "baru"], ctx().context);
    const { fake, context } = ctx();
    assert.equal(await main(["list"], context), 0);
    const table = fake.logs.join("\n");
    assert.match(table, /^APP\s+TIPE\s+STATUS/m);
    assert.match(table, /^baru\s+-\s+belum deploy/m);
    assert.match(table, /^words\s+node\s+active\s+4300\s+abcdef1/m);

    const json = ctx();
    await main(["list", "--json"], json.context);
    const apps = JSON.parse(json.fake.logs.join("\n"));
    assert.deepEqual(
      apps.map((/** @type {{ name: string }} */ a) => a.name),
      ["baru", "words"],
    );
    assert.equal(apps[1].sha, "abcdef1");
  });

  it("names the repository each app is bound to", async () => {
    for (const name of ["words", "baru"]) await main(["register", name], ctx().context);
    writeAppOrigin(env.paths, "words", { repo: { id: 7, fullName: "contoh/words" } });
    const table = ctx();
    await main(["list"], table.context);
    assert.match(table.fake.logs.join("\n"), /REPOSITORI\s+DOMAIN$/m);
    assert.match(table.fake.logs.join("\n"), /^words .*\scontoh\/words\s+-$/m);
    const json = ctx();
    await main(["list", "--json"], json.context);
    assert.deepEqual(JSON.parse(json.fake.logs.join("\n")).map((/** @type {any} */ app) => app.repo), [null, "contoh/words"]);
  });
});

describe("app list tanpa domain", () => {
  it("shiplite list --json untuk app tanpa domain: domains []", async () => {
    await main(["register", "panel"], ctx().context);
    const archive = makeArchive(env.root, nodeManifest("panel", { domains: [], port: 4600 }), NODE_FILES);
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "panel", sha: "abcdef1", archive, stableMs: 0, dns: false });
    const json = ctx();
    await main(["list", "--json"], json.context);
    const apps = JSON.parse(json.fake.logs.join("\n"));
    assert.deepEqual(apps[0].domains, []);
    const table = ctx();
    await main(["list"], table.context);
    assert.match(table.fake.logs.join("\n"), /^panel\s+node\s+active\s+4600.*-$/m);
  });
});

describe("app list untuk panel", () => {
  it("shiplite list --json: panel memakai domain dari panel.json, tanpa domain → []", async () => {
    installPanelBundle(env.paths);
    const deployCtx = { paths: env.paths, sys: fakeSystem().sys, env: {}, detectIp: async () => "203.0.113.10" };
    assert.equal(await main(["panel-deploy", "--ip", "203.0.113.10", "--domain", "panel.example.com"], deployCtx), 0);
    assert.deepEqual(readActiveManifest(env.paths, "panel")?.domains, []);
    const listed = async () => {
      const json = ctx();
      await main(["list", "--json"], json.context);
      return JSON.parse(json.fake.logs.join("\n")).find((/** @type {{ name: string }} */ a) => a.name === "panel");
    };
    assert.deepEqual((await listed()).domains, ["panel.example.com"]);
    assert.equal(await main(["panel-deploy", "--no-domain"], deployCtx), 0);
    assert.deepEqual((await listed()).domains, []);
    // panel.json rusak tidak menggagalkan daftar app
    fs.writeFileSync(env.paths.panelConfig, "{rusak");
    assert.deepEqual((await listed()).domains, []);
  });
});

describe("app env", () => {
  it("--keys hanya menampilkan nama variabel, tidak pernah nilainya", async () => {
    await registerAndDeploy();
    const { fake, context } = ctx();
    await main(["env", "words", "--keys"], context);
    const output = fake.logs.join("\n");
    assert.match(output, /TOKEN/);
    assert.doesNotMatch(output, /rahasia/);
  });

  it("hasil edit valid disimpan (600); tidak valid → .env lama tetap", async () => {
    await registerAndDeploy();
    const file = appPaths(env.paths, "words").env;

    const bad = ctx((draft) => fs.writeFileSync(draft, "TOKEN=baru\nINI SALAH\n"));
    assert.equal(await main(["env", "words"], bad.context), 1);
    assert.equal(fs.readFileSync(file, "utf8"), "TOKEN=rahasia-sekali\n");
    assert.ok(bad.fake.logs.join("\n").includes("TIDAK disimpan"));

    const good = ctx((draft) => fs.writeFileSync(draft, "TOKEN=baru\nURL=https://a.b"));
    assert.equal(await main(["env", "words"], good.context), 0);
    assert.equal(fs.readFileSync(file, "utf8"), "TOKEN=baru\nURL=https://a.b\n");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.match(good.fake.logs.join("\n"), /sudo shiplite restart words/);
    assert.deepEqual(
      fs.readdirSync(appPaths(env.paths, "words").shared).filter((f) => f.startsWith(".env.edit")),
      [],
    );
  });
});

describe("app remove", () => {
  it("konfirmasi salah → tidak ada yang dihapus", async () => {
    await registerAndDeploy();
    const { context } = ctx(undefined, "salah");
    assert.equal(await main(["remove", "words"], context), 1);
    assert.ok(fs.existsSync(appPaths(env.paths, "words").site));
  });

  it("tanpa --purge: config dan key dicabut, data tetap; --purge: semua hilang", async () => {
    await registerAndDeploy();
    const app = appPaths(env.paths, "words");
    const { fake, context } = ctx(undefined, "words");
    assert.equal(await main(["remove", "words"], context), 0);
    assert.equal(fs.existsSync(app.site), false);
    assert.equal(fs.existsSync(app.dropInDir), false);
    assert.equal(fs.readFileSync(env.paths.deployAuthorizedKeys, "utf8"), "");
    assert.ok(fs.existsSync(app.env));
    assert.ok(fake.calls.includes("systemctl disable --now --quiet app@words.service"));

    await main(["register", "words"], ctx().context);
    assert.equal(await main(["remove", "words", "--purge"], ctx(undefined, "words").context), 0);
    assert.equal(fs.existsSync(app.dir), false);
  });
});

describe("remove dan env-set memakai kunci app", () => {
  it("remove menulis authorized_keys dengan chown deploy:deploy sebelum rename", async () => {
    await registerAndDeploy();
    await main(["register", "lain"], ctx().context);
    const file = env.paths.deployAuthorizedKeys;
    const before = fs.readFileSync(file, "utf8");
    const other = `${before.split("\n").find((line) => line.endsWith(" deploy-lain"))}\n`;
    /** @type {{ target: string, live: string, next: string, mode: number }[]} */
    const seen = [];
    const fake = fakeSystem({
      runHook: (cmd, args) => {
        if (cmd === "chown" && args[1] === "deploy:deploy") {
          const target = args[2] ?? "";
          seen.push({ target, live: fs.readFileSync(file, "utf8"), next: fs.readFileSync(target, "utf8"), mode: fs.statSync(target).mode & 0o777 });
        }
        return undefined;
      },
    });
    assert.equal(await main(["remove", "words"], { paths: env.paths, sys: fake.sys, ask: async () => "words" }), 0, fake.logs.join("\n"));
    assert.deepEqual(seen, [{ target: `${file}.tmp`, live: before, next: other, mode: 0o600 }]);
    assert.equal(fs.readFileSync(file, "utf8"), other);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["authorized_keys"]);
  });

  it("remove dan env-set saat app di-deploy: tidak ada yang berubah; remove melepas kuncinya", async () => {
    await registerAndDeploy();
    const app = appPaths(env.paths, "words");
    const free = holdLock(app.lock, "deploy");
    const removing = ctx(undefined, "words");
    assert.equal(await main(["remove", "words"], removing.context), 1);
    assert.match(removing.fake.logs.join("\n"), /✗ app sedang di-deploy; coba lagi nanti/);
    assert.deepEqual(removing.fake.calls, []);
    assert.ok(fs.existsSync(app.site));
    const setting = ctx();
    assert.equal(await main(["env-set", "words", "TOKEN"], { ...setting.context, readSecret: async () => "baru" }), 1);
    assert.equal(fs.readFileSync(app.env, "utf8"), "TOKEN=rahasia-sekali\n");
    free();
    assert.equal(await main(["remove", "words"], ctx(undefined, "words").context), 0);
    assert.equal(fs.existsSync(app.lock), false);
  });

  it("remove --purge: registrasi hilang sebelum kunci, jadi yang menunggu tidak menghidupkan sisa app", async () => {
    await registerAndDeploy();
    const app = appPaths(env.paths, "words");
    const real = fs.renameSync;
    /** @type {boolean[]} */
    const registered = [];
    const spy = mock.method(fs, "renameSync", (/** @type {fs.PathLike} */ from, /** @type {fs.PathLike} */ to) => {
      if (from === app.dir) registered.push(fs.existsSync(app.registration));
      return real(from, to);
    });
    try {
      assert.equal(await main(["remove", "words", "--purge"], ctx(undefined, "words").context), 0);
    } finally {
      spy.mock.restore();
    }
    assert.deepEqual(registered, [false]);
    assert.equal(fs.existsSync(app.dir), false);
  });
});

describe("perintah lain", () => {
  it("tanpa perintah / perintah tidak dikenal → bantuan, kode 1", async () => {
    const empty = ctx();
    assert.equal(await main([], empty.context), 1);
    assert.match(empty.fake.logs.join("\n"), /Pemakaian: sudo shiplite/);
    assert.equal(await main(["entah"], ctx().context), 1);
  });

  it("nama app tidak valid / belum terdaftar ditolak", async () => {
    assert.equal(await main(["register", "Bad Name"], ctx().context), 1);
    assert.equal(await main(["status", "hantu"], ctx().context), 1);
  });
});

describe("app exec", () => {
  it("systemd-run sebagai user app, env dari shared/.env, folder release aktif; node → path absolut", () => {
    assert.deepEqual(execArgs(env.paths, "words", ["node", "dist/cli/user-create.js", "--admin"], true), [
      "--quiet",
      "--wait",
      "--collect",
      "--pty",
      "--uid=app-words",
      "--gid=app-words",
      "--property",
      `EnvironmentFile=${appPaths(env.paths, "words").env}`,
      "--property",
      `WorkingDirectory=${appPaths(env.paths, "words").current}`,
      "--setenv=NODE_ENV=production",
      "--",
      "/usr/bin/node",
      "dist/cli/user-create.js",
      "--admin",
    ]);
    assert.equal(execArgs(env.paths, "words", ["ls"], false)[3], "--pipe");
  });

  it("app python: \"python\" = python3.<versi deploy.json> dengan PYTHONPATH=vendor", async () => {
    await main(["register", "tools"], ctx().context);
    const archive = makeArchive(env.root, pythonManifest("tools"), PYTHON_FILES);
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "tools", sha: "a1b2c3d", archive, stableMs: 0 });
    const args = execArgs(env.paths, "tools", ["python", "-m", "flask", "routes"], false);
    assert.deepEqual(args.slice(args.indexOf("--") - 2), [
      "--setenv=PYTHONPATH=vendor",
      "--setenv=PYTHONDONTWRITEBYTECODE=1",
      "--",
      "/usr/bin/python3.12",
      "-m",
      "flask",
      "routes",
    ]);
  });

  it("exec app php: php → pembungkus php versi app, PHP_BINARY untuk proses anak PHP", async () => {
    await main(["register", "toko"], ctx().context);
    const archive = makeArchive(env.root, phpManifest("toko", { php_ini: "config/php" }), { ...PHP_FILES, "config/php/a.ini": "x=1\n" });
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "toko", sha: "a1b2c3d", archive, stableMs: 0 });
    const app = appPaths(env.paths, "toko");
    const args = execArgs(env.paths, "toko", ["php", "artisan", "migrate"], false);
    assert.deepEqual(args.slice(args.indexOf("--") - 2), [
      `--setenv=PHP_BINARY=${env.paths.runtimes}/php/8.4/php`,
      `--setenv=PHP_INI_SCAN_DIR=:${app.current}/config/php`,
      "--",
      `${env.paths.runtimes}/php/8.4/php`,
      "artisan",
      "migrate",
    ]);
  });

  it("exec app binary: perintah biasa (ls) tidak diubah jadi file di release; ./program tetap di release", async () => {
    await main(["register", "api"], ctx().context);
    const archive = makeArchive(env.root, binaryManifest("api"), BINARY_FILES, {}, { api: 0o755 });
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "api", sha: "a1b2c3d", archive, stableMs: 0 });
    const app = appPaths(env.paths, "api");
    const after = (/** @type {string[]} */ args) => args.slice(args.indexOf("--") + 1);
    assert.deepEqual(after(execArgs(env.paths, "api", ["ls", "-la"], false)), ["ls", "-la"]);
    assert.deepEqual(after(execArgs(env.paths, "api", ["./api", "--version"], false)), [`${app.current}/api`, "--version"]);
  });

  it("tanpa perintah / app belum deploy ditolak", async () => {
    await main(["register", "words"], ctx().context);
    const noCmd = ctx();
    assert.equal(await main(["exec", "words"], noCmd.context), 1);
    assert.match(noCmd.fake.logs.join("\n"), /perintah wajib diisi/);
    const notDeployed = ctx();
    assert.equal(await main(["exec", "words", "ls"], notDeployed.context), 1);
    assert.match(notDeployed.fake.logs.join("\n"), /belum pernah di-deploy/);
  });
});

describe("perintah DNS (dns-setup, dns-status, dns-sync, dns-origin, remove)", () => {
  const TOKEN = "cf-token-rahasia-123";
  const SERVER_IP = "203.0.113.10";
  const OTHER_IP = "198.51.100.20";
  const ORIGIN = "origin.example.com";

  /** @typedef {import("./helpers.js").ZoneRecord} ZoneRecord */

  /**
   * @param {string} id
   * @param {string} type
   * @param {string} name
   * @param {string} content
   * @param {string | null} comment
   * @returns {ZoneRecord}
   */
  const zr = (id, type, name, content, comment) => ({ zoneId: "z1", id, type, name, content, proxied: true, comment });
  const ownOrigin = (/** @type {string} */ ip) => zr("o1", "A", ORIGIN, ip, "shiplite: origin");

  /**
   * @param {ReturnType<typeof fakeCloudflare>} cf
   * @param {{ answers?: string[], secret?: string, detected?: string }} [opts]
   */
  function dnsCtx(cf, opts = {}) {
    const fake = fakeSystem();
    const answers = [...(opts.answers ?? [])];
    return {
      fake,
      context: {
        paths: env.paths,
        sys: fake.sys,
        cloudflare: cf.factory,
        ask: async () => answers.shift() ?? "",
        readSecret: async () => opts.secret ?? TOKEN,
        detectIp: async () => opts.detected ?? SERVER_IP,
      },
    };
  }

  /**
   * Register + deploy tanpa dns.json (Cloudflare belum dipakai).
   * @param {string} name
   * @param {number} port
   */
  async function deployApp(name, port) {
    await main(["register", name], ctx().context);
    const archive = makeArchive(env.root, nodeManifest(name, { port }), NODE_FILES);
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name, sha: "abcdef1", archive, stableMs: 0 });
  }

  /** @param {string} domain */
  function addCertificate(domain) {
    const dir = path.join(env.paths.caddyCertificates, "acme-v02.api.letsencrypt.org-directory", domain);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${domain}.crt`), "cert");
  }

  /** @param {ReturnType<typeof fakeCloudflare>} cf @param {string} name */
  const named = (cf, name) => cf.records.filter((r) => r.name === name && ["A", "AAAA", "CNAME"].includes(r.type));
  const WRITES = /^(createRecord|updateRecord|deleteRecord|replaceRecords)/;

  it("dns-setup --ip: token diverifikasi, config 600 disimpan, tidak ada record yang ditulis", async () => {
    const cf = fakeCloudflare({ records: exampleZoneRecords() });
    const { context, fake } = dnsCtx(cf);
    assert.equal(await main(["dns-setup", "--ip", SERVER_IP], context), 0);
    assert.deepEqual(readDnsConfig(env.paths), { apiToken: TOKEN, originIp: SERVER_IP });
    assert.equal(fs.statSync(env.paths.dnsConfig).mode & 0o777, 0o600);
    assert.deepEqual(cf.calls.filter((c) => WRITES.test(c)), []);
    assert.ok(fake.logs.some((l) => l.includes("example.com")));
    assert.ok(!fake.logs.join("\n").includes(TOKEN));
  });

  it("dns-setup tanpa --ip: IP terdeteksi dipakai setelah dijawab 'ya'", async () => {
    const cf = fakeCloudflare();
    assert.equal(await main(["dns-setup"], dnsCtx(cf, { answers: ["ya"] }).context), 0);
    assert.equal(readDnsConfig(env.paths)?.originIp, SERVER_IP);
  });

  it("dns-setup tanpa --ip: jawaban IPv4 lain dipakai", async () => {
    const cf = fakeCloudflare();
    assert.equal(await main(["dns-setup"], dnsCtx(cf, { answers: ["192.0.2.7"] }).context), 0);
    assert.equal(readDnsConfig(env.paths)?.originIp, "192.0.2.7");
  });

  it("dns-setup dibatalkan: config tidak ditulis", async () => {
    const cf = fakeCloudflare();
    const { context, fake } = dnsCtx(cf, { answers: ["tidak"] });
    assert.equal(await main(["dns-setup"], context), 1);
    assert.equal(readDnsConfig(env.paths), null);
    assert.ok(fake.logs.some((l) => l.includes("203.0.113.10")), "IP terdeteksi ditampilkan sebelum ditanya");
    assert.ok(fake.logs.some((l) => l.includes("dibatalkan")));
  });

  it("dns-setup dengan token yang tidak bisa dipakai: gagal, config tidak ditulis", async () => {
    const cf = fakeCloudflare({ down: true });
    const { context, fake } = dnsCtx(cf);
    assert.equal(await main(["dns-setup", "--ip", SERVER_IP], context), 1);
    assert.equal(readDnsConfig(env.paths), null);
    assert.deepEqual(cf.tokens, [TOKEN]);
    assert.ok(fake.logs.some((l) => l.includes("tidak bisa dihubungi")));
  });

  it("dns-setup ulang dengan token kosong: token lama dipakai, IP diganti", async () => {
    writeDnsConfig(env.paths, { apiToken: "token-lama", originIp: OTHER_IP });
    const cf = fakeCloudflare();
    assert.equal(await main(["dns-setup", "--ip", SERVER_IP], dnsCtx(cf, { secret: "" }).context), 0);
    assert.deepEqual(readDnsConfig(env.paths), { apiToken: "token-lama", originIp: SERVER_IP });
    assert.deepEqual(cf.tokens, ["token-lama"]);
  });

  it("dns-status: origin per zone dan status tiap domain", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), ownOrigin(SERVER_IP), zr("a1", "A", "words.example.com", SERVER_IP, null)] });
    const { context, fake } = dnsCtx(cf);
    assert.equal(await main(["dns-status"], context), 0);
    const text = fake.logs.join("\n");
    assert.match(text, /origin\.example\.com: 203\.0\.113\.10 \(server ini\)/);
    assert.match(text, /words\.example\.com \(words\): manual \(bisa diambil alih\)/);
    assert.deepEqual(cf.calls.filter((c) => WRITES.test(c)), []);
  });

  it("dns-status tanpa dns.json: gagal dengan petunjuk dns-setup", async () => {
    const { context, fake } = dnsCtx(fakeCloudflare());
    assert.equal(await main(["dns-status"], context), 1);
    assert.ok(fake.logs.some((l) => l.includes("sudo shiplite dns-setup")));
  });

  it("dns-sync: A manual semua app diambil alih", async () => {
    await deployApp("words", 4300);
    await deployApp("kata", 4301);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({
      records: [
        ...exampleZoneRecords(),
        ownOrigin(SERVER_IP),
        zr("a1", "A", "words.example.com", SERVER_IP, null),
        zr("a2", "A", "kata.example.com", SERVER_IP, null),
      ],
    });
    assert.equal(await main(["dns-sync"], dnsCtx(cf).context), 0);
    assert.equal(named(cf, "words.example.com")[0]?.comment, "shiplite: app words");
    assert.equal(named(cf, "kata.example.com")[0]?.comment, "shiplite: app kata");
  });

  it("dns-sync: satu app bentrok → exit 1, app lain tetap diproses", async () => {
    await deployApp("words", 4300);
    await deployApp("kata", 4301);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({
      records: [...exampleZoneRecords(), ownOrigin(SERVER_IP), zr("a1", "A", "kata.example.com", OTHER_IP, null), zr("a2", "A", "words.example.com", SERVER_IP, null)],
    });
    const { context, fake } = dnsCtx(cf);
    assert.equal(await main(["dns-sync"], context), 1);
    assert.ok(fake.logs.some((l) => l.startsWith("✗ kata")));
    assert.equal(named(cf, "words.example.com")[0]?.type, "CNAME");
  });

  it("dns-sync untuk panel memakai domain dari panel.json", async () => {
    installPanelBundle(env.paths);
    // Satu jam untuk semua deploy panel di test ini (nama release memuat cap waktu).
    const clock = fakeSystem().sys.now;
    /** @param {ReturnType<typeof fakeCloudflare>} cf */
    const panelCtx = (cf) => {
      const made = dnsCtx(cf);
      made.fake.sys.now = clock;
      return made;
    };
    assert.equal(await main(["panel-deploy", "--domain", "panel.example.com"], { ...panelCtx(fakeCloudflare()).context, env: {} }), 0);
    assert.deepEqual(readActiveManifest(env.paths, "panel")?.domains, []);

    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), ownOrigin(SERVER_IP), zr("a1", "A", "panel.example.com", SERVER_IP, null)] });
    const all = dnsCtx(cf);
    assert.equal(await main(["dns-sync"], all.context), 0, all.fake.logs.join("\n"));
    assert.equal(named(cf, "panel.example.com")[0]?.type, "CNAME");
    assert.equal(named(cf, "panel.example.com")[0]?.comment, "shiplite: app panel");
    assert.ok(!all.fake.logs.some((l) => l.includes("tanpa domain")), all.fake.logs.join("\n"));

    // Satu app: record yang terhapus dibuat lagi.
    cf.records.splice(cf.records.findIndex((r) => r.name === "panel.example.com"), 1);
    const one = dnsCtx(cf);
    assert.equal(await main(["dns-sync", "panel"], one.context), 0, one.fake.logs.join("\n"));
    assert.equal(named(cf, "panel.example.com")[0]?.comment, "shiplite: app panel");

    // Domain panel dilepas: record dihapus oleh panel-deploy, dns-sync melewati panel.
    assert.equal(await main(["panel-deploy", "--no-domain"], { ...panelCtx(cf).context, env: {} }), 0);
    assert.deepEqual(named(cf, "panel.example.com"), []);
    const none = dnsCtx(cf);
    assert.equal(await main(["dns-sync"], none.context), 0);
    assert.ok(none.fake.logs.includes("[dns] panel: tanpa domain, dilewati"), none.fake.logs.join("\n"));
  });

  it("dns-origin: origin dipindah ke server ini setelah PINDAH, lalu Caddy di-reload", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    addCertificate("words.example.com");
    const app = zr("c1", "CNAME", "words.example.com", ORIGIN, "shiplite: app words");
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), ownOrigin(OTHER_IP), app] });
    const { context, fake } = dnsCtx(cf, { answers: ["PINDAH"] });
    assert.equal(await main(["dns-origin"], context), 0);
    assert.equal(named(cf, ORIGIN)[0]?.content, SERVER_IP);
    assert.deepEqual(named(cf, "words.example.com"), [app]);
    assert.ok(fake.calls.includes("systemctl reload caddy"));
    assert.ok(fake.logs.some((l) => l.includes(`${OTHER_IP} → ${SERVER_IP}`)));
  });

  it("dns-origin menolak kalau sertifikat domain app belum ada di server ini", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), ownOrigin(OTHER_IP)] });
    const { context, fake } = dnsCtx(cf, { answers: ["PINDAH"] });
    assert.equal(await main(["dns-origin"], context), 1);
    assert.equal(named(cf, ORIGIN)[0]?.content, OTHER_IP);
    assert.ok(fake.logs.some((l) => l.includes("words.example.com")));
  });

  it("dns-origin menolak kalau zone yang dipindah punya domain app yang belum di-deploy di sini", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    addCertificate("words.example.com");
    const cf = fakeCloudflare({
      records: [
        ...exampleZoneRecords(),
        ownOrigin(OTHER_IP),
        zr("c1", "CNAME", "words.example.com", ORIGIN, "shiplite: app words"),
        zr("c2", "CNAME", "kata.example.com", ORIGIN, "shiplite: app kata"),
      ],
    });
    const { context, fake } = dnsCtx(cf, { answers: ["PINDAH"] });
    assert.equal(await main(["dns-origin"], context), 1);
    assert.equal(named(cf, ORIGIN)[0]?.content, OTHER_IP);
    assert.ok(fake.logs.some((l) => l.includes("kata")));
    assert.equal(await main(["dns-origin", "--force"], dnsCtx(cf, { answers: ["PINDAH"] }).context), 0);
    assert.equal(named(cf, ORIGIN)[0]?.content, SERVER_IP);
  });

  it("dns-origin: origin dan record app berkomentar lama dikenali; origin yang dipindah tetap berkomentar lama (jalan mundur)", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    addCertificate("words.example.com");
    const cf = fakeCloudflare({
      records: [
        ...exampleZoneRecords(),
        zr("o1", "A", ORIGIN, OTHER_IP, LEGACY_ORIGIN_COMMENT),
        zr("c1", "CNAME", "words.example.com", ORIGIN, `${LEGACY_APP_COMMENT_PREFIX}words`),
        zr("c2", "CNAME", "kata.example.com", ORIGIN, `${LEGACY_APP_COMMENT_PREFIX}kata`),
      ],
    });
    // kata (record berkomentar lama) belum di-deploy di sini: ikut terhitung, jadi ditolak tanpa --force.
    const { context, fake } = dnsCtx(cf, { answers: ["PINDAH"] });
    assert.equal(await main(["dns-origin"], context), 1);
    assert.ok(fake.logs.some((l) => l.includes("kata")));
    assert.equal(named(cf, ORIGIN)[0]?.content, OTHER_IP);
    assert.equal(await main(["dns-origin", "--force"], dnsCtx(cf, { answers: ["PINDAH"] }).context), 0);
    assert.deepEqual(
      named(cf, ORIGIN).map(({ id, content, comment }) => ({ id, content, comment })),
      [{ id: "o1", content: SERVER_IP, comment: LEGACY_ORIGIN_COMMENT }],
    );
    assert.deepEqual(
      ["words.example.com", "kata.example.com"].map((d) => named(cf, d)[0]?.comment),
      [`${LEGACY_APP_COMMENT_PREFIX}words`, `${LEGACY_APP_COMMENT_PREFIX}kata`],
    );
  });

  it("dns-origin --force melewati cek sertifikat", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), ownOrigin(OTHER_IP)] });
    assert.equal(await main(["dns-origin", "--force"], dnsCtx(cf, { answers: ["PINDAH"] }).context), 0);
    assert.equal(named(cf, ORIGIN)[0]?.content, SERVER_IP);
  });

  it("dns-origin: konfirmasi selain PINDAH (persis) membatalkan", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    addCertificate("words.example.com");
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), ownOrigin(OTHER_IP)] });
    const { context, fake } = dnsCtx(cf, { answers: ["pindah"] });
    assert.equal(await main(["dns-origin"], context), 1);
    assert.equal(named(cf, ORIGIN)[0]?.content, OTHER_IP);
    assert.ok(fake.logs.some((l) => l.includes("PINDAH")), "konfirmasi diminta");
    assert.ok(fake.logs.some((l) => l.includes("dibatalkan")));
  });

  it("dns-origin: origin manual (tanpa penanda) tidak disentuh", async () => {
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), zr("o9", "A", ORIGIN, OTHER_IP, null)] });
    const { context, fake } = dnsCtx(cf, { answers: ["PINDAH"] });
    assert.equal(await main(["dns-origin"], context), 0);
    assert.equal(named(cf, ORIGIN)[0]?.content, OTHER_IP);
    assert.ok(fake.logs.some((l) => l.includes("Semua origin sudah mengarah ke server ini")));
  });

  it("remove menghapus record DNS milik app di zone yang origin-nya server ini", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), ownOrigin(SERVER_IP), zr("c1", "CNAME", "words.example.com", ORIGIN, "shiplite: app words")] });
    assert.equal(await main(["remove", "words"], dnsCtx(cf, { answers: ["words"] }).context), 0);
    assert.deepEqual(named(cf, "words.example.com"), []);
  });

  it("remove di server yang bukan origin aktif: record tetap, app tetap dihapus", async () => {
    await deployApp("words", 4300);
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({ records: [...exampleZoneRecords(), ownOrigin(OTHER_IP), zr("c1", "CNAME", "words.example.com", ORIGIN, "shiplite: app words")] });
    const { context, fake } = dnsCtx(cf, { answers: ["words"] });
    assert.equal(await main(["remove", "words"], context), 0);
    assert.equal(named(cf, "words.example.com").length, 1);
    assert.ok(!fs.existsSync(appPaths(env.paths, "words").registration));
    assert.ok(fake.logs.some((l) => l.includes("bukan origin aktif")));
  });
});

describe("worker di CLI", () => {
  const QUEUE = { queue: { start: ["php", "artisan", "queue:work"] } };
  async function deployToko() {
    await main(["register", "toko"], ctx().context);
    const archive = makeArchive(env.root, phpManifest("toko", { workers: QUEUE }), PHP_FILES);
    await deploy({ paths: env.paths, sys: fakeSystem().sys, name: "toko", sha: "a1b2c3d", archive, stableMs: 0 });
  }
  const dropInDir = () => path.join(env.paths.systemdDir, "app-worker@toko:queue.service.d");

  it("remove menghentikan dan membersihkan worker", async () => {
    await deployToko();
    assert.ok(fs.existsSync(dropInDir()));
    const { fake, context } = ctx(undefined, "toko");
    assert.equal(await main(["remove", "toko"], context), 0);
    assert.equal(fs.existsSync(dropInDir()), false);
    const stop = fake.calls.indexOf("systemctl disable --now --quiet app-worker@toko:queue.service");
    assert.ok(stop >= 0 && stop < fake.calls.indexOf("systemctl disable --now --quiet app@toko.service"), fake.calls.join("\n"));
  });

  it("logs --worker memakai unit worker; worker tak dikenal ditolak", async () => {
    await deployToko();
    assert.deepEqual(logsArgs(env.paths, "toko", { count: "50", follow: false, worker: "queue" }), [
      "-u",
      "app-worker@toko:queue.service",
      "--no-pager",
      "-o",
      "short-iso",
      "-n",
      "50",
    ]);
    assert.equal(logsArgs(env.paths, "toko", { count: "100", follow: true, worker: null })[1], "app@toko.service");
    const bad = ctx();
    assert.equal(await main(["logs", "toko", "--worker", "hantu"], bad.context), 1);
    assert.match(bad.fake.logs.join("\n"), /worker "hantu" tidak ada/);
  });

  it("status menampilkan worker", async () => {
    await deployToko();
    const { fake, context } = ctx();
    assert.equal(await main(["status", "toko"], context), 0);
    const info = JSON.parse(fake.logs[0] ?? "{}");
    assert.deepEqual(info.workers, [{ name: "queue", status: "active" }]);
  });
});

describe("app version", () => {
  it("version: membaca VERSION dan COMMIT; tanpa file → 'Shiplite dev'", async () => {
    const run = async () => {
      const { fake, context } = ctx();
      assert.equal(await main(["version"], context), 0);
      return fake.logs;
    };
    assert.deepEqual(await run(), ["Shiplite dev"]);

    fs.mkdirSync(env.paths.libDir, { recursive: true });
    fs.writeFileSync(env.paths.commitFile, `${"a1b2c3d4e5".repeat(4)}\n`);
    assert.deepEqual(await run(), ["Shiplite dev"], "COMMIT tanpa VERSION tetap dev");

    fs.writeFileSync(env.paths.versionFile, "0.1.0\n");
    assert.deepEqual(await run(), ["Shiplite 0.1.0 (a1b2c3d)"]);

    fs.rmSync(env.paths.commitFile);
    assert.deepEqual(await run(), ["Shiplite 0.1.0"]);
  });

  it("lokasi VERSION, COMMIT, dan bundle panel ada di libDir", () => {
    const paths = platformPaths();
    assert.equal(paths.versionFile, "/usr/local/lib/shiplite/VERSION");
    assert.equal(paths.commitFile, "/usr/local/lib/shiplite/COMMIT");
    assert.equal(paths.panelBundle, "/usr/local/lib/shiplite/panel");
    for (const key of /** @type {const} */ (["versionFile", "commitFile", "panelBundle"])) {
      assert.equal(path.dirname(paths[key]), paths.libDir, key);
    }
  });
});

describe("app runtime", () => {
  /** @type {typeof fetch} */
  const noNetwork = async (input) => {
    throw new Error(`test tidak boleh mengunduh: ${String(input)}`);
  };

  it("runtime add dengan bahasa tak dikenal → pesan error dan kode 1", async () => {
    const { fake, context } = ctx();
    assert.equal(await main(["runtime", "add", "ruby", "3.3"], { ...context, fetch: noNetwork }), 1);
    assert.deepEqual(fake.logs, ["✗ bahasa tidak dikenal: ruby"]);
  });

  it("runtime ensure --runtime none di server baru: setup.json kosong, tanpa unduhan", async () => {
    const { fake, context } = ctx();
    assert.equal(await main(["runtime", "ensure", "--runtime", "none"], { ...context, fetch: noNetwork }), 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(env.paths.setupConfig, "utf8")), { runtimes: [] });
    assert.match(fake.logs.join("\n"), /Runtime tercatat: \(tidak ada\)/);
  });

  it("runtime update php: build yang dikunci sudah terpasang → arahkan ke update platform, bukan 'sudah terbaru'", async () => {
    const { full } = /** @type {{ full: string }} */ (PHP_BUILDS["8.6"]);
    const dir = path.join(env.paths.runtimes, "php");
    fs.mkdirSync(path.join(dir, full), { recursive: true });
    fs.writeFileSync(path.join(dir, full, "frankenphp"), "", { mode: 0o755 });
    fs.writeFileSync(path.join(dir, full, "php"), "", { mode: 0o755 });
    fs.symlinkSync(full, path.join(dir, "8.6"));
    const { fake, context } = ctx();
    assert.equal(await main(["runtime", "update", "php", "8.6"], { ...context, fetch: noNetwork }), 0);
    assert.deepEqual(fake.logs, [
      `✓ PHP 8.6 sudah memakai build terbaru yang dikunci platform ini (${full}); patch PHP/FrankenPHP baru datang lewat ` +
        "Shiplite versi baru (perbarui Shiplite: sudo bash shiplite-install.sh install), lalu sudo shiplite runtime update php 8.6",
    ]);
  });

  it("runtime list: tabel bahasa, versi, terpasang, dipakai", async () => {
    const { fake, context } = ctx();
    assert.equal(await main(["runtime", "ensure", "--runtime", "python:3.12,go"], { ...context, fetch: noNetwork }), 0);
    fake.logs.length = 0;
    assert.equal(await main(["runtime", "list"], context), 0);
    assert.deepEqual(fake.logs, [
      "BAHASA  VERSI  TERPASANG  DIPAKAI",
      "python  3.12   3.12.3     -",
      "go      -      -          -",
    ]);
  });
});

describe("panel-setup-code dan panel-user", () => {
  const IP = "203.0.113.10";
  const CODE = JSON.stringify({ code: "7KQM-2XPA", expiresAt: "2026-12-22T11:00:00.000Z", username: null });

  /** @param {string[]} deployArgs */
  async function installPanel(deployArgs) {
    installPanelBundle(env.paths);
    const fake = fakeSystem();
    const code = await main(["panel-deploy", ...deployArgs], { paths: env.paths, sys: fake.sys, env: {}, detectIp: async () => IP });
    assert.equal(code, 0, fake.logs.join("\n"));
  }

  function issueCert() {
    const dir = path.join(env.paths.caddyCertificates, "acme-v02.api.letsencrypt.org-directory", IP);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${IP}.crt`), "cert\n");
  }

  /** @param {{ status?: number, stdout?: string, stderr?: string }} [result] */
  function panelRun(result = {}) {
    const fake = fakeSystem();
    /** @type {string[][]} */
    const cliCalls = [];
    /** @type {number[]} */
    const sleeps = [];
    fake.sys.sleep = async (ms) => {
      sleeps.push(ms);
    };
    const context = {
      paths: env.paths,
      sys: fake.sys,
      certWaitMs: 0,
      panelCli: (/** @type {string[]} */ args) => {
        cliCalls.push(args);
        return { status: result.status ?? 0, stdout: result.stdout ?? `${CODE}\n`, stderr: result.stderr ?? "" };
      },
    };
    return { fake, context, cliCalls, sleeps };
  }

  it("panel-setup-code: sertifikat IP ada => 'Buka https://203.0.113.10 — kode setup: 7KQM-2XPA (berlaku 60 menit)'", async () => {
    await installPanel(["--ip", IP]);
    issueCert();
    const { fake, context, cliCalls } = panelRun();
    assert.equal(await main(["panel-setup-code"], context), 0);
    assert.deepEqual(cliCalls, [["first"]]);
    assert.deepEqual(fake.logs, ["Buka https://203.0.113.10 — kode setup: 7KQM-2XPA (berlaku 60 menit)"]);
  });

  it("panel-setup-code: sertifikat tidak ada setelah menunggu => baris kode + peringatan + jalan cadangan", async () => {
    await installPanel(["--ip", IP]);
    const { fake, context, sleeps } = panelRun();
    assert.equal(await main(["panel-setup-code"], { ...context, certWaitMs: 7000 }), 0);
    assert.deepEqual(sleeps, [3000, 3000, 3000], "cek tiap 3 detik lewat sys.sleep sampai certWaitMs lewat");
    assert.deepEqual(fake.logs, [
      "Kode setup: 7KQM-2XPA (berlaku 60 menit)",
      "! Panel belum bisa dibuka lewat https://203.0.113.10 (sertifikat belum terbit). Cek: sudo shiplite periksa",
      "  Jalan cadangan: ssh -L 4600:127.0.0.1:4600 <user>@<ip-server>, lalu buka http://localhost:4600",
    ]);
  });

  it("panel-setup-code: sertifikat terbit saat menunggu => tidak menunggu lagi", async () => {
    await installPanel(["--ip", IP]);
    const { fake, context } = panelRun();
    let waits = 0;
    fake.sys.sleep = async () => {
      waits += 1;
      issueCert();
    };
    assert.equal(await main(["panel-setup-code"], { ...context, certWaitMs: 90_000 }), 0);
    assert.equal(waits, 1);
    assert.equal(fake.logs[0], "Buka https://203.0.113.10 — kode setup: 7KQM-2XPA (berlaku 60 menit)");
  });

  it("panel-setup-code: pintu IP tertutup, ada domain => URL domain", async () => {
    await installPanel(["--ip", IP, "--domain", "panel.example.com"]);
    assert.equal(await main(["panel-ip", "off"], { paths: env.paths, sys: fakeSystem().sys, env: {} }), 0);
    const { fake, context, sleeps } = panelRun();
    assert.equal(await main(["panel-setup-code"], context), 0);
    assert.deepEqual(sleeps, []);
    assert.deepEqual(fake.logs, ["Buka https://panel.example.com — kode setup: 7KQM-2XPA (berlaku 60 menit)"]);
  });

  it("panel-setup-code: CLI panel exit 1 => pesan stderr diteruskan, exit 1", async () => {
    await installPanel(["--ip", IP]);
    issueCert();
    const { fake, context } = panelRun({ status: 1, stdout: "", stderr: "admin pertama sudah ada\n" });
    assert.equal(await main(["panel-setup-code"], context), 1);
    assert.deepEqual(fake.logs, ["✗ admin pertama sudah ada"]);
  });

  it("panel-setup-code: exit 0 tanpa satu objek JSON berkode => gagal; panel belum dipasang => gagal", async () => {
    await installPanel(["--ip", IP]);
    issueCert();
    for (const stdout of ["", "bukan json\n", '{"expiresAt":"x"}\n', `${CODE}\n${CODE}\n`, '{"code":7}\n']) {
      const { fake, context } = panelRun({ stdout });
      assert.equal(await main(["panel-setup-code"], context), 1, stdout);
      assert.deepEqual(fake.logs, ["✗ CLI panel tidak mengeluarkan kode setup"]);
    }
    fs.rmSync(env.paths.panelConfig);
    const { fake, context, cliCalls } = panelRun();
    assert.equal(await main(["panel-setup-code"], context), 1);
    assert.deepEqual(fake.logs, ["✗ panel belum dipasang: sudo shiplite panel-deploy"]);
    assert.deepEqual(cliCalls, []);
  });

  it("panel-user add/reset: argumen ke panelCli dan teks keluaran persis", async () => {
    await installPanel(["--ip", IP]);
    const add = panelRun({ stdout: `${JSON.stringify({ code: "7KQM-2XPA", expiresAt: "x", username: "budi" })}\n` });
    assert.equal(await main(["panel-user", "add", "budi"], add.context), 0);
    assert.deepEqual(add.cliCalls, [["add", "budi"]]);
    assert.deepEqual(add.fake.logs, ["Kode untuk budi: 7KQM-2XPA (berlaku 60 menit). Buka https://203.0.113.10/setup"]);

    await main(["panel-deploy", "--domain", "panel.example.com"], { paths: env.paths, sys: fakeSystem().sys, env: {}, detectIp: async () => IP });
    const reset = panelRun({ stdout: `${JSON.stringify({ code: "ABCD-2345", expiresAt: "x", username: "budi" })}\n` });
    assert.equal(await main(["panel-user", "reset", "budi"], reset.context), 0);
    assert.deepEqual(reset.cliCalls, [["reset", "budi"]]);
    assert.deepEqual(reset.fake.logs, [
      "Kode untuk budi: ABCD-2345 (berlaku 60 menit). Buka https://panel.example.com/setup",
      "Password dan 2FA lama budi tidak berlaku lagi setelah kode dipakai.",
    ]);

    const bad = panelRun();
    assert.equal(await main(["panel-user", "hapus", "budi"], bad.context), 1);
    assert.equal(await main(["panel-user", "add"], bad.context), 1);
    assert.deepEqual(bad.cliCalls, []);
  });

  it("panelCli bawaan: panel belum ter-deploy ditolak sebelum spawn", async () => {
    fs.mkdirSync(path.dirname(env.paths.panelConfig), { recursive: true });
    fs.writeFileSync(
      env.paths.panelConfig,
      JSON.stringify({ version: 2, ip: IP, ipOpen: true, domain: null, access: null, ipTls: "acme" }),
    );
    const fake = fakeSystem();
    assert.equal(await main(["panel-user", "add", "budi"], { paths: env.paths, sys: fake.sys, certWaitMs: 0 }), 1);
    assert.deepEqual(fake.logs, ["✗ panel belum dipasang: sudo shiplite panel-deploy"]);
  });
});

describe("perintah pintu tunnel", () => {
  const IP = "203.0.113.10";
  const AUD = "aud-uji-0123456789abcdef";
  const CODE = JSON.stringify({ code: "7KQM-2XPA", expiresAt: "2026-12-22T11:00:00.000Z", username: null });
  const SSH = `ssh -L 4600:127.0.0.1:4600 budi@${IP}  lalu buka http://localhost:4600`;
  const offline = /** @type {typeof fetch} */ (async () => {
    throw new TypeError("fetch failed");
  });

  /** @param {{ fetch?: typeof fetch, env?: Record<string, string>, tunnelWaitMs?: number }} [opts] */
  function run(opts = {}) {
    const fake = fakeSystem();
    /** @type {number[]} */
    const sleeps = [];
    fake.sys.sleep = async (ms) => {
      sleeps.push(ms);
    };
    const context = {
      paths: env.paths,
      sys: fake.sys,
      env: opts.env ?? { SUDO_USER: "budi" },
      fetch: opts.fetch ?? tunnelFetch(),
      tunnelWaitMs: opts.tunnelWaitMs ?? 0,
      certWaitMs: 0,
      detectIp: async () => IP,
      panelCli: () => ({ status: 0, stdout: `${CODE}\n`, stderr: "" }),
    };
    return { fake, context, sleeps };
  }

  /** Panel dengan pintu IP, lalu cloudflared dipasang (tunnel masih tertutup). @param {string[]} [args] */
  async function installPanel(args = []) {
    installPanelBundle(env.paths);
    const { fake, context } = run();
    assert.equal(await main(["panel-deploy", "--ip", IP, ...args], context), 0, fake.logs.join("\n"));
    installCloudflared(env.paths);
  }

  /** @param {string[]} argv @param {Parameters<typeof run>[0]} [opts] */
  async function cli(argv, opts) {
    const r = run(opts);
    const code = await main(argv, r.context);
    return { code, logs: r.fake.logs, calls: r.fake.calls, sleeps: r.sleeps };
  }

  /** @param {object} state */
  function writeState(state) {
    fs.mkdirSync(path.dirname(env.paths.panelConfig), { recursive: true });
    fs.writeFileSync(env.paths.panelConfig, JSON.stringify({ version: 3, ip: IP, ipOpen: false, domain: null, access: null, tunnel: false, ipTls: "acme", ...state }));
  }

  it("panel-tunnel on: tunnel siap => alamat + petunjuk; off => tertutup", async () => {
    await installPanel();
    const on = await cli(["panel-tunnel", "on"]);
    assert.equal(on.code, 0);
    assert.deepEqual(on.logs, [
      `Pintu tunnel panel terbuka: https://${TUNNEL_HOST}`,
      "Belum bisa dibuka? Alamat baru kadang baru aktif setelah beberapa menit, paling lama sekitar 30 menit.",
      "Alamat ini bisa berganti. Lihat lagi: sudo shiplite panel-url",
    ]);
    assert.equal(readPanelState(env.paths)?.tunnel, true);
    const off = await cli(["panel-tunnel", "off"]);
    assert.equal(off.code, 0);
    assert.deepEqual(off.logs, ["Pintu tunnel panel tertutup."]);
    assert.equal(readPanelState(env.paths)?.tunnel, false);
  });

  it("panel-tunnel on: habis waktu 60 detik => peringatan, exit 0", async () => {
    await installPanel();
    const r = run({ fetch: offline });
    const { tunnelWaitMs: _limit, ...context } = r.context;
    assert.equal(await main(["panel-tunnel", "on"], context), 0);
    assert.deepEqual(r.fake.logs, ["! Tunnel belum tersambung. Cek: sudo shiplite periksa"]);
    assert.equal(r.sleeps.reduce((a, b) => a + b, 0), 60_000);
  });

  it("panel-tunnel on saat Access aktif: tambahan peringatan Access", async () => {
    await installPanel(["--domain", "panel.example.com", "--access-team", "tim", "--access-aud", AUD]);
    const on = await cli(["panel-tunnel", "on"]);
    assert.equal(on.code, 0);
    assert.equal(
      on.logs.at(-1),
      "! Access aktif, tapi lewat pintu tunnel Access tidak dicek (password dan 2FA tetap wajib). Tutup lagi: sudo shiplite panel-tunnel off",
    );
  });

  it("panel-tunnel: argumen salah, cloudflared tidak ada", async () => {
    await installPanel();
    const bad = await cli(["panel-tunnel"]);
    assert.equal(bad.code, 1);
    assert.deepEqual(bad.logs, ["✗ pemakaian: sudo shiplite panel-tunnel on|off"]);
    fs.rmSync(env.paths.cloudflaredBin);
    const missing = await cli(["panel-tunnel", "on"]);
    assert.equal(missing.code, 1);
    assert.match(missing.logs.join("\n"), /^✗ cloudflared belum terpasang/);
  });

  it("panel-url: satu baris per pintu terbuka, kolom rata, lalu cadangan; hanya membaca", async () => {
    writeState({ ipOpen: true, domain: "panel.example.com", tunnel: true });
    const all = await cli(["panel-url"]);
    assert.equal(all.code, 0);
    assert.deepEqual(all.logs, [
      "Domain     https://panel.example.com",
      `Tunnel     https://${TUNNEL_HOST}`,
      `IP         https://${IP}`,
      `Cadangan   ${SSH}`,
    ]);
    assert.deepEqual(all.calls, []);

    for (const fetch of [offline, tunnelFetch(false)]) {
      const down = await cli(["panel-url"], { fetch });
      assert.equal(down.code, 0);
      assert.equal(down.logs[1], "Tunnel     mati (cek: sudo shiplite periksa)");
      assert.deepEqual(down.sleeps, []);
    }
  });

  it("panel-url: tanpa pintu; user dan IP kosong diganti placeholder; panel belum dipasang ditolak", async () => {
    writeState({ ip: null });
    for (const environment of [{}, { SUDO_USER: "" }, { SUDO_USER: "root" }]) {
      const none = await cli(["panel-url"], { env: environment });
      assert.equal(none.code, 0);
      assert.deepEqual(none.logs, [
        "Tidak ada pintu panel yang terbuka.",
        "Cadangan   ssh -L 4600:127.0.0.1:4600 <user>@<ip-server>  lalu buka http://localhost:4600",
      ]);
    }
    fs.rmSync(env.paths.panelConfig);
    const gone = await cli(["panel-url"]);
    assert.equal(gone.code, 1);
    assert.deepEqual(gone.logs, ["✗ panel belum dipasang: sudo shiplite panel-deploy"]);
  });

  it("panel-url --motd: paling banyak satu baris, selalu exit 0", async () => {
    /** @type {[object, typeof fetch | undefined, string[]][]} */
    const cases = [
      [{ tunnel: true, ipOpen: true, domain: "panel.example.com" }, undefined, [`Panel: https://${TUNNEL_HOST}`]],
      [{ tunnel: true, ipOpen: true }, tunnelFetch(false), ["! Tunnel panel mati. Cek: sudo shiplite periksa"]],
      [{ tunnel: true }, offline, ["! Tunnel panel mati. Cek: sudo shiplite periksa"]],
      [{ ipOpen: true, domain: "panel.example.com" }, undefined, ["Panel: https://panel.example.com"]],
      [{ ipOpen: true }, undefined, [`Panel: https://${IP}`]],
      [{}, undefined, []],
    ];
    for (const [state, fetch, expected] of cases) {
      writeState(state);
      const r = await cli(["panel-url", "--motd"], { fetch });
      assert.equal(r.code, 0);
      assert.deepEqual(r.logs, expected, JSON.stringify(state));
      assert.deepEqual(r.calls, []);
      assert.deepEqual(r.sleeps, []);
    }
    for (const content of ["{rusak", null]) {
      if (content === null) fs.rmSync(env.paths.panelConfig);
      else fs.writeFileSync(env.paths.panelConfig, content);
      const r = await cli(["panel-url", "--motd"]);
      assert.equal(r.code, 0);
      assert.deepEqual(r.logs, []);
    }
  });

  it("panel-setup-code saat tunnel terbuka: alamat tunnel, kode, cadangan (didahulukan dari IP dan domain)", async () => {
    await installPanel(["--domain", "panel.example.com"]);
    await cli(["panel-tunnel", "on"]);
    const r = await cli(["panel-setup-code"]);
    assert.equal(r.code, 0);
    assert.deepEqual(r.logs, [
      `Panel      https://${TUNNEL_HOST}`,
      "Kode setup 7KQM-2XPA (berlaku 60 menit)",
      "Belum bisa dibuka? Alamat baru kadang baru aktif setelah beberapa menit, paling lama sekitar 30 menit.",
      "Alamat ini bisa berganti. Lihat lagi: sudo shiplite panel-url",
      `Cadangan   ${SSH}`,
    ]);
    assert.deepEqual(r.sleeps, []);
  });

  it("panel-setup-code saat tunnel terbuka tapi belum tersambung: tunggu maks 60 detik, kode tetap dicetak", async () => {
    await installPanel();
    await cli(["panel-tunnel", "on"]);
    const r = run({ fetch: offline });
    const { tunnelWaitMs: _limit, ...context } = r.context;
    assert.equal(await main(["panel-setup-code"], context), 0);
    assert.equal(r.sleeps.reduce((a, b) => a + b, 0), 60_000);
    assert.deepEqual(r.fake.logs, [
      "! Tunnel panel belum tersambung. Cek: sudo shiplite periksa",
      "Kode setup 7KQM-2XPA (berlaku 60 menit)",
      "Alamat ini bisa berganti. Lihat lagi: sudo shiplite panel-url",
      `Cadangan   ${SSH}`,
    ]);
  });

  it("panel-setup-code saat pintu IP terbuka tapi IP tidak diketahui: sebab yang benar, kode, cadangan; domain didahulukan", async () => {
    await installPanel();
    writeState({ ip: null, ipOpen: true });
    const r = await cli(["panel-setup-code"]);
    assert.equal(r.code, 0);
    assert.deepEqual(r.logs, [
      "! IP publik tidak diketahui, jadi pintu IP belum bisa dipakai. Masuk lewat terowongan SSH:",
      "Kode setup 7KQM-2XPA (berlaku 60 menit)",
      "Cadangan   ssh -L 4600:127.0.0.1:4600 budi@<ip-server>  lalu buka http://localhost:4600",
    ]);
    assert.deepEqual(r.sleeps, []);
    writeState({ ip: null, ipOpen: true, domain: "panel.example.com" });
    assert.deepEqual((await cli(["panel-setup-code"])).logs, ["Buka https://panel.example.com — kode setup: 7KQM-2XPA (berlaku 60 menit)"]);
  });

  it("panel-user: alamat dipilih dari domain, lalu tunnel hidup, IP terbuka, localhost", async () => {
    /** @type {[object, typeof fetch | undefined, string][]} */
    const cases = [
      [{ tunnel: true, ipOpen: true, domain: "panel.example.com" }, undefined, "https://panel.example.com"],
      [{ tunnel: true, ipOpen: true }, undefined, `https://${TUNNEL_HOST}`],
      [{ tunnel: true, ipOpen: true }, tunnelFetch(false), `https://${IP}`],
      [{ tunnel: true }, offline, "http://localhost:4600"],
      [{ ipOpen: true }, undefined, `https://${IP}`],
      [{}, undefined, "http://localhost:4600"],
    ];
    for (const [state, fetch, url] of cases) {
      writeState(state);
      const r = await cli(["panel-user", "add", "budi"], { fetch });
      assert.equal(r.code, 0);
      assert.deepEqual(r.logs, [`Kode untuk budi: 7KQM-2XPA (berlaku 60 menit). Buka ${url}/setup`], JSON.stringify(state));
      assert.deepEqual(r.sleeps, []);
    }
  });

  it("bantuan memuat panel-tunnel dan panel-url", async () => {
    const help = await cli(["help"]);
    assert.match(help.logs.join("\n"), /panel-tunnel on\|off/);
    assert.match(help.logs.join("\n"), /panel-url \[--motd\]/);
  });
});
