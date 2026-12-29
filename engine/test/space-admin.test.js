// @ts-check
// Moving an app to another space: what goes along, what stays with the old space, who may do it, and what is left when
// it stops halfway.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { handleRequest } from "../lib/agent.js";
import { registerApp } from "../lib/app-admin.js";
import { readBackupState, runBackup, writeBackupConfig } from "../lib/backup.js";
import { generateBackupKeys } from "../lib/backup-crypto.js";
import { readDatabases, updateDatabases } from "../lib/databases.js";
import { deploy } from "../lib/deploy.js";
import { modeSpaces, readDnsModes, setDnsMode } from "../lib/dns-modes.js";
import { writeDnsConfig } from "../lib/dns.js";
import { runJob } from "../lib/jobs.js";
import { appPaths, createAppAccount, isRegistered, readAppOrigin, readSetupRecord, readState, writeAppOrigin, writeSharedDomain, writeSetupRecord } from "../lib/registry.js";
import { DEFAULT_RETENTION } from "../lib/retention.js";
import { moveApp, planMove } from "../lib/space-admin.js";
import { allowDomain } from "../lib/space-domains.js";
import { createSpace, inSpace, ownerOf, spacePaths, updateSpace } from "../lib/spaces.js";
import { APP_PEM, fakeGithub, fakeInstallation, fakeRepo } from "./fixtures/github.js";
import { createTestEnv, fakeCloudflare, fakeSystem, holdLock, makeArchive, NODE_FILES, nodeManifest, withStreams } from "./helpers.js";

const IP = "203.0.113.10";
const NOT_FOUND = { ok: false, code: "not-found", error: "aplikasi tidak ditemukan" };
/** After the write: the reason is in the journal only. */
const HALFWAY = "aplikasi sudah pindah, tetapi penyelesaiannya gagal; jalankan pemindahan sekali lagi";
const BUSY = "Server sedang mengerjakan hal lain; coba lagi nanti";

/** @type {ReturnType<typeof createTestEnv>} */
let env;
let budi = "";
let sari = "";
beforeEach(async () => {
  env = createTestEnv();
  budi = (await createSpace(context(), { name: "Budi", limits: null })).id;
  sari = (await createSpace(context(), { name: "Sari", limits: null })).id;
});
afterEach(() => {
  mock.restoreAll();
  env.cleanup();
});

const context = () => ({ paths: env.paths, sys: fakeSystem().sys });
const offline = /** @type {typeof fetch} */ (async () => {
  throw new Error("no network");
});
/** @param {string} name @returns {any} */
const registration = (name) => JSON.parse(fs.readFileSync(appPaths(env.paths, name).registration, "utf8"));
/** @param {string} name */
const sliceConf = (name) => fs.readFileSync(path.join(appPaths(env.paths, name).dropInDir, "20-space.conf"), "utf8");

let shipped = 10;
/** @param {string} name @param {string | undefined} space @param {Record<string, unknown>} over @param {Record<string, unknown>} [extra] */
async function ship(name, space, over, extra = { dns: false }) {
  if (!isRegistered(env.paths, name)) createAppAccount(context(), name, { space });
  const archive = makeArchive(env.root, nodeManifest(name, over), NODE_FILES);
  const fake = fakeSystem();
  shipped += 1;
  await deploy({ paths: env.paths, sys: fake.sys, name, sha: `abcdef${shipped}`, archive, stableMs: 0, ...extra });
  return fake;
}

/** One Cloudflare account per space, each with its own zones. */
function accounts() {
  /** @type {Record<string, ReturnType<typeof fakeCloudflare>>} */
  const byToken = {};
  for (const [id, zone] of [["main", "example.com"], [budi, "example.org"], [sari, "example.net"]]) {
    byToken[`token-${id}`] = fakeCloudflare({ zones: [{ id: `z-${id}`, name: /** @type {string} */ (zone), status: "active" }] });
  }
  /** @type {string[]} */
  const used = [];
  const of = (/** @type {string} */ id) => /** @type {ReturnType<typeof fakeCloudflare>} */ (byToken[`token-${id}`]);
  return {
    used,
    of,
    cloudflare: (/** @type {string} */ token) => {
      used.push(token);
      return /** @type {ReturnType<typeof fakeCloudflare>} */ (byToken[token]).factory(token);
    },
  };
}
/** @param {string} id */
const connectDns = (id) => writeDnsConfig(spacePaths(env.paths, id), { apiToken: `token-${id}`, originIp: IP });

/** Storage in memory, by bucket. */
function buckets() {
  /** @type {Map<string, Map<string, Buffer<ArrayBuffer>>>} */
  const all = new Map();
  const of = (/** @type {string} */ name) => all.get(name) ?? /** @type {Map<string, Buffer<ArrayBuffer>>} */ (all.set(name, new Map()).get(name));
  const s3 = (/** @type {{ bucket: string }} */ { bucket }) => {
    const objects = of(bucket);
    return /** @type {any} */ (withStreams({
      putObject: async (/** @type {string} */ key, /** @type {Buffer} */ body) => void objects.set(key, Buffer.from(body)),
      getObject: async (/** @type {string} */ key) => objects.get(key),
      deleteObject: async (/** @type {string} */ key) => void objects.delete(key),
      listObjects: async (/** @type {string} */ prefix) => [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, body]) => ({ key, size: body.length, lastModified: "" })),
    }));
  };
  return { of, s3 };
}
/** @param {string} id */
function connectBackup(id) {
  writeBackupConfig(spacePaths(env.paths, id), {
    endpoint: "https://s3.example.com", bucket: `bucket-${id}`, accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: "rahasiaR2rahasiaR2xx", region: "auto",
    publicKey: generateBackupKeys().publicKey, includeEnv: true, retention: DEFAULT_RETENTION,
  });
}

/** A GitHub App for this space. @param {string} id */
function connectGithub(id) {
  const { githubConfig } = spacePaths(env.paths, id);
  const app = { id: 4242, slug: "shiplite-uji-ab12", name: "Shiplite uji ab12", owner: "contoh", ownerId: 9001, organization: false, url: "https://github.com/apps/shiplite-uji-ab12", privateKey: APP_PEM };
  fs.mkdirSync(path.dirname(githubConfig), { recursive: true });
  fs.writeFileSync(githubConfig, JSON.stringify(app), { mode: 0o600 });
}
/** @param {Parameters<typeof fakeInstallation>[0]} repos */
const githubWith = (repos) => fakeGithub({ now: () => new Date("2026-11-24T10:00:00.000Z"), installations: [fakeInstallation(repos)] });

