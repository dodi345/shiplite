// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  classifyOrigin,
  decideRecord,
  ensureAppDns,
  findZone,
  LEGACY_APP_COMMENT_PREFIX,
  LEGACY_ORIGIN_COMMENT,
  missingCertificates,
  pruneAppDns,
  readDnsConfig,
  writeDnsConfig,
} from "../lib/dns.js";
import { CloudflareError } from "../lib/cloudflare.js";
import { setDnsMode } from "../lib/dns-modes.js";
import { DeployError } from "../lib/errors.js";
import { appPaths } from "../lib/registry.js";
import { createTestEnv, fakeCloudflare, fakeSystem, exampleZoneRecords, nodeManifest } from "./helpers.js";

/** @typedef {import("../lib/cloudflare.js").DnsRecord} DnsRecord */

/** @type {ReturnType<typeof createTestEnv>} */
let env;
beforeEach(() => {
  env = createTestEnv();
});
afterEach(() => env.cleanup());

const ZONE = "example.com";
const SERVER_IP = "203.0.113.10";
const OTHER_IP = "198.51.100.20";

/**
 * @param {string} id
 * @param {string} type
 * @param {string} name
 * @param {string} content
 * @param {{ proxied?: boolean, comment?: string | null }} [extra]
 * @returns {DnsRecord}
 */
const rec = (id, type, name, content, extra = {}) => ({ id, type, name, content, proxied: extra.proxied ?? true, comment: extra.comment ?? null });

describe("aturan DNS: findZone", () => {
  const zones = [
    { id: "z1", name: "example.com", status: "active" },
    { id: "z2", name: "blog.example.com", status: "active" },
  ];

  it("apex = nama zone", () => {
    assert.equal(findZone(zones, "example.com")?.id, "z1");
  });

  it("subdomain dan www masuk zone induknya", () => {
    assert.equal(findZone(zones, "www.example.com")?.id, "z1");
    assert.equal(findZone(zones, "lajur.example.com")?.id, "z1");
  });

  it("zone terpanjang menang", () => {
    assert.equal(findZone(zones, "a.blog.example.com")?.id, "z2");
    assert.equal(findZone(zones, "blog.example.com")?.id, "z2");
  });

  it("akhiran tanpa titik bukan zone yang sama", () => {
    assert.equal(findZone(zones, "xexample.com"), null);
    assert.equal(findZone(zones, "lajur.contoh.test"), null);
  });
});

describe("aturan DNS: decideRecord", () => {
  const base = { app: "lajur", zoneName: ZONE, originIp: SERVER_IP };
  const name = "lajur.example.com";

  it("tidak ada record → create", () => {
    assert.deepEqual(decideRecord({ ...base, records: [] }), { kind: "create" });
  });

  it("hanya TXT/MX di nama itu → create (TXT tidak dianggap bentrok)", () => {
    const records = [rec("t1", "TXT", name, "brevo-code:uji", { proxied: false }), rec("m1", "MX", name, "mx.example.test", { proxied: false })];
    assert.deepEqual(decideRecord({ ...base, records }), { kind: "create" });
  });

  it("CNAME milik app ini, proxied, ke origin → ok", () => {
    const records = [rec("c1", "CNAME", name, "origin.example.com", { comment: "shiplite: app lajur" })];
    assert.deepEqual(decideRecord({ ...base, records }), { kind: "ok" });
  });

  it("CNAME milik app ini tapi DNS-only → fix", () => {
    const records = [rec("c1", "CNAME", name, "origin.example.com", { proxied: false, comment: "shiplite: app lajur" })];
    assert.deepEqual(decideRecord({ ...base, records }), { kind: "fix", id: "c1" });
  });

  it("CNAME milik app ini tapi target lain → fix", () => {
    const records = [rec("c1", "CNAME", name, "lain.example.test", { comment: "shiplite: app lajur" })];
    assert.deepEqual(decideRecord({ ...base, records }), { kind: "fix", id: "c1" });
  });

  it("record milik app lain → conflict menyebut app itu", () => {
    const records = [rec("c1", "CNAME", name, "origin.example.com", { comment: "shiplite: app words" })];
    const decision = decideRecord({ ...base, records });
    assert.equal(decision.kind, "conflict");
    assert.match(/** @type {{ reason: string }} */ (decision).reason, /"words"/);
  });

  it("A manual ke IP origin (+ TXT) → adopt, hanya A yang dihapus", () => {
    const records = [
      rec("a1", "A", ZONE, SERVER_IP),
      rec("t1", "TXT", ZONE, "brevo-code:uji", { proxied: false }),
      rec("t2", "TXT", ZONE, "google-site-verification=uji", { proxied: false }),
    ];
    assert.deepEqual(decideRecord({ ...base, records }), { kind: "adopt", deleteIds: ["a1"] });
  });

  it("A manual ke IP lain → conflict tanpa menyebut IP-nya", () => {
    const decision = decideRecord({ ...base, records: [rec("a1", "A", name, OTHER_IP)] });
    assert.equal(decision.kind, "conflict");
    const reason = /** @type {{ reason: string }} */ (decision).reason;
    assert.ok(!reason.includes(OTHER_IP), reason);
    assert.match(reason, /\bA\b/);
  });

  it("A + AAAA manual → conflict menyebut A+AAAA", () => {
    const records = [rec("a1", "A", name, SERVER_IP), rec("a6", "AAAA", name, "2001:db8::1")];
    const decision = decideRecord({ ...base, records });
    assert.equal(decision.kind, "conflict");
    assert.match(/** @type {{ reason: string }} */ (decision).reason, /A\+AAAA/);
  });

  it("dua A manual (salah satunya IP origin) → conflict", () => {
    const records = [rec("a1", "A", name, SERVER_IP), rec("a2", "A", name, OTHER_IP)];
    assert.equal(decideRecord({ ...base, records }).kind, "conflict");
  });

  it("CNAME manual ke tempat lain → conflict", () => {
    assert.equal(decideRecord({ ...base, records: [rec("c1", "CNAME", name, "example.net")] }).kind, "conflict");
  });

  it("record berkomentar lama milik app ini: benar → ok (komentar tidak diubah), salah → fix; milik app lain → conflict", () => {
    const own = [rec("c1", "CNAME", name, "origin.example.com", { comment: `${LEGACY_APP_COMMENT_PREFIX}lajur` })];
    assert.deepEqual(decideRecord({ ...base, records: own }), { kind: "ok" });
    const dnsOnly = [rec("c1", "CNAME", name, "origin.example.com", { proxied: false, comment: `${LEGACY_APP_COMMENT_PREFIX}lajur` })];
    assert.deepEqual(decideRecord({ ...base, records: dnsOnly }), { kind: "fix", id: "c1" });
    const other = decideRecord({ ...base, records: [rec("c1", "CNAME", name, "origin.example.com", { comment: `${LEGACY_APP_COMMENT_PREFIX}words` })] });
    assert.equal(other.kind, "conflict");
    assert.match(/** @type {{ reason: string }} */ (other).reason, /"words"/);
  });

  it("record milik app ini berdampingan dengan record manual → conflict", () => {
    const records = [rec("c1", "CNAME", name, "origin.example.com", { comment: "shiplite: app lajur" }), rec("a6", "AAAA", name, "2001:db8::1")];
    assert.equal(decideRecord({ ...base, records }).kind, "conflict");
  });
});

