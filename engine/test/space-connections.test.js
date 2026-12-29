// @ts-check
// Every space has its own Cloudflare token, GitHub App and backup storage. Work on an app uses those of its own space,
// also from the terminal, the nightly timer and a deployment over SSH, which only know the name of the app.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { handleRequest } from "../lib/agent.js";
import { registerApp, removeApp } from "../lib/app-admin.js";
import { readBackupState, runBackup, verifyBackup, writeBackupConfig } from "../lib/backup.js";
import { backupHeader, backupOverview, openStorage, restoreAndStart } from "../lib/backup-admin.js";
import { generateBackupKeys } from "../lib/backup-crypto.js";
import { main } from "../lib/cli.js";
import { deploy } from "../lib/deploy.js";
import { originPlan } from "../lib/dns-admin.js";
import { setDnsMode } from "../lib/dns-modes.js";
import { APP_COMMENT_PREFIX, dnsStatusView, ORIGIN_COMMENT, originMoveLines, readDnsConfig, writeDnsConfig } from "../lib/dns.js";
import { runNamedChecks } from "../lib/doctor.js";
import { DeployError } from "../lib/errors.js";
import { finishGithub, githubStatus, listRepos, startGithub } from "../lib/github-admin.js";
import { linkRepo, repoForNewApp, rotateRepoKey, setupRepo } from "../lib/github-setup.js";
import { readJob, runJob, startJob } from "../lib/jobs.js";
import { panelDoorsView, setPanelDomain } from "../lib/panel.js";
import { appPaths, createAppAccount, isRegistered, readAppOrigin, writeAppOrigin } from "../lib/registry.js";
import { DEFAULT_RETENTION } from "../lib/retention.js";
import { S3Error } from "../lib/s3.js";
import { createSpace, inSpace, spacePaths } from "../lib/spaces.js";
import { fakeGithub, fakeInstallation, fakeRepo } from "./fixtures/github.js";
import { createTestEnv, fakeCloudflare, fakeSystem, holdLock, makeArchive, NODE_FILES, nodeManifest, withStreams } from "./helpers.js";

const IP = "203.0.113.10";
const OTHER_IP = "198.51.100.20";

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
/** @param {string} name */
const breakSpace = (name) => fs.writeFileSync(appPaths(env.paths, name).registration, '{"space":"szzzzz"}');

/** The clock of every fake system starts at the same time, so releases differ by commit only. */
let shipped = 10;
/** @param {string} name @param {string | undefined} space @param {Record<string, unknown>} over @param {Record<string, unknown>} [extra] */
async function ship(name, space, over, extra = {}) {
  if (!isRegistered(env.paths, name)) createAppAccount(context(), name, { space });
  const archive = makeArchive(env.root, nodeManifest(name, over), NODE_FILES);
  const fake = fakeSystem();
  shipped += 1;
  await deploy({ paths: env.paths, sys: fake.sys, name, sha: `abcdef${shipped}`, archive, stableMs: 0, ...extra });
  return fake;
}

// ---- Cloudflare ------------------------------------------------------------------------------

/** One Cloudflare account per token, each with its own zone. */
function accounts() {
  /** @type {Record<string, ReturnType<typeof fakeCloudflare>>} */
  const byToken = {};
  for (const [id, zone] of [["main", "example.com"], [budi, "example.org"], [sari, "example.net"]]) {
    byToken[`token-${id}`] = fakeCloudflare({ zones: [{ id: `z-${id}`, name: /** @type {string} */ (zone), status: "active" }] });
  }
  /** @type {string[]} */
  const used = [];
  return {
    used,
    of: (/** @type {string} */ id) => /** @type {ReturnType<typeof fakeCloudflare>} */ (byToken[`token-${id}`]),
    cloudflare: (/** @type {string} */ token) => {
      used.push(token);
      return /** @type {ReturnType<typeof fakeCloudflare>} */ (byToken[token]).factory(token);
    },
  };
}
/** @param {string} id */
const connectDns = (id) => writeDnsConfig(spacePaths(env.paths, id), { apiToken: `token-${id}`, originIp: IP });
/** @param {ReturnType<typeof fakeCloudflare>} cf */
const names = (cf) => cf.records.map((r) => r.name).sort();