/** @typedef {{ cloudflare?: any, s3?: any, sys?: any, fetch?: typeof fetch, options?: Parameters<typeof fakeSystem>[0] }} Extra */
/** @param {Record<string, unknown>} request @param {Extra} [extra] */
async function call(request, { options, ...extra } = {}) {
  const fake = fakeSystem(options);
  const ctx = { paths: env.paths, sys: fake.sys, admin: true, stableMs: 0, healthTimeoutMs: 5_000, fetch: offline, ...extra };
  return { response: /** @type {{ ok: boolean, data?: any, error?: string }} */ (await handleRequest(request, ctx)), fake };
}
/** @param {string} name @param {string} to @param {unknown} [spaces] */
const startRequest = (name, to, spaces = [budi, sari]) => ({ op: "job-start", type: "app-move", name, args: { to }, spaces, actor: "budi" });

/** Runs a recorded job as bin/shiplite-job does. @param {string} id @param {Extra} [extra] */
async function run(id, { options, ...extra } = {}) {
  const fake = fakeSystem(options);
  const job = await runJob({ paths: env.paths, sys: fake.sys, stableMs: 0, healthTimeoutMs: 5_000, fetch: offline, ...extra }, id);
  return { job, fake, log: fs.readFileSync(path.join(env.paths.jobs, id, "log.0"), "utf8") };
}
/** Starts and runs a move that must succeed. @param {string} name @param {string} to @param {Extra} [extra] */
async function move(name, to, extra) {
  const { response } = await call(startRequest(name, to), extra);
  assert.equal(response.error, undefined);
  const done = await run(response.data.id, extra);
  assert.equal(done.job.error, null);
  // For the members of both spaces.
  assert.doesNotMatch(done.log, /shiplite-test-|\/srv\/|\/etc\/|\/var\/|token-|PRIVATE KEY|rahasia/);
  return done;
}
/** @param {string} name @param {string} to @param {Extra} [extra] */
const plan = (name, to, extra = {}) => planMove({ ...context(), fetch: offline, ...extra }, name, to);

