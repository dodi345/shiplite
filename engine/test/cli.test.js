// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { execArgs, logsArgs, main } from "../lib/cli.js";
import { deploy } from "../lib/deploy.js";
import { LEGACY_APP_COMMENT_PREFIX, LEGACY_ORIGIN_COMMENT, readDnsConfig, writeDnsConfig } from "../lib/dns.js";
import { appPaths } from "../lib/registry.js";
import { PHP_BUILDS } from "../lib/runtime-sources.js";
import { platformPaths } from "../lib/system.js";
import {
  BINARY_FILES,
  binaryManifest,
  createTestEnv,
  fakeCloudflare,
  fakeSystem,
  makeArchive,
  NODE_FILES,
  nodeManifest,
  PHP_FILES,
  phpManifest,
  PYTHON_FILES,
  pythonManifest,
  exampleZoneRecords,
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
