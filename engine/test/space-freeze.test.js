// @ts-check
// Freezing, unfreezing and removing a space: what stops and stays, what is refused meanwhile, what is deleted, and what is
// left when it stops halfway. systemd here remembers which units run and which start at boot.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { pathToFileURL } from "node:url";
import { handleRequest } from "../lib/agent.js";
import { registerApp } from "../lib/app-admin.js";
import { backupAllSpaces, restoreAndStart } from "../lib/backup-admin.js";
import { writeBackupConfig } from "../lib/backup.js";
import { generateBackupKeys } from "../lib/backup-crypto.js";
import { main } from "../lib/cli.js";
import { CloudflareError } from "../lib/cloudflare.js";
import { readDatabases, updateDatabases } from "../lib/databases.js";
import { deploy, restartApp } from "../lib/deploy.js";
import { modeSpaces, readDnsModes, setDnsMode } from "../lib/dns-modes.js";
import { writeDnsConfig } from "../lib/dns.js";
import { runNamedChecks } from "../lib/doctor.js";
import { runJob } from "../lib/jobs.js";
import { appPaths, createAppAccount, isRegistered, movingFrom, writeAppOrigin, writeSetupRecord } from "../lib/registry.js";
import { DEFAULT_RETENTION } from "../lib/retention.js";
import { moveApp } from "../lib/space-admin.js";
import { allowDomain } from "../lib/space-domains.js";
import { freezeSpace, removeSpace, unfreezeSpace } from "../lib/space-freeze.js";
import { allowedDomains, appsOf, createSpace, inSpace, keepSpace, ownerOf, readSpaces, sliceName, spacePaths, startRemoving } from "../lib/spaces.js";
import { emptyWorld, fakeServer } from "./db-fake.js";
import { APP_PEM, fakeGithub, fakeInstallation, fakeRepo } from "./fixtures/github.js";
import { createTestEnv, fakeCloudflare, fakeSystem, holdLock, makeArchive, NODE_FILES, nodeManifest, PHP_FILES, phpManifest, withStreams } from "./helpers.js";

const IP = "203.0.113.10";
const FROZEN = /sedang dibekukan/;
const HTML = { "index.html": "<p>hai</p>\n" };

/** @type {ReturnType<typeof createTestEnv>} */
let env;
/** @type {ReturnType<typeof machine>} */
let server;
let budi = "";
let sari = "";
beforeEach(async () => {
  env = createTestEnv();
  server = machine();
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
const ok = (stdout = "", status = 0) => ({ status, stdout, stderr: "" });

/** A server whose units have a state: `broken` ones fail as soon as they start. Caddy serves what it last loaded. */
function machine() {
  /** @type {Set<string>} */
  const enabled = new Set();
  /** @type {Map<string, string>} */
  const states = new Map();
  /** @type {Set<string>} */
  const broken = new Set();
  /** @type {Set<string>} */
  const users = new Set();
  /** @type {Map<string, string>} */
  const sites = new Map();
  /** @type {string[]} */
  const started = [];
  /** Where each unit was started; a later change of its files does not move it. @type {Map<string, string>} */
  const slices = new Map();
  const state = (/** @type {string} */ unit) => states.get(unit) ?? "inactive";
  const set = (/** @type {string} */ unit, /** @type {string} */ now, slice = /^Slice=(.*)$/m.exec(dropIn(unit, "20-space.conf"))?.[1] ?? "system.slice") => {
    states.set(unit, now);
    slices.set(unit, slice);
  };
  const start = (/** @type {string} */ unit) => {
    started.push(unit);
    set(unit, broken.has(unit) ? "failed" : "active");
  };
  /** Stopping a slice stops what runs in it. @param {string} unit */
  const stop = (unit) => {
    states.delete(unit);
    if (unit.endsWith(".slice")) for (const [each, slice] of slices) if (slice === unit) states.delete(each);
  };
  const loadSites = () => {
    sites.clear();
    for (const file of fs.readdirSync(env.paths.caddySites)) sites.set(file.replace(/\.caddy$/, ""), fs.readFileSync(path.join(env.paths.caddySites, file), "utf8"));
  };
  /** @param {string} cmd @param {string[]} args */
  const runHook = (cmd, args) => {
    const units = args.slice(1).filter((arg) => !arg.startsWith("-"));
    const [unit = ""] = units;
    if (cmd === "useradd") users.add(args.at(-1) ?? "");
    if (cmd === "userdel") users.delete(unit || (args[0] ?? ""));
    if (cmd === "id") return users.has(args.at(-1) ?? "") ? ok("998\n") : ok("", 1);
    if (cmd !== "systemctl" || unit.startsWith("shiplite-job") || (unit.startsWith("shiplite-exec") && args[0] !== "stop")) return undefined;
    switch (args[0]) {
      case "enable":
        for (const each of units) enabled.add(each);
        return ok();
      case "disable":
        for (const each of units) {
          enabled.delete(each);
          if (args.includes("--now")) states.delete(each);
        }
        return ok();
      case "stop":
        for (const each of units) stop(each);
        return ok();
      case "start":
      case "restart":
        for (const each of units) start(each);
        return ok();
      case "is-active":
        return ok(`${state(unit)}\n`, state(unit) === "active" ? 0 : 3);
      case "is-enabled":
        return ok(enabled.has(unit) ? "enabled\n" : "disabled\n", enabled.has(unit) ? 0 : 1);
      case "reload":
        if (unit === "caddy") loadSites();
        return ok();
      default:
        return undefined;
    }
  };
  /** Answers on its port only while the app of that port runs. @param {string} url */
  const health = (url) => {
    const port = new URL(url).port;
    const app = [...states].find(([unit, now]) => now === "active" && unit.startsWith("app@") && dropIn(unit).includes(`PORT=${port}`));
    return app === undefined ? 0 : 200;
  };
  return {
    enabled,
    broken,
    users,
    sites,
    started,
    running: () => [...states].filter(([, now]) => now === "active").map(([unit]) => unit).sort(),
    set,
    /** The folders the kernel has for what runs in a slice. @param {string} slice */
    showSlice: (slice) => {
      for (const [unit] of [...states].filter(([each, now]) => now === "active" && slices.get(each) === slice)) {
        fs.mkdirSync(path.join(env.root, "sys/fs/cgroup/shiplite.slice", slice, unit), { recursive: true });
      }
    },
    reboot: () => {
      states.clear();
      for (const unit of enabled) start(unit);
      loadSites();
    },
    options: { runHook, health },
  };
}
/** @param {string} unit @param {string} [file] */
const dropIn = (unit, file = "10-deploy.conf") => {
  try {
    return fs.readFileSync(path.join(env.paths.systemdDir, `${unit}.d`, file), "utf8");
  } catch {
    return "";
  }
};

let shipped = 10;
/** @param {string} name @param {string | undefined} space @param {Record<string, unknown>} over @param {Record<string, unknown>} [extra] */
async function ship(name, space, over, extra = { dns: false }) {
  const { sys } = fakeSystem(server.options);
  if (!isRegistered(env.paths, name)) createAppAccount({ paths: env.paths, sys }, name, { space });
  const kinds = {
    static: () => [{ name, package: ["index.html"], root: ".", ...over }, HTML],
    php: () => [phpManifest(name, over), PHP_FILES],
    node: () => [nodeManifest(name, over), { ...NODE_FILES, "dist/kerja.js": "" }],
  };
  const [manifest, files] = kinds[/** @type {keyof typeof kinds} */ (over.type ?? "node")]();
  const archive = makeArchive(env.root, /** @type {any} */ (manifest), /** @type {any} */ (files));
  shipped += 1;
  await deploy({ paths: env.paths, sys, name, sha: `abcdef${shipped}`, archive, stableMs: 0, workerStableMs: 0, healthTimeoutMs: 5_000, ...extra });
}
const WORKERS = { kirim: { start: ["node", "dist/kerja.js"] }, rapikan: { start: ["node", "dist/kerja.js"] } };

/** Storage in memory, by bucket; keys are those in the bucket, with the folder of the space. */
function buckets() {
  /** @type {Map<string, Map<string, Buffer<ArrayBuffer>>>} */
  const all = new Map();
  /** Buckets that refuse, or apps whose object they refuse. @type {Set<string>} */
  const down = new Set();
  /** Keys in the order they were stored. @type {string[]} */
  const stored = [];
  const of = (/** @type {string} */ name) => all.get(name) ?? /** @type {Map<string, Buffer<ArrayBuffer>>} */ (all.set(name, new Map()).get(name));
  const s3 = (/** @type {{ bucket: string }} */ { bucket }) => {
    const objects = of(bucket);
    return /** @type {any} */ (withStreams({
      putObject: async (/** @type {string} */ key, /** @type {Buffer} */ body) => {
        if ([...down].some((word) => bucket === word || key.includes(`/${word}/`))) throw new Error("AccessDenied: kunci-rahasia");
        objects.set(key, Buffer.from(body));
        stored.push(key);
      },
      getObject: async (/** @type {string} */ key) => objects.get(key),
      deleteObject: async (/** @type {string} */ key) => void objects.delete(key),
      listObjects: async (/** @type {string} */ prefix) => [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, body]) => ({ key, size: body.length, lastModified: "" })),
    }));
  };
  return { of, s3, down, stored };
}
/** @param {string} id @param {boolean} [includeEnv] @returns {string} the private key */
function connectBackup(id, includeEnv = true) {
  const { publicKey, privateKey } = generateBackupKeys();
  writeBackupConfig(spacePaths(env.paths, id), {
    endpoint: "https://s3.example.com", bucket: `bucket-${id}`, accessKeyId: "AKIA0123456789ABCDEF", secretAccessKey: "rahasiaR2rahasiaR2xx", region: "auto",
    publicKey, includeEnv, retention: DEFAULT_RETENTION,
  });
  return privateKey;
}
/** @param {string} id */
const connectDns = (id) => writeDnsConfig(spacePaths(env.paths, id), { apiToken: `token-${id}`, originIp: IP });
/** @param {string} id */
function connectGithub(id) {
  const { githubConfig } = spacePaths(env.paths, id);
  const app = { id: 4242, slug: "shiplite-uji-ab12", name: "Shiplite uji ab12", owner: "contoh", ownerId: 9001, organization: false, url: "https://github.com/apps/shiplite-uji-ab12", privateKey: APP_PEM };
  fs.mkdirSync(path.dirname(githubConfig), { recursive: true });
  fs.writeFileSync(githubConfig, JSON.stringify(app), { mode: 0o600 });
}

/** @typedef {{ cloudflare?: any, s3?: any, fetch?: typeof fetch, stream?: any, runHook?: (cmd: string, args: string[], opts?: any) => any }} Extra */
/** @param {Extra} [extra] */
function systemFor({ runHook, ...extra } = {}) {
  const fake = fakeSystem({ ...server.options, runHook: (cmd, args, opts) => runHook?.(cmd, args, opts) ?? server.options.runHook(cmd, args) });
  return { fake, ctx: { paths: env.paths, sys: fake.sys, stableMs: 0, workerStableMs: 0, healthTimeoutMs: 5_000, fetch: offline, ...extra } };
}
/** @param {Record<string, unknown>} request @param {Extra} [extra] */
async function call(request, extra) {
  const { fake, ctx } = systemFor(extra);
  return { response: /** @type {{ ok: boolean, data?: any, error?: string }} */ (await handleRequest(request, { ...ctx, admin: true })), fake };
}
/** Runs a recorded job as bin/shiplite-job does. @param {string} id @param {Extra} [extra] */
async function run(id, extra) {
  const { fake, ctx } = systemFor(extra);
  const job = await runJob(ctx, id);
  const file = path.join(env.paths.jobs, id, "log.0");
  return { job, fake, log: fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "" };
}
/** @param {string} type @param {string} space @param {boolean} [withoutBackup] */
const request = (type, space, withoutBackup = false) => ({ op: "job-start", type, args: { space, withoutBackup }, spaces: "*", actor: "pengelola" });
/** What must not be in the log of a job every manager reads: files, addresses, objects, repositories, domains, secrets. */
const PRIVATE = /shiplite-test-|\/srv\/|\/etc\/|\/var\/|token-|PRIVATE KEY|rahasia|bucket-|\.spb|contoh\/|example\.|node dist|127\.0\.0\.1/i;
/** @param {string} type @param {string} space @param {Extra & { withoutBackup?: boolean }} [extra] */
async function job(type, space, { withoutBackup, ...extra } = {}) {
  const { response } = await call(request(type, space, withoutBackup), extra);
  assert.equal(response.error, undefined);
  const done = await run(response.data.id, extra);
  assert.doesNotMatch(done.log, PRIVATE);
  assert.doesNotMatch(String(done.job.error), PRIVATE);
  return done;
}
/** One that must succeed. @param {string} type @param {string} space @param {Parameters<typeof job>[2]} [extra] */
async function done(type, space, extra) {
  const result = await job(type, space, extra);
  assert.equal(result.job.error, null, result.log + result.fake.logs.join("\n"));
  return result;
}
const isFrozen = (/** @type {string} */ id) => readSpaces(env.paths).find((space) => space.id === id)?.frozen;
/** Every file of the server with its content, except locks, jobs and measurements. @param {string} [dir] @returns {Record<string, string>} */
function tree(dir = env.root) {
  /** @type {Record<string, string>} */
  const found = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const file = path.join(entry.parentPath, entry.name);
    if (/\/(?:jobs|src-[^/]+)(?:\/|$)|\.tgz$|\.lock$|disk\.json$/.test(file)) continue;
    if (entry.isFile()) found[path.relative(env.root, file)] = fs.readFileSync(file, "utf8");
    if (entry.isSymbolicLink()) found[path.relative(env.root, file)] = fs.readlinkSync(file);
  }
  return found;
}
/** The lines of `periksa` about spaces, without those about their connections. @param {Extra} [extra] */
const checks = async (extra) =>
  (await runNamedChecks({ ...context(), fetch: offline, detectIp: async () => IP, cloudflare: fakeCloudflare({ down: true }).factory, ...extra }))
    .filter(({ name, check }) => name === "Ruang" && !check.fix?.includes("periksa sambungan"))
    .map(({ check }) => check);