describe("moving an app", () => {
  it("data, variables, history and the deployment key stay; the next deployment works", async () => {
    await registerApp(context(), "toko", { space: budi });
    await ship("toko", budi, { domains: ["toko.example.com"], port: 4301 });
    await ship("toko", budi, { domains: ["toko.example.com"], port: 4301 });
    const app = appPaths(env.paths, "toko");
    fs.writeFileSync(app.env, "RAHASIA=nilai\n", { mode: 0o600 });
    fs.mkdirSync(path.join(app.shared, "data"), { recursive: true });
    fs.writeFileSync(path.join(app.shared, "data", "isi.sqlite"), "isi");
    const kept = () => [app.env, app.state, path.join(app.shared, "data", "isi.sqlite"), env.paths.deployAuthorizedKeys].map((file) => fs.readFileSync(file, "utf8"));
    const before = kept();
    const created = registration("toko").created_at;
    assert.match(sliceConf("toko"), new RegExp(`shiplite-${budi}\\.slice`));

    /** Owner and slice at each restart of the app. @type {string[]} */
    const restarts = [];
    const options = {
      runHook: (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
        if (cmd === "systemctl" && args[0] === "restart") restarts.push(`${args[1]} ${registration("toko").space} ${/shiplite-\w+/.exec(sliceConf("toko"))?.[0]}`);
        return undefined;
      },
    };
    const { log } = await move("toko", sari, { options });
    assert.deepEqual(restarts, [`app@toko.service ${sari} shiplite-${sari}`], "once, into the new slice");
    assert.deepEqual(kept(), before);
    assert.deepEqual([registration("toko").space, registration("toko").created_at], [sari, created]);
    assert.deepEqual(Object.keys(registration("toko")).filter((key) => key.startsWith("moving")), []);
    assert.match(log, /Data, variabel, riwayat, basis data, dan log/);
    assert.match(log, /Kunci deploy tetap berlaku.*repositori lama atau kunci itu.*membaca datanya.*ganti kunci/);
    assert.doesNotMatch(log, /nilai/);

    await ship("toko", undefined, { domains: ["toko.example.com"], port: 4301 });
    assert.equal(ownerOf(env.paths, "toko"), sari);
    assert.equal(readState(app, "toko").history.length, 3);
    assert.match(sliceConf("toko"), new RegExp(`shiplite-${sari}\\.slice`));
  });

  it("agent-access is taken away before the app has its new space; the plan says so, and the manager can give it again", async () => {
    await ship("toko", budi, { domains: [], port: 4301 });
    await ship("kedua", budi, { domains: [], port: 4302 });
    let members = ["app-panel", "app-toko"];
    /** @type {string[]} */
    const taken = [];
    let status = 0;
    const options = {
      runHook: (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
        if (cmd === "getent" && args[0] === "group") return { status: 0, stdout: `platform-agent:x:995:${members.join(",")}\n`, stderr: "" };
        if (cmd !== "gpasswd") return undefined;
        taken.push(`${args.join(" ")} in ${registration("toko").space}`);
        if (status === 0) members = members.filter((user) => user !== args[1]);
        return { status, stdout: "", stderr: "gpasswd: /etc/group: cannot lock" };
      },
    };
    const { sys } = fakeSystem(options);
    const about = (/** @type {string[]} */ notes) => notes.filter((note) => note.includes("agent-access"));
    assert.equal(about((await plan("toko", sari, { sys })).notes).length, 1);
    assert.match(about((await plan("toko", sari, { sys })).notes)[0] ?? "", /dicabut.*sudo shiplite agent-access toko/);
    assert.deepEqual(about((await plan("kedua", sari, { sys })).notes), []);
    assert.deepEqual(taken, [], "a plan changes nothing");

    // It cannot be taken away: the app stays where it is.
    status = 1;
    await assert.rejects(moveApp({ ...context(), sys, stableMs: 0, fetch: offline }, "toko", sari), /agent-access.*tidak dapat dicabut/);
    assert.equal(ownerOf(env.paths, "toko"), budi);
    status = 0;
    taken.length = 0;
    const { log } = await move("toko", sari, { options });
    assert.deepEqual(taken, [`-d app-toko platform-agent in ${budi}`]);
    assert.deepEqual([ownerOf(env.paths, "toko"), members], [sari, ["app-panel"]]);
    assert.match(log, /agent-access/);
    await move("kedua", sari, { options });
    assert.equal(taken.length, 1, "an app without it is left alone");
  });

  it("the move is refused when nobody can say whether the app has agent-access", async () => {
    await ship("toko", budi, { domains: [], port: 4301 });
    const { sys } = fakeSystem({ runHook: (cmd) => (cmd === "getent" ? { status: 3, stdout: "", stderr: "" } : undefined) });
    await assert.rejects(moveApp({ ...context(), sys, stableMs: 0, fetch: offline }, "toko", sari), /agent-access.*tidak dapat diperiksa/);
    assert.equal(ownerOf(env.paths, "toko"), budi);
  });

  it("an app leaves a repository that others in its old space use; what it did there is still known as ours", async () => {
    const repo = { id: 7, fullName: "contoh/shop", separate: true };
    for (const [i, name] of ["shop-web", "shop-api"].entries()) {
      await ship(name, budi, { port: 4301 + i, domains: [`${name}.example.org`] });
      writeAppOrigin(env.paths, name, { repo });
      writeSetupRecord(env.paths, name, { repo: 7, commits: [name], secretsAt: null, stored: ["DEPLOY_HOST", `DEPLOY_SSH_KEY_${i}`], mayReplace: false });
    }
    connectGithub(sari);
    const { fetch } = githubWith([fakeRepo(7, "contoh/shop")]);
    const { repo: state, repoShared, notes } = await plan("shop-web", sari, { fetch });
    assert.deepEqual([state, repoShared], ["unlinked", true]);
    assert.ok(notes.some((note) => /dipakai aplikasi lain di ruang asal/.test(note)));
    await move("shop-web", sari, { fetch });
    assert.equal(readAppOrigin(env.paths, "shop-web").repo, null);
    const left = readSetupRecord(env.paths, "shop-api", 7);
    assert.deepEqual([left.commits, left.stored], [["shop-api", "shop-web"], ["DEPLOY_HOST", "DEPLOY_SSH_KEY_1"]]);
    assert.equal((await plan("shop-api", sari, { fetch })).repo, "kept", "it is the only one now");
  });

  it("the repository link is kept only when the target's GitHub App can open it; its secrets are not touched", async () => {
    const repo = { id: 7, fullName: "contoh/toko" };
    const setup = { repo: 7, commits: ["abc"], secretsAt: "2026-11-24T09:00:00Z", stored: ["DEPLOY_KEY"], mayReplace: false };
    await ship("toko", budi, { port: 4301 });
    const link = () => {
      writeAppOrigin(env.paths, "toko", { language: "node", repo });
      writeSetupRecord(env.paths, "toko", setup);
    };
    assert.equal((await plan("toko", sari)).repo, "none", "never had a repository");
    link();
    connectGithub(sari);
    const open = githubWith([fakeRepo(7, "contoh/toko")]);
    assert.equal((await plan("toko", sari, { fetch: open.fetch })).repo, "kept");
    const { log } = await move("toko", sari, { fetch: open.fetch });
    assert.deepEqual(readAppOrigin(env.paths, "toko").repo, repo);
    assert.doesNotMatch(log, /GitHub App ruang tujuan/);
    // Only tokens were asked for, for this repository and without write access.
    for (const { method, path: asked, body } of open.requests) {
      if (method === "GET") continue;
      assert.match(asked, /access_tokens$/);
      assert.deepEqual(body, { repository_ids: [7], permissions: { metadata: "read" } });
    }

    // Main is not connected, budi's App may not open it, and a suspended App opens nothing.
    connectGithub(budi);
    const closed = githubWith([fakeRepo(8, "contoh/lain")]);
    const suspended = fakeGithub({ now: () => new Date("2026-11-24T10:00:00.000Z"), installations: [fakeInstallation([fakeRepo(7, "contoh/toko")], { suspended_at: "2026-11-24T09:00:00Z" })] });
    const loose = await plan("toko", "main");
    assert.deepEqual([loose.repo, loose.repoShared], ["unlinked", false]);
    assert.equal((await plan("toko", budi, { fetch: suspended.fetch })).repo, "unlinked");
    // Nor is a broken file an answer.
    const { githubConfig } = spacePaths(env.paths, budi);
    const config = fs.readFileSync(githubConfig, "utf8");
    fs.writeFileSync(githubConfig, "{rusak");
    await assert.rejects(plan("toko", budi, { fetch: open.fetch }), (/** @type {Error} */ e) => /sambungan GitHub ruang tujuan/.test(e.message) && !e.message.includes(env.root));
    fs.writeFileSync(githubConfig, config);
    // Not an answer: the link is not given up because of a network problem.
    await assert.rejects(plan("toko", budi), /GitHub.*coba lagi/s);
    const failed = await call(startRequest("toko", budi));
    assert.equal((await run(failed.response.data.id)).job.status, "failed");
    assert.deepEqual([ownerOf(env.paths, "toko"), readAppOrigin(env.paths, "toko").repo], [sari, repo]);

    const moved = await move("toko", budi, { fetch: closed.fetch });
    assert.deepEqual([ownerOf(env.paths, "toko"), readAppOrigin(env.paths, "toko")], [budi, { language: "node", framework: null, repo: null }]);
    assert.match(moved.log, /repositori GitHub dilepas.*secret.*tidak diubah.*menghubungkannya lagi.*pengelola server.*sudo shiplite github-link toko <pemilik\/repo>/s);
    assert.doesNotMatch(moved.log, /contoh\/toko/);
    assert.deepEqual(closed.requests.filter(({ path: asked }) => asked.includes("secrets")), []);
    // Kept, so that the new owner can connect the same repository although it has secrets.
    assert.deepEqual(readSetupRecord(env.paths, "toko", 7), setup);
  });

  it("domains become manual when the target's Cloudflare does not have the zone; no record is deleted", async () => {
    const cf = accounts();
    for (const id of [budi, sari]) connectDns(id);
    const domains = ["toko.example.org", "toko.example.net", "lama.example.org"];
    await setDnsMode(inSpace(context(), budi), "lama.example.org", "manual");
    await setDnsMode(inSpace(context(), budi), "toko.example.net", "manual");
    await ship("toko", budi, { domains, port: 4301 }, { cloudflare: cf.cloudflare });
    fs.rmSync(env.paths.dnsModes);
    await setDnsMode(inSpace(context(), budi), "lama.example.org", "manual");
    const records = structuredClone(cf.of(budi).records);
    assert.ok(records.some(({ name }) => name === "toko.example.org"));

    const result = await plan("toko", sari, { cloudflare: cf.cloudflare });
    assert.deepEqual(result.domains, [
      { domain: "toko.example.org", mode: "manual" },
      { domain: "toko.example.net", mode: "kept" },
      { domain: "lama.example.org", mode: "kept" },
    ]);
    assert.deepEqual(readDnsModes(env.paths), { "lama.example.org": "manual" }, "a plan changes nothing");
    cf.used.length = 0;
    const { log } = await move("toko", sari, { cloudflare: cf.cloudflare });
    assert.deepEqual([...new Set(cf.used)], [`token-${sari}`]);
    assert.deepEqual(cf.of(budi).records, records);
    assert.deepEqual(readDnsModes(env.paths), { "lama.example.org": "manual", "toko.example.org": "manual" });
    // Also when no app serves them any more: none of them falls to main.
    fs.rmSync(appPaths(env.paths, "toko").current);
    const owner = modeSpaces({ paths: env.paths });
    assert.deepEqual(domains.map(owner), [sari, sari, sari]);
    assert.match(log, /toko\.example\.org[^\n]*tetap ada di akun Cloudflare ruang asal/);
    assert.doesNotMatch(log, /(?:lama\.example\.org|toko\.example\.net)[^\n]*tetap ada/);
  });

  it("without Cloudflare in the target every domain becomes manual; an answer that is missing refuses the move", async () => {
    const cf = accounts();
    connectDns("main");
    await ship("words", undefined, {}, { cloudflare: cf.cloudflare });
    assert.deepEqual((await plan("words", budi)).domains, [{ domain: "words.example.com", mode: "manual" }]);
    connectDns(budi);
    const down = fakeCloudflare({ down: true, downMessage: "token-xyz ETIMEDOUT" });
    await assert.rejects(plan("words", budi, { cloudflare: down.factory }), (/** @type {Error} */ e) => /Cloudflare.*coba lagi/s.test(e.message) && !e.message.includes("token-xyz"));
    // A token without the permission sees no zones; that says nothing about the domains.
    await assert.rejects(plan("words", budi, { cloudflare: fakeCloudflare({ zones: [] }).factory }), /periksa izin token/);
    fs.writeFileSync(spacePaths(env.paths, budi).dnsConfig, "{rusak");
    await assert.rejects(plan("words", budi), (/** @type {Error} */ e) => /Cloudflare/.test(e.message) && !e.message.includes(env.root));
    assert.equal(ownerOf(env.paths, "words"), "main");
  });

  it("the next backup uses the target's storage and key; the old backups stay listed nowhere and are mentioned in the log", async () => {
    const storage = buckets();
    await ship("toko", budi, { port: 4301, backup: ["data/isi.txt"] });
    fs.writeFileSync(path.join(appPaths(env.paths, "toko").shared, "data", "isi.txt"), "isi");
    for (const id of [budi, sari]) connectBackup(id);
    assert.equal((await plan("toko", sari)).backups, "none");
    await runBackup({ ...context(), s3: storage.s3 }, { app: "toko" });
    const old = [...storage.of(`bucket-${budi}`).keys()];
    assert.equal(old.length, 1);
    assert.equal((await plan("toko", sari)).backups, "kept-at-old");

    const { log } = await move("toko", sari, { s3: storage.s3 });
    assert.match(log, /Cadangan lama tetap[^\n]*ruang asal/);
    const list = async (/** @type {string[]} */ spaces) => (await call({ op: "backup-list", name: "toko", spaces }, { s3: storage.s3 })).response;
    assert.deepEqual((await list([sari])).data, []);
    assert.deepEqual(await list([budi]), NOT_FOUND);
    await runBackup({ ...context(), s3: storage.s3 }, { app: "toko" });
    assert.deepEqual([...storage.of(`bucket-${budi}`).keys()], old);
    assert.deepEqual([...storage.of(`bucket-${sari}`).keys()].map((key) => key.startsWith(`spaces/${sari}/apps/toko/`)), [true]);
    assert.equal(readBackupState(spacePaths(env.paths, sari)).apps.toko?.ok, true);
  });

  it("refused: full target, frozen target, a domain clash in the target, only one of the two spaces", async () => {
    await ship("toko", budi, { domains: ["toko.example.com"], port: 4301 });
    const before = fs.readFileSync(appPaths(env.paths, "toko").registration, "utf8");
    /** @param {RegExp} text @param {Extra} [extra] @param {unknown} [spaces] */
    const refused = async (text, extra, spaces) => {
      const { response } = await call(startRequest("toko", sari, spaces), extra);
      const done = response.ok ? await run(response.data.id, extra) : null;
      const error = done === null ? response.error : done.job.error;
      assert.match(String(error), text);
      assert.doesNotMatch(String(error), /blog|Budi/);
      assert.deepEqual(done?.fake.calls.filter((line) => line.startsWith("systemctl restart")) ?? [], []);
      assert.equal(fs.readFileSync(appPaths(env.paths, "toko").registration, "utf8"), before);
    };
    /** 60 MB in the target, and 50 MB for the app. */
    const options = {
      runHook: (/** @type {string} */ _cmd, /** @type {string[]} */ args) => (args.includes("du") ? { status: 0, stdout: `${(args.some((arg) => arg.endsWith("/toko")) ? 50 : 60) * 1024}\ttotal\n`, stderr: "" } : undefined),
    };
    await ship("blog", sari, { domains: ["blog.example.net"], port: 4302 });
    await updateSpace(context(), sari, { limits: { memoryMb: 200, diskMb: 109 } });
    await refused(/jatah disk/, { options });
    // The plan does not measure the whole space while a page waits; the job did.
    const looking = fakeSystem(options);
    assert.equal((await planMove({ paths: env.paths, sys: looking.sys, fetch: offline }, "toko", sari)).diskOk, false);
    assert.deepEqual(looking.calls.filter((line) => /\bdu\b/.test(line) && line.includes("/blog")), []);
    await updateSpace(context(), sari, { limits: { memoryMb: 200, diskMb: 110 } });
    assert.equal((await planMove({ paths: env.paths, sys: fakeSystem(options).sys, fetch: offline }, "toko", sari)).diskOk, true);
    // A size that cannot be measured is not a small one.
    await refused(/tidak dapat diukur/, { options: { runHook: (_cmd, args) => (args.includes("du") ? { status: 1, stdout: "", stderr: `du: ${env.root}` } : undefined) } });
    await updateSpace(context(), sari, { limits: null });

    await updateSpace(context(), sari, { frozen: true });
    await assert.rejects(plan("toko", sari), /dibekukan/);
    await refused(/dibekukan/);
    await updateSpace(context(), sari, { frozen: false });

    for (const spaces of [[budi], [sari], ["main", "panel", budi], []]) {
      assert.deepEqual((await call(startRequest("toko", sari, spaces))).response, NOT_FOUND, JSON.stringify(spaces));
    }
    assert.match(String((await call(startRequest("toko", sari, "*"))).response.error), /dibekukan/, "a manager may only empty a frozen space");

    // An app that stays in the old space, with a domain above that of the app.
    await ship("induk", budi, { domains: ["example.com"], port: 4303 });
    await assert.rejects(plan("toko", sari), /domain toko\.example\.com tidak dapat dipakai/);
    await refused(/domain toko\.example\.com tidak dapat dipakai/);
    // Nor when it is unknown what the others serve.
    await ship("induk", budi, { domains: ["induk.example.com"], port: 4303 });
    await plan("toko", sari);
    fs.writeFileSync(path.join(appPaths(env.paths, "induk").current, "deploy.json"), "{rusak");
    await refused(/tidak dapat diperiksa seluruhnya/);
    fs.writeFileSync(path.join(appPaths(env.paths, "toko").current, "deploy.json"), "{rusak");
    await refused(/deploy\.json/);
  });

  it("an app that is linked to a database takes it along; the job log names it, and nothing of its connection", async () => {
    await ship("toko", budi, { domains: ["toko.example.com"], port: 4301 });
    /** @type {import("../lib/databases.js").Connection} */
    const connection = { engine: "postgres", host: "db.example.test", port: 5432, database: "arsip", user: "arsip", password: "sandi-db", tls: "verify", ca: null, options: "" };
    const record = { id: "dtoko0001", name: "arsip", origin: /** @type {const} */ ("connected"), connection, backup: false, connectionLimit: null, createdAt: "2026-12-24T00:00:00.000Z", links: [{ app: "toko", variables: [{ name: "DB_HOST", part: /** @type {const} */ ("host") }] }], previous: [], pending: null };
    const own = inSpace(context(), budi);
    await updateDatabases(own, () => [record]);
    const answer = (await call({ op: "space-move-plan", name: "toko", to: sari, spaces: [budi, sari] })).response;
    assert.deepEqual(answer.data.databases, [{ id: "dtoko0001", name: "arsip", engine: "postgres", bytes: null }]);
    const { log } = await move("toko", sari);
    assert.match(log, /Database yang ikut pindah: arsip\./);
    assert.doesNotMatch(log + JSON.stringify(answer), /sandi-db|db\.example\.test/);
    assert.deepEqual([ownerOf(env.paths, "toko"), readDatabases(own.paths), readDatabases(spacePaths(env.paths, sari))], [sari, [], [record]]);
  });

  it("the target is checked again right before the write", async () => {
    await ship("toko", budi, { port: 4301 });
    await updateSpace(context(), sari, { limits: { memoryMb: 200, diskMb: 500 } });
    const freeze = (/** @type {string} */ id, /** @type {boolean} */ frozen) => {
      const file = JSON.parse(fs.readFileSync(env.paths.spaces, "utf8"));
      for (const space of file.spaces) if (space.id === id) space.frozen = frozen;
      fs.writeFileSync(env.paths.spaces, JSON.stringify(file));
    };
    /** Changes a space while the size is measured. @param {string} id @param {boolean} frozen @returns {Extra} */
    const during = (id, frozen) => ({ options: { runHook: (_cmd, args) => (args.includes("du") ? (freeze(id, frozen), undefined) : undefined) } });
    const first = await call(startRequest("toko", sari));
    assert.match(String((await run(first.response.data.id, during(sari, true))).job.error), /dibekukan/);
    freeze(sari, false);
    // Started by a manager because the source was frozen, which it is no longer.
    freeze(budi, true);
    const second = await call(startRequest("toko", sari, "*"));
    assert.equal(second.response.error, undefined);
    assert.match(String((await run(second.response.data.id, during(budi, false))).job.error), /dibekukan/);
    assert.equal(ownerOf(env.paths, "toko"), budi);
    // In another space than the one it was allowed for.
    const third = await call(startRequest("toko", sari));
    fs.writeFileSync(appPaths(env.paths, "toko").registration, JSON.stringify({ ...registration("toko"), space: "main" }));
    assert.equal((await run(third.response.data.id)).job.error, 'aplikasi "toko" belum terdaftar');
    assert.equal(ownerOf(env.paths, "toko"), "main");
  });

  it("interrupted at every step, then run again: exactly one owner, and the app runs", async () => {
    const cf = accounts();
    connectDns(budi);
    connectDns(sari);
    await ship("toko", budi, { domains: ["toko.example.org"], port: 4301 }, { cloudflare: cf.cloudflare });
    await updateSpace(context(), sari, { limits: { memoryMb: 200, diskMb: 500 } });
    const files = [appPaths(env.paths, "toko").registration, path.join(appPaths(env.paths, "toko").dropInDir, "20-space.conf")];
    const start = files.map((file) => fs.readFileSync(file, "utf8"));
    const { renameSync } = fs;

    /** Moves; before step `stopAt` the process dies: from there on nothing is written or run. @param {number} stopAt */
    const attempt = async (stopAt) => {
      let steps = 0;
      const step = () => {
        steps += 1;
        if (steps >= stopAt) throw new Error("killed");
      };
      mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => (step(), renameSync(from, to)));
      const fake = fakeSystem({ runHook: () => void step() });
      const ctx = { paths: env.paths, sys: fake.sys, stableMs: 0, healthTimeoutMs: 5_000, fetch: offline, cloudflare: cf.cloudflare };
      const error = await moveApp(ctx, "toko", sari).then(() => null, (/** @type {Error} */ e) => e);
      mock.restoreAll();
      return { error, steps, calls: fake.calls };
    };

    /** @type {Set<string | null>} */
    const owners = new Set();
    let stopAt = 1;
    for (; ; stopAt += 1) {
      files.forEach((file, i) => fs.writeFileSync(file, /** @type {string} */ (start[i])));
      for (const file of [env.paths.dnsModes, env.paths.dnsModeSpaces]) fs.rmSync(file, { force: true });
      const { error, steps } = await attempt(stopAt);
      const owner = ownerOf(env.paths, "toko");
      owners.add(owner);
      assert.ok(owner === budi || owner === sari, `step ${stopAt}: ${owner}`);
      if (error === null && steps < stopAt) break; // ran to the end
      // What a manager sees in the meantime: the app is in one space.
      const listed = (await call({ op: "space-list", spaces: "*" })).response.data.filter((/** @type {any} */ space) => space.apps.some((/** @type {any} */ app) => app.name === "toko"));
      assert.deepEqual(listed.map((/** @type {any} */ space) => space.id), [owner]);
      if (error === null) continue; // stopped in the measurement at the end: nothing is left to do
      const again = await attempt(Number.POSITIVE_INFINITY);
      assert.equal(again.error, null, `step ${stopAt}`);
      assert.equal(again.calls.filter((line) => line === "systemctl restart app@toko.service").length, 1, `step ${stopAt}`);
      assert.deepEqual([registration("toko").space, registration("toko").moving_from], [sari, undefined], `step ${stopAt}`);
      assert.match(sliceConf("toko"), new RegExp(`shiplite-${sari}\\.slice`), `step ${stopAt}`);
      assert.deepEqual(readDnsModes(env.paths), { "toko.example.org": "manual" }, `step ${stopAt}`);
      assert.deepEqual(JSON.parse(fs.readFileSync(env.paths.dnsModeSpaces, "utf8")), { "toko.example.org": sari }, `step ${stopAt}`);
    }
    assert.ok(stopAt > 8, `only ${stopAt} steps`);
    assert.deepEqual([...owners].sort(), [budi, sari].sort());
    // Finished: there is nothing to run again.
    await assert.rejects(moveApp({ ...context(), stableMs: 0, fetch: offline }, "toko", sari), /sudah berada/);
  });

  it("an app that does not become healthy stays in the target, and says so; the same request finishes the move", async () => {
    await ship("toko", budi, { port: 4301 });
    const { response } = await call(startRequest("toko", sari));
    const ill = { options: { health: () => 500 } };
    const { job, fake } = await run(response.data.id, ill);
    assert.equal(job.status, "failed");
    assert.equal(job.error, HALFWAY);
    assert.match(fake.logs.join("\n"), /\[job\] \S+ app-move toko: .*menjawab HTTP 500/);
    assert.equal(ownerOf(env.paths, "toko"), sari);
    for (const id of [budi, sari]) assert.ok(fs.existsSync(path.join(env.paths.spacesState, id, "disk.json")), "both measured");
    // By the same people: the source still counts.
    assert.deepEqual((await call(startRequest("toko", sari, [sari]))).response, NOT_FOUND);
    // Every list says that something is left, and none of them from where.
    const pending = async () => {
      const answers = [
        (await call({ op: "list", spaces: [sari] })).response.data[0],
        (await call({ op: "status", name: "toko", spaces: [sari] })).response.data,
        (await call({ op: "space-list", spaces: "*" })).response.data.find((/** @type {any} */ space) => space.id === sari).apps[0],
      ];
      assert.ok(!JSON.stringify(answers).includes(budi));
      return answers.map(({ name, movePending }) => [name, movePending]);
    };
    assert.deepEqual(await pending(), Array(3).fill(["toko", true]));
    await move("toko", sari);
    assert.deepEqual(await pending(), Array(3).fill(["toko", false]));
    assert.equal(registration("toko").moving_from, undefined);
  });

  it("a step that fails after the write says that the app has moved; the same request finishes the move", async () => {
    await ship("toko", budi, { port: 4301 });
    const { response } = await call(startRequest("toko", sari));
    const reload = { status: 1, stdout: "", stderr: "Transport endpoint is not connected" };
    const halfway = await run(response.data.id, { options: { runHook: (_cmd, args) => (args[0] === "daemon-reload" ? reload : undefined) } });
    assert.equal(halfway.job.error, HALFWAY);
    assert.doesNotMatch(halfway.log, /Transport endpoint/);
    assert.match(halfway.fake.logs.join("\n"), /\[job\] \S+ app-move toko: .*Transport endpoint/);
    assert.equal(ownerOf(env.paths, "toko"), sari);
    const { fake } = await move("toko", sari);
    assert.equal(fake.calls.filter((line) => line === "systemctl restart app@toko.service").length, 1);
  });

  it("an error with a path on the server stays out of the job log, before the write and after it", async () => {
    await ship("toko", budi, { port: 4301 });
    const { renameSync } = fs;
    /** The disk is full when this file is written. @param {string} part */
    const fullAt = async (part) => {
      const { response } = await call(startRequest("toko", sari));
      mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
        if (to.includes(part)) throw Object.assign(new Error(`ENOSPC: no space left on device, rename '${from}'`), { code: "ENOSPC" });
        renameSync(from, to);
      });
      const done = await run(response.data.id);
      mock.restoreAll();
      assert.doesNotMatch(done.log + done.job.error, /ENOSPC|shiplite-test-/);
      assert.match(done.fake.logs.join("\n"), /app-move toko: ENOSPC/);
      return done.job.error;
    };
    assert.match(String(await fullAt("toko/app.json")), /^aplikasi tidak dapat dipindahkan/);
    assert.equal(ownerOf(env.paths, "toko"), budi);
    assert.equal(await fullAt("dns-mode-spaces"), HALFWAY);
    assert.equal(ownerOf(env.paths, "toko"), sari);
    await move("toko", sari);

    // The app is of nobody by the time the job runs.
    const { response } = await call(startRequest("toko", budi));
    fs.writeFileSync(appPaths(env.paths, "toko").registration, '{"space":"szzzzz"}');
    const { job, log, fake } = await run(response.data.id);
    assert.match(String(job.error), /^aplikasi tidak dapat dipindahkan/);
    assert.doesNotMatch(log, /app\.json/);
    assert.match(fake.logs.join("\n"), /app-move toko: .*tidak dapat ditentukan/);

    fs.writeFileSync(env.paths.spaces, "{rusak");
    const reports = fakeSystem();
    /** @type {string[]} */
    const causes = [];
    await assert.rejects(moveApp({ paths: env.paths, sys: reports.sys }, "toko", budi, { report: (cause) => causes.push(cause) }), (/** @type {Error} */ e) => !e.message.includes(env.root));
    assert.match(causes.join("\n"), /daftar ruang rusak/);
    assert.deepEqual(reports.logs, []);
  });

  it("a deployment that repairs an unhealthy move ends it", async () => {
    await ship("toko", budi, { port: 4301 });
    const { response } = await call(startRequest("toko", sari));
    await run(response.data.id, { options: { health: () => 500 } });
    assert.equal(registration("toko").moving_from, budi);
    await ship("toko", undefined, { port: 4301 });
    assert.equal(registration("toko").moving_from, undefined);
    assert.match(String((await call(startRequest("toko", sari))).response.error), /sudah berada/);
  });

  it("a domain taken by the old space during the checks stops the move", async () => {
    await ship("toko", budi, { domains: ["toko.example.com"], port: 4301 });
    await ship("induk", budi, { domains: ["lain.example.org"], port: 4303 });
    await updateSpace(context(), sari, { limits: { memoryMb: 200, diskMb: 500 } });
    const file = path.join(appPaths(env.paths, "induk").current, "deploy.json");
    const text = fs.readFileSync(file, "utf8").replace("lain.example.org", "example.com");
    const { response } = await call(startRequest("toko", sari));
    const { job } = await run(response.data.id, { options: { runHook: (_cmd, args) => void (args.includes("du") && fs.writeFileSync(file, text)) } });
    assert.match(String(job.error), /domain toko\.example\.com tidak dapat dipakai/);
    assert.equal(ownerOf(env.paths, "toko"), budi);
  });

  it("an app that shares a domain stays until the domain is separated; the answer does not name the other app", async () => {
    await ship("shop-web", "main", { port: 4311, domains: ["shop.example.com"] });
    await ship("shop-api", "main", { port: 4312, domains: [] });
    writeSharedDomain(env.paths, "shop-api", "shop.example.com", true);
    await ship("shop-api", "main", { port: 4312, domains: ["shop.example.com"], paths: ["/api"] });
    for (const name of ["shop-web", "shop-api"]) {
      await assert.rejects(plan(name, budi), (/** @type {Error} */ error) => {
        assert.equal(error.message, "domain shop.example.com dipakai bersama aplikasi lain di ruang asalnya; pisahkan domainnya dahulu");
        return true;
      });
    }
  });

  it("a manager can allow the domain first when its parent stays behind; then both spaces can deploy", async () => {
    const parent = { domains: ["example.com"], port: 4303 };
    const child = { domains: ["blog.example.com"], port: 4301 };
    await ship("situs", undefined, parent);
    await ship("blog", undefined, child);
    await assert.rejects(plan("blog", budi), /Pengelola server dapat mengizinkan domain blog\.example\.com untuk ruang tujuan/);
    await allowDomain(context(), "blog.example.com", budi);
    // The permission alone gives nothing while the other space serves the domain.
    await assert.rejects(ship("tiruan", budi, { domains: ["blog.example.com"], port: 4304 }), /tidak dapat dipakai/);
    const { response } = await call(startRequest("blog", budi, ["main", budi]));
    assert.equal((await run(response.data.id)).job.error, null);
    await ship("situs", undefined, parent);
    await ship("blog", undefined, child);
    assert.deepEqual([ownerOf(env.paths, "situs"), ownerOf(env.paths, "blog")], ["main", budi]);
  });

  it("the connections of both spaces are not disconnected while an app moves between them", async () => {
    await ship("toko", budi, { port: 4301 });
    const third = (await createSpace(context(), { name: "Tono", limits: null })).id;
    assert.equal((await call(startRequest("toko", sari))).response.ok, true);
    for (const op of ["dns-disconnect", "github-disconnect", "backup-disconnect"]) {
      for (const space of [budi, sari]) assert.equal((await call({ op, spaces: [space] })).response.error, BUSY, `${op} ${space}`);
      assert.equal((await call({ op, spaces: [third] })).response.ok, true, op);
    }
  });

  it("an app that was never deployed moves without a restart; its domains in the panel do not go along", async () => {
    createAppAccount(context(), "baru", { space: budi });
    const result = await plan("baru", sari);
    assert.deepEqual([result.deployed, result.domains, result.repo, result.backups], [false, [], "none", "none"]);
    assert.match(result.notes.join("\n"), /belum pernah di-deploy.*domain/);
    const { fake } = await move("baru", sari);
    assert.equal(ownerOf(env.paths, "baru"), sari);
    assert.deepEqual(fake.calls.filter((line) => /systemctl (?:restart|start)/.test(line)), []);
  });

  it("a running backup copies the app to the old storage, so the move waits for it", async () => {
    await ship("toko", budi, { port: 4301 });
    const { response } = await call(startRequest("toko", sari));
    const release = holdLock(env.paths.backupLock, "backup");
    const { job } = await run(response.data.id);
    release();
    assert.match(String(job.error), /pencadangan sedang berjalan/);
    assert.equal(ownerOf(env.paths, "toko"), budi);
  });

  it("the job log and the plan do not name other apps, spaces or paths, also when one of them is broken", async () => {
    await ship("toko", budi, { port: 4301 });
    await ship("blog", sari, { domains: ["blog.example.net"], port: 4302 });
    await ship("rahasiaku", undefined, { domains: ["rahasiaku.example.org"], port: 4303 });
    fs.writeFileSync(appPaths(env.paths, "rahasiaku").registration, '{"space":"szzzzz"}');
    const result = await plan("toko", sari);
    const { log } = await move("toko", sari);
    for (const text of [log, JSON.stringify(result)]) assert.doesNotMatch(text, new RegExp(`blog|rahasiaku|Budi|Sari|${budi}|${sari}|${env.root}`));
    // The files with DNS modes are read before anything is written.
    fs.writeFileSync(env.paths.dnsModeSpaces, "{rusak");
    const failed = await call(startRequest("toko", budi));
    const done = await run(failed.response.data.id);
    assert.doesNotMatch(String(done.job.error), new RegExp(env.root));
    assert.deepEqual([done.job.status, ownerOf(env.paths, "toko")], ["failed", sari]);
  });
});

