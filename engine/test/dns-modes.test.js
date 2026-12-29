// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { removeApp } from "../lib/app-admin.js";
import { main } from "../lib/cli.js";
import { deploy, rollback } from "../lib/deploy.js";
import { originPlan, syncDns } from "../lib/dns-admin.js";
import { checkManualDomain, readDnsModes, setDnsMode } from "../lib/dns-modes.js";
import { APP_COMMENT_PREFIX, dnsStatusLines, dnsStatusView, ensureAppDns, ORIGIN_COMMENT, pruneAppDns, writeDnsConfig } from "../lib/dns.js";
import { runNamedChecks } from "../lib/doctor.js";
import { DeployError } from "../lib/errors.js";
import { setPanelDomain } from "../lib/panel.js";
import { appPaths, createAppAccount } from "../lib/registry.js";
import { createTestEnv, fakeCloudflare, fakeSystem, holdLock, installPanelBundle, makeArchive, NODE_FILES, nodeManifest } from "./helpers.js";

/** @typedef {import("../lib/dns-modes.js").DnsMode} DnsMode */
/** @typedef {import("./helpers.js").ZoneRecord} ZoneRecord */

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

const SERVER_IP = "203.0.113.10";
const OTHER_IP = "198.51.100.20";
const TOKEN = "cf-token-rahasia-123";

const configure = () => writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
/** @param {string} text */
const putModes = (text) => {
  fs.mkdirSync(path.dirname(env.paths.dnsModes), { recursive: true });
  fs.writeFileSync(env.paths.dnsModes, text);
};
/** @param {string[]} domains */
const manual = (...domains) => putModes(JSON.stringify(Object.fromEntries(domains.map((d) => [d, "manual"]))));

/** @param {ReturnType<typeof fakeCloudflare>} [cf] @param {import("./helpers.js").FakeOptions} [options] */
function context(cf = fakeCloudflare(), options = {}) {
  const fake = fakeSystem(options);
  return { ...fake, ctx: { paths: env.paths, sys: fake.sys, cloudflare: cf.factory, detectIp: async () => SERVER_IP } };
}

/** @param {string} id @param {string} type @param {string} name @param {string} content @param {string | null} [comment] @returns {ZoneRecord} */
const rec = (id, type, name, content, comment = null) => ({ id, zoneId: "z1", type, name, content, proxied: true, comment });
const origin = (ip = SERVER_IP) => rec("o1", "A", "origin.example.com", ip, ORIGIN_COMMENT);
/** @param {string} id @param {string} name @param {string} app */
const cname = (id, name, app) => rec(id, "CNAME", name, "origin.example.com", `${APP_COMMENT_PREFIX}${app}`);

/** @param {ReturnType<typeof context>} c @param {string} name @param {string[]} domains @param {string} [sha] */
async function deployApp(c, name, domains, sha = "abcdef1") {
  createAppAccount(c.ctx, name);
  await deploy({ ...c.ctx, name, sha, archive: makeArchive(env.root, nodeManifest(name, { domains }), NODE_FILES), healthTimeoutMs: 5_000, stableMs: 0 });
}

/** @type {[string, string][]} */
const BROKEN = [
  ["bukan JSON", "{rusak"],
  ["berkas kosong", ""],
  ["bukan objek", "[]"],
  ["null", "null"],
  ["mode tak dikenal", '{"a.example.com":"manuall"}'],
  ["bukan domain", '{"a":"manual"}'],
];