/** budi: an app with two workers, a static site, and one never deployed. sari and main: one app each. */
async function people() {
  await ship("toko", budi, { port: 4301, workers: WORKERS, backup: ["data/isi.txt"], domains: ["toko.example.org", "www.toko.example.org"], redirect_www: true });
  await ship("brosur", budi, { type: "static", domains: ["brosur.example.org"] });
  createAppAccount({ paths: env.paths, sys: fakeSystem(server.options).sys }, "calon", { space: budi });
  await ship("blog", sari, { port: 4302, domains: ["blog.example.net"] });
  await ship("utama", undefined, { port: 4303, domains: ["utama.example.com"] });
  fs.writeFileSync(path.join(appPaths(env.paths, "toko").shared, "data", "isi.txt"), "isi");
}
/** What freezing remembers. */
const record = () => JSON.parse(fs.readFileSync(path.join(env.paths.spacesState, budi, "freeze.json"), "utf8"));
const BY_FREEZE = "dihentikan karena ruang dibekukan";
const BUDI_UNITS = ["app-worker@toko:kirim.service", "app-worker@toko:rapikan.service", "app@toko.service"];
const OTHER_UNITS = ["app@blog.service", "app@utama.service"];

describe("freezing a space", () => {
  it("freeze: services and workers stop and stay stopped after a reboot; sites answer 503; data and backups remain", async () => {
    await people();
    const storage = buckets();
    connectBackup(budi);
    const app = appPaths(env.paths, "toko");
    const kept = () => [app.env, app.state, app.registration, path.join(app.shared, "data", "isi.txt"), app.dropIn].map((file) => fs.readFileSync(file, "utf8"));
    const before = kept();
    const normal = new Map(server.sites);
    assert.deepEqual(server.running(), [...BUDI_UNITS, ...OTHER_UNITS].sort());

    /** Was it frozen already when the first unit was touched? @type {(boolean | undefined)[]} */
    const frozenAt = [];
    const { log } = await done("space-freeze", budi, {
      runHook: (cmd, args) => {
        if (cmd === "systemctl" && ["disable", "stop"].includes(args[0] ?? "")) frozenAt.push(isFrozen(budi));
      },
    });
    assert.ok(frozenAt.length > 0 && frozenAt.every(Boolean));
    assert.match(log, /toko/);
    assert.match(log, /brosur/);
    assert.equal(isFrozen(budi), true);
    assert.deepEqual(server.running(), OTHER_UNITS);
    server.reboot();
    assert.deepEqual(server.running(), OTHER_UNITS);

    for (const [name, domains] of [["toko", "toko.example.org, www.toko.example.org"], ["brosur", "brosur.example.org"]]) {
      const site = server.sites.get(/** @type {string} */ (name)) ?? "";
      assert.match(site, new RegExp(`^${domains} \\{`, "m"));
      assert.match(site, /respond .* 503$/m);
      assert.doesNotMatch(site, /reverse_proxy|file_server|redir|Budi/);
    }
    for (const name of ["blog", "utama"]) assert.equal(server.sites.get(name), normal.get(name));
    assert.deepEqual(kept(), before);
    // Data stays safe: the nightly backup goes on, and starts nothing.
    server.started.length = 0;
    const { fake, ctx } = systemFor({ s3: storage.s3 });
    assert.equal(await backupAllSpaces(ctx, { waitMs: 0 }), true, fake.logs.join("\n"));
    assert.deepEqual([...storage.of(`bucket-${budi}`).keys()].filter((key) => key.includes("/toko/")).length, 1);
    assert.deepEqual(server.started, []);
    // Its domains stay reserved.
    await assert.rejects(ship("lain", sari, { port: 4310, domains: ["toko.example.org"] }), /toko\.example\.org tidak dapat dipakai/);
    assert.deepEqual(await checks(), [], "a frozen space is normal");
  });

  it("a frozen space refuses deploy, restart, rollback, exec and register; reading, logs and backup-list still work", async () => {
    await people();
    await ship("toko", undefined, { port: 4301, workers: WORKERS, backup: ["data/isi.txt"], domains: ["toko.example.org"] });
    const storage = buckets();
    connectBackup(budi);
    await done("space-freeze", budi);
    const before = tree();
    server.started.length = 0;
    const spaces = [budi];
    const ask = async (/** @type {Record<string, unknown>} */ req) => (await call({ spaces, actor: "budi", ...req }, { s3: storage.s3 })).response;

    await assert.rejects(ship("toko", undefined, { port: 4301 }), FROZEN);
    const key = `apps/toko/2026-11-24T10-00-00Z.tar.gz.spb`;
    /** @type {Record<string, unknown>[]} */
    const refused = [
      { op: "restart", name: "toko" },
      { op: "rollback", name: "toko" },
      { op: "app-register", name: "baru" },
      { op: "env-set", name: "toko", key: "A", value: "nilai", restart: true },
      { op: "env-unset", name: "toko", key: "A", restart: true },
      { op: "env-set-many", name: "toko", values: { A: "nilai" } },
      { op: "job-start", type: "app-exec", name: "toko", args: { command: "node dist/server.js" } },
      { op: "job-start", type: "backup-restore", name: "toko", args: { key, withEnv: false }, fileKey: Buffer.alloc(32).toString("base64url") },
    ];
    for (const req of refused) assert.match(String((await ask(req)).error), FROZEN, JSON.stringify(req));
    // In the terminal too: one command, a restart, a new app of that space.
    for (const argv of [["exec", "toko", "node", "x.js"], ["restart", "toko"], ["rollback", "toko"]]) {
      const { ctx, fake } = systemFor();
      assert.equal(await main(argv, ctx), 1);
      assert.match(fake.logs.join("\n"), FROZEN, argv.join(" "));
    }
    await assert.rejects(registerApp(context(), "baru", { space: budi }), FROZEN);
    assert.deepEqual(server.started, []);
    assert.deepEqual(tree(), before);

    for (const req of [{ op: "list" }, { op: "status", name: "toko" }, { op: "logs", name: "toko" }, { op: "env-keys", name: "toko" }, { op: "backup-list", name: "toko" }, { op: "backup-status" }]) {
      assert.equal((await ask(req)).ok, true, JSON.stringify(req));
    }
    // Writing a variable starts nothing.
    assert.equal((await ask({ op: "env-set", name: "toko", key: "A", value: "nilai" })).ok, true);
    // The other spaces go on.
    await ship("blog", undefined, { port: 4302, domains: ["blog.example.net"] });
    await registerApp(context(), "baru", { space: sari });
  });

  it("the main space cannot be frozen or removed", async () => {
    await people();
    const before = tree();
    for (const type of ["space-freeze", "space-unfreeze", "space-remove"]) {
      for (const id of ["main", "panel", "szzzzz", "../main", ""]) {
        const { response } = await call(request(type, id, true));
        assert.equal(response.ok, false, `${type} ${id}`);
      }
    }
    for (const id of ["main", "panel"]) {
      for (const work of [freezeSpace, unfreezeSpace, removeSpace]) await assert.rejects(work(systemFor().ctx, id, { withoutBackup: true }), /tidak dapat dibekukan atau dihapus/);
    }
    assert.deepEqual(tree(), before);
    assert.deepEqual(server.running(), [...BUDI_UNITS, ...OTHER_UNITS].sort());
  });

  it("an app that cannot be frozen completely is named, all its other units are; freezing again finishes it", async () => {
    await people();
    await ship("arsip", budi, { port: 4304, domains: ["arsip.example.org"] });
    const stuck = { status: 1, stdout: "", stderr: "Transport endpoint is not connected /etc/x" };
    const refuses = ["app@arsip.service", "app-worker@toko:kirim.service"];
    const failed = await job("space-freeze", budi, { runHook: (cmd, args) => (cmd === "systemctl" && args[0] === "disable" && refuses.some((unit) => args.includes(unit)) ? stuck : undefined) });
    assert.equal(failed.job.status, "failed");
    assert.match(String(failed.job.error), /arsip, toko/);
    assert.doesNotMatch(String(failed.job.error), /brosur|calon/);
    assert.match(failed.fake.logs.join("\n"), /Transport endpoint/);
    assert.deepEqual(server.running(), OTHER_UNITS, "the slice has stopped");
    assert.deepEqual([...server.enabled].sort(), [...refuses, ...OTHER_UNITS].sort(), "one that fails does not keep the others");
    assert.equal(isFrozen(budi), true);
    const [check, ...more] = await checks();
    assert.deepEqual(more, []);
    assert.equal(check?.status, "warn");
    assert.match(String(check?.label), /Budi.*belum selesai/);
    assert.match(String(check?.fix), /bekukan/i);
    await done("space-freeze", budi);
    assert.deepEqual([server.running(), [...server.enabled].sort()], [OTHER_UNITS, OTHER_UNITS]);
    assert.deepEqual(await checks(), []);
    await done("space-unfreeze", budi);
    assert.deepEqual(server.running(), ["app@arsip.service", ...BUDI_UNITS, ...OTHER_UNITS].sort());
  });

  it("an app whose state is not known is not stopped, the others are", async () => {
    await people();
    await ship("arsip", budi, { port: 4304, domains: ["arsip.example.org"] });
    server.set("shiplite-exec-1.service", "active", sliceName(budi));
    server.showSlice(sliceName(budi));
    const silent = await job("space-freeze", budi, { runHook: (cmd, args) => (cmd === "systemctl" && args[0] === "is-active" && args[1] === "app@toko.service" ? { status: 1, stdout: "", stderr: "Failed to connect to bus" } : undefined) });
    assert.match(String(silent.job.error), /belum dapat dihentikan: toko\./);
    assert.deepEqual(server.running(), [...BUDI_UNITS, ...OTHER_UNITS].sort());
    await done("space-freeze", budi);
    assert.deepEqual(server.running(), OTHER_UNITS);
    await done("space-unfreeze", budi);
    assert.deepEqual(server.running(), ["app@arsip.service", ...BUDI_UNITS, ...OTHER_UNITS].sort());
  });

  it("an app whose space cannot be determined, but that runs in this one, is named", async () => {
    await people();
    server.showSlice(sliceName(budi));
    server.showSlice(sliceName(sari));
    for (const name of ["toko", "blog"]) fs.writeFileSync(appPaths(env.paths, name).registration, "{rusak");
    const { log } = await done("space-freeze", budi);
    assert.deepEqual(server.running(), OTHER_UNITS);
    const lines = log.split("\n").filter((line) => line.startsWith("!"));
    assert.equal(lines.length, 1, log);
    assert.match(String(lines[0]), /toko.*tidak dapat ditentukan.*shiplite check/);
    assert.doesNotMatch(String(lines[0]), /blog/);
  });

  it("a site Caddy refuses is put back, and the job does not say that the app still runs", async () => {
    await people();
    const site = path.join(env.paths.caddySites, "toko.caddy");
    const before = fs.readFileSync(site, "utf8");
    const invalid = await job("space-freeze", budi, { runHook: (cmd, args) => (cmd === "caddy" && args[0] === "validate" ? { status: 1, stdout: "", stderr: "adapting config" } : undefined) });
    assert.match(String(invalid.job.error), /sudah berhenti.*halaman.*brosur, calon, toko.*sekali lagi/);
    assert.doesNotMatch(`${invalid.job.error} ${invalid.log}`, /belum dapat dihentikan/);
    assert.deepEqual(server.running(), OTHER_UNITS);
    assert.equal(fs.readFileSync(site, "utf8"), before);
    await done("space-freeze", budi);
    await done("space-unfreeze", budi);
    assert.deepEqual(server.running(), [...BUDI_UNITS, ...OTHER_UNITS].sort(), "what ran before the first attempt");
  });

  it("everything has stopped, and is remembered, before the job waits for anything; waits do not add up", async () => {
    await people();
    await ship("arsip", budi, { port: 4304, domains: ["arsip.example.org"] });
    server.set("app@arsip.service", "active", "system.slice"); // started by Shiplite 0.5, and not since
    const locks = [holdLock(appPaths(env.paths, "toko").lock, "deploy"), holdLock(appPaths(env.paths, "arsip").lock, "env")];
    const { ctx } = systemFor();
    let waiting = 0;
    let together = 0;
    const sleep = async () => {
      if (together === 0) {
        assert.equal(isFrozen(budi), true);
        assert.deepEqual(server.running(), OTHER_UNITS);
        for (const unit of BUDI_UNITS) assert.deepEqual(record().apps.toko[unit], { enabled: true, running: true }, unit);
        assert.equal(record().complete, false);
      }
      waiting += 1;
      together = Math.max(together, waiting);
      await new Promise((resolve) => setImmediate(resolve));
      waiting -= 1;
    };
    await assert.rejects(freezeSpace({ ...ctx, sys: { ...ctx.sys, sleep } }, budi), /sudah berhenti.*arsip, toko.*sekali lagi/);
    assert.equal(together, 2);
    assert.match(String(server.sites.get("brosur")), /503/, "an app that is not busy is done");
    for (const free of locks) free();
    await done("space-freeze", budi);
    assert.deepEqual([server.running(), [...server.enabled].sort()], [OTHER_UNITS, OTHER_UNITS]);
    await done("space-unfreeze", budi);
    assert.deepEqual(server.running(), ["app@arsip.service", ...BUDI_UNITS, ...OTHER_UNITS].sort());
  });

  it("without an active deploy.json that can be read an app stops too, and its site is not served", async () => {
    await people();
    const app = appPaths(env.paths, "brosur");
    const file = path.join(app.current, "deploy.json");
    const manifest = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, "{rusak");
    await done("space-freeze", budi);
    assert.equal(server.sites.has("brosur"), false);
    fs.writeFileSync(file, manifest);
    await done("space-unfreeze", budi);
    assert.match(String(server.sites.get("brosur")), /file_server/);
  });
});