describe("who may move an app", () => {
  it("members of both spaces, or a manager when the source is frozen; the same for the plan", async () => {
    await ship("toko", budi, { port: 4301 });
    await ship("panel", undefined, { domains: [], port: 4303 });
    const ask = async (/** @type {unknown} */ spaces, /** @type {string} */ name = "toko", /** @type {unknown} */ to = sari) => {
      const answers = [
        (await call({ op: "space-move-plan", name, to, spaces })).response,
        (await call({ op: "job-start", type: "app-move", name, args: { to }, spaces, actor: "budi" })).response,
      ];
      const [first, second] = answers;
      if (first?.ok !== true) assert.deepEqual(first, second, JSON.stringify([spaces, name, to]));
      if (second?.ok === true) fs.rmSync(env.paths.jobs, { recursive: true });
      assert.equal(first?.ok, second?.ok);
      return first;
    };
    for (const spaces of [[budi], [sari], ["main", sari], ["main", "panel", budi], ["sunknown", sari], []]) assert.deepEqual(await ask(spaces), NOT_FOUND, JSON.stringify(spaces));
    assert.match(String((await ask("*"))?.error), /tidak dibekukan/);
    assert.equal((await ask([budi, sari]))?.ok, true);
    assert.equal((await ask(["main", budi, sari]))?.ok, true);
    // A target the caller is not in is answered like one that does not exist.
    assert.deepEqual(await ask([budi], "toko", "sunknown"), NOT_FOUND);
    assert.deepEqual(await ask([budi, sari], "hantu"), NOT_FOUND);
    assert.match(String((await ask([budi, "sunknown"], "toko", "sunknown"))?.error), /ruang tidak ditemukan/);
    assert.match(String((await ask([budi, sari], "toko", budi))?.error), /sudah berada/);
    for (const to of [null, 5, ""]) assert.equal((await ask([budi, sari], "toko", to))?.ok, false);

    await updateSpace(context(), budi, { frozen: true });
    assert.equal((await ask("*"))?.ok, true);
    assert.equal((await ask([budi, sari]))?.ok, true);
    assert.deepEqual(await ask([sari]), NOT_FOUND);
    assert.match(String((await ask("*", "toko", "sunknown"))?.error), /ruang tidak ditemukan/);

    assert.deepEqual(await ask(["main", sari], "panel"), NOT_FOUND);
    for (const spaces of [["main", "panel", sari], "*"]) assert.match(String((await ask(spaces, "panel"))?.error), /aplikasi "panel"/);
    assert.equal(ownerOf(env.paths, "panel"), "panel");
  });

  it("the job is a job of the server: '*' sees it, and who is in both spaces", async () => {
    await ship("toko", budi, { port: 4301 });
    const { response, fake } = await call(startRequest("toko", sari));
    const { id } = response.data;
    assert.deepEqual([response.data.space, response.data.target, "args" in response.data], [null, "toko", false]);
    assert.match(fake.logs.join("\n"), new RegExp(`app-move toko oleh budi: ${budi} → ${sari}`));
    const seen = async (/** @type {unknown} */ spaces) => {
      const list = (await call({ op: "job-list", spaces })).response.data.map((/** @type {any} */ job) => job.id);
      const get = (await call({ op: "job-get", id, spaces })).response;
      const clash = (await call({ op: "job-start", type: "backup-now", name: null, spaces: ["main"] })).response.error;
      assert.equal(clash, BUSY);
      assert.deepEqual(list, get.ok ? [id] : []);
      if (!get.ok) assert.deepEqual(get, NOT_FOUND);
      return get.ok;
    };
    for (const spaces of ["*", [budi, sari], ["main", budi, sari]]) assert.equal(await seen(spaces), true, JSON.stringify(spaces));
    for (const spaces of [[budi], [sari], ["main"], ["main", "panel"], []]) assert.equal(await seen(spaces), false, JSON.stringify(spaces));
    // A command of the same app does not run beside it, one of another app does.
    await ship("blog", sari, { domains: ["blog.example.net"], port: 4302 });
    const exec = (/** @type {string} */ name, /** @type {string} */ space) => call({ op: "job-start", type: "app-exec", name, args: { command: "ls" }, spaces: [space] });
    assert.equal((await exec("toko", budi)).response.error, BUSY);
    assert.equal((await exec("blog", sari)).response.ok, true);
  });
});