describe("readDnsModes and setDnsMode", () => {
  it("at most 500 domains; stored ones can still be changed", async () => {
    const { ctx } = context();
    manual(...Array.from({ length: 499 }, (_, i) => `d${i}.example.com`));
    await setDnsMode(ctx, "terakhir.example.com", "manual");
    await assert.rejects(setDnsMode(ctx, "lebih.example.com", "manual"), (/** @type {Error} */ e) => e instanceof DeployError && /paling banyak 500 domain/.test(e.message) && e.message.includes(env.paths.dnsModes));
    await setDnsMode(ctx, "d0.example.com", "auto");
    const modes = readDnsModes(env.paths);
    assert.deepEqual([Object.keys(modes).length, modes["d0.example.com"], modes["lebih.example.com"]], [500, "auto", undefined]);
  });

  it("missing file = no modes; stored as 600, other domains kept, no temporary file left", async () => {
    assert.deepEqual(readDnsModes(env.paths), {});
    const { ctx } = context();
    await setDnsMode(ctx, "b.example.com", "manual");
    await setDnsMode(ctx, "a.example.com", "auto");
    await setDnsMode(ctx, "b.example.com", "auto");
    await setDnsMode(ctx, "b.example.com", "manual");
    assert.deepEqual(readDnsModes(env.paths), { "a.example.com": "auto", "b.example.com": "manual" });
    assert.equal(fs.statSync(env.paths.dnsModes).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(env.paths.dnsModes)), ["dns-modes.json"]);
  });

  it("invalid domains and modes are refused, nothing is written", async () => {
    const { ctx } = context();
    for (const domain of ["", "tanpatitik", "A.example.com", "a.example.com/x", "__proto__"]) {
      await assert.rejects(setDnsMode(ctx, domain, "manual"), DeployError, domain);
    }
    await assert.rejects(setDnsMode(ctx, "a.example.com", /** @type {DnsMode} */ ("lain")), DeployError);
    assert.equal(fs.existsSync(env.paths.dnsModes), false);
  });

  it("broken file = DeployError naming its path, and it is not overwritten", async () => {
    for (const [label, text] of BROKEN) {
      putModes(text);
      const refused = (/** @type {unknown} */ error) => error instanceof DeployError && error.message.includes(env.paths.dnsModes);
      assert.throws(() => readDnsModes(env.paths), refused, label);
      await assert.rejects(setDnsMode(context().ctx, "a.example.com", "manual"), refused, label);
      assert.equal(fs.readFileSync(env.paths.dnsModes, "utf8"), text, label);
    }
    fs.rmSync(env.paths.dnsModes);
    fs.mkdirSync(env.paths.dnsModes);
    assert.throws(() => readDnsModes(env.paths), (error) => error instanceof DeployError && error.message.includes(env.paths.dnsModes));
  });

  it("concurrent writes take turns: nothing is lost; a lock that is not released = refused", async () => {
    const { ctx } = context();
    const domains = Array.from({ length: 8 }, (_, i) => `d${i}.example.com`);
    ctx.sys.sleep = () => new Promise((resolve) => setImmediate(resolve));
    const release = holdLock(env.paths.dnsModesLock, "dns");
    const writes = Promise.all(domains.map((d) => setDnsMode(ctx, d, "manual")));
    assert.equal(fs.existsSync(env.paths.dnsModes), false);
    release();
    await writes;
    assert.deepEqual(Object.keys(readDnsModes(env.paths)), domains);

    const again = holdLock(env.paths.dnsModesLock, "dns");
    await assert.rejects(setDnsMode(context().ctx, "x.example.com", "manual"), /sedang diubah/);
    again();
  });
});