describe("unfreezing a space", () => {
  it("a service that was stopped before stays stopped, while its workers run again", async () => {
    await people();
    server.set("app@toko.service", "inactive");
    const running = server.running();
    await done("space-freeze", budi);
    await done("space-unfreeze", budi);
    assert.deepEqual(server.running(), running);
    assert.ok(server.enabled.has("app@toko.service"), "it starts at the next boot, as before");
  });

  it("unfreeze starts what ran before; an app that fails to start is named and does not stop the others", async () => {
    await people();
    await ship("arsip", budi, { port: 4304, domains: ["arsip.example.org"] });
    await ship("sakit", budi, { port: 4305, domains: ["sakit.example.org"], workers: { kirim: WORKERS.kirim } });
    // By hand: this worker was stopped and does not start at boot, that app was only stopped.
    server.set("app-worker@toko:rapikan.service", "inactive");
    server.enabled.delete("app-worker@toko:rapikan.service");
    server.set("app@arsip.service", "inactive");
    const enabled = [...server.enabled].sort();
    const running = server.running();
    const sites = new Map(server.sites);
    await done("space-freeze", budi);
    server.enabled.add("app-worker@toko:rapikan.service"); // by hand
    await done("space-freeze", budi); // again: what it remembers is from the first time
    assert.ok(!server.enabled.has("app-worker@toko:rapikan.service"));
    server.reboot();
    server.started.length = 0;
    server.broken.add("app@sakit.service");
    const failed = await job("space-unfreeze", budi);
    assert.equal(failed.job.status, "failed");
    assert.match(String(failed.job.error), /sudah aktif.*sakit/);
    assert.doesNotMatch(String(failed.job.error), /toko|arsip|brosur/);
    assert.match(failed.log, /toko/);
    assert.equal(isFrozen(budi), false);
    assert.deepEqual([...server.enabled].sort(), enabled);
    assert.deepEqual(server.running(), running.filter((unit) => unit !== "app@sakit.service"));
    assert.deepEqual(new Map(server.sites), sites);
    assert.ok(!server.started.some((unit) => /rapikan|arsip/.test(unit)), server.started.join());
    assert.deepEqual(await checks(), []);
    // The owner can work on it again.
    server.broken.clear();
    await ship("sakit", undefined, { port: 4305, domains: ["sakit.example.org"] });
    // And only a frozen space can be unfrozen.
    assert.match(String((await call(request("space-unfreeze", budi))).response.error), /tidak dibekukan/);
  });

  it("a step that fails before an app starts keeps the space frozen; unfreezing again finishes it", async () => {
    await people();
    const enabled = [...server.enabled].sort();
    const running = server.running();
    await done("space-freeze", budi);
    const stuck = { status: 1, stdout: "", stderr: "Transport endpoint is not connected" };
    const failed = await job("space-unfreeze", budi, { runHook: (cmd, args) => (args[0] === "enable" ? stuck : undefined) });
    assert.match(String(failed.job.error), /toko.*sekali lagi/s);
    assert.equal(isFrozen(budi), true);
    assert.match(String((await checks())[0]?.label), /belum selesai/);
    await done("space-unfreeze", budi);
    assert.deepEqual([[...server.enabled].sort(), server.running()], [enabled, running]);
  });
});

describe("moving an app out of a frozen space", () => {
  it("it is enabled, gets its site back and runs in the new space; the rest stays frozen", async () => {
    await people();
    const site = server.sites.get("toko");
    await done("space-freeze", budi);
    const { response } = await call({ op: "job-start", type: "app-move", name: "toko", args: { to: sari }, spaces: "*", actor: "pengelola" });
    assert.equal(response.error, undefined);
    assert.equal((await run(response.data.id)).job.error, null);
    assert.equal(ownerOf(env.paths, "toko"), sari);
    assert.deepEqual(server.running(), [...BUDI_UNITS, ...OTHER_UNITS].sort());
    for (const unit of BUDI_UNITS) assert.ok(server.enabled.has(unit), unit);
    assert.equal(server.sites.get("toko"), site);
    server.reboot();
    assert.deepEqual(server.running(), [...BUDI_UNITS, ...OTHER_UNITS].sort());
    assert.match(String(server.sites.get("brosur")), /503/);
    // A static site has no service, but does have its page.
    const second = await call({ op: "job-start", type: "app-move", name: "brosur", args: { to: "main" }, spaces: "*", actor: "pengelola" });
    assert.equal((await run(second.response.data.id)).job.error, null);
    assert.match(String(server.sites.get("brosur")), /file_server/);
    // Unfreezing the space later does not touch them.
    server.started.length = 0;
    await done("space-unfreeze", budi);
    assert.deepEqual(server.started, []);
  });

  it("interrupted at every step, then run again: it runs, is enabled and has its site", async () => {
    await ship("toko", budi, { port: 4301, workers: { kirim: WORKERS.kirim }, domains: ["toko.example.org"] });
    const site = server.sites.get("toko");
    await done("space-freeze", budi);
    let stopAt = 1;
    for (; ; stopAt += 1) {
      if (ownerOf(env.paths, "toko") !== budi) {
        // Back where it was: into budi, which is then frozen again.
        await done("space-unfreeze", budi);
        await moveApp(systemFor().ctx, "toko", budi);
        await done("space-freeze", budi);
      }
      const { error, steps } = await dying(stopAt, (ctx) => moveApp(ctx, "toko", sari));
      if (error === null && steps < stopAt) break;
      if (ownerOf(env.paths, "toko") === budi || movingFrom(env.paths, "toko") !== null) await moveApp(systemFor().ctx, "toko", sari);
      assert.deepEqual(server.running(), ["app-worker@toko:kirim.service", "app@toko.service"], `step ${stopAt}`);
      assert.deepEqual([...server.enabled].sort(), ["app-worker@toko:kirim.service", "app@toko.service"], `step ${stopAt}`);
      assert.equal(server.sites.get("toko"), site, `step ${stopAt}`);
    }
    assert.ok(stopAt > 12, `only ${stopAt} steps`);
  });

  it("an unfinished move into the space does not hold up freezing; afterwards the move can be finished", async () => {
    await people();
    const dies = { runHook: (/** @type {string} */ cmd, /** @type {string[]} */ args) => (cmd === "systemctl" && args[0] === "daemon-reload" ? { status: 1, stdout: "", stderr: "x" } : undefined) };
    await assert.rejects(moveApp(systemFor(dies).ctx, "blog", budi), /sekali lagi/);
    assert.equal(movingFrom(env.paths, "blog"), sari);
    // It can also stop before this file.
    const conf = path.join(env.paths.systemdDir, "app@blog.service.d", "20-space.conf");
    fs.writeFileSync(conf, fs.readFileSync(conf, "utf8").replace(sliceName(budi), sliceName(sari)));
    assert.match(String((await checks())[0]?.label), /blog.*pemindahan.*belum selesai/i);

    const { log } = await done("space-freeze", budi);
    assert.match(log, /! .*blog/);
    assert.deepEqual(server.running(), ["app@utama.service"], "it ran in the slice of the old space");
    assert.match(String(server.sites.get("blog")), /503/);
    const [check, ...more] = await checks();
    assert.deepEqual(more, []);
    assert.match(String(check?.label), /blog.*pemindahan/i);
    assert.match(String(check?.fix), /cairkan/i, "a move into a frozen space is refused");
    await done("space-unfreeze", budi);
    assert.deepEqual(server.running(), [...BUDI_UNITS, ...OTHER_UNITS].sort());
    assert.match(dropIn("app@blog.service", "20-space.conf"), new RegExp(sliceName(budi)));
    await moveApp(systemFor().ctx, "blog", budi);
    assert.equal(movingFrom(env.paths, "blog"), null);
    assert.deepEqual(await checks(), []);
  });

  it("a removal refuses while a move into the space is unfinished, frozen or not", async () => {
    await people();
    const dies = { runHook: (/** @type {string} */ cmd, /** @type {string[]} */ args) => (cmd === "systemctl" && args[0] === "restart" ? { status: 1, stdout: "", stderr: "x" } : undefined) };
    await assert.rejects(moveApp(systemFor(dies).ctx, "blog", budi), /sekali lagi/);
    for (const frozen of [false, true]) {
      if (frozen) await done("space-freeze", budi);
      const refused = await job("space-remove", budi, { withoutBackup: true });
      assert.match(String(refused.job.error), /blog.*tidak ada yang dihapus/is);
      assert.equal(isFrozen(budi), frozen, "refused before anything was done");
      for (const name of ["toko", "brosur", "calon", "blog"]) assert.ok(isRegistered(env.paths, name), name);
    }
    // A manager can also send it back; then nothing is in the way.
    await moveApp(systemFor().ctx, "blog", sari);
    assert.ok(server.running().includes("app@blog.service"));
    await done("space-remove", budi, { withoutBackup: true });
    assert.ok(isRegistered(env.paths, "blog"));
  });

  it("a frozen space is not unfrozen while a move out of it is unfinished: its state would be lost", async () => {
    await people();
    const site = server.sites.get("toko");
    await done("space-freeze", budi);
    const dies = { runHook: (/** @type {string} */ cmd, /** @type {string[]} */ args) => (cmd === "systemctl" && args[0] === "enable" ? { status: 1, stdout: "", stderr: "x" } : undefined) };
    await assert.rejects(moveApp(systemFor(dies).ctx, "toko", sari), /sekali lagi/);
    const refused = await job("space-unfreeze", budi);
    assert.match(String(refused.job.error), /toko.*pemindahan/i);
    assert.equal(isFrozen(budi), true);
    assert.match((await checks()).map(({ label }) => label).join("\n"), /toko.*pemindahan.*belum selesai/i);
    await moveApp(systemFor().ctx, "toko", sari);
    await done("space-unfreeze", budi);
    assert.deepEqual(server.running(), [...BUDI_UNITS, ...OTHER_UNITS].sort());
    for (const unit of BUDI_UNITS) assert.ok(server.enabled.has(unit), unit);
    assert.equal(server.sites.get("toko"), site);
    assert.deepEqual(await checks(), []);
  });

  it("an app whose move out was interrupted keeps running; the space is not removed until that move is finished", async () => {
    await people();
    const dies = { runHook: (/** @type {string} */ cmd, /** @type {string[]} */ args) => (cmd === "systemctl" && args[0] === "restart" ? { status: 1, stdout: "", stderr: "x" } : undefined) };
    await assert.rejects(moveApp(systemFor(dies).ctx, "toko", sari), /sekali lagi/);
    server.set("run-r1.service", "active", sliceName(budi));
    server.showSlice(sliceName(budi));
    await done("space-freeze", budi);
    assert.deepEqual(server.running(), [...BUDI_UNITS, ...OTHER_UNITS].sort(), "it is an app of the other space now; what else runs in that slice has stopped");
    const refused = await job("space-remove", budi, { withoutBackup: true });
    assert.match(String(refused.job.error), /toko.*pemindahan/i);
    assert.ok(isRegistered(env.paths, "brosur"), "nothing was deleted");
    await moveApp(systemFor().ctx, "toko", sari);
    await done("space-remove", budi, { withoutBackup: true });
    assert.ok(isRegistered(env.paths, "toko"));
  });
});

/** Runs `work`; before step `stopAt` the process dies: from there on nothing is written or run. @param {number} stopAt @param {(ctx: any) => Promise<unknown>} work @param {Extra} [extra] */
async function dying(stopAt, work, extra) {
  let steps = 0;
  const step = () => {
    steps += 1;
    if (steps >= stopAt) throw new Error("killed");
  };
  const { renameSync, rmSync } = fs;
  mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => (step(), renameSync(from, to)));
  mock.method(fs, "rmSync", (/** @type {string} */ file, /** @type {fs.RmOptions} */ options) => {
    // Locks go with the process: the next one takes over what a dead process held.
    if (!String(file).includes(".lock")) step();
    return rmSync(file, options);
  });
  const { ctx } = systemFor({ ...extra, runHook: () => void step() });
  const error = await work(ctx).then(() => null, (/** @type {Error} */ e) => e);
  mock.restoreAll();
  return { error, steps };
}