describe("Cloudflare per space", () => {
  it("deploy, dns-sync and prune use the token of the app's space; a space without a token never uses main's", async () => {
    const cf = accounts();
    connectDns("main");
    connectDns(budi);
    await ship("words", undefined, {}, { cloudflare: cf.cloudflare });
    assert.deepEqual([...new Set(cf.used)], ["token-main"]);
    cf.used.length = 0;
    await ship("kasir", budi, { domains: ["kasir.example.org", "lama.example.org"], port: 4301 }, { cloudflare: cf.cloudflare });
    await ship("kasir", budi, { domains: ["kasir.example.org"], port: 4301 }, { cloudflare: cf.cloudflare });
    assert.deepEqual([...new Set(cf.used)], [`token-${budi}`]);
    assert.deepEqual(names(cf.of(budi)), ["kasir.example.org", "origin.example.org"]);

    cf.used.length = 0;
    const fake = await ship("blog", sari, { domains: ["blog.example.net"], port: 4302 }, { cloudflare: cf.cloudflare });
    assert.match(fake.logs.join("\n"), /DNS otomatis belum diatur/);
    assert.deepEqual(cf.used, []);

    // dns-sync from the terminal: for one app in its space, without an app in main.
    for (const id of ["main", budi]) cf.of(id).records.length = 0;
    const cli = { ...context(), cloudflare: cf.cloudflare };
    assert.equal(await main(["dns-sync", "kasir"], cli), 0);
    assert.deepEqual([...new Set(cf.used)], [`token-${budi}`]);
    assert.equal(await main(["dns-sync", "blog"], cli), 1);
    cf.of(budi).records.length = 0;
    cf.used.length = 0;
    assert.equal(await main(["dns-sync"], cli), 0);
    assert.deepEqual(names(cf.of("main")), ["origin.example.com", "words.example.com"]);
    assert.deepEqual(names(cf.of(budi)), []);
    assert.deepEqual([...new Set(cf.used)], ["token-main"]);
    assert.equal(await main(["dns-sync", "kasir"], cli), 0);

    cf.used.length = 0;
    await removeApp({ ...context(), cloudflare: cf.cloudflare }, "kasir", { purge: true });
    assert.deepEqual([...new Set(cf.used)], [`token-${budi}`]);
    assert.deepEqual(names(cf.of(budi)), ["origin.example.org"]);
  });

  it("a command in a message is for the space the message is about", async () => {
    const cf = accounts();
    for (const [space, zone, option] of [["main", "example.com", ""], [budi, "example.org", ` --space ${budi}`]]) {
      connectDns(space ?? "");
      const origin = { zoneId: `z-${space}`, id: `o-${space}`, type: "A", name: `origin.${zone}`, content: OTHER_IP, proxied: true, comment: ORIGIN_COMMENT };
      cf.of(space ?? "").records.push(origin);
      const app = `app${zone?.at(-1)}`;
      const { logs } = await ship(app, space, { domains: [`${app}.${zone}`], port: space === "main" ? 4301 : 4302 }, { cloudflare: cf.cloudflare });
      assert.ok(logs.join("\n").includes(`(sudo shiplite dns-origin${option} untuk memindahkan)`), logs.join("\n"));
      const outside = ship(app, space, { domains: [`${app}.example.edu`], port: space === "main" ? 4301 : 4302 }, { cloudflare: cf.cloudflare });
      await assert.rejects(outside, (/** @type {any} */ error) => error.message.includes(`sudo shiplite dns-manual ${app}.example.edu${option})`));
      const { paths } = inSpace(context(), space ?? "");
      fs.writeFileSync(paths.dnsConfig, "{rusak");
      assert.throws(() => readDnsConfig(paths), (/** @type {any} */ error) => error.message.includes(`(sudo shiplite dns-setup${option})`));
    }
  });

  it("dns-sync with a broken dns.json fails with the reason, whatever there is to do", async () => {
    fs.rmSync(env.paths.spaces);
    writeDnsConfig(env.paths, { apiToken: "token-main", originIp: IP });
    fs.writeFileSync(env.paths.dnsConfig, "{rusak");
    const check = async (/** @type {string} */ label) => {
      const fake = fakeSystem();
      assert.equal(await main(["dns-sync"], { paths: env.paths, sys: fake.sys, cloudflare: accounts().cloudflare }), 1, label);
      assert.match(fake.logs.join("\n"), /config DNS rusak: bukan JSON/, label);
    };
    await check("no apps");
    createAppAccount(context(), "words");
    await check("an app that is not deployed yet");
    await ship("words", undefined, { domains: ["words.example.com"] }, { dns: false });
    await check("an automatic domain");
    await setDnsMode(context(), "words.example.com", "manual");
    await check("only manual domains");
  });

  it("an app whose space cannot be determined is not deployed, and is removed without touching Cloudflare", async () => {
    const cf = accounts();
    connectDns("main");
    await ship("words", undefined, {}, { cloudflare: cf.cloudflare });
    breakSpace("words");
    cf.used.length = 0;
    await assert.rejects(ship("words", undefined, {}, { cloudflare: cf.cloudflare }), DeployError);
    assert.equal(await main(["dns-sync"], { ...context(), cloudflare: cf.cloudflare }), 1);
    const fake = fakeSystem();
    await removeApp({ paths: env.paths, sys: fake.sys, cloudflare: cf.cloudflare }, "words", { purge: true });
    assert.deepEqual(cf.used, []);
    assert.match(fake.logs.join("\n"), /words.*DNS|DNS.*words/);
  });

  it("the panel's domain uses main's token, also from inside another space", async () => {
    const cf = accounts();
    connectDns(budi);
    createAppAccount(context(), "panel");
    fs.writeFileSync(env.paths.panelConfig, JSON.stringify({ version: 3, ip: IP, ipOpen: true, domain: null, access: null, tunnel: false, ipTls: "acme" }));
    const inside = { ...inSpace(context(), budi), cloudflare: cf.cloudflare };
    assert.equal(panelDoorsView(inside.paths, null).dnsAuto, false);
    connectDns("main");
    assert.equal(panelDoorsView(inside.paths, null).dnsAuto, true);
    await setPanelDomain(inside, "panel.example.com");
    assert.deepEqual([...new Set(cf.used)], ["token-main"]);
  });

  it("views and the origin plan of a space leave out apps, domains and certificates of others, also in a shared zone", async () => {
    const quiet = { dns: false };
    await ship("words", undefined, { domains: ["words.example.com"] }, quiet);
    await ship("kasir", budi, { domains: ["kasir.example.com"], port: 4301 }, quiet);
    const cname = (/** @type {string} */ id, /** @type {string} */ name, /** @type {string} */ app) => ({ id, zoneId: "z1", type: "CNAME", name, content: "origin.example.com", proxied: true, comment: `${APP_COMMENT_PREFIX}${app}` });
    const cf = fakeCloudflare({
      records: [
        { id: "o1", zoneId: "z1", type: "A", name: "origin.example.com", content: OTHER_IP, proxied: true, comment: ORIGIN_COMMENT },
        cname("r1", "words.example.com", "words"),
        cname("r2", "kasir.example.com", "words"),
        cname("r3", "luar.example.com", "luar"),
        cname("r4", "arsip.example.com", "words"),
        cname("r5", "blog.example.com", "luar"),
        cname("r6", "tua.example.com", "luar"),
        cname("r7", "sendiri.example.com", "kasir"),
      ],
    });
    connectDns(budi);
    const ctx = { ...inSpace(context(), budi), cloudflare: cf.factory };
    // Manual domains that would move too: by the app of the record, the space that serves it, and the space of its mode.
    await ship("blog", sari, { domains: ["blog.example.com"], port: 4302 }, quiet);
    await setDnsMode(inSpace(context(), sari), "blog.example.com", "manual");
    await setDnsMode(context(), "tua.example.com", "manual");
    await setDnsMode(context(), "arsip.example.com", "manual");
    await setDnsMode(ctx, "sendiri.example.com", "manual");
    const plan = await originPlan(ctx);
    assert.deepEqual(plan.missingCertificates, ["kasir.example.com"]);
    assert.deepEqual(plan.notHere, ["luar"]);
    assert.deepEqual(plan.moves[0]?.manual, ["sendiri.example.com"]);
    assert.doesNotMatch(originMoveLines(plan.moves).join("\n"), /arsip|blog|tua/);
    const view = await dnsStatusView(ctx);
    for (const answer of [plan, view]) assert.doesNotMatch(JSON.stringify(answer), /words/);
    assert.equal(view.zones[0]?.domains[0]?.state, "conflict");
    await assert.rejects(ship("kasir", budi, { domains: ["kasir.example.com"], port: 4301 }, { cloudflare: cf.factory }), (/** @type {Error} */ e) => /DNS ditolak/.test(e.message) && !e.message.includes("words"));

    const job = await startJob({ ...context(), cloudflare: cf.factory }, { type: "dns-origin", target: null, space: budi, actor: "budi", args: { force: false } });
    const done = await runJob({ ...context(), cloudflare: cf.factory }, job.id);
    assert.equal(done.status, "failed");
    assert.doesNotMatch(done.error ?? "", /words/);
    const forced = fakeSystem();
    const run = { paths: env.paths, sys: forced.sys, cloudflare: cf.factory };
    const again = await startJob(run, { type: "dns-origin", target: null, space: budi, actor: "budi", args: { force: true } });
    assert.equal((await runJob(run, again.id)).status, "ok");
    const output = JSON.stringify([forced.logs, readJob(run, again.id)]);
    assert.match(output, /sendiri\.example\.com/);
    assert.doesNotMatch(output, /words|arsip|blog|tua\./);
  });
});