describe("DNS mode: deploy, dns-sync, prune", () => {
  it("all app domains manual: not a single Cloudflare call on (re)deploy, dns-sync and prune", async () => {
    configure();
    manual("words.example.com", "www.contoh.test");
    const cf = fakeCloudflare({ records: [origin(), cname("r1", "words.example.com", "words")] });
    const c = context(cf);
    const domains = ["words.example.com", "www.contoh.test"];
    await deployApp(c, "words", domains);
    await deployApp(c, "words", domains, "abcdef2");
    assert.equal(await syncDns(c.ctx, ["words"]), true);
    assert.equal(await pruneAppDns(c.ctx, "words", domains), true);
    assert.ok(c.logs.includes("[dns] DNS manual, dilewati: words.example.com, www.contoh.test"), c.logs.join("\n"));
    assert.deepEqual(cf.calls, []);
    assert.deepEqual(cf.tokens, []);
    assert.equal(cf.records.length, 2);
  });

  it("all manual: deploy succeeds even with a broken dns.json or Cloudflare down", async () => {
    manual("words.example.com");
    fs.writeFileSync(env.paths.dnsConfig, "{rusak");
    const c = context();
    await deployApp(c, "words", ["words.example.com"]);
    configure();
    const down = context(fakeCloudflare({ down: true }));
    await deployApp(down, "words", ["words.example.com"], "abcdef2");
    assert.ok(![...c.logs, ...down.logs].some((l) => l.includes("⚠")), down.logs.join("\n"));
  });

  it("mixed domains: automatic ones are managed, manual ones are not read, created or deleted", async () => {
    configure();
    manual("tangan.example.com", "toko.contoh.test");
    const cf = fakeCloudflare({ records: [origin(), rec("m1", "A", "tangan.example.com", OTHER_IP)] });
    /** @type {(string | undefined)[]} */
    const asked = [];
    const c = context(cf);
    c.ctx.cloudflare = (token) => {
      const client = cf.factory(token);
      return { ...client, listRecords: (zone, filter) => (asked.push(filter.name), client.listRecords(zone, filter)) };
    };
    await deployApp(c, "words", ["words.example.com", "tangan.example.com", "toko.contoh.test"]);
    assert.deepEqual(cf.records.map((r) => r.name).sort(), ["origin.example.com", "tangan.example.com", "words.example.com"]);
    assert.equal(cf.records.find((r) => r.name === "tangan.example.com")?.content, OTHER_IP);
    assert.ok(!asked.includes("tangan.example.com") && asked.includes("words.example.com"), asked.join());
    assert.equal(await syncDns(c.ctx, ["words"]), true);
    assert.ok(c.logs.includes("[dns] 1 domain sudah benar"), c.logs.join("\n"));
  });

  it("domain becomes manual: prune keeps its old record, also when the app drops it or is removed", async () => {
    configure();
    const cf = fakeCloudflare({ records: [origin(), cname("r1", "a.example.com", "words"), cname("r2", "b.example.com", "words"), cname("r3", "c.example.com", "words")] });
    manual("a.example.com");
    const { ctx } = context(cf);
    assert.equal(await pruneAppDns(ctx, "words", ["a.example.com", "b.example.com"]), true);
    assert.deepEqual(cf.records.map((r) => r.id), ["o1", "r1", "r2"]);
    assert.equal(await pruneAppDns(ctx, "words", ["b.example.com"]), true);
    assert.deepEqual(cf.records.map((r) => r.id), ["o1", "r1", "r2"]);
    assert.equal(await pruneAppDns(ctx, "words", []), true);
    assert.deepEqual(cf.records.map((r) => r.id), ["o1", "r1"]);
  });

  it("domain without a mode (or auto) outside the zones is refused as now; the message names dns-manual <domain>", async () => {
    configure();
    putModes('{"dua.contoh.test":"auto"}');
    for (const domain of ["satu.contoh.test", "dua.contoh.test"]) {
      await assert.rejects(ensureAppDns(context().ctx, "words", [domain]), (/** @type {unknown} */ error) => {
        assert.ok(error instanceof DeployError);
        assert.match(error.message, /zone belum ada di akun Cloudflare/);
        assert.ok(error.message.includes(`sudo shiplite dns-manual ${domain}`), error.message);
        return true;
      });
    }
  });

  it("a manual domain stays manual after its token and zone are added", async () => {
    const c = context();
    await setDnsMode(c.ctx, "words.example.com", "manual");
    await deployApp(c, "words", ["words.example.com"]);
    configure();
    const cf = fakeCloudflare({ records: [rec("m1", "A", "words.example.com", OTHER_IP)] });
    const later = context(cf);
    await deployApp(later, "words", ["words.example.com"], "abcdef2");
    assert.equal(await syncDns(later.ctx, ["words"]), true);
    assert.deepEqual(readDnsModes(env.paths), { "words.example.com": "manual" });
    assert.deepEqual(cf.calls, []);
    // Managed only after the user changes it.
    await setDnsMode(later.ctx, "words.example.com", "auto");
    await assert.rejects(ensureAppDns(later.ctx, "words", ["words.example.com"]), /sudah memiliki record A/);
  });

  it("broken modes file: deploy, sync, prune, status and remove are refused with its path, Cloudflare is untouched", async () => {
    configure();
    const cf = fakeCloudflare({ records: [origin(), cname("r1", "words.example.com", "words")] });
    const c = context(cf);
    await deployApp(c, "words", ["words.example.com"]);
    const current = fs.readlinkSync(appPaths(env.paths, "words").current);
    cf.calls.length = 0;
    putModes("{rusak");
    const refused = (/** @type {unknown} */ error) => error instanceof DeployError && error.message.includes(env.paths.dnsModes);
    await assert.rejects(deployApp(c, "words", ["words.example.com"], "abcdef2"), refused);
    await assert.rejects(pruneAppDns(c.ctx, "words", []), refused);
    await assert.rejects(dnsStatusView(c.ctx), refused);
    await assert.rejects(originPlan(c.ctx), refused);
    await assert.rejects(removeApp(c.ctx, "words", { purge: true }), refused);
    assert.equal(await syncDns(c.ctx, ["words"]), false);
    assert.deepEqual(cf.calls, []);
    assert.equal(fs.readlinkSync(appPaths(env.paths, "words").current), current);
  });

  it("remove, register and deploy again: the domain stays manual, the user's A record is not taken over", async () => {
    configure();
    // Same content as the origin IP: without manual mode, this record would be taken over and turned into a CNAME.
    const cf = fakeCloudflare({ records: [origin(), rec("m1", "A", "words.example.com", SERVER_IP)] });
    const before = structuredClone(cf.records);
    const c = context(cf);
    await setDnsMode(c.ctx, "words.example.com", "manual");
    for (const purge of [false, true]) {
      await deployApp(c, "words", ["words.example.com"]);
      await removeApp(c.ctx, "words", { purge });
      assert.deepEqual(readDnsModes(env.paths), { "words.example.com": "manual" });
    }
    await deployApp(c, "words", ["words.example.com"]);
    assert.deepEqual(cf.records, before);
  });

  it("automatic domain replaced by a manual one: the old record is cleaned once, the manual domain's record stays", async () => {
    configure();
    manual("tangan.example.com");
    const cf = fakeCloudflare({ records: [origin(), cname("r9", "tangan.example.com", "words")] });
    const c = context(cf);
    await deployApp(c, "words", ["words.example.com", "tangan.example.com"]);
    assert.ok(cf.records.some((r) => r.name === "words.example.com"));
    await deployApp(c, "words", ["tangan.example.com"], "abcdef2");
    assert.deepEqual(cf.records.map((r) => r.id), ["o1", "r9"]);
    cf.calls.length = 0;
    await deployApp(c, "words", ["tangan.example.com"], "abcdef3");
    assert.deepEqual(cf.calls, []);
  });

  it("that cleanup fails (Cloudflare down, broken dns.json): deploy and remove still succeed, with a warning", async () => {
    manual("tangan.example.com");
    const down = context(fakeCloudflare({ down: true }));
    for (const [i, breakIt] of [configure, () => fs.writeFileSync(env.paths.dnsConfig, "{rusak")].entries()) {
      fs.rmSync(env.paths.dnsConfig, { force: true });
      await deployApp(down, "words", ["words.example.com"], `abcdef${i * 2}`);
      breakIt();
      down.logs.length = 0;
      await deployApp(down, "words", ["tangan.example.com"], `abcdef${i * 2 + 1}`);
      const warnings = down.logs.filter((l) => l.includes("⚠"));
      assert.equal(warnings.length, 1, down.logs.join("\n"));
      // dns-sync does not call Cloudflare for all-manual apps, so it is not the advice.
      assert.match(warnings[0] ?? "", /hapus sendiri di Cloudflare: words\.example\.com$/);
      down.logs.length = 0;
      await removeApp(down.ctx, "words", { purge: true });
      assert.equal(down.logs.filter((l) => l.includes("⚠")).length, 1, down.logs.join("\n"));
    }
  });

  it("removing an all-manual app: old automatic records are cleaned too, manual domain records stay", async () => {
    manual("tangan.example.com");
    const cf = fakeCloudflare({ records: [origin(), cname("r1", "lama.example.com", "words"), cname("r2", "tangan.example.com", "words")] });
    const c = context(cf);
    await deployApp(c, "words", ["tangan.example.com"]);
    configure();
    await removeApp(c.ctx, "words", { purge: false });
    assert.deepEqual(cf.records.map((r) => r.id), ["o1", "r2"]);
  });

  it("rollback does not suggest dns-sync for manual domains, and a broken file does not fail it", async () => {
    const c = context();
    await deployApp(c, "words", ["a.example.com", "b.example.com"]);
    await deployApp(c, "words", ["c.example.com"], "abcdef2");
    configure();
    manual("a.example.com");
    const back = context();
    await rollback({ ...back.ctx, name: "words", healthTimeoutMs: 5_000, stableMs: 0 });
    assert.ok(back.logs.some((l) => l.startsWith("[dns] domain b.example.com kembali dipakai")), back.logs.join("\n"));
    await rollback({ ...back.ctx, name: "words", healthTimeoutMs: 5_000, stableMs: 0 });
    putModes("{rusak");
    await rollback({ ...back.ctx, name: "words", healthTimeoutMs: 5_000, stableMs: 0 });
  });
});