describe("removing a space", () => {
  it("remove: a last backup first; when it fails or there is no storage, nothing is deleted without withoutBackup", async () => {
    await people();
    const storage = buckets();
    const present = () => ["toko", "brosur", "calon"].every((name) => isRegistered(env.paths, name)) && fs.existsSync(path.join(appPaths(env.paths, "toko").shared, "data", "isi.txt"));
    const none = await job("space-remove", budi, { s3: storage.s3 });
    assert.match(String(none.job.error), /penyimpanan cadangan.*tidak ada yang dihapus/is);
    assert.ok(present());
    assert.equal(isFrozen(budi), true, "it is frozen first");

    connectBackup(budi);
    await done("space-unfreeze", budi);
    await ship("arsip", budi, { port: 4304, domains: ["arsip.example.org"] });
    storage.down.add("arsip");
    const failed = await job("space-remove", budi, { s3: storage.s3 });
    assert.match(String(failed.job.error), /arsip.*tidak ada yang dihapus/is);
    assert.doesNotMatch(String(failed.job.error), /toko/);
    assert.match(String(failed.job.error), /arsip \(pencadangan gagal\)/);
    assert.ok(present() && isRegistered(env.paths, "arsip"));
    assert.ok(fs.existsSync(spacePaths(env.paths, budi).backupConfig));

    // Part of the data that could not be read is not a backup of it.
    storage.down.clear();
    fs.symlinkSync("/etc/hostname", path.join(appPaths(env.paths, "toko").shared, "data", "luar.txt"));
    await ship("toko", undefined, { port: 4301, backup: ["data/luar.txt"], domains: ["toko.example.org"] }).catch(() => {});
    await done("space-unfreeze", budi);
    await ship("toko", undefined, { port: 4301, backup: ["data/luar.txt"], domains: ["toko.example.org"] });
    assert.match(String((await job("space-remove", budi, { s3: storage.s3 })).job.error), /toko.*tidak ada yang dihapus/is);
    assert.ok(present());
    await done("space-unfreeze", budi);
    await ship("toko", undefined, { port: 4301, backup: ["data/isi.txt"], domains: ["toko.example.org"] });
    fs.rmSync(path.join(appPaths(env.paths, "toko").shared, "data", "luar.txt")); // a link is in the backup only when it is declared

    // Files of an app that never declared anything to back up.
    fs.mkdirSync(path.join(appPaths(env.paths, "calon").shared, "data"), { recursive: true });
    fs.writeFileSync(path.join(appPaths(env.paths, "calon").shared, "data", "foto.jpg"), "foto");
    assert.match(String((await job("space-remove", budi, { s3: storage.s3 })).job.error), /calon.*tidak ada yang dihapus/is);
    assert.ok(present());
    fs.rmSync(path.join(appPaths(env.paths, "calon").shared, "data"), { recursive: true });

    storage.stored.length = 0;
    /** What was stored at the moment the first app loses its user. @type {string[] | null} */
    let first = null;
    const { log } = await done("space-remove", budi, { s3: storage.s3, runHook: (cmd) => void (cmd === "userdel" && (first ??= [...storage.stored])) });
    for (const name of ["toko", "arsip"]) assert.ok(String(first).includes(`/${name}/`), `${name} first`);
    for (const key of storage.stored) assert.ok(storage.of(`bucket-${budi}`).has(key), "backups are not deleted");
    assert.match(log, /cadangan.*tidak dihapus/i);
    assert.ok(!present());

    // With withoutBackup neither the storage nor a backup is needed.
    await done("space-remove", sari, { withoutBackup: true, s3: storage.s3 });
    assert.equal(storage.of(`bucket-${sari}`).size, 0);
    assert.deepEqual(readSpaces(env.paths).map(({ id }) => id), ["main"]);
  });

  /** @type {[string, RegExp, () => void | Promise<void>, boolean?][]} */
  const leftOut = [
    ["a path in backup that does not exist", /toko \(berkas yang tidak termasuk cadangan\)/, () => fs.renameSync(inData("isi.txt"), inData("isi2.txt"))],
    ["a folder that backup does not name", /toko \(berkas yang tidak termasuk cadangan\)/, () => {
      fs.mkdirSync(path.join(appPaths(env.paths, "toko").shared, "uploads"));
      fs.writeFileSync(path.join(appPaths(env.paths, "toko").shared, "uploads", "foto.jpg"), "foto");
    }],
    ["the data that a restore set aside", /toko \(berkas yang tidak termasuk cadangan\)/, () => fs.writeFileSync(inData("isi.txt.sebelum-restore-2026-11-24T10-00-00-000Z"), "lama")],
    ["a link that leads out of a folder that backup does name", /toko \(berkas yang tidak termasuk cadangan\)/, async () => {
      await ship("toko", undefined, { port: 4301, backup: ["data"], domains: ["toko.example.org"] });
      fs.symlinkSync("/etc/hostname", inData("luar.txt"));
    }],
    ["variables, when the backups do not have them", /toko \(variabel\)/, () => fs.writeFileSync(appPaths(env.paths, "toko").env, "KUNCI_X=abc123\n"), false],
    ["variables of a site without a backup", /brosur \(variabel\)/, () => fs.writeFileSync(appPaths(env.paths, "brosur").env, "KUNCI_X=abc123\n")],
    ["both", /toko \(berkas yang tidak termasuk cadangan, variabel\)/, () => {
      fs.writeFileSync(inData("lain.txt"), "x");
      fs.writeFileSync(appPaths(env.paths, "toko").env, "KUNCI_X=abc123\n");
    }, false],
  ];
  const inData = (/** @type {string} */ name) => path.join(appPaths(env.paths, "toko").shared, "data", name);
  for (const [what, words, change, includeEnv] of leftOut) {
    it(`the last backup does not have everything, so nothing is deleted: ${what}`, async () => {
      await people();
      const storage = buckets();
      connectBackup(budi, includeEnv);
      await change();
      const before = tree(env.paths.apps);
      const { job: refused, log } = await job("space-remove", budi, { s3: storage.s3 });
      assert.match(String(refused.error), words);
      assert.match(String(refused.error), /tanpa cadangan terakhir.*tidak ada yang dihapus/is);
      assert.doesNotMatch(`${refused.error} ${log}`, /KUNCI_X|uploads|isi2|data\/|Cadangan terakhir selesai/);
      assert.deepEqual(tree(env.paths.apps), before);
      await done("space-remove", budi, { withoutBackup: true });
    });
  }

  it("what is made again by itself does not stop a removal", async () => {
    await people();
    const storage = buckets();
    connectBackup(budi);
    await ship("web", budi, { type: "php", port: 4307, shared: ["storage"], backup: ["storage/app"] });
    // A declared file the app never made, a database with its side files, and a socket.
    await ship("toko", undefined, { port: 4301, workers: WORKERS, shared: ["data"], backup: ["data/isi.txt", "data/app.db", "data/nanti.txt"], domains: ["toko.example.org"] });
    const db = new DatabaseSync(inData("app.db"));
    db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)");
    db.close();
    for (const suffix of ["-wal", "-shm"]) fs.writeFileSync(inData(`app.db${suffix}`), "");
    spawnSync("mkfifo", [inData("pipa")]);
    const web = appPaths(env.paths, "web").shared;
    const made = [".frankenphp/caddy/autosave.json", "storage/framework/views/a.php", "storage/framework/cache/data/x", "storage/framework/sessions/y", "storage/logs/laravel.log"];
    for (const file of [...made, "storage/app/public/foto.jpg"]) {
      fs.mkdirSync(path.dirname(path.join(web, file)), { recursive: true });
      fs.writeFileSync(path.join(web, file), "x");
    }
    // The same names mean nothing in an app that is not PHP.
    fs.mkdirSync(path.join(appPaths(env.paths, "toko").shared, "storage", "logs"), { recursive: true });
    fs.writeFileSync(path.join(appPaths(env.paths, "toko").shared, "storage", "logs", "x"), "x");
    const refused = await job("space-remove", budi, { s3: storage.s3 });
    assert.match(String(refused.job.error), /: toko \(berkas yang tidak termasuk cadangan\)\./);
    fs.rmSync(path.join(appPaths(env.paths, "toko").shared, "storage"), { recursive: true });
    const { log } = await done("space-remove", budi, { s3: storage.s3 });
    assert.match(log, /Cadangan terakhir selesai/);
    assert.ok(storage.stored.some((key) => key.includes("/web/")));
  });

  it("nested shared folders: covered by a backup of the folder, logs of Laravel are made again, a neighbour is not covered", async () => {
    await people();
    const storage = buckets();
    connectBackup(budi);
    await ship("web", budi, { type: "php", port: 4307, shared: ["storage/logs", "storage/framework", "public/uploads", "public/uploads2"], backup: ["public/uploads"] });
    const { shared } = appPaths(env.paths, "web");
    const put = (/** @type {string} */ file) => {
      fs.mkdirSync(path.dirname(path.join(shared, file)), { recursive: true });
      fs.writeFileSync(path.join(shared, file), "x");
    };
    for (const file of ["storage/logs/laravel.log", "storage/framework/views/a.php", "public/uploads/2024/foto.jpg"]) put(file);
    for (const file of ["public/uploads2/foto.jpg", "storage/framework/lain/x"]) {
      put(file);
      const { job: refused } = await job("space-remove", budi, { s3: storage.s3 });
      assert.match(String(refused.error), /: web \(berkas yang tidak termasuk cadangan\)\./, file);
      fs.rmSync(path.join(shared, file));
    }
    await done("space-remove", budi, { s3: storage.s3 });
    assert.equal(fs.existsSync(appPaths(env.paths, "web").dir), false);
  });

  it("what an app of its own makes in those folders is data: without artisan, without a release, and always a database", async () => {
    await people();
    const storage = buckets();
    connectBackup(budi);
    const web = appPaths(env.paths, "web");
    const put = (/** @type {string} */ file) => {
      fs.mkdirSync(path.dirname(path.join(web.shared, file)), { recursive: true });
      fs.writeFileSync(path.join(web.shared, file), "x");
    };
    const refused = async (/** @type {string} */ what) => {
      const { job: failed } = await job("space-remove", budi, { s3: storage.s3 });
      assert.match(String(failed.error), /: web \(berkas yang tidak termasuk cadangan\)\. .*tidak ada yang dihapus/is, what);
    };
    const over = { type: "php", port: 4307, shared: ["storage"], backup: ["storage/app"] };
    const { ctx } = systemFor();
    createAppAccount(ctx, "web", { space: budi });
    const plain = makeArchive(env.root, phpManifest("web", { ...over, package: ["public"] }), { "public/index.php": "<?php" });
    await deploy({ ...ctx, name: "web", sha: "abcdef97", archive: plain, dns: false });
    put("storage/app/foto.jpg");
    for (const file of ["storage/logs/pesanan.csv", "storage/framework/cache/x", "storage/framework/views/x", "storage/framework/sessions/x"]) {
      put(file);
      await refused(file);
      fs.rmSync(path.join(web.shared, file));
    }
    await done("space-unfreeze", budi);

    await ship("web", undefined, over);
    put("storage/logs/laravel.log");
    for (const file of ["storage/framework/cache/antrean.sqlite", ".frankenphp/x.db"]) {
      put(file);
      fs.rmSync(path.join(web.shared, file));
      const db = new DatabaseSync(path.join(web.shared, file));
      db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)");
      db.close();
      await refused(file);
      fs.rmSync(path.join(web.shared, file));
    }
    // One whose name cannot be opened may be one too.
    const odd = Buffer.concat([Buffer.from(path.join(web.shared, "storage/logs/caf")), Buffer.from([0xe9])]);
    fs.writeFileSync(odd, "x");
    await refused("a name that is not UTF-8");
    fs.rmSync(odd);
    put(".frankenphp/caddy/autosave.json");
    const current = fs.readlinkSync(web.current);
    fs.rmSync(web.current);
    fs.renameSync(path.join(web.shared, "storage"), path.join(env.root, "storage"));
    await refused("no release");
    fs.renameSync(path.join(env.root, "storage"), path.join(web.shared, "storage"));
    fs.symlinkSync(current, web.current);
    await done("space-remove", budi, { s3: storage.s3 });
  });

  it("DNS records that stay because the zone points to another server are named too", async () => {
    await people();
    connectDns(budi);
    const zone = { id: "z1", name: "example.org", status: "active" };
    const record = { id: "r1", type: "CNAME", name: "toko.example.org", content: "origin.example.org", comment: "shiplite: app toko", proxied: true };
    const deleteRecord = mock.fn();
    const cloudflare = () => ({ listZones: async () => [zone], listRecords: async (/** @type {any} */ _zone, /** @type {any} */ { comment }) => (comment === record.comment ? [record] : []), deleteRecord });
    const { log } = await done("space-remove", budi, { withoutBackup: true, cloudflare });
    assert.equal(deleteRecord.mock.callCount(), 0);
    assert.deepEqual(log.split("\n").filter((line) => line.startsWith("!") && line.includes("DNS")).length, 1, log);
    assert.match(log, /^! .*DNS.*toko.*Cloudflare.*"shiplite: app toko"/m);
  });

  it("no variable changes while the space is being removed, so none is missing from the last backup", async () => {
    await people();
    const storage = buckets();
    connectBackup(budi);
    const { env: file } = appPaths(env.paths, "toko");
    fs.writeFileSync(file, "A=1\n");
    /** @type {string[]} */
    let answers = [];
    /** Every way to change a variable. */
    const change = async () => {
      const given = [];
      for (const req of [{ op: "env-set", key: "B", value: "nilai" }, { op: "env-unset", key: "A" }, { op: "env-set-many", values: { B: "nilai" } }]) {
        given.push(String((await call({ name: "toko", spaces: [budi], actor: "budi", ...req })).response.error));
      }
      for (const argv of [["env-set", "toko", "B"], ["env-unset", "toko", "A"], ["env", "toko"]]) {
        const { ctx, fake } = systemFor();
        const code = await main(argv, { ...ctx, readSecret: async () => "nilai", edit: (/** @type {string} */ draft) => fs.writeFileSync(draft, "B=nilai\n") });
        given.push(`${code} ${fake.logs.join("\n")}`);
      }
      return given;
    };
    const s3 = (/** @type {any} */ options) => {
      const client = storage.s3(options);
      return { ...client, putObject: async (/** @type {string} */ key, /** @type {Buffer} */ body) => {
        await client.putObject(key, body);
        if (key.includes("/toko/")) answers = await change();
      } };
    };
    // It fails afterwards, so that the app is still there.
    fs.writeFileSync(appPaths(env.paths, "brosur").env, "A=1\n");
    assert.equal((await job("space-remove", budi, { s3 })).job.status, "failed");
    assert.equal(answers.length, 6);
    for (const [i, answer] of answers.entries()) assert.match(answer, i === 2 ? FROZEN : /sedang dihapus/, String(i));
    assert.equal(fs.readFileSync(file, "utf8"), "A=1\n");
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((entry) => entry.startsWith(".env.")), []);
    // Only while it runs.
    const after = await change();
    for (const i of [0, 1]) assert.equal(after[i], "undefined");
    assert.match(String(after[3]), /^0 /);
  });

  it("DNS records that cannot be removed are named per app, with what to do; the removal goes on", async () => {
    await people();
    connectDns(budi);
    const cloudflare = () => ({ listZones: async () => { throw new CloudflareError("Invalid API Token token-x"); } });
    const { log, fake } = await done("space-remove", budi, { withoutBackup: true, cloudflare });
    assert.match(log, /^! .*DNS.*toko.*Cloudflare.*"shiplite: app toko"/m);
    assert.match(log, /^! .*DNS.*brosur/m);
    assert.doesNotMatch(fake.logs.join("\n"), /dns-sync/, "that app is gone");
    assert.equal(readSpaces(env.paths).some(({ id }) => id === budi), false);
  });

  it("remove deletes apps, connections, stored state, slice and files of that space only", async () => {
    await people();
    const zones = { zones: [{ id: "z-b", name: "example.org", status: "active" }] };
    const cf = fakeCloudflare(/** @type {any} */ (zones));
    const storage = buckets();
    for (const id of [budi, sari]) {
      connectBackup(id);
      connectDns(id);
      connectGithub(id);
    }
    await registerApp({ paths: env.paths, sys: fakeSystem(server.options).sys }, "pesan", { space: budi, port: 4306 });
    await ship("pesan", budi, { port: 4306, domains: ["pesan.example.org"] }, { cloudflare: cf.factory });
    cf.records.push({ id: "milik-budi", zoneId: "z-b", type: "A", name: "sendiri.example.org", content: "203.0.113.99", proxied: false, comment: null });
    assert.ok(cf.records.some(({ name }) => name === "pesan.example.org"));
    writeAppOrigin(env.paths, "pesan", { language: "node", repo: { id: 7, fullName: "contoh/pesan" } });
    writeSetupRecord(env.paths, "pesan", { repo: 7, commits: [], secretsAt: null, stored: ["DEPLOY_SSH_KEY"], mayReplace: false });
    const github = fakeGithub({ now: () => new Date("2026-11-24T10:00:00.000Z"), installations: [fakeInstallation([fakeRepo(7, "contoh/pesan")])] });
    const { secrets } = github.contents(7);
    for (const name of ["DEPLOY_SSH_KEY", "LAIN"]) secrets.set(name, { encrypted_value: "x", key_id: "x" });

    // A folder that an app removed without its data left behind, one of another space, and a mode without an app.
    const { ctx } = systemFor();
    for (const [name, space] of [["lama", budi], ["tetap", sari]]) {
      createAppAccount(ctx, /** @type {string} */ (name), { space });
      keepSpace(env.paths, /** @type {string} */ (name));
      fs.rmSync(appPaths(env.paths, /** @type {string} */ (name)).registration);
    }
    await setDnsMode(inSpace(ctx, budi), "nanti.example.org", "manual");
    await allowDomain(ctx, "boleh.example.com", budi);
    const command = await call({ op: "job-start", type: "app-exec", name: "toko", args: { command: "ls" }, spaces: [budi], actor: "budi" });
    await run(command.response.data.id);
    const secretFiles = tree(path.join(env.paths.spacesDir, sari));
    const others = () => Object.fromEntries(Object.entries(tree()).filter(([file]) => /\/(?:blog|utama|tetap)(?:\/|\.caddy)|app@(?:blog|utama)/.test(file)));
    const kept = others();
    const otherUsers = ["app-blog", "app-tetap", "app-utama"];

    const { log, fake } = await done("space-remove", budi, { s3: storage.s3, cloudflare: cf.factory, fetch: github.fetch });
    assert.deepEqual(readSpaces(env.paths).map(({ id }) => id), ["main", sari]);
    const file = JSON.parse(fs.readFileSync(env.paths.spaces, "utf8"));
    assert.ok(file.usedIds.includes(budi), "never used again");
    assert.doesNotMatch(JSON.stringify(file.spaces), /boleh/);
    assert.deepEqual(fs.readdirSync(env.paths.apps).sort(), ["blog", "tetap", "utama"]);
    assert.deepEqual([...server.users].sort(), otherUsers);
    for (const dir of [env.paths.spacesDir, env.paths.spacesState]) assert.equal(fs.existsSync(path.join(dir, budi)), false, dir);
    assert.equal(fs.existsSync(path.join(env.paths.systemdDir, sliceName(budi))), false);
    assert.ok(fs.existsSync(path.join(env.paths.systemdDir, sliceName(sari))));
    assert.deepEqual(fs.readdirSync(env.paths.systemdDir).filter((name) => /toko|pesan|brosur/.test(name)), []);
    assert.deepEqual([...server.sites.keys()].sort(), ["blog", "utama"]);
    assert.doesNotMatch(fs.readFileSync(env.paths.deployAuthorizedKeys, "utf8"), /pesan/);
    assert.equal(fs.existsSync(path.join(env.paths.jobs, command.response.data.id)), false, "what its commands printed");
    // The mode stays, as after removing an app, but it is nobody's: not main's.
    assert.equal(readDnsModes(env.paths)["nanti.example.org"], "manual");
    assert.equal(modeSpaces(context())("nanti.example.org"), null);
    // Of the others nothing changed.
    assert.deepEqual(others(), kept);
    assert.deepEqual(tree(path.join(env.paths.spacesDir, sari)), secretFiles);
    assert.deepEqual(server.running(), OTHER_UNITS);
    // Outside the server: Shiplite's own records and secrets go, the person's stay.
    assert.deepEqual(cf.records.filter(({ name }) => /pesan|sendiri/.test(name)).map(({ name }) => name), ["sendiri.example.org"]);
    assert.deepEqual([...secrets.keys()], ["LAIN"]);
    assert.match(fake.logs.join("\n"), /menghapus secret DEPLOY_SSH_KEY.*contoh\/pesan.*pengelola/);
    assert.match(log, /DNS.*cadangan.*repositori.*GitHub App.*tidak dihapus/is);
    // Another space may use the names; nothing of the old apps is there.
    await registerApp({ paths: env.paths, sys: fakeSystem(server.options).sys }, "toko", { space: sari });
    const old = await call({ op: "job-list", spaces: [sari] });
    assert.deepEqual(old.response.data, []);
    assert.deepEqual(await checks(), []);
  });

  it("repository secrets that cannot be removed are only noted", async () => {
    await people();
    connectGithub(budi);
    writeAppOrigin(env.paths, "toko", { language: "node", repo: { id: 7, fullName: "contoh/toko" } });
    writeSetupRecord(env.paths, "toko", { repo: 7, commits: [], secretsAt: null, stored: ["DEPLOY_SSH_KEY"], mayReplace: false });
    const { log } = await done("space-remove", budi, { withoutBackup: true });
    assert.match(log, /! .*secret.*toko/i);
    assert.equal(readSpaces(env.paths).some(({ id }) => id === budi), false);
  });

  it("refused while something is unclear: an app or a folder without a known space", async () => {
    await people();
    const { registration } = appPaths(env.paths, "blog");
    const text = fs.readFileSync(registration, "utf8");
    fs.writeFileSync(registration, '{"space":"szzzzz"}');
    const app = await job("space-remove", budi, { withoutBackup: true });
    assert.match(String(app.job.error), /blog.*tidak ada yang dihapus/is);
    fs.writeFileSync(registration, text);
    fs.mkdirSync(path.join(env.paths.apps, "lama"));
    fs.writeFileSync(appPaths(env.paths, "lama").state, "{rusak");
    const folder = await job("space-remove", budi, { withoutBackup: true });
    assert.match(String(folder.job.error), /lama.*tidak ada yang dihapus/is);
    for (const name of ["toko", "brosur", "calon", "blog"]) assert.ok(isRegistered(env.paths, name), name);
    fs.rmSync(path.join(env.paths.apps, "lama"), { recursive: true });
    // The data of an app that was removed without it was never in the last backup.
    const storage = buckets();
    connectBackup(budi);
    createAppAccount(systemFor().ctx, "bekas", { space: budi });
    keepSpace(env.paths, "bekas");
    fs.rmSync(appPaths(env.paths, "bekas").registration);
    fs.writeFileSync(path.join(appPaths(env.paths, "bekas").shared, "foto.jpg"), "foto");
    const left = await job("space-remove", budi, { s3: storage.s3 });
    assert.match(String(left.job.error), /bekas.*tidak ada yang dihapus/is);
    await done("space-remove", budi, { withoutBackup: true });
    assert.equal(fs.existsSync(path.join(env.paths.apps, "bekas")), false);
  });

  /** @type {import("../lib/databases.js").Connection} */
  const OWN = { engine: "postgres", host: "127.0.0.1", port: 5432, database: "arsip", user: "u_aaaabbbbcccc", password: "sandi", tls: "off", ca: null, options: "" };
  /** @returns {import("../lib/databases.js").Database} */
  const record = (over = {}) => ({ id: "dtoko0001", name: "arsip", origin: "created", connection: OWN, backup: false, connectionLimit: 15, createdAt: "2026-12-24T00:00:00.000Z", links: [], previous: [], pending: null, ...over });
  /** PostgreSQL with the database arsip, linked to toko, and one of somebody else that is on the list too. */
  async function withDatabases() {
    await people();
    const world = emptyWorld();
    Object.assign(world, { databases: { arsip: { owner: OWN.user, tables: 2 } }, users: { [OWN.user]: { password: OWN.password, limit: 15 } } });
    const postgres = fakeServer(env.paths, () => world);
    const own = inSpace(context(), budi);
    const link = { app: "toko", variables: [{ name: "DB_DATABASE", part: /** @type {const} */ ("database") }] };
    const outside = record({ id: "dluar0001", name: "luar", origin: "connected", connection: { ...OWN, host: "db.example.test", database: "luar" }, connectionLimit: null });
    await updateDatabases(own, () => [record({ links: [link] }), outside]);
    /** @type {string | null} */
    let trouble = null;
    const dumps = {
      databaseSize: async () => 1024,
      dumpDatabase: async (/** @type {unknown} */ _ctx, /** @type {string} */ _space, /** @type {unknown} */ _connection, /** @type {string} */ file) => {
        if (trouble !== null) throw new Error(trouble);
        fs.writeFileSync(file, "isi");
        return { bytes: 3, tables: 2, warnings: [], format: "pg-archive", server: { product: "postgres", version: "16.4" } };
      },
    };
    const runHook = (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {any} */ opts) => (cmd === "systemctl" ? undefined : postgres.run(cmd, args, opts?.input ?? ""));
    return { world, own, extra: /** @type {any} */ ({ dumps, runHook }), fail: (/** @type {string | null} */ why) => (trouble = why) };
  }

  it("its databases get a last backup, also when they have none otherwise, and go after the apps", async () => {
    const { world, extra } = await withDatabases();
    const storage = buckets();
    connectBackup(budi);
    const { log } = await done("space-remove", budi, { ...extra, s3: storage.s3 });
    const keys = storage.stored.filter((key) => key.includes("/databases/"));
    assert.deepEqual([keys.length, keys[0]?.includes("/databases/dtoko0001/")], [1, true]);
    assert.deepEqual([world.databases, world.users], [{}, {}]);
    assert.match(log, /toko beserta datanya dihapus[^]*database luar dikeluarkan dari daftar; isinya tidak dihapus[^]*database arsip beserta isinya dihapus/);
    assert.equal(fs.existsSync(path.join(env.paths.spacesDir, budi)), false);
  });

  it("nothing is deleted when the last backup of a database fails or cannot be made; without a backup it goes on", async () => {
    const { world, own, extra, fail } = await withDatabases();
    const storage = buckets();
    const untouched = () => {
      for (const name of ["toko", "brosur", "calon"]) assert.ok(isRegistered(env.paths, name), name);
      assert.deepEqual([Object.keys(world.databases), readDatabases(own.paths).length], [["arsip"], 2]);
    };
    const without = await job("space-remove", budi, { ...extra, s3: storage.s3 });
    assert.match(String(without.job.error), /Penyimpanan cadangan ruang ini belum diatur/);
    untouched();
    connectBackup(budi);
    fail("/etc/rahasia tidak dapat dibaca");
    const failed = await job("space-remove", budi, { ...extra, s3: storage.s3 });
    assert.match(String(failed.job.error), /Cadangan terakhir gagal[^:]*: database arsip \(pencadangan gagal\)\./);
    untouched();
    await done("space-remove", budi, { ...extra, withoutBackup: true });
    assert.deepEqual([world.databases, fs.existsSync(own.paths.databases)], [{}, false]);
  });

  it("nothing is deleted when a record of another space uses its database; its own connected ones do not count", async () => {
    const { world, own, extra } = await withDatabases();
    const elsewhere = inSpace(context(), sari);
    const same = record({ id: "dsama0001", name: "salinan", origin: "connected", connection: { ...OWN, host: "db.example.test" }, connectionLimit: null });
    await updateDatabases(own, (databases) => [...databases, same]);
    await updateDatabases(elsewhere, () => [{ ...same, id: "dlain0001" }]);
    // Its name in the list is all that a manager is told; what it is called on the server goes to the journal.
    await updateDatabases(own, (databases) => databases.map((item) => (item.origin === "created" ? { ...item, name: "Arsip lama" } : item)));
    const refused = await job("space-remove", budi, { ...extra, withoutBackup: true });
    assert.match(String(refused.job.error), /^Database "Arsip lama" masih dipakai melalui koneksi lain .*journalctl.* Tidak ada yang dihapus\.$/);
    assert.ok(!`${refused.job.error}${refused.log}`.includes('"arsip"'));
    assert.ok(refused.fake.logs.some((line) => line.includes('database "arsip" masih dipakai melalui koneksi lain')), refused.fake.logs.join("\n"));
    for (const name of ["toko", "brosur", "calon"]) assert.ok(isRegistered(env.paths, name), name);
    assert.deepEqual([Object.keys(world.databases), readDatabases(own.paths).length, isFrozen(budi)], [["arsip"], 3, false], "not even frozen");
    // Made while the last backup ran.
    await updateDatabases(elsewhere, () => []);
    connectBackup(budi);
    const { dumpDatabase } = extra.dumps;
    const dumps = {
      ...extra.dumps,
      dumpDatabase: async (/** @type {any[]} */ ...args) => {
        await updateDatabases(elsewhere, () => [{ ...same, id: "dlain0001" }]);
        return dumpDatabase(...args);
      },
    };
    const late = await job("space-remove", budi, { ...extra, dumps, s3: buckets().s3 });
    assert.match(String(late.job.error), /"Arsip lama" masih dipakai melalui koneksi lain/);
    for (const name of ["toko", "brosur", "calon"]) assert.ok(isRegistered(env.paths, name), name);
    // A list that cannot be read may hold one.
    fs.writeFileSync(elsewhere.paths.databases, "{rusak");
    assert.match(String((await job("space-remove", budi, { ...extra, withoutBackup: true })).job.error), /^Database "Arsip lama" .*tidak dapat dipastikan.* Tidak ada yang dihapus/);
    fs.rmSync(elsewhere.paths.databases);
    // Who only knows its names, not its password, keeps nothing.
    await updateDatabases(elsewhere, () => [{ ...same, id: "dlain0001", connection: { ...same.connection, password: "tebakan" } }]);
    await done("space-remove", budi, { ...extra, withoutBackup: true });
    assert.deepEqual([world.databases, fs.existsSync(own.paths.databases)], [{}, false]);
  });

  it("a space with only databases needs its backup too", async () => {
    const { own, extra } = await withDatabases();
    const { response } = await call({ op: "job-start", type: "app-remove", name: "toko", args: { purge: true }, spaces: [budi] });
    assert.equal((await run(response.data.id, extra)).job.status, "ok");
    assert.deepEqual(readDatabases(own.paths)[0]?.links, []);
    assert.match(String((await job("space-remove", budi, extra)).job.error), /Penyimpanan cadangan ruang ini belum diatur/);
  });

  it("a server that does not drop a database: the space stays, and the next attempt finishes it", async () => {
    const { world, own, extra } = await withDatabases();
    const busy = { ...extra, runHook: (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {any} */ opts) => (opts?.input?.includes("DROP DATABASE") ? { status: 1, stdout: "", stderr: "ERROR: busy" } : extra.runHook(cmd, args, opts)) };
    const halfway = await job("space-remove", budi, { ...busy, withoutBackup: true });
    assert.match(String(halfway.job.error), /Database ini belum terhapus: arsip\. Pastikan layanan database berjalan\..*sekali lagi/is);
    assert.deepEqual([appsOf(env.paths, budi), readDatabases(own.paths).map(({ name }) => name)], [[], ["arsip"]]);
    assert.ok(readSpaces(env.paths).some(({ id }) => id === budi));
    await done("space-remove", budi, { ...extra, withoutBackup: true });
    assert.deepEqual([world.databases, readSpaces(env.paths).some(({ id }) => id === budi)], [{}, false]);
  });

  it("refused while the space has a database that the server keeps; one that was cut off is cleaned up first", async () => {
    const { world, own, extra } = await withDatabases();
    const pending = { ...OWN, maker: null };
    // It is for its members to decide about.
    await updateDatabases(own, () => [record({ pending: { ...pending, kept: "alasan" } })]);
    const refused = await call(request("space-remove", budi, true));
    assert.match(String(refused.response.error), /masih memiliki database yang tidak dapat dihapus oleh Shiplite: .*arsip.*menghapus atau melupakannya/);
    // Kept after the job was accepted: nothing is deleted either.
    await updateDatabases(own, () => []);
    const { response } = await call(request("space-remove", budi, true));
    await updateDatabases(own, () => [record({ pending: { ...pending, kept: "alasan" } })]);
    const late = await run(response.data.id, extra);
    assert.match(String(late.job.error), /masih memiliki database/);
    for (const name of ["toko", "brosur", "calon"]) assert.ok(isRegistered(env.paths, name), name);
    await updateDatabases(own, () => [record({ pending })]);
    world.databases.arsip = { owner: OWN.user, tables: 0 };
    await done("space-remove", budi, { ...extra, withoutBackup: true });
    assert.equal(fs.existsSync(own.paths.databases), false);
  });

  it("a removal that began cannot be unfrozen, is reported, and finishes when it runs again", async () => {
    await people();
    const stuck = { status: 1, stdout: "", stderr: "Transport endpoint is not connected" };
    let reloads = 0;
    /** After the first app is gone Caddy does not answer any more. @param {string} cmd @param {string[]} args */
    const runHook = (cmd, args) => {
      if (cmd === "userdel") reloads += 1;
      return cmd === "systemctl" && args[0] === "reload" && reloads > 0 ? stuck : undefined;
    };
    const halfway = await job("space-remove", budi, { withoutBackup: true, runHook });
    assert.equal(halfway.job.status, "failed");
    assert.match(String(halfway.job.error), /sekali lagi/);
    assert.match(String((await call(request("space-unfreeze", budi))).response.error), /penghapusan.*sudah dimulai/i);
    const [check] = await checks();
    assert.deepEqual([check?.status, /Penghapusan.*Budi.*belum selesai/.test(String(check?.label))], ["warn", true]);
    assert.match(String(check?.fix), /hapus/i);
    // The answer about backups is asked again.
    assert.match(String((await job("space-remove", budi)).job.error), /penyimpanan cadangan/i);
    await done("space-remove", budi, { withoutBackup: true });
    assert.deepEqual(appsOf(env.paths, sari), ["blog"]);
    assert.deepEqual(await checks(), []);
  });
});

