// @ts-check
// A domain that is related to a domain of another space is refused, wherever a domain can come in, and nothing about the
// other space is said.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { handleRequest } from "../lib/agent.js";
import { checkManifest, registerApp, removeApp } from "../lib/app-admin.js";
import { main } from "../lib/cli.js";
import { deploy, rollback } from "../lib/deploy.js";
import { freeSpaceModes, makeAllManual, readDnsModes, setDnsMode, spaceModes } from "../lib/dns-modes.js";
import { readDnsConfig, writeDnsConfig } from "../lib/dns.js";
import { DeployError } from "../lib/errors.js";
import { runJob, startJob } from "../lib/jobs.js";
import { setPanelDomain } from "../lib/panel.js";
import { appPaths, createAppAccount, currentRelease, readActiveManifest, readState } from "../lib/registry.js";
import { moveApp } from "../lib/space-admin.js";
import { removeSpace } from "../lib/space-freeze.js";
import { allowDomain, domainClash } from "../lib/space-domains.js";
import { allowedDomains, createSpace, inSpace, spacePaths, updateSpace } from "../lib/spaces.js";
import { createTestEnv, fakeCloudflare, fakeSystem, makeArchive, NODE_FILES, nodeManifest } from "./helpers.js";

const IP = "203.0.113.10";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
let budi = "";
let sari = "";
beforeEach(async () => {
  env = createTestEnv();
  budi = (await createSpace(context(), { name: "Budi", limits: null })).id;
  sari = (await createSpace(context(), { name: "Sari", limits: null })).id;
});
afterEach(() => env.cleanup());

const context = () => ({ paths: env.paths, sys: fakeSystem().sys });

/** Deployed app. @param {string} name @param {string | undefined} space @param {string[]} domains @param {Record<string, unknown>} [over] */
function addApp(name, space, domains, over = {}) {
  createAppAccount(context(), name, { space });
  const app = appPaths(env.paths, name);
  fs.mkdirSync(path.join(app.releases, "r1"));
  fs.writeFileSync(path.join(app.releases, "r1", "deploy.json"), JSON.stringify(nodeManifest(name, { domains, ...over })));
  fs.symlinkSync(path.join("releases", "r1"), app.current);
}
/** @param {string} name @param {Record<string, unknown>} over */
const ship = (name, over, sys = fakeSystem().sys, sha = "abcdef1") =>
  deploy({ paths: env.paths, sys, name, sha, archive: makeArchive(env.root, nodeManifest(name, over), NODE_FILES), stableMs: 0 });
/** @param {unknown} space @param {Record<string, unknown>} request @param {Record<string, unknown>} [extra] @returns {Promise<any>} */
const ask = (space, request, extra = {}) =>
  handleRequest({ spaces: [space], actor: "budi", ...request }, { ...context(), admin: true, detectIp: async () => IP, resolveDns: async () => [IP], caddyTls: { port: 1, timeoutMs: 100 }, ...extra });

/** Refused, without a name of the other side. @param {string | null | undefined} text @param {string[]} [names] */
function anonymous(text, names = ["words", "Utama", "main", "Budi", budi]) {
  assert.ok(typeof text === "string" && text !== "", "refused");
  // Whole words: "domain" is not "main".
  for (const name of names) assert.doesNotMatch(text, new RegExp(`(?<![\\w-])${name}(?![\\w-])`));
}
/** @param {string} name @param {string} space */
const putSpace = (name, space) => fs.writeFileSync(appPaths(env.paths, name).registration, JSON.stringify({ space }));