describe("DNS mode: dns-status and dns-origin", () => {
  it("dns-status marks manual domains and does not read their records", async () => {
    configure();
    manual("tangan.example.com", "toko.contoh.test");
    const cf = fakeCloudflare({ records: [origin(), rec("m1", "A", "tangan.example.com", OTHER_IP)] });
    const c = context(cf);
    await deployApp(c, "words", ["words.example.com", "tangan.example.com", "toko.contoh.test"]);
    const view = await dnsStatusView(c.ctx);
    assert.deepEqual(view.manual, [{ domain: "tangan.example.com", app: "words" }, { domain: "toko.contoh.test", app: "words" }]);
    assert.deepEqual(view.outside, []);
    assert.deepEqual(view.zones.map((z) => z.domains.map((d) => d.domain)), [["words.example.com"]]);
    assert.deepEqual((await dnsStatusLines(c.ctx)).slice(-2), ["tangan.example.com (words): manual", "toko.contoh.test (words): manual"]);
  });

  it("dns-status with only manual domains reads the zone list and nothing else; a Cloudflare failure gives zoneNames null", async () => {
    configure();
    manual("words.example.com");
    const cf = fakeCloudflare();
    const c = context(cf);
    await deployApp(c, "words", ["words.example.com"]);
    const expected = { originIp: SERVER_IP, zones: [], outside: [], manual: [{ domain: "words.example.com", app: "words" }] };
    assert.deepEqual(await dnsStatusView(c.ctx), { ...expected, zoneNames: ["example.com"] });
    assert.deepEqual(cf.calls, ["listZones"]);
    const down = context(fakeCloudflare({ down: true }));
    assert.deepEqual(await dnsStatusView(down.ctx), { ...expected, zoneNames: null });
    assert.deepEqual(await dnsStatusLines(down.ctx), ["words.example.com (words): manual"]);
    const broken = { ...down.ctx, cloudflare: () => /** @type {any} */ ({ listZones: async () => Promise.reject(new TypeError("bug")) }) };
    await assert.rejects(dnsStatusView(broken), TypeError);
  });

  it("zoneNames: every zone, also without an app domain; one listZones call; names validated and at most 1,000", async () => {
    configure();
    const zone = (/** @type {string} */ name, /** @type {number} */ i) => ({ id: `z${i + 1}`, name, status: "active" });
    const cf = fakeCloudflare({ zones: ["example.com", "unused.example.org", "Bad Name", "", "<b>.example.net", "unused.example.org"].map(zone) });
    const c = context(cf);
    assert.deepEqual((await dnsStatusView(c.ctx)).zoneNames, ["example.com", "unused.example.org"]);
    await deployApp(c, "words", ["words.example.com"]);
    cf.calls.length = 0;
    const view = await dnsStatusView(c.ctx);
    assert.deepEqual([view.zones.map((z) => z.name), view.zoneNames], [["example.com"], ["example.com", "unused.example.org"]]);
    assert.equal(cf.calls.filter((call) => call === "listZones").length, 1);

    const many = Array.from({ length: 1001 }, (_, i) => `d${i}.example.com`);
    const { zoneNames } = await dnsStatusView(context(fakeCloudflare({ zones: many.map(zone) })).ctx);
    assert.deepEqual(zoneNames, many.slice(0, 1000));
    // With an automatic domain a failure still fails the whole answer.
    await assert.rejects(dnsStatusView(context(fakeCloudflare({ down: true })).ctx), /Cloudflare/);
  });

  it("dns-status without any domain still contacts Cloudflare as before", async () => {
    configure();
    const cf = fakeCloudflare();
    assert.deepEqual(await dnsStatusLines(context(cf).ctx), ["Belum ada aplikasi yang di-deploy."]);
    assert.deepEqual(cf.calls, ["listZones"]);
  });

  it("dns-origin names manual domains whose old records move along, without refusing and without extra calls", async () => {
    configure();
    const records = () => [
      origin(OTHER_IP),
      cname("r1", "ikut.example.com", "words"),
      rec("r2", "CNAME", "lain.example.com", "tempat.lain.test", `${APP_COMMENT_PREFIX}words`),
      rec("r3", "A", "sendiri.example.com", OTHER_IP),
    ];
    const plain = fakeCloudflare({ records: records() });
    await originPlan(context(plain).ctx);
    manual("ikut.example.com", "lain.example.com", "sendiri.example.com");
    const cf = fakeCloudflare({ records: records() });
    const c = context(cf);
    const plan = await originPlan(c.ctx);
    assert.deepEqual(plan.moves.map((m) => m.manual), [["ikut.example.com"]]);
    assert.deepEqual([plan.notHere, plan.missingCertificates], [[], []]);
    assert.deepEqual(cf.calls, plain.calls);
    assert.equal(await main(["dns-origin"], { ...c.ctx, ask: async () => "PINDAH" }), 0, c.logs.join("\n"));
    assert.ok(c.logs.some((l) => l.startsWith("! Domain manual ini ikut pindah") && l.endsWith(": ikut.example.com")), c.logs.join("\n"));
    assert.ok(!c.logs.some((l) => l.includes("Semua domain di zone itu")));
  });

  it("dns-origin skips manual domains: no reason to refuse for a missing app or certificate", async () => {
    const c = context();
    await deployApp(c, "words", ["words.example.com", "tangan.example.com"]);
    configure();
    manual("tangan.example.com", "lama.example.com");
    const cf = fakeCloudflare({ records: [origin(OTHER_IP), cname("r1", "words.example.com", "words"), cname("r2", "lama.example.com", "lama")] });
    const plan = await originPlan(context(cf).ctx);
    assert.deepEqual(plan.moves.map((m) => m.apps), [["words"]]);
    assert.deepEqual(plan.notHere, []);
    assert.deepEqual(plan.missingCertificates, ["words.example.com"]);
  });
});