describe("what turns up during a removal", () => {
  it("the nightly backup goes on when a space is removed while it works", async () => {
    await people();
    const storage = buckets();
    for (const id of [budi, sari]) connectBackup(id);
    /** @type {string | null} */
    let gone = null;
    const s3 = (/** @type {{ bucket: string }} */ config) => {
      if (gone === null) {
        gone = config.bucket === `bucket-${budi}` ? sari : budi;
        const file = JSON.parse(fs.readFileSync(env.paths.spaces, "utf8"));
        fs.writeFileSync(env.paths.spaces, JSON.stringify({ ...file, spaces: file.spaces.filter((/** @type {any} */ space) => space.id !== gone) }));
      }
      return storage.s3(config);
    };
    const { ctx } = systemFor({ s3 });
    await backupAllSpaces(ctx, { waitMs: 0 });
    assert.ok(gone !== null && storage.of(`bucket-${gone}`).size === 0);
    assert.ok(storage.of(`bucket-${gone === budi ? sari : budi}`).size > 0);
  });

  it("an app that appears before the entry goes stops the removal; running it again finishes it", async () => {
    await people();
    const { ctx } = systemFor();
    const late = await job("space-remove", budi, {
      withoutBackup: true,
      runHook: (cmd, args) => {
        const gone = !fs.existsSync(path.join(env.paths.systemdDir, sliceName(budi)));
        if (cmd === "systemctl" && args[0] === "daemon-reload" && gone && !isRegistered(env.paths, "baru")) createAppAccount(ctx, "baru", { space: budi });
        return undefined;
      },
    });
    assert.match(String(late.job.error), /masih berisi baru.*sekali lagi/);
    assert.ok(readSpaces(env.paths).some(({ id }) => id === budi));
    await done("space-remove", budi, { withoutBackup: true });
    assert.deepEqual(fs.readdirSync(env.paths.apps).sort(), ["blog", "utama"]);
  });

  it("a folder that an interrupted purge set aside goes with its space, and only with that one", async () => {
    await people();
    const { ctx } = systemFor();
    for (const [name, space] of [["bekas", budi], ["lain", sari]]) {
      const app = appPaths(env.paths, String(name));
      createAppAccount(ctx, String(name), { space });
      keepSpace(env.paths, String(name));
      fs.rmSync(app.registration);
      fs.renameSync(app.dir, path.join(env.paths.apps, `.hapus-${name}-0a1b2c3d`));
    }
    await done("space-remove", budi, { withoutBackup: true });
    assert.deepEqual(fs.readdirSync(env.paths.apps).sort(), [".hapus-lain-0a1b2c3d", "blog", "utama"]);
  });

  it("a folder set aside whose owner is not known is reported, and never deleted", async () => {
    await people();
    const folder = path.join(env.paths.apps, ".hapus-bekas-0a1b2c3d");
    fs.mkdirSync(path.join(folder, "shared"), { recursive: true });
    fs.writeFileSync(path.join(folder, "shared", "foto.jpg"), "foto");
    const [check, ...more] = await checks();
    assert.deepEqual(more, []);
    assert.equal(check?.status, "warn");
    assert.match(`${check?.label} ${check?.fix}`, /bekas.*\.hapus-bekas-0a1b2c3d/);
    await done("space-remove", budi, { withoutBackup: true });
    assert.ok(fs.existsSync(path.join(folder, "shared", "foto.jpg")));
    assert.equal((await checks()).length, 1);
  });

  it("a folder without an app whose owner cannot be determined is reported, with what to do about the refused removal", async () => {
    await people();
    const { dir, state } = appPaths(env.paths, "lama");
    fs.mkdirSync(dir);
    for (const text of ["{rusak", '{"space":"szzzzz"}']) {
      fs.writeFileSync(state, text);
      assert.match(String((await job("space-remove", budi, { withoutBackup: true })).job.error), /lama.*shiplite check/);
      const [check, ...more] = await checks();
      assert.deepEqual(more, []);
      assert.equal(check?.status, "warn");
      assert.match(String(check?.label), /"lama"/);
      assert.ok(check?.fix?.includes(state) && check.fix.includes(`sudo rm -r ${dir}`), check?.fix);
    }
    fs.writeFileSync(state, JSON.stringify({ space: sari }));
    assert.deepEqual(await checks(), []);
    await done("space-remove", budi, { withoutBackup: true });
  });

  it("a folder that an interrupted purge left is named, except while something is deleting it", async () => {
    await people();
    const { ctx } = systemFor();
    createAppAccount(ctx, "bekas", { space: budi });
    keepSpace(env.paths, "bekas");
    const app = appPaths(env.paths, "bekas");
    fs.rmSync(app.registration);
    const folder = path.join(env.paths.apps, ".hapus-bekas-0a1b2c3d");
    fs.renameSync(app.dir, folder);
    const [check, ...more] = await checks();
    assert.deepEqual(more, []);
    assert.equal(check?.status, "warn");
    assert.match(`${check?.label} ${check?.fix}`, /"bekas".*sudo rm -r .*\.hapus-bekas-0a1b2c3d/);
    const free = holdLock(path.join(folder, path.basename(app.lock)), "remove");
    assert.deepEqual(await checks(), [], "its purge is busy");
    free();
    assert.equal((await checks()).length, 1);
    await freezeSpace(systemFor().ctx, budi);
    await startRemoving(context(), budi, ["bekas"], () => {});
    const during = await checks();
    assert.equal(during.length, 1);
    assert.match(String(during[0]?.label), /Penghapusan ruang/, "removing the space again deletes it");
  });

  it("a name that belongs to another space by now is left alone, also when only its folder is there", async () => {
    await people();
    await freezeSpace(systemFor().ctx, budi);
    // An earlier attempt may delete these two; both names were used again in sari since.
    await startRemoving(context(), budi, ["dipakai", "disimpan"], () => {});
    const { ctx } = systemFor();
    for (const name of ["dipakai", "disimpan"]) createAppAccount(ctx, name, { space: sari });
    keepSpace(env.paths, "disimpan");
    fs.rmSync(appPaths(env.paths, "disimpan").registration);
    await done("space-remove", budi, { withoutBackup: true });
    assert.deepEqual(fs.readdirSync(env.paths.apps).sort(), ["blog", "dipakai", "disimpan", "utama"]);
    for (const name of ["app-dipakai", "app-disimpan"]) assert.ok(server.users.has(name), name);
  });
});

