// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { moveOrigins, originPlan, saveDnsConfig, syncDns, testDnsToken } from "../lib/dns-admin.js";
import { APP_COMMENT_PREFIX, dnsStatusLines, dnsStatusView, ORIGIN_COMMENT, readDnsConfig, writeDnsConfig } from "../lib/dns.js";
import { DeployError } from "../lib/errors.js";
import { appPaths } from "../lib/registry.js";
import { createTestEnv, fakeCloudflare, fakeSystem, nodeManifest } from "./helpers.js";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

const SERVER_IP = "203.0.113.10";
const OTHER_IP = "198.51.100.20";
const TOKEN = "cf-token-rahasia-123";
const ZONES = [
  { id: "z1", name: "example.com", status: "active" },
  { id: "z2", name: "example.net", status: "pending" },
];
const NOT_SET_UP = "DNS otomatis belum diatur: sudo shiplite dns-setup";

/** @param {string} id @param {string} zoneId @param {string} type @param {string} name @param {string} content @param {string | null} [comment] */
const rec = (id, zoneId, type, name, content, comment = null) => ({ id, zoneId, type, name, content, proxied: true, comment });

/** App "sudah di-deploy": current → release berisi deploy.json. @param {string} name @param {string[]} domains */
function deployed(name, domains) {
  const app = appPaths(env.paths, name);
  const release = path.join(app.releases, "r1");
  fs.mkdirSync(release, { recursive: true });
  fs.writeFileSync(path.join(release, "deploy.json"), JSON.stringify(nodeManifest(name, { domains })));
  fs.symlinkSync("releases/r1", app.current);
  fs.writeFileSync(app.registration, "{}");
}

/** @param {ReturnType<typeof fakeCloudflare>} cf */
function context(cf) {
  const fake = fakeSystem();
  return { ...fake, ctx: { paths: env.paths, sys: fake.sys, cloudflare: cf.factory } };
}

const configure = () => writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });

function statusScene() {
  configure();
  deployed("words", ["ok.example.com", "new.example.com", "fix.example.com", "adopt.example.com", "clash.example.com"]);
  deployed("blog", ["blog.example.net", "blog.example.org"]);
  return context(
    fakeCloudflare({
      zones: ZONES,
      ssl: { z2: "unreadable" },
      records: [
        rec("o1", "z1", "A", "origin.example.com", SERVER_IP, ORIGIN_COMMENT),
        rec("o2", "z2", "A", "origin.example.net", OTHER_IP, ORIGIN_COMMENT),
        rec("r1", "z1", "CNAME", "ok.example.com", "origin.example.com", `${APP_COMMENT_PREFIX}words`),
        rec("r2", "z1", "CNAME", "fix.example.com", "salah.example.com", `${APP_COMMENT_PREFIX}words`),
        rec("r3", "z1", "A", "adopt.example.com", SERVER_IP),
        rec("r4", "z1", "A", "clash.example.com", OTHER_IP),
      ],
    }),
  );
}

describe("dnsStatusView", () => {
  it("lima status domain, origin di sini dan di server lain, zona di luar akun, SSL tidak terbaca = null", async () => {
    const view = await dnsStatusView(statusScene().ctx);
    assert.equal(view.originIp, SERVER_IP);
    assert.deepEqual(view.outside, [{ domain: "blog.example.org", app: "blog" }]);
    assert.deepEqual(view.zones, [
      {
        name: "example.net",
        status: "pending",
        ssl: null,
        origin: { kind: "elsewhere", ip: OTHER_IP },
        domains: [{ domain: "blog.example.net", app: "blog", state: "create", reason: null }],
      },
      {
        name: "example.com",
        status: "active",
        ssl: "strict",
        origin: { kind: "here", ip: SERVER_IP },
        domains: [
          { domain: "ok.example.com", app: "words", state: "ok", reason: null },
          { domain: "new.example.com", app: "words", state: "create", reason: null },
          { domain: "fix.example.com", app: "words", state: "fix", reason: null },
          { domain: "adopt.example.com", app: "words", state: "adopt", reason: null },
          { domain: "clash.example.com", app: "words", state: "conflict", reason: "sudah memiliki record A yang tidak dibuat platform" },
        ],
      },
    ]);
  });

  it("origin belum ada atau buatan orang lain: ip null", async () => {
    configure();
    deployed("words", ["a.example.com", "a.example.net"]);
    const view = await dnsStatusView(context(fakeCloudflare({ zones: ZONES, records: [rec("x", "z2", "A", "origin.example.net", OTHER_IP)] })).ctx);
    assert.deepEqual(
      view.zones.map((z) => z.origin),
      [{ kind: "missing", ip: null }, { kind: "foreign", ip: null }],
    );
  });

  it("belum diatur → DeployError", async () => {
    await assert.rejects(dnsStatusView(context(fakeCloudflare()).ctx), new DeployError(NOT_SET_UP));
  });
});