describe("DNS mode: panel domain", () => {
  it("manual panel domain does not call Cloudflare: install, panel-deploy, dns-sync, detach", async () => {
    installPanelBundle(env.paths);
    configure();
    manual("panel.example.com");
    const cf = fakeCloudflare({ records: [origin(), rec("m1", "A", "panel.example.com", OTHER_IP)] });
    const c = context(cf);
    const cli = { ...c.ctx, env: { SHIPLITE_PANEL_TUNNEL: "off" }, tunnelWaitMs: 0 };
    assert.equal(await main(["panel-deploy", "--domain", "panel.example.com"], cli), 0, c.logs.join("\n"));
    assert.equal(await main(["panel-deploy"], cli), 0, c.logs.join("\n"));
    assert.equal(await syncDns(c.ctx, ["panel"]), true);
    await setPanelDomain(c.ctx, null);
    assert.deepEqual(cf.calls, []);
    assert.deepEqual(readDnsModes(env.paths), { "panel.example.com": "manual" });
  });

  it("automatic panel domain replaced by a manual one: the old record is cleaned; a failure only warns", async () => {
    installPanelBundle(env.paths);
    configure();
    manual("tangan.example.com");
    const cf = fakeCloudflare({ records: [origin()] });
    const c = context(cf);
    const cli = { ...c.ctx, env: { SHIPLITE_PANEL_TUNNEL: "off" }, tunnelWaitMs: 0 };
    assert.equal(await main(["panel-deploy", "--domain", "panel.example.com"], cli), 0, c.logs.join("\n"));
    await setPanelDomain(c.ctx, "tangan.example.com");
    assert.deepEqual(cf.records.map((r) => r.name), ["origin.example.com"]);
    await setPanelDomain(c.ctx, "panel.example.com");
    const down = context(fakeCloudflare({ down: true }));
    assert.equal((await setPanelDomain(down.ctx, "tangan.example.com")).domain, "tangan.example.com");
    assert.ok(down.logs.some((l) => l.endsWith("hapus sendiri di Cloudflare: panel.example.com")), down.logs.join("\n"));
  });
});