describe("interrupted", () => {
  /** Files and state of the server, to start every round from the same point. */
  function save() {
    const copy = `${env.root}-copy`;
    fs.rmSync(copy, { recursive: true, force: true });
    fs.cpSync(env.root, copy, { recursive: true, verbatimSymlinks: true });
    const enabled = [...server.enabled];
    const running = server.running();
    const users = [...server.users];
    return {
      restore: () => {
        fs.rmSync(env.root, { recursive: true, force: true });
        fs.cpSync(copy, env.root, { recursive: true, verbatimSymlinks: true });
        server.reboot();
        for (const unit of server.running()) server.set(unit, "inactive");
        server.enabled.clear();
        for (const unit of enabled) server.enabled.add(unit);
        for (const unit of running) server.set(unit, "active");
        server.users.clear();
        for (const user of users) server.users.add(user);
      },
      drop: () => fs.rmSync(copy, { recursive: true, force: true }),
    };
  }

  it("interrupted freeze or remove: running it again finishes it", { timeout: 240_000 }, async () => {
    await ship("toko", budi, { port: 4301, workers: { kirim: WORKERS.kirim }, domains: ["toko.example.org"] });
    await ship("brosur", budi, { type: "static", domains: ["brosur.example.org"] });
    await ship("blog", sari, { port: 4302, domains: ["blog.example.net"] });
    await setDnsMode(inSpace(context(), budi), "toko.example.org", "manual");
    connectDns(budi);
    const cf = fakeCloudflare({ zones: [{ id: "z-b", name: "example.org", status: "active" }] });
    const cloudflare = { cloudflare: cf.factory };
    const enabled = [...server.enabled].sort();
    const running = server.running();
    const sites = [...server.sites].sort();
    const start = save();
    try {
      let stopAt = 1;
      for (; ; stopAt += 1) {
        start.restore();
        const { error, steps } = await dying(stopAt, (ctx) => freezeSpace(ctx, budi), cloudflare);
        if (error === null && steps < stopAt) break;
        // A frozen space where something still runs is reported.
        if (isFrozen(budi) && server.running().length > 1) assert.match(String((await checks(cloudflare))[0]?.label), /belum selesai/, `freeze ${stopAt}`);
        if (stopAt % 2 === 0) server.reboot();
        await freezeSpace(systemFor(cloudflare).ctx, budi);
        assert.deepEqual(server.running(), ["app@blog.service"], `freeze ${stopAt}`);
        for (const name of ["toko", "brosur"]) assert.match(String(server.sites.get(name)), /503/, `freeze ${stopAt}`);
        assert.deepEqual(await checks(cloudflare), [], `freeze ${stopAt}`);
        await unfreezeSpace(systemFor(cloudflare).ctx, budi);
        assert.deepEqual([server.running(), [...server.enabled].sort(), [...server.sites].sort()], [running, enabled, sites], `freeze ${stopAt}`);
      }
      assert.ok(stopAt > 10, `only ${stopAt} steps`);

      start.restore();
      await freezeSpace(systemFor(cloudflare).ctx, budi);
      const frozen = save();
      for (stopAt = 1; ; stopAt += 1) {
        frozen.restore();
        const { error, steps } = await dying(stopAt, (ctx) => unfreezeSpace(ctx, budi), cloudflare);
        if (error === null && steps < stopAt) break;
        if (isFrozen(budi)) {
          if (server.enabled.size > 1) assert.match(String((await checks(cloudflare))[0]?.label), /belum selesai/, `unfreeze ${stopAt}`);
          // Frozen again instead: what ran before is still known.
          if (stopAt % 2 === 0) await freezeSpace(systemFor(cloudflare).ctx, budi);
          await unfreezeSpace(systemFor(cloudflare).ctx, budi);
        }
        assert.deepEqual([server.running(), [...server.enabled].sort(), [...server.sites].sort()], [running, enabled, sites], `unfreeze ${stopAt}`);
      }
      assert.ok(stopAt > 10, `only ${stopAt} steps`);

      for (stopAt = 1; ; stopAt += 1) {
        frozen.restore();
        const { error, steps } = await dying(stopAt, (ctx) => removeSpace(ctx, budi, { withoutBackup: true }), cloudflare);
        assert.equal(ownerOf(env.paths, "blog"), sari);
        if (error === null && steps < stopAt) break;
        if (readSpaces(env.paths).some(({ id }) => id === budi)) await removeSpace(systemFor(cloudflare).ctx, budi, { withoutBackup: true });
        else await main(["space", "sync"], systemFor(cloudflare).ctx); // as every night: only the slice can be left
        assert.deepEqual(fs.readdirSync(env.paths.apps), ["blog"], `remove ${stopAt}`);
        assert.deepEqual([...server.users], ["app-blog"], `remove ${stopAt}`);
        assert.deepEqual(readSpaces(env.paths).map(({ id }) => id), ["main", sari], `remove ${stopAt}`);
        for (const dir of [env.paths.spacesDir, env.paths.spacesState]) assert.equal(fs.existsSync(path.join(dir, budi)), false, `remove ${stopAt}`);
        assert.equal(fs.existsSync(path.join(env.paths.systemdDir, sliceName(budi))), false, `remove ${stopAt}`);
        assert.deepEqual([[...server.sites.keys()], server.running()], [["blog"], ["app@blog.service"]], `remove ${stopAt}`);
        assert.equal(modeSpaces(context())("toko.example.org"), null, `remove ${stopAt}`);
        assert.deepEqual(await checks(cloudflare), [], `remove ${stopAt}`);
      }
      assert.ok(stopAt > 25, `only ${stopAt} steps`);
      assert.ok(cf.calls.length > 0, "the DNS records of its apps were looked for");
      frozen.drop();
    } finally {
      start.drop();
    }
  });
});