describe("domainClash", () => {
  it("same domain, parent and child of another space are refused; siblings and the own space are allowed", () => {
    addApp("words", undefined, ["toko.example.com", "www.toko.example.com"], { redirect_www: true });
    addApp("kasir", budi, ["kasir.example.org"], { port: 4301 });
    addApp("kedua", budi, ["kedua.example.org"], { port: 4302 });
    for (const domain of ["toko.example.com", "www.toko.example.com", "a.toko.example.com", "a.www.toko.example.com", "example.com"]) {
      const reason = domainClash(env.paths, "kasir", domain);
      anonymous(reason);
      assert.ok(reason?.includes(domain));
      assert.equal(domainClash(env.paths, "words", domain), null, `${domain} for its own space`);
    }
    for (const domain of ["blog.example.com", "xtoko.example.com", "toko.example.com.example.net", "kasir.example.org", "a.kedua.example.org", "example.org"]) {
      assert.equal(domainClash(env.paths, "kasir", domain), null, domain);
    }
    assert.notEqual(domainClash(env.paths, "words", "a.kedua.example.org"), null, "the main space has no privilege");
    // Without an app: the space whose connections the paths have.
    assert.equal(domainClash(env.paths, null, "toko.example.com"), null);
    assert.notEqual(domainClash(spacePaths(env.paths, budi), null, "toko.example.com"), null);
  });

  it("the panel's domain belongs to main", () => {
    addApp("words", undefined, ["words.example.com"]);
    addApp("kasir", budi, ["kasir.example.org"], { port: 4301 });
    fs.writeFileSync(env.paths.panelConfig, JSON.stringify({ version: 3, ip: IP, ipOpen: true, domain: "panel.example.net", access: null, tunnel: false, ipTls: "acme" }));
    assert.notEqual(domainClash(env.paths, "kasir", "panel.example.net"), null);
    assert.notEqual(domainClash(env.paths, "kasir", "login.panel.example.net"), null);
    assert.equal(domainClash(env.paths, "words", "panel.example.net"), null);
  });

  it("a broken panel.json stops new domains only, and the answer has no path or command of the server", async () => {
    await registerApp(context(), "kasir", { space: budi, port: 4301 });
    const own = { domains: ["kasir.example.org"], port: 4301 };
    await ship("kasir", own);
    await ship("kasir", own, fakeSystem().sys, "abcdef2");
    fs.writeFileSync(env.paths.panelConfig, "{rusak");
    const reason = domainClash(env.paths, "kasir", "lain.example.net");
    assert.match(reason ?? "", /hubungi pengelola server/);
    assert.doesNotMatch(reason ?? "", /sudo|\/etc|panel\.json/);
    const { problems } = checkManifest(inSpace(context(), budi), nodeManifest("baru", { port: 4400, domains: ["baru.example.net"] }));
    assert.deepEqual(problems, [domainClash(env.paths, "kasir", "baru.example.net")]);
    await assert.rejects(ship("kasir", { ...own, domains: ["kasir.example.org", "lain.example.net"] }), (/** @type {Error} */ e) => e instanceof DeployError && e.message.includes(String(reason)));
    await rollback({ ...context(), name: "kasir", stableMs: 0 });
    await ship("kasir", own, fakeSystem().sys, "abcdef3");
    assert.equal(domainClash(env.paths, null, "lain.example.net"), null, "main has the panel itself");
  });

  it("an unreadable deploy.json of another space's app stops new domains, not those already served", async () => {
    addApp("words", undefined, ["toko.example.com"]);
    addApp("kasir", budi, ["kasir.example.org"], { port: 4301 });
    createAppAccount(context(), "belum", { space: sari });
    assert.equal(domainClash(env.paths, "kasir", "bebas.example.net"), null, "an app that was never deployed has no domains");
    fs.writeFileSync(path.join(appPaths(env.paths, "words").current, "deploy.json"), "{rusak");
    for (const domain of ["a.toko.example.com", "bebas.example.net"]) {
      const reason = domainClash(env.paths, "kasir", domain);
      anonymous(reason);
      assert.match(reason ?? "", /hubungi pengelola server/);
    }
    assert.equal(domainClash(env.paths, "kasir", "kasir.example.org"), null);
    assert.equal(domainClash(env.paths, "words", "bebas.example.net"), null, "its own space is not stopped");
  });

  it("apps of two spaces that cannot be read, or one and panel.json, can be repaired with an exception", async () => {
    addApp("words", undefined, ["words.example.com"], { port: 4300 });
    await registerApp(context(), "kasir", { space: budi, port: 4301 });
    const own = { domains: ["kasir.example.org"], port: 4301 };
    await ship("kasir", own);
    for (const [file, sha] of [[path.join(appPaths(env.paths, "words").current, "deploy.json"), "abcdef2"], [env.paths.panelConfig, "abcdef3"]]) {
      const good = fs.existsSync(String(file)) ? fs.readFileSync(String(file)) : null;
      fs.writeFileSync(String(file), "{rusak");
      fs.writeFileSync(path.join(appPaths(env.paths, "kasir").current, "deploy.json"), "{rusak");
      await assert.rejects(ship("kasir", { ...own, domains: ["lain.example.org"] }, fakeSystem().sys, String(sha)), DeployError);
      await allowDomain(context(), "kasir.example.org", budi);
      await ship("kasir", own, fakeSystem().sys, String(sha));
      assert.deepEqual(readActiveManifest(env.paths, "kasir")?.domains, own.domains);
      if (good === null) fs.rmSync(String(file));
      else fs.writeFileSync(String(file), good);
    }
  });

  it("an app whose space cannot be determined keeps its domain from everyone, and is itself refused", () => {
    addApp("words", undefined, ["words.example.com"]);
    addApp("hilang", budi, ["hilang.example.net"], { port: 4301 });
    putSpace("hilang", "szzzzz");
    anonymous(domainClash(env.paths, "words", "hilang.example.net"), ["szzzzz", "app"]);
    assert.throws(() => domainClash(env.paths, "hilang", "bebas.example.net"), DeployError);
  });

  it("an exception holds for one domain in one space, and does not stop the space that had the parent", async () => {
    addApp("words", undefined, ["example.com"]);
    addApp("kasir", budi, ["kasir.example.org"], { port: 4301 });
    await allowDomain(context(), "toko.example.com", budi);
    assert.equal(domainClash(env.paths, "kasir", "toko.example.com"), null);
    assert.notEqual(domainClash(env.paths, "kasir", "a.toko.example.com"), null);
    assert.notEqual(domainClash(env.paths, "kasir", "lain.example.com"), null);
    assert.notEqual(domainClash(spacePaths(env.paths, sari), null, "toko.example.com"), null);

    addApp("toko", budi, ["toko.example.com"], { port: 4302 });
    assert.equal(domainClash(env.paths, "words", "example.com"), null, "main keeps the domain it serves");
    assert.notEqual(domainClash(env.paths, "words", "a.toko.example.com"), null);
    assert.notEqual(domainClash(spacePaths(env.paths, sari), null, "example.com"), null);
    // One server cannot serve one domain twice: for the same domain the exception waits until main stops serving it.
    await allowDomain(context(), "example.com", budi);
    assert.notEqual(domainClash(env.paths, "kasir", "example.com"), null);
    assert.equal(domainClash(env.paths, "words", "example.com"), null);

    await updateSpace(context(), budi, { name: "Budi Baru" });
    assert.equal(domainClash(env.paths, "kasir", "toko.example.com"), null, "survives other changes of the list");
    await assert.rejects(allowDomain(context(), "x.example.com", "szzzzz"), DeployError);
    await assert.rejects(allowDomain(context(), "Bukan Domain", budi), DeployError);
  });

  it("space-domain-allow is for the manager of the server", async () => {
    addApp("words", undefined, ["example.com"]);
    const request = { op: "space-domain-allow", domain: "toko.example.com", space: budi };
    assert.equal((await ask(budi, request)).ok, false);
    assert.notEqual(domainClash(spacePaths(env.paths, budi), null, "toko.example.com"), null);
    const fake = fakeSystem();
    assert.equal((await ask("*", { ...request, spaces: "*" }, { sys: fake.sys })).ok, true);
    assert.equal(domainClash(spacePaths(env.paths, budi), null, "toko.example.com"), null);
    assert.ok(fake.logs.concat(fake.calls).some((line) => line.includes("space-domain-allow toko.example.com")));
  });

  it("space-domain-disallow withdraws an exception, but not one that a served domain needs", async () => {
    addApp("words", undefined, ["example.com"]);
    const request = { op: "space-domain-disallow", domain: "toko.example.com", space: budi };
    for (const domain of ["toko.example.com", "bebas.example.net", "lain.example.com"]) await allowDomain(context(), domain, budi);
    assert.equal((await ask(budi, request)).ok, false, "for the manager of the server");
    assert.deepEqual(allowedDomains(env.paths, budi), ["toko.example.com", "bebas.example.net", "lain.example.com"]);

    addApp("toko", budi, ["toko.example.com", "bebas.example.net"], { port: 4302 });
    const fake = fakeSystem();
    const manager = (/** @type {Record<string, unknown>} */ over = {}) => ask("*", { ...request, spaces: "*", ...over }, { sys: fake.sys });
    // Without it the next deployment of main's app would be refused as well.
    const refused = await manager();
    assert.match(refused.error, /toko\.example\.com belum dapat dicabut.*sedang dipakai.*deployment berikutnya/);
    assert.equal(domainClash(env.paths, "words", "example.com"), null);
    // Not served, or nobody else has a related domain: withdrawn, and the others stay.
    assert.deepEqual((await manager({ domain: "lain.example.com" })).data, { domain: "lain.example.com", space: budi });
    assert.notEqual(domainClash(env.paths, "toko", "lain.example.com"), null);
    assert.equal((await manager({ domain: "bebas.example.net" })).ok, true);
    assert.equal(domainClash(env.paths, "toko", "bebas.example.net"), null);
    assert.deepEqual(allowedDomains(env.paths, budi), ["toko.example.com"]);
    assert.ok(fake.logs.some((line) => line.includes(`space-domain-disallow lain.example.com ${budi}`)));

    await removeApp(context(), "toko", { purge: true });
    assert.equal((await manager()).ok, true);
    assert.notEqual(domainClash(spacePaths(env.paths, budi), null, "toko.example.com"), null);
    assert.match((await manager()).error, /tidak memiliki izin/);
    assert.equal((await manager({ space: "szzzzz" })).ok, false);
  });
});