describe("CLI dns-manual and dns-auto", () => {
  it("stores the mode; no domain or a wrong one: fails; dns-setup does not touch dns-modes.json", async () => {
    const c = context();
    assert.equal(await main(["dns-manual", "blog.example.com"], c.ctx), 0);
    assert.equal(await main(["dns-auto", "words.example.com"], c.ctx), 0);
    assert.deepEqual(readDnsModes(env.paths), { "blog.example.com": "manual", "words.example.com": "auto" });
    assert.ok(c.logs.some((l) => l.startsWith("✓ blog.example.com: DNS manual")), c.logs.join("\n"));
    assert.ok(c.logs.some((l) => l.startsWith("✓ words.example.com: DNS otomatis")), c.logs.join("\n"));

    const before = fs.readFileSync(env.paths.dnsModes, "utf8");
    assert.equal(await main(["dns-manual"], c.ctx), 1);
    assert.ok(c.logs.at(-1)?.includes("pemakaian: sudo shiplite dns-manual <domain>"));
    assert.equal(await main(["dns-auto", "salah"], c.ctx), 1);
    assert.equal(await main(["dns-setup", "--ip", SERVER_IP], { ...c.ctx, readSecret: async () => TOKEN }), 0);
    assert.equal(fs.readFileSync(env.paths.dnsModes, "utf8"), before);
    assert.deepEqual(JSON.parse(fs.readFileSync(env.paths.dnsConfig, "utf8")), { apiToken: TOKEN, originIp: SERVER_IP });
  });
});