describe("the jobs", () => {
  it("only '*' starts and sees them; they clash with commands of that space, and with each other", async () => {
    await people();
    for (const type of ["space-freeze", "space-unfreeze", "space-remove"]) {
      for (const spaces of [[budi], ["main"], ["main", "panel"], [budi, sari], []]) {
        const { response } = await call({ ...request(type, budi), spaces });
        assert.match(String(response.error), /pengelola server/, `${type} ${JSON.stringify(spaces)}`);
      }
      assert.equal((await call({ ...request(type, budi), args: { space: budi, app: "x" } })).response.ok, false);
    }
    const exec = (/** @type {string} */ name, /** @type {string} */ space) => call({ op: "job-start", type: "app-exec", name, args: { command: "ls" }, spaces: [space], actor: "x" });
    // Freezing waits for nothing: not for a command of that space, not for the work of another one.
    const other = await exec("blog", sari);
    const own = await exec("toko", budi);
    assert.equal(own.response.error, undefined);
    connectBackup(sari);
    const heavy = await call({ op: "job-start", type: "backup-now", name: null, spaces: [sari], actor: "sari" });
    assert.equal(heavy.response.error, undefined);
    assert.match(String((await call(request("space-remove", budi))).response.error), /sedang (berjalan|mengerjakan)/);
    const { response, fake } = await call(request("space-freeze", budi));
    assert.equal(response.error, undefined);
    assert.deepEqual([response.data.space, response.data.target, "args" in response.data], [null, "Budi", false]);
    assert.match(fake.logs.join("\n"), new RegExp(`space-freeze Budi oleh pengelola: ${budi}`));
    for (const { response: started } of [other, own, heavy]) fs.rmSync(path.join(env.paths.jobs, started.data.id), { recursive: true });
    // And nothing waits for it, except work on this space and a move out of or into this one.
    const next = await call({ op: "job-start", type: "backup-now", name: null, spaces: [sari], actor: "sari" });
    assert.equal(next.response.error, undefined);
    fs.rmSync(path.join(env.paths.jobs, next.response.data.id), { recursive: true });
    for (const type of ["space-freeze", "space-remove"]) {
      assert.match(String((await call(request(type, budi))).response.error), /space-freeze/, type);
      const elsewhere = await call(request(type, sari));
      assert.equal(elsewhere.response.error, undefined, type);
      fs.rmSync(path.join(env.paths.jobs, elsewhere.response.data.id), { recursive: true });
    }
    const move = (/** @type {string} */ name, /** @type {string} */ to) => call({ op: "job-start", type: "app-move", name, args: { to }, spaces: [budi, sari, "main"], actor: "x" });
    for (const [name, to] of [["toko", sari], ["blog", budi]]) assert.match(String((await move(String(name), String(to))).response.error), /sedang mengerjakan hal lain/);
    const elsewhere = await move("blog", "main");
    assert.equal(elsewhere.response.error, undefined);
    fs.rmSync(path.join(env.paths.jobs, elsewhere.response.data.id), { recursive: true });
    assert.equal((await exec("blog", sari)).response.error, undefined);
    for (const [spaces, sees] of [["*", true], [[budi], false], [["main", "panel"], false], [[budi, sari], false]]) {
      const list = (await call({ op: "job-list", spaces })).response.data.filter((/** @type {any} */ job) => job.type === "space-freeze");
      assert.equal(list.length, sees ? 1 : 0, JSON.stringify(spaces));
      assert.equal((await call({ op: "job-get", id: response.data.id, spaces })).response.ok, sees);
    }
    // The connections stay until it is done.
    for (const id of [budi, sari]) {
      for (const op of ["dns-disconnect", "github-disconnect", "backup-disconnect"]) {
        assert.equal((await call({ op, spaces: [id] })).response.ok, id === sari, `${op} ${id}`);
      }
    }
  });

  it("a move out of or into the space keeps it from being frozen, another move does not", async () => {
    await people();
    for (const [name, to, refused] of /** @type {const} */ ([["toko", sari, true], ["blog", budi, true], ["blog", "main", false]])) {
      const move = await call({ op: "job-start", type: "app-move", name, args: { to }, spaces: [budi, sari, "main"], actor: "x" });
      assert.equal(move.response.error, undefined);
      const { response } = await call(request("space-freeze", budi));
      if (refused) assert.match(String(response.error), /sedang mengerjakan hal lain|app-move/);
      else assert.equal(response.error, undefined);
      fs.rmSync(path.join(env.paths.jobs, move.response.data.id), { recursive: true });
    }
  });

  it("a space is frozen while another one is being removed; both are done, and the list of spaces is whole", async () => {
    await people();
    connectBackup(sari);
    const storage = buckets();
    const hema = (await createSpace(context(), { name: "Hema", limits: null })).id;
    let tried = false;
    const s3 = (/** @type {any} */ options) => {
      const client = storage.s3(options);
      return { ...client, putObject: async (/** @type {string} */ key, /** @type {Buffer} */ body) => {
        await client.putObject(key, body);
        if (tried || !key.includes("/blog/")) return;
        tried = true;
        assert.match(String((await call(request("space-freeze", sari))).response.error), /space-remove/);
        assert.match(String((await call(request("space-remove", hema))).response.error), /space-remove/, "two removals take turns");
        await done("space-freeze", budi);
      } };
    };
    await done("space-remove", sari, { s3 });
    assert.ok(tried);
    assert.deepEqual(readSpaces(env.paths).map(({ id, frozen }) => [id, frozen]), [["main", false], [budi, true], [hema, false]]);
    assert.deepEqual(server.running(), ["app@utama.service"]);
    await done("space-unfreeze", budi);
    assert.deepEqual(server.running(), [...BUDI_UNITS, "app@utama.service"].sort());
  });

  it("when one space is left, its members do not see the apps of the removed one", async () => {
    await people();
    const move = await call({ op: "job-start", type: "app-move", name: "blog", args: { to: budi }, spaces: [budi, sari], actor: "x" });
    assert.equal((await run(move.response.data.id)).job.error, null);
    await done("space-remove", budi, { withoutBackup: true });
    const { job: last } = await done("space-remove", sari, { withoutBackup: true });
    const seen = async (/** @type {unknown} */ spaces) => (await call({ op: "job-list", spaces })).response.data.map((/** @type {any} */ job) => job.id);
    for (const id of [last.id, move.response.data.id]) assert.ok((await seen("*")).includes(id));
    assert.deepEqual(await seen(["main"]), []);
    assert.equal((await call({ op: "job-get", id: last.id, spaces: ["main"] })).response.ok, false);
  });

  it("an unexpected error goes to the journal, not to the job", async () => {
    await people();
    fs.writeFileSync(env.paths.dnsModeSpaces, "{rusak");
    const { job: failed, fake } = await job("space-remove", budi, { withoutBackup: true });
    assert.equal(failed.status, "failed");
    assert.match(fake.logs.join("\n"), new RegExp(`\\[job\\] \\S+ space-remove ${budi}: .*pemilik mode DNS tidak dapat dibaca`));
  });

  it("a restart that waits for the lock while the space is frozen is refused", async () => {
    await people();
    const free = holdLock(appPaths(env.paths, "toko").lock, "env");
    const { ctx } = systemFor();
    let waited = false;
    const sleep = async () => {
      if (waited) return;
      waited = true;
      free();
      await freezeSpace(systemFor().ctx, budi);
      server.started.length = 0;
    };
    await assert.rejects(restartApp({ ...ctx, sys: { ...ctx.sys, sleep }, name: "toko" }), FROZEN);
    assert.deepEqual([waited, server.started], [true, []]);
  });
});

/** Starts freezing budi while something else is busy; `frozen` is written when this returns. @param {Extra["runHook"]} [runHook] of the freeze */
function freezeNow(runHook) {
  const { ctx } = systemFor({ runHook });
  const freezing = freezeSpace({ ...ctx, sys: { ...ctx.sys, sleep: () => new Promise((resolve) => setImmediate(resolve)) } }, budi);
  freezing.catch(() => {}); // the test awaits it later
  assert.equal(isFrozen(budi), true);
  return freezing;
}
const breathe = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