describe("where the rule holds", () => {
  it("the rule holds in manifest-check, deploy, rollback, domain-mode and domain-check", async () => {
    addApp("words", undefined, ["toko.example.com"]);
    await registerApp(context(), "kasir", { space: budi, port: 4301 });
    const own = { domains: ["kasir.example.org"], port: 4301 };
    for (const domain of ["toko.example.com", "example.com", "a.toko.example.com"]) {
      const { data } = await ask(budi, { op: "manifest-check", manifest: nodeManifest("kasir", { ...own, domains: [domain] }) });
      assert.equal(data.problems.length, 1);
      anonymous(data.problems[0]);

      const fake = fakeSystem();
      await assert.rejects(ship("kasir", { ...own, domains: ["kasir.example.org", domain] }, fake.sys), (/** @type {Error} */ e) => {
        anonymous(e.message);
        return e instanceof DeployError;
      });
      anonymous(`.${fake.logs.join("\n")}`);
      assert.equal(currentRelease(appPaths(env.paths, "kasir")), null);

      const mode = await ask(budi, { op: "domain-mode", domain, mode: "manual" });
      assert.equal(mode.ok, false);
      anonymous(mode.error);
      assert.deepEqual(readDnsModes(env.paths), {});
    }
    assert.deepEqual((await ask(budi, { op: "manifest-check", manifest: nodeManifest("kasir", own) })).data.problems, []);

    // Main served nothing below example.org when kasir did; now it does, and kasir must not go back.
    await ship("kasir", { ...own, domains: ["lama.example.org"] });
    await ship("kasir", { ...own, domains: ["baru.example.org"] }, fakeSystem().sys, "abcdef2");
    addApp("lain", undefined, ["lama.example.org"], { port: 4310 });
    const before = readState(appPaths(env.paths, "kasir"), "kasir");
    await assert.rejects(rollback({ ...context(), name: "kasir", stableMs: 0 }), (/** @type {Error} */ e) => {
      anonymous(e.message, ["Utama", "main"]);
      return e instanceof DeployError;
    });
    assert.deepEqual(readState(appPaths(env.paths, "kasir"), "kasir"), before);
    assert.deepEqual(readActiveManifest(env.paths, "kasir")?.domains, ["baru.example.org"]);
  });

  it("a public suffix is nobody's own domain: refused in manifest-check, deploy, rollback and the manager's permission; names below it are free", async () => {
    await registerApp(context(), "kasir", { space: budi, port: 4301 });
    const suffixes = ["co.id", "ac.id", "web.id", "my.id", "sch.id", "or.id", "go.id", "biz.id", "com.sg", "co.uk", "com.au"];
    for (const domain of suffixes) {
      const { data } = await ask(budi, { op: "manifest-check", manifest: nodeManifest("kasir", { port: 4301, domains: [domain] }) });
      assert.equal(data.problems.length, 1, domain);
      assert.match(data.problems[0], new RegExp(`^domain ${domain.replace(".", "\\.")} tidak dapat dipakai.*akhiran umum`));
    }
    for (const space of [budi, undefined]) {
      const name = space === undefined ? "utama" : "kasir";
      if (space === undefined) await registerApp(context(), name, { port: 4302 });
      const own = { port: space === undefined ? 4302 : 4301 };
      await assert.rejects(ship(name, { ...own, domains: [`${name}.example.org`, "co.id"] }), (/** @type {Error} */ e) => e instanceof DeployError && /co\.id tidak dapat dipakai.*akhiran umum/.test(e.message) && !/bentrok/.test(e.message));
      assert.equal(currentRelease(appPaths(env.paths, name)), null);
      await assert.rejects(allowDomain(context(), "co.id", budi), /akhiran umum/);
    }
    // A single label is no domain at all.
    assert.equal((await ask(budi, { op: "manifest-check", manifest: nodeManifest("kasir", { domains: ["id"] }) })).data.problems.length > 0, true);
    await ship("kasir", { port: 4301, domains: ["toko.co.id"] });
    await ship("utama", { port: 4302, domains: ["lain.co.id"] });

    // Active since before this rule: it can still be read and removed, and another version can replace it; no way back to it.
    addApp("lama", sari, ["web.id"], { port: 4303 });
    assert.deepEqual(readActiveManifest(env.paths, "lama")?.domains, ["web.id"]);
    await ship("lama", { port: 4303, domains: ["lama.web.id"] });
    const app = appPaths(env.paths, "lama");
    const state = readState(app, "lama");
    fs.writeFileSync(app.state, JSON.stringify({ ...state, previous: { release: "r1", sha: "abcdef0", at: "2026-12-01T00:00:00.000Z" } }));
    await assert.rejects(rollback({ ...context(), name: "lama", stableMs: 0 }), /web\.id tidak dapat dipakai.*akhiran umum/);
  });

  it("a rollback to a port that another space uses now is refused", async () => {
    await registerApp(context(), "kasir", { space: budi, port: 4301 });
    await ship("kasir", { domains: ["kasir.example.org"], port: 4301 });
    await ship("kasir", { domains: ["kasir.example.org"], port: 4302 }, fakeSystem().sys, "abcdef2");
    addApp("words", undefined, ["words.example.com"], { port: 4301 });
    await assert.rejects(rollback({ ...context(), name: "kasir", stableMs: 0 }), (/** @type {Error} */ e) => {
      anonymous(e.message);
      return /port 4301/.test(e.message);
    });
  });

  it("domain-check answers about another space's domain as about an unknown one", async () => {
    addApp("words", undefined, ["words.example.com", "manual.example.com"]);
    addApp("kasir", budi, ["kasir.example.org"], { port: 4301 });
    await ask("main", { op: "domain-mode", domain: "manual.example.com", mode: "manual" });
    const unknown = await ask(budi, { op: "domain-check", domain: "tidak-ada.example.net" });
    assert.equal(unknown.ok, false);
    for (const domain of ["words.example.com", "manual.example.com"]) {
      assert.deepEqual(await ask(budi, { op: "domain-check", domain }), unknown);
      assert.equal((await ask("main", { op: "domain-check", domain })).ok, true);
    }
    assert.equal((await ask(budi, { op: "domain-check", domain: "kasir.example.org" })).ok, true);
  });

  /** Caddy refuses its config. `journal` gets what goes to logger. @param {string[]} lines what it prints */
  function brokenCaddy(lines) {
    /** @type {string[]} */
    const journal = [];
    const fake = fakeSystem({ runHook: (cmd, args) => (cmd === "caddy" && args[0] === "validate" ? { status: 1, stdout: "", stderr: `${lines.join("\n")}\n` } : undefined) });
    const { run } = fake.sys;
    fake.sys.run = (cmd, args, opts) => {
      if (cmd === "logger") journal.push([...args, opts?.input ?? ""].join(" "));
      return run(cmd, args, opts);
    };
    return { ...fake, journal };
  }

  it("a member's log has only what Caddy says about the site of the app itself; the journal has the rest", async () => {
    addApp("words", undefined, ["words.example.com"]);
    await registerApp(context(), "kasir", { space: budi, port: 4301 });
    const site = (/** @type {string} */ name) => path.join(env.paths.caddySites, `${name}.caddy`);
    const theirs = [
      '{"level":"info","msg":"using config from file","file":"/etc/caddy/Caddyfile"}',
      `{"level":"error","msg":"adapting config using caddyfile: ${site("words")}:2: unrecognized directive: bogus"}`,
      `{"level":"error","msg":"${site("kasir")}:1 import chain ${site("words")}:3"}`,
      '{"level":"error","msg":"ambiguous site definition: words.example.com"}',
    ];
    const mine = `{"level":"error","msg":"${site("kasir")}:4: bad port"}`;
    const own = { domains: ["kasir.example.org"], port: 4301 };
    for (const [lines, expected] of /** @type {[string[], RegExp][]} */ ([[[...theirs, mine], /kasir\.caddy:4: bad port/], [theirs, /Caddy tidak menyebut situs aplikasi ini.*hubungi pengelola server/]])) {
      const caddy = brokenCaddy(lines);
      await assert.rejects(ship("kasir", own, caddy.sys), (/** @type {Error} */ e) => {
        assert.match(e.message, /caddy validate/);
        assert.match(e.message, expected);
        anonymous(e.message);
        return true;
      });
      anonymous(`.${caddy.logs.join("\n")}`);
      for (const line of theirs) assert.ok(caddy.journal.some((entry) => entry.startsWith("-t shiplite") && entry.includes(line)), line);
    }

    // A job copies the output of commands to its log.
    await ship("kasir", own);
    const caddy = brokenCaddy([...theirs, mine]);
    const { id } = await startJob({ paths: env.paths, sys: caddy.sys }, { type: "app-remove", target: "kasir", space: budi, actor: "budi", args: { purge: true } });
    assert.match((await runJob({ paths: env.paths, sys: caddy.sys }, id)).error ?? "", /bad port/);
    const log = fs.readFileSync(path.join(env.paths.jobs, id, "log.0"), "utf8");
    assert.match(log, /kasir\.caddy:4: bad port/);
    anonymous(log);
    assert.ok(caddy.journal.some((entry) => entry.includes("words.caddy")));
  });

  it("with one space the whole answer of Caddy is shown, as before", async () => {
    fs.rmSync(env.paths.spaces);
    await registerApp(context(), "kasir", { port: 4301 });
    const caddy = brokenCaddy(["adapting config: /etc/caddy/sites/words.caddy:2: bogus"]);
    await assert.rejects(ship("kasir", { domains: ["kasir.example.org"], port: 4301 }, caddy.sys), /words\.caddy:2: bogus/);
    assert.deepEqual(caddy.journal, []);
  });

  it("a domain taken by another space while the release command runs is refused before the app changes", async () => {
    await registerApp(context(), "kasir", { space: budi, port: 4301 });
    let done = false;
    const { sys } = fakeSystem({
      runHook: (cmd) => {
        if (cmd === "systemd-run" && !done) {
          done = true;
          addApp("words", undefined, ["example.org"]);
        }
        return undefined;
      },
    });
    await assert.rejects(ship("kasir", { domains: ["kasir.example.org"], port: 4301, release: ["node", "dist/server.js"] }, sys), DeployError);
    assert.equal(done, true);
    assert.equal(currentRelease(appPaths(env.paths, "kasir")), null);
    assert.deepEqual(fs.readdirSync(appPaths(env.paths, "kasir").releases), []);
  });

  it("the panel cannot take a domain below one of another space", async () => {
    addApp("kasir", budi, ["example.org"], { port: 4301 });
    addApp("panel", undefined, [], { port: 4600 });
    const state = { version: 3, ip: IP, ipOpen: true, domain: null, access: null, tunnel: false, ipTls: "acme" };
    fs.writeFileSync(env.paths.panelConfig, JSON.stringify(state));
    await assert.rejects(setPanelDomain(context(), "panel.example.org"), (/** @type {Error} */ e) => {
      anonymous(e.message, ["kasir", "Budi", budi]);
      return e instanceof DeployError;
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(env.paths.panelConfig, "utf8")), state);
  });
});