describe("DNS mode: periksa", () => {
  /** @param {ReturnType<typeof fakeCloudflare>} cf */
  const dnsChecks = async (cf) => {
    const fetch = /** @type {typeof globalThis.fetch} */ (async () => new Response("{}", { status: 404 }));
    return (await runNamedChecks({ ...context(cf).ctx, fetch })).filter((c) => c.name === "Token DNS").map((c) => c.check);
  };

  it("all domains manual: the token is not tested; even one automatic: it is tested", async () => {
    const c = context();
    await deployApp(c, "words", ["words.example.com", "blog.example.com"]);
    configure();
    manual("words.example.com", "blog.example.com");
    const cf = fakeCloudflare();
    assert.deepEqual(await dnsChecks(cf), [{ status: "skip", label: "Token DNS tidak dipakai (semua domain manual)" }]);
    assert.deepEqual(cf.calls, []);
    manual("words.example.com");
    assert.deepEqual((await dnsChecks(cf)).map((k) => k.status), ["ok"]);
  });

  it("broken modes file ✗ with its path, the token is still tested", async () => {
    configure();
    putModes("{rusak");
    const checks = await dnsChecks(fakeCloudflare());
    assert.deepEqual(checks.map((k) => k.status), ["fail", "ok"]);
    assert.ok(checks[0]?.label.includes(env.paths.dnsModes));
  });
});