// ---- Backups ---------------------------------------------------------------------------------

/** Storage in memory, by bucket. */
function buckets() {
  /** @type {Map<string, Map<string, Buffer<ArrayBuffer>>>} */
  const all = new Map();
  /** @type {Set<string>} */
  const down = new Set();
  const of = (/** @type {string} */ name) => all.get(name) ?? /** @type {Map<string, Buffer<ArrayBuffer>>} */ (all.set(name, new Map()).get(name));
  const s3 = (/** @type {{ bucket: string }} */ { bucket }) => {
    const objects = of(bucket);
    const check = () => {
      if (down.has(bucket)) throw new S3Error("Penyimpanan tidak dapat dihubungi: ETIMEDOUT", 0, null);
    };
    const get = (/** @type {string} */ key) => {
      check();
      const body = objects.get(key);
      if (!body) throw new S3Error("NoSuchKey", 404, "NoSuchKey");
      return body;
    };
    return withStreams({
      putObject: async (/** @type {string} */ key, /** @type {Buffer} */ body) => (check(), void objects.set(key, Buffer.from(body))),
      getObject: async (/** @type {string} */ key) => get(key),
      getRange: async (/** @type {string} */ key, /** @type {number} */ start, /** @type {number} */ end) => get(key).subarray(start, end + 1),
      deleteObject: async (/** @type {string} */ key) => (check(), void objects.delete(key)),
      listObjects: async (/** @type {string} */ prefix) => (check(), [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, body]) => ({ key, size: body.length, lastModified: "" }))),
      createBucket: async () => {},
    });
  };
  return { of, down, s3 };
}