describe("dnsStatusLines", () => {
  it("teks tetap sama", async () => {
    assert.deepEqual(await dnsStatusLines(statusScene().ctx), [
      `origin.example.net: ${OTHER_IP} (server lain) · SSL tidak terbaca · zone pending`,
      "  blog.example.net (blog): belum ada",
      `origin.example.com: ${SERVER_IP} (server ini) · SSL strict · zone active`,
      "  ok.example.com (words): ok",
      "  new.example.com (words): belum ada",
      "  fix.example.com (words): perlu diperbaiki",
      "  adopt.example.com (words): manual (dapat diambil alih)",
      "  clash.example.com (words): bentrok: sudah memiliki record A yang tidak dibuat platform",
      "blog.example.org (blog): zone belum ada di akun Cloudflare",
    ]);
  });

  it("belum ada app di-deploy; app tanpa domain = tanpa baris", async () => {
    configure();
    const { ctx } = context(fakeCloudflare());
    assert.deepEqual(await dnsStatusLines(ctx), ["Belum ada aplikasi yang di-deploy."]);
    deployed("panel", []);
    assert.deepEqual(await dnsStatusLines(ctx), []);
  });
});

describe("testDnsToken", () => {
  it("mengembalikan nama dan status zone", async () => {
    const cf = fakeCloudflare({ zones: ZONES });
    assert.deepEqual(await testDnsToken(context(cf).ctx, TOKEN), [
      { name: "example.com", status: "active" },
      { name: "example.net", status: "pending" },
    ]);
    assert.deepEqual(cf.tokens, [TOKEN]);
  });

  it("tanpa zone → DeployError", async () => {
    await assert.rejects(
      testDnsToken(context(fakeCloudflare({ zones: [] })).ctx, TOKEN),
      new DeployError("token tidak dapat melihat zone apa pun (memerlukan izin Zone: Read untuk zone domain Anda)"),
    );
  });

  it("Cloudflare menolak → DeployError tanpa token", async () => {
    const cf = fakeCloudflare({ down: true, downMessage: `ditolak untuk ${TOKEN}` });
    await assert.rejects(testDnsToken(context(cf).ctx, TOKEN), (error) => {
      assert.ok(error instanceof DeployError);
      assert.equal(error.message, "token tidak dapat dipakai: ditolak untuk <rahasia>");
      return true;
    });
  });
});

describe("saveDnsConfig", () => {
  it("menyimpan config 600", async () => {
    await saveDnsConfig(context(fakeCloudflare()).ctx, { apiToken: TOKEN, originIp: SERVER_IP });
    assert.deepEqual(readDnsConfig(env.paths), { apiToken: TOKEN, originIp: SERVER_IP });
    assert.equal(fs.statSync(env.paths.dnsConfig).mode & 0o777, 0o600);
  });

  it("token kosong atau IP tidak valid: ditolak, tidak ditulis, token tidak disebut", async () => {
    const { ctx } = context(fakeCloudflare());
    await assert.rejects(saveDnsConfig(ctx, { apiToken: "", originIp: SERVER_IP }), new DeployError("token wajib diisi"));
    await assert.rejects(saveDnsConfig(ctx, { apiToken: TOKEN, originIp: "bukan-ip" }), new DeployError("IP origin: bukan alamat IPv4"));
    assert.equal(readDnsConfig(env.paths), null);
  });
});