describe("checkManualDomain", () => {
  const DOMAIN = "toko.example.org";
  const V6 = "2001:db8::10";
  /** @param {string} code */
  const dnsError = (code) => Object.assign(new Error(`query ${code}`), { code });

  /**
   * One object per resolver, in order; a type not listed = no record. "diam" = never answers.
   * @param {{ A?: string[] | "diam" | "gagal", AAAA?: string[] | "diam" | "gagal" }[]} answers
   */
  async function check(...answers) {
    const { ctx } = context();
    /** @type {string[]} */
    const servers = [];
    const result = await checkManualDomain(
      {
        ...ctx,
        dnsTimeoutMs: 20,
        networkInterfaces: () => ({ eth0: [/** @type {any} */ ({ address: V6, family: "IPv6", internal: false })] }),
        resolveDns: async (server, type, domain) => {
          assert.equal(domain, DOMAIN);
          if (!servers.includes(server)) servers.push(server);
          const answer = (answers[servers.indexOf(server)] ?? answers[0])?.[type];
          if (answer === "diam") return new Promise(() => {});
          if (answer === "gagal") throw dnsError("ESERVFAIL");
          if (answer === undefined) throw dnsError(type === "A" ? "ENOTFOUND" : "ENODATA");
          return answer;
        },
      },
      DOMAIN,
    );
    assert.equal(servers.length, 2, "Cloudflare dan Google");
    assert.equal(result.expected, SERVER_IP);
    return result;
  }

  it("correct, missing, pointing elsewhere, wrong AAAA, silent resolvers", async () => {
    assert.deepEqual(await check({ A: [SERVER_IP] }), { state: "ok", a: [SERVER_IP], aaaa: [], expected: SERVER_IP });
    assert.deepEqual(await check({}), { state: "missing", a: [], aaaa: [], expected: SERVER_IP });
    assert.deepEqual(await check({ A: [OTHER_IP] }), { state: "elsewhere", a: [OTHER_IP], aaaa: [], expected: SERVER_IP });
    assert.deepEqual(await check({ A: [SERVER_IP], AAAA: ["2001:db8::99"] }), { state: "ipv6", a: [SERVER_IP], aaaa: ["2001:db8::99"], expected: SERVER_IP });
    assert.deepEqual(await check({ A: "diam", AAAA: "diam" }), { state: "unknown", a: [], aaaa: [], expected: SERVER_IP });
  });

  it("this server's AAAA is correct; only AAAA wrong = ipv6; CDN (other A and AAAA) = elsewhere; some other A = elsewhere", async () => {
    assert.equal((await check({ A: [SERVER_IP], AAAA: [V6] })).state, "ok");
    assert.equal((await check({ AAAA: [V6] })).state, "missing");
    assert.equal((await check({ AAAA: ["2001:db8::99"] })).state, "ipv6");
    assert.equal((await check({ A: [OTHER_IP], AAAA: ["2001:db8::99"] })).state, "elsewhere");
    assert.equal((await check({ A: [SERVER_IP, OTHER_IP] })).state, "elsewhere");
  });

  it("one resolver silent, failing or not knowing yet: the other answer is used; unreadable AAAA = not taken as correct", async () => {
    assert.equal((await check({ A: "diam", AAAA: "diam" }, { A: [SERVER_IP] })).state, "ok");
    assert.equal((await check({ A: [SERVER_IP] }, { A: "gagal", AAAA: "gagal" })).state, "ok");
    assert.equal((await check({}, { A: [SERVER_IP] })).state, "ok");
    // Just changed: some visitors still reach the old address.
    assert.deepEqual((await check({ A: [SERVER_IP] }, { A: [OTHER_IP] })).a, [SERVER_IP, OTHER_IP]);
    assert.equal((await check({ A: [SERVER_IP], AAAA: "gagal" })).state, "unknown");
    assert.equal((await check({ A: "gagal", AAAA: ["2001:db8::99"] })).state, "unknown");
  });

  it("expected: IP in dns.json, then panel.json, then detection; a broken dns.json does not fail it", async () => {
    const expected = async () => (await checkManualDomain({ ...context().ctx, resolveDns: async () => [] }, DOMAIN)).expected;
    const { ctx } = context();
    fs.mkdirSync(path.dirname(env.paths.panelConfig), { recursive: true });
    fs.writeFileSync(env.paths.panelConfig, JSON.stringify({ version: 3, ip: "192.0.2.7", ipOpen: true, domain: null, access: null, tunnel: false, ipTls: "acme" }));
    assert.equal(await expected(), "192.0.2.7");
    writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: "192.0.2.8" });
    assert.equal(await expected(), "192.0.2.8");
    fs.writeFileSync(env.paths.dnsConfig, "{rusak");
    assert.equal(await expected(), "192.0.2.7");
    await assert.rejects(checkManualDomain({ ...ctx, resolveDns: async () => assert.fail("tidak boleh bertanya") }, "salah"), DeployError);
  });
});