describe("penanda DNS lama (sebelum ganti nama ke Shiplite)", () => {
  it("nilainya dibekukan: record yang sudah ada di Cloudflare memakai penanda ini", () => {
    assert.equal(LEGACY_ORIGIN_COMMENT, "server-platform: origin");
    assert.equal(LEGACY_APP_COMMENT_PREFIX, "server-platform: app ");
  });

  it("classifyOrigin: A berkomentar lama = origin milik sendiri; beda huruf besar/kecil = milik orang lain", () => {
    const origin = rec("o1", "A", "origin.example.com", SERVER_IP, { comment: LEGACY_ORIGIN_COMMENT });
    assert.deepEqual(classifyOrigin([origin]), { kind: "owned", record: origin });
    assert.deepEqual(classifyOrigin([{ ...origin, comment: LEGACY_ORIGIN_COMMENT.toUpperCase() }]), { kind: "foreign" });
  });
});

describe("config DNS", () => {
  it("file tidak ada → null", () => {
    assert.equal(readDnsConfig(env.paths), null);
  });

  it("ditulis 600 dan terbaca kembali", () => {
    writeDnsConfig(env.paths, { apiToken: "cf-token-rahasia-123", originIp: SERVER_IP });
    assert.equal(fs.statSync(env.paths.dnsConfig).mode & 0o777, 0o600);
    assert.deepEqual(readDnsConfig(env.paths), { apiToken: "cf-token-rahasia-123", originIp: SERVER_IP });
  });

  it("IP tidak valid → DeployError", () => {
    fs.mkdirSync(path.dirname(env.paths.dnsConfig), { recursive: true });
    fs.writeFileSync(env.paths.dnsConfig, JSON.stringify({ apiToken: "x", originIp: "999.1.1.1" }));
    assert.throws(() => readDnsConfig(env.paths), DeployError);
  });

  it("token kosong → DeployError", () => {
    fs.mkdirSync(path.dirname(env.paths.dnsConfig), { recursive: true });
    fs.writeFileSync(env.paths.dnsConfig, JSON.stringify({ apiToken: "", originIp: SERVER_IP }));
    assert.throws(() => readDnsConfig(env.paths), DeployError);
  });
});

describe("missingCertificates", () => {
  it("domain tanpa file sertifikat Caddy dilaporkan", () => {
    const dir = path.join(env.paths.caddyCertificates, "acme-v02.api.letsencrypt.org-directory", "lajur.example.com");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "lajur.example.com.crt"), "cert");
    assert.deepEqual(missingCertificates(env.paths, ["lajur.example.com", "panel.example.com"]), ["panel.example.com"]);
  });

  it("storage Caddy belum ada → semua dilaporkan", () => {
    assert.deepEqual(missingCertificates(env.paths, ["lajur.example.com"]), ["lajur.example.com"]);
  });
});