describe("syncDns", () => {
  it("panel memakai domain panel.json; yang belum di-deploy dilewati", async () => {
    configure();
    deployed("panel", []);
    fs.mkdirSync(appPaths(env.paths, "kosong").dir, { recursive: true });
    fs.writeFileSync(appPaths(env.paths, "kosong").registration, "{}");
    fs.mkdirSync(path.dirname(env.paths.panelConfig), { recursive: true });
    fs.writeFileSync(env.paths.panelConfig, JSON.stringify({ version: 3, ip: SERVER_IP, ipOpen: false, domain: "panel.example.com", access: null, tunnel: false, ipTls: "acme" }));
    const cf = fakeCloudflare();
    const { ctx, logs } = context(cf);
    assert.equal(await syncDns(ctx, ["panel", "kosong"]), true);
    assert.deepEqual(cf.records.map((r) => r.name).sort(), ["origin.example.com", "panel.example.com"]);
    assert.ok(!logs.some((l) => l.includes("kosong")));
  });

  it("tanpa domain: dilewati, record tidak di-prune", async () => {
    configure();
    deployed("panel", []);
    const cf = fakeCloudflare();
    const { ctx, logs } = context(cf);
    assert.equal(await syncDns(ctx, ["panel"]), true);
    assert.deepEqual(logs, ["[dns] panel: tanpa domain, dilewati"]);
    assert.deepEqual(cf.calls, []);
  });

  it("bentrok → false, dicatat, app lain tetap jalan", async () => {
    configure();
    deployed("satu", ["satu.example.com"]);
    deployed("dua", ["dua.example.com"]);
    const cf = fakeCloudflare({ records: [rec("r", "z1", "A", "satu.example.com", OTHER_IP)] });
    const { ctx, logs } = context(cf);
    assert.equal(await syncDns(ctx, ["satu", "dua"]), false);
    assert.ok(logs.some((l) => l.startsWith("✗ satu: DNS ditolak:")));
    assert.ok(cf.records.some((r) => r.name === "dua.example.com"));
  });
});

describe("originPlan dan moveOrigins", () => {
  const records = () => [
    rec("o1", "z1", "A", "origin.example.com", OTHER_IP, ORIGIN_COMMENT),
    rec("r1", "z1", "CNAME", "words.example.com", "origin.example.com", `${APP_COMMENT_PREFIX}words`),
    rec("r2", "z1", "CNAME", "lama.example.com", "origin.example.com", `${APP_COMMENT_PREFIX}lama`),
  ];

  it("menyebut app yang belum ada di sini dan sertifikat yang kurang, tanpa melempar atau menulis", async () => {
    configure();
    deployed("words", ["words.example.com"]);
    const cf = fakeCloudflare({ records: records() });
    const plan = await originPlan(context(cf).ctx);
    assert.deepEqual(plan, {
      moves: [{ zoneId: "z1", zone: "example.com", recordId: "o1", from: OTHER_IP, to: SERVER_IP, apps: ["lama", "words"], manual: [] }],
      notHere: ["lama"],
      missingCertificates: ["words.example.com"],
    });
    assert.ok(!cf.calls.some((c) => /^(create|update|delete|replace)/.test(c)));
  });

  it("tidak ada yang dipindah → semua kosong", async () => {
    configure();
    assert.deepEqual(await originPlan(context(fakeCloudflare()).ctx), { moves: [], notHere: [], missingCertificates: [] });
  });

  it("belum diatur → DeployError", async () => {
    await assert.rejects(originPlan(context(fakeCloudflare()).ctx), new DeployError(NOT_SET_UP));
  });

  it("moveOrigins mengubah isi record origin lalu reload caddy", async () => {
    configure();
    const cf = fakeCloudflare({ records: records() });
    const { ctx, logs, calls } = context(cf);
    await moveOrigins(ctx, (await originPlan(ctx)).moves);
    assert.equal(cf.records[0]?.content, SERVER_IP);
    assert.equal(cf.records[0]?.comment, ORIGIN_COMMENT);
    assert.deepEqual(logs, [`✓ origin.example.com → ${SERVER_IP}`]);
    assert.deepEqual(calls, ["systemctl reload caddy"]);
  });
});