describe("names of other spaces", () => {
  it("conflicts with another space's domain or port do not name that app", async () => {
    addApp("words", undefined, ["words.example.com"], { port: 4400 });
    await registerApp(context(), "pesan", { port: 4401 });
    addApp("kasir", budi, ["kasir.example.org"], { port: 4500 });
    await registerApp(context(), "baru", { space: budi, port: 4501 });
    const check = async (/** @type {Record<string, unknown>} */ over) => (await ask(budi, { op: "manifest-check", manifest: nodeManifest("baru", { domains: ["baru.example.net"], ...over }) })).data.problems;

    for (const port of [4400, 4401]) {
      const problems = await check({ port });
      assert.equal(problems.length, 1);
      assert.match(problems[0], new RegExp(`port ${port} `));
      anonymous(problems[0], ["words", "pesan", "Utama", "main"]);
      await assert.rejects(registerApp(inSpace(context(), budi), "ketiga", { space: budi, port }), (/** @type {Error} */ e) => {
        anonymous(e.message, ["words", "pesan"]);
        return e instanceof DeployError;
      });
      const registered = await ask(budi, { op: "app-register", name: "ketiga", port });
      assert.equal(registered.ok, false);
      anonymous(registered.error, ["words", "pesan", "Utama", "main"]);
    }
    await assert.rejects(ship("baru", { domains: ["baru.example.net"], port: 4400 }), (/** @type {Error} */ e) => {
      anonymous(e.message);
      return /port 4400/.test(e.message);
    });
    // Within the space, and in the terminal, the app is named.
    assert.deepEqual(await check({ port: 4500 }), ['port 4500 sudah dipakai aplikasi "kasir"']);
    assert.deepEqual(await check({ port: 4501, domains: ["kasir.example.org"] }), ['domain kasir.example.org sudah dipakai aplikasi "kasir"']);
    await assert.rejects(registerApp(context(), "ketiga", { port: 4500 }), /port 4500 sudah dipakai aplikasi "kasir"/);
  });
});