describe("jobs on a server with one space", () => {
  /** Server with main only, as every server of 0.5 after the update. */
  const oneSpace = () => fs.rmSync(env.paths.spaces);
  /** @param {string} type @param {string | null} name @param {unknown} args @param {unknown} spaces */
  const start = async (type, name, args, spaces) => (await call({ op: "job-start", type, name, args, spaces, actor: "budi" })).response;

  it("job-list and job-get show every job to every caller, those of the server too", async () => {
    oneSpace();
    await ship("words", undefined, {});
    const runtime = (await start("runtime-add", null, { lang: "node", version: "24" }, "*")).data;
    assert.equal(runtime.space, null);
    const record = JSON.parse(fs.readFileSync(path.join(env.paths.jobs, runtime.id, "job.json"), "utf8"));
    fs.writeFileSync(path.join(env.paths.jobs, runtime.id, "job.json"), JSON.stringify({ ...record, status: "ok", finishedAt: record.startedAt }));
    const exec = (await start("app-exec", "words", { command: "ls" }, ["main", "panel"])).data;
    for (const spaces of [["main", "panel"], ["main"], "*", undefined]) {
      const { response } = await call({ op: "job-list", ...(spaces === undefined ? {} : { spaces }) });
      assert.deepEqual(response.data.map((/** @type {any} */ job) => job.id).sort(), [runtime.id, exec.id].sort(), JSON.stringify(spaces));
      for (const id of [runtime.id, exec.id]) assert.equal((await call({ op: "job-get", id, spaces })).response.ok, true);
    }
    // Who is in no space of this server still sees nothing.
    for (const spaces of [[], [budi]]) {
      assert.deepEqual((await call({ op: "job-list", spaces })).response.data, []);
      assert.deepEqual((await call({ op: "job-get", id: exec.id, spaces })).response, NOT_FOUND);
    }
  });

  it("a clash names the running job, in both directions", async () => {
    oneSpace();
    await ship("words", undefined, {});
    assert.equal((await start("runtime-add", null, { lang: "node", version: "24" }, "*")).ok, true);
    assert.equal((await start("app-exec", "words", { command: "ls" }, ["main", "panel"])).error, "Pekerjaan lain sedang berjalan: runtime-add Node 24");
    fs.rmSync(env.paths.jobs, { recursive: true });
    assert.equal((await start("app-exec", "words", { command: "ls" }, ["main", "panel"])).ok, true);
    assert.equal((await start("runtime-add", null, { lang: "node", version: "24" }, "*")).error, "Pekerjaan lain sedang berjalan: app-exec words");
  });

  it("with a second space the server's jobs are for '*' only again", async () => {
    const { data } = await start("runtime-add", null, { lang: "node", version: "24" }, "*");
    assert.deepEqual((await call({ op: "job-list", spaces: ["main", "panel"] })).response.data, []);
    assert.deepEqual((await call({ op: "job-get", id: data.id, spaces: ["main", "panel"] })).response, NOT_FOUND);
    assert.equal((await start("backup-now", null, {}, ["main"])).error, BUSY);
  });
});