describe("what is busy while the space is frozen", () => {
  const start = async (/** @type {string} */ command = "node lama.js") => {
    const { response } = await call({ op: "job-start", type: "app-exec", name: "toko", args: { command }, spaces: [budi], actor: "budi" });
    assert.equal(response.error, undefined);
    return response.data.id;
  };

  for (const code of [0, 1]) {
    it(`a command stops and says why, also when it ends with ${code}`, async () => {
      await people();
      const id = await start();
      const stream = async () => {
        server.set(`shiplite-exec-${id}`, "active", sliceName(budi));
        await done("space-freeze", budi);
        assert.deepEqual(server.running(), OTHER_UNITS);
        return code;
      };
      const { job: ended, log } = await run(id, { stream });
      assert.deepEqual([ended.status, ended.error], ["failed", BY_FREEZE]);
      assert.match(log, new RegExp(BY_FREEZE));
    });
  }

  it("a command that starts just after the slice stopped is stopped too", async () => {
    await people();
    const id = await start();
    mock.timers.enable({ apis: ["setInterval"] });
    /** @type {string[]} */
    const stops = [];
    const stream = async () => {
      await done("space-freeze", budi);
      server.set(`shiplite-exec-${id}`, "active", sliceName(budi));
      mock.timers.tick(1000);
      return 0;
    };
    const { job: ended } = await run(id, { stream, runHook: (cmd, args) => void (args[0] === "stop" && stops.push(args.join(" "))) });
    mock.timers.reset();
    assert.deepEqual(stops, [`stop --no-block shiplite-exec-${id}`]);
    assert.equal(ended.error, BY_FREEZE);
  });

  const release = { port: 4301, workers: WORKERS, backup: ["data/isi.txt"], domains: ["toko.example.org"], release: ["node", "dist/server.js"] };
  /** A deployment of toko, with `hooks` on what it does. @param {Extra} hooks @param {(sys: any) => object} [more] */
  function deployment(hooks, more = () => ({})) {
    const { ctx, fake } = systemFor(hooks);
    const archive = makeArchive(env.root, nodeManifest("toko", release), { ...NODE_FILES, "dist/kerja.js": "" });
    return { fake, result: deploy({ ...ctx, sys: { ...ctx.sys, ...more(ctx.sys) }, name: "toko", sha: "abcdef99", archive, dns: false }).then(() => "ok", (error) => error.message) };
  }
  /** After it all: nothing of budi runs or will, and unfreezing brings the version from before back. @param {Promise<void> | null} freezing @param {string} current */
  async function settled(freezing, current) {
    await freezing;
    assert.deepEqual([server.running(), [...server.enabled].sort()], [OTHER_UNITS, OTHER_UNITS]);
    assert.match(String(server.sites.get("toko")), /503/);
    assert.deepEqual(await checks(), []);
    assert.equal(fs.readlinkSync(appPaths(env.paths, "toko").current), current);
    await done("space-unfreeze", budi);
    assert.deepEqual(server.running(), [...BUDI_UNITS, ...OTHER_UNITS].sort());
    for (const unit of BUDI_UNITS) assert.ok(server.enabled.has(unit), unit);
    assert.doesNotMatch(String(server.sites.get("toko")), /503/);
  }

  it("a deployment in its release command stops, says why, and starts nothing", async () => {
    await people();
    const current = fs.readlinkSync(appPaths(env.paths, "toko").current);
    /** @type {Promise<void> | null} */
    let freezing = null;
    server.started.length = 0;
    // systemd-run answers 0 for a command that ended by SIGTERM.
    const { result, fake } = deployment({ runHook: (cmd) => void (cmd === "systemd-run" && (freezing = freezeNow())) });
    assert.equal(await result, BY_FREEZE);
    assert.match(fake.logs.join("\n"), new RegExp(`GAGAL: ${BY_FREEZE}`));
    assert.ok(!fake.calls.some((line) => line.includes("daemon-reload")), "the old version was not touched");
    assert.deepEqual(server.started, []);
    assert.equal(JSON.parse(fs.readFileSync(appPaths(env.paths, "toko").state, "utf8")).history.at(-1).error, BY_FREEZE);
    await settled(freezing, current);
  });

  for (const [when, answers, call] of /** @type {const} */ ([["does not answer any more", 0, 1], ["was healthy just now", 200, 2]])) {
    it(`a deployment whose new version ${when} starts neither its workers nor the old version`, async () => {
      await people();
      const current = fs.readlinkSync(appPaths(env.paths, "toko").current);
      /** @type {Promise<void> | null} */
      let freezing = null;
      let asked = 0;
      const { result } = deployment({}, (sys) => ({
        httpStatus: async (/** @type {string} */ url, /** @type {number} */ ms) => {
          asked += 1;
          if (asked !== call) return freezing === null ? sys.httpStatus(url, ms) : answers;
          freezing = freezeNow();
          server.started.length = 0;
          await breathe();
          assert.deepEqual(server.running(), OTHER_UNITS);
          return answers;
        },
      }));
      assert.equal(await result, BY_FREEZE);
      assert.deepEqual(server.started, []);
      await settled(freezing, current);
    });
  }

  const KIRIM2 = { kirim2: WORKERS.kirim, rapikan: WORKERS.rapikan };
  const node = (/** @type {Record<string, unknown>} */ over) => makeArchive(env.root, nodeManifest("toko", { port: 4301, backup: ["data/isi.txt"], domains: ["toko.example.org"], ...over }), { ...NODE_FILES, "dist/kerja.js": "" });
  /** Deploys toko, and does `then` once `now` says so. @param {string} archive @param {(cmd: string, args: string[]) => boolean} now @param {() => void} then */
  function interrupted(archive, now, then) {
    let over = false;
    const once = (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
      if (over || !now(cmd, args)) return;
      over = true;
      then();
    };
    const { ctx, fake } = systemFor({ runHook: (cmd, args) => void once(cmd, args) });
    const sys = {
      ...ctx.sys,
      sleep: async () => {
        once("sleep", []);
        await breathe();
      },
      httpStatus: async (/** @type {string} */ url, /** @type {number} */ ms) => {
        once("health", []);
        await breathe();
        return ctx.sys.httpStatus(url, ms);
      },
    };
    return { fake, result: deploy({ ...ctx, sys, name: "toko", sha: "abcdef99", archive, dns: false }).then(() => "ok", (/** @type {Error} */ error) => error.message) };
  }
  const active = (/** @type {string} */ unit) => server.running().includes(unit);

  /** @type {[string, () => string, (cmd: string, args: string[]) => boolean][]} */
  const undone = [
    ["replaces a worker, while the new one starts", () => node({ workers: KIRIM2 }), (cmd) => cmd === "sleep" && active("app-worker@toko:kirim2.service")],
    ["replaces a worker, during the health check", () => node({ workers: KIRIM2 }), (cmd) => cmd === "health"],
    ["replaces a worker, just after the old one went", () => node({ workers: KIRIM2 }), (_cmd, args) => args[0] === "disable" && args.includes("app-worker@toko:kirim.service")],
    ["drops all workers, just after they went", () => node({}), (_cmd, args) => args[0] === "disable" && args.includes("app-worker@toko:rapikan.service")],
    ["makes it a static site", () => makeArchive(env.root, /** @type {any} */ ({ name: "toko", package: ["index.html"], root: ".", type: "static", domains: ["toko.example.org"] }), HTML), (_cmd, args) => args[0] === "disable" && args.includes("app@toko.service")],
  ];
  for (const [what, archive, now] of undone) {
    it(`a deployment is stopped that ${what}: afterwards exactly the units of the version that is current run`, async () => {
      await people();
      const before = fs.readlinkSync(appPaths(env.paths, "toko").current);
      /** @type {Promise<void> | null} */
      let freezing = null;
      const { result } = interrupted(archive(), now, () => (freezing = freezeNow()));
      const answer = await result;
      assert.notEqual(freezing, null);
      await freezing;
      assert.deepEqual([server.running(), [...server.enabled].sort()], [OTHER_UNITS, OTHER_UNITS]);
      const current = fs.readlinkSync(appPaths(env.paths, "toko").current);
      assert.equal(current === before, answer === BY_FREEZE, answer);
      const workers = JSON.parse(fs.readFileSync(path.join(appPaths(env.paths, "toko").current, "deploy.json"), "utf8")).workers ?? {};
      const expected = [...Object.keys(workers).map((name) => `app-worker@toko:${name}.service`), "app@toko.service", ...OTHER_UNITS].sort();
      assert.deepEqual(Object.keys(record().apps.toko).sort(), expected.filter((unit) => unit.includes("toko")));
      await done("space-unfreeze", budi);
      assert.deepEqual([server.running(), [...server.enabled].sort()], [expected, expected]);
    });
  }

  it("what a deployment had just switched off when the freeze looked runs again, once that deployment is undone", async () => {
    await people();
    const [, , , , [, archive = () => "", now = () => false] = []] = undone;
    let looked = 0;
    // Between switching the service off and putting the version from before back.
    const off = (/** @type {string} */ _cmd, /** @type {string[]} */ args) => {
      if (looked >= 2 || !["is-active", "is-enabled"].includes(args[0] ?? "") || args[1] !== "app@toko.service") return undefined;
      looked += 1;
      return ok(args[0] === "is-active" ? "inactive\n" : "disabled\n", 3);
    };
    /** @type {Promise<void> | null} */
    let freezing = null;
    const { result } = interrupted(archive(), now, () => (freezing = freezeNow(off)));
    assert.equal(await result, BY_FREEZE);
    await freezing;
    assert.equal(looked, 2);
    assert.deepEqual([...server.enabled].sort(), OTHER_UNITS);
    await done("space-unfreeze", budi);
    assert.deepEqual(server.running(), [...BUDI_UNITS, ...OTHER_UNITS].sort());
  });

  it("a static site stays one when its first deployment as a service is stopped", async () => {
    await people();
    const { ctx } = systemFor();
    /** @type {Promise<void> | null} */
    let freezing = null;
    const httpStatus = async () => {
      freezing ??= freezeNow();
      await breathe();
      return 0;
    };
    const archive = makeArchive(env.root, nodeManifest("brosur", { port: 4311, domains: ["brosur.example.org"] }), NODE_FILES);
    await assert.rejects(deploy({ ...ctx, sys: { ...ctx.sys, httpStatus }, name: "brosur", sha: "abcdef99", archive, dns: false }), new RegExp(BY_FREEZE));
    await freezing;
    assert.ok(!server.enabled.has("app@brosur.service"));
    server.started.length = 0;
    await done("space-unfreeze", budi);
    assert.deepEqual([server.enabled.has("app@brosur.service"), server.started.includes("app@brosur.service")], [false, false]);
    assert.deepEqual(server.running(), [...BUDI_UNITS, ...OTHER_UNITS].sort());
  });

  for (const [when, stage] of /** @type {const} */ ([["in the health check", "health"], ["while its workers start", "sleep"]])) {
    it(`a deployment that fails ${when} is undone, and says why, when the list of spaces cannot be read`, async () => {
      await people();
      const before = fs.readlinkSync(appPaths(env.paths, "toko").current);
      const conf = dropIn("app-worker@toko:kirim.service", "20-space.conf");
      const list = fs.readFileSync(env.paths.spaces, "utf8");
      const now = (/** @type {string} */ cmd) => cmd === stage && (stage === "health" || active("app-worker@toko:kirim2.service"));
      const { result, fake } = interrupted(node({ workers: KIRIM2 }), now, () => {
        fs.writeFileSync(env.paths.spaces, "{rusak");
        if (stage === "health") server.broken.add("app@toko.service");
        server.set(stage === "health" ? "app@toko.service" : "app-worker@toko:kirim2.service", "failed");
        setImmediate(() => server.broken.clear());
      });
      const answer = await result;
      assert.match(answer, stage === "health" ? /app@toko|tidak menjawab|berhenti/ : /worker kirim2 berhenti/);
      assert.doesNotMatch(answer, /daftar ruang/);
      assert.doesNotMatch(fake.logs.join("\n"), /pemulihan .* gagal/);
      assert.equal(fs.readlinkSync(appPaths(env.paths, "toko").current), before);
      assert.deepEqual(server.running(), [...BUDI_UNITS, ...OTHER_UNITS].sort());
      assert.equal(dropIn("app-worker@toko:kirim.service", "20-space.conf"), conf);
      fs.writeFileSync(env.paths.spaces, list);
    });
  }

  it("a restore that fails puts the old data back and starts the app, when the list of spaces cannot be read", async () => {
    await people();
    const list = fs.readFileSync(env.paths.spaces, "utf8");
    const result = await restoring({
      runHook: (cmd, args) => {
        if (cmd !== "systemctl" || args[0] !== "stop" || !args[1]?.startsWith("app-worker@toko")) return undefined;
        fs.writeFileSync(env.paths.spaces, "{rusak");
        return { status: 1, stdout: "", stderr: "x" };
      },
    });
    fs.writeFileSync(env.paths.spaces, list);
    assert.match(result, /restore gagal.*toko dinyalakan lagi/is);
    assert.equal(data(), "baru");
    assert.deepEqual(server.running(), [...BUDI_UNITS, ...OTHER_UNITS].sort());
  });

  it("the log also has what went wrong itself", async () => {
    await people();
    const { result, fake } = deployment({ runHook: (cmd) => (cmd === "systemd-run" ? (freezeNow(), { status: 7, stdout: "", stderr: "" }) : undefined) });
    assert.equal(await result, BY_FREEZE);
    const lines = fake.logs.filter((line) => /GAGAL|penyebab/i.test(line));
    assert.equal(lines.length, 2, fake.logs.join("\n"));
    assert.match(lines.join("\n"), /perintah release|release .*gagal|7/);
    await breathe();
  });

  it("a freeze while the workers of an undone deployment start again keeps all of them", async () => {
    await people();
    /** @type {Promise<void> | null} */
    let freezing = null;
    let undone = false;
    const kirim = "app-worker@toko:kirim.service";
    const { ctx } = systemFor({
      runHook: (cmd, args) => {
        if (cmd !== "systemctl" || args[0] !== "restart" || args[1] !== kirim || !undone || freezing !== null) return undefined;
        freezing = freezeNow();
        return { status: 1, stdout: "", stderr: "Job canceled" }; // the slice stops
      },
    });
    const sleep = async () => {
      if (active("app-worker@toko:kirim2.service")) {
        undone = true;
        server.set("app-worker@toko:kirim2.service", "failed");
      }
      await breathe();
    };
    await assert.rejects(deploy({ ...ctx, sys: { ...ctx.sys, sleep }, name: "toko", sha: "abcdef99", archive: node({ workers: { kirim2: WORKERS.kirim } }), dns: false }));
    assert.notEqual(freezing, null);
    await freezing;
    await done("space-unfreeze", budi);
    assert.deepEqual([server.running(), [...server.enabled].sort()], [[...BUDI_UNITS, ...OTHER_UNITS].sort(), [...BUDI_UNITS, ...OTHER_UNITS].sort()]);
  });

  it("a first deployment that was stopped leaves an app that is not there to start", async () => {
    await people();
    /** @type {Promise<void> | null} */
    let freezing = null;
    const { ctx } = systemFor();
    createAppAccount(ctx, "muda", { space: budi });
    const httpStatus = async () => {
      if (freezing === null) {
        freezing = freezeNow();
        await breathe();
      }
      return 0;
    };
    const archive = makeArchive(env.root, nodeManifest("muda", { port: 4309 }), NODE_FILES);
    await assert.rejects(deploy({ ...ctx, sys: { ...ctx.sys, httpStatus }, name: "muda", sha: "abcdef98", archive, dns: false }), new RegExp(BY_FREEZE));
    await freezing;
    await done("space-unfreeze", budi);
    assert.ok(!server.enabled.has("app@muda.service"));
    assert.deepEqual(server.running(), [...BUDI_UNITS, ...OTHER_UNITS].sort());
  });

  it("a restart does not go on with the workers", async () => {
    await people();
    const { ctx } = systemFor();
    /** @type {Promise<void> | null} */
    let freezing = null;
    const httpStatus = async () => {
      if (freezing === null) {
        freezing = freezeNow();
        server.started.length = 0;
      }
      return 200;
    };
    const active = (/** @type {string} */ cmd, /** @type {string[]} */ args) => (cmd === "systemctl" && args[0] === "is-active" && args[1] === "app@toko.service" ? ok("active\n") : ctx.sys.run(cmd, args));
    await assert.rejects(restartApp({ ...ctx, sys: { ...ctx.sys, httpStatus, run: active }, name: "toko" }), FROZEN);
    assert.deepEqual(server.started, []);
    await freezing;
  });

  /** A restore of toko, whose data was changed after the backup. @param {Extra} hooks */
  async function restoring(hooks) {
    const storage = buckets();
    const key = connectBackup(budi);
    assert.equal(await backupAllSpaces(systemFor({ s3: storage.s3 }).ctx, { waitMs: 0 }), true);
    fs.writeFileSync(path.join(appPaths(env.paths, "toko").shared, "data", "isi.txt"), "baru");
    const { ctx } = systemFor({ s3: storage.s3, ...hooks });
    return restoreAndStart(ctx, "toko", "latest", key, { withEnv: false }).then(() => "ok", (/** @type {Error} */ error) => error.message);
  }
  const data = () => fs.readFileSync(path.join(appPaths(env.paths, "toko").shared, "data", "isi.txt"), "utf8");

  it("a restore that has not touched the data yet does not", async () => {
    await people();
    const current = fs.readlinkSync(appPaths(env.paths, "toko").current);
    /** @type {Promise<void> | null} */
    let freezing = null;
    const result = await restoring({ runHook: (cmd, args) => void (cmd === "tar" && args.some((arg) => arg.includes("restore-toko")) && (freezing ??= freezeNow())) });
    assert.match(result, /ruang dibekukan.*data tidak diubah/i);
    assert.equal(data(), "baru");
    await settled(freezing, current);
  });

  it("a restore finishes its data and does not start the app; unfreezing does", async () => {
    await people();
    const current = fs.readlinkSync(appPaths(env.paths, "toko").current);
    /** @type {Promise<void> | null} */
    let freezing = null;
    const result = await restoring({ runHook: (cmd, args) => void (cmd === "systemctl" && args[0] === "stop" && args[1] === "app@toko.service" && (server.set("app@toko.service", "inactive"), server.started.length = 0, freezing ??= freezeNow())) });
    assert.match(result, /^Data sudah dipulihkan, tetapi toko tidak dijalankan karena ruang dibekukan/);
    assert.equal(data(), "isi");
    assert.deepEqual(server.started, []);
    await settled(freezing, current);
  });

  it("a restore that fails halfway puts the old data back and does not start the app", async () => {
    await people();
    const current = fs.readlinkSync(appPaths(env.paths, "toko").current);
    /** @type {Promise<void> | null} */
    let freezing = null;
    server.started.length = 0;
    const result = await restoring({
      runHook: (cmd, args) => {
        if (cmd !== "systemctl" || args[0] !== "stop" || !args[1]?.startsWith("app-worker@toko")) return undefined;
        freezing ??= freezeNow();
        return { status: 1, stdout: "", stderr: "x" };
      },
    });
    assert.match(result, /restore gagal.*tidak dijalankan.*ruang dibekukan/is);
    assert.equal(data(), "baru");
    assert.deepEqual(server.started, []);
    await settled(freezing, current);
  });
});

describe("a removal that is stopped", () => {
  it("has three hours", async () => {
    await people();
    const { fake } = await call(request("space-remove", budi, true));
    assert.ok(fake.calls.some((line) => line.includes("RuntimeMaxSec=10800")), fake.calls.join("\n"));
  });

  for (const [when, hang, words] of /** @type {const} */ ([
    ["before anything was deleted", "s3", /tidak ada yang dihapus.*sekali lagi/is],
    ["after it began to delete", "cloudflare", /sebagian data mungkin sudah dihapus.*sekali lagi/is],
  ])) {
    it(`says so and what to do: ${when}`, { timeout: 30_000 }, async () => {
      await people();
      connectBackup(budi);
      connectDns(budi);
      const { response } = await call(request("space-remove", budi, hang === "cloudflare"));
      const { id } = response.data;
      const url = (/** @type {string} */ file) => JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, file)).href);
      const script = `
        import { runJob } from ${url("../lib/jobs.js")};
        import { platformPaths } from ${url("../lib/system.js")};
        import { fakeSystem } from ${url("./helpers.js")};
        const hang = async () => { console.log("siap"); await new Promise((r) => setTimeout(r, 60_000)); };
        const s3 = () => ({ uploadStream: hang, abortUploads: async () => 0 });
        const cloudflare = () => ({ listZones: hang });
        const runHook = (cmd, [question]) => (question === "is-enabled" ? { status: 1, stdout: "disabled", stderr: "" } : undefined);
        await runJob({ paths: platformPaths(${JSON.stringify(env.root)}), sys: fakeSystem({ runHook }).sys, s3, cloudflare }, ${JSON.stringify(id)});`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
      child.stdout.once("data", () => child.kill("SIGTERM"));
      await new Promise((resolve) => child.once("exit", resolve));
      const stopped = JSON.parse(fs.readFileSync(path.join(env.paths.jobs, id, "job.json"), "utf8"));
      assert.equal(stopped.status, "failed");
      assert.match(stopped.error, words);
      // The same when the server died.
      fs.writeFileSync(path.join(env.paths.jobs, id, "job.json"), JSON.stringify({ ...stopped, status: "running", finishedAt: null, error: null, startedAt: "2026-11-24T09:00:00.000Z" }));
      const gone = await call({ op: "job-get", id, spaces: "*" }, { runHook: (cmd, args) => (args[0] === "is-active" && args[1]?.startsWith("shiplite-job") ? ok("inactive\n", 3) : undefined) });
      assert.equal(gone.response.data.job.status, "lost");
      assert.match(gone.response.data.job.error, words);
    });
  }
});