describe("DNS modes", () => {
  it("disconnecting Cloudflare makes only the domains of that space manual", async () => {
    addApp("words", undefined, ["words.example.com"]);
    addApp("kasir", budi, ["kasir.example.org"], { port: 4301 });
    addApp("blog", sari, ["blog.example.net"], { port: 4302 });
    await ask(sari, { op: "domain-mode", domain: "blog.example.net", mode: "auto" });
    await ask(sari, { op: "domain-mode", domain: "nanti.example.net", mode: "auto" });
    for (const id of ["main", budi, sari]) writeDnsConfig(spacePaths(env.paths, id), { apiToken: `token-${id}`, originIp: IP });

    assert.deepEqual((await ask(budi, { op: "dns-disconnect" })).data.affected, ["kasir.example.org"]);
    assert.deepEqual(readDnsModes(env.paths), { "blog.example.net": "auto", "nanti.example.net": "auto", "kasir.example.org": "manual" });
    assert.deepEqual((await ask("main", { op: "dns-disconnect" })).data.affected, ["words.example.com"]);
    assert.equal(readDnsModes(env.paths)["blog.example.net"], "auto");
    assert.notEqual(readDnsConfig(spacePaths(env.paths, sari)), null);
  });

  it("disconnecting Cloudflare includes the modes a space stored before the first deployment", async () => {
    addApp("words", undefined, ["words.example.com"]);
    await ask("main", { op: "domain-mode", domain: "utama.example.com", mode: "auto" });
    await ask(budi, { op: "domain-mode", domain: "baru.example.org", mode: "auto" });
    await ask(sari, { op: "domain-mode", domain: "nanti.example.net", mode: "auto" });
    for (const id of ["main", budi, sari]) writeDnsConfig(spacePaths(env.paths, id), { apiToken: `token-${id}`, originIp: IP });
    assert.deepEqual((await ask(sari, { op: "dns-disconnect" })).data.affected, ["nanti.example.net"]);
    assert.deepEqual((await ask("main", { op: "dns-disconnect" })).data.affected, ["utama.example.com", "words.example.com"]);
    assert.equal(readDnsModes(env.paths)["baru.example.org"], "auto");
  });

  /** Deploys with Cloudflare of that space. @returns the domains whose records were made */
  async function shipWithDns(/** @type {string} */ name, /** @type {string} */ space, /** @type {string[]} */ domains, port = 4301) {
    const cf = fakeCloudflare({ zones: [{ id: "z", name: "example.org", status: "active" }] });
    writeDnsConfig(spacePaths(env.paths, space), { apiToken: `token-${space}`, originIp: IP });
    createAppAccount(context(), name, { space });
    const archive = makeArchive(env.root, nodeManifest(name, { domains, port }), NODE_FILES);
    await deploy({ ...context(), name, sha: "abcdef1", archive, stableMs: 0, cloudflare: cf.factory });
    return cf.records.filter((/** @type {any} */ r) => r.type === "CNAME").map((/** @type {any} */ r) => r.name);
  }
  const setMode = (/** @type {string} */ space, /** @type {string} */ domain, /** @type {string} */ mode) => ask(space, { op: "domain-mode", domain, mode });

  it("a mode stored for a domain that nobody serves does not count for another space, and does not stop it", async () => {
    // Budi stores what would hurt: a mode for domains that Sari is going to use.
    for (const domain of ["satu.example.org", "dua.example.org", "tiga.example.org"]) assert.equal((await setMode(budi, domain, domain.startsWith("dua") ? "auto" : "manual")).ok, true);
    assert.equal((await setMode(sari, "dua.example.org", "manual")).ok, true, "chosen before the first deployment");
    assert.equal((await setMode(sari, "tiga.example.org", "manual")).ok, true);
    assert.equal((await setMode(sari, "tiga.example.org", "auto")).ok, true, "and changed");
    assert.deepEqual(await shipWithDns("toko", sari, ["satu.example.org", "dua.example.org", "tiga.example.org"]), ["satu.example.org", "tiga.example.org"]);

    // 0.5 reads the same file as before, and Sari can go on changing what she serves; Budi cannot.
    assert.equal((await setMode(sari, "satu.example.org", "manual")).ok, true);
    assert.equal((await setMode(budi, "satu.example.org", "auto")).ok, false);
    assert.equal(readDnsModes(env.paths)["satu.example.org"], "manual");
  });

  it("choices of two spaces for one domain are kept apart until one of them serves it", async () => {
    const domain = "baru.example.org";
    const unknown = await ask(sari, { op: "domain-check", domain: "tidak-ada.example.net" });
    assert.equal((await setMode(budi, domain, "manual")).ok, true);
    assert.deepEqual(await ask(sari, { op: "domain-check", domain }), unknown, "nothing is said about the other space");
    assert.equal((await setMode(sari, domain, "auto")).ok, true);
    assert.deepEqual(await ask(sari, { op: "domain-check", domain }), unknown);
    assert.equal((await ask(budi, { op: "domain-check", domain })).ok, true, "still Budi's own choice");
    assert.deepEqual(readDnsModes(env.paths), { [domain]: "manual" });
    assert.deepEqual(await shipWithDns("kasir", budi, [domain]), [], "it holds for Budi's first deployment");

    // Budi's space goes: what Sari chose herself still comes before what is left of his choices.
    await setMode(budi, "sisa.example.org", "auto");
    await setMode(sari, "sisa.example.org", "manual");
    await setMode(budi, "lain.example.org", "manual");
    await freeSpaceModes(context(), budi);
    const { "sisa.example.org": chosen, "lain.example.org": left } = spaceModes(inSpace(context(), sari));
    assert.deepEqual([chosen, left], ["manual", "manual"]);

    // Stored by 0.5, or in main: main's.
    fs.writeFileSync(env.paths.dnsModes, '{"lama.example.com":"manual"}');
    assert.equal((await setMode(budi, "lama.example.com", "auto")).ok, true);
    assert.equal((await ask("main", { op: "domain-check", domain: "lama.example.com" })).ok, true);
    assert.deepEqual(readDnsModes(env.paths), { "lama.example.com": "manual" });
  });

  it("the space that serves a domain decides over its mode, also when the app is installed again", async () => {
    const domain = "toko.example.org";
    await setMode(sari, domain, "auto");
    addApp("toko", budi, [domain], { port: 4301 });
    assert.equal((await setMode(sari, domain, "auto")).ok, false);
    assert.equal((await setMode(budi, domain, "manual")).ok, true);
    const forSari = () => spaceModes(inSpace(context(), sari))[domain];
    assert.equal(forSari(), "manual", "for everybody, so nobody changes the records of the one who serves it");
    await removeApp(context(), "toko", { purge: true });
    assert.equal(forSari(), "auto", "what Sari chose before is still there");
    assert.deepEqual(readDnsModes(env.paths), { [domain]: "manual" });
    assert.equal((await setMode(sari, domain, "auto")).ok, true);
    assert.deepEqual(await shipWithDns("toko", budi, [domain]), [], "records made by hand are not taken over");
  });

  it("disconnecting Cloudflare and moving an app keep the choice of the space that serves the domain", async () => {
    await setMode(budi, "a.example.org", "auto");
    await setMode(sari, "a.example.org", "auto");
    assert.deepEqual(await makeAllManual(inSpace(context(), sari)), ["a.example.org"]);
    assert.deepEqual(await makeAllManual(inSpace(context(), budi)), ["a.example.org"], "each its own");

    await setMode(budi, "b.example.org", "auto");
    await setMode(sari, "b.example.org", "manual");
    addApp("toko", sari, ["b.example.org"], { port: 4301 });
    // Main's Cloudflare has the zone, so nothing but Sari's own choice makes the domain manual.
    const cf = fakeCloudflare({ zones: [{ id: "z", name: "example.org", status: "active" }] });
    writeDnsConfig(env.paths, { apiToken: "token-main", originIp: IP });
    await moveApp({ ...context(), stableMs: 0, cloudflare: cf.factory }, "toko", "main");
    assert.equal((await ask("main", { op: "domain-check", domain: "b.example.org" })).ok, true);
    assert.equal(spaceModes({ paths: env.paths })["b.example.org"], "manual");
    assert.equal(readDnsModes(env.paths)["b.example.org"], "manual");
  });

  for (const [theirMode, myMode] of [["manual", "auto"], ["auto", "manual"]]) {
    it(`when the last other space is removed, main keeps its own ${myMode} that was waiting, not the removed space's ${theirMode}`, async () => {
      const domain = "toko.example.org";
      await setMode(budi, domain, theirMode); // Budi stores first, so Budi holds it
      await setMode("main", domain, myMode); // main does not serve it yet, so main's choice only waits
      addApp("toko", undefined, [domain]); // now main serves the domain
      assert.equal(spaceModes({ paths: env.paths })[domain], myMode, "main serves it, so main's choice holds");

      await removeSpace(context(), budi, { withoutBackup: true });
      assert.equal(spaceModes({ paths: env.paths })[domain], myMode);
      assert.equal(readDnsModes(env.paths)[domain], myMode, "what 0.5 reads after going back is main's own too");
    });
  }

  it("500 domains in every space; the answer has no path for who asks from a space", async () => {
    const many = Object.fromEntries(Array.from({ length: 499 }, (_, i) => [`d${i}.example.net`, "manual"]));
    fs.writeFileSync(env.paths.dnsModes, JSON.stringify(many));
    fs.writeFileSync(env.paths.dnsModeSpaces, JSON.stringify(Object.fromEntries(Object.keys(many).map((domain) => [domain, budi]))));
    assert.equal((await setMode(budi, "terakhir.example.net", "manual")).ok, true);
    const full = await setMode(budi, "lebih.example.net", "manual");
    assert.match(full.error, /paling banyak 500 domain/);
    assert.doesNotMatch(full.error, /\/|\.json/);
    assert.equal((await setMode(budi, "d0.example.net", "auto")).ok, true);
    assert.equal((await setMode(sari, "milik.example.net", "manual")).ok, true, "another space is not full");

    // Choices that wait behind those of another space count too.
    fs.writeFileSync(env.paths.dnsModeSpaces, JSON.stringify({ waiting: Object.fromEntries(Object.keys(many).map((domain) => [domain, { [sari]: "auto" }])) }));
    fs.writeFileSync(env.paths.dnsModes, JSON.stringify(many));
    assert.equal((await setMode(sari, "a1.example.net", "manual")).ok, true);
    assert.match((await setMode(sari, "a2.example.net", "manual")).error, /paling banyak 500 domain/);
  });

  it("0.5 can read dns-modes.json; with one space there is no other file; a broken list of owners is refused", async () => {
    await ask(budi, { op: "domain-mode", domain: "baru.example.org", mode: "manual" });
    // The check of 0.5: an object of domains with "auto" or "manual" and nothing else.
    assert.deepEqual(JSON.parse(fs.readFileSync(env.paths.dnsModes, "utf8")), { "baru.example.org": "manual" });
    assert.equal(fs.statSync(env.paths.dnsModeSpaces).mode & 0o777, 0o600);
    for (const text of ["{rusak", "[]", '{"baru.example.org":7}', '{"waiting":[]}', '{"waiting":{"baru.example.org":{"main":"x"}}}', '{"waiting":{"baru.example.org":null}}']) {
      fs.writeFileSync(env.paths.dnsModeSpaces, text);
      const refused = await ask(sari, { op: "domain-mode", domain: "baru.example.org", mode: "auto" });
      assert.equal(refused.ok, false, text);
      assert.match(refused.error, /hubungi pengelola server/);
      assert.doesNotMatch(refused.error, /\/etc|dns-mode/);
      const inMain = await ask("main", { op: "domain-mode", domain: "baru.example.org", mode: "auto" });
      assert.equal(inMain.error, refused.error, "main can have members too");
      const terminal = fakeSystem();
      assert.equal(await main(["dns-auto", "baru.example.org"], { paths: env.paths, sys: terminal.sys }), 1);
      assert.ok(terminal.logs.join("\n").includes(env.paths.dnsModeSpaces));
      assert.equal(fs.readFileSync(env.paths.dnsModeSpaces, "utf8"), text);
      assert.deepEqual(readDnsModes(env.paths), { "baru.example.org": "manual" });
    }
    for (const file of [env.paths.spaces, env.paths.dnsModes, env.paths.dnsModeSpaces]) fs.rmSync(file);
    addApp("words", undefined, ["words.example.com"]);
    await setDnsMode(context(), "words.example.com", "manual");
    await removeApp(context(), "words", { purge: true });
    assert.equal(fs.existsSync(env.paths.dnsModeSpaces), false);
    await setDnsMode(context(), "words.example.com", "auto");
  });

  it("disconnecting reads the active manifests as often for one stored mode as for many", async () => {
    addApp("words", undefined, ["words.example.com"]);
    addApp("kasir", budi, ["kasir.example.org"], { port: 4301 });
    const reads = async (/** @type {number} */ modes) => {
      fs.writeFileSync(env.paths.dnsModes, JSON.stringify(Object.fromEntries(Array.from({ length: modes }, (_, i) => [`d${i}.example.com`, "auto"]))));
      const open = mock.method(fs, "openSync");
      try {
        assert.equal((await makeAllManual(context())).length, modes + 1);
        return open.mock.calls.filter(({ arguments: [file] }) => String(file).endsWith("deploy.json")).length;
      } finally {
        open.mock.restore();
      }
    };
    const one = await reads(1);
    assert.ok(one > 0);
    assert.equal(await reads(30), one);
  });

  it("with one space every stored automatic domain becomes manual, as before", async () => {
    fs.rmSync(env.paths.spaces);
    addApp("words", undefined, ["words.example.com"]);
    fs.writeFileSync(env.paths.dnsModes, '{"nanti.example.net":"auto"}');
    assert.deepEqual(await makeAllManual(context()), ["nanti.example.net", "words.example.com"]);
  });

  it("the terminal can set the mode of a domain in any space", async () => {
    addApp("kasir", budi, ["kasir.example.org"]);
    const cf = fakeCloudflare();
    assert.equal(await main(["dns-manual", "kasir.example.org"], { ...context(), cloudflare: cf.factory }), 0);
    assert.deepEqual(readDnsModes(env.paths), { "kasir.example.org": "manual" });
  });
});