describe("ensureAppDns / pruneAppDns", () => {
  const TOKEN = "cf-token-rahasia-123";
  const ORIGIN = "origin.example.com";
  const WRITES = /^(createRecord|updateRecord|deleteRecord|replaceRecords)/;

  /** @typedef {import("./helpers.js").ZoneRecord} ZoneRecord */

  /**
   * @param {string} id
   * @param {string} type
   * @param {string} name
   * @param {string} content
   * @param {string | null} comment
   * @param {boolean} [proxied]
   * @returns {ZoneRecord}
   */
  const zr = (id, type, name, content, comment, proxied = true) => ({ zoneId: "z1", id, type, name, content, proxied, comment });
  const ownOrigin = (/** @type {string} */ ip) => zr("o1", "A", ORIGIN, ip, "shiplite: origin");

  /**
   * @param {ZoneRecord[]} records
   * @param {Omit<NonNullable<Parameters<typeof fakeCloudflare>[0]>, "records">} [opts]
   * @param {{ config?: boolean }} [setup]
   */
  function scene(records = [], opts = {}, setup = {}) {
    if (setup.config !== false) writeDnsConfig(env.paths, { apiToken: TOKEN, originIp: SERVER_IP });
    const cf = fakeCloudflare({ ...opts, records: [...exampleZoneRecords(), ...records] });
    const fake = fakeSystem();
    const ctx = { paths: env.paths, sys: fake.sys, cloudflare: cf.factory };
    /** Record email/verifikasi utuh; log tanpa IP dan token. */
    const checkInvariants = () => {
      assert.deepEqual(
        cf.records.filter((r) => r.id.startsWith("mail")),
        exampleZoneRecords(),
      );
      const text = fake.logs.join("\n");
      for (const secret of [SERVER_IP, OTHER_IP, TOKEN]) assert.ok(!text.includes(secret), `log memuat ${secret}:\n${text}`);
    };
    /** @param {string} name */
    const named = (name) => cf.records.filter((r) => r.name === name && ["A", "AAAA", "CNAME"].includes(r.type));
    return { cf, fake, ctx, checkInvariants, named };
  }

  it("zone tanpa record app: buat origin A + CNAME app, semua proxied dan bertanda", async () => {
    const s = scene();
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.example.com"]), true);
    assert.deepEqual(
      s.named(ORIGIN).map(({ type, content, proxied, comment }) => ({ type, content, proxied, comment })),
      [{ type: "A", content: SERVER_IP, proxied: true, comment: "shiplite: origin" }],
    );
    assert.deepEqual(
      s.named("lajur.example.com").map(({ type, content, proxied, comment }) => ({ type, content, proxied, comment })),
      [{ type: "CNAME", content: ORIGIN, proxied: true, comment: "shiplite: app lajur" }],
    );
    assert.deepEqual(s.cf.tokens, [TOKEN]);
    assert.ok(s.fake.logs.some((l) => l.includes("[dns] lajur.example.com: dibuat")));
    s.checkInvariants();
  });

  describe("waiting for the name servers of the zone", () => {
    const EDGE = "192.0.2.80";
    const NS = ["ada.ns.example.test"];
    const zone = { id: "z1", name: "example.com", status: "active", nameServers: NS };
    /** @param {ReturnType<typeof scene>} s */
    const waitingCtx = (s) => {
      /** Name and what was in Cloudflare for it when it was asked. @type {[string, string[]][]} */
      const asked = [];
      const nameServers = {
        addresses: async () => ["192.0.2.1"],
        ask: async (/** @type {string} */ _address, /** @type {string} */ name) => {
          asked.push([name, s.named(name).map(({ content }) => content)]);
          return [EDGE];
        },
      };
      return { asked, ctx: { ...s.ctx, nameServers } };
    };

    it("asks for created, repaired and adopted names, after they were written; not for names that were right", async () => {
      const s = scene(
        [
          zr("c1", "CNAME", "benar.example.com", ORIGIN, "shiplite: app lajur"),
          zr("c2", "CNAME", "salah.example.com", "lain.example.test", "shiplite: app lajur", false),
          zr("a1", "A", "lama.example.com", SERVER_IP, null),
        ],
        { zones: [zone] },
      );
      const { asked, ctx } = waitingCtx(s);
      assert.equal(await ensureAppDns(ctx, "lajur", ["benar.example.com", "salah.example.com", "lama.example.com", "baru.example.com"], { wait: true }), true);
      // More than once for a name whose old answer is not known (salah).
      assert.deepEqual([...new Set(asked.map((one) => JSON.stringify(one)))].map((one) => JSON.parse(one)).sort(), [
        ["baru.example.com", [ORIGIN]],
        ["lama.example.com", [ORIGIN]],
        [ORIGIN, [SERVER_IP]],
        ["salah.example.com", [ORIGIN]],
      ].sort());
      s.checkInvariants();
    });

    /**
     * The name servers know what was in the zone before for the first `late` pauses, then `after`.
     * @param {ReturnType<typeof scene>} s @param {(name: string) => string[]} before @param {number} late
     */
    async function pauses(s, before, late, domain = "lajur.example.com") {
      let sleeps = 0;
      s.fake.sys.monotonic = () => sleeps * 1000;
      s.fake.sys.sleep = async (ms) => void (sleeps += ms / 1000);
      const nameServers = {
        addresses: async () => ["192.0.2.1"],
        ask: async (/** @type {string} */ _address, /** @type {string} */ name) => (sleeps >= late ? [EDGE] : before(name)),
      };
      assert.equal(await ensureAppDns({ ...s.ctx, nameServers }, "lajur", [domain], { wait: true }), true);
      s.checkInvariants();
      return sleeps;
    }
    const wildcard = (/** @type {string} */ name, /** @type {string} */ type, /** @type {string} */ content, proxied = false) => zr(`w-${name}`, type, name, content, null, proxied);

    it("the answer of a DNS-only wildcard is not the new record", async () => {
      for (const [domain, records] of /** @type {[string, ZoneRecord[]][]} */ ([
        ["lajur.example.com", [wildcard("*.example.com", "A", OTHER_IP)]],
        ["a.b.example.com", [wildcard("*.b.example.com", "A", OTHER_IP)]],
        ["a.b.example.com", [wildcard("*.example.com", "A", OTHER_IP)]],
        ["lajur.example.com", [wildcard("*.example.com", "CNAME", "lama.example.com"), zr("a1", "A", "lama.example.com", OTHER_IP, null, false)]],
      ])) {
        for (const origin of [[], [ownOrigin(SERVER_IP)]]) {
          const s = scene([...origin, ...records], { zones: [zone] });
          assert.equal(await pauses(s, () => [OTHER_IP], 8, domain), 8, JSON.stringify([domain, records]));
          assert.doesNotMatch(s.fake.logs.join("\n"), /⚠|\d+\.\d+\.\d+\.\d+/);
        }
      }
    });

    it("an old answer that cannot be told apart: five seconds, not the whole limit; longer only while there is no answer", async () => {
      const own = (/** @type {string} */ content, /** @type {boolean} */ proxied) => [ownOrigin(SERVER_IP), zr("c1", "CNAME", "lajur.example.com", content, "shiplite: app lajur", proxied)];
      for (const records of [
        [wildcard("*.example.com", "A", OTHER_IP, true)],
        [wildcard("*.example.com", "CNAME", "lama.example.net")],
        [wildcard("*.example.com", "CNAME", "lama.example.com"), zr("a1", "A", "lama.example.com", OTHER_IP, null, true)],
        own("lama.example.com", true),
        own("lama.example.net", false),
      ]) {
        assert.equal(await pauses(scene(records, { zones: [zone] }), () => [EDGE], 0), 5, JSON.stringify(records));
        assert.equal(await pauses(scene(records, { zones: [zone] }), () => [], 7), 7, JSON.stringify(records));
      }
    });

    it("an own CNAME that is repaired: the address behind the old target is the old answer", async () => {
      const records = [ownOrigin(SERVER_IP), zr("c1", "CNAME", "lajur.example.com", "lama.example.com", "shiplite: app lajur", false), zr("a1", "A", "lama.example.com", OTHER_IP, null, false)];
      assert.equal(await pauses(scene(records, { zones: [zone] }), () => [OTHER_IP], 3), 3);
    });

    it("no pause where nothing answered for the name before: no wildcard, one of another branch, the zone itself", async () => {
      for (const [domain, records] of /** @type {[string, ZoneRecord[]][]} */ ([
        ["lajur.example.com", []],
        ["lajur.example.com", [wildcard("*.lain.example.com", "A", OTHER_IP, true), wildcard("*.lajur.example.com", "A", OTHER_IP, true)]],
        ["example.com", [ownOrigin(SERVER_IP), wildcard("*.example.com", "A", OTHER_IP, true)]],
      ])) assert.equal(await pauses(scene(records, { zones: [zone] }), () => [], 0, domain), 0, domain);
    });

    it("the wildcards are only read for the wait; when that fails the records are made all the same", async () => {
      const s = scene([ownOrigin(SERVER_IP)], { zones: [zone] });
      const cloudflare = (/** @type {string} */ token) => {
        const client = s.ctx.cloudflare(token);
        return { ...client, listRecords: async (/** @type {string} */ id, /** @type {any} */ filter) => {
          if (filter.name?.startsWith("*")) throw new CloudflareError("Cloudflare menolak GET (429)", 429);
          return client.listRecords(id, filter);
        } };
      };
      const { ctx, asked } = waitingCtx(s);
      assert.equal(await ensureAppDns({ ...ctx, cloudflare }, "lajur", ["lajur.example.com"], { wait: true }), true);
      assert.equal(s.named("lajur.example.com").length, 1);
      assert.deepEqual([...new Set(asked.map(([name]) => name))], ["lajur.example.com"]);
    });

    it("Cloudflare fails halfway: what was made already is waited for", async () => {
      const s = scene([ownOrigin(SERVER_IP)], { zones: [zone] });
      const cloudflare = (/** @type {string} */ token) => {
        const client = s.ctx.cloudflare(token);
        return { ...client, createRecord: async (/** @type {string} */ id, /** @type {any} */ record) => {
          if (record.name === "dua.example.com") throw new CloudflareError("Cloudflare tidak dapat dihubungi", 0);
          return client.createRecord(id, record);
        } };
      };
      const { ctx, asked } = waitingCtx(s);
      assert.equal(await ensureAppDns({ ...ctx, cloudflare }, "lajur", ["satu.example.com", "dua.example.com"], { wait: true }), false);
      assert.deepEqual(asked.map(([name]) => name), ["satu.example.com"]);
    });

    it("several new domains wait together, also in two zones: as long as the slowest one, not the sum", async () => {
      const other = { id: "z2", name: "example.net", status: "active", nameServers: ["bob.ns.example.test"] };
      const s = scene([ownOrigin(SERVER_IP)], { zones: [zone, other] });
      const rounds = /** @type {Record<string, number>} */ ({ "satu.example.com": 4, "dua.example.com": 6, "tiga.example.net": 5 });
      let sleeps = 0;
      s.fake.sys.sleep = async () => void (sleeps += 1);
      const nameServers = {
        addresses: async () => ["192.0.2.1"],
        // Round n comes after n - 1 pauses of one second.
        ask: async (/** @type {string} */ _address, /** @type {string} */ name) => (sleeps + 1 >= (rounds[name] ?? 1) ? [EDGE] : []),
      };
      assert.equal(await ensureAppDns({ ...s.ctx, nameServers }, "lajur", Object.keys(rounds), { wait: true }), true);
      assert.equal(sleeps, 5);
      const waiting = s.fake.logs.filter((l) => l.includes("menunggu record"));
      assert.equal(waiting.length, 1);
      for (const domain of Object.keys(rounds)) assert.ok(waiting[0]?.includes(domain), waiting[0]);
    });

    it("nobody is asked without `wait`, when nothing changed, for a manual domain, in a zone that is not active, and when Cloudflare names no servers", async () => {
      const right = [ownOrigin(SERVER_IP), zr("c1", "CNAME", "lajur.example.com", ORIGIN, "shiplite: app lajur")];
      await setDnsMode({ paths: env.paths, sys: fakeSystem().sys }, "manual.example.com", "manual");
      for (const [records, zones, domain, wait] of /** @type {[ZoneRecord[], any[], string, boolean][]} */ ([
        [[], [zone], "lajur.example.com", false],
        [right, [zone], "lajur.example.com", true],
        [[], [zone], "manual.example.com", true],
        [[], [{ ...zone, status: "pending" }], "lajur.example.com", true],
        [[], [{ ...zone, nameServers: [] }], "lajur.example.com", true],
        [[], [{ id: "z1", name: "example.com", status: "active" }], "lajur.example.com", true],
      ])) {
        const { asked, ctx } = waitingCtx(scene(records, { zones }));
        assert.equal(await ensureAppDns(ctx, "lajur", [domain], { wait }), true);
        assert.deepEqual(asked, [], JSON.stringify([zones, domain, wait]));
      }
    });
  });

  it("record app baru ditulis dengan komentar shiplite: app <nama>", async () => {
    const s = scene([zr("a1", "A", "lajur.example.com", SERVER_IP, null)]);
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.example.com", "baru.example.com"]), true);
    assert.deepEqual(
      s.named(ORIGIN).map(({ comment }) => comment),
      ["shiplite: origin"],
    );
    assert.deepEqual(
      ["lajur.example.com", "baru.example.com"].flatMap((domain) => s.named(domain).map(({ comment }) => comment)),
      ["shiplite: app lajur", "shiplite: app lajur"],
    );
    s.checkInvariants();
  });

  it("record berkomentar lama dianggap milik app itu dan komentarnya tidak diubah (jalan mundur ke engine lama tetap bisa)", async () => {
    const s = scene([
      ownOrigin(SERVER_IP),
      zr("c1", "CNAME", "lajur.example.com", ORIGIN, `${LEGACY_APP_COMMENT_PREFIX}lajur`),
      zr("c2", "CNAME", "words.example.com", ORIGIN, `${LEGACY_APP_COMMENT_PREFIX}words`),
      zr("c3", "CNAME", "api.example.com", "lain.example.test", `${LEGACY_APP_COMMENT_PREFIX}lajur`, false),
    ]);
    // Sudah benar: tidak ada penulisan sama sekali.
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.example.com"]), true);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
    // Perlu diperbaiki (target lain, DNS-only): diperbaiki, komentar lama tetap.
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.example.com", "api.example.com"]), true);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), ["updateRecord c3"]);
    assert.deepEqual(
      ["lajur.example.com", "api.example.com"].flatMap((d) => s.named(d).map(({ id, type, content, proxied, comment }) => ({ id, type, content, proxied, comment }))),
      [
        { id: "c1", type: "CNAME", content: ORIGIN, proxied: true, comment: `${LEGACY_APP_COMMENT_PREFIX}lajur` },
        { id: "c3", type: "CNAME", content: ORIGIN, proxied: true, comment: `${LEGACY_APP_COMMENT_PREFIX}lajur` },
      ],
    );
    // Record app lain yang berkomentar lama tetap miliknya: tidak boleh dipakai app ini.
    await assert.rejects(ensureAppDns(s.ctx, "lajur", ["words.example.com"]), (/** @type {unknown} */ err) => err instanceof DeployError && /"words"/.test(err.message));
    assert.equal(s.named("words.example.com")[0]?.comment, `${LEGACY_APP_COMMENT_PREFIX}words`);
    s.checkInvariants();
  });

  it("record origin berkomentar lama dikenali sebagai origin milik sendiri", async () => {
    const s = scene([zr("o1", "A", ORIGIN, SERVER_IP, LEGACY_ORIGIN_COMMENT)]);
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.example.com"]), true);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), ["createRecord CNAME lajur.example.com"]);
    assert.deepEqual(
      s.named(ORIGIN).map(({ id, content, comment }) => ({ id, content, comment })),
      [{ id: "o1", content: SERVER_IP, comment: LEGACY_ORIGIN_COMMENT }],
    );
    s.checkInvariants();
  });

  it("A manual ke IP origin diambil alih lewat satu request batch", async () => {
    const s = scene([ownOrigin(SERVER_IP), zr("a1", "A", "lajur.example.com", SERVER_IP, null)]);
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.example.com"]), true);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), ["replaceRecords a1"]);
    assert.deepEqual(
      s.named("lajur.example.com").map(({ type, content, comment }) => ({ type, content, comment })),
      [{ type: "CNAME", content: ORIGIN, comment: "shiplite: app lajur" }],
    );
    assert.ok(s.fake.logs.some((l) => l.includes("lajur.example.com: diambil alih")));
    s.checkInvariants();
  });

  it("apex dengan A manual + TXT: A diambil alih, TXT apex tetap", async () => {
    const s = scene([zr("a0", "A", "example.com", SERVER_IP, null)]);
    assert.equal(await ensureAppDns(s.ctx, "portfolio", ["example.com"]), true);
    assert.deepEqual(
      s.named("example.com").map(({ type, content }) => ({ type, content })),
      [{ type: "CNAME", content: ORIGIN }],
    );
    s.checkInvariants();
  });

  it("CNAME milik app yang di-toggle DNS-only dikembalikan ke proxied", async () => {
    const s = scene([ownOrigin(SERVER_IP), zr("c1", "CNAME", "lajur.example.com", ORIGIN, "shiplite: app lajur", false)]);
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.example.com"]), true);
    assert.equal(s.named("lajur.example.com")[0]?.proxied, true);
    assert.equal(s.named("lajur.example.com")[0]?.comment, "shiplite: app lajur");
    assert.ok(s.fake.logs.some((l) => l.includes("lajur.example.com: diperbaiki")));
    s.checkInvariants();
  });

  it("record yang sudah benar: tidak ada penulisan", async () => {
    const s = scene([ownOrigin(SERVER_IP), zr("c1", "CNAME", "lajur.example.com", ORIGIN, "shiplite: app lajur")]);
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.example.com"]), true);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
    s.checkInvariants();
  });

  it("origin milik platform ke server lain: origin tidak diubah, CNAME tetap dibuat", async () => {
    const s = scene([ownOrigin(OTHER_IP)]);
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.example.com"]), true);
    assert.equal(s.named(ORIGIN)[0]?.content, OTHER_IP);
    assert.equal(s.named("lajur.example.com")[0]?.content, ORIGIN);
    assert.ok(s.fake.logs.some((l) => l.includes("server lain")));
    s.checkInvariants();
  });

  it("origin.<zone> ada tapi bukan buatan platform → ditolak, tidak ada yang ditulis", async () => {
    const s = scene([zr("o9", "A", ORIGIN, SERVER_IP, null)]);
    await assert.rejects(ensureAppDns(s.ctx, "lajur", ["lajur.example.com"]), DeployError);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
    s.checkInvariants();
  });

  it("SSL Flexible → ditolak, tidak ada yang ditulis", async () => {
    const s = scene([], { ssl: { z1: "flexible" } });
    await assert.rejects(ensureAppDns(s.ctx, "lajur", ["lajur.example.com"]), (/** @type {unknown} */ err) => err instanceof DeployError && /flexible/i.test(err.message));
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
    s.checkInvariants();
  });

  it("SSL off → ditolak", async () => {
    const s = scene([], { ssl: { z1: "off" } });
    await assert.rejects(ensureAppDns(s.ctx, "lajur", ["lajur.example.com"]), DeployError);
  });

  it("SSL Full (bukan strict) → jalan dengan peringatan", async () => {
    const s = scene([], { ssl: { z1: "full" } });
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.example.com"]), true);
    assert.ok(s.fake.logs.some((l) => l.includes("⚠") && /strict/i.test(l)));
    assert.equal(s.named("lajur.example.com").length, 1);
    s.checkInvariants();
  });

  it("mode SSL tidak bisa dibaca → jalan dengan peringatan", async () => {
    const s = scene([], { ssl: { z1: "unreadable" } });
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.example.com"]), true);
    assert.ok(s.fake.logs.some((l) => l.includes("⚠") && /SSL/.test(l)));
    s.checkInvariants();
  });

  it("domain di luar zone mana pun → ditolak dengan petunjuk", async () => {
    const s = scene();
    await assert.rejects(ensureAppDns(s.ctx, "lajur", ["lajur.contoh.test"]), (/** @type {unknown} */ err) => err instanceof DeployError && /zone belum ada/.test(err.message));
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
  });

  it("zone pending → record tetap dibuat, dengan peringatan", async () => {
    const s = scene([], { zones: [{ id: "z1", name: "example.com", status: "pending" }] });
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.example.com"]), true);
    assert.ok(s.fake.logs.some((l) => l.includes("⚠") && l.includes("pending")));
    assert.equal(s.named("lajur.example.com").length, 1);
    s.checkInvariants();
  });

  it("domain = origin.<zone> → ditolak", async () => {
    const s = scene();
    await assert.rejects(ensureAppDns(s.ctx, "lajur", [ORIGIN]), DeployError);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
  });

  it("beberapa bentrok dilaporkan sekaligus, tidak ada yang ditulis", async () => {
    const s = scene([
      zr("c1", "CNAME", "lajur.example.com", ORIGIN, "shiplite: app words"),
      zr("a1", "A", "www.example.com", OTHER_IP, null),
    ]);
    await assert.rejects(
      ensureAppDns(s.ctx, "lajur", ["lajur.example.com", "www.example.com", "baru.example.com"]),
      (/** @type {unknown} */ err) =>
        err instanceof DeployError && err.message.includes("lajur.example.com") && err.message.includes("www.example.com") && !err.message.includes(OTHER_IP),
    );
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
    s.checkInvariants();
  });

  it("Cloudflare tidak bisa dihubungi → false + peringatan, tidak melempar", async () => {
    const s = scene([], { down: true });
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.example.com"]), false);
    assert.ok(s.fake.logs.some((l) => l.includes("⚠") && l.includes("sudo shiplite dns-sync lajur")));
    s.checkInvariants();
  });

  it("pesan error Cloudflare yang memuat IP disamarkan di log", async () => {
    const s = scene([], { down: true, downMessage: `Cloudflare menolak POST (400): content ${SERVER_IP} is invalid` });
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.example.com"]), false);
    assert.equal(await pruneAppDns(s.ctx, "lajur", []), false);
    s.checkInvariants();
  });

  it("token tidak melihat zone apa pun → false + peringatan, deploy tidak ditolak", async () => {
    const s = scene([], { zones: [] });
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.example.com"]), false);
    assert.ok(s.fake.logs.some((l) => l.includes("⚠") && l.includes("zone") && l.includes("sudo shiplite dns-sync lajur")));
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
  });

  it("tanpa dns.json → false, satu baris info, Cloudflare tidak dipanggil", async () => {
    const s = scene([], {}, { config: false });
    assert.equal(await ensureAppDns(s.ctx, "lajur", ["lajur.example.com"]), false);
    assert.equal(s.fake.logs.length, 1);
    assert.match(s.fake.logs[0] ?? "", /belum diatur/);
    assert.deepEqual(s.cf.tokens, []);
    assert.deepEqual(s.cf.calls, []);
  });

  it("prune: hapus record milik app yang domainnya sudah tidak dipakai; milik app lain tetap", async () => {
    const s = scene([
      ownOrigin(SERVER_IP),
      zr("c1", "CNAME", "lajur.example.com", ORIGIN, "shiplite: app lajur"),
      zr("c2", "CNAME", "lama.example.com", ORIGIN, "shiplite: app lajur"),
      zr("c3", "CNAME", "words.example.com", ORIGIN, "shiplite: app words"),
    ]);
    assert.equal(await pruneAppDns(s.ctx, "lajur", ["lajur.example.com"]), true);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), ["deleteRecord c2"]);
    assert.ok(s.fake.logs.some((l) => l.includes("lama.example.com: dihapus")));
    s.checkInvariants();
  });

  it("prune: record berkomentar lama milik app yang domainnya sudah tidak dipakai ikut dihapus (origin berkomentar lama)", async () => {
    const s = scene([
      zr("o1", "A", ORIGIN, SERVER_IP, LEGACY_ORIGIN_COMMENT),
      zr("c1", "CNAME", "lajur.example.com", ORIGIN, `${LEGACY_APP_COMMENT_PREFIX}lajur`),
      zr("c2", "CNAME", "lama.example.com", ORIGIN, `${LEGACY_APP_COMMENT_PREFIX}lajur`),
      zr("c3", "CNAME", "words.example.com", ORIGIN, `${LEGACY_APP_COMMENT_PREFIX}words`),
      zr("c4", "CNAME", "baru.example.com", ORIGIN, "shiplite: app lajur"),
    ]);
    assert.equal(await pruneAppDns(s.ctx, "lajur", ["lajur.example.com"]), true);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)).sort(), ["deleteRecord c2", "deleteRecord c4"]);
    assert.ok(s.fake.logs.some((l) => l.includes("lama.example.com: dihapus")));
    assert.equal(s.named("words.example.com").length, 1);
    s.checkInvariants();
  });

  it("prune tidak menghapus record yang comment-nya hanya mirip penanda (beda huruf besar/kecil)", async () => {
    const s = scene([
      ownOrigin(SERVER_IP),
      zr("m1", "CNAME", "ai.example.com", ORIGIN, "Shiplite: App lajur"),
      zr("m2", "CNAME", "ml.example.com", ORIGIN, `${LEGACY_APP_COMMENT_PREFIX.toUpperCase()}lajur`),
    ]);
    assert.equal(await pruneAppDns(s.ctx, "lajur", []), true);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
    assert.equal(s.named("ai.example.com").length, 1);
    assert.equal(s.named("ml.example.com").length, 1);
    s.checkInvariants();
  });

  describe("a domain that several apps answer", () => {
    const DOMAIN = "shop.example.com";
    /** Two apps that are active on the domain. */
    const deployed = () => {
      for (const raw of [nodeManifest("shop-web", { domains: [DOMAIN] }), nodeManifest("shop-api", { domains: [DOMAIN], port: 4302, paths: ["/api"] })]) {
        const app = appPaths(env.paths, /** @type {string} */ (raw.name));
        fs.mkdirSync(app.current, { recursive: true });
        fs.writeFileSync(path.join(app.current, "deploy.json"), JSON.stringify(raw));
        fs.writeFileSync(app.registration, JSON.stringify({ name: raw.name }));
      }
    };
    const owned = (/** @type {string} */ app, content = ORIGIN) => [ownOrigin(SERVER_IP), zr("c1", "CNAME", DOMAIN, content, `shiplite: app ${app}`)];

    it("the record of one is right for the other, and repaired by it, but not taken from an app that is not there", async () => {
      deployed();
      const right = scene(owned("shop-web"));
      assert.equal(await ensureAppDns(right.ctx, "shop-api", [DOMAIN]), true);
      assert.deepEqual(right.cf.calls.filter((c) => WRITES.test(c)), []);
      const wrong = scene(owned("shop-web", "other.example.test"));
      assert.equal(await ensureAppDns(wrong.ctx, "shop-api", [DOMAIN]), true);
      assert.deepEqual(wrong.named(DOMAIN).map(({ content, comment }) => [content, comment]), [[ORIGIN, "shiplite: app shop-web"]]);
      await assert.rejects(ensureAppDns(scene(owned("elsewhere")).ctx, "shop-api", [DOMAIN]), /dipakai aplikasi "elsewhere"/);
    });

    /** Two apps of one pull request, both on their first deployment. */
    const registered = () => {
      for (const name of ["shop-web", "shop-api"]) {
        const app = appPaths(env.paths, name);
        fs.mkdirSync(app.dir, { recursive: true });
        fs.writeFileSync(app.registration, JSON.stringify({ name }));
      }
    };

    it("both deployed for the first time: the record that the first one made is right for the second", async () => {
      registered();
      const s = scene();
      for (const name of ["shop-api", "shop-web"]) assert.equal(await ensureAppDns(s.ctx, name, [DOMAIN]), true);
      assert.deepEqual(s.named(DOMAIN).map(({ content, comment }) => [content, comment]), [[ORIGIN, "shiplite: app shop-api"]]);
      // It answers nothing yet, so a record that is no longer needed does not become its.
      await pruneAppDns(s.ctx, "shop-api", []);
      assert.deepEqual(s.named(DOMAIN), []);
    });

    it("both at the same moment: a record that the other one made first is no failure", async () => {
      registered();
      const s = scene();
      const cloudflare = (/** @type {string} */ token) => {
        const client = s.cf.factory(token);
        return {
          ...client,
          async createRecord(/** @type {string} */ zoneId, /** @type {import("../lib/cloudflare.js").NewRecord} */ record) {
            await client.createRecord(zoneId, { ...record, comment: record.type === "A" ? record.comment : "shiplite: app shop-api" });
            throw new CloudflareError("Cloudflare menolak POST (400): An identical record already exists.", 400);
          },
        };
      };
      assert.equal(await ensureAppDns({ ...s.ctx, cloudflare }, "shop-web", [DOMAIN]), true, s.fake.logs.join("\n"));
      assert.deepEqual([s.named(ORIGIN).length, s.named(DOMAIN).length], [1, 1]);
      s.checkInvariants();
      const refusing = (/** @type {string} */ token) => ({ ...s.cf.factory(token), createRecord: () => Promise.reject(new CloudflareError("Cloudflare menolak POST (403)", 403)) });
      assert.equal(await ensureAppDns({ ...s.ctx, cloudflare: refusing }, "shop-web", ["new.example.com"]), false);
    });

    it("the owner leaves the domain or is removed: the other app gets the record", async () => {
      deployed();
      for (const [keep, before] of /** @type {[string[] | null, string[]][]} */ ([[["new.example.com"], [DOMAIN]], [null, []]])) {
        const s = scene(owned("shop-web"));
        assert.equal(await pruneAppDns(s.ctx, "shop-web", keep, before), true);
        assert.deepEqual(s.named(DOMAIN).map(({ content, comment }) => [content, comment]), [[ORIGIN, "shiplite: app shop-api"]]);
        assert.ok(s.fake.logs.some((l) => l.includes(`${DOMAIN}: dipertahankan untuk shop-api`)), s.fake.logs.join("\n"));
        s.checkInvariants();
      }
    });
  });

  it("prune di server yang bukan origin aktif: tidak ada yang dihapus, ada peringatan", async () => {
    const s = scene([ownOrigin(OTHER_IP), zr("c2", "CNAME", "lama.example.com", ORIGIN, "shiplite: app lajur")]);
    assert.equal(await pruneAppDns(s.ctx, "lajur", []), true);
    assert.deepEqual(s.cf.calls.filter((c) => WRITES.test(c)), []);
    assert.ok(s.fake.logs.some((l) => l.includes("⚠") && l.includes("bukan origin aktif")));
    s.checkInvariants();
  });

  it("prune tanpa dns.json → false tanpa log", async () => {
    const s = scene([], {}, { config: false });
    assert.equal(await pruneAppDns(s.ctx, "lajur", []), false);
    assert.deepEqual(s.fake.logs, []);
  });

  it("prune saat Cloudflare down → false + peringatan", async () => {
    const s = scene([], { down: true });
    assert.equal(await pruneAppDns(s.ctx, "lajur", []), false);
    assert.ok(s.fake.logs.some((l) => l.includes("⚠")));
  });
});