/** @param {string} id @param {string} [bucket] */
function connectBackup(id, bucket = `bucket-${id}`) {
  const keys = generateBackupKeys();
  writeBackupConfig(spacePaths(env.paths, id), {
    endpoint: "https://s3.example.com", bucket, accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: "rahasiaR2rahasiaR2xx", region: "auto",
    publicKey: keys.publicKey, includeEnv: true, retention: DEFAULT_RETENTION,
  });
  return keys;
}
/** App with data to back up. @param {string} name @param {string | undefined} space @param {number} port */
async function dataApp(name, space, port) {
  await ship(name, space, { domains: [`${name}.example.com`], port, backup: ["data/isi.txt"] }, { dns: false });
  const file = path.join(appPaths(env.paths, name).shared, "data", "isi.txt");
  fs.writeFileSync(file, `data ${name}`);
  return file;
}
async function threeApps() {
  await dataApp("words", undefined, 4300);
  await dataApp("kasir", budi, 4301);
  await dataApp("blog", sari, 4302);
}
/** @param {ReturnType<typeof buckets>} storage @param {string[]} args */
async function cli(storage, ...args) {
  const fake = fakeSystem();
  const code = await main(args, { paths: env.paths, sys: fake.sys, s3: storage.s3 });
  return { code, logs: fake.logs.join("\n") };
}
/** App in the name of an object. @param {Map<string, Buffer<ArrayBuffer>>} bucket */
const appsIn = (bucket) => [...bucket.keys()].map((key) => /apps\/([^/]+)\//.exec(key)?.[1]);

describe("backups per space", () => {
  it("three spaces, three buckets, three keys: every object goes to its own bucket; an unreachable one does not stop the others", async () => {
    const storage = buckets();
    await threeApps();
    const keys = Object.fromEntries(["main", budi, sari].map((id) => [id, connectBackup(id)]));
    storage.down.add(`bucket-${budi}`);
    const first = await cli(storage, "backup-run");
    assert.equal(first.code, 1);
    assert.match(first.logs, /Budi/);
    assert.deepEqual(appsIn(storage.of("bucket-main")), ["words"]);
    assert.deepEqual(appsIn(storage.of(`bucket-${budi}`)), []);
    assert.deepEqual(appsIn(storage.of(`bucket-${sari}`)), ["blog"]);

    storage.down.clear();
    assert.equal((await cli(storage, "backup-run")).code, 0);
    for (const [id, app] of [["main", "words"], [budi, "kasir"], [sari, "blog"]]) {
      const ctx = { ...inSpace(context(), /** @type {string} */ (id)), s3: storage.s3 };
      assert.deepEqual([...new Set(appsIn(storage.of(`bucket-${id}`)))], [app]);
      for (const [other, { privateKey }] of Object.entries(keys)) {
        // verifyBackup finds the settings by the app: the terminal calls it with the paths of the server.
        const opened = verifyBackup(context(), openStorage(ctx), /** @type {string} */ (app), "latest", privateKey);
        if (other === id) assert.deepEqual((await opened).problems, []);
        else await assert.rejects(opened);
      }
    }
  });

  it("the nightly backup reports success and failure per space; app and space results do not mix", async () => {
    const storage = buckets();
    await threeApps();
    await ship("situs", budi, { domains: ["situs.example.com"], port: 4303 }, { dns: false });
    connectBackup("main");
    connectBackup(budi);
    storage.down.add("bucket-main");
    const { code, logs } = await cli(storage, "backup-run");
    assert.equal(code, 1);
    assert.match(logs, /Sari[^\n]*dilewati/, "no storage is not an error");
    const state = (/** @type {string} */ id) => readBackupState(spacePaths(env.paths, id));
    assert.equal(state("main").lastRun?.ok, false);
    assert.equal(state(budi).lastRun?.ok, true);
    assert.equal(state(sari).lastRun, null);
    assert.deepEqual(Object.keys(state("main").apps), ["words"]);
    assert.ok(Object.keys(state(budi).apps).includes("kasir") && !("words" in state(budi).apps));
    const view = backupOverview(inSpace(context(), budi));
    assert.deepEqual(view.configured && view.apps.map((app) => app.name), ["kasir", "situs"]);

    // Every space without storage is skipped: nothing is wrong.
    for (const id of ["main", budi]) fs.rmSync(spacePaths(env.paths, id).backupConfig);
    assert.equal((await cli(storage, "backup-run")).code, 0);
    assert.equal((await cli(storage, "backup-now")).code, 1);
    connectBackup(budi);
    const byHand = await cli(storage, "backup-now");
    assert.equal(byHand.code, 1, "by hand, without a space, it is about main");
    assert.match(byHand.logs, /belum diatur/);
    // A broken setting is a failure of that space only.
    storage.down.clear();
    fs.writeFileSync(spacePaths(env.paths, budi).backupConfig, "{rusak");
    connectBackup("main");
    connectBackup(sari);
    assert.equal((await cli(storage, "backup-run")).code, 1);
    assert.equal(state(sari).lastRun?.ok, true);
  });

  it("backup-now without an app is for main only", async () => {
    const storage = buckets();
    await threeApps();
    for (const id of ["main", budi, sari]) connectBackup(id);
    assert.equal((await cli(storage, "backup-now")).code, 0);
    assert.deepEqual([`bucket-main`, `bucket-${budi}`, `bucket-${sari}`].map((name) => storage.of(name).size), [1, 0, 0]);
    breakSpace("words");
    const { code, logs } = await cli(storage, "backup-now");
    assert.equal(code, 1);
    assert.match(logs, /✗ words/);
  });

  it("the 30 minutes are for waiting only, and for all spaces together", async () => {
    const storage = buckets();
    await threeApps();
    for (const id of ["main", budi, sari]) connectBackup(id);
    const night = async (/** @type {(sleeps: number) => boolean} */ stillBusy) => {
      const fake = fakeSystem();
      // Every look at the clock takes 20 minutes, as if the backups were slow.
      let clock = fake.sys.now().getTime();
      fake.sys.now = () => new Date((clock += 20 * 60_000));
      const { log } = fake.sys;
      /** @type {() => void} */
      let free = () => {};
      let sleeps = 0;
      fake.sys.log = (line) => {
        log(line);
        // Somebody starts a backup by hand between two spaces.
        if (/^Ruang "Budi":$/.test(line)) free = holdLock(env.paths.backupLock, "backup");
      };
      fake.sys.sleep = async (ms) => {
        assert.equal(ms, 500);
        sleeps += 1;
        if (!stillBusy(sleeps)) free();
      };
      const code = await main(["backup-run"], { paths: env.paths, sys: fake.sys, s3: storage.s3 });
      free();
      return { code, sleeps, logs: fake.logs.join("\n") };
    };
    const short = await night((sleeps) => sleeps < 3);
    assert.equal(short.code, 0, short.logs);
    const long = await night(() => true);
    assert.equal(long.code, 1);
    assert.equal(long.sleeps, 30 * 60 * 2);
    assert.match(long.logs, /✗ Ruang "Budi"/);
  });

  it("the pauses of a storage that has to be asked again do not count as waiting", async () => {
    const storage = buckets();
    await threeApps();
    for (const id of ["main", budi, sari]) connectBackup(id);
    const fake = fakeSystem();
    /** @type {number[]} */
    const slept = [];
    /** @type {() => void} */
    let free = () => {};
    const { log } = fake.sys;
    fake.sys.log = (line) => {
      log(line);
      if (/^Ruang "Budi":$/.test(line)) free = holdLock(env.paths.backupLock, "backup");
    };
    fake.sys.sleep = async (ms) => {
      slept.push(ms);
      if (ms === 500) free();
    };
    const s3 = (/** @type {any} */ config, /** @type {any} */ deps) => {
      const client = storage.s3(config);
      return { ...client, putObject: async (/** @type {string} */ key, /** @type {Buffer} */ body) => (await deps.sleep(40 * 60_000), client.putObject(key, body)) };
    };
    assert.equal(await main(["backup-run"], { paths: env.paths, sys: fake.sys, s3: /** @type {any} */ (s3) }), 0, fake.logs.join("\n"));
    assert.deepEqual(slept.filter((ms) => ms === 500), [500], "the second space did wait");
  });

  it("a night that stops halfway keeps every finished result", async () => {
    const storage = buckets();
    await dataApp("words", undefined, 4300);
    await dataApp("arsip", undefined, 4301);
    connectBackup("main");
    /** @type {string[][]} */
    const seen = [];
    const s3 = (/** @type {{ bucket: string }} */ config) => {
      const client = storage.s3(config);
      return { ...client, putObject: async (/** @type {string} */ key, /** @type {Buffer} */ body) => (seen.push(Object.keys(readBackupState(env.paths).apps)), client.putObject(key, body)) };
    };
    await runBackup({ ...context(), s3 });
    assert.deepEqual(seen, [[], ["arsip"]]);
  });

  it("the night starts with the space whose last run is oldest, main first on a tie", async () => {
    const storage = buckets();
    await threeApps();
    for (const id of ["main", budi, sari]) connectBackup(id);
    let clock = Date.parse("2026-11-24T20:00:00.000Z");
    /** Order of the spaces in one night. @param {string} [stopsAt] the time limit is reached after the backup of this app */
    const night = async (stopsAt) => {
      const fake = fakeSystem();
      fake.sys.now = () => new Date((clock += 1000));
      const { log } = fake.sys;
      let stopped = false;
      fake.sys.log = (line) => {
        if (stopped) throw new Error("stopped");
        log(line);
        stopped = stopsAt !== undefined && line.startsWith(`✓ ${stopsAt}`);
        if (stopped) throw new Error("stopped");
      };
      await main(["backup-run"], { paths: env.paths, sys: fake.sys, s3: storage.s3 }).catch(() => {});
      return fake.logs.flatMap((line) => /^Ruang "(\w+)":$/.exec(line)?.[1] ?? []);
    };
    assert.deepEqual(await night(), ["Utama", "Budi", "Sari"]);
    fs.rmSync(spacePaths(env.paths, sari).backupState);
    assert.deepEqual(await night("kasir"), ["Sari", "Utama", "Budi"]);
    // Budi was not finished, so it goes first. When a whole night is not enough for it, the others have the next one.
    assert.deepEqual(await night("kasir"), ["Budi"]);
    assert.deepEqual(await night("kasir"), ["Sari", "Utama", "Budi"]);

    // A space that cannot start is always the oldest, but it does not use up the turn.
    fs.writeFileSync(spacePaths(env.paths, budi).backupConfig, "{rusak");
    for (const id of ["main", budi, sari]) fs.rmSync(spacePaths(env.paths, id).backupState, { force: true });
    fs.writeFileSync(env.paths.backupState, JSON.stringify({ lastRun: { at: new Date(clock).toISOString(), ok: true }, apps: {} }));
    clock += 60_000;
    assert.deepEqual(await night("blog"), ["Budi", "Sari"]);
    assert.deepEqual(await night("blog"), ["Budi", "Utama", "Sari"]);
  });

  it("an app whose space cannot be determined fails the nightly backup instead of being skipped", async () => {
    const storage = buckets();
    await threeApps();
    connectBackup("main");
    breakSpace("kasir");
    const { code, logs } = await cli(storage, "backup-run");
    assert.equal(code, 1);
    assert.match(logs, /✗ kasir/);
    assert.deepEqual(appsIn(storage.of("bucket-main")), ["words"]);
    await assert.rejects(runBackup({ ...context(), s3: storage.s3 }, { app: "kasir" }), DeployError);
  });

  it("backup, list, header and restore of one app use the storage of its space, without help from the caller", async () => {
    const storage = buckets();
    const words = await dataApp("words", undefined, 4300);
    const kasir = await dataApp("kasir", budi, 4301);
    connectBackup("main");
    const { privateKey } = connectBackup(budi);
    const ctx = { ...context(), s3: storage.s3 };
    const key = /** @type {string} */ ((await runBackup(ctx, { app: "kasir" })).kasir?.key);
    assert.deepEqual([storage.of("bucket-main").size, storage.of(`bucket-${budi}`).size], [0, 1]);
    assert.ok((await backupHeader(ctx, "kasir", key)).length > 0);
    assert.match((await cli(storage, "backup-list", "kasir")).logs, /tar\.gz\.spb/);
    fs.writeFileSync(kasir, "berubah");
    await restoreAndStart({ ...ctx, stableMs: 0 }, "kasir", key, privateKey, { withEnv: false });
    assert.equal(fs.readFileSync(kasir, "utf8"), "data kasir");
    assert.equal(fs.readFileSync(words, "utf8"), "data words");
    fs.rmSync(spacePaths(env.paths, budi).backupConfig);
    await assert.rejects(runBackup(ctx, { app: "kasir" }), /belum diatur/);
    await assert.rejects(backupHeader(ctx, "kasir", key), /belum diatur/);
  });

  it("two spaces with the same bucket do not see or delete each other's backups, also for a name used by both in turn", async () => {
    const storage = buckets();
    await dataApp("words", undefined, 4300);
    connectBackup("main", "satu");
    connectBackup(budi, "satu");
    connectBackup(sari, "satu");
    const ctx = { ...context(), s3: storage.s3 };
    // Old enough that the retention of a second owner would drop it.
    const old = "2026-01-05T20-00-03Z.tar.gz.spb";
    storage.of("satu").set(`apps/words/${old}`, Buffer.alloc(200));
    storage.of("satu").set("apps/words/2026-01-06T20-00-03Z.tar.gz.spb", Buffer.alloc(200));
    await removeApp(context(), "words", { purge: true });
    const before = [...storage.of("satu").keys()];
    for (const space of [budi, sari]) {
      await dataApp("words", space, 4300);
      assert.equal(await main(["backup-list", "words"], ctx), 0);
      const own = inSpace(ctx, space);
      assert.deepEqual(await openStorage(own).listObjects("apps/words/"), []);
      const result = (await runBackup(ctx, { app: "words" })).words;
      assert.match(result?.key ?? "", /^apps\/words\//);
      assert.deepEqual((await openStorage(own).listObjects("apps/words/")).map((o) => o.key), [result?.key]);
      await removeApp(context(), "words", { purge: true });
      for (const key of before) assert.ok(storage.of("satu").has(key), key);
      before.push(...[...storage.of("satu").keys()].filter((key) => !before.includes(key)));
    }
    assert.equal(before.length, 4);
  });
});

// ---- GitHub ----------------------------------------------------------------------------------

const RETURN_URL = "https://panel.example.com/github/callback";

/** GitHub with one repository, and a ctx for it. */
function githubScene() {
  const fake = fakeSystem();
  const github = fakeGithub({ now: () => fake.sys.now(), installations: [fakeInstallation([fakeRepo(7, "contoh/words")])] });
  github.contents(7).push({ "package.json": "{}\n" });
  const ctx = { paths: env.paths, sys: fake.sys, fetch: github.fetch, detectIp: async () => IP, admin: true };
  const connect = async (/** @type {string} */ id) => {
    const { state } = await startGithub(inSpace(ctx, id), { owner: null, returnUrl: RETURN_URL });
    await finishGithub(inSpace(ctx, id), { code: github.newCode(), state });
  };
  return { github, ctx, connect, fake };
}

describe("GitHub per space", () => {
  it("github-finish accepts a state only in the space that started it", async () => {
    const { github, ctx } = githubScene();
    const ask = async (/** @type {string} */ space, /** @type {Record<string, unknown>} */ request) => /** @type {any} */ (await handleRequest({ spaces: [space], actor: "budi", ...request }, ctx));
    const { data } = await ask(budi, { op: "github-start", owner: null, returnUrl: RETURN_URL });
    await ask(sari, { op: "github-start", owner: null, returnUrl: RETURN_URL });
    for (const space of ["main", sari]) {
      const refused = await ask(space, { op: "github-finish", code: github.newCode(), state: data.state });
      assert.match(refused.error, /tidak dikenal/);
      assert.equal((await githubStatus(inSpace(ctx, space))).state, "none");
    }
    assert.equal((await ask(budi, { op: "github-finish", code: github.newCode(), state: data.state })).ok, true);
    assert.equal((await githubStatus(inSpace(ctx, budi))).state, "ok");
    assert.equal((await githubStatus(ctx)).state, "none");
  });

  it("one repository for two spaces: refused without naming the other app", async () => {
    const { ctx, connect } = githubScene();
    await connect("main");
    await connect(budi);
    createAppAccount(ctx, "words", { reservedPort: 4500 });
    writeAppOrigin(env.paths, "words", { repo: { id: 7, fullName: "contoh/words" } });
    const own = inSpace(ctx, budi);
    const nameless = (/** @type {Error} */ e) => e instanceof DeployError && /contoh\/words sudah dipakai/.test(e.message) && !e.message.includes('"words"');
    await assert.rejects(repoForNewApp(own, "kasir", { id: 7 }), nameless);
    await assert.rejects(registerApp(own, "kasir", { space: budi, origin: { repo: { id: 7, fullName: "contoh/words" } } }), nameless);
    assert.deepEqual((await listRepos(own)).map((repo) => repo.apps), [[]]);
    assert.deepEqual((await listRepos(ctx)).map((repo) => repo.apps), [["words"]]);
    createAppAccount(ctx, "kasir", { reservedPort: 4501, space: budi });
    const job = await startJob(ctx, { type: "github-setup", target: "kasir", space: budi, actor: "budi", args: { repo: 7, manifest: nodeManifest("kasir", { port: 4501 }) } });
    const done = await runJob(ctx, job.id);
    assert.ok(done.status === "failed" && nameless(new DeployError(done.error ?? "")), done.error ?? "");
    // Within the space and in the terminal it is named.
    await assert.rejects(repoForNewApp(ctx, "lain", { id: 7 }), /sudah dipakai aplikasi "words"/);
    await assert.rejects(linkRepo(ctx, "kasir", "contoh/words"), /sudah dipakai aplikasi "words"/);
  });

  it("setting up a repository uses the GitHub App of the app's space, without help from the caller", async () => {
    const { ctx, connect } = githubScene();
    createAppAccount(ctx, "kasir", { reservedPort: 4501, space: budi });
    /** @type {string[]} */
    const opened = [];
    const setup = () => setupRepo({ ctx, opened: (repo) => opened.push(repo.fullName) }, "kasir", { repo: 7, manifest: nodeManifest("kasir", { port: 4501 }) });
    await connect("main");
    await assert.rejects(setup(), /GitHub belum dihubungkan/);
    await connect(budi);
    fs.rmSync(env.paths.githubConfig);
    await setup();
    assert.deepEqual(opened, ["contoh/words"]);
    assert.equal(readAppOrigin(env.paths, "kasir").repo?.id, 7);
  });

  it("linking a repository and rotating a key use the GitHub App of the app's space", async () => {
    const { ctx, connect } = githubScene();
    await connect("main");
    createAppAccount(ctx, "kasir", { reservedPort: 4501, space: budi });
    await assert.rejects(linkRepo(ctx, "kasir", "contoh/words"), /GitHub belum dihubungkan/);
    writeAppOrigin(env.paths, "kasir", { repo: { id: 7, fullName: "contoh/words" } });
    await assert.rejects(rotateRepoKey(ctx, "kasir", () => {}), /GitHub belum dihubungkan/);
    await connect(budi);
    fs.rmSync(env.paths.githubConfig);
    await linkRepo(ctx, "kasir", "contoh/words");
    assert.equal(readAppOrigin(env.paths, "kasir").repo?.id, 7);
    assert.notEqual(await rotateRepoKey(ctx, "kasir", () => {}), null);
    // From the terminal, as the messages about GitHub suggest.
    assert.equal(await main(["register", "kasir", "--rotate-key"], ctx), 0);
  });
});

// ---- periksa ---------------------------------------------------------------------------------

describe("periksa", () => {
  /** Lines about spaces. @param {Record<string, unknown>} [extra] */
  const lines = async (extra = {}) =>
    (await runNamedChecks({ ...context(), fetch: /** @type {typeof fetch} */ (async () => new Response("{}", { status: 404 })), detectIp: async () => IP, ...extra }))
      .filter(({ name }) => name === "Ruang")
      .map(({ check }) => check);

  it("periksa shows one line per space that has a problem, and no line per healthy space", async () => {
    const cf = accounts();
    const storage = buckets();
    await threeApps();
    for (const id of ["main", budi, sari]) {
      connectBackup(id);
      connectDns(id);
    }
    assert.equal(await main(["backup-run"], { ...context(), s3: storage.s3 }), 0);
    // The clock of the backups, not of today.
    assert.deepEqual(await lines({ cloudflare: cf.cloudflare }), []);

    const statePath = spacePaths(env.paths, budi).backupState;
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    fs.writeFileSync(statePath, JSON.stringify({ ...state, lastRun: { ...state.lastRun, ok: false } }));
    fs.writeFileSync(spacePaths(env.paths, budi).dnsConfig, "{rusak");
    const found = await lines({ cloudflare: cf.cloudflare });
    assert.equal(found.length, 1);
    assert.equal(found[0]?.status, "fail");
    assert.match(found[0]?.label ?? "", /Budi.*[Bb]ackup.*DNS/);

    // Data that nobody backs up is worth a warning; a space without such an app is not.
    fs.rmSync(spacePaths(env.paths, sari).backupConfig);
    assert.deepEqual((await lines({ cloudflare: cf.cloudflare })).map(({ status }) => status).sort(), ["fail", "warn"]);
    await removeApp({ ...context(), cloudflare: cf.cloudflare }, "blog", { purge: true });
    assert.equal((await lines({ cloudflare: cf.cloudflare })).length, 1);
  });

  it("names an app whose space cannot be determined, and reports a broken list", async () => {
    await threeApps();
    breakSpace("words");
    const found = (await lines()).filter(({ label }) => label.includes("words"));
    assert.equal(found.length, 1);
    assert.equal(found[0]?.status, "fail");
    fs.writeFileSync(env.paths.spaces, "{rusak");
    const broken = await lines();
    assert.equal(broken.length, 1);
    assert.ok(broken[0]?.status === "fail" && broken[0].label.includes(env.paths.spaces));
  });

  it("names an app whose active deploy.json cannot be read, and a broken list of owners of DNS modes", async () => {
    await ship("words", undefined, {}, { dns: false });
    createAppAccount(context(), "belum", { space: budi });
    assert.deepEqual(await lines(), []);
    fs.writeFileSync(path.join(appPaths(env.paths, "words").current, "deploy.json"), "{rusak");
    fs.writeFileSync(env.paths.dnsModeSpaces, "{rusak");
    const found = await lines();
    assert.deepEqual(found.map(({ status }) => status), ["fail", "fail"]);
    assert.match(found.find(({ label }) => /words.*deploy\.json/.test(label))?.fix ?? "", /deploy ulang words.*izinkan domainnya/);
    assert.ok(found.some(({ label }) => label.includes(env.paths.dnsModeSpaces)));
  });

  it("a server with one space has no line about spaces", async () => {
    fs.rmSync(env.paths.spaces);
    await ship("words", undefined, {}, { dns: false });
    fs.writeFileSync(path.join(appPaths(env.paths, "words").current, "deploy.json"), "{rusak");
    assert.deepEqual(await lines(), []);
    // Left by a space that was removed; main cannot change a DNS mode until it is repaired.
    fs.writeFileSync(env.paths.dnsModeSpaces, "{rusak");
    assert.deepEqual((await lines()).map(({ status, label }) => [status, label.includes(env.paths.dnsModeSpaces)]), [["fail", true]]);
  });
});
